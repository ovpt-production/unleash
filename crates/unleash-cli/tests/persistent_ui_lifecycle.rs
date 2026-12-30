// SPDX-License-Identifier: Apache-2.0
//! Tests E2E réels du mode worker persistant confiné `unleash worker persistent-ui` /
//! `auto-entrypoint` (`Mandat 42`, `aifm.persistent-workspace.v1`) :
//! 1. Pré-vol Zero-Secret (refus `OPENAI_API_KEY`) et `GuardPort` obligatoire (refus `guard_optional`) ;
//! 2. Cycle réel complet `start → CreateProject + /workspace/tache-x.txt + contrôle GuardRequired & C14
//!    → SIGTERM pause (< 3 s, exit 0) → resume → PRAGMA integrity_check + persistance totale` ;
//! 3. Refus fail-closed au démarrage si `unleash-authority.db` est corrompue ;
//! 4. Refus au démarrage si AI-Guard n'a pas monté l'identité `GuardPort` de l'atelier (CLDB-114).

#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::too_many_lines
)]

use std::io::Read as _;
use std::net::TcpListener;
use std::os::unix::fs::PermissionsExt as _;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use serde_json::{Value, json};
use unleash_testkit::local_test_dir;
use unleash_web::auth::aiguard_proxy::{
    AIGUARD_AUTH_VERSION_V3, AiGuardRequestSignatureInput, HEADER_AIGUARD_AUTH_SIG,
    HEADER_AIGUARD_AUTH_TS, HEADER_AIGUARD_AUTH_VERSION, HEADER_AIGUARD_BODY_SHA256,
    HEADER_AIGUARD_GENERATION, HEADER_AIGUARD_NONCE, HEADER_AIGUARD_OWNER_DISPLAY_NAME,
    HEADER_AIGUARD_OWNER_PRINCIPAL, HEADER_AIGUARD_TENANT_ID, HEADER_AIGUARD_WORKSPACE_ID,
    compute_aiguard_request_hmac_v3, sha256_hex_lower,
};
use uuid::Uuid;

fn unleash_bin() -> PathBuf {
    PathBuf::from(env!("CARGO_BIN_EXE_unleash"))
}

fn unleashd_bin() -> PathBuf {
    let cli = unleash_bin();
    let candidate = cli.with_file_name(format!("unleashd{}", std::env::consts::EXE_SUFFIX));
    assert!(
        candidate.is_file(),
        "binaire unleashd introuvable à côté de unleash : {} (lancer `cargo build --bin unleashd`)",
        candidate.display()
    );
    candidate
}

fn free_loopback_port() -> u16 {
    let listener = TcpListener::bind("127.0.0.1:0").expect("bind ephemeral port");
    listener.local_addr().expect("local_addr").port()
}

fn write_hmac_key_file(dir: &Path, key: &[u8]) -> PathBuf {
    let p = dir.join("ui-proxy-hmac.key");
    std::fs::write(&p, hex::encode(key)).expect("write hmac key");
    std::fs::set_permissions(&p, std::fs::Permissions::from_mode(0o400)).expect("chmod 400");
    p
}

/// Certificat client et autorité, comme AI-Guard les monte dans l'atelier (clé fabriquée ici).
fn write_mtls_files(dir: &Path) {
    let system = Path::new("/usr/bin/openssl");
    let out = Command::new(if system.is_file() {
        system
    } else {
        Path::new("openssl")
    })
    .args([
        "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
    ])
    .args([
        "-subj",
        "/CN=atelier",
        "-keyout",
        "tls.key",
        "-out",
        "tls.crt",
    ])
    .current_dir(dir)
    .output()
    .expect("run openssl");
    assert!(
        out.status.success(),
        "openssl : {}",
        String::from_utf8_lossy(&out.stderr)
    );
    std::fs::copy(dir.join("tls.crt"), dir.join("ca.crt")).expect("write ca.crt");
}

