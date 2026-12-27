// SPDX-License-Identifier: Apache-2.0
#![expect(
    clippy::unwrap_used,
    reason = "Assertions deterministes de tests unitaires CLDUT-033"
)]

use std::collections::BTreeMap;
use std::sync::atomic::Ordering;
use std::time::Duration;

use rusqlite::{Connection, params};
use tempfile::tempdir;
use unleash_domain::{
    AccountId, ActionId, AdmissionClass, AuthorityGeneration, DaemonEpoch, DaemonMode, Fence,
    InvocationId, LeaseId, MicrosAmount, PoolId, ProjectId, ReplayWorkerId, ReservationId,
    Revision, Sha256Digest, TimestampMs, WaitReason,
};
use uuid::Uuid;

use super::*;
use crate::budgets::{
    BudgetAccountCharge, BudgetReservationRequest, CapacityPoolState, ExecutionPoolParams,
    PricingCheckStatus,
};
use crate::config::StoreConfig;

fn open_admission_db() -> (Connection, tempfile::TempDir, StoreConfig, DaemonStateRow) {
    let dir = tempdir().unwrap();
    let cfg = StoreConfig::new(dir.path());
    let conn = Connection::open_in_memory().unwrap();
    conn.execute_batch("PRAGMA foreign_keys = OFF;").unwrap();
    conn.execute_batch(include_str!("../schema.sql")).unwrap();
    let auth = AuthorityGeneration::from_u128(0x3370_0001);
    let stream_id = Uuid::from_u128(0x3370_0002);
    conn.execute(
        "INSERT INTO daemon_state
         (singleton, owner_uid, authority_generation, daemon_epoch, daemon_instance_id,
          boot_identity, stream_id, schema_version, mode, revision, started_at_ms)
         VALUES (1, 501, ?1, 2, '00000000-0000-0000-0000-000000003371', 'boot-adm', ?2, 39, 'ready', 1, 1700000000000)",
        params![auth.to_string(), stream_id.to_string()],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO principals(principal_id, principal_kind, actor_id, state, created_at_ms)
         VALUES ('svc:observer', 'service', 'svc:observer', 'active', 1700000000000),
                ('user:alice', 'user', 'uid:alice', 'active', 1700000000000),
                (?1, 'service', ?1, 'active', 1700000000000)",
        [INVOCATION_ELIGIBILITY_OBSERVER_PRINCIPAL],
    )
    .unwrap();
    let daemon = crate::commands::read_daemon_state_conn(&conn).unwrap();
    (conn, dir, cfg, daemon)
}

fn seed_live_object(tx: &Transaction<'_>, hash: Sha256Digest) {
    tx.execute(
        "INSERT OR IGNORE INTO object_records
         (object_hash, object_generation, relative_path, byte_length, media_type, state, created_at_ms)
         VALUES (?1, 1, ?2, 12, 'application/json', 'live', 1700000000000)",
        params![hash.to_string(), format!("obj/{hash}")],
    )
    .unwrap();
}

fn seed_queued_invocation(
    tx: &Transaction<'_>,
    inv: InvocationId,
    class: &str,
    rev: i64,
    now: TimestampMs,
) {
    tx.execute(
        "INSERT INTO invocations
         (invocation_id, agent_id, session_id, trigger_event_id, effective_bundle_hash,
          context_manifest_id, state, admission_class, revision, created_at_ms, queued_at_ms)
         VALUES (?1, ?5, 'sess-1', 'ev-1', 'sha256:00', 'm-1', 'queued', ?2, ?3, ?4, ?4)",
        params![
            inv.to_string(),
            class,
            rev,
            now.as_i64(),
            format!("ag-{inv}")
        ],
    )
    .unwrap();
}

