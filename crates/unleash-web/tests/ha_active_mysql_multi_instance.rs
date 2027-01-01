// SPDX-License-Identifier: Apache-2.0
//! Tests d'intégration multi-Pods réels `HYP-UNL-009` / `UNL-01` :
//! 2× `unleashd` réels (`active_lease`) + 2× `unleash-web` réels (TLS + cookies signés `u1.*` +
//! registre de sessions/révocations `MySQL` 8.4 `InnoDB` TLS + relais authentifié Standby → Leader)
//! + OIDC PKCE/JWKS cross-replica + bascule réelle `SIGTERM` (`RPO=0`).

#![cfg(feature = "mysql")]
#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    clippy::too_many_lines,
    clippy::print_stderr
)]

mod common;

use std::net::SocketAddr;
use std::os::unix::fs::PermissionsExt as _;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

use common::{
    FixtureDaemon, RunningWebServer, TestPki, extract_set_cookie_pair, plain_http_client,
    recv_json, with_json,
};
use serde_json::{Value, json};
use unleash_client::ClientConfig;
use unleash_domain::{ProjectId, StreamId};
use unleash_protocol::ClientKind;
use unleash_testkit::local_test_dir;
use unleash_web::session_mysql::MySqlWebSessionConfig;
use unleash_web::{
    AuthMode, PasswordAuthConfig, SECURE_SESSION_COOKIE_NAME, WebAuthConfig, WebAuthStatus,
    WebConfig, WebLogoutResult, WebServerOptions,
};
use uuid::Uuid;

fn write_secret_file(dir: &Path, name: &str, contents: &str) -> PathBuf {
    let path = dir.join(name);
    std::fs::write(&path, contents).expect("write secret file");
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600)).expect("chmod 0600");
    path
}

fn make_argon2_hash(password: &str) -> String {
    use argon2::password_hash::{PasswordHasher as _, SaltString};
    let mut salt_bytes = [0u8; 16];
    getrandom::fill(&mut salt_bytes).expect("getrandom salt");
    let salt = SaltString::encode_b64(&salt_bytes).expect("salt b64");
    argon2::Argon2::default()
        .hash_password(password.as_bytes(), &salt)
        .expect("argon2 hash")
        .to_string()
}

#[tokio::test]
async fn t_hyp_unl_009_web_mysql_session_backend_and_forged_relay_fail_closed() {
    let dir = local_test_dir("web-ha-failclosed").expect("tmp dir");
    let pw_file = write_secret_file(dir.path(), "pw.hash", &make_argon2_hash("pass-ha-2026!"));
    let key_file = write_secret_file(
        dir.path(),
        "session.key",
        "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
    );

    // 1. session_revocation_backend = "mysql" sans session_signing_key_file -> rejeté fail-closed.
    let bad_cfg = WebConfig {
        listen_addr: SocketAddr::from(([127, 0, 0, 1], 0)),
        auth_mode: AuthMode::Password,
        session_revocation_backend: Some(String::from("mysql")),
        auth: WebAuthConfig {
            password: Some(PasswordAuthConfig {
                username: String::from("operator"),
                password_hash_file: pw_file.clone(),
            }),
            ..WebAuthConfig::default()
        },
        ..WebConfig::default()
    };
    assert!(
        bad_cfg.validate_with_env_vars(&[]).is_err(),
        "mysql session backend sans session_signing_key_file doit échouer"
    );

    // 2. session_revocation_backend inconnu -> rejeté fail-closed.
    let unknown_cfg = WebConfig {
        listen_addr: SocketAddr::from(([127, 0, 0, 1], 0)),
        auth_mode: AuthMode::Password,
        session_signing_key_file: Some(key_file.clone()),
        session_revocation_backend: Some(String::from("redis")),
        auth: WebAuthConfig {
            password: Some(PasswordAuthConfig {
                username: String::from("operator"),
                password_hash_file: pw_file.clone(),
            }),
            ..WebAuthConfig::default()
        },
        ..WebConfig::default()
    };
    assert!(
        unknown_cfg.validate_with_env_vars(&[]).is_err(),
        "session_revocation_backend inconnu doit échouer"
    );

    // 3. Requête entrante avec X-Unleash-HA-Hop forgé (sans signature HMAC valide) -> 403 Forbidden.
    let daemon = FixtureDaemon::start(StreamId::from_u128(0x0009_0001));
    let valid_cfg = WebConfig {
        listen_addr: SocketAddr::from(([127, 0, 0, 1], 0)),
        auth_mode: AuthMode::Password,
        session_signing_key_file: Some(key_file),
        auth: WebAuthConfig {
            password: Some(PasswordAuthConfig {
                username: String::from("operator"),
                password_hash_file: pw_file,
            }),
            ..WebAuthConfig::default()
        },
        ..WebConfig::default()
    };
    let srv = RunningWebServer::start(
        valid_cfg,
        daemon.client_config(),
        WebServerOptions::default(),
    )
    .await;
    let client = plain_http_client();
    let forged = client
        .post(format!("http://{}/api/v1/query/ListProjects", srv.addr))
        .header("x-unleash-ha-hop", "1")
        .header("x-unleash-ha-relay-ts", "1850000000")
        .header("x-unleash-ha-relay-secure", "1")
        .header("x-unleash-ha-relay-sig", "0000deadbeef")
        .send()
        .await
        .expect("forged hop request");
    assert_eq!(
        forged.status().as_u16(),
        403,
        "un en-tête X-Unleash-HA-Hop forgé doit être immédiatement rejeté 403"
    );
    srv.shutdown().await;
}

