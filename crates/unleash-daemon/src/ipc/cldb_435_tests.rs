// SPDX-License-Identifier: Apache-2.0
#![allow(clippy::too_many_lines)]
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use std::collections::HashSet;
use std::path::Path;
use std::sync::{Arc, Mutex, RwLock};
use std::time::Duration;

use serde_json::json;
use tokio::sync::{Mutex as AsyncMutex, Semaphore, mpsc, watch};
use unleash_domain::{ActorId, CommandId, DaemonMode, RequestId, Revision};
use unleash_platform::PeerCredentials;
use unleash_protocol::{ClientKind, CommandEnvelope, ProtocolVersion};
use unleash_store::AdmissionUnit;

use super::handle_request_interruption;
use crate::admission_fixture::POOL;
use crate::auth::{AuthenticatedSession, Capability};
use crate::config::DaemonConfig;
use crate::ipc::{DaemonRuntimeState, LocalInventorySearchPaths, SocketAccess, SubscriptionHub};
use crate::worker_launch::prepare_native_sequence_admission;

fn write_silent_worker_script(directory: &Path) -> std::path::PathBuf {
    use std::os::unix::fs::PermissionsExt as _;

    let python = ["/usr/bin/python3", "/usr/local/bin/python3", "python3"]
        .into_iter()
        .find_map(|cand| {
            let p = Path::new(cand);
            if p.is_absolute() {
                p.exists().then(|| p.to_path_buf())
            } else {
                std::env::var_os("PATH").and_then(|paths| {
                    std::env::split_paths(&paths)
                        .map(|d| d.join(p))
                        .find(|full| full.is_file())
                })
            }
        })
        .expect("python3 introuvable");
    let script = directory.join("silent_worker_435.py");
    std::fs::write(
        &script,
        format!(
            r#"#!{py}
import hashlib, json, os, struct, sys, time

def read_frame():
    hdr = sys.stdin.buffer.read(4)
    if not hdr or len(hdr) < 4:
        return None
    (n,) = struct.unpack(">I", hdr)
    return json.loads(sys.stdin.buffer.read(n).decode("utf-8"))

def write_frame(obj):
    b = json.dumps(obj, separators=(",", ":")).encode("utf-8")
    sys.stdout.buffer.write(struct.pack(">I", len(b)) + b)
    sys.stdout.buffer.flush()

def canon(obj):
    return "sha256:" + hashlib.sha256(json.dumps(obj, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode("utf-8")).hexdigest()

boot = read_frame()
wv, binding, pid = boot["wire_version"], boot["binding"], os.getpid()
write_frame({{"wire_version": wv, "kind": "ready", "pid": pid, "binding": binding}})
permit = read_frame()
ack = {{"wire_version": wv, "kind": "activated", "pid": pid, "binding": binding}}
if "workflow_task" in permit:
    ack["workflow_task_digest"] = canon(permit["workflow_task"])
if "entry_skill" in permit:
    ack["entry_skill_pin_digest"] = canon(permit["entry_skill"]["pin"])
write_frame(ack)
time.sleep(30)
"#,
            py = python.display()
        ),
    )
    .unwrap();
    std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o700)).unwrap();
    script
}

