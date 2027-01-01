// SPDX-License-Identifier: Apache-2.0
//! Tests d'intégration réels `HYP-UNL-009` / `UNL-01` : coordination `active_lease` multi-Pod,
//! instantanés `SQLite` fencés sur `MySQL` 8.4 `InnoDB` TLS, anti-split-brain (`StaleFence` /
//! `StaleEpoch`) et bascules réelles `SIGTERM` (`RPO=0`) et `SIGKILL` sur 2 binaires `unleashd`.

#![cfg(feature = "mysql")]
#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::too_many_lines,
    clippy::print_stderr
)]

use std::ffi::OsString;
use std::os::unix::fs::PermissionsExt as _;
use std::path::Path;
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

use serde_json::{Map, Value, json};
use unleash_client::{ClientConfig, ClientError, UnleashClient};
use unleash_daemon::ha_leader::{DaemonHaRuntimeConfig, resolve_daemon_ha_environment};
use unleash_domain::{ActorId, CommandId, ProjectId, RequestId, Revision};
use unleash_protocol::{
    ClientKind, CommandEnvelope, ProtocolVersion, QueryEnvelope, ReasonCode, ReceiptState,
};
use unleash_store::ha_mysql::{HaHydrationOutcome, MySqlHaConfig, MySqlHaCoordinator};
use unleash_store::{
    AggregateKind, CommandMutation, CommitCommandRequest, StoreConfig, StoreError, UnleashStore,
};
use unleash_testkit::local_test_dir;
use uuid::Uuid;

fn env_pairs(items: &[(&str, &str)]) -> Vec<(OsString, OsString)> {
    items
        .iter()
        .map(|(k, v)| (OsString::from(k), OsString::from(v)))
        .collect()
}

fn write_private_file(dir: &Path, name: &str, content: &str, mode: u32) -> std::path::PathBuf {
    let path = dir.join(name);
    std::fs::write(&path, content).expect("write file");
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(mode)).expect("chmod");
    path
}