/// Identité `GuardPort` de l'atelier, montée par AI-Guard à côté de `tls.crt`.
const GUARD_IDENTITY_FILES: [&str; 2] = ["workspace-guard.token", "workspace-guard-hmac.key"];

fn write_guard_identity(dir: &Path) {
    for name in GUARD_IDENTITY_FILES {
        std::fs::write(dir.join(name), "valeur-factice-".repeat(3)).expect("write identity");
    }
}

fn write_c14_relay_token(dir: &Path, token: &str) -> PathBuf {
    let p = dir.join("c14-relay.token");
    std::fs::write(&p, token).expect("write c14 relay token");
    std::fs::set_permissions(&p, std::fs::Permissions::from_mode(0o400)).expect("chmod 400");
    p
}

fn make_dist_dir(root: &Path) -> PathBuf {
    let dist = root.join("dist");
    std::fs::create_dir_all(dist.join("assets")).expect("mkdir assets");
    std::fs::write(
        dist.join("index.html"),
        "<!doctype html><html><head><script type=\"module\" src=\"./assets/main.js\"></script></head><body><div id=\"root\"></div></body></html>",
    )
    .expect("index.html");
    std::fs::write(dist.join("assets/main.js"), "console.log('persistent-ui');").expect("main.js");
    dist
}

fn signed_client_req(
    req: reqwest::RequestBuilder,
    key: &[u8],
    tenant_id: Uuid,
    owner: &str,
    display_name: &str,
    workspace_id: Uuid,
    generation: u64,
) -> reqwest::RequestBuilder {
    let ts_unix = chrono_like_now_unix();
    let (client, req_res) = req.build_split();
    let request = req_res.expect("build request");
    let method_upper = request.method().as_str().to_ascii_uppercase();
    let target = match request.url().query() {
        Some(q) => format!("{}?{q}", request.url().path()),
        None => request.url().path().to_owned(),
    };
    let body_bytes = request.body().and_then(|b| b.as_bytes()).unwrap_or(b"");
    let body_sha256 = sha256_hex_lower(body_bytes);
    let nonce = Uuid::new_v4().simple().to_string();
    let sig = hex::encode(
        compute_aiguard_request_hmac_v3(
            key,
            &AiGuardRequestSignatureInput {
                tenant_id,
                owner_principal_id: owner,
                owner_display_name: display_name,
                workspace_id,
                data_workspace_id: None,
                generation,
                ts_unix,
                nonce: &nonce,
                method_upper: &method_upper,
                target: &target,
                body_sha256: &body_sha256,
            },
        )
        .as_ref(),
    );
    reqwest::RequestBuilder::from_parts(client, request)
        .header(HEADER_AIGUARD_AUTH_VERSION, AIGUARD_AUTH_VERSION_V3)
        .header(HEADER_AIGUARD_TENANT_ID, tenant_id.to_string())
        .header(HEADER_AIGUARD_OWNER_PRINCIPAL, owner)
        .header(HEADER_AIGUARD_OWNER_DISPLAY_NAME, display_name)
        .header(HEADER_AIGUARD_WORKSPACE_ID, workspace_id.to_string())
        .header(HEADER_AIGUARD_GENERATION, generation.to_string())
        .header(HEADER_AIGUARD_AUTH_TS, ts_unix.to_string())
        .header(HEADER_AIGUARD_NONCE, nonce)
        .header(HEADER_AIGUARD_BODY_SHA256, body_sha256)
        .header(HEADER_AIGUARD_AUTH_SIG, sig)
}

fn chrono_like_now_unix() -> i64 {
    let secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .expect("system clock")
        .as_secs();
    i64::try_from(secs).expect("unix secs i64")
}

