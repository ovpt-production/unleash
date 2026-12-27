// SPDX-License-Identifier: Apache-2.0
#![expect(
    clippy::unwrap_used,
    reason = "Assertions deterministes de tests unitaires CLDUT-033"
)]

use std::sync::atomic::Ordering;

use rusqlite::{Connection, params};
use serde_json::json;
use tempfile::tempdir;
use unleash_domain::{
    AgentId, AttemptId, AuthorityGeneration, DaemonEpoch, Fence, InvocationId, LeaseId, PoolId,
    ProjectId, ReplayWorkerId, ReservationId, Revision, Sequence, SessionId, Sha256Digest,
    TimestampMs,
};
use unleash_protocol::EventCursor;
use uuid::Uuid;

use super::*;
use crate::leases::{LeaseState, ResourceLeaseRecord};
use crate::{AdmissionCommit, AdmissionUnit, StoreConfig};

fn seed_worker_launch_fixture(
    now: TimestampMs,
) -> (
    Connection,
    tempfile::TempDir,
    StoreConfig,
    DaemonStateRow,
    AdmissionCommit,
    WorkerProcessObservation,
) {
    let dir = tempdir().unwrap();
    let cfg = StoreConfig::new(dir.path());
    let conn = Connection::open_in_memory().unwrap();
    conn.execute_batch("PRAGMA foreign_keys = OFF;").unwrap();
    conn.execute_batch(include_str!("../../schema.sql"))
        .unwrap();

    let auth = AuthorityGeneration::from_u128(0x33E0_0001);
    let stream_id = Uuid::from_u128(0x33E0_0002);
    let project_id = ProjectId::from_u128(0x33E0_0003);
    let agent_id = AgentId::from_u128(0x33E0_0004);
    let session_id = SessionId::from_u128(0x33E0_0005);
    let inv_id = InvocationId::from_u128(0x33E0_0006);
    let attempt_id = AttemptId::from_u128(0x33E0_0007);
    let lease_id = LeaseId::from_u128(0x33E0_0008);
    let res_id = ReservationId::from_u128(0x33E0_0009);
    let pool_id = PoolId::from_u128(0x33E0_000A);
    let manifest_id = Uuid::from_u128(0x33E0_000B);
    let content_hash = Sha256Digest::from_bytes(b"manifest-worker-33");
    let bundle_hash = Sha256Digest::from_bytes(b"bundle-worker-33");
    let ts = now.as_i64();

    conn.execute(
        "INSERT INTO daemon_state
         (singleton, owner_uid, authority_generation, daemon_epoch, daemon_instance_id,
          boot_identity, stream_id, schema_version, mode, revision, started_at_ms)
         VALUES (1, 501, ?1, 2, '00000000-0000-0000-0000-0000000033e1', 'boot-w', ?2, 39, 'ready', 1, ?3)",
        params![auth.to_string(), stream_id.to_string(), ts],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO projects(project_id, name, weight, state, revision, created_at_ms, updated_at_ms)
         VALUES (?1, 'Proj Worker', 1, 'active', 1, ?2, ?2)",
        params![project_id.to_string(), ts],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO agents(agent_id, level, project_id, state, revision)
         VALUES (?1, 'N', ?2, 'active', 1)",
        params![agent_id.to_string(), project_id.to_string()],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO sessions(session_id, agent_id, revision, state, created_at_ms)
         VALUES (?1, ?2, 1, 'open', ?3)",
        params![session_id.to_string(), agent_id.to_string(), ts],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO object_records(object_hash, object_generation, relative_path, byte_length, media_type, state, created_at_ms)
         VALUES (?1, 1, 'obj/m33', 10, 'application/json', 'live', ?2)",
        params![content_hash.as_prefixed_str(), ts],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO context_manifests(manifest_id, session_id, base_session_revision, content_hash, schema_version, created_at_ms)
         VALUES (?1, ?2, 0, ?3, 1, ?4)",
        params![
            manifest_id.to_string(),
            session_id.to_string(),
            content_hash.as_prefixed_str(),
            ts
        ],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO effective_bundles(bundle_hash, schema_version, role_version_id,
          requested_model_profile_version_id, allowed_model_policy_hash, initial_context_manifest_id,
          scope_id, scope_revision, content_object_hash)
         VALUES (?1, 1, 'role@1', 'prof@1', ?2, ?3, 'scope:main', 1, ?2)",
        params![
            bundle_hash.as_prefixed_str(),
            content_hash.as_prefixed_str(),
            manifest_id.to_string()
        ],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO capacity_pools
         (pool_id, pool_kind, scope_key, unit, requested_limit, effective_limit, admissions_frozen,
          hard_limit, control_reserve_mode, control_reserved_units, control_burst_limit,
          checkpoint_escalation_s, revision)
         VALUES (?1, 'execution', 'global', 'slot', 5, 5, 0, 50, 'soft', 1, 2, 60, 1)",
        [pool_id.to_string()],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO invocations
         (invocation_id, agent_id, session_id, trigger_event_id, effective_bundle_hash,
          context_manifest_id, state, admission_class, revision, created_at_ms, queued_at_ms)
         VALUES (?1, ?2, ?3, 'ev-trig', ?4, ?5, 'admitted', 'work', 2, ?6, ?6)",
        params![
            inv_id.to_string(),
            agent_id.to_string(),
            session_id.to_string(),
            bundle_hash.as_prefixed_str(),
            manifest_id.to_string(),
            ts
        ],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO invocation_attempts
         (attempt_id, invocation_id, ordinal, authority_generation, daemon_epoch, fence, state, started_at_ms)
         VALUES (?1, ?2, 1, ?3, 2, 7, 'admitted', ?4)",
        params![attempt_id.to_string(), inv_id.to_string(), auth.to_string(), ts],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO resource_leases
         (lease_id, authority_generation, resource_kind, resource_key, owner_type, owner_id,
          daemon_epoch, fence, boot_identity, ttl_ms, last_heartbeat_seq, expires_at_ms, state)
         VALUES (?1, ?2, 'execution', ?3, 'agent_invocation', ?4, 2, 7, 'boot-w', 60000, 1, ?5, 'held')",
        params![
            lease_id.to_string(),
            auth.to_string(),
            format!("agent_invocation:{inv_id}"),
            inv_id.to_string(),
            ts + 60_000
        ],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO resource_fences(authority_generation, resource_kind, resource_key, last_fence)
         VALUES (?1, 'execution', ?2, 7)",
        params![auth.to_string(), format!("agent_invocation:{inv_id}")],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO capacity_reservations
         (reservation_id, pool_id, owner_type, owner_id, admission_class, amount, state,
          authority_generation, daemon_epoch, created_at_ms)
         VALUES (?1, ?2, 'agent_invocation', ?3, 'work', 1, 'held', ?4, 2, ?5)",
        params![
            res_id.to_string(),
            pool_id.to_string(),
            inv_id.to_string(),
            auth.to_string(),
            ts
        ],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO execution_reservation_owners(reservation_id, invocation_id, attempt_id)
         VALUES (?1, ?2, ?3)",
        params![
            res_id.to_string(),
            inv_id.to_string(),
            attempt_id.to_string()
        ],
    )
    .unwrap();
    let admit_payload = json!({
        "reservation_id": res_id,
        "attempt_id": attempt_id,
        "lease_id": lease_id,
        "fence": 7_u64,
    })
    .to_string();
    conn.execute(
        "INSERT INTO events
         (sequence, event_id, stream_id, aggregate_type, aggregate_id, aggregate_revision, event_ordinal,
          event_type, schema_version, project_id, actor_ref, actor_id, occurred_at_ms, recorded_at_ms,
          payload_json, payload_state, payload_hash, sensitivity, causation_kind, causation_id, correlation_id)
         VALUES (1, 'ev-admit', ?1, 'invocation', ?2, 2, 0, 'InvocationAdmitted', 1, ?3,
                 'system:adm', 'system:adm', ?4, ?4, ?5, 'full', ?6, 'project', 'external', ?2, 'ev-admit')",
        params![
            stream_id.to_string(),
            inv_id.to_string(),
            project_id.to_string(),
            ts,
            admit_payload,
            content_hash.as_prefixed_str(),
        ],
    )
    .unwrap();

    let daemon = crate::commands::read_daemon_state_conn(&conn).unwrap();
    let admission = AdmissionCommit {
        unit: AdmissionUnit::Invocation(inv_id),
        revision: Revision::new(2),
        reservation_id: res_id,
        attempt_id: Some(attempt_id),
        lease: ResourceLeaseRecord {
            lease_id,
            authority_generation: auth,
            resource_kind: "execution".to_owned(),
            resource_key: format!("agent_invocation:{inv_id}"),
            owner_type: "agent_invocation".to_owned(),
            owner_id: inv_id.to_string(),
            daemon_epoch: DaemonEpoch::new(2),
            fence: Fence::new(7),
            boot_identity: "boot-w".to_owned(),
            expires_at_ms: TimestampMs::new(ts + 60_000),
            state: LeaseState::Held,
        },
        event_cursor: EventCursor {
            stream_id: stream_id.into(),
            sequence: Sequence::new(1),
        },
    };
    let process = WorkerProcessObservation {
        pid: 4242,
        owner_uid: 501,
        boot_identity: "boot-w".to_owned(),
        start_identity: "proc-start-4242".to_owned(),
    };
    (conn, dir, cfg, daemon, admission, process)
}

