// SPDX-License-Identifier: Apache-2.0
#![allow(clippy::too_many_lines, clippy::similar_names, clippy::clone_on_copy)]
#![allow(clippy::unwrap_used)]

use rusqlite::{Connection, params};
use unleash_domain::{
    AccountId, ActionId, AdmissionClass, AttemptId, AuthorityGeneration, DaemonEpoch, InvocationId,
    MicrosAmount, PoolId, ProviderProbeId, ReplayWorkerId, ReservationId, Sha256Digest,
    TimestampMs,
};
use unleash_protocol::{InlineProviderPrice, provider_probe::ProbeUsage};

use super::*;
use crate::config::SequentialUuidGenerator;
use crate::policies_secrets::{AlertSeverity, NewAlertSpec, record_alert_tx};

fn open_schema_conn() -> Connection {
    let conn = Connection::open_in_memory().unwrap();
    conn.execute_batch("PRAGMA foreign_keys = OFF;").unwrap();
    conn.execute_batch(include_str!("../schema.sql")).unwrap();
    conn
}

fn sample_pool_params(pool_id: PoolId) -> ExecutionPoolParams {
    ExecutionPoolParams {
        pool_id,
        requested_limit: 4,
        control_reserve_mode: ControlReserveMode::Soft,
        control_reserved_units: 1,
        control_burst_limit: 2,
        checkpoint_escalation_s: 60,
    }
}

fn capacity_req(
    reservation_id: ReservationId,
    pool_id: PoolId,
    class: Option<AdmissionClass>,
    amount: i64,
    owner: Option<ExecutionOwner>,
) -> CapacityReservationRequest {
    CapacityReservationRequest {
        reservation_id,
        pool_id,
        execution_owner: owner,
        owner_type: "agent_invocation".to_owned(),
        owner_id: reservation_id.to_string(),
        admission_class: class,
        amount,
    }
}

fn insert_mismatch_alert(tx: &Transaction<'_>, subject_kind: &str, subject_id: &str) {
    record_alert_tx(
        tx,
        TimestampMs::new(1_700_000_000_000),
        &NewAlertSpec {
            alert_id: format!("mismatch:{subject_kind}:{subject_id}"),
            kind: "accounting_mismatch".to_owned(),
            severity: AlertSeverity::Blocking,
            blocking: true,
            project_id: None,
            subject_kind: subject_kind.to_owned(),
            subject_id: subject_id.to_owned(),
            title: "Divergence comptable".to_owned(),
            summary: "Divergence detectee".to_owned(),
            reason_code: Some("ACCOUNTING_MISMATCH".to_owned()),
            evidence_ref: None,
            allowed_operations: vec!["reconcile".to_owned()],
        },
    )
    .unwrap();
}

#[test]
fn cldut_026_ensure_global_pool_cree_puis_idempotent_et_evite_collision_id() {
    let mut conn = open_schema_conn();
    let ids = SequentialUuidGenerator::new(0x0260_0001);

    // Premier appel : cree le pool d'execution global par defaut.
    {
        let tx = conn.transaction().unwrap();
        ensure_global_execution_pool_tx(&tx, &ids).unwrap();
        let pool_id = tx_global_execution_pool_id(&tx).unwrap().unwrap();
        assert_eq!(pool_id, PoolId::from_u128(1));
        let state = tx_read_execution_pool(&tx, pool_id).unwrap();
        assert_eq!(state.requested_limit, 5);
        assert_eq!(state.effective_limit, 5);
        assert_eq!(state.revision, 1);
        assert!(!state.admissions_frozen);
        assert!(!state.draining_to_limit);
        // Second appel : idempotent, revision inchangee.
        ensure_global_execution_pool_tx(&tx, &ids).unwrap();
        let after = tx_read_execution_pool(&tx, pool_id).unwrap();
        assert_eq!(after.revision, 1);
        tx.commit().unwrap();
    }

    // Si PoolId::from_u128(1) est deja pris par un autre pool_kind, un nouvel ID est alloue.
    let mut conn2 = open_schema_conn();
    let tx = conn2.transaction().unwrap();
    tx.execute(
        "INSERT INTO capacity_pools
         (pool_id, pool_kind, scope_key, unit, requested_limit, effective_limit, admissions_frozen, hard_limit, revision)
         VALUES (?1, 'terminal', 'global', 'slot', 2, 2, 0, 10, 1)",
        [PoolId::from_u128(1).to_string()],
    )
    .unwrap();
    ensure_global_execution_pool_tx(&tx, &ids).unwrap();
    let global_id = tx_global_execution_pool_id(&tx).unwrap().unwrap();
    assert_ne!(global_id, PoolId::from_u128(1));
    tx.commit().unwrap();
}

