// SPDX-License-Identifier: Apache-2.0
#![allow(clippy::too_many_lines)]
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use std::collections::BTreeMap;

use rusqlite::params;
use unleash_domain::{
    ActorId, CommandId, InvocationId, MissionId, PoolId, ProjectId, RequestId, Revision, RunId,
    RunState, Sha256Digest, StepId, TimestampMs, WaitReason,
};
use uuid::Uuid;

use crate::workflow_simulations::{CancelRunRequest, PauseRunRequest, ResumeRunRequest};
use crate::{
    AdmissionDecision, AdmissionEligibilityObservation, AdmissionOutcome, AdmissionUnit,
    AdmissionUrgency, ExecutionPoolParams, PrepareObjectRequest, PublishObjectReferenceRequest,
    StoreConfig, UnleashStore, VerifiedWorkerNeutralization, WorkerNeutralizationOutcome,
    WriteCriticality,
};

#[allow(clippy::too_many_arguments)]
fn seed_agent_run_with_active_inv(
    store: &UnleashStore,
    pool: PoolId,
    proj: ProjectId,
    mission_id: MissionId,
    run_id: RunId,
    inv_id: InvocationId,
    step_id: StepId,
    obj_hash: Sha256Digest,
    seed_num: u128,
) -> crate::AdmissionCommit {
    let daemon = store.daemon_state().unwrap();
    store
        .execute_in_writer_tx(WriteCriticality::Critical, move |tx, now| {
            let inv_s = inv_id.to_string();
            let run_s = run_id.to_string();
            let agent = Uuid::from_u128(0x4320_1000 + seed_num).to_string();
            let session = Uuid::from_u128(0x4320_2000 + seed_num).to_string();
            let manifest = Uuid::from_u128(0x4320_3000 + seed_num).to_string();
            let ev = Uuid::from_u128(0x4320_4000 + seed_num).to_string();
            let task_id = Uuid::from_u128(0x4320_5000 + seed_num).to_string();
            let timer_id = Uuid::from_u128(0x4320_6000 + seed_num).to_string();
            tx.execute(
                "INSERT INTO workflow_runs(run_id, mission_id, workflow_version_id, purpose, selection_reason, effective_bundle_hash, state, revision, started_at_ms)
                 VALUES(?1, ?2, 'wf-432', 'operational', 'cldb432', ?3, 'running', 1, ?4)",
                params![run_s, mission_id.to_string(), obj_hash.to_string(), now.as_i64()],
            )?;
            tx.execute(
                "INSERT INTO step_instances(step_id, run_id, definition_node_id, iteration_vector, step_attempt, state, revision)
                 VALUES(?1, ?2, 'step-1', '[]', 1, 'running', 1)",
                params![step_id.to_string(), run_s],
            )?;
            tx.execute(
                "INSERT INTO tasks(task_id, mission_id, run_id, step_id, contract_version_id, scope_id, scope_revision, state, revision)
                 VALUES(?1, ?2, ?3, ?4, 'contract@1', 'scope:432', 1, 'queued', 1)",
                params![task_id, mission_id.to_string(), run_s, step_id.to_string()],
            )?;
            tx.execute(
                "INSERT INTO workflow_timers(timer_id, run_id, step_id, timer_kind, due_at_ms, state, revision)
                 VALUES(?1, ?2, ?3, 'step_timeout', ?4, 'armed', 1)",
                params![timer_id, run_s, step_id.to_string(), now.as_i64() + 60_000],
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
                 VALUES(?1, ?2, 'invocation', ?3, 1, 0, 'InvocationQueued', 1, ?4, 'user:cldb432', 'user:cldb432', ?5, ?5, '{}', 'full', ?6, 'restricted', 'external', ?1, ?1)",
                params![ev, daemon.stream_id.to_string(), inv_s, proj.to_string(), now.as_i64(), obj_hash.to_string()],
            )?;
            tx.execute(
                "INSERT INTO invocations(invocation_id, agent_id, session_id, run_id, trigger_event_id, effective_bundle_hash, context_manifest_id, state, admission_class, revision, created_at_ms)
                 VALUES(?1, ?2, ?3, ?4, ?5, ?1, ?6, 'queued', 'work', 0, ?7)",
                params![inv_s, agent, session, run_s, ev, manifest, now.as_i64()],
            )?;
            Ok(())
        })
        .unwrap();

    let snap = store.execution_admission_snapshot(pool).unwrap();
    store
        .record_admission_eligibility(AdmissionEligibilityObservation {
            evidence_id: Uuid::from_u128(0x4320_7000 + seed_num),
            observer_principal_id: "cldb432-obs".to_owned(),
            object_hash: obj_hash,
            unit: AdmissionUnit::Invocation(inv_id),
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
                unit: AdmissionUnit::Invocation(inv_id),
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
                [inv_id.to_string()],
            )?;
            tx.execute(
                "UPDATE invocation_attempts SET state = 'reconciling' WHERE invocation_id = ?1",
                [inv_id.to_string()],
            )?;
            tx.execute(
                "UPDATE capacity_reservations SET state = 'reconciling' WHERE reservation_id = ?1",
                [seat.reservation_id.to_string()],
            )?;
            Ok(())
        })
        .unwrap();
    seat
}