#[test]
fn cldut_033_lancement_worker_autorite_horloge_flux_sequence_et_revision() {
    let now = TimestampMs::new(1_700_000_100_000);
    let (mut conn, _dir, cfg, _daemon, admission, _proc) = seed_worker_launch_fixture(now);
    let inv = match admission.unit {
        AdmissionUnit::Invocation(id) => id,
        _ => unreachable!(),
    };
    let tx = conn.transaction().unwrap();

    // Sequence 0 ou hors MAX_WIRE_INTEGER -> InvariantViolation.
    assert!(
        validate_launch_sequence(EventCursor {
            stream_id: admission.event_cursor.stream_id,
            sequence: Sequence::new(0),
        })
        .is_err()
    );
    assert!(
        validate_launch_sequence(EventCursor {
            stream_id: admission.event_cursor.stream_id,
            sequence: Sequence::new(u64::try_from(MAX_WIRE_INTEGER).unwrap() + 1),
        })
        .is_err()
    );

    // Revision divergente -> RevisionConflict ; invocation absente -> InvalidArgument.
    assert!(matches!(
        require_admitted_revision(&tx, inv, Revision::new(9)),
        Err(StoreError::RevisionConflict { .. })
    ));
    assert!(
        require_admitted_revision(&tx, InvocationId::from_u128(0x9999), Revision::new(2)).is_err()
    );

    // Unite non-invocation -> refusee dans claim_worker_launch.
    let mut replay_adm = admission.clone();
    replay_adm.unit = AdmissionUnit::Replay(ReplayWorkerId::from_u128(1));
    assert!(claim_worker_launch(&tx, &cfg, now, &replay_adm).is_err());

    // Horloge incertaine -> refusee.
    cfg.clock_uncertain.store(true, Ordering::Release);
    assert!(claim_worker_launch(&tx, &cfg, now, &admission).is_err());
    cfg.clock_uncertain.store(false, Ordering::Release);

    // Mauvais stream_id -> refuse.
    let mut bad_stream = admission.clone();
    bad_stream.event_cursor.stream_id = Uuid::from_u128(0xDEAD).into();
    assert!(claim_worker_launch(&tx, &cfg, now, &bad_stream).is_err());

    // Fence 0 -> hors plage.
    let mut zero_fence = admission;
    zero_fence.lease.fence = Fence::new(0);
    assert!(claim_worker_launch(&tx, &cfg, now, &zero_fence).is_err());
}