#[test]
fn cldut_026_configuration_pool_refuse_bornes_et_reserve_hard_incoherentes() {
    let mut conn = open_schema_conn();
    let pool_id = PoolId::from_u128(0x0260_0010);
    let tx = conn.transaction().unwrap();

    for bad_limit in [0, 51] {
        let mut p = sample_pool_params(pool_id);
        p.requested_limit = bad_limit;
        assert!(matches!(
            tx_configure_execution_pool(&tx, &p),
            Err(StoreError::ControlReserveIncoherent(_))
        ));
    }

    let mut bad_burst = sample_pool_params(pool_id);
    bad_burst.control_burst_limit = 0;
    assert!(matches!(
        tx_configure_execution_pool(&tx, &bad_burst),
        Err(StoreError::ControlReserveIncoherent(_))
    ));

    for bad_esc in [9, 601] {
        let mut p = sample_pool_params(pool_id);
        p.checkpoint_escalation_s = bad_esc;
        assert!(matches!(
            tx_configure_execution_pool(&tx, &p),
            Err(StoreError::ControlReserveIncoherent(_))
        ));
    }

    for bad_res in [0, 3] {
        let mut p = sample_pool_params(pool_id);
        p.requested_limit = 4;
        p.control_reserved_units = bad_res;
        assert!(matches!(
            tx_configure_execution_pool(&tx, &p),
            Err(StoreError::ControlReserveIncoherent(_))
        ));
    }

    let mut hard_one = sample_pool_params(pool_id);
    hard_one.requested_limit = 1;
    hard_one.control_reserve_mode = ControlReserveMode::Hard;
    hard_one.control_reserved_units = 1;
    assert!(matches!(
        tx_configure_execution_pool(&tx, &hard_one),
        Err(StoreError::ControlReserveIncoherent(_))
    ));

    // Limite 2 en mode Hard avec 1 unite reservee est valide.
    hard_one.requested_limit = 2;
    let ok = tx_configure_execution_pool(&tx, &hard_one).unwrap();
    assert_eq!(ok.requested_limit, 2);
    assert_eq!(ok.effective_limit, 2);
}

#[test]
fn cldut_026_baisse_limite_sous_occupation_gele_admissions_puis_drainage_degele() {
    let mut conn = open_schema_conn();
    let pool_id = PoolId::from_u128(0x0260_0020);
    let auth = AuthorityGeneration::from_u128(1);
    let epoch = DaemonEpoch::new(1);
    let now = TimestampMs::new(1_700_000_000_000);
    let r1 = ReservationId::from_u128(0x2601);
    let r2 = ReservationId::from_u128(0x2602);
    let r3 = ReservationId::from_u128(0x2603);
    let r4 = ReservationId::from_u128(0x2604);

    let tx = conn.transaction().unwrap();
    assert!(matches!(
        tx_read_execution_pool(&tx, pool_id),
        Err(StoreError::NotFound(_))
    ));
    tx_configure_execution_pool(&tx, &sample_pool_params(pool_id)).unwrap();
    for rid in [r1, r2, r3] {
        tx_reserve_capacity(
            &tx,
            auth,
            epoch,
            now,
            &capacity_req(rid, pool_id, Some(AdmissionClass::Work), 1, None),
        )
        .unwrap();
    }

    // Baisse sous l'occupation (2 < 3) : effective_limit reste 4 et admissions_frozen passe a true.
    let mut lowered = sample_pool_params(pool_id);
    lowered.requested_limit = 2;
    let draining = tx_configure_execution_pool(&tx, &lowered).unwrap();
    assert_eq!(draining.requested_limit, 2);
    assert_eq!(draining.effective_limit, 4);
    assert!(draining.admissions_frozen);
    assert!(draining.draining_to_limit);
    assert_eq!(draining.current_occupation, 3);
    assert_eq!(draining.revision, 2);

    let reread = tx_read_execution_pool(&tx, pool_id).unwrap();
    assert!(reread.draining_to_limit);

    // Nouvelle admission bloquee tant que le drainage est actif.
    assert!(matches!(
        tx_reserve_capacity(
            &tx,
            auth,
            epoch,
            now,
            &capacity_req(r4, pool_id, Some(AdmissionClass::Control), 1, None),
        ),
        Err(StoreError::CapacityBlocked(_))
    ));

    // Liberation d'une reservation : occupation = 2 <= requested_limit(2) -> degele automatiquement.
    tx_release_capacity_reservation_verified(&tx, TimestampMs::new(1_700_000_001_000), r1).unwrap();
    let drained = tx_read_execution_pool(&tx, pool_id).unwrap();
    assert_eq!(drained.effective_limit, 2);
    assert!(!drained.admissions_frozen);
    assert!(!drained.draining_to_limit);
    assert_eq!(drained.current_occupation, 2);

    // Reconfiguration au-dessus de l'occupation maintient non gele.
    let mut raised = sample_pool_params(pool_id);
    raised.requested_limit = 4;
    let open = tx_configure_execution_pool(&tx, &raised).unwrap();
    assert_eq!(open.effective_limit, 4);
    assert!(!open.admissions_frozen);
}

