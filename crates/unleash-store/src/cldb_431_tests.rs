// SPDX-License-Identifier: Apache-2.0
#![allow(clippy::too_many_lines)]
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use std::collections::BTreeMap;

use rusqlite::params;
use unleash_domain::{
    InvocationId, PoolId, ProjectId, Revision, Sha256Digest, TimestampMs, WaitReason,
};
use uuid::Uuid;

use crate::{
    AdmissionDecision, AdmissionEligibilityObservation, AdmissionOutcome, AdmissionUnit,
    AdmissionUrgency, ExecutionPoolParams, PrepareObjectRequest, PublishObjectReferenceRequest,
    StoreConfig, UnleashStore, VerifiedWorkerNeutralization, WorkerNeutralizationOutcome,
    WriteCriticality,
};

#[test]
fn cldb_431_prior_epoch_neutralization_completes_checkpoint_when_proofs_already_recorded() {
    let dir = tempfile::Builder::new()
        .prefix("c431")
        .rand_bytes(3)
        .tempdir()
        .unwrap();
    let store = UnleashStore::open(StoreConfig::new(dir.path())).unwrap();
    let pool = PoolId::from_u128(0x4310_0001);
    let proj = ProjectId::from_u128(0x4310_0002);
    let inv = InvocationId::from_u128(0x4310_0010);

    let bytes = b"cldb-431-fixture";
    let obj_hash = Sha256Digest::from_bytes(bytes);
    let prep = store
        .prepare_object(PrepareObjectRequest {
            object_hash: obj_hash,
            byte_length: bytes.len() as u64,
            media_type: "application/json".to_owned(),
            owner_kind: "evidence".to_owned(),
            owner_id: "cldb-431".to_owned(),
        })
        .unwrap();
    store.write_prepared_object_bytes(&prep, bytes).unwrap();
    store
        .publish_object_reference(PublishObjectReferenceRequest {
            pin_id: prep.pin_id,
            object_hash: obj_hash,
            object_generation: prep.object_generation,
            owner_kind: "evidence".to_owned(),
            owner_id: "cldb-431".to_owned(),
            source_field: "fixture".to_owned(),
        })
        .unwrap();
    store
        .register_principal("cldb431-obs", "system", "cldb431-obs")
        .unwrap();
    store
        .configure_execution_pool(ExecutionPoolParams {
            pool_id: pool,
            ..ExecutionPoolParams::default()
        })
        .unwrap();
    let daemon = store.daemon_state().unwrap();
    store
        .execute_in_writer_tx(WriteCriticality::Critical, move |tx, now| {
            let inv_s = inv.to_string();
            let agent = Uuid::from_u128(0x4310_1001).to_string();
            let session = Uuid::from_u128(0x4310_2001).to_string();
            let manifest = Uuid::from_u128(0x4310_3001).to_string();
            let ev = Uuid::from_u128(0x4310_4001).to_string();
            tx.execute(
                "INSERT INTO projects(project_id, name, weight, state, revision, created_at_ms)
                 VALUES(?1, 'p431', 1, 'active', 0, ?2)",
                params![proj.to_string(), now.as_i64()],
            )?;
            tx.execute(
                "INSERT INTO agents(agent_id, level, project_id, state, revision)
                 VALUES(?1, 'N', ?2, 'eligible', 0)",
                params![agent, proj.to_string()],
            )?;
            tx.execute(
                "INSERT INTO sessions(session_id, agent_id, revision, state, created_at_ms)
                 VALUES(?1, ?2, 0, 'open', ?3)",
                params![session, agent, now.as_i64()],
            )?;
            tx.execute(
                "INSERT INTO context_manifests(manifest_id, session_id, base_session_revision, content_hash, schema_version, created_at_ms)
                 VALUES(?1, ?2, 0, ?3, 1, ?4)",
                params![manifest, session, obj_hash.to_string(), now.as_i64()],
            )?;
            tx.execute(
                "INSERT INTO effective_bundles(bundle_hash, schema_version, role_version_id, requested_model_profile_version_id, allowed_model_policy_hash, initial_context_manifest_id, scope_id, scope_revision, content_object_hash)
                 VALUES(?1, 1, 'role', 'model', ?2, ?3, 'fixture', 0, ?2)",
                params![inv_s, obj_hash.to_string(), manifest],
            )?;
            tx.execute(
                "INSERT INTO events(event_id, stream_id, aggregate_type, aggregate_id, aggregate_revision, event_ordinal, event_type, schema_version, project_id, actor_ref, actor_id, occurred_at_ms, recorded_at_ms, payload_json, payload_state, payload_hash, sensitivity, causation_kind, causation_id, correlation_id)
                 VALUES(?1, ?2, 'invocation', ?3, 1, 0, 'InvocationQueued', 1, ?4, 'cldb431-obs', 'cldb431-obs', ?5, ?5, '{}', 'full', ?6, 'restricted', 'external', ?1, ?1)",
                params![ev, daemon.stream_id.to_string(), inv_s, proj.to_string(), now.as_i64(), obj_hash.to_string()],
            )?;
            tx.execute(
                "INSERT INTO invocations(invocation_id, agent_id, session_id, trigger_event_id, effective_bundle_hash, context_manifest_id, state, admission_class, revision, created_at_ms)
                 VALUES(?1, ?2, ?3, ?4, ?1, ?5, 'queued', 'work', 0, ?6)",
                params![inv_s, agent, session, ev, manifest, now.as_i64()],
            )?;
            Ok(())
        })
        .unwrap();

    let snap = store.execution_admission_snapshot(pool).unwrap();
    store
        .record_admission_eligibility(AdmissionEligibilityObservation {
            evidence_id: Uuid::from_u128(0x4310_5001),
            observer_principal_id: "cldb431-obs".to_owned(),
            object_hash: obj_hash,
            unit: AdmissionUnit::Invocation(inv),
            unit_revision: Revision::INITIAL,
            urgency: AdmissionUrgency::Ordinary,
            source_revision: snap.source_revision,
            authority_generation: snap.authority_generation,
            daemon_epoch: snap.daemon_epoch,
            valid_until: TimestampMs::new(i64::MAX),
        })
        .unwrap();
    let snap = store.execution_admission_snapshot(pool).unwrap();
    let seat = match store
        .commit_execution_admission(pool, snap.token, move |_| {
            Ok(AdmissionDecision::Admit {
                unit: AdmissionUnit::Invocation(inv),
                deficit_deltas: BTreeMap::from([(Some(proj), 0)]),
                consecutive_controls: 0,
                budgets: vec![],
            })
        })
        .unwrap()
    {
        AdmissionOutcome::Admitted(c) => *c,
        AdmissionOutcome::Unchanged => panic!("admission attendue"),
    };
    store
        .execute_in_writer_tx(WriteCriticality::Critical, move |tx, _| {
            tx.execute(
                "UPDATE invocations SET state = 'reconciling', revision = revision + 1 WHERE invocation_id = ?1",
                [inv.to_string()],
            )?;
            tx.execute(
                "UPDATE invocation_attempts SET state = 'reconciling' WHERE invocation_id = ?1",
                [inv.to_string()],
            )?;
            tx.execute(
                "UPDATE capacity_reservations SET state = 'reconciling' WHERE reservation_id = ?1",
                [seat.reservation_id.to_string()],
            )?;
            Ok(())
        })
        .unwrap();

    let target = store
        .read_reconciling_invocations_for_neutralization(false, None)
        .unwrap()
        .into_iter()
        .find(|t| t.invocation_id == inv)
        .unwrap();
    let input = VerifiedWorkerNeutralization {
        expected_target: target,
        invocation_id: inv,
        reservation_id: Some(seat.reservation_id),
        process_exit_observed: true,
        exit_code: None,
        exit_signal: Some(9),
        verification: "os_process_exited".to_owned(),
        reason: "crash between writes".to_owned(),
    };

    let first = store
        .record_verified_worker_neutralization(input.clone(), WaitReason::WaitingOwner, false)
        .unwrap();
    assert!(matches!(
        first,
        WorkerNeutralizationOutcome::ProofsRecordedSameEpoch { .. }
    ));
    assert_eq!(
        store.execution_pool_state(pool).unwrap().current_occupation,
        1
    );

    let reopened = store.restart_same_lineage().unwrap();
    let disallowed = reopened
        .record_verified_worker_neutralization(input.clone(), WaitReason::WaitingOwner, false)
        .unwrap();
    assert!(matches!(disallowed, WorkerNeutralizationOutcome::Skipped));

    let recovered = reopened
        .record_verified_worker_neutralization(input.clone(), WaitReason::WaitingOwner, true)
        .unwrap();
    assert!(
        matches!(
            recovered,
            WorkerNeutralizationOutcome::CompletedPriorEpoch { .. }
        ),
        "CLDB-431: la reprise en nouvelle epoque doit completer le checkpoint malgre des preuves deja enregistrees, recu {recovered:?}"
    );
    assert_eq!(
        reopened
            .execution_pool_state(pool)
            .unwrap()
            .current_occupation,
        0,
        "CLDB-431: la place du worker mort doit etre liberee"
    );
    let inv_state: String = reopened
        .read_snapshot(|conn, _| {
            Ok(conn.query_row(
                "SELECT state FROM invocations WHERE invocation_id = ?1",
                [inv.to_string()],
                |r| r.get(0),
            )?)
        })
        .unwrap();
    assert_eq!(inv_state, "waiting_durable");
    let held_pins: i64 = reopened
        .read_snapshot(|conn, _| {
            Ok(conn.query_row(
                "SELECT COUNT(*) FROM object_pins WHERE state IN ('held', 'reconciling')",
                [],
                |r| r.get(0),
            )?)
        })
        .unwrap();
    assert_eq!(held_pins, 0);
    let replay = reopened
        .record_verified_worker_neutralization(input, WaitReason::WaitingOwner, true)
        .unwrap();
    assert!(matches!(replay, WorkerNeutralizationOutcome::Skipped));
    reopened.shutdown().unwrap();
}
