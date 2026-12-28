// SPDX-License-Identifier: Apache-2.0
#![allow(
    clippy::too_many_lines,
    clippy::similar_names,
    clippy::uninlined_format_args
)]
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use rusqlite::params;
use unleash_domain::{
    ActionId, ActorId, CommandId, DaemonInstanceId, Fence, LeaseId, MissionId, ProjectId,
    ReconcileOutcome, ReplayWorkerId, Revision, RunId, Sha256Digest, StepId,
};
use uuid::Uuid;

use super::tx_reconcile_action;
use crate::mechanical_replay::BeginMechanicalActionRequest;
use crate::policies_secrets::{CallerAuthority, CallerRole};
use crate::{
    PrepareObjectRequest, PublishObjectReferenceRequest, StoreConfig, StoreError, UnleashStore,
    WriteCriticality,
};

#[test]
fn cldb_434_paused_mission_keeps_unblocked_runs_paused_and_blocks_replay_dispatch() {
    let dir = tempfile::Builder::new()
        .prefix("c434")
        .rand_bytes(3)
        .tempdir()
        .unwrap();
    let store = UnleashStore::open(StoreConfig::new(dir.path())).unwrap();
    let daemon = store.daemon_state().unwrap();
    let proj = ProjectId::from_u128(0x4340_0001);
    let m_paused = MissionId::from_u128(0x4340_0010);
    let m_active = MissionId::from_u128(0x4340_0011);
    let r_rec_paused = RunId::from_u128(0x4340_0100);
    let r_rec_active = RunId::from_u128(0x4340_0101);
    let r_mech_paused = RunId::from_u128(0x4340_0102);
    let r_disp_paused = RunId::from_u128(0x4340_0103);
    let r_disp_active = RunId::from_u128(0x4340_0104);
    let act_paused = ActionId::from_u128(0x4340_0200);
    let act_active = ActionId::from_u128(0x4340_0201);
    let act_resolved = ActionId::from_u128(0x4340_0202);
    let step_mech = StepId::from_u128(0x4340_0300);
    let step_dp = StepId::from_u128(0x4340_0301);
    let step_da = StepId::from_u128(0x4340_0302);
    let w_mech = ReplayWorkerId::from_u128(0x4340_0400);
    let w_dp = ReplayWorkerId::from_u128(0x4340_0401);
    let w_da = ReplayWorkerId::from_u128(0x4340_0402);
    let lease_dp = LeaseId::from_u128(0x4340_0501);
    let lease_da = LeaseId::from_u128(0x4340_0502);
    let wf_bytes = br#"{"schema_version":"unleash.workflow.v1.2","model_policy":"forbidden"}"#;
    let h = Sha256Digest::from_bytes(wf_bytes);
    let prep = store
        .prepare_object(PrepareObjectRequest {
            object_hash: h,
            byte_length: wf_bytes.len() as u64,
            media_type: "application/json".to_owned(),
            owner_kind: "workflow_version".to_owned(),
            owner_id: "wf-434".to_owned(),
        })
        .unwrap();
    store.write_prepared_object_bytes(&prep, wf_bytes).unwrap();
    store
        .publish_object_reference(PublishObjectReferenceRequest {
            pin_id: prep.pin_id,
            object_hash: h,
            object_generation: prep.object_generation,
            owner_kind: "workflow_version".to_owned(),
            owner_id: "wf-434".to_owned(),
            source_field: "content_hash".to_owned(),
        })
        .unwrap();

    store
        .register_principal("user:cldb434", "user", "user:cldb434")
        .unwrap();
    store
        .execute_in_writer_tx(WriteCriticality::Critical, move |tx, now| {
            let now_i = now.as_i64();
            let hs = h.as_prefixed_str();
            let ag = daemon.authority_generation.to_string();
            let ep = i64::try_from(daemon.daemon_epoch.as_u64()).unwrap();

            tx.execute(
                "INSERT INTO projects(project_id, name, weight, state, revision, created_at_ms)
                 VALUES(?1, 'p434', 1, 'active', 1, ?2)",
                params![proj.to_string(), now_i],
            )?;
            tx.execute(
                "INSERT INTO workflow_versions(workflow_version_id, schema_version, visibility, content_hash, created_at_ms)
                 VALUES('wf-434', 1, 'published', ?1, ?2)",
                params![hs, now_i],
            )?;
            for (mid, st) in [(m_paused, "paused"), (m_active, "active")] {
                tx.execute(
                    "INSERT INTO missions(mission_id, project_id, owner_kind, owner_user_id, completion_policy, state, revision)
                     VALUES(?1, ?2, 'user', 'user:cldb434', 'human', ?3, 1)",
                    params![mid.to_string(), proj.to_string(), st],
                )?;
            }
            for (rid, mid, st) in [
                (r_rec_paused, m_paused, "blocked"),
                (r_rec_active, m_active, "blocked"),
                (r_mech_paused, m_paused, "blocked"),
                (r_disp_paused, m_paused, "running"),
                (r_disp_active, m_active, "running"),
            ] {
                tx.execute(
                    "INSERT INTO workflow_runs(run_id, mission_id, workflow_version_id, purpose, selection_reason, effective_bundle_hash, state, revision, started_at_ms, max_step_activations, step_activations_used)
                     VALUES(?1, ?2, 'wf-434', 'operational', 'cldb434', ?3, ?4, 1, ?5, 10, 0)",
                    params![rid.to_string(), mid.to_string(), hs, st, now_i],
                )?;
            }
            for (sid, rid) in [
                (step_mech, r_mech_paused),
                (step_dp, r_disp_paused),
                (step_da, r_disp_active),
            ] {
                tx.execute(
                    "INSERT INTO step_instances(step_id, run_id, definition_node_id, iteration_vector, step_attempt, state, revision)
                     VALUES(?1, ?2, 'n1', '[]', 1, 'running', 1)",
                    params![sid.to_string(), rid.to_string()],
                )?;
            }
            // Actions for ReconcileAction test (outcome_unknown)
            for (aid, rid) in [(act_paused, r_rec_paused), (act_active, r_rec_active)] {
                tx.execute(
                    "INSERT INTO actions(action_id, origin_kind, control_principal_id, run_id, action_type, payload_hash, policy_revision, authority_generation, daemon_epoch, fence, state, reconcile_strategy, revision, created_at_ms, project_id, updated_at_ms)
                     VALUES(?1, 'control_plane', 'user:cldb434', ?2, 'http.call', ?3, 1, ?4, ?5, 1, 'outcome_unknown', 'manual_reconciliation', 1, ?6, ?7, ?6)",
                    params![aid.to_string(), rid.to_string(), hs, ag, ep, now_i, proj.to_string()],
                )?;
            }
            // Resolved action referenced by RunBlocked on r_mech_paused
            tx.execute(
                "INSERT INTO actions(action_id, origin_kind, control_principal_id, run_id, action_type, payload_hash, policy_revision, authority_generation, daemon_epoch, fence, state, reconcile_strategy, revision, created_at_ms, project_id, updated_at_ms)
                 VALUES(?1, 'control_plane', 'user:cldb434', ?2, 'http.call', ?3, 1, ?4, ?5, 1, 'observed_success', 'manual_reconciliation', 2, ?6, ?7, ?6)",
                params![act_resolved.to_string(), r_mech_paused.to_string(), hs, ag, ep, now_i, proj.to_string()],
            )?;
            tx.execute(
                "INSERT INTO replay_workers(replay_worker_id, run_id, step_id, attempt_ordinal, authority_generation, daemon_epoch, fence, state, admission_class, revision)
                 VALUES(?1, ?2, ?3, 1, ?4, ?5, 1, 'waiting_durable', NULL, 1)",
                params![w_mech.to_string(), r_mech_paused.to_string(), step_mech.to_string(), ag, ep],
            )?;
            let ev_id = Uuid::from_u128(0x4340_8001).to_string();
            let blk_payload = format!(r#"{{"code":"ACTION_OUTCOME_UNKNOWN:{}"}}"#, act_resolved);
            tx.execute(
                "INSERT INTO events(event_id, stream_id, aggregate_type, aggregate_id, aggregate_revision, event_ordinal, event_type, schema_version, project_id, actor_ref, actor_id, occurred_at_ms, recorded_at_ms, payload_json, payload_state, payload_hash, sensitivity, causation_kind, causation_id, correlation_id)
                 VALUES(?1, ?2, 'workflow_run', ?3, 1, 0, 'RunBlocked', 1, ?4, 'user:cldb434', 'user:cldb434', ?5, ?5, ?6, 'full', ?7, 'project', 'external', ?1, ?1)",
                params![ev_id, daemon.stream_id.to_string(), r_mech_paused.to_string(), proj.to_string(), now_i, blk_payload, hs],
            )?;
            // Running replay workers + leases for begin_timed_replay_action test
            for (wid, rid, sid, lid) in [
                (w_dp, r_disp_paused, step_dp, lease_dp),
                (w_da, r_disp_active, step_da, lease_da),
            ] {
                tx.execute(
                    "INSERT INTO replay_workers(replay_worker_id, run_id, step_id, attempt_ordinal, authority_generation, daemon_epoch, fence, state, admission_class, revision)
                     VALUES(?1, ?2, ?3, 1, ?4, ?5, 1, 'running', 'work', 1)",
                    params![wid.to_string(), rid.to_string(), sid.to_string(), ag, ep],
                )?;
                let rkey = format!("replay:{wid}");
                tx.execute(
                    "INSERT INTO resource_fences(authority_generation, resource_kind, resource_key, last_fence)
                     VALUES(?1, 'execution', ?2, 1)",
                    params![ag, rkey],
                )?;
                tx.execute(
                    "INSERT INTO resource_leases(lease_id, authority_generation, resource_kind, resource_key, owner_type, owner_id, daemon_epoch, fence, boot_identity, ttl_ms, last_heartbeat_seq, expires_at_ms, state)
                     VALUES(?1, ?2, 'execution', ?3, 'replay_worker', ?4, ?5, 1, ?6, 60000, 1, ?7, 'held')",
                    params![lid.to_string(), ag, rkey, wid.to_string(), ep, daemon.boot_identity, now_i + 60_000],
                )?;
            }
            Ok(())
        })
        .unwrap();

    // 1. ReconcileAction (recovery_ops.rs:433)
    let caller = CallerAuthority {
        actor_id: ActorId::new("user:cldb434").unwrap(),
        role: CallerRole::ReconcileCoordinator,
    };
    let ep = daemon.daemon_epoch;
    let c1 = caller.clone();
    store
        .execute_in_writer_tx(WriteCriticality::Normal, move |tx, now| {
            let mut evs = Vec::new();
            tx_reconcile_action(
                tx,
                now,
                ep,
                Revision::new(1),
                CommandId::from_u128(0x4340_9001),
                act_paused,
                &c1,
                ReconcileOutcome::ConfirmedSuccess,
                Some(h),
                None,
                "ok",
                None,
                None,
                &mut evs,
            )?;
            tx_reconcile_action(
                tx,
                now,
                ep,
                Revision::new(1),
                CommandId::from_u128(0x4340_9002),
                act_active,
                &c1,
                ReconcileOutcome::ConfirmedSuccess,
                Some(h),
                None,
                "ok",
                None,
                None,
                &mut evs,
            )?;
            Ok(())
        })
        .unwrap();

    let (st_p, st_a): (String, String) = store
        .read_snapshot(|conn, _| {
            let p: String = conn.query_row(
                "SELECT state FROM workflow_runs WHERE run_id = ?1",
                [r_rec_paused.to_string()],
                |r| r.get(0),
            )?;
            let a: String = conn.query_row(
                "SELECT state FROM workflow_runs WHERE run_id = ?1",
                [r_rec_active.to_string()],
                |r| r.get(0),
            )?;
            Ok((p, a))
        })
        .unwrap();
    assert_eq!(
        st_p, "paused",
        "CLDB-434: un run debloque sous mission en pause doit rester en paused (recovery_ops)"
    );
    assert_eq!(
        st_a, "running",
        "temoin mission active doit repartir en running"
    );

    // 2. begin_timed_replay_action (mechanical_replay.rs:2887)
    let res_paused = store.begin_timed_replay_action(
        BeginMechanicalActionRequest {
            definition_node_id: Some("n1".to_owned()),
            run_id: r_disp_paused,
            step_id: step_dp,
            replay_worker_id: w_dp,
            lease_id: lease_dp,
            fence: Fence::new(1),
            action_type: "http.call".to_owned(),
            scope_key: "scope:434".to_owned(),
            provider_idempotency_key: "ik-434-p".to_owned(),
            payload_hash: h,
        },
        None,
    );
    assert!(
        matches!(res_paused, Err(StoreError::InvalidArgument { .. })),
        "CLDB-434: tx_begin_replay_action doit refuser tout dispatch sous mission en pause, recu {res_paused:?}"
    );
    let res_active = store.begin_timed_replay_action(
        BeginMechanicalActionRequest {
            definition_node_id: Some("n1".to_owned()),
            run_id: r_disp_active,
            step_id: step_da,
            replay_worker_id: w_da,
            lease_id: lease_da,
            fence: Fence::new(1),
            action_type: "http.call".to_owned(),
            scope_key: "scope:434".to_owned(),
            provider_idempotency_key: "ik-434-a".to_owned(),
            payload_hash: h,
        },
        None,
    );
    assert!(
        res_active.is_ok(),
        "temoin dispatch sous mission active doit reussir: {res_active:?}"
    );

    // 3. tx_unblock_resolved_unknown_mechanical (mechanical_replay.rs:4585) via daemon recovery
    let reopened = store.restart_same_lineage().unwrap();
    let (_, prev_mode, started_ev) = reopened
        .enter_daemon_recovery("boot-434", DaemonInstanceId::from_u128(0x4340_9999))
        .unwrap();
    reopened
        .finish_daemon_recovery(prev_mode, started_ev.event_id, vec![])
        .unwrap();
    let (st_mech, queued_workers): (String, i64) = reopened
        .read_snapshot(|conn, _| {
            let st: String = conn.query_row(
                "SELECT state FROM workflow_runs WHERE run_id = ?1",
                [r_mech_paused.to_string()],
                |r| r.get(0),
            )?;
            let q: i64 = conn.query_row(
                "SELECT COUNT(*) FROM replay_workers WHERE run_id = ?1 AND state = 'queued'",
                [r_mech_paused.to_string()],
                |r| r.get(0),
            )?;
            Ok((st, q))
        })
        .unwrap();
    assert_eq!(
        st_mech, "paused",
        "CLDB-434: tx_unblock_resolved_unknown_mechanical doit garder le run en paused si la mission est en pause"
    );
    assert_eq!(
        queued_workers, 0,
        "CLDB-434: aucun worker de replay ne doit etre remis en file sous mission en pause"
    );
    reopened.shutdown().unwrap();
}