#[test]
fn t_hyp_unl_009_active_lease_env_validation_fail_closed() {
    let tmp = local_test_dir("ha-env-check").expect("tmp dir");
    let ca_file = write_private_file(
        tmp.path(),
        "ca.pem",
        "-----BEGIN CERTIFICATE-----\nFAKE\n-----END CERTIFICATE-----\n",
        0o644,
    );
    let pass_file = write_private_file(tmp.path(), "pass", "not-a-real-secret-value", 0o400);
    let ca_str = ca_file.to_str().expect("ca utf8");
    let pass_str = pass_file.to_str().expect("pass utf8");

    // 1. active_lease sans coordonnées MySQL -> refus fail-closed.
    let missing_mysql = resolve_daemon_ha_environment(env_pairs(&[
        ("UNLEASH_HA_MODE", "active_lease"),
        ("UNLEASH_STORAGE_BACKEND", "mysql"),
        ("UNLEASH_HA_LEASE_NAME", "unleash-scheduler-leader"),
        ("UNLEASH_HA_HOLDER_IDENTITY", "pod-a"),
    ]));
    assert!(
        missing_mysql.is_err(),
        "active_lease sans UNLEASH_MYSQL_* doit échouer"
    );

    // 2. active_lease avec UNLEASH_STORAGE_BACKEND=sqlite -> refus fail-closed.
    let wrong_backend = resolve_daemon_ha_environment(env_pairs(&[
        ("UNLEASH_HA_MODE", "active_lease"),
        ("UNLEASH_STORAGE_BACKEND", "sqlite"),
        ("UNLEASH_HA_LEASE_NAME", "unleash-scheduler-leader"),
        ("UNLEASH_HA_HOLDER_IDENTITY", "pod-a"),
        ("UNLEASH_MYSQL_HOST", "127.0.0.1"),
        ("UNLEASH_MYSQL_DATABASE", "unleash_ha"),
        ("UNLEASH_MYSQL_USER", "unleash"),
        ("UNLEASH_MYSQL_PASSWORD_FILE", pass_str),
        ("UNLEASH_MYSQL_TLS_CA_FILE", ca_str),
    ]));
    assert!(
        wrong_backend.is_err(),
        "active_lease avec sqlite doit échouer"
    );

    // 3. UNLEASH_NATS_URL toujours refusé même en active_lease + mysql (ADR-26).
    let with_nats = resolve_daemon_ha_environment(env_pairs(&[
        ("UNLEASH_HA_MODE", "active_lease"),
        ("UNLEASH_STORAGE_BACKEND", "mysql"),
        ("UNLEASH_HA_LEASE_NAME", "unleash-scheduler-leader"),
        ("UNLEASH_HA_HOLDER_IDENTITY", "pod-a"),
        ("UNLEASH_NATS_URL", "tls://nats.internal:4222"),
        ("UNLEASH_MYSQL_HOST", "127.0.0.1"),
        ("UNLEASH_MYSQL_DATABASE", "unleash_ha"),
        ("UNLEASH_MYSQL_USER", "unleash"),
        ("UNLEASH_MYSQL_PASSWORD_FILE", pass_str),
        ("UNLEASH_MYSQL_TLS_CA_FILE", ca_str),
    ]));
    assert!(with_nats.is_err(), "UNLEASH_NATS_URL doit rester refusé");

    // 4. TLS affaibli (disabled/preferred) -> refus fail-closed.
    for weak_tls in ["disabled", "preferred", "required"] {
        let weak = resolve_daemon_ha_environment(env_pairs(&[
            ("UNLEASH_HA_MODE", "active_lease"),
            ("UNLEASH_STORAGE_BACKEND", "mysql"),
            ("UNLEASH_HA_LEASE_NAME", "unleash-scheduler-leader"),
            ("UNLEASH_HA_HOLDER_IDENTITY", "pod-a"),
            ("UNLEASH_MYSQL_HOST", "127.0.0.1"),
            ("UNLEASH_MYSQL_DATABASE", "unleash_ha"),
            ("UNLEASH_MYSQL_USER", "unleash"),
            ("UNLEASH_MYSQL_PASSWORD_FILE", pass_str),
            ("UNLEASH_MYSQL_TLS_CA_FILE", ca_str),
            ("UNLEASH_MYSQL_TLS_MODE", weak_tls),
        ]));
        assert!(weak.is_err(), "TLS mode '{weak_tls}' doit être refusé");
    }

    // 4b. URL leader en HTTP clair -> refus fail-closed (le relais Standby -> Leader exige TLS).
    let cleartext_url = resolve_daemon_ha_environment(env_pairs(&[
        ("UNLEASH_HA_MODE", "active_lease"),
        ("UNLEASH_STORAGE_BACKEND", "mysql"),
        ("UNLEASH_HA_LEASE_NAME", "unleash-scheduler-leader"),
        ("UNLEASH_HA_HOLDER_IDENTITY", "unleash-web-0"),
        ("UNLEASH_HA_ADVERTISE_WEB_URL", "http://10.42.0.15:7432"),
        ("UNLEASH_MYSQL_HOST", "127.0.0.1"),
        ("UNLEASH_MYSQL_DATABASE", "unleash_ha"),
        ("UNLEASH_MYSQL_USER", "unleash"),
        ("UNLEASH_MYSQL_PASSWORD_FILE", pass_str),
        ("UNLEASH_MYSQL_TLS_CA_FILE", ca_str),
        ("UNLEASH_MYSQL_TLS_MODE", "verify_identity"),
    ]));
    assert!(
        cleartext_url.is_err(),
        "UNLEASH_HA_ADVERTISE_WEB_URL http:// doit être refusé"
    );

    // 5. Configuration active_lease + MySQL TLS complète -> acceptée.
    let valid = resolve_daemon_ha_environment(env_pairs(&[
        ("UNLEASH_HA_MODE", "active_lease"),
        ("UNLEASH_STORAGE_BACKEND", "mysql"),
        ("UNLEASH_HA_LEASE_NAME", "unleash-scheduler-leader"),
        ("UNLEASH_HA_HOLDER_IDENTITY", "unleash-web-0"),
        ("UNLEASH_HA_ADVERTISE_WEB_URL", "https://10.42.0.15:7432"),
        ("UNLEASH_HA_LEASE_DURATION_SECS", "15"),
        ("UNLEASH_HA_RENEW_DEADLINE_SECS", "10"),
        ("UNLEASH_HA_RETRY_PERIOD_SECS", "2"),
        ("UNLEASH_MYSQL_HOST", "127.0.0.1"),
        ("UNLEASH_MYSQL_PORT", "3306"),
        ("UNLEASH_MYSQL_DATABASE", "unleash_ha"),
        ("UNLEASH_MYSQL_USER", "unleash"),
        ("UNLEASH_MYSQL_PASSWORD_FILE", pass_str),
        ("UNLEASH_MYSQL_TLS_CA_FILE", ca_str),
        ("UNLEASH_MYSQL_TLS_MODE", "verify_identity"),
    ]))
    .expect("configuration active_lease MySQL TLS valide");

    match valid {
        DaemonHaRuntimeConfig::ActiveLease(cfg) => {
            assert_eq!(cfg.lease_name, "unleash-scheduler-leader");
            assert_eq!(cfg.holder_identity, "unleash-web-0");
            assert_eq!(
                cfg.advertise_web_url.as_deref(),
                Some("https://10.42.0.15:7432")
            );
            assert_eq!(cfg.timing.lease_duration_ms, 15_000);
            assert_eq!(cfg.timing.renew_deadline_ms, 10_000);
            assert_eq!(cfg.timing.retry_period_ms, 2_000);
        }
        DaemonHaRuntimeConfig::LocalSingleAuthority => panic!("attendu ActiveLease"),
    }
}