struct DaemonChildGuard {
    child: Option<Child>,
}

impl DaemonChildGuard {
    fn new(child: Child) -> Self {
        Self { child: Some(child) }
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
            if let Some(st) = child.try_wait().expect("try_wait") {
                self.child = None;
                return st;
            }
            assert!(
                Instant::now() < deadline,
                "unleashd n'a pas quitté sous {timeout:?}"
            );
            std::thread::sleep(Duration::from_millis(50));
        }
    }

    fn kill_and_reap(&mut self) {
        if let Some(mut c) = self.child.take() {
            let _ = c.kill();
            let _ = c.wait();
        }
    }
}

impl Drop for DaemonChildGuard {
    fn drop(&mut self) {
        self.kill_and_reap();
    }
}

fn resolve_unleashd_bin() -> PathBuf {
    if let Ok(explicit) = std::env::var("UNLEASH_TEST_UNLEASHD_BIN")
        && !explicit.trim().is_empty()
    {
        return PathBuf::from(explicit);
    }
    let candidate = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("..")
        .join("target")
        .join("debug")
        .join("unleashd");
    assert!(
        candidate.is_file(),
        "binaire unleashd introuvable ({}) ; lancez cargo build -p unleash-daemon --features mysql --bin unleashd",
        candidate.display()
    );
    candidate
}

fn spawn_unleashd_for_pod(
    bin: &Path,
    data_root: &Path,
    rdv_dir: &Path,
    lease_name: &str,
    holder_id: &str,
    advertise_web_url: &str,
) -> DaemonChildGuard {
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
    DaemonChildGuard::new(cmd.spawn().expect("spawn unleashd"))
}

async fn wait_healthz_200(client: &reqwest::Client, base_url: &str, timeout: Duration) -> Value {
    let deadline = Instant::now() + timeout;
    loop {
        if let Ok(resp) = client
            .get(format!("{base_url}/api/v1/healthz"))
            .send()
            .await
            && resp.status().as_u16() == 200
            && let Ok(bytes) = resp.bytes().await
            && let Ok(val) = serde_json::from_slice::<Value>(&bytes)
            && val.get("ha_role").and_then(Value::as_str).is_some()
        {
            return val;
        }
        assert!(
            Instant::now() < deadline,
            "GET {base_url}/api/v1/healthz n'a pas convergé vers 200 HA sous {timeout:?}"
        );
        tokio::time::sleep(Duration::from_millis(120)).await;
    }
}