#[test]
fn cldut_033_eligibilite_courante_expiration_exacte_et_non_revivification() {
    let (mut conn, _dir, _cfg, daemon) = open_admission_db();
    let inv = InvocationId::from_u128(0x3381);
    let binding = eligibility_binding(
        AdmissionUnit::Invocation(inv),
        Revision::new(1),
        &daemon,
        Revision::new(0),
    );
    let now = TimestampMs::new(1_700_000_050_000);
    let ev_old_valid = Uuid::from_u128(0x3382);
    let ev_new_expired = Uuid::from_u128(0x3383);
    let ev_urgent = Uuid::from_u128(0x3384);
    let hash = Sha256Digest::from_bytes(b"obs-1");

    let tx = conn.transaction().unwrap();
    seed_live_object(&tx, hash);

    // 1. Observation future ordinaire -> retournee.
    tx.execute(
        "INSERT INTO evidence(evidence_id, kind, snapshot_ref, object_hash, producer_id, observed_at_ms, schema_version, availability)
         VALUES (?1, 'observation', ?2, ?3, 'svc:observer', ?4, 1, 'available')",
        params![ev_old_valid.to_string(), &binding, hash.to_string(), now.as_i64()],
    )
    .unwrap();
    tx.execute(
        "INSERT INTO admission_eligibility_observations(evidence_id, valid_until_ms, urgency)
         VALUES (?1, ?2, 'ordinary')",
        params![ev_old_valid.to_string(), now.as_i64() + 60_000],
    )
    .unwrap();
    let cur = current_eligibility(&tx, &binding, now).unwrap().unwrap();
    assert_eq!(cur.evidence, ev_old_valid);
    assert_eq!(cur.urgency, AdmissionUrgency::Ordinary);

    // 2. Une observation plus recente expiree exactement a now (valid_until == now) NE DOIT JAMAIS
    //    ressusciter l'observation anterieure encore dans le futur.
    tx.execute(
        "INSERT INTO evidence(evidence_id, kind, snapshot_ref, object_hash, producer_id, observed_at_ms, schema_version, availability)
         VALUES (?1, 'observation', ?2, ?3, 'svc:observer', ?4, 1, 'available')",
        params![ev_new_expired.to_string(), &binding, hash.to_string(), now.as_i64()],
    )
    .unwrap();
    tx.execute(
        "INSERT INTO admission_eligibility_observations(evidence_id, valid_until_ms, urgency)
         VALUES (?1, ?2, 'ordinary')",
        params![ev_new_expired.to_string(), now.as_i64()],
    )
    .unwrap();
    assert!(current_eligibility(&tx, &binding, now).unwrap().is_none());

    // 3. Observation plus recente urgente valide -> retournee avec UrgentControl.
    tx.execute(
        "INSERT INTO evidence(evidence_id, kind, snapshot_ref, object_hash, producer_id, observed_at_ms, schema_version, availability)
         VALUES (?1, 'observation', ?2, ?3, 'svc:observer', ?4, 1, 'available')",
        params![ev_urgent.to_string(), &binding, hash.to_string(), now.as_i64()],
    )
    .unwrap();
    tx.execute(
        "INSERT INTO admission_eligibility_observations(evidence_id, valid_until_ms, urgency)
         VALUES (?1, ?2, 'urgent_control')",
        params![ev_urgent.to_string(), now.as_i64() + 1],
    )
    .unwrap();
    let cur_u = current_eligibility(&tx, &binding, now).unwrap().unwrap();
    assert_eq!(cur_u.evidence, ev_urgent);
    assert_eq!(cur_u.urgency, AdmissionUrgency::UrgentControl);
}