fn base_persistent_ui_cmd(
    workspace_dir: &Path,
    key_file: &Path,
    dist_dir: &Path,
    port: u16,
    tenant_id: Uuid,
    workspace_id: Uuid,
    base_path: &str,
) -> Command {
    let state_dir = workspace_dir.join(".unleash-state");
    let mut cmd = Command::new(unleash_bin());
    cmd.arg("auto-entrypoint")
        .env_clear()
        .env("PATH", std::env::var("PATH").unwrap_or_default())
        .env("TMPDIR", std::env::temp_dir())
        .env("UNLEASH_MODE", "persistent_confined_ui")
        .env("UNLEASH_WEB_BASE_PATH", base_path)
        .env(
            "UNLEASH_WEB_PUBLIC_ORIGIN",
            "https://ai-guard.qa.k8s.home.arpa",
        )
        .env("UNLEASH_WEB_LISTEN_HOST", "127.0.0.1")
        .env("UNLEASH_WEB_PORT", port.to_string())
        .env("UNLEASH_STATE_DIR", &state_dir)
        .env("UNLEASH_WEB_DIST_DIR", dist_dir)
        .env("UNLEASH_DAEMON_BIN", unleashd_bin())
        .env(
            "UNLEASH_GUARD_URL",
            "https://gateway-mtls.ai-guard.svc:8443",
        )
        .env("UNLEASH_GUARD_MODE", "required_fail_closed")
        .env("UNLEASH_MTLS_DIR", key_file.parent().expect("secrets dir"))
        .env("UNLEASH_C14_RELAY_URL", "https://aifm-c14.internal/v1")
        .env("UNLEASH_MODEL_PROFILE", "sovereign-c14-mistral")
        .env(
            "UNLEASH_RETURN_URL",
            "https://hector.qa.k8s.home.arpa/workspaces",
        )
        .env("AIGUARD_WORKSPACE_ID", workspace_id.to_string())
        .env("AIGUARD_TENANT_ID", tenant_id.to_string())
        .env("AIGUARD_OWNER_PRINCIPAL_ID", "alice-ent-a")
        .env("AIGUARD_WORKSPACE_LABEL", "Atelier Persistant X")
        .env("AIGUARD_PROXY_AUTH_KEY_FILE", key_file);
    cmd
}

async fn recv_json(resp: reqwest::Response) -> Value {
    let status = resp.status();
    let body = resp.text().await.expect("read response text");
    assert!(
        status.is_success(),
        "expected HTTP 2xx, got {status}: {body}"
    );
    serde_json::from_str(&body).unwrap_or_else(|e| panic!("invalid JSON ({e}): {body}"))
}