#[test]
fn cldb_432_agent_runs_settle_cancelling_and_pausing_without_replay_workers() {
    let dir = tempfile::Builder::new()
        .prefix("c432")
        .rand_bytes(3)
        .tempdir()
        .unwrap();
    let store = UnleashStore::open(StoreConfig::new(dir.path())).unwrap();
    let pool = PoolId::from_u128(0x4320_0001);
    let proj = ProjectId::from_u128(0x4320_0002);
    let mission_id = MissionId::from_u128(0x4320_0003);
    let actor = ActorId::new("user:cldb432").unwrap();
    let auth = store.daemon_state().unwrap().authority_generation;

    let bytes = b"cldb-432-fixture";
    let obj_hash = Sha256Digest::from_bytes(bytes);
    let prep = store
        .prepare_object(PrepareObjectRequest {
            object_hash: obj_hash,
            byte_length: bytes.len() as u64,
            media_type: "application/json".to_owned(),
            owner_kind: "evidence".to_owned(),
            owner_id: "cldb-432".to_owned(),
        })
        .unwrap();
    store.write_prepared_object_bytes(&prep, bytes).unwrap();
    store
        .publish_object_reference(PublishObjectReferenceRequest {
            pin_id: prep.pin_id,
            object_hash: obj_hash,
            object_generation: prep.object_generation,
            owner_kind: "evidence".to_owned(),
            owner_id: "cldb-432".to_owned(),
            source_field: "fixture".to_owned(),
        })
        .unwrap();
    store
        .register_principal("user:cldb432", "user", "user:cldb432")
        .unwrap();
    store
        .register_principal("cldb432-obs", "system", "cldb432-obs")
        .unwrap();
    store
        .configure_execution_pool(ExecutionPoolParams {
            pool_id: pool,
            ..ExecutionPoolParams::default()
        })
        .unwrap();
    store
        .execute_in_writer_tx(WriteCriticality::Critical, move |tx, now| {
            tx.execute(
                "INSERT INTO projects(project_id, name, weight, state, revision, created_at_ms)
                 VALUES(?1, 'p432', 1, 'active', 1, ?2)",
                params![proj.to_string(), now.as_i64()],
            )?;
            tx.execute(
                "INSERT INTO missions(mission_id, project_id, owner_kind, owner_user_id, completion_policy, state, revision)
                 VALUES(?1, ?2, 'user', 'user:cldb432', 'human', 'active', 1)",
                params![mission_id.to_string(), proj.to_string()],
            )?;
            tx.execute(
                "INSERT INTO workflow_versions(workflow_version_id, schema_version, visibility, content_hash, created_at_ms)
                 VALUES('wf-432', 1, 'published', ?1, ?2)",
                params![obj_hash.to_string(), now.as_i64()],
            )?;
            Ok(())
        })
        .unwrap();

    let run_cancel = RunId::from_u128(0x4320_0100);
    let inv_cancel = InvocationId::from_u128(0x4320_0101);
    let step_cancel = StepId::from_u128(0x4320_0102);
    let seat_cancel = seed_agent_run_with_active_inv(
        &store,
        pool,
        proj,
        mission_id,
        run_cancel,
        inv_cancel,
        step_cancel,
        obj_hash,
        1,
    );
    let cancel_out = store
        .cancel_run(CancelRunRequest {
            command_id: CommandId::from_u128(0x4320_9001),
            request_id: RequestId::from_u128(0x4320_9001),
            actor_id: actor.clone(),
            authority_generation: auth,
            run_id: run_cancel,
            expected_revision: Revision::new(1),
            reconcile_immediately: true,
            reason: "stop agent".to_owned(),
        })
        .unwrap();
    assert_eq!(cancel_out.state, RunState::Cancelling);

    let target = store
        .read_reconciling_invocations_for_neutralization(false, None)
        .unwrap()
        .into_iter()
        .find(|t| t.invocation_id == inv_cancel)
        .unwrap();
    let rec = store
        .record_verified_worker_neutralization(
            VerifiedWorkerNeutralization {
                expected_target: target,
                invocation_id: inv_cancel,
                reservation_id: Some(seat_cancel.reservation_id),
                process_exit_observed: true,
                exit_code: Some(0),
                exit_signal: None,
                verification: "os_process_exited".to_owned(),
                reason: "finished".to_owned(),
            },
            WaitReason::WaitingOwner,
            false,
        )
        .unwrap();
    assert!(matches!(
        rec,
        WorkerNeutralizationOutcome::ProofsRecordedSameEpoch { .. }
    ));
    store
        .complete_execution_checkpoint(seat_cancel.reservation_id, WaitReason::WaitingOwner)
        .unwrap();

    let (cancel_state, cancel_ended, open_timers, open_steps): (String, Option<i64>, i64, i64) =
        store
            .read_snapshot(|conn, _| {
                let (st, ended): (String, Option<i64>) = conn.query_row(
                    "SELECT state, ended_at_ms FROM workflow_runs WHERE run_id = ?1",
                    [run_cancel.to_string()],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )?;
                let timers: i64 = conn.query_row(
                    "SELECT COUNT(*) FROM workflow_timers WHERE run_id = ?1 AND state = 'armed'",
                    [run_cancel.to_string()],
                    |r| r.get(0),
                )?;
                let steps: i64 = conn.query_row(
                    "SELECT COUNT(*) FROM step_instances WHERE run_id = ?1 AND state != 'cancelled'",
                    [run_cancel.to_string()],
                    |r| r.get(0),
                )?;
                Ok((st, ended, timers, steps))
            })
            .unwrap();
    assert_eq!(
        cancel_state, "cancelled",
        "CLDB-432: annuler un run d'agent doit atteindre cancelled des la fin de son invocation"
    );
    assert!(cancel_ended.is_some());
    assert_eq!(open_timers, 0);
    assert_eq!(open_steps, 0);

    let run_pause = RunId::from_u128(0x4320_0200);
    let inv_pause = InvocationId::from_u128(0x4320_0201);
    let step_pause = StepId::from_u128(0x4320_0202);
    let seat_pause = seed_agent_run_with_active_inv(
        &store, pool, proj, mission_id, run_pause, inv_pause, step_pause, obj_hash, 2,
    );
    let pause_out = store
        .pause_run(PauseRunRequest {
            command_id: CommandId::from_u128(0x4320_9002),
            request_id: RequestId::from_u128(0x4320_9002),
            actor_id: actor.clone(),
            authority_generation: auth,
            run_id: run_pause,
            expected_revision: Revision::new(1),
            activities_reconciled: true,
            reason: "pause agent".to_owned(),
        })
        .unwrap();
    assert_eq!(pause_out.state, RunState::Blocked);

    let target_p = store
        .read_reconciling_invocations_for_neutralization(false, None)
        .unwrap()
        .into_iter()
        .find(|t| t.invocation_id == inv_pause)
        .unwrap();
    store
        .record_verified_worker_neutralization(
            VerifiedWorkerNeutralization {
                expected_target: target_p,
                invocation_id: inv_pause,
                reservation_id: Some(seat_pause.reservation_id),
                process_exit_observed: true,
                exit_code: Some(0),
                exit_signal: None,
                verification: "os_process_exited".to_owned(),
                reason: "paused".to_owned(),
            },
            WaitReason::WaitingOwner,
            false,
        )
        .unwrap();
    store
        .complete_execution_checkpoint(seat_pause.reservation_id, WaitReason::WaitingOwner)
        .unwrap();

    let (pause_state, pause_rev): (String, i64) = store
        .read_snapshot(|conn, _| {
            Ok(conn.query_row(
                "SELECT state, revision FROM workflow_runs WHERE run_id = ?1",
                [run_pause.to_string()],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )?)
        })
        .unwrap();
    assert_eq!(
        pause_state, "paused",
        "CLDB-432: mettre en pause un run d'agent doit atteindre paused des que l'invocation est close"
    );
    let resumed = store
        .resume_run(ResumeRunRequest {
            command_id: CommandId::from_u128(0x4320_9003),
            request_id: RequestId::from_u128(0x4320_9003),
            actor_id: actor,
            authority_generation: auth,
            run_id: run_pause,
            expected_revision: Revision::new(u64::try_from(pause_rev).unwrap()),
            reason: "resume".to_owned(),
        })
        .unwrap();
    assert_eq!(resumed.state, RunState::Running);

    let run_stuck = RunId::from_u128(0x4320_0300);
    let run_blocked_other = RunId::from_u128(0x4320_0400);
    let daemon = store.daemon_state().unwrap();
    store
        .execute_in_writer_tx(WriteCriticality::Critical, move |tx, now| {
            tx.execute(
                "INSERT INTO workflow_runs(run_id, mission_id, workflow_version_id, purpose, selection_reason, effective_bundle_hash, state, revision, started_at_ms)
                 VALUES(?1, ?2, 'wf-432', 'operational', 'cldb432', ?3, 'cancelling', 2, ?4)",
                params![run_stuck.to_string(), mission_id.to_string(), obj_hash.to_string(), now.as_i64()],
            )?;
            tx.execute(
                "INSERT INTO workflow_runs(run_id, mission_id, workflow_version_id, purpose, selection_reason, effective_bundle_hash, state, revision, started_at_ms)
                 VALUES(?1, ?2, 'wf-432', 'operational', 'cldb432', ?3, 'blocked', 2, ?4)",
                params![run_blocked_other.to_string(), mission_id.to_string(), obj_hash.to_string(), now.as_i64()],
            )?;
            let ev_id = Uuid::from_u128(0x4320_8001).to_string();
            tx.execute(
                "INSERT INTO events(event_id, stream_id, aggregate_type, aggregate_id, aggregate_revision, event_ordinal, event_type, schema_version, project_id, actor_ref, actor_id, occurred_at_ms, recorded_at_ms, payload_json, payload_state, payload_hash, sensitivity, causation_kind, causation_id, correlation_id)
                 VALUES(?1, ?2, 'workflow_run', ?3, 2, 0, 'RunBlocked', 1, ?4, 'user:cldb432', 'user:cldb432', ?5, ?5, '{\"code\":\"ACTION_OUTCOME_UNKNOWN:act1\"}', 'full', ?6, 'project', 'external', ?1, ?1)",
                params![ev_id, daemon.stream_id.to_string(), run_blocked_other.to_string(), proj.to_string(), now.as_i64(), obj_hash.to_string()],
            )?;
            Ok(())
        })
        .unwrap();

    let reopened = store.restart_same_lineage().unwrap();
    let (_, prev_mode, started_ev) = reopened
        .enter_daemon_recovery(
            "boot-432",
            unleash_domain::DaemonInstanceId::from_u128(0x4320_9999),
        )
        .unwrap();
    reopened
        .finish_daemon_recovery(prev_mode, started_ev.event_id, vec![])
        .unwrap();
    let (stuck_st, other_st): (String, String) = reopened
        .read_snapshot(|conn, _| {
            let s1: String = conn.query_row(
                "SELECT state FROM workflow_runs WHERE run_id = ?1",
                [run_stuck.to_string()],
                |r| r.get(0),
            )?;
            let s2: String = conn.query_row(
                "SELECT state FROM workflow_runs WHERE run_id = ?1",
                [run_blocked_other.to_string()],
                |r| r.get(0),
            )?;
            Ok((s1, s2))
        })
        .unwrap();
    assert_eq!(
        stuck_st, "cancelled",
        "CLDB-432: la reprise au demarrage doit solder un run d'agent fige en cancelling"
    );
    assert_eq!(
        other_st, "blocked",
        "CLDB-432: un run blocked sans intention de pause ne doit pas basculer en paused"
    );
    reopened.shutdown().unwrap();
}