async fn login_password_https(
    client: &reqwest::Client,
    base_url: &str,
    username: &str,
    password: &str,
) -> (String, String) {
    let pre = client
        .get(format!("{base_url}/api/v1/auth/status"))
        .send()
        .await
        .expect("pre-auth status");
    assert_eq!(pre.status().as_u16(), 200);
    let (pre_csrf_val, _) =
        extract_set_cookie_pair(&pre, "__Host-unleash_preauth_csrf").expect("preauth csrf cookie");
    let pre_status: WebAuthStatus = recv_json(pre).await;
    let pre_csrf = pre_status.csrf_token.expect("preauth csrf token");

    let login = with_json(
        client
            .post(format!("{base_url}/api/v1/auth/login"))
            .header(
                "cookie",
                format!("__Host-unleash_preauth_csrf={pre_csrf_val}"),
            )
            .header("origin", base_url)
            .header("sec-fetch-site", "same-origin")
            .header("x-unleash-csrf", &pre_csrf),
        &json!({
            "username": username,
            "password": password
        }),
    )
    .send()
    .await
    .expect("login POST");
    assert_eq!(login.status().as_u16(), 200);
    let (sess_val, _) =
        extract_set_cookie_pair(&login, SECURE_SESSION_COOKIE_NAME).expect("signed session cookie");
    assert!(
        sess_val.starts_with("u1."),
        "cookie HA doit être signé u1.*, observé: {sess_val}"
    );
    let auth_status: WebAuthStatus = recv_json(login).await;
    assert!(auth_status.authenticated);
    let csrf = auth_status.csrf_token.expect("session csrf");
    (format!("{SECURE_SESSION_COOKIE_NAME}={sess_val}"), csrf)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "requires live MySQL 8.4 TLS fixture"]