struct ChildGuard {
    child: Option<Child>,
}

impl ChildGuard {
    fn new(child: Child) -> Self {
        Self { child: Some(child) }
    }

    fn pid(&self) -> u32 {
        self.child.as_ref().expect("child alive").id()
    }

    fn send_sigterm(&mut self) {
        if let Some(ref c) = self.child {
            let _ = Command::new("kill")
                .args(["-TERM", &c.id().to_string()])
                .status();
        }
    }

    fn wait_exit(&mut self, timeout: Duration) -> std::process::ExitStatus {
        let deadline = Instant::now() + timeout;
        let child = self.child.as_mut().expect("child present");
        loop {
            if let Some(status) = child.try_wait().expect("try_wait") {
                self.child = None;
                return status;
            }
            assert!(
                Instant::now() < deadline,
                "unleashd n'a pas quitté dans {timeout:?}"
            );
            std::thread::sleep(Duration::from_millis(50));
        }
    }

    fn send_sigkill_and_reap(&mut self) {
        if let Some(mut c) = self.child.take() {
            let _ = c.kill();
            let _ = c.wait();
        }
    }
}

impl Drop for ChildGuard {
    fn drop(&mut self) {
        self.send_sigkill_and_reap();
    }
}

fn spawn_active_lease_unleashd(
    data_root: &Path,
    rdv_dir: &Path,
    lease_name: &str,
    holder_id: &str,
    advertise_web_url: &str,
) -> ChildGuard {
    let bin = env!("CARGO_BIN_EXE_unleashd");
    let mut cmd = Command::new(bin);
    cmd.args([
        "--data-root",
        data_root.to_str().expect("data_root utf8"),
        "--rendezvous-dir",
        rdv_dir.to_str().expect("rdv utf8"),
        "--foreground",
    ])
    .env("UNLEASH_HA_MODE", "active_lease")
    .env("UNLEASH_STORAGE_BACKEND", "mysql")
    .env("UNLEASH_HA_LEASE_NAME", lease_name)
    .env("UNLEASH_HA_HOLDER_IDENTITY", holder_id)
    .env("UNLEASH_HA_ADVERTISE_WEB_URL", advertise_web_url)
    .env("UNLEASH_HA_LEASE_DURATION_MS", "3000")
    .env("UNLEASH_HA_RENEW_DEADLINE_MS", "2000")
    .env("UNLEASH_HA_RETRY_PERIOD_MS", "250")
    .env("UNLEASH_LIVE_TESTS", "0")
    .stdout(Stdio::null())
    .stderr(Stdio::inherit());

    for var in [
        "UNLEASH_MYSQL_HOST",
        "UNLEASH_MYSQL_PORT",
        "UNLEASH_MYSQL_DATABASE",
        "UNLEASH_MYSQL_USER",
        "UNLEASH_MYSQL_PASSWORD_FILE",
        "UNLEASH_MYSQL_PASSWORD",
        "UNLEASH_MYSQL_TLS_CA_FILE",
        "UNLEASH_MYSQL_TLS_MODE",
    ] {
        if let Ok(val) = std::env::var(var) {
            cmd.env(var, val);
        }
    }

    ChildGuard::new(cmd.spawn().expect("spawn unleashd"))
}