#[test]
fn cldut_033_claim_et_commit_worker_running_rejettent_identite_ou_contexte_modifie() {
    let now = TimestampMs::new(1_700_000_110_000);
    let (mut conn, _dir, cfg, _daemon, admission, process) = seed_worker_launch_fixture(now);
    let tx = conn.transaction().unwrap();

    let claim = claim_worker_launch(&tx, &cfg, now, &admission).unwrap();
    let prep = claim.preparation;
    assert_eq!(prep.prepared_revision, Revision::new(3));

    // Identite native invalide (pid 0, mauvais uid, mauvais boot, start vide) -> refusee.
    for bad_proc in [
        WorkerProcessObservation {
            pid: 0,
            ..process.clone()
        },
        WorkerProcessObservation {
            owner_uid: 999,
            ..process.clone()
        },
        WorkerProcessObservation {
            boot_identity: "autre-boot".to_owned(),
            ..process.clone()
        },
        WorkerProcessObservation {
            start_identity: "   ".to_owned(),
            ..process.clone()
        },
    ] {
        assert!(commit_worker_running(&tx, &cfg, now, &prep, &bad_proc).is_err());
    }

    // Contexte modifie apres preparation (agent, session, manifest, digest, scope, scope_revision) -> refuse.
    let mut bad_agent = prep.clone();
    bad_agent.agent_id = AgentId::from_u128(0xBEEF);
    assert!(commit_worker_running(&tx, &cfg, now, &bad_agent, &process).is_err());

    let mut bad_session = prep.clone();
    bad_session.session_id = SessionId::from_u128(0xBEEF);
    assert!(commit_worker_running(&tx, &cfg, now, &bad_session, &process).is_err());

    let mut bad_manifest = prep.clone();
    bad_manifest.context_manifest_id = Uuid::from_u128(0xBEEF);
    assert!(commit_worker_running(&tx, &cfg, now, &bad_manifest, &process).is_err());

    let mut bad_digest = prep.clone();
    bad_digest.context_manifest_digest = Sha256Digest::from_bytes(b"altere");
    assert!(commit_worker_running(&tx, &cfg, now, &bad_digest, &process).is_err());

    let mut bad_scope = prep.clone();
    bad_scope.scope_id = "scope:autre".to_owned();
    assert!(commit_worker_running(&tx, &cfg, now, &bad_scope, &process).is_err());

    let mut bad_scope_rev = prep.clone();
    bad_scope_rev.scope_revision = Revision::new(99);
    assert!(commit_worker_running(&tx, &cfg, now, &bad_scope_rev, &process).is_err());

    // Lancement nominal reussit puis seconde tentative (reutilisation) est refusee.
    let started_cursor = commit_worker_running(&tx, &cfg, now, &prep, &process).unwrap();
    assert!(started_cursor.sequence > prep.event_cursor.sequence);
    assert!(commit_worker_running(&tx, &cfg, now, &prep, &process).is_err());

    // mark_invocation_running sur invocation deja running -> refuse (changed != 1).
    assert!(mark_invocation_running(&tx, &prep).is_err());
}