#[test]
fn cldut_033_enregistrement_eligibilite_expiration_rejeu_divergent_et_urgence() {
    let (mut conn, _dir, _cfg, daemon) = open_admission_db();
    let inv_work = InvocationId::from_u128(0x3391);
    let inv_ctrl = InvocationId::from_u128(0x3392);
    let now = TimestampMs::new(1_700_000_060_000);
    let hash1 = Sha256Digest::from_bytes(b"obs-rec-1");
    let hash2 = Sha256Digest::from_bytes(b"obs-rec-2");

    let tx = conn.transaction().unwrap();
    seed_live_object(&tx, hash1);
    seed_live_object(&tx, hash2);
    seed_queued_invocation(&tx, inv_work, "work", 1, now);
    seed_queued_invocation(&tx, inv_ctrl, "control", 1, now);
    let src_rev = revision(&tx).unwrap();

    let base = AdmissionEligibilityObservation {
        evidence_id: Uuid::from_u128(0x339A),
        observer_principal_id: "svc:observer".to_owned(),
        object_hash: hash1,
        unit: AdmissionUnit::Invocation(inv_work),
        unit_revision: Revision::new(1),
        source_revision: src_rev,
        authority_generation: daemon.authority_generation,
        daemon_epoch: daemon.daemon_epoch,
        valid_until: TimestampMs::new(now.as_i64() + 30_000),
        urgency: AdmissionUrgency::Ordinary,
    };

    // Expiration a l'instant exact (valid_until == now) -> refusee.
    let mut expired = base.clone();
    expired.valid_until = now;
    assert!(record_eligibility(&tx, now, &expired).is_err());

    // Source revision perimee -> RevisionConflict.
    let mut stale_src = base.clone();
    stale_src.source_revision = src_rev.next();
    assert!(matches!(
        record_eligibility(&tx, now, &stale_src),
        Err(StoreError::RevisionConflict { .. })
    ));

    // Revision d'unite perimee -> refusee.
    let mut stale_unit = base.clone();
    stale_unit.unit_revision = Revision::new(2);
    assert!(record_eligibility(&tx, now, &stale_unit).is_err());

    // Producteur humain (non service/system) -> refuse.
    let mut human_prod = base.clone();
    human_prod.evidence_id = Uuid::from_u128(0x339B);
    human_prod.observer_principal_id = "user:alice".to_owned();
    assert!(record_eligibility(&tx, now, &human_prod).is_err());

    // Urgence UrgentControl sur une unite Work -> refusee.
    let mut urgent_work = base.clone();
    urgent_work.evidence_id = Uuid::from_u128(0x339C);
    urgent_work.urgency = AdmissionUrgency::UrgentControl;
    assert!(record_eligibility(&tx, now, &urgent_work).is_err());

    // Enregistrement nominal + rejeu exact idempotent.
    record_eligibility(&tx, now, &base).unwrap();
    record_eligibility(&tx, now, &base).unwrap();

    // Rejeu divergent du meme evidence_id (objet, echeance ou producteur modifie) -> refuse.
    let mut div_hash = base.clone();
    div_hash.object_hash = hash2;
    assert!(record_eligibility(&tx, now, &div_hash).is_err());

    let mut div_prod = base.clone();
    div_prod.observer_principal_id = INVOCATION_ELIGIBILITY_OBSERVER_PRINCIPAL.to_owned();
    assert!(record_eligibility(&tx, now, &div_prod).is_err());

    let mut div_until = base.clone();
    div_until.valid_until = TimestampMs::new(now.as_i64() + 90_000);
    assert!(record_eligibility(&tx, now, &div_until).is_err());

    // UrgentControl sur unite Control -> admis ; rejeu avec urgency modifiee -> refuse.
    let mut ctrl_obs = base;
    ctrl_obs.evidence_id = Uuid::from_u128(0x339D);
    ctrl_obs.unit = AdmissionUnit::Invocation(inv_ctrl);
    ctrl_obs.urgency = AdmissionUrgency::UrgentControl;
    record_eligibility(&tx, now, &ctrl_obs).unwrap();
    let mut ctrl_div = ctrl_obs;
    ctrl_div.urgency = AdmissionUrgency::Ordinary;
    assert!(record_eligibility(&tx, now, &ctrl_div).is_err());
}