async fn query_daemon_status(sock: &Path) -> Result<Value, ClientError> {
    let mut client = UnleashClient::connect(
        ClientConfig::new(sock.to_path_buf(), ClientKind::Cli, "0.1.0")
            .with_timeouts(Duration::from_secs(2), Duration::from_secs(2)),
    )
    .await?;
    let resp = client
        .query(&QueryEnvelope {
            protocol_version: ProtocolVersion,
            request_id: RequestId::from_uuid(Uuid::new_v4()),
            query_type: String::from("GetDaemonStatus"),
            project_id: None,
            payload: Map::new(),
        })
        .await?;
    Ok(resp.result)
}

async fn wait_for_ha_role(sock: &Path, expected_role: Option<&str>, timeout: Duration) -> Value {
    let deadline = Instant::now() + timeout;
    loop {
        if let Ok(val) = query_daemon_status(sock).await {
            let role = val.get("ha_role").and_then(Value::as_str);
            let mode = val.get("mode").and_then(Value::as_str);
            let matched = match expected_role {
                Some("leader") => role == Some("leader") && mode == Some("ready"),
                Some(r) => role == Some(r),
                None => role.is_some(),
            };
            if matched {
                return val;
            }
        }
        assert!(
            Instant::now() < deadline,
            "délai dépassé en attendant ha_role={expected_role:?} sur {}",
            sock.display()
        );
        tokio::time::sleep(Duration::from_millis(120)).await;
    }
}

async fn create_project_ipc(
    sock: &Path,
    project_id: ProjectId,
    name: &str,
) -> Result<(), ClientError> {
    let mut client = UnleashClient::connect(
        ClientConfig::new(sock.to_path_buf(), ClientKind::Cli, "0.1.0")
            .with_timeouts(Duration::from_secs(3), Duration::from_secs(3)),
    )
    .await?;
    let auth = client.hello().authority_generation;
    let payload = match json!({ "name": name, "weight": 1 }) {
        Value::Object(m) => m,
        _ => Map::new(),
    };
    let receipt = client
        .send_command(&CommandEnvelope {
            protocol_version: ProtocolVersion,
            request_id: RequestId::from_uuid(Uuid::new_v4()),
            command_id: CommandId::from_uuid(Uuid::new_v4()),
            authority_generation: auth,
            actor_ref: None,
            project_id: Some(project_id),
            aggregate_id: project_id.as_uuid(),
            expected_revision: Revision::INITIAL,
            command_type: String::from("CreateProject"),
            payload,
        })
        .await?;
    assert!(matches!(
        receipt.state,
        ReceiptState::Completed | ReceiptState::Accepted
    ));
    Ok(())
}