async fn wait_healthz_ready(http: &reqwest::Client, port: u16) {
    let deadline = Instant::now() + Duration::from_secs(12);
    loop {
        if let Ok(resp) = http
            .get(format!("http://127.0.0.1:{port}/api/v1/healthz"))
            .send()
            .await
            && resp.status().as_u16() == 200
        {
            return;
        }
        assert!(
            Instant::now() < deadline,
            "unleash persistent-ui non prêt sur 127.0.0.1:{port} dans les 12 s"
        );
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
}

#[cfg(unix)]
fn send_sigterm(pid: u32) {
    let status = Command::new("/bin/kill")
        .args(["-TERM", &pid.to_string()])
        .status()
        .expect("invoke /bin/kill -TERM");
    assert!(status.success(), "kill -TERM pid {pid} failed");
}

#[tokio::test]
async fn t_m42_persistent_ui_zero_secret_guard_required_and_start_pause_resume_lifecycle() {
    let sandbox = local_test_dir("m42-persistent-ui-lifecycle").expect("sandbox");
    let workspace_dir = sandbox.path().join("workspace");
    let secrets_dir = sandbox.path().join("secrets");
    std::fs::create_dir_all(&workspace_dir).expect("mkdir workspace");
    std::fs::create_dir_all(&secrets_dir).expect("mkdir secrets");

    let hmac_key = [0x33u8; 32];
    let key_file = write_hmac_key_file(&secrets_dir, &hmac_key);
    write_mtls_files(&secrets_dir);
    write_guard_identity(&secrets_dir);
    let c14_token_file = write_c14_relay_token(&secrets_dir, "c14-atelier-secret-token-fixture\n");
    let dist_dir = make_dist_dir(sandbox.path());
    let tenant_id = Uuid::from_u128(0x2222_3333_4444_5555_6666_7777_8888_9999);
    let workspace_id = Uuid::from_u128(0x0042_0042_0042_0042_0042_0042_0042_0042);
    let base_path = format!("/ui-proxy/workspaces/{workspace_id}");

    // 1. Pré-vol Zero-Secret : présence d'OPENAI_API_KEY -> refus immédiat avant boot.
    let zero_secret_out = base_persistent_ui_cmd(
        &workspace_dir,
        &key_file,
        &dist_dir,
        free_loopback_port(),
        tenant_id,
        workspace_id,
        &base_path,
    )
    .env("OPENAI_API_KEY", "sk-should-never-exist")
    .output()
    .expect("run zero-secret check");
    assert!(
        !zero_secret_out.status.success(),
        "OPENAI_API_KEY doit être refusé en mode persistent_confined_ui"
    );

    // 2. Pré-vol GuardPort obligatoire : UNLEASH_GUARD_MODE=guard_optional -> refus immédiat.
    let bad_guard_out = base_persistent_ui_cmd(
        &workspace_dir,
        &key_file,
        &dist_dir,
        free_loopback_port(),
        tenant_id,
        workspace_id,
        &base_path,
    )
    .env("UNLEASH_GUARD_MODE", "guard_optional")
    .output()
    .expect("run guard_optional check");
    assert!(
        !bad_guard_out.status.success(),
        "UNLEASH_GUARD_MODE=guard_optional doit être refusé fail-closed"
    );

    let http = reqwest::Client::builder()
        .no_proxy()
        .timeout(Duration::from_secs(5))
        .build()
        .expect("reqwest client");

    // 3. Démarrage #1 (Start) : initialise `/workspace/.unleash-state`, GuardRequired + C14 Relay.
    let port1 = free_loopback_port();
    let mut child1 = base_persistent_ui_cmd(
        &workspace_dir,
        &key_file,
        &dist_dir,
        port1,
        tenant_id,
        workspace_id,
        &base_path,
    )
    .env("UNLEASH_C14_RELAY_TOKEN_FILE", &c14_token_file)
    .stdout(Stdio::null())
    .stderr(Stdio::inherit())
    .spawn()
    .expect("spawn persistent-ui #1");
    wait_healthz_ready(&http, port1).await;

    // Vérifie permissions 0700 sur `/workspace/.unleash-state`.
    let state_mode = std::fs::metadata(workspace_dir.join(".unleash-state"))
        .expect("state dir meta")
        .permissions()
        .mode()
        & 0o777;
    assert_eq!(state_mode, 0o700, "state dir must be mode 0700");

    // Auth status + récupération CSRF sous préfixe.
    let status_val = recv_json(
        signed_client_req(
            http.get(format!(
                "http://127.0.0.1:{port1}{base_path}/api/v1/auth/status"
            )),
            &hmac_key,
            tenant_id,
            "alice-ent-a",
            "Alice Martin",
            workspace_id,
            1,
        )
        .send()
        .await
        .expect("auth status #1"),
    )
    .await;
    let csrf1 = status_val
        .get("csrf_token")
        .and_then(Value::as_str)
        .expect("csrf1")
        .to_owned();

    // AUD-P5-UNLEASH-008 : toute origine HTTPS tierce arbitraire doit être rejetée 403.
    let evil_origin_resp = signed_client_req(
        http.post(format!(
            "http://127.0.0.1:{port1}{base_path}/api/v1/query/ReadPolicySummary"
        ))
        .header("Origin", "https://evil-cross-site.example")
        .header("Sec-Fetch-Site", "same-origin")
        .header("X-Unleash-CSRF", &csrf1)
        .header("Content-Type", "application/json")
        .body(json!({ "project_id": null, "payload": {} }).to_string()),
        &hmac_key,
        tenant_id,
        "alice-ent-a",
        "Alice Martin",
        workspace_id,
        1,
    )
    .send()
    .await
    .expect("evil origin check");
    assert_eq!(
        evil_origin_resp.status().as_u16(),
        403,
        "AUD-P5-UNLEASH-008: arbitrary Origin https://evil-cross-site.example MUST return 403"
    );

    // Vérifie que GuardPort est bien configuré en `guard_required` + `approval_v1`.
    let policy_val = recv_json(
        signed_client_req(
            http.post(format!(
                "http://127.0.0.1:{port1}{base_path}/api/v1/query/ReadPolicySummary"
            ))
            .header("Origin", "https://ai-guard.qa.k8s.home.arpa")
            .header("Sec-Fetch-Site", "same-origin")
            .header("X-Unleash-CSRF", &csrf1)
            .header("Content-Type", "application/json")
            .body(json!({ "project_id": null, "payload": {} }).to_string()),
            &hmac_key,
            tenant_id,
            "alice-ent-a",
            "Alice Martin",
            workspace_id,
            1,
        )
        .send()
        .await
        .expect("ReadPolicySummary"),
    )
    .await;
    let guard_cfg = policy_val
        .get("result")
        .and_then(|r| r.get("guard_config"))
        .expect("guard_config present");
    assert_eq!(
        guard_cfg.get("guard_mode").and_then(Value::as_str),
        Some("guard_required")
    );
    assert_eq!(
        guard_cfg
            .get("guard_mapping_profile")
            .and_then(Value::as_str),
        Some("unleash.guard_mapping.approval_v1")
    );

    // Vérifie que le profil C14 Relay Zero-Secret a été auto-configuré.
    let providers_val = recv_json(
        signed_client_req(
            http.post(format!(
                "http://127.0.0.1:{port1}{base_path}/api/v1/query/ListProviderProfiles"
            ))
            .header("Origin", "https://ai-guard.qa.k8s.home.arpa")
            .header("Sec-Fetch-Site", "same-origin")
            .header("X-Unleash-CSRF", &csrf1)
            .header("Content-Type", "application/json")
            .body(json!({ "project_id": null, "payload": {} }).to_string()),
            &hmac_key,
            tenant_id,
            "alice-ent-a",
            "Alice Martin",
            workspace_id,
            1,
        )
        .send()
        .await
        .expect("ListProviderProfiles"),
    )
    .await;
    let profiles = providers_val
        .get("result")
        .and_then(|r| r.get("profiles").or_else(|| r.get("items")))
        .and_then(Value::as_array)
        .expect("profiles array");
    assert!(
        profiles.iter().any(|p| {
            p.get("provider_kind").and_then(Value::as_str) == Some("aifm_relay")
                && p.get("model").and_then(Value::as_str) == Some("sovereign-c14-mistral")
        }),
        "expected auto-configured aifm_relay profile, got {profiles:?}"
    );

    // Crée un projet réel + écrit `/workspace/tache-x.txt`.
    let project_id = Uuid::new_v4();
    let create_proj = signed_client_req(
        http.post(format!(
            "http://127.0.0.1:{port1}{base_path}/api/v1/command/CreateProject"
        ))
        .header("Origin", "https://ai-guard.qa.k8s.home.arpa")
        .header("Sec-Fetch-Site", "same-origin")
        .header("X-Unleash-CSRF", &csrf1)
        .header("Content-Type", "application/json")
        .body(
            json!({
                "command_id": Uuid::new_v4().to_string(),
                "aggregate_id": project_id.to_string(),
                "project_id": null,
                "expected_revision": 0,
                "payload": { "name": "Projet Persistant Tâche X" }
            })
            .to_string(),
        ),
        &hmac_key,
        tenant_id,
        "alice-ent-a",
        "Alice Martin",
        workspace_id,
        1,
    )
    .send()
    .await
    .expect("CreateProject");
    assert_eq!(create_proj.status().as_u16(), 200);
    let task_file = workspace_dir.join("tache-x.txt");
    std::fs::write(&task_file, "Livrable interactif X-Y persisté\n").expect("write tache-x.txt");

    // 4. Mise en veille (Pause) : SIGTERM -> arrêt propre < 3 s avec exit 0.
    let stop_started = Instant::now();
    #[cfg(unix)]
    send_sigterm(child1.id());
    let exit_status = child1.wait().expect("wait child1");
    let stop_elapsed = stop_started.elapsed();
    assert!(
        exit_status.success(),
        "SIGTERM doit quitter avec code 0, observé {exit_status:?}"
    );
    assert!(
        stop_elapsed < Duration::from_secs(3),
        "arrêt gracieux SIGTERM doit prendre < 3 s, observé {stop_elapsed:?}"
    );

    // 5. Réveil (Resume) : redémarre sur le même `/workspace/.unleash-state` (`PRAGMA integrity_check`)
    //    et vérifie que le projet, `/workspace/tache-x.txt`, GuardPort et C14 sont intacts.
    let port2 = free_loopback_port();
    let mut child2 = base_persistent_ui_cmd(
        &workspace_dir,
        &key_file,
        &dist_dir,
        port2,
        tenant_id,
        workspace_id,
        &base_path,
    )
    .env("UNLEASH_C14_RELAY_TOKEN_FILE", &c14_token_file)
    .stdout(Stdio::null())
    .stderr(Stdio::inherit())
    .spawn()
    .expect("spawn persistent-ui #2");
    wait_healthz_ready(&http, port2).await;

    let status2 = recv_json(
        signed_client_req(
            http.get(format!(
                "http://127.0.0.1:{port2}{base_path}/api/v1/auth/status"
            )),
            &hmac_key,
            tenant_id,
            "alice-ent-a",
            "Alice Martin",
            workspace_id,
            2,
        )
        .send()
        .await
        .expect("auth status #2"),
    )
    .await;
    let csrf2 = status2
        .get("csrf_token")
        .and_then(Value::as_str)
        .expect("csrf2")
        .to_owned();

    let proj_after = recv_json(
        signed_client_req(
            http.post(format!(
                "http://127.0.0.1:{port2}{base_path}/api/v1/query/GetProject"
            ))
            .header("Origin", "https://ai-guard.qa.k8s.home.arpa")
            .header("Sec-Fetch-Site", "same-origin")
            .header("X-Unleash-CSRF", &csrf2)
            .header("Content-Type", "application/json")
            .body(
                json!({
                    "project_id": project_id.to_string(),
                    "payload": {}
                })
                .to_string(),
            ),
            &hmac_key,
            tenant_id,
            "alice-ent-a",
            "Alice Martin",
            workspace_id,
            2,
        )
        .send()
        .await
        .expect("GetProject after resume"),
    )
    .await;
    assert_eq!(
        proj_after
            .get("result")
            .and_then(|r| r.get("name"))
            .and_then(Value::as_str),
        Some("Projet Persistant Tâche X"),
        "projet non retrouvé après pause/resume : {proj_after:?}"
    );
    assert_eq!(
        std::fs::read_to_string(&task_file).expect("read tache-x.txt"),
        "Livrable interactif X-Y persisté\n"
    );

    #[cfg(unix)]
    send_sigterm(child2.id());
    let exit2 = child2.wait().expect("wait child2");
    assert!(exit2.success());

    // 6. Corruption simulée de `unleash-authority.db` -> refus fail-closed au boot (`PRAGMA integrity_check`).
    let db_path = workspace_dir
        .join(".unleash-state")
        .join("data")
        .join("unleash-authority.db");
    std::fs::write(&db_path, b"NOT_A_VALID_SQLITE_DATABASE_CORRUPT_HEADER").expect("corrupt db");
    let corrupt_out = base_persistent_ui_cmd(
        &workspace_dir,
        &key_file,
        &dist_dir,
        free_loopback_port(),
        tenant_id,
        workspace_id,
        &base_path,
    )
    .output()
    .expect("run on corrupt db");
    assert!(
        !corrupt_out.status.success(),
        "une base SQLite corrompue doit échouer fail-closed au démarrage"
    );
}

#[tokio::test]
async fn cldb_114_atelier_sans_identite_guardport_ne_s_ouvre_pas_et_dit_pourquoi() {
    let sandbox = local_test_dir("cldb114").expect("sandbox");
    let workspace_dir = sandbox.path().join("workspace");
    let secrets_dir = sandbox.path().join("secrets");
    std::fs::create_dir_all(&workspace_dir).expect("mkdir workspace");
    std::fs::create_dir_all(&secrets_dir).expect("mkdir secrets");
    let key_file = write_hmac_key_file(&secrets_dir, &[0x33u8; 32]);
    let dist_dir = make_dist_dir(sandbox.path());
    let workspace_id = Uuid::from_u128(0xC114);
    let start = |port: u16, stderr: Stdio| {
        base_persistent_ui_cmd(
            &workspace_dir,
            &key_file,
            &dist_dir,
            port,
            Uuid::from_u128(0x2222),
            workspace_id,
            &format!("/ui-proxy/workspaces/{workspace_id}"),
        )
        .stdout(Stdio::null())
        .stderr(stderr)
        .spawn()
        .expect("spawn persistent-ui")
    };
    let http = reqwest::Client::builder()
        .no_proxy()
        .timeout(Duration::from_secs(5))
        .build()
        .expect("reqwest client");

    // Certificats seuls : AI-Guard refuserait chaque action, l'atelier ne s'ouvre pas.
    write_mtls_files(&secrets_dir);
    let port = free_loopback_port();
    let mut refused = start(port, Stdio::piped());
    let deadline = Instant::now() + Duration::from_secs(30);
    let status = loop {
        if let Some(status) = refused.try_wait().expect("try_wait") {
            break status;
        }
        let opened = http
            .get(format!("http://127.0.0.1:{port}/api/v1/healthz"))
            .send()
            .await
            .is_ok_and(|resp| resp.status().is_success());
        if opened || Instant::now() >= deadline {
            send_sigterm(refused.id());
            refused.wait().expect("wait refused");
            panic!("atelier ouvert ({opened}) alors qu'AI-Guard refusera chacune de ses actions");
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    };
    let mut reason = String::new();
    refused
        .stderr
        .take()
        .expect("stderr")
        .read_to_string(&mut reason)
        .expect("read stderr");
    assert!(!status.success(), "{reason}");
    assert!(reason.contains("identité GuardPort"), "{reason}");

    // Avec l'identité l'atelier s'ouvre ; une fois réglé, il rouvre même si AI-Guard la retire.
    write_guard_identity(&secrets_dir);
    for identity_mounted in [true, false] {
        if !identity_mounted {
            for name in GUARD_IDENTITY_FILES {
                std::fs::remove_file(secrets_dir.join(name)).expect("remove identity");
            }
        }
        let port = free_loopback_port();
        let mut opened = start(port, Stdio::inherit());
        wait_healthz_ready(&http, port).await;
        send_sigterm(opened.id());
        assert!(opened.wait().expect("wait opened").success());
    }
}

#[tokio::test]
async fn cldb_194_atelier_sans_jeton_c14_ne_declare_aucun_relais_anonyme() {
    let sandbox = local_test_dir("cldb194-notok").expect("sandbox");
    let workspace_dir = sandbox.path().join("workspace");
    let secrets_dir = sandbox.path().join("secrets");
    std::fs::create_dir_all(&workspace_dir).expect("mkdir workspace");
    std::fs::create_dir_all(&secrets_dir).expect("mkdir secrets");

    let hmac_key = [0x44u8; 32];
    let key_file = write_hmac_key_file(&secrets_dir, &hmac_key);
    write_mtls_files(&secrets_dir);
    write_guard_identity(&secrets_dir);
    let dist_dir = make_dist_dir(sandbox.path());
    let tenant_id = Uuid::from_u128(0x2222_3333_4444_5555_6666_7777_8888_9999);
    let workspace_id = Uuid::from_u128(0x0194_0194_0194_0194_0194_0194_0194_0194);
    let base_path = format!("/ui-proxy/workspaces/{workspace_id}");

    let port = free_loopback_port();
    let mut child = base_persistent_ui_cmd(
        &workspace_dir,
        &key_file,
        &dist_dir,
        port,
        tenant_id,
        workspace_id,
        &base_path,
    )
    .stdout(Stdio::null())
    .stderr(Stdio::inherit())
    .spawn()
    .expect("spawn persistent-ui without c14 token");

    let http = reqwest::Client::builder()
        .no_proxy()
        .timeout(Duration::from_secs(5))
        .build()
        .expect("reqwest client");
    wait_healthz_ready(&http, port).await;

    let status_val = recv_json(
        signed_client_req(
            http.get(format!(
                "http://127.0.0.1:{port}{base_path}/api/v1/auth/status"
            )),
            &hmac_key,
            tenant_id,
            "alice-ent-a",
            "Alice Martin",
            workspace_id,
            1,
        )
        .send()
        .await
        .expect("auth status"),
    )
    .await;
    let csrf = status_val
        .get("csrf_token")
        .and_then(Value::as_str)
        .expect("csrf")
        .to_owned();
    let c14_configured = status_val
        .get("persistent_workspace")
        .and_then(|w| w.get("c14_relay_configured"))
        .and_then(Value::as_bool);

    let providers_val = recv_json(
        signed_client_req(
            http.post(format!(
                "http://127.0.0.1:{port}{base_path}/api/v1/query/ListProviderProfiles"
            ))
            .header("Origin", "https://ai-guard.qa.k8s.home.arpa")
            .header("Sec-Fetch-Site", "same-origin")
            .header("X-Unleash-CSRF", &csrf)
            .header("Content-Type", "application/json")
            .body(json!({ "project_id": null, "payload": {} }).to_string()),
            &hmac_key,
            tenant_id,
            "alice-ent-a",
            "Alice Martin",
            workspace_id,
            1,
        )
        .send()
        .await
        .expect("ListProviderProfiles"),
    )
    .await;

    #[cfg(unix)]
    send_sigterm(child.id());
    assert!(child.wait().expect("wait child").success());

    assert_eq!(
        c14_configured,
        Some(false),
        "CLDB-194: sans jeton C14 monté, c14_relay_configured doit valoir false"
    );
    let profiles = providers_val
        .get("result")
        .and_then(|r| r.get("profiles").or_else(|| r.get("items")))
        .and_then(Value::as_array)
        .expect("profiles array");
    assert!(
        !profiles
            .iter()
            .any(|p| p.get("provider_kind").and_then(Value::as_str) == Some("aifm_relay")),
        "CLDB-194: aucun profil aifm_relay anonyme ne doit être enregistré sans jeton C14 : {profiles:?}"
    );

    // Un fichier jeton C14 explicitement configuré mais vide doit échouer fail-closed au démarrage.
    let empty_token = secrets_dir.join("empty-c14.token");
    std::fs::write(&empty_token, "   \n").expect("write empty c14 token");
    let bad_tok_out = base_persistent_ui_cmd(
        &workspace_dir,
        &key_file,
        &dist_dir,
        free_loopback_port(),
        tenant_id,
        workspace_id,
        &base_path,
    )
    .env("UNLEASH_C14_RELAY_TOKEN_FILE", &empty_token)
    .output()
    .expect("run empty c14 token check");
    assert!(
        !bad_tok_out.status.success(),
        "CLDB-194: UNLEASH_C14_RELAY_TOKEN_FILE vide doit échouer fail-closed au démarrage"
    );
}