async fn live_ha_two_pods_mysql_relay_revocation_and_failover() {
    let unleashd_bin = resolve_unleashd_bin();
    let mysql_web_cfg = MySqlWebSessionConfig::from_env().expect("UNLEASH_MYSQL_* requis");
    let lease_name = format!("qualif-web-{}", &Uuid::new_v4().simple().to_string()[..12]);

    let pki = TestPki::generate();
    let ca_pem = std::fs::read(&pki.ca_cert_path).expect("read test CA PEM");

    let shared_dir = local_test_dir("web-ha-shared-cfg").expect("shared cfg dir");
    let pw_file = write_secret_file(
        shared_dir.path(),
        "pw.hash",
        &make_argon2_hash("ha-multi-pod-secret-2026!"),
    );
    let key_file = write_secret_file(
        shared_dir.path(),
        "session.key",
        "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
    );

    let data_a = local_test_dir("web-ha-data-a").expect("data_a");
    let rdv_a = local_test_dir("web-ha-rdv-a").expect("rdv_a");
    let data_b = local_test_dir("web-ha-data-b").expect("data_b");
    let rdv_b = local_test_dir("web-ha-rdv-b").expect("rdv_b");
    std::fs::set_permissions(rdv_a.path(), std::fs::Permissions::from_mode(0o700)).unwrap();
    std::fs::set_permissions(rdv_b.path(), std::fs::Permissions::from_mode(0o700)).unwrap();

    let sock_a = rdv_a.path().join("daemon.sock");
    let sock_b = rdv_b.path().join("daemon.sock");

    let make_web_cfg = || WebConfig {
        listen_addr: SocketAddr::from(([127, 0, 0, 1], 0)),
        auth_mode: AuthMode::Password,
        tls: Some(unleash_web::WebTlsConfig {
            cert_file: pki.server_cert_path.clone(),
            key_file: pki.server_key_path.clone(),
        }),
        session_signing_key_file: Some(key_file.clone()),
        session_revocation_backend: Some(String::from("mysql")),
        auth: WebAuthConfig {
            password: Some(PasswordAuthConfig {
                username: String::from("operator"),
                password_hash_file: pw_file.clone(),
            }),
            ..WebAuthConfig::default()
        },
        ..WebConfig::default()
    };

    let make_web_opts = || WebServerOptions {
        ha_relay_ca_pem: Some(ca_pem.clone()),
        mysql_session_config: Some(mysql_web_cfg.clone()),
        ..WebServerOptions::default()
    };

    // 1. Démarrer d'abord les deux façades HTTPS unleash-web (ports éphémères connus).
    let web_a = RunningWebServer::start(
        make_web_cfg(),
        ClientConfig::new(sock_a.clone(), ClientKind::Gui, "1.0.0")
            .with_timeouts(Duration::from_secs(3), Duration::from_secs(3)),
        make_web_opts(),
    )
    .await;
    let web_b = RunningWebServer::start(
        make_web_cfg(),
        ClientConfig::new(sock_b.clone(), ClientKind::Gui, "1.0.0")
            .with_timeouts(Duration::from_secs(3), Duration::from_secs(3)),
        make_web_opts(),
    )
    .await;

    let base_a = format!("https://{}", web_a.addr);
    let base_b = format!("https://{}", web_b.addr);

    // 2. Démarrer les deux daemons unleashd (active_lease + MySQL 8.4 TLS) annonçant chacun sa façade.
    let daemon_a = spawn_unleashd_for_pod(
        &unleashd_bin,
        data_a.path(),
        rdv_a.path(),
        &lease_name,
        "pod-web-a",
        &base_a,
    );
    let daemon_b = spawn_unleashd_for_pod(
        &unleashd_bin,
        data_b.path(),
        rdv_b.path(),
        &lease_name,
        "pod-web-b",
        &base_b,
    );

    let client = pki.https_client();

    // 3. Vérifier que les DEUX Pods répondent 200 OK sur /api/v1/healthz (1 leader + 1 standby).
    let health_a = wait_healthz_200(&client, &base_a, Duration::from_secs(15)).await;
    let health_b = wait_healthz_200(&client, &base_b, Duration::from_secs(15)).await;
    let role_a = health_a
        .get("ha_role")
        .and_then(Value::as_str)
        .unwrap_or("");
    let role_b = health_b
        .get("ha_role")
        .and_then(Value::as_str)
        .unwrap_or("");
    assert!(
        (role_a == "leader" && role_b == "standby") || (role_a == "standby" && role_b == "leader"),
        "attendu 1 leader + 1 standby 200 Ready, observé A={health_a}, B={health_b}"
    );

    let (mut leader_daemon, leader_url, mut standby_daemon, standby_url) = if role_a == "leader" {
        (daemon_a, base_a.clone(), daemon_b, base_b.clone())
    } else {
        (daemon_b, base_b.clone(), daemon_a, base_a.clone())
    };

    // ?require_leader=true : Leader=200, Standby=503.
    let rl_leader = client
        .get(format!("{leader_url}/api/v1/healthz?require_leader=true"))
        .send()
        .await
        .expect("require_leader on leader");
    assert_eq!(rl_leader.status().as_u16(), 200);
    let rl_standby = client
        .get(format!("{standby_url}/api/v1/healthz?require_leader=true"))
        .send()
        .await
        .expect("require_leader on standby");
    assert_eq!(rl_standby.status().as_u16(), 503);

    // 4. Authentifier 2 sessions indépendantes sur le Leader (aucun fichier partagé, MySQL seul).
    let (cookie_1, csrf_1) = login_password_https(
        &client,
        &leader_url,
        "operator",
        "ha-multi-pod-secret-2026!",
    )
    .await;
    let (cookie_2, csrf_2) = login_password_https(
        &client,
        &leader_url,
        "operator",
        "ha-multi-pod-secret-2026!",
    )
    .await;

    // 5. Envoyer une ÉCRITURE métier directement sur le STANDBY -> relais authentifié vers Leader -> 200 OK !
    let relayed_project_id = ProjectId::from_uuid(Uuid::new_v4());
    let create_via_standby = with_json(
        client
            .post(format!("{standby_url}/api/v1/command/CreateProject"))
            .header("cookie", &cookie_1)
            .header("origin", &standby_url)
            .header("sec-fetch-site", "same-origin")
            .header("x-unleash-csrf", &csrf_1),
        &json!({
            "project_id": relayed_project_id,
            "aggregate_id": relayed_project_id.as_uuid(),
            "expected_revision": 0,
            "command_id": Uuid::new_v4(),
            "payload": { "name": "Relayed-Via-Standby-TLS", "weight": 1 }
        }),
    )
    .send()
    .await
    .expect("CreateProject on Standby");
    assert_eq!(
        create_via_standby.status().as_u16(),
        200,
        "Standby doit relayer CreateProject de manière transparente vers le Leader actif"
    );

    // Vérifier lecture sur Standby ET sur Leader -> exactement le projet créé.
    for (label, target) in [("standby", &standby_url), ("leader", &leader_url)] {
        let q = with_json(
            client
                .post(format!("{target}/api/v1/query/GetProject"))
                .header("cookie", &cookie_1)
                .header("origin", target)
                .header("sec-fetch-site", "same-origin")
                .header("x-unleash-csrf", &csrf_1),
            &json!({
                "project_id": relayed_project_id,
                "payload": {}
            }),
        )
        .send()
        .await
        .expect("GetProject");
        assert_eq!(q.status().as_u16(), 200, "GetProject failed on {label}");
        let body: Value = recv_json(q).await;
        assert_eq!(
            body.pointer("/result/name").and_then(Value::as_str),
            Some("Relayed-Via-Standby-TLS"),
            "projet manquant sur {label}: {body}"
        );
    }

    // Réchauffer cookie_2 aussi sur le Standby.
    let warm_2 = with_json(
        client
            .post(format!("{standby_url}/api/v1/query/ListProjects"))
            .header("cookie", &cookie_2)
            .header("origin", &standby_url)
            .header("sec-fetch-site", "same-origin")
            .header("x-unleash-csrf", &csrf_2),
        &json!({ "project_id": null, "payload": {} }),
    )
    .send()
    .await
    .expect("warm session 2 on standby");
    assert_eq!(warm_2.status().as_u16(), 200);

    // 6. Révocation immédiate cross-replica via MySQL unleash_ha_web_sessions :
    //    logout cookie_1 sur Leader -> rejet 401 immédiat sur Standby (même en cache RAM),
    //    tandis que cookie_2 reste 200 OK !
    let logout_1 = client
        .post(format!("{leader_url}/api/v1/auth/logout"))
        .header("cookie", &cookie_1)
        .header("origin", &leader_url)
        .header("sec-fetch-site", "same-origin")
        .header("x-unleash-csrf", &csrf_1)
        .send()
        .await
        .expect("logout session 1 on leader");
    assert_eq!(logout_1.status().as_u16(), 200);
    let logout_body: WebLogoutResult = recv_json(logout_1).await;
    assert!(logout_body.logged_out);
    assert_eq!(
        logout_body.revocation_propagation,
        unleash_web::RevocationPropagation::Confirmed,
        "la révocation MySQL doit être confirmée"
    );

    let revoked_on_standby = with_json(
        client
            .post(format!("{standby_url}/api/v1/query/ListProjects"))
            .header("cookie", &cookie_1)
            .header("origin", &standby_url)
            .header("sec-fetch-site", "same-origin")
            .header("x-unleash-csrf", &csrf_1),
        &json!({ "project_id": null, "payload": {} }),
    )
    .send()
    .await
    .expect("revoked cookie_1 on standby");
    assert_eq!(
        revoked_on_standby.status().as_u16(),
        401,
        "Standby doit immédiatement rejeter en 401 la session révoquée sur le Leader via MySQL"
    );

    let still_ok_2 = with_json(
        client
            .post(format!("{standby_url}/api/v1/query/ListProjects"))
            .header("cookie", &cookie_2)
            .header("origin", &standby_url)
            .header("sec-fetch-site", "same-origin")
            .header("x-unleash-csrf", &csrf_2),
        &json!({ "project_id": null, "payload": {} }),
    )
    .send()
    .await
    .expect("session 2 unaffected");
    assert_eq!(still_ok_2.status().as_u16(), 200);

    // 7. Bascule réelle SIGTERM sur le Leader unleashd -> Standby devient Leader (fence=2),
    //    et l'API Web sur le Pod promu sert immédiatement les données existantes (RPO=0) + nouvelles écritures !
    let failover_start = Instant::now();
    leader_daemon.send_sigterm();
    let leader_exit = leader_daemon.wait_exit(Duration::from_secs(10));
    assert!(
        leader_exit.success(),
        "Leader unleashd SIGTERM doit sortir 0"
    );

    let deadline = Instant::now() + Duration::from_secs(10);
    let promoted_health = loop {
        if let Ok(resp) = client
            .get(format!("{standby_url}/api/v1/healthz"))
            .send()
            .await
            && resp.status().as_u16() == 200
            && let Ok(bytes) = resp.bytes().await
            && let Ok(val) = serde_json::from_slice::<Value>(&bytes)
            && val.get("ha_role").and_then(Value::as_str) == Some("leader")
            && val.get("writable").and_then(Value::as_bool) == Some(true)
        {
            break val;
        }
        assert!(
            Instant::now() < deadline,
            "Standby Web n'est pas passé Leader sous 10s"
        );
        tokio::time::sleep(Duration::from_millis(120)).await;
    };
    let web_failover_ms = failover_start.elapsed().as_millis();
    assert_eq!(
        promoted_health.get("ha_fence").and_then(Value::as_u64),
        Some(2)
    );

    // Lecture du projet créé AVANT bascule -> RPO=0 !
    let post_failover_get = with_json(
        client
            .post(format!("{standby_url}/api/v1/query/GetProject"))
            .header("cookie", &cookie_2)
            .header("origin", &standby_url)
            .header("sec-fetch-site", "same-origin")
            .header("x-unleash-csrf", &csrf_2),
        &json!({
            "project_id": relayed_project_id,
            "payload": {}
        }),
    )
    .send()
    .await
    .expect("post-failover GetProject");
    assert_eq!(post_failover_get.status().as_u16(), 200);
    let pf_body: Value = recv_json(post_failover_get).await;
    assert_eq!(
        pf_body.pointer("/result/name").and_then(Value::as_str),
        Some("Relayed-Via-Standby-TLS")
    );

    // Nouvelle écriture sur le Pod promu Leader -> 200 OK !
    let post_project_id = ProjectId::from_uuid(Uuid::new_v4());
    let post_write = with_json(
        client
            .post(format!("{standby_url}/api/v1/command/CreateProject"))
            .header("cookie", &cookie_2)
            .header("origin", &standby_url)
            .header("sec-fetch-site", "same-origin")
            .header("x-unleash-csrf", &csrf_2),
        &json!({
            "project_id": post_project_id,
            "aggregate_id": post_project_id.as_uuid(),
            "expected_revision": 0,
            "command_id": Uuid::new_v4(),
            "payload": { "name": "Post-Failover-Committed", "weight": 1 }
        }),
    )
    .send()
    .await
    .expect("post-failover CreateProject");
    assert_eq!(post_write.status().as_u16(), 200);

    // Écriture facultative des métriques réelles pour la preuve JSON scellée.
    if let Ok(metrics_path) = std::env::var("M316_HA_WEB_METRICS_FILE")
        && !metrics_path.trim().is_empty()
    {
        let metrics = json!({
            "observed_at_utc": chrono::Utc::now().to_rfc3339(),
            "lease_name": lease_name,
            "web_graceful_failover_ms": web_failover_ms,
            "promoted_fence": promoted_health.get("ha_fence").and_then(Value::as_u64),
            "standby_healthz_status": 200,
            "standby_require_leader_status": 503,
            "standby_relayed_write_status": 200,
            "cross_replica_mysql_revocation_status": 401,
            "independent_session_status": 200,
            "rpo_projects_preserved": true,
            "post_failover_write_status": 200
        });
        let _ = std::fs::write(
            &metrics_path,
            serde_json::to_string_pretty(&metrics).expect("serialize metrics"),
        );
    }

    eprintln!(
        "[live_ha_web] Full 2-Pod HTTPS+MySQL HA passed: standby_relay=200, mysql_revocation=401, sigterm_failover={web_failover_ms}ms (fence=2, RPO=0)"
    );

    standby_daemon.send_sigterm();
    let _ = standby_daemon.wait_exit(Duration::from_secs(10));
    web_a.shutdown().await;
    web_b.shutdown().await;
}