#[test]
fn cldut_033_autorite_horloge_incertaine_lignee_et_verification_eligibilite() {
    let (mut conn, _dir, cfg, daemon) = open_admission_db();
    let inv = InvocationId::from_u128(0x33A1);
    let now = TimestampMs::new(1_700_000_070_000);
    let hash = Sha256Digest::from_bytes(b"obs-auth");
    let tx = conn.transaction().unwrap();
    seed_live_object(&tx, hash);
    seed_queued_invocation(&tx, inv, "work", 1, now);
    let src_rev = revision(&tx).unwrap();

    // check_incarnation / check_lineage : mauvaise authority, mauvaise epoch, mode != Ready.
    assert!(matches!(
        check_incarnation(
            &daemon,
            AuthorityGeneration::from_u128(999),
            daemon.daemon_epoch
        ),
        Err(StoreError::StaleAuthorityGeneration { .. })
    ));
    assert!(matches!(
        check_incarnation(&daemon, daemon.authority_generation, DaemonEpoch::new(99)),
        Err(StoreError::StaleFence { .. })
    ));
    let mut draining = daemon.clone();
    draining.mode = DaemonMode::Draining;
    assert!(check_lineage(&draining, daemon.authority_generation, daemon.daemon_epoch).is_err());

    // admission_authority refuse horloge incertaine, accepte quand horloge certaine.
    let token = AdmissionSnapshotToken {
        authority_generation: daemon.authority_generation,
        daemon_epoch: daemon.daemon_epoch,
        inputs: src_rev,
        observations: Revision::INITIAL,
        valid_until: None,
    };
    cfg.clock_uncertain.store(true, Ordering::Release);
    assert!(admission_authority(&tx, &cfg, token).is_err());
    cfg.clock_uncertain.store(false, Ordering::Release);
    assert!(admission_authority(&tx, &cfg, token).is_ok());

    // verify_current_eligibility : producteur generique service OK ; observer principal exige references vivantes.
    let cand = AdmissionCandidate {
        unit: AdmissionUnit::Invocation(inv),
        revision: Revision::new(1),
        project_id: None,
        class: AdmissionClass::Work,
        queued_at: Some(now),
        eligibility_evidence: None,
        eligibility_valid_until: None,
        urgency: AdmissionUrgency::Ordinary,
    };
    let ev_svc = Uuid::from_u128(0x33A2);
    let ev_obs = Uuid::from_u128(0x33A3);
    record_eligibility(
        &tx,
        now,
        &AdmissionEligibilityObservation {
            evidence_id: ev_svc,
            observer_principal_id: "svc:observer".to_owned(),
            object_hash: hash,
            unit: cand.unit,
            unit_revision: cand.revision,
            source_revision: src_rev,
            authority_generation: daemon.authority_generation,
            daemon_epoch: daemon.daemon_epoch,
            valid_until: TimestampMs::new(now.as_i64() + 10_000),
            urgency: AdmissionUrgency::Ordinary,
        },
    )
    .unwrap();
    verify_current_eligibility(&tx, &cand, &daemon, src_rev, ev_svc).unwrap();

    record_eligibility(
        &tx,
        now,
        &AdmissionEligibilityObservation {
            evidence_id: ev_obs,
            observer_principal_id: INVOCATION_ELIGIBILITY_OBSERVER_PRINCIPAL.to_owned(),
            object_hash: hash,
            unit: cand.unit,
            unit_revision: cand.revision,
            source_revision: src_rev,
            authority_generation: daemon.authority_generation,
            daemon_epoch: daemon.daemon_epoch,
            valid_until: TimestampMs::new(now.as_i64() + 10_000),
            urgency: AdmissionUrgency::Ordinary,
        },
    )
    .unwrap();
    // Sans affectation vivante en base, l'observateur dedie refuse fail-closed.
    assert!(verify_current_eligibility(&tx, &cand, &daemon, src_rev, ev_obs).is_err());
}