#[test]
fn cldb_435_request_interruption_stops_silent_worker_and_releases_slot() {
    let dir = tempfile::Builder::new()
        .prefix("c435")
        .rand_bytes(3)
        .tempdir()
        .unwrap();
    let script = write_silent_worker_script(dir.path());
    let (fixture, admission) = prepare_native_sequence_admission(dir.path());
    let inv_id = match admission.unit {
        AdmissionUnit::Invocation(id) => id,
        other => panic!("invocation attendue, recu {other:?}"),
    };
    let store = Arc::new(fixture.store);
    let daemon = store.daemon_state().unwrap();
    let cfg = DaemonConfig::default();
    let provider_transport =
        crate::provider_probe_generation_service::RemoteProbeEnvironment::from_config(
            &cfg.provider_fixture_tls_roots,
            Arc::clone(&cfg.provider_keyring),
        )
        .unwrap();
    let (drain_started_tx, draining) = watch::channel(false);
    let (stop_tx, _stop_rx) = mpsc::channel(4);
    let state = Arc::new(DaemonRuntimeState {
        rendezvous_dir: dir.path().to_path_buf(),
        terminal_children: Mutex::new(Vec::new()),
        terminal_host_launcher: Arc::clone(&cfg.terminal_host_launcher),
        broker_activity: crate::broker_activity::BrokerActivity::new(),
        invocation_workers: crate::managed_workers::ManagedWorkers::default(),
        provider_service_hosts:
            crate::provider_service_evaluation::ManagedProviderServiceHosts::new(
                dir.path().to_path_buf(),
            ),
        provider_transport,
        store: Arc::clone(&store),
        worktree_inventories: crate::worktree_inventory::RetainedWorktreeInventories::default(),
        authority_generation: daemon.authority_generation,
        daemon_epoch: daemon.daemon_epoch,
        daemon_instance_id: daemon.daemon_instance_id,
        stream_id: daemon.stream_id,
        mode: Arc::new(RwLock::new(DaemonMode::Ready)),
        browser_search_paths: LocalInventorySearchPaths::default(),
        access: SocketAccess::new(Arc::clone(&cfg.auth_verifier), 16),
        post_commit_hook: None,
        subscriptions: SubscriptionHub::new(16),
        last_published_seq: Arc::new(AsyncMutex::new(None)),
        subscriber_write_timeout: Duration::from_secs(2),
        in_flight_mutations: Arc::new(Semaphore::new(8)),
        drain_started_tx: drain_started_tx.clone(),
        stop_tx,
        supported_execution_versions: cfg.supported_execution_versions,
        restore_activation_supported: cfg.restore_activation_supported,
    });
    let session = AuthenticatedSession {
        peer_creds: PeerCredentials {
            uid: daemon.owner_uid,
            gid: 0,
            pid: Some(std::process::id()),
        },
        client_kind: ClientKind::Gui,
        actor_ref: "user:cldb435".to_owned(),
        actor_id: ActorId::new("user:cldb435").unwrap(),
        capabilities: HashSet::from([Capability::Administer, Capability::ManageMissions]),
        allowed_projects: None,
    };

    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();

    let mut freed = false;
    let mut final_state = String::new();
    let mut final_occ = 99_i64;

    rt.block_on(async {
        let (_start_cursor, _ident) = state
            .invocation_workers
            .start(Arc::clone(&store), admission, &script, draining.clone())
            .await
            .unwrap();
        assert_eq!(
            store.execution_pool_state(POOL).unwrap().current_occupation,
            1
        );

        let inv_rev: i64 = store
            .read_snapshot(|conn, _| {
                Ok(conn.query_row(
                    "SELECT revision FROM invocations WHERE invocation_id = ?1",
                    [inv_id.to_string()],
                    |r| r.get(0),
                )?)
            })
            .unwrap();

        let cmd = CommandEnvelope {
            protocol_version: ProtocolVersion,
            request_id: RequestId::from_u128(0x4350_0001),
            command_id: CommandId::from_u128(0x4350_0002),
            authority_generation: daemon.authority_generation,
            actor_ref: None,
            project_id: None,
            aggregate_id: inv_id.as_uuid(),
            expected_revision: Revision::new(u64::try_from(inv_rev).unwrap()),
            command_type: "RequestInterruption".to_owned(),
            payload: json!({
                "target_kind": "invocation",
                "target_id": inv_id.to_string(),
                "reason": "cldb435 stop silent worker"
            })
            .as_object()
            .cloned()
            .unwrap(),
        };
        let receipt = handle_request_interruption(&state, &session, &cmd)
            .await
            .unwrap();
        assert_eq!(receipt.aggregate_id, inv_id.as_uuid());

        let deadline = tokio::time::Instant::now() + Duration::from_secs(4);
        loop {
            let st: String = store
                .read_snapshot(|conn, _| {
                    Ok(conn.query_row(
                        "SELECT state FROM invocations WHERE invocation_id = ?1",
                        [inv_id.to_string()],
                        |r| r.get(0),
                    )?)
                })
                .unwrap();
            let occ = store.execution_pool_state(POOL).unwrap().current_occupation;
            final_state = st;
            final_occ = occ;
            if final_state == "waiting_durable" && final_occ == 0 {
                freed = true;
                break;
            }
            if tokio::time::Instant::now() >= deadline {
                break;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        drain_started_tx.send_replace(true);
        let _ = state.invocation_workers.close_and_wait().await;
    });

    drop(rt);
    drop(state);
    Arc::into_inner(store).unwrap().shutdown().unwrap();

    assert!(
        freed,
        "CLDB-435: RequestInterruption doit arreter le worker silencieux et liberer sa place (state={final_state}, occ={final_occ})"
    );
}

#[test]
fn cldb_435_request_interruption_on_mission_stops_silent_worker_and_releases_slot() {
    let dir = tempfile::Builder::new()
        .prefix("c435m")
        .rand_bytes(3)
        .tempdir()
        .unwrap();
    let script = write_silent_worker_script(dir.path());
    let (fixture, admission) = prepare_native_sequence_admission(dir.path());
    let inv_id = match admission.unit {
        AdmissionUnit::Invocation(id) => id,
        other => panic!("invocation attendue, recu {other:?}"),
    };
    let store = Arc::new(fixture.store);
    let daemon = store.daemon_state().unwrap();
    let (agent_id, proj_id): (String, String) = store
        .read_snapshot(|c, _| {
            let ag: String = c.query_row(
                "SELECT agent_id FROM invocations WHERE invocation_id = ?1",
                [inv_id.to_string()],
                |r| r.get(0),
            )?;
            let pr: String = c.query_row(
                "SELECT project_id FROM agents WHERE agent_id = ?1",
                [&ag],
                |r| r.get(0),
            )?;
            Ok((ag, pr))
        })
        .unwrap();
    store
        .register_principal("user:cldb435m", "user", "user:cldb435m")
        .unwrap();
    let mission_id = unleash_domain::MissionId::from_u128(0x4359_0001);
    let ag_clone = agent_id;
    let pr_clone = proj_id.clone();
    store
        .execute_in_writer_tx(unleash_store::WriteCriticality::Critical, move |tx, _| {
            tx.execute(
                "INSERT INTO missions(mission_id, project_id, owner_kind, owner_user_id, completion_policy, leader_agent_id, state, revision)
                 VALUES(?1, ?2, 'user', 'user:cldb435m', 'human', ?3, 'active', 1)",
                rusqlite::params![mission_id.to_string(), pr_clone, ag_clone],
            )?;
            Ok(())
        })
        .unwrap();

    let cfg = DaemonConfig::default();
    let provider_transport =
        crate::provider_probe_generation_service::RemoteProbeEnvironment::from_config(
            &cfg.provider_fixture_tls_roots,
            Arc::clone(&cfg.provider_keyring),
        )
        .unwrap();
    let (drain_started_tx, draining) = watch::channel(false);
    let (stop_tx, _stop_rx) = mpsc::channel(4);
    let state = Arc::new(DaemonRuntimeState {
        rendezvous_dir: dir.path().to_path_buf(),
        terminal_children: Mutex::new(Vec::new()),
        terminal_host_launcher: Arc::clone(&cfg.terminal_host_launcher),
        broker_activity: crate::broker_activity::BrokerActivity::new(),
        invocation_workers: crate::managed_workers::ManagedWorkers::default(),
        provider_service_hosts:
            crate::provider_service_evaluation::ManagedProviderServiceHosts::new(
                dir.path().to_path_buf(),
            ),
        provider_transport,
        store: Arc::clone(&store),
        worktree_inventories: crate::worktree_inventory::RetainedWorktreeInventories::default(),
        authority_generation: daemon.authority_generation,
        daemon_epoch: daemon.daemon_epoch,
        daemon_instance_id: daemon.daemon_instance_id,
        stream_id: daemon.stream_id,
        mode: Arc::new(RwLock::new(DaemonMode::Ready)),
        browser_search_paths: LocalInventorySearchPaths::default(),
        access: SocketAccess::new(Arc::clone(&cfg.auth_verifier), 16),
        post_commit_hook: None,
        subscriptions: SubscriptionHub::new(16),
        last_published_seq: Arc::new(AsyncMutex::new(None)),
        subscriber_write_timeout: Duration::from_secs(2),
        in_flight_mutations: Arc::new(Semaphore::new(8)),
        drain_started_tx: drain_started_tx.clone(),
        stop_tx,
        supported_execution_versions: cfg.supported_execution_versions,
        restore_activation_supported: cfg.restore_activation_supported,
    });
    let session = AuthenticatedSession {
        peer_creds: PeerCredentials {
            uid: daemon.owner_uid,
            gid: 0,
            pid: Some(std::process::id()),
        },
        client_kind: ClientKind::Gui,
        actor_ref: "user:cldb435m".to_owned(),
        actor_id: ActorId::new("user:cldb435m").unwrap(),
        capabilities: HashSet::from([Capability::Administer, Capability::ManageMissions]),
        allowed_projects: None,
    };

    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    let mut freed = false;
    rt.block_on(async {
        let _ = state
            .invocation_workers
            .start(Arc::clone(&store), admission, &script, draining.clone())
            .await
            .unwrap();
        let cmd = CommandEnvelope {
            protocol_version: ProtocolVersion,
            request_id: RequestId::from_u128(0x4359_0010),
            command_id: CommandId::from_u128(0x4359_0011),
            authority_generation: daemon.authority_generation,
            actor_ref: None,
            project_id: Some(proj_id.parse().unwrap()),
            aggregate_id: mission_id.as_uuid(),
            expected_revision: Revision::new(1),
            command_type: "RequestInterruption".to_owned(),
            payload: json!({
                "target_kind": "mission",
                "target_id": mission_id.to_string(),
                "reason": "cldb435 stop mission worker"
            })
            .as_object()
            .cloned()
            .unwrap(),
        };
        let rcpt = handle_request_interruption(&state, &session, &cmd)
            .await
            .unwrap();
        assert!(
            rcpt.result_ref
                .as_deref()
                .is_some_and(|r| r.starts_with("interruption:mission:"))
        );
        let deadline = tokio::time::Instant::now() + Duration::from_secs(4);
        loop {
            let st: String = store
                .read_snapshot(|c, _| {
                    Ok(c.query_row(
                        "SELECT state FROM invocations WHERE invocation_id = ?1",
                        [inv_id.to_string()],
                        |r| r.get(0),
                    )?)
                })
                .unwrap();
            let occ = store.execution_pool_state(POOL).unwrap().current_occupation;
            if st == "waiting_durable" && occ == 0 {
                freed = true;
                break;
            }
            if tokio::time::Instant::now() >= deadline {
                break;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        drain_started_tx.send_replace(true);
        let _ = state.invocation_workers.close_and_wait().await;
    });
    drop(rt);
    drop(state);
    Arc::into_inner(store).unwrap().shutdown().unwrap();
    assert!(
        freed,
        "CLDB-435: RequestInterruption(mission) doit arreter le worker silencieux rattache a la mission"
    );
}
