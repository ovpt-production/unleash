// SPDX-License-Identifier: Apache-2.0
#![allow(clippy::too_many_lines)]
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use std::sync::Arc;

use rusqlite::params;
use unleash_domain::{AccountId, ActionId, CommandId, MicrosAmount, ProjectId, Sha256Digest};

use crate::{
    BackupRetentionTier, BudgetScopeType, EmptyExecutorNeutralizer, PrepareBackupRequest,
    RestoreBackupRequest, StoreConfig, UnleashStore, WriteCriticality,
};

#[test]
fn cldb_430_restore_recomputes_reserved_micros_excluding_settled_reservations() {
    let src_dir = tempfile::Builder::new()
        .prefix("c430s")
        .rand_bytes(3)
        .tempdir()
        .unwrap();
    let dst_dir = tempfile::Builder::new()
        .prefix("c430d")
        .rand_bytes(3)
        .tempdir()
        .unwrap();
    let src_cfg = StoreConfig::new(src_dir.path());
    let dst_cfg = StoreConfig::new(dst_dir.path());

    let store = UnleashStore::open(src_cfg.clone()).unwrap();
    let source_auth = store.daemon_state().unwrap().authority_generation;
    let project_id = ProjectId::from_u128(0x4300_0001);
    let acc_id = AccountId::from_u128(0x4300_0002);
    let act_settled = ActionId::from_u128(0x4300_0010);
    let act_open = ActionId::from_u128(0x4300_0011);

    store
        .register_principal("user:cldb430", "user", "user:cldb430")
        .unwrap();
    store
        .execute_in_writer_tx(WriteCriticality::Normal, move |tx, now| {
            tx.execute(
                "INSERT INTO projects(project_id, name, weight, state, revision, created_at_ms)
                 VALUES(?1, 'cldb430', 1, 'active', 1, ?2)",
                params![project_id.to_string(), now.as_i64()],
            )?;
            Ok(())
        })
        .unwrap();
    store
        .upsert_budget_account(
            acc_id,
            BudgetScopeType::Project,
            &project_id.to_string(),
            "USD",
            MicrosAmount::new(10_000),
        )
        .unwrap();

    let auth_s = source_auth.to_string();
    let p_hash = Sha256Digest::from_bytes(b"cldb-430-action").as_prefixed_str();
    let max_h = Sha256Digest::from_bytes(b"cldb-430-max").as_prefixed_str();
    store
        .execute_in_writer_tx(WriteCriticality::Normal, move |tx, now| {
            for (aid, rid, amount) in [
                (act_settled, "res-430-settled", 400_i64),
                (act_open, "res-430-open", 150_i64),
            ] {
                tx.execute(
                    "INSERT INTO actions(
                        action_id, origin_kind, control_principal_id, run_id, step_id,
                        invocation_id, attempt_id, replay_worker_id, action_type, payload_hash,
                        authorization_ref, policy_revision, resource_lease_id, authority_generation,
                        daemon_epoch, fence, state, reconcile_strategy, provider_idempotency_key,
                        revision, created_at_ms, project_id, updated_at_ms
                     ) VALUES(?1, 'control_plane', 'user:cldb430', NULL, NULL,
                              NULL, NULL, NULL, 'model_call', ?2,
                              'auth-430', 1, NULL, ?3,
                              1, 0, 'in_flight', 'observe_then_decide', NULL,
                              1, ?4, ?5, ?4)",
                    params![
                        aid.to_string(),
                        p_hash,
                        auth_s,
                        now.as_i64(),
                        project_id.to_string(),
                    ],
                )?;
                tx.execute(
                    "INSERT INTO budget_reservations(
                        reservation_id, account_id, action_id, reserved_micros,
                        settled_micros, state, pricing_version, max_request_hash
                     ) VALUES(?1, ?2, ?3, ?4, NULL, 'held', 'v1', ?5)",
                    params![rid, acc_id.to_string(), aid.to_string(), amount, max_h],
                )?;
            }
            tx.execute(
                "UPDATE budget_accounts SET reserved_micros = 550, revision = revision + 1
                 WHERE account_id = ?1",
                [acc_id.to_string()],
            )?;
            Ok(())
        })
        .unwrap();

    let bkp_dir = src_dir.path().join("backups/bkp430");
    store
        .prepare_backup(PrepareBackupRequest {
            destination_dir: bkp_dir.clone(),
            retention_tier: BackupRetentionTier::Manual,
            coverage: "db_and_objects".to_owned(),
        })
        .unwrap();

    store
        .execute_in_writer_tx(WriteCriticality::Normal, move |tx, _now| {
            crate::budgets::tx_settle_action_budget(tx, act_settled, MicrosAmount::new(100))
        })
        .unwrap();
    let src_acc = store.budget_account(acc_id).unwrap();
    assert_eq!(src_acc.spent_micros, MicrosAmount::new(100));
    assert_eq!(src_acc.reserved_micros, MicrosAmount::new(150));
    assert!(
        store
            .inspect_accounting_reconciliation()
            .unwrap()
            .divergences
            .is_empty()
    );

    UnleashStore::restore_backup(
        RestoreBackupRequest {
            backup_dir: bkp_dir,
            target_data_root: dst_dir.path().to_path_buf(),
            command_id: CommandId::from_u128(0x4300_0099),
            actor_id: "user:cldb430".to_owned(),
            command_digest: unleash_protocol::canonical_sha256(&"cldb-430-restore").unwrap(),
            source_authority_generation: source_auth,
            source_db_unreadable: false,
            source_db_path: Some(src_cfg.db_path.clone()),
            source_artifacts_dir: Some(src_cfg.artifacts_dir.clone()),
            neutralizer: Arc::new(EmptyExecutorNeutralizer),
        },
        dst_cfg.clone(),
    )
    .unwrap();
    store.shutdown().unwrap();

    let restored = UnleashStore::open(dst_cfg).unwrap();
    let restored_acc = restored.budget_account(acc_id).unwrap();
    assert_eq!(restored_acc.spent_micros, MicrosAmount::new(100));
    assert_eq!(
        restored_acc.reserved_micros,
        MicrosAmount::new(150),
        "CLDB-430: reserved_micros apres restauration doit exclure la reservation deja reglee et conserver la reservation ouverte"
    );
    let report = restored.inspect_accounting_reconciliation().unwrap();
    assert!(
        report.divergences.is_empty(),
        "CLDB-430: aucun ecart comptable ne doit subsister apres restauration : {:?}",
        report.divergences
    );
    restored.shutdown().unwrap();
}