#[test]
fn cldut_026_mode_hard_protege_reserve_controle_et_enregistre_proprietaires() {
    let mut conn = open_schema_conn();
    let pool_id = PoolId::from_u128(0x0260_0030);
    let auth = AuthorityGeneration::from_u128(2);
    let epoch = DaemonEpoch::new(3);
    let now = TimestampMs::new(1_700_000_000_000);

    let tx = conn.transaction().unwrap();
    let mut params_hard = sample_pool_params(pool_id);
    params_hard.requested_limit = 4;
    params_hard.control_reserve_mode = ControlReserveMode::Hard;
    params_hard.control_reserved_units = 2;
    tx_configure_execution_pool(&tx, &params_hard).unwrap();

    // Erreurs de pre-controle.
    assert!(matches!(
        tx_reserve_capacity(
            &tx,
            auth,
            epoch,
            now,
            &capacity_req(
                ReservationId::from_u128(1),
                pool_id,
                Some(AdmissionClass::Work),
                0,
                None
            ),
        ),
        Err(StoreError::InvalidArgument { .. })
    ));
    assert!(matches!(
        tx_reserve_capacity(
            &tx,
            auth,
            epoch,
            now,
            &capacity_req(
                ReservationId::from_u128(2),
                PoolId::from_u128(999),
                Some(AdmissionClass::Work),
                1,
                None
            ),
        ),
        Err(StoreError::NotFound(_))
    ));
    assert!(matches!(
        tx_reserve_capacity(
            &tx,
            auth,
            epoch,
            now,
            &capacity_req(ReservationId::from_u128(3), pool_id, None, 1, None),
        ),
        Err(StoreError::InvariantViolation(_))
    ));

    // Deux unites Work consomment la part non reservee (4 - 2 = 2).
    tx_reserve_capacity(
        &tx,
        auth,
        epoch,
        now,
        &capacity_req(
            ReservationId::from_u128(0x31),
            pool_id,
            Some(AdmissionClass::Work),
            1,
            Some(ExecutionOwner::AgentInvocation {
                invocation_id: InvocationId::from_u128(0x101),
                attempt_id: Some(AttemptId::from_u128(0x201)),
            }),
        ),
    )
    .unwrap();
    tx_reserve_capacity(
        &tx,
        auth,
        epoch,
        now,
        &capacity_req(
            ReservationId::from_u128(0x32),
            pool_id,
            Some(AdmissionClass::Work),
            1,
            Some(ExecutionOwner::ReplayWorker {
                replay_worker_id: ReplayWorkerId::from_u128(0x301),
            }),
        ),
    )
    .unwrap();

    // Une 3e unite Work ne peut pas entamer la reserve dure controle.
    assert!(matches!(
        tx_reserve_capacity(
            &tx,
            auth,
            epoch,
            now,
            &capacity_req(
                ReservationId::from_u128(0x33),
                pool_id,
                Some(AdmissionClass::Work),
                1,
                None
            ),
        ),
        Err(StoreError::CapacityBlocked(_))
    ));

    // Les deux slots restants restent disponibles pour Control (y compris ProviderProbe).
    tx_reserve_capacity(
        &tx,
        auth,
        epoch,
        now,
        &capacity_req(
            ReservationId::from_u128(0x34),
            pool_id,
            Some(AdmissionClass::Control),
            2,
            Some(ExecutionOwner::ProviderProbe {
                provider_probe_id: ProviderProbeId::from_u128(0x401),
            }),
        ),
    )
    .unwrap();

    // Saturation complete (4 + 1 > 4).
    assert!(matches!(
        tx_reserve_capacity(
            &tx,
            auth,
            epoch,
            now,
            &capacity_req(
                ReservationId::from_u128(0x35),
                pool_id,
                Some(AdmissionClass::Control),
                1,
                None
            ),
        ),
        Err(StoreError::CapacityBlocked(_))
    ));

    let owners_count: i64 = tx
        .query_row(
            "SELECT COUNT(*) FROM execution_reservation_owners",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(owners_count, 3);
}

#[test]
fn cldut_026_divergence_comptable_pool_bloque_et_empeche_degel_au_drainage() {
    let mut conn = open_schema_conn();
    let pool_id = PoolId::from_u128(0x0260_0040);
    let auth = AuthorityGeneration::from_u128(1);
    let epoch = DaemonEpoch::new(1);
    let now = TimestampMs::new(1_700_000_000_000);
    let r1 = ReservationId::from_u128(0x41);
    let r2 = ReservationId::from_u128(0x42);

    let tx = conn.transaction().unwrap();
    tx_configure_execution_pool(&tx, &sample_pool_params(pool_id)).unwrap();
    tx_reserve_capacity(
        &tx,
        auth,
        epoch,
        now,
        &capacity_req(r1, pool_id, Some(AdmissionClass::Work), 1, None),
    )
    .unwrap();
    tx_reserve_capacity(
        &tx,
        auth,
        epoch,
        now,
        &capacity_req(r2, pool_id, Some(AdmissionClass::Work), 1, None),
    )
    .unwrap();

    let mut lowered = sample_pool_params(pool_id);
    lowered.requested_limit = 1;
    tx_configure_execution_pool(&tx, &lowered).unwrap();
    insert_mismatch_alert(&tx, "capacity_pool", &pool_id.to_string());

    // Divergence active : erreur specifique AccountingMismatch.
    assert!(matches!(
        tx_reserve_capacity(
            &tx,
            auth,
            epoch,
            now,
            &capacity_req(
                ReservationId::from_u128(0x43),
                pool_id,
                Some(AdmissionClass::Control),
                1,
                None
            ),
        ),
        Err(StoreError::AccountingMismatch(_))
    ));

    // Liberation de r1 : occ (1) <= req_lim (1) -> effective_limit descend a 1, mais reste GELE.
    tx_release_capacity_reservation_verified(&tx, now, r1).unwrap();
    let after_first = tx_read_execution_pool(&tx, pool_id).unwrap();
    assert_eq!(after_first.effective_limit, 1);
    assert!(after_first.admissions_frozen);

    // Seconde liberation alors que req_lim == eff_lim et alerte active : reste gele.
    tx_release_capacity_reservation_verified(&tx, now, r2).unwrap();
    let after_second = tx_read_execution_pool(&tx, pool_id).unwrap();
    assert!(after_second.admissions_frozen);
    assert_eq!(after_second.current_occupation, 0);
}

#[test]
fn cldut_026_liberation_execution_exige_preuve_non_demarrage_ou_pool_non_execution() {
    let mut conn = open_schema_conn();
    let exec_pool = PoolId::from_u128(0x0260_0050);
    let term_pool = PoolId::from_u128(0x0260_0051);
    let auth = AuthorityGeneration::from_u128(1);
    let epoch = DaemonEpoch::new(1);
    let now = TimestampMs::new(1_700_000_000_000);
    let inv_queued = InvocationId::from_u128(0x501);
    let res_unstarted = ReservationId::from_u128(0x51);
    let res_started = ReservationId::from_u128(0x52);
    let res_term = ReservationId::from_u128(0x53);

    let tx = conn.transaction().unwrap();
    tx_configure_execution_pool(&tx, &sample_pool_params(exec_pool)).unwrap();
    tx.execute(
        "INSERT INTO capacity_pools
         (pool_id, pool_kind, scope_key, unit, requested_limit, effective_limit, admissions_frozen, hard_limit, revision)
         VALUES (?1, 'terminal', 'global', 'slot', 2, 2, 0, 10, 1)",
        [term_pool.to_string()],
    )
    .unwrap();
    tx.execute(
        "INSERT INTO invocations
         (invocation_id, agent_id, session_id, trigger_event_id, effective_bundle_hash, context_manifest_id, state, admission_class, revision, created_at_ms)
         VALUES (?1, 'ag-1', 'sess-1', 'ev-1', 'sha256:00', 'm-1', 'queued', 'work', 1, ?2)",
        params![inv_queued.to_string(), now.as_i64()],
    )
    .unwrap();

    // Reservation liee a une invocation queued sans tentative ni action : liberation directe admise.
    tx_reserve_capacity(
        &tx,
        auth,
        epoch,
        now,
        &CapacityReservationRequest {
            reservation_id: res_unstarted,
            pool_id: exec_pool,
            execution_owner: Some(ExecutionOwner::AgentInvocation {
                invocation_id: inv_queued,
                attempt_id: None,
            }),
            owner_type: "agent_invocation".to_owned(),
            owner_id: inv_queued.to_string(),
            admission_class: Some(AdmissionClass::Work),
            amount: 1,
        },
    )
    .unwrap();
    tx_release_capacity_reservation(&tx, now, res_unstarted).unwrap();

    // Reservation execution avec attempt_id ou sans preuve de non-demarrage : refusee.
    tx_reserve_capacity(
        &tx,
        auth,
        epoch,
        now,
        &capacity_req(
            res_started,
            exec_pool,
            Some(AdmissionClass::Work),
            1,
            Some(ExecutionOwner::AgentInvocation {
                invocation_id: inv_queued,
                attempt_id: Some(AttemptId::from_u128(0x599)),
            }),
        ),
    )
    .unwrap();
    assert!(matches!(
        tx_release_capacity_reservation(&tx, now, res_started),
        Err(StoreError::InvalidArgument { .. })
    ));

    // Pool non-execution : reservation sans admission_class et liberation directe admises.
    tx_reserve_capacity(
        &tx,
        auth,
        epoch,
        now,
        &CapacityReservationRequest {
            reservation_id: res_term,
            pool_id: term_pool,
            execution_owner: None,
            owner_type: "terminal".to_owned(),
            owner_id: "term-1".to_owned(),
            admission_class: None,
            amount: 1,
        },
    )
    .unwrap();
    tx_release_capacity_reservation(&tx, now, res_term).unwrap();

    // Double liberation -> NotFound.
    assert!(matches!(
        tx_release_capacity_reservation_verified(&tx, now, res_term),
        Err(StoreError::NotFound(_))
    ));
}

#[test]
fn cldut_026_comptes_budget_upsert_et_lecture_conservent_depense_et_reserve() {
    let mut conn = open_schema_conn();
    let acc_global = AccountId::from_u128(0x601);
    let acc_project = AccountId::from_u128(0x602);
    let acc_provider = AccountId::from_u128(0x603);
    let ids = SequentialUuidGenerator::new(0x0260_0060);

    let tx = conn.transaction().unwrap();
    assert!(matches!(
        tx_read_budget_account(&tx, acc_global),
        Err(StoreError::NotFound(_))
    ));
    tx_upsert_budget_account(
        &tx,
        acc_global,
        BudgetScopeType::Global,
        "global",
        "USD",
        MicrosAmount::new(10_000),
    )
    .unwrap();
    tx_upsert_budget_account(
        &tx,
        acc_project,
        BudgetScopeType::Project,
        "proj-1",
        "USD",
        MicrosAmount::new(5_000),
    )
    .unwrap();
    tx_upsert_budget_account(
        &tx,
        acc_provider,
        BudgetScopeType::Provider,
        "openai",
        "USD",
        MicrosAmount::new(2_000),
    )
    .unwrap();

    // Reserver puis regler une partie sur acc_global avant de relever le plafond.
    let act1 = ActionId::from_u128(0x610);
    let act2 = ActionId::from_u128(0x611);
    for (act, amt) in [(act1, 1_500), (act2, 800)] {
        tx_reserve_budgets(
            &tx,
            &ids,
            &BudgetReservationRequest {
                action_id: act,
                model_id: "m".to_owned(),
                pricing_version: "v1".to_owned(),
                pricing_status: PricingCheckStatus::Valid,
                max_request_hash: Sha256Digest::from_bytes(b"req"),
                charges: vec![BudgetAccountCharge {
                    account_id: acc_global,
                    max_micros: MicrosAmount::new(amt),
                }],
            },
        )
        .unwrap();
    }
    tx_settle_action_budget(&tx, act1, MicrosAmount::new(1_200)).unwrap();

    let updated = tx_upsert_budget_account(
        &tx,
        acc_global,
        BudgetScopeType::Global,
        "global",
        "USD",
        MicrosAmount::new(20_000),
    )
    .unwrap();
    assert_eq!(updated.limit_micros, MicrosAmount::new(20_000));
    assert_eq!(updated.spent_micros, MicrosAmount::new(1_200));
    assert_eq!(updated.reserved_micros, MicrosAmount::new(800));

    assert_eq!(
        tx_read_budget_account(&tx, acc_global).unwrap().scope_type,
        BudgetScopeType::Global
    );
    assert_eq!(
        tx_read_budget_account(&tx, acc_project).unwrap().scope_type,
        BudgetScopeType::Project
    );
    assert_eq!(
        tx_read_budget_account(&tx, acc_provider)
            .unwrap()
            .scope_type,
        BudgetScopeType::Provider
    );
}

#[test]
fn cldut_026_reservation_budget_tarification_manquante_ou_perimee() {
    let mut conn = open_schema_conn();
    let acc = AccountId::from_u128(0x701);
    let ids = SequentialUuidGenerator::new(0x0260_0070);
    let tx = conn.transaction().unwrap();
    tx_upsert_budget_account(
        &tx,
        acc,
        BudgetScopeType::Global,
        "global",
        "USD",
        MicrosAmount::new(5_000),
    )
    .unwrap();

    let make_req = |action: u128, status: PricingCheckStatus| BudgetReservationRequest {
        action_id: ActionId::from_u128(action),
        model_id: "remote-model".to_owned(),
        pricing_version: "2026-01".to_owned(),
        pricing_status: status,
        max_request_hash: Sha256Digest::from_bytes(b"pricing"),
        charges: vec![BudgetAccountCharge {
            account_id: acc,
            max_micros: MicrosAmount::new(500),
        }],
    };

    assert!(matches!(
        tx_reserve_budgets(&tx, &ids, &make_req(1, PricingCheckStatus::Missing)),
        Err(StoreError::PricingUnknown { .. })
    ));
    assert!(matches!(
        tx_reserve_budgets(
            &tx,
            &ids,
            &make_req(
                2,
                PricingCheckStatus::Stale {
                    stale_policy_warn: false
                }
            )
        ),
        Err(StoreError::PricingStale { .. })
    ));
    assert_eq!(
        tx_read_budget_account(&tx, acc).unwrap().reserved_micros,
        MicrosAmount::ZERO
    );

    // En politique warn, un tarif perime est autorise et debite la reserve.
    tx_reserve_budgets(
        &tx,
        &ids,
        &make_req(
            3,
            PricingCheckStatus::Stale {
                stale_policy_warn: true,
            },
        ),
    )
    .unwrap();
    assert_eq!(
        tx_read_budget_account(&tx, acc).unwrap().reserved_micros,
        MicrosAmount::new(500)
    );
}

#[test]
fn cldut_026_reservation_budget_multi_comptes_tout_ou_rien_et_bornes() {
    let mut conn = open_schema_conn();
    let acc_a = AccountId::from_u128(0x801);
    let acc_b = AccountId::from_u128(0x802);
    let acc_missing = AccountId::from_u128(0x803);
    let ids = SequentialUuidGenerator::new(0x0260_0080);

    let tx = conn.transaction().unwrap();
    tx_upsert_budget_account(
        &tx,
        acc_a,
        BudgetScopeType::Global,
        "global",
        "USD",
        MicrosAmount::new(1_000),
    )
    .unwrap();
    tx_upsert_budget_account(
        &tx,
        acc_b,
        BudgetScopeType::Project,
        "p1",
        "USD",
        MicrosAmount::new(500),
    )
    .unwrap();

    // Echec sur le second compte (depassement 501 > 500) : le premier compte reste intact (0).
    let err_exhausted = tx_reserve_budgets(
        &tx,
        &ids,
        &BudgetReservationRequest {
            action_id: ActionId::from_u128(0x810),
            model_id: "m".to_owned(),
            pricing_version: "v1".to_owned(),
            pricing_status: PricingCheckStatus::Valid,
            max_request_hash: Sha256Digest::from_bytes(b"h1"),
            charges: vec![
                BudgetAccountCharge {
                    account_id: acc_a,
                    max_micros: MicrosAmount::new(600),
                },
                BudgetAccountCharge {
                    account_id: acc_b,
                    max_micros: MicrosAmount::new(501),
                },
            ],
        },
    );
    assert!(matches!(
        err_exhausted,
        Err(StoreError::BudgetExhausted { .. })
    ));
    assert_eq!(
        tx_read_budget_account(&tx, acc_a).unwrap().reserved_micros,
        MicrosAmount::ZERO
    );

    // Second compte inexistant : tout ou rien, acc_a reste a 0.
    let err_missing = tx_reserve_budgets(
        &tx,
        &ids,
        &BudgetReservationRequest {
            action_id: ActionId::from_u128(0x811),
            model_id: "m".to_owned(),
            pricing_version: "v1".to_owned(),
            pricing_status: PricingCheckStatus::Valid,
            max_request_hash: Sha256Digest::from_bytes(b"h2"),
            charges: vec![
                BudgetAccountCharge {
                    account_id: acc_a,
                    max_micros: MicrosAmount::new(100),
                },
                BudgetAccountCharge {
                    account_id: acc_missing,
                    max_micros: MicrosAmount::new(10),
                },
            ],
        },
    );
    assert!(matches!(err_missing, Err(StoreError::NotFound(_))));
    assert_eq!(
        tx_read_budget_account(&tx, acc_a).unwrap().reserved_micros,
        MicrosAmount::ZERO
    );

    // Alerte divergence comptable sur acc_b : blocage tout ou rien.
    insert_mismatch_alert(&tx, "budget_account", &acc_b.to_string());
    let err_mismatch = tx_reserve_budgets(
        &tx,
        &ids,
        &BudgetReservationRequest {
            action_id: ActionId::from_u128(0x812),
            model_id: "m".to_owned(),
            pricing_version: "v1".to_owned(),
            pricing_status: PricingCheckStatus::Valid,
            max_request_hash: Sha256Digest::from_bytes(b"h3"),
            charges: vec![
                BudgetAccountCharge {
                    account_id: acc_a,
                    max_micros: MicrosAmount::new(100),
                },
                BudgetAccountCharge {
                    account_id: acc_b,
                    max_micros: MicrosAmount::new(100),
                },
            ],
        },
    );
    assert!(matches!(
        err_mismatch,
        Err(StoreError::AccountingMismatch(_))
    ));
    assert_eq!(
        tx_read_budget_account(&tx, acc_a).unwrap().reserved_micros,
        MicrosAmount::ZERO
    );

    // Desactiver l'alerte puis verifier la borne exacte (1000 == 1000 OK, +1 KO).
    tx.execute("UPDATE alerts SET state = 'resolved'", [])
        .unwrap();
    tx_reserve_budgets(
        &tx,
        &ids,
        &BudgetReservationRequest {
            action_id: ActionId::from_u128(0x813),
            model_id: "m".to_owned(),
            pricing_version: "v1".to_owned(),
            pricing_status: PricingCheckStatus::Valid,
            max_request_hash: Sha256Digest::from_bytes(b"h4"),
            charges: vec![
                BudgetAccountCharge {
                    account_id: acc_a,
                    max_micros: MicrosAmount::new(1_000),
                },
                BudgetAccountCharge {
                    account_id: acc_b,
                    max_micros: MicrosAmount::new(500),
                },
            ],
        },
    )
    .unwrap();
    assert!(matches!(
        tx_reserve_budgets(
            &tx,
            &ids,
            &BudgetReservationRequest {
                action_id: ActionId::from_u128(0x814),
                model_id: "m".to_owned(),
                pricing_version: "v1".to_owned(),
                pricing_status: PricingCheckStatus::Valid,
                max_request_hash: Sha256Digest::from_bytes(b"h5"),
                charges: vec![BudgetAccountCharge {
                    account_id: acc_a,
                    max_micros: MicrosAmount::new(1),
                }],
            }
        ),
        Err(StoreError::BudgetExhausted { .. })
    ));
}

#[test]
fn cldut_026_cycle_vie_budget_held_unknown_settle_et_release() {
    let mut conn = open_schema_conn();
    let acc1 = AccountId::from_u128(0x901);
    let acc2 = AccountId::from_u128(0x902);
    let act1 = ActionId::from_u128(0x910);
    let act2 = ActionId::from_u128(0x911);
    let ids = SequentialUuidGenerator::new(0x0260_0090);

    let tx = conn.transaction().unwrap();
    tx_upsert_budget_account(
        &tx,
        acc1,
        BudgetScopeType::Global,
        "global",
        "USD",
        MicrosAmount::new(10_000),
    )
    .unwrap();
    tx_upsert_budget_account(
        &tx,
        acc2,
        BudgetScopeType::Project,
        "p1",
        "USD",
        MicrosAmount::new(10_000),
    )
    .unwrap();

    tx_reserve_budgets(
        &tx,
        &ids,
        &BudgetReservationRequest {
            action_id: act1,
            model_id: "m".to_owned(),
            pricing_version: "v1".to_owned(),
            pricing_status: PricingCheckStatus::Valid,
            max_request_hash: Sha256Digest::from_bytes(b"a1"),
            charges: vec![
                BudgetAccountCharge {
                    account_id: acc1,
                    max_micros: MicrosAmount::new(500),
                },
                BudgetAccountCharge {
                    account_id: acc2,
                    max_micros: MicrosAmount::new(500),
                },
            ],
        },
    )
    .unwrap();

    // Passage held -> unknown ; second appel refuse car plus held.
    tx_mark_action_budget_unknown(&tx, act1).unwrap();
    assert!(matches!(
        tx_mark_action_budget_unknown(&tx, act1),
        Err(StoreError::NotFound(_))
    ));

    // Reglement depuis unknown : spent += 320, reserved retombe a 0 sur les deux comptes.
    tx_settle_action_budget(&tx, act1, MicrosAmount::new(320)).unwrap();
    for acc in [acc1, acc2] {
        let snap = tx_read_budget_account(&tx, acc).unwrap();
        assert_eq!(snap.spent_micros, MicrosAmount::new(320));
        assert_eq!(snap.reserved_micros, MicrosAmount::ZERO);
    }
    // Reglement en double refuse.
    assert!(matches!(
        tx_settle_action_budget(&tx, act1, MicrosAmount::new(10)),
        Err(StoreError::NotFound(_))
    ));
    // Liberation apres reglement : 0 ouvert -> release_if_open=0 et release=NotFound.
    assert_eq!(tx_release_action_budget_if_open(&tx, act1).unwrap(), 0);
    assert!(matches!(
        tx_release_action_budget(&tx, act1),
        Err(StoreError::NotFound(_))
    ));

    // Liberation d'une reservation ouverte (act2).
    tx_reserve_budgets(
        &tx,
        &ids,
        &BudgetReservationRequest {
            action_id: act2,
            model_id: "m".to_owned(),
            pricing_version: "v1".to_owned(),
            pricing_status: PricingCheckStatus::Valid,
            max_request_hash: Sha256Digest::from_bytes(b"a2"),
            charges: vec![BudgetAccountCharge {
                account_id: acc1,
                max_micros: MicrosAmount::new(400),
            }],
        },
    )
    .unwrap();
    tx_release_action_budget(&tx, act2).unwrap();
    assert_eq!(
        tx_read_budget_account(&tx, acc1).unwrap().reserved_micros,
        MicrosAmount::ZERO
    );
}

#[test]
fn cldut_026_cout_sonde_tarifiee_arrondi_plafond_et_inconnus_jamais_zero() {
    let base_price = InlineProviderPrice {
        currency: "USD".to_owned(),
        input_micros_per_million: Some(1_000_000),
        cached_input_micros_per_million: Some(250_000),
        cache_write_micros_per_million: Some(500_000),
        output_micros_per_million: Some(2_000_000),
        observed_at_ms: 1_700_000_000_000,
        valid_until_ms: 1_800_000_000_000,
        source_url: None,
    };
    let base_usage = ProbeUsage {
        input: Some(10),
        output: Some(5),
        cached_input: Some(4),
        cache_write: Some(2),
        reasoning: None,
    };

    // Devise non USD -> inconnu (None).
    let mut eur = base_price.clone();
    eur.currency = "EUR".to_owned();
    assert_eq!(priced_probe_cost(&base_usage, &eur), None);

    // Jetons ou taux manquants -> None (jamais 0).
    let mut no_in = base_usage.clone();
    no_in.input = None;
    assert_eq!(priced_probe_cost(&no_in, &base_price), None);

    let mut no_cache_rate = base_price.clone();
    no_cache_rate.cached_input_micros_per_million = None;
    assert_eq!(priced_probe_cost(&base_usage, &no_cache_rate), None);

    // 0 jeton de cache avec taux de cache absent : autorise (0 * inconnu ne bloque pas).
    let zero_cache = ProbeUsage {
        input: Some(1),
        output: Some(0),
        cached_input: Some(0),
        cache_write: Some(0),
        reasoning: None,
    };
    let mut minimal_price = base_price.clone();
    minimal_price.input_micros_per_million = Some(1);
    minimal_price.cached_input_micros_per_million = None;
    minimal_price.cache_write_micros_per_million = None;
    // Arrondi vers le haut : 1 * 1 / 1_000_000 -> 1 micro (jamais arrondi a 0).
    assert_eq!(
        priced_probe_cost(&zero_cache, &minimal_price),
        Some(MicrosAmount::new(1))
    );

    // Calcul complet : (10*1M + 5*2M + 4*250k + 2*500k) / 1M = 22 micros exacts.
    assert_eq!(
        priced_probe_cost(&base_usage, &base_price),
        Some(MicrosAmount::new(22))
    );
}