#[test]
fn cldut_033_deltas_equite_rafale_et_proprietaire_budget() {
    let (mut conn, _dir, _cfg, daemon) = open_admission_db();
    let p1 = ProjectId::from_u128(0x33B1);
    let p2 = ProjectId::from_u128(0x33B2);
    let inv_ctrl = InvocationId::from_u128(0x33B3);
    let inv_work = InvocationId::from_u128(0x33B4);
    let now = TimestampMs::new(1_700_000_080_000);

    let c_ctrl = AdmissionCandidate {
        unit: AdmissionUnit::Invocation(inv_ctrl),
        revision: Revision::new(1),
        project_id: Some(p1),
        class: AdmissionClass::Control,
        queued_at: Some(now),
        eligibility_evidence: Some(Uuid::from_u128(1)),
        eligibility_valid_until: Some(TimestampMs::new(now.as_i64() + 1000)),
        urgency: AdmissionUrgency::Ordinary,
    };
    let c_work = AdmissionCandidate {
        unit: AdmissionUnit::Invocation(inv_work),
        revision: Revision::new(1),
        project_id: Some(p2),
        class: AdmissionClass::Work,
        queued_at: Some(now),
        eligibility_evidence: Some(Uuid::from_u128(2)),
        eligibility_valid_until: Some(TimestampMs::new(now.as_i64() + 1000)),
        urgency: AdmissionUrgency::Ordinary,
    };

    let snap = ExecutionAdmissionSnapshot {
        authority_generation: daemon.authority_generation,
        daemon_epoch: daemon.daemon_epoch,
        source_revision: Revision::INITIAL,
        token: AdmissionSnapshotToken {
            authority_generation: daemon.authority_generation,
            daemon_epoch: daemon.daemon_epoch,
            inputs: Revision::INITIAL,
            observations: Revision::INITIAL,
            valid_until: None,
        },
        pool: CapacityPoolState {
            pool_id: PoolId::from_u128(1),
            requested_limit: 5,
            effective_limit: 5,
            hard_limit: 50,
            admissions_frozen: false,
            draining_to_limit: false,
            current_occupation: 0,
            revision: 1,
        },
        settings: ExecutionPoolParams::default(),
        active: vec![],
        queued: vec![c_ctrl.clone(), c_work.clone()],
        fairness: BTreeMap::from([(Some(p1), (2, 0)), (Some(p2), (3, 0))]),
        consecutive_controls: 1,
        checkpoints: vec![],
    };

    // Selection Control pendant que Work est eligible -> burst doit etre 1 + 1 = 2, delta(p1) = 0.
    let expected_ctrl_deltas = BTreeMap::from([(Some(p1), 0)]);
    validate_deltas(&snap, &c_ctrl, &expected_ctrl_deltas, 2).unwrap();
    // Rafale falsifiee (0 au lieu de 2) ou delta falsifie -> refuse.
    assert!(validate_deltas(&snap, &c_ctrl, &expected_ctrl_deltas, 0).is_err());
    assert!(validate_deltas(&snap, &c_ctrl, &BTreeMap::from([(Some(p1), 5)]), 2).is_err());

    // Selection Work -> burst reinitialise a 0.
    validate_deltas(&snap, &c_work, &BTreeMap::from([(Some(p2), 0)]), 0).unwrap();

    // validate_budget_owner : refuse charges vides et action appartenant a une autre unite.
    let tx = conn.transaction().unwrap();
    let act_inv = ActionId::from_u128(0x33B5);
    let act_other = ActionId::from_u128(0x33B6);
    tx.execute(
        "INSERT INTO actions
         (action_id, origin_kind, invocation_id, attempt_id, action_type, payload_hash,
          policy_revision, authority_generation, daemon_epoch, fence, state, reconcile_strategy,
          revision, created_at_ms)
         VALUES (?1, 'invocation', ?2, 'att-1', 'model_call', 'sha256:00', 1, 'auth', 1, 1,
                 'prepared', 'observe_then_decide', 1, ?3)",
        params![act_inv.to_string(), inv_work.to_string(), now.as_i64()],
    )
    .unwrap();

    let empty_req = BudgetReservationRequest {
        action_id: act_inv,
        model_id: "m".to_owned(),
        pricing_version: "v1".to_owned(),
        pricing_status: PricingCheckStatus::Valid,
        max_request_hash: Sha256Digest::from_bytes(b"b"),
        charges: vec![],
    };
    assert!(validate_budget_owner(&tx, AdmissionUnit::Invocation(inv_work), &empty_req).is_err());

    let owned_req = BudgetReservationRequest {
        charges: vec![BudgetAccountCharge {
            account_id: AccountId::from_u128(1),
            max_micros: MicrosAmount::new(10),
        }],
        ..empty_req
    };
    validate_budget_owner(&tx, AdmissionUnit::Invocation(inv_work), &owned_req).unwrap();

    let foreign_req = BudgetReservationRequest {
        action_id: act_other,
        ..owned_req
    };
    assert!(validate_budget_owner(&tx, AdmissionUnit::Invocation(inv_work), &foreign_req).is_err());
}

