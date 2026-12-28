// SPDX-License-Identifier: Apache-2.0
#![allow(
    clippy::too_many_lines,
    clippy::field_reassign_with_default,
    clippy::similar_names,
    clippy::needless_pass_by_value
)]
#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing
)]

use rusqlite::params;
use serde_json::{Value, json};
use unleash_client::{ClientConfig, ClientError, UnleashClient};
use unleash_domain::{
    AccountId, ActionId, ActorId, AuthorityGeneration, CommandId, MicrosAmount, ProjectId,
    RequestId, Revision, Sha256Digest,
};
use unleash_platform::effective_uid;
use unleash_protocol::{ClientKind, CommandEnvelope, ErrorCode, ProtocolVersion, ReceiptState};
use unleash_store::{
    AggregateKind, BudgetAccountCharge, BudgetReservationRequest, BudgetScopeType, CommandMutation,
    CommitCommandRequest, PricingCheckStatus, StoreConfig, StoreError, UnleashStore,
    WriteCriticality,
};

use crate::{DaemonConfig, DaemonStartOutcome, UnleashDaemon};

fn mk_dirs() -> (tempfile::TempDir, std::path::PathBuf, std::path::PathBuf) {
    let root = tempfile::Builder::new()
        .prefix("c")
        .rand_bytes(3)
        .tempdir()
        .unwrap();
    let d = root.path().join("d");
    let r = root.path().join("r");
    std::fs::create_dir_all(&d).unwrap();
    std::fs::create_dir_all(&r).unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&d, std::fs::Permissions::from_mode(0o700)).unwrap();
        std::fs::set_permissions(&r, std::fs::Permissions::from_mode(0o700)).unwrap();
    }
    (root, d, r)
}

fn seed_dummy_action(store: &UnleashStore, action_id: ActionId) {
    let _ = store.register_principal("p-394", "user", "p-394");
    let auth = store.active_authority_generation().unwrap().to_string();
    store
        .execute_in_writer_tx(WriteCriticality::Normal, move |tx, now| {
            let now_ms = now.as_i64();
            tx.execute(
                "INSERT INTO actions(
                    action_id, origin_kind, control_principal_id, action_type,
                    payload_hash, policy_revision, authority_generation, daemon_epoch,
                    fence, state, reconcile_strategy, revision, created_at_ms, updated_at_ms
                 ) VALUES (?1, 'control_plane', 'p-394', 'Probe', ?2, 0, ?3, 0, 0, 'prepared', 'manual_reconciliation', 1, ?4, ?4)",
                params![
                    action_id.to_string(),
                    Sha256Digest::from_bytes(action_id.to_string().as_bytes()).as_prefixed_str(),
                    auth,
                    now_ms
                ],
            )?;
            Ok(())
        })
        .unwrap();
}

fn try_reserve_on_account(
    store: &UnleashStore,
    account_id: AccountId,
    seed: u128,
) -> Result<ActionId, StoreError> {
    let action_id = ActionId::from_u128(seed);
    seed_dummy_action(store, action_id);
    let proj_id = ProjectId::from_u128(seed);
    let auth = store.active_authority_generation()?;
    let actor = ActorId::new(format!("uid:{}", effective_uid())).unwrap();
    store.commit_command(CommitCommandRequest {
        actor_id: actor,
        envelope: CommandEnvelope {
            protocol_version: ProtocolVersion,
            request_id: RequestId::from_u128(seed),
            command_id: CommandId::from_u128(seed),
            authority_generation: auth,
            actor_ref: None,
            project_id: Some(proj_id),
            aggregate_id: proj_id.as_uuid(),
            expected_revision: Revision::INITIAL,
            command_type: String::from("CreateProject"),
            payload: serde_json::Map::new(),
        },
        target_aggregate: AggregateKind::Project,
        operation_id: None,
        receipt_state: ReceiptState::Completed,
        result_ref: None,
        retention_days_override: None,
        fence_assertion: None,
        mutation: CommandMutation::CreateProject {
            project_id: proj_id,
            name: format!("p-{seed:x}"),
            weight: 5,
        },
        events: Vec::new(),
        capacity_reservations: Vec::new(),
        budget_reservations: vec![BudgetReservationRequest {
            action_id,
            model_id: String::from("test-model"),
            pricing_version: String::from("v1"),
            pricing_status: PricingCheckStatus::Valid,
            max_request_hash: Sha256Digest::from_bytes(b"req-394"),
            charges: vec![BudgetAccountCharge {
                account_id,
                max_micros: MicrosAmount::new(100),
            }],
        }],
    })?;
    Ok(action_id)
}