async fn get_project_name_ipc(sock: &Path, project_id: ProjectId) -> String {
    let mut client = UnleashClient::connect(
        ClientConfig::new(sock.to_path_buf(), ClientKind::Cli, "0.1.0")
            .with_timeouts(Duration::from_secs(3), Duration::from_secs(3)),
    )
    .await
    .expect("connect GetProject");
    let resp = client
        .query(&QueryEnvelope {
            protocol_version: ProtocolVersion,
            request_id: RequestId::from_uuid(Uuid::new_v4()),
            query_type: String::from("GetProject"),
            project_id: Some(project_id),
            payload: Map::new(),
        })
        .await
        .expect("query GetProject");
    resp.result
        .get("name")
        .and_then(Value::as_str)
        .expect("project name in GetProject response")
        .to_owned()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "requires live MySQL 8.4 TLS fixture"]
async fn live_ha_active_lease_mysql_election_fencing_and_two_daemons_failover() {
    let mysql_cfg = MySqlHaConfig::from_env().expect("UNLEASH_MYSQL_* env requis");
    let coordinator = MySqlHaCoordinator::connect(mysql_cfg)
        .await
        .expect("connexion MySQL 8.4 TLS HA");

    // -----------------------------------------------------------------------
    // Phase 1 : Élection, clôture monotone, publication fencée et anti-split-brain
    // -----------------------------------------------------------------------
    let lease_unit = format!("qualif-unit-{}", &Uuid::new_v4().simple().to_string()[..12]);
    let snap_a = coordinator
        .acquire_or_renew(
            &lease_unit,
            "pod-a",
            Some("https://127.0.0.1:17431"),
            15_000,
            None,
        )
        .await
        .expect("pod-a acquire");
    assert_eq!(snap_a.holder_identity.as_deref(), Some("pod-a"));
    assert_eq!(snap_a.lease_transitions, 1);

    let snap_b = coordinator
        .acquire_or_renew(
            &lease_unit,
            "pod-b",
            Some("https://127.0.0.1:17432"),
            15_000,
            None,
        )
        .await
        .expect("pod-b standby");
    assert_eq!(snap_b.holder_identity.as_deref(), Some("pod-a"));
    assert_eq!(snap_b.lease_transitions, 1);
    assert_eq!(
        snap_b.leader_web_url.as_deref(),
        Some("https://127.0.0.1:17431")
    );

    coordinator
        .verify_active_fence(&lease_unit, "pod-a", 1, None)
        .await
        .expect("fence 1 active pour pod-a");
    assert!(matches!(
        coordinator
            .verify_active_fence(&lease_unit, "pod-b", 1, None)
            .await,
        Err(StoreError::StaleFence { .. })
    ));

    // Création d'un ledger SQLite réel côté pod-a + publication fencée (UnleashStore dans spawn_blocking).
    let dir_a = local_test_dir("ha-snap-a").expect("dir_a");
    let p_unit = ProjectId::from_uuid(Uuid::new_v4());
    let dir_a_path = dir_a.path().to_path_buf();
    let auth_gen = tokio::task::spawn_blocking(move || {
        let store = UnleashStore::open(StoreConfig::new(&dir_a_path)).expect("open sqlite");
        let auth_gen = store
            .active_authority_generation()
            .expect("active_authority_generation");
        store
            .commit_command(CommitCommandRequest {
                actor_id: ActorId::new("uid:1000").expect("actor_id"),
                envelope: CommandEnvelope {
                    protocol_version: ProtocolVersion,
                    request_id: RequestId::from_uuid(Uuid::new_v4()),
                    command_id: CommandId::from_uuid(Uuid::new_v4()),
                    authority_generation: auth_gen,
                    actor_ref: None,
                    project_id: Some(p_unit),
                    aggregate_id: p_unit.as_uuid(),
                    expected_revision: Revision::INITIAL,
                    command_type: String::from("CreateProject"),
                    payload: Map::new(),
                },
                target_aggregate: AggregateKind::Project,
                operation_id: None,
                receipt_state: ReceiptState::Completed,
                result_ref: None,
                retention_days_override: None,
                fence_assertion: None,
                mutation: CommandMutation::CreateProject {
                    project_id: p_unit,
                    name: String::from("HA-Unit-Alpha"),
                    weight: 1,
                },
                events: Vec::new(),
                capacity_reservations: Vec::new(),
                budget_reservations: Vec::new(),
            })
            .expect("commit unit project");
        store.shutdown().expect("shutdown sqlite a");
        auth_gen
    })
    .await
    .expect("spawn_blocking sqlite a");

    let pub1 = coordinator
        .publish_fenced_sqlite_snapshot(&lease_unit, "pod-a", 1, dir_a.path(), None)
        .await
        .expect("publish fence=1");
    assert_eq!(pub1.lease_fence, 1);
    assert!(!pub1.unchanged);
    assert!(pub1.db_bytes > 0);

    // Déduplication à l'identique.
    let pub_dup = coordinator
        .publish_fenced_sqlite_snapshot(&lease_unit, "pod-a", 1, dir_a.path(), None)
        .await
        .expect("dedup publish");
    assert!(pub_dup.unchanged);

    // Standby ne peut JAMAIS publier un instantané (rejet StaleFence).
    let standby_pub = coordinator
        .publish_fenced_sqlite_snapshot(&lease_unit, "pod-b", 1, dir_a.path(), None)
        .await;
    assert!(
        matches!(standby_pub, Err(StoreError::StaleFence { .. })),
        "Standby doit être refusé StaleFence, observé: {standby_pub:?}"
    );

    // Relâchement gracieux par pod-a -> pod-b promu fence=2 -> zombie pod-a(fence=1) rejeté StaleFence.
    assert!(
        coordinator
            .release(&lease_unit, "pod-a", None)
            .await
            .expect("release pod-a")
    );
    let snap_b2 = coordinator
        .acquire_or_renew(
            &lease_unit,
            "pod-b",
            Some("https://127.0.0.1:17432"),
            15_000,
            None,
        )
        .await
        .expect("pod-b acquire fence=2");
    assert_eq!(snap_b2.holder_identity.as_deref(), Some("pod-b"));
    assert_eq!(snap_b2.lease_transitions, 2);

    let zombie_pub = coordinator
        .publish_fenced_sqlite_snapshot(&lease_unit, "pod-a", 1, dir_a.path(), None)
        .await;
    assert!(
        matches!(zombie_pub, Err(StoreError::StaleFence { .. })),
        "Ancien leader zombie(fence=1) doit être bloqué StaleFence: {zombie_pub:?}"
    );

    // Hydratation complète côté pod-b dans un répertoire vierge -> parité exacte du projet.
    let dir_b = local_test_dir("ha-snap-b").expect("dir_b");
    let hydrated = coordinator
        .hydrate_latest_sqlite_snapshot(&lease_unit, dir_b.path())
        .await
        .expect("hydrate pod-b");
    match hydrated {
        HaHydrationOutcome::Restored {
            lease_fence,
            db_sha256,
            authority_generation,
            ..
        } => {
            assert_eq!(lease_fence, 1);
            assert_eq!(db_sha256, pub1.db_sha256);
            assert_eq!(authority_generation, auth_gen.to_string());
        }
        HaHydrationOutcome::FreshEmpty => panic!("attendu Restored, observé FreshEmpty"),
    }
    let dir_b_path = dir_b.path().to_path_buf();
    tokio::task::spawn_blocking(move || {
        let store_restored =
            UnleashStore::open(StoreConfig::new(&dir_b_path)).expect("open restored");
        let loaded = store_restored.get_project(p_unit).expect("get_project");
        assert_eq!(loaded.name, "HA-Unit-Alpha");
        assert_eq!(
            store_restored
                .active_authority_generation()
                .expect("restored auth_gen"),
            auth_gen
        );
        store_restored.shutdown().expect("shutdown restored");
    })
    .await
    .expect("spawn_blocking restored");

    // -----------------------------------------------------------------------
    // Phase 2 : 2 vrais processus `unleashd` simultanés -> Standby refus StaleEpoch,
    //           bascule gracieuse SIGTERM (RPO=0) puis crash SIGKILL + reprise
    // -----------------------------------------------------------------------
    let lease_proc = format!("qualif-proc-{}", &Uuid::new_v4().simple().to_string()[..12]);
    let root_a = local_test_dir("ha-proc-a").expect("root_a");
    let rdv_a = local_test_dir("ha-rdv-a").expect("rdv_a");
    let root_b = local_test_dir("ha-proc-b").expect("root_b");
    let rdv_b = local_test_dir("ha-rdv-b").expect("rdv_b");
    std::fs::set_permissions(rdv_a.path(), std::fs::Permissions::from_mode(0o700)).unwrap();
    std::fs::set_permissions(rdv_b.path(), std::fs::Permissions::from_mode(0o700)).unwrap();

    let sock_a = rdv_a.path().join("daemon.sock");
    let sock_b = rdv_b.path().join("daemon.sock");

    let proc_a = spawn_active_lease_unleashd(
        root_a.path(),
        rdv_a.path(),
        &lease_proc,
        "unleashd-pod-a",
        "https://127.0.0.1:27431",
    );
    let proc_b = spawn_active_lease_unleashd(
        root_b.path(),
        rdv_b.path(),
        &lease_proc,
        "unleashd-pod-b",
        "https://127.0.0.1:27432",
    );

    let status_a = wait_for_ha_role(&sock_a, None, Duration::from_secs(15)).await;
    let status_b = wait_for_ha_role(&sock_b, None, Duration::from_secs(15)).await;
    let role_a = status_a
        .get("ha_role")
        .and_then(Value::as_str)
        .unwrap_or("");
    let role_b = status_b
        .get("ha_role")
        .and_then(Value::as_str)
        .unwrap_or("");
    assert!(
        (role_a == "leader" && role_b == "standby") || (role_a == "standby" && role_b == "leader"),
        "attendu exactement 1 leader et 1 standby, observé A={status_a}, B={status_b}"
    );

    let (
        mut leader_proc,
        leader_sock,
        mut standby_proc,
        standby_sock,
        leader_rdv,
        leader_id,
        leader_url,
    ) = if role_a == "leader" {
        let _ = wait_for_ha_role(&sock_a, Some("leader"), Duration::from_secs(10)).await;
        (
            proc_a,
            sock_a.clone(),
            proc_b,
            sock_b.clone(),
            rdv_a.path().to_path_buf(),
            "unleashd-pod-a",
            "https://127.0.0.1:27431",
        )
    } else {
        let _ = wait_for_ha_role(&sock_b, Some("leader"), Duration::from_secs(10)).await;
        (
            proc_b,
            sock_b.clone(),
            proc_a,
            sock_a.clone(),
            rdv_b.path().to_path_buf(),
            "unleashd-pod-b",
            "https://127.0.0.1:27432",
        )
    };

    // Vérifie que le Standby refuse toute écriture directe UDS avec StaleEpoch (anti split-brain).
    let standby_write = create_project_ipc(
        &standby_sock,
        ProjectId::from_uuid(Uuid::new_v4()),
        "MustFail",
    )
    .await;
    assert!(
        matches!(
            standby_write,
            Err(ClientError::Remote(ref e)) if e.reason_code == Some(ReasonCode::StaleEpoch)
        ),
        "Standby UDS doit refuser CreateProject avec StaleEpoch, observé: {standby_write:?}"
    );

    // Écriture métier sur le Leader actif.
    let p_graceful = ProjectId::from_uuid(Uuid::new_v4());
    create_project_ipc(&leader_sock, p_graceful, "HA-Live-Graceful-RPO0")
        .await
        .expect("CreateProject sur Leader");
    assert_eq!(
        get_project_name_ipc(&leader_sock, p_graceful).await,
        "HA-Live-Graceful-RPO0"
    );

    // Bascule gracieuse réelle (SIGTERM sur Leader) -> RPO = 0.
    let failover_started = Instant::now();
    let _old_pid = leader_proc.pid();
    leader_proc.send_sigterm();
    let exit_status = leader_proc.wait_exit(Duration::from_secs(10));
    assert!(
        exit_status.success(),
        "Leader SIGTERM doit quitter proprement (exit 0), observé: {exit_status}"
    );

    let promoted = wait_for_ha_role(&standby_sock, Some("leader"), Duration::from_secs(10)).await;
    let graceful_failover_ms = failover_started.elapsed().as_millis();
    assert_eq!(
        promoted.get("ha_fence").and_then(Value::as_u64),
        Some(2),
        "clôture doit passer à 2 après bascule SIGTERM: {promoted}"
    );
    assert_eq!(
        get_project_name_ipc(&standby_sock, p_graceful).await,
        "HA-Live-Graceful-RPO0",
        "RPO=0 requis après bascule gracieuse SIGTERM"
    );
    eprintln!(
        "[live_ha_daemon] Graceful SIGTERM failover succeeded in {graceful_failover_ms} ms (fence=2, RPO=0)"
    );

    // Seconde écriture + attente d'un cycle de réplication périodique (~900ms) -> SIGKILL brutal !
    let p_crash = ProjectId::from_uuid(Uuid::new_v4());
    create_project_ipc(&standby_sock, p_crash, "HA-Live-After-Sigkill")
        .await
        .expect("CreateProject 2 sur nouveau Leader");
    tokio::time::sleep(Duration::from_millis(900)).await;

    let crash_started = Instant::now();
    standby_proc.send_sigkill_and_reap();

    // Redémarre le premier nœud dans un répertoire local neuf : il doit reprendre après expiration
    // du bail (<= 3s) et hydrater les DEUX projets depuis MySQL !
    let fresh_restart_data = local_test_dir("ha-proc-restart").expect("fresh restart dir");
    let mut restarted = spawn_active_lease_unleashd(
        fresh_restart_data.path(),
        &leader_rdv,
        &lease_proc,
        leader_id,
        leader_url,
    );
    let recovered = wait_for_ha_role(&leader_sock, Some("leader"), Duration::from_secs(12)).await;
    let crash_failover_ms = crash_started.elapsed().as_millis();
    assert!(
        recovered
            .get("ha_fence")
            .and_then(Value::as_u64)
            .unwrap_or(0)
            >= 3,
        "clôture doit être >= 3 après reprise post-SIGKILL: {recovered}"
    );
    assert_eq!(
        get_project_name_ipc(&leader_sock, p_graceful).await,
        "HA-Live-Graceful-RPO0"
    );
    assert_eq!(
        get_project_name_ipc(&leader_sock, p_crash).await,
        "HA-Live-After-Sigkill"
    );
    eprintln!(
        "[live_ha_daemon] Hard SIGKILL failover succeeded in {crash_failover_ms} ms (fence>=3, 2/2 projects hydrated)"
    );

    if let Ok(metrics_path) = std::env::var("M316_HA_DAEMON_METRICS_FILE")
        && !metrics_path.trim().is_empty()
    {
        let metrics = json!({
            "observed_at_utc": chrono::Utc::now().to_rfc3339(),
            "lease_unit": lease_unit,
            "lease_proc": lease_proc,
            "snapshot_db_sha256": pub1.db_sha256,
            "snapshot_db_bytes": pub1.db_bytes,
            "standby_publish_rejected": "StaleFence",
            "zombie_leader_publish_rejected": "StaleFence",
            "standby_uds_write_rejected": "StaleEpoch",
            "graceful_sigterm_failover_ms": graceful_failover_ms,
            "graceful_sigterm_fence": promoted.get("ha_fence").and_then(Value::as_u64),
            "crash_sigkill_failover_ms": crash_failover_ms,
            "crash_sigkill_fence": recovered.get("ha_fence").and_then(Value::as_u64),
            "projects_preserved_after_sigkill": 2
        });
        let _ = std::fs::write(
            &metrics_path,
            serde_json::to_string_pretty(&metrics).expect("serialize daemon metrics"),
        );
    }

    restarted.send_sigterm();
    let _ = restarted.wait_exit(Duration::from_secs(10));
    coordinator.close().await;
}