#[test]
fn cldut_033_checkpoint_preuves_escalade_appel_en_vol_et_requeue() {
    let (mut conn, _dir, cfg, daemon) = open_admission_db();
    let inv = InvocationId::from_u128(0x33C1);
    let waiting_ctrl = InvocationId::from_u128(0x33C2);
    let res_id = ReservationId::from_u128(0x33C3);
    let prior_res = ReservationId::from_u128(0x33C4);
    let lease_id = LeaseId::from_u128(0x33C5);
    let attempt_id = unleash_domain::AttemptId::from_u128(0x33C6);
    let now = TimestampMs::new(1_700_000_090_000);
    let hash = Sha256Digest::from_bytes(b"chk-proof");

    let tx = conn.transaction().unwrap();
    seed_live_object(&tx, hash);

    // 1. ensure_no_inflight_local_model_call : Replay OK ; Invocation avec model_call en vol -> CapacityBlocked.
    ensure_no_inflight_local_model_call(&tx, AdmissionUnit::Replay(ReplayWorkerId::from_u128(1)))
        .unwrap();
    let act_inflight = ActionId::from_u128(0x33C7);
    tx.execute(
        "INSERT INTO actions
         (action_id, origin_kind, invocation_id, attempt_id, action_type, payload_hash,
          policy_revision, authority_generation, daemon_epoch, fence, state, reconcile_strategy,
          revision, created_at_ms)
         VALUES (?1, 'invocation', ?2, ?3, 'model_call', 'sha256:00', 1, 'auth', 1, 1,
                 'in_flight', 'observe_then_decide', 1, ?4)",
        params![
            act_inflight.to_string(),
            inv.to_string(),
            attempt_id.to_string(),
            now.as_i64()
        ],
    )
    .unwrap();
    tx.execute(
        "INSERT INTO model_calls
         (model_call_id, action_id, owner_kind, invocation_id, trigger_event_id, state, revision)
         VALUES ('mc-1', ?1, 'invocation', ?2, 'ev-1', 'streaming', 1)",
        params![act_inflight.to_string(), inv.to_string()],
    )
    .unwrap();
    assert!(matches!(
        ensure_no_inflight_local_model_call(&tx, AdmissionUnit::Invocation(inv)),
        Err(StoreError::CapacityBlocked(_))
    ));
    // Une fois termine, la place peut etre liberee.
    tx.execute(
        "UPDATE actions SET state = 'observed_success' WHERE action_id = ?1",
        [act_inflight.to_string()],
    )
    .unwrap();
    tx.execute(
        "UPDATE model_calls SET state = 'ended' WHERE model_call_id = 'mc-1'",
        [],
    )
    .unwrap();
    ensure_no_inflight_local_model_call(&tx, AdmissionUnit::Invocation(inv)).unwrap();

    // 2. ensure_escalation_delay_proven : autre epoque, delai manquant, delai insuffisant, puis atteint.
    tx.execute(
        "INSERT INTO resource_fences(authority_generation, resource_kind, resource_key, last_fence)
         VALUES (?1, 'execution', ?2, 1)",
        params![
            daemon.authority_generation.to_string(),
            format!("agent_invocation:{inv}")
        ],
    )
    .unwrap();
    tx.execute(
        "INSERT INTO capacity_reservations
         (reservation_id, pool_id, owner_type, owner_id, admission_class, amount, state,
          authority_generation, daemon_epoch, created_at_ms)
         VALUES (?1, 'p1', 'agent_invocation', 'o1', 'work', 1, 'held', ?2, ?3, ?4)",
        params![
            prior_res.to_string(),
            daemon.authority_generation.to_string(),
            i64::try_from(daemon.daemon_epoch.as_u64()).unwrap(),
            now.as_i64()
        ],
    )
    .unwrap();
    tx.execute(
        "INSERT INTO execution_checkpoint_requests
         (reservation_id, waiting_control, requested_at_ms, authority_generation, daemon_epoch)
         VALUES (?1, ?2, ?3, ?4, 999)",
        params![
            prior_res.to_string(),
            waiting_ctrl.to_string(),
            now.as_i64(),
            daemon.authority_generation.to_string()
        ],
    )
    .unwrap();
    assert!(
        ensure_escalation_delay_proven(
            &tx,
            &daemon,
            waiting_ctrl,
            Duration::from_secs(60),
            &BTreeMap::from([(prior_res, Duration::from_secs(120))])
        )
        .is_err()
    );
    // Meme epoque : sans observation monotone ou < 60s -> refuse ; >= 60s -> admis.
    tx.execute(
        "UPDATE execution_checkpoint_requests SET daemon_epoch = ?1 WHERE reservation_id = ?2",
        params![
            i64::try_from(daemon.daemon_epoch.as_u64()).unwrap(),
            prior_res.to_string()
        ],
    )
    .unwrap();
    assert!(
        ensure_escalation_delay_proven(
            &tx,
            &daemon,
            waiting_ctrl,
            Duration::from_secs(60),
            &BTreeMap::new()
        )
        .is_err()
    );
    assert!(
        ensure_escalation_delay_proven(
            &tx,
            &daemon,
            waiting_ctrl,
            Duration::from_secs(60),
            &BTreeMap::from([(prior_res, Duration::from_secs(59))])
        )
        .is_err()
    );
    ensure_escalation_delay_proven(
        &tx,
        &daemon,
        waiting_ctrl,
        Duration::from_secs(60),
        &BTreeMap::from([(prior_res, Duration::from_secs(60))]),
    )
    .unwrap();

    // 3. checkpoint_proofs + record_checkpoint (rejeu exact OK, divergence refusee) + requeue.
    let p_chk = Uuid::from_u128(0x33D1);
    let p_mod = Uuid::from_u128(0x33D2);
    let p_neu = Uuid::from_u128(0x33D3);
    let p_dis = Uuid::from_u128(0x33D4);
    let obs = ExecutionCheckpointObservation {
        reservation_id: res_id,
        unit: AdmissionUnit::Invocation(inv),
        unit_revision: Revision::new(2),
        lease_id,
        authority_generation: daemon.authority_generation,
        daemon_epoch: daemon.daemon_epoch,
        fence: Fence::new(1),
        boot_identity: daemon.boot_identity.clone(),
        checkpoint_published: p_chk,
        local_model_quiescent: p_mod,
        continuation_neutralized: p_neu,
        resources_disposed: p_dis,
    };

    // Preuves dupliquees -> refusees immediatement.
    let mut dup_obs = obs.clone();
    dup_obs.resources_disposed = p_chk;
    assert!(checkpoint_proofs(&tx, &dup_obs).is_err());

    // Enregistrer les 4 preuves distinctes liees a cette observation.
    for (role, id) in [
        ("checkpoint-published", p_chk),
        ("local-model-quiescent", p_mod),
        ("continuation-neutralized", p_neu),
        ("resources-disposed", p_dis),
    ] {
        tx.execute(
            "INSERT INTO evidence(evidence_id, kind, snapshot_ref, object_hash, producer_id, observed_at_ms, schema_version, availability)
             VALUES (?1, 'observation', ?2, ?3, 'svc:observer', ?4, 1, 'available')",
            params![
                id.to_string(),
                obs.evidence_binding(role),
                hash.to_string(),
                now.as_i64()
            ],
        )
        .unwrap();
    }
    checkpoint_proofs(&tx, &obs).unwrap();

    // Preparer bail, reservation, tentative et invocation pour record_checkpoint + requeue.
    tx.execute(
        "INSERT INTO invocations
         (invocation_id, agent_id, session_id, trigger_event_id, effective_bundle_hash,
          context_manifest_id, state, admission_class, revision, created_at_ms, queued_at_ms)
         VALUES (?1, 'ag-1', 'sess-1', 'ev-1', 'sha256:00', 'm-1', 'running', 'work', 2, ?2, ?2)",
        params![inv.to_string(), now.as_i64()],
    )
    .unwrap();
    tx.execute(
        "INSERT INTO agents(agent_id, level, state, revision) VALUES ('ag-1', 'N', 'active', 1)",
        [],
    )
    .unwrap();
    tx.execute(
        "INSERT INTO invocation_attempts
         (attempt_id, invocation_id, ordinal, authority_generation, daemon_epoch, fence, state, started_at_ms)
         VALUES (?1, ?2, 1, ?3, ?4, 1, 'running', ?5)",
        params![
            attempt_id.to_string(),
            inv.to_string(),
            daemon.authority_generation.to_string(),
            i64::try_from(daemon.daemon_epoch.as_u64()).unwrap(),
            now.as_i64()
        ],
    )
    .unwrap();
    tx.execute(
        "INSERT INTO resource_leases
         (lease_id, authority_generation, resource_kind, resource_key, owner_type, owner_id,
          daemon_epoch, fence, boot_identity, ttl_ms, last_heartbeat_seq, expires_at_ms, state)
         VALUES (?1, ?2, 'execution', ?3, 'agent_invocation', ?4, ?5, 1, ?6, 60000, 1, ?7, 'held')",
        params![
            lease_id.to_string(),
            daemon.authority_generation.to_string(),
            format!("agent_invocation:{inv}"),
            inv.to_string(),
            i64::try_from(daemon.daemon_epoch.as_u64()).unwrap(),
            &daemon.boot_identity,
            now.as_i64() + 60_000
        ],
    )
    .unwrap();
    tx.execute(
        "INSERT INTO capacity_reservations
         (reservation_id, pool_id, owner_type, owner_id, admission_class, amount, state,
          authority_generation, daemon_epoch, created_at_ms)
         VALUES (?1, 'p1', 'agent_invocation', ?2, 'work', 1, 'held', ?3, ?4, ?5)",
        params![
            res_id.to_string(),
            inv.to_string(),
            daemon.authority_generation.to_string(),
            i64::try_from(daemon.daemon_epoch.as_u64()).unwrap(),
            now.as_i64()
        ],
    )
    .unwrap();
    tx.execute(
        "INSERT INTO execution_reservation_owners(reservation_id, invocation_id, attempt_id)
         VALUES (?1, ?2, ?3)",
        params![res_id.to_string(), inv.to_string(), attempt_id.to_string()],
    )
    .unwrap();

    // record_checkpoint nominal + rejeu exact idempotent + rejeu divergent refuse.
    record_checkpoint(&tx, now, &obs).unwrap();
    record_checkpoint(&tx, now, &obs).unwrap();
    let p_dis_alt = Uuid::from_u128(0x33D5);
    let mut alt_obs = obs.clone();
    alt_obs.resources_disposed = p_dis_alt;
    tx.execute(
        "INSERT INTO evidence(evidence_id, kind, snapshot_ref, object_hash, producer_id, observed_at_ms, schema_version, availability)
         VALUES (?1, 'observation', ?2, ?3, 'svc:observer', ?4, 1, 'available')",
        params![
            p_dis_alt.to_string(),
            alt_obs.evidence_binding("resources-disposed"),
            hash.to_string(),
            now.as_i64()
        ],
    )
    .unwrap();
    assert!(record_checkpoint(&tx, now, &alt_obs).is_err());

    // requeue refuse tant que la reservation est encore held.
    assert!(
        requeue(
            &tx,
            &cfg,
            now,
            AdmissionUnit::Invocation(inv),
            Revision::new(2)
        )
        .is_err()
    );

    // Liberer la reservation mais laisser etat 'running' -> requeue refuse l'etat interdit.
    tx.execute(
        "UPDATE capacity_reservations SET state = 'released' WHERE reservation_id = ?1",
        [res_id.to_string()],
    )
    .unwrap();
    assert!(
        requeue(
            &tx,
            &cfg,
            now,
            AdmissionUnit::Invocation(inv),
            Revision::new(2)
        )
        .is_err()
    );

    // Passer en waiting_durable -> requeue reussit et incremente revision.
    tx.execute(
        "UPDATE invocations SET state = 'waiting_durable', wait_reason = ?1 WHERE invocation_id = ?2",
        params![WaitReason::Timer.to_string(), inv.to_string()],
    )
    .unwrap();
    let cur = requeue(
        &tx,
        &cfg,
        now,
        AdmissionUnit::Invocation(inv),
        Revision::new(2),
    )
    .unwrap();
    assert!(cur.sequence.as_u64() >= 1);
}