fn active_mismatch_alerts(data_dir: &std::path::Path) -> Vec<(String, String)> {
    let c = rusqlite::Connection::open(data_dir.join("unleash-authority.db")).unwrap();
    let mut stmt = c
        .prepare(
            "SELECT subject_kind, subject_id FROM alerts
             WHERE kind = 'accounting_mismatch' AND state = 'active'
             ORDER BY subject_kind, subject_id",
        )
        .unwrap();
    stmt.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))
        .unwrap()
        .map(Result::unwrap)
        .collect()
}

fn repair_cmd(
    auth: AuthorityGeneration,
    seed: u128,
    project_id: Option<ProjectId>,
    payload: Value,
) -> CommandEnvelope {
    CommandEnvelope {
        protocol_version: ProtocolVersion,
        request_id: RequestId::from_u128(seed),
        command_id: CommandId::from_u128(seed),
        authority_generation: auth,
        actor_ref: None,
        project_id,
        aggregate_id: auth.as_uuid(),
        expected_revision: Revision::INITIAL,
        command_type: String::from("RepairAccountingMismatch"),
        payload: payload.as_object().cloned().unwrap(),
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn cldb_394_startup_reconciles_accounting_and_ipc_repairs_mismatch() {
    // 1. Temoin sain : aucun ecart -> demarrage normal, aucune alerte accounting_mismatch.
    let (_ok_root, ok_data, ok_rdv) = mk_dirs();
    let ok_acc = AccountId::from_u128(0x3940_0001);
    let ok_seed = ok_data.clone();
    tokio::task::spawn_blocking(move || {
        let st = UnleashStore::open(StoreConfig::new(&ok_seed)).unwrap();
        st.upsert_budget_account(
            ok_acc,
            BudgetScopeType::Global,
            "global",
            "USD",
            MicrosAmount::new(10_000),
        )
        .unwrap();
        st.shutdown().unwrap();
    })
    .await
    .unwrap();
    let mut ok_cfg = DaemonConfig::default();
    ok_cfg.data_root = Some(ok_data.clone());
    ok_cfg.rendezvous_dir = Some(ok_rdv.clone());
    let DaemonStartOutcome::Started(ok_handle) = UnleashDaemon::start(ok_cfg).await.unwrap() else {
        panic!("CLDB-394: daemon sain doit demarrer");
    };
    let ok_d = ok_data.clone();
    let ok_alerts = tokio::task::spawn_blocking(move || active_mismatch_alerts(&ok_d))
        .await
        .unwrap();
    assert!(
        ok_alerts.is_empty(),
        "CLDB-394: base saine ne doit lever aucune alerte accounting_mismatch: {ok_alerts:?}"
    );
    ok_handle.shutdown_graceful("cldb-394-ok").await.unwrap();

    // 2. Base avec ecart de 900 micros sur acc_bad et compte temoin acc_clean intact.
    let (_bad_root, bad_data, bad_rdv) = mk_dirs();
    let acc_bad = AccountId::from_u128(0x3940_0010);
    let acc_clean = AccountId::from_u128(0x3940_0011);
    let bad_seed = bad_data.clone();
    tokio::task::spawn_blocking(move || {
        let st = UnleashStore::open(StoreConfig::new(&bad_seed)).unwrap();
        st.upsert_budget_account(
            acc_bad,
            BudgetScopeType::Global,
            "global",
            "USD",
            MicrosAmount::new(10_000),
        )
        .unwrap();
        st.upsert_budget_account(
            acc_clean,
            BudgetScopeType::Provider,
            "prov-clean-394",
            "USD",
            MicrosAmount::new(10_000),
        )
        .unwrap();
        st.execute_in_writer_tx(WriteCriticality::Normal, move |tx, _| {
            tx.execute(
                "UPDATE budget_accounts SET reserved_micros = 900 WHERE account_id = ?1",
                [acc_bad.to_string()],
            )?;
            Ok(())
        })
        .unwrap();
        st.shutdown().unwrap();
    })
    .await
    .unwrap();

    // 3. Demarrage du daemon : ne doit pas echouer, mais doit lever l'alerte accounting_mismatch.
    let mut cfg = DaemonConfig::default();
    cfg.data_root = Some(bad_data.clone());
    cfg.rendezvous_dir = Some(bad_rdv.clone());
    let DaemonStartOutcome::Started(handle) = UnleashDaemon::start(cfg.clone()).await.unwrap()
    else {
        panic!("CLDB-394: le daemon doit atteindre ready malgre un ecart comptable");
    };
    let bad_d = bad_data.clone();
    let alerts = tokio::task::spawn_blocking(move || active_mismatch_alerts(&bad_d))
        .await
        .unwrap();
    assert!(
        alerts
            .iter()
            .any(|(k, id)| k == "budget_account" && id == &acc_bad.to_string()),
        "CLDB-394: le demarrage doit lever une alerte active accounting_mismatch pour {acc_bad}, obtenu: {alerts:?}"
    );
    handle.shutdown_graceful("cldb-394-check").await.unwrap();

    // 4. Garde budgets.rs:818 : nouvelles admissions refusees sur acc_bad, autorisees sur acc_clean.
    let bad_check = bad_data.clone();
    tokio::task::spawn_blocking(move || {
        let st = UnleashStore::open(StoreConfig::new(&bad_check)).unwrap();
        let err = try_reserve_on_account(&st, acc_bad, 0x3940_0101)
            .expect_err("CLDB-394: le compte en ecart doit refuser les nouvelles reservations");
        assert!(
            matches!(err, StoreError::AccountingMismatch(_)),
            "CLDB-394: StoreError::AccountingMismatch attendu, obtenu: {err:?}"
        );
        let ok_act = try_reserve_on_account(&st, acc_clean, 0x3940_0102)
            .expect("CLDB-394: un compte sain doit rester ouvert aux reservations");
        st.release_action_budget(ok_act).unwrap();
        st.shutdown().unwrap();
    })
    .await
    .unwrap();

    // 5. Redemarrage + reparation explicite via IPC RepairAccountingMismatch.
    let DaemonStartOutcome::Started(handle2) = UnleashDaemon::start(cfg).await.unwrap() else {
        panic!("CLDB-394: redemarrage daemon attendu");
    };
    let auth = handle2.authority_generation();
    let mut cli = UnleashClient::connect(ClientConfig::new(
        handle2.socket_path().to_path_buf(),
        ClientKind::Cli,
        "0.1.0",
    ))
    .await
    .unwrap();

    // Portee projet interdite sur commande globale.
    let scoped_err = cli
        .send_command(&repair_cmd(
            auth,
            0x3940_0201,
            Some(ProjectId::from_u128(0x3940_0999)),
            json!({"reason": "test portee invalide"}),
        ))
        .await
        .expect_err("CLDB-394: RepairAccountingMismatch avec project_id doit etre refuse");
    assert!(
        matches!(scoped_err, ClientError::Remote(ref e) if e.code == ErrorCode::InvalidArgument),
        "CLDB-394: InvalidArgument attendu pour project_id, obtenu: {scoped_err:?}"
    );

    // Reparation globale par operateur humain authentifie.
    let receipt = cli
        .send_command(&repair_cmd(
            auth,
            0x3940_0202,
            None,
            json!({
                "reason": "reconciliation comptable apres verification",
                "release_orphan_capacity_reservations": false
            }),
        ))
        .await
        .expect("CLDB-394: RepairAccountingMismatch global doit reussir via IPC");
    assert_eq!(receipt.state, ReceiptState::Completed);

    let bad_d2 = bad_data.clone();
    let after_alerts = tokio::task::spawn_blocking(move || active_mismatch_alerts(&bad_d2))
        .await
        .unwrap();
    assert!(
        after_alerts.is_empty(),
        "CLDB-394: les alertes accounting_mismatch doivent etre resolues apres reparation: {after_alerts:?}"
    );
    handle2.shutdown_graceful("cldb-394-done").await.unwrap();

    // 6. Apres reparation, le compteur est recalcule a 0 et acc_bad accepte de nouvelles reservations.
    let bad_after = bad_data.clone();
    tokio::task::spawn_blocking(move || {
        let st = UnleashStore::open(StoreConfig::new(&bad_after)).unwrap();
        assert_eq!(
            st.budget_account(acc_bad).unwrap().reserved_micros,
            MicrosAmount::ZERO,
            "CLDB-394: reserved_micros doit etre recalcule a 0"
        );
        assert!(
            st.inspect_accounting_reconciliation()
                .unwrap()
                .divergences
                .is_empty()
        );
        let act = try_reserve_on_account(&st, acc_bad, 0x3940_0301)
            .expect("CLDB-394: acc_bad doit etre debloque apres RepairAccountingMismatch");
        st.release_action_budget(act).unwrap();
        st.shutdown().unwrap();
    })
    .await
    .unwrap();
}
