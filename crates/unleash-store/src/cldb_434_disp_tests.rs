// SPDX-License-Identifier: Apache-2.0
#![allow(clippy::too_many_lines)]
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use rusqlite::params;
use serde_json::Map;
use unleash_domain::{
    ActionId, ActorId, CommandId, Fence, HostId, LeaseId, MissionId, ProcessId, ProcessRunUuid,
    ProjectId, ReceiptId, Revision, RunId, Sha256Digest, TerminalId,
};
use unleash_protocol::{CommandEnvelope, ProtocolVersion};
use uuid::Uuid;

use super::{DispositionCommand, resolve_linked_blocked_run};
use crate::terminal_allocations::terminal_release_types::TerminalReleaseContext;
use crate::terminal_allocations::{TerminalIdentityBackend, TerminalProcessIdentity};
use crate::{CallerAuthority, CallerRole, StoreConfig, UnleashStore, WriteCriticality};

#[test]
fn cldb_434_terminal_release_disposition_keeps_run_paused_when_mission_paused() {
    let dir = tempfile::Builder::new()
        .prefix("c434d")
        .rand_bytes(3)
        .tempdir()
        .unwrap();
    let store = UnleashStore::open(StoreConfig::new(dir.path())).unwrap();
    let daemon = store.daemon_state().unwrap();
    let cfg = store.config().clone();
    let proj = ProjectId::from_u128(0x4341_0001);
    let m_paused = MissionId::from_u128(0x4341_0010);
    let m_active = MissionId::from_u128(0x4341_0011);
    let r_paused = RunId::from_u128(0x4341_0100);
    let r_active = RunId::from_u128(0x4341_0101);
    let h = Sha256Digest::from_bytes(b"cldb-434-disp");

    store
        .register_principal("user:cldb434d", "user", "user:cldb434d")
        .unwrap();
    let daemon_c = daemon.clone();
    store
        .execute_in_writer_tx(WriteCriticality::Critical, move |tx, now| {
            let now_i = now.as_i64();
            let hs = h.as_prefixed_str();
            tx.execute(
                "INSERT INTO object_records(object_hash, object_generation, relative_path, byte_length, media_type, state, created_at_ms)
                 VALUES(?1, 1, 'cldb434d.bin', 13, 'application/json', 'live', ?2)",
                params![hs, now_i],
            )?;
            tx.execute(
                "INSERT INTO projects(project_id, name, weight, state, revision, created_at_ms)
                 VALUES(?1, 'p434d', 1, 'active', 1, ?2)",
                params![proj.to_string(), now_i],
            )?;
            tx.execute(
                "INSERT INTO workflow_versions(workflow_version_id, schema_version, visibility, content_hash, created_at_ms)
                 VALUES('wf-434d', 1, 'published', ?1, ?2)",
                params![hs, now_i],
            )?;
            for (mid, st) in [(m_paused, "paused"), (m_active, "active")] {
                tx.execute(
                    "INSERT INTO missions(mission_id, project_id, owner_kind, owner_user_id, completion_policy, state, revision)
                     VALUES(?1, ?2, 'user', 'user:cldb434d', 'human', ?3, 1)",
                    params![mid.to_string(), proj.to_string(), st],
                )?;
            }
            for (rid, mid) in [(r_paused, m_paused), (r_active, m_active)] {
                tx.execute(
                    "INSERT INTO workflow_runs(run_id, mission_id, workflow_version_id, purpose, selection_reason, effective_bundle_hash, state, revision, started_at_ms)
                     VALUES(?1, ?2, 'wf-434d', 'operational', 'cldb434d', ?3, 'blocked', 1, ?4)",
                    params![rid.to_string(), mid.to_string(), hs, now_i],
                )?;
            }
            let actor = ActorId::new("user:cldb434d").unwrap();
            let caller = CallerAuthority {
                actor_id: actor.clone(),
                role: CallerRole::ReconcileCoordinator,
            };
            for (idx, (rid, mid)) in [(r_paused, m_paused), (r_active, m_active)].into_iter().enumerate() {
                let n = idx as u128 + 1;
                let env = CommandEnvelope {
                    protocol_version: ProtocolVersion,
                    request_id: unleash_domain::RequestId::from_u128(0x4341_5000 + n),
                    command_id: CommandId::from_u128(0x4341_6000 + n),
                    authority_generation: daemon_c.authority_generation,
                    actor_ref: None,
                    project_id: Some(proj),
                    aggregate_id: rid.as_uuid(),
                    expected_revision: Revision::new(1),
                    command_type: "DisposeTerminalRelease".to_owned(),
                    payload: Map::new(),
                };
                let cmd = DispositionCommand {
                    caller: &caller,
                    envelope: &env,
                    receipt_id: ReceiptId::from_u128(0x4341_7000 + n),
                };
                let ctx = TerminalReleaseContext {
                    schema_version: 1,
                    command_id: env.command_id,
                    receipt_id: cmd.receipt_id,
                    action_id: ActionId::from_u128(0x4341_8000 + n),
                    terminal_id: TerminalId::from_u128(0x4341_9000 + n),
                    initial_action_id: ActionId::from_u128(0x4341_8100 + n),
                    initial_context_digest: h,
                    host_id: HostId::from_u128(0x4341_9100 + n),
                    process_id: ProcessId::from_u128(0x4341_9200 + n),
                    process_run_uuid: ProcessRunUuid::from_u128(0x4341_9300 + n),
                    actor_id: actor.clone(),
                    principal_id: actor.clone(),
                    authority_generation: daemon_c.authority_generation,
                    daemon_epoch: daemon_c.daemon_epoch,
                    daemon_boot_identity: daemon_c.boot_identity.clone(),
                    project_id: proj,
                    scope_revision: Revision::new(1),
                    mission_id: mid,
                    mission_revision: Revision::new(1),
                    policy_revision: Revision::new(1),
                    security_policy_digest: h,
                    runtime_settings_digest: h,
                    lease_id: LeaseId::from_u128(0x4341_9400 + n),
                    resource_fence: Fence::new(1),
                    control_revision: Revision::new(1),
                    source_expires_at_ms: now,
                    expected_os_identity: TerminalProcessIdentity {
                        pid: 1,
                        pgid: 1,
                        backend: TerminalIdentityBackend::MacosProcPidinfo,
                        boot_identity: daemon_c.boot_identity.clone(),
                        start_identity: "start-434".to_owned(),
                        owner_uid: daemon_c.owner_uid,
                    },
                };
                tx.execute(
                    "INSERT INTO command_receipts(actor_id, command_id, authority_generation, receipt_id, request_id, command_type, command_digest, aggregate_id, state, response_state, response_json, response_retained_until_ms, committed_at_ms)
                     VALUES(?1, ?2, ?3, ?4, ?5, 'DisposeTerminalRelease', ?6, ?7, 'completed', 'full', '{}', ?8, ?9)",
                    params![
                        actor.as_str(),
                        env.command_id.to_string(),
                        daemon_c.authority_generation.to_string(),
                        cmd.receipt_id.to_string(),
                        env.request_id.to_string(),
                        hs,
                        rid.to_string(),
                        now_i + 60_000,
                        now_i
                    ],
                )?;
                let rec_ev = Uuid::from_u128(0x4341_a000 + n).to_string();
                resolve_linked_blocked_run(tx, &cfg, &daemon_c, now, &cmd, &ctx, &rec_ev, rid)?;
            }
            Ok(())
        })
        .unwrap();

    let (st_p, st_a): (String, String) = store
        .read_snapshot(|conn, _| {
            let p: String = conn.query_row(
                "SELECT state FROM workflow_runs WHERE run_id = ?1",
                [r_paused.to_string()],
                |r| r.get(0),
            )?;
            let a: String = conn.query_row(
                "SELECT state FROM workflow_runs WHERE run_id = ?1",
                [r_active.to_string()],
                |r| r.get(0),
            )?;
            Ok((p, a))
        })
        .unwrap();
    assert_eq!(
        st_p, "paused",
        "CLDB-434: resolve_linked_blocked_run doit rester en paused quand la mission est en pause"
    );
    assert_eq!(st_a, "running");
    store.shutdown().unwrap();
}
