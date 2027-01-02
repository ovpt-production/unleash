// SPDX-License-Identifier: Apache-2.0
//! Tests d'intégration HTTP pour `GET`/`POST /api/v1/workspace/files` :
//! - Écriture réelle UTF-8 et binaire sur disque (permissions non-world-readable, sans résidu tmp) ;
//! - Persistance listée par `GET` (`size_bytes`, `modified_at` RFC 3339, `storage_used_bytes` réel)
//!   et rafraîchissement immédiat du cache d'usage disque exposé par `/api/v1/auth/status` ;
//! - Rejet path traversal (`../evil`, `a/b`, `a\\b`, `.env`, `\0`, symlink existant, répertoire) ;
//! - Protection authentification (`401`), CSRF/Origin (`403`), confinement proxy signé (`base_path`),
//!   méthode non autorisée (`405 Allow: GET, POST`) et absence de `workspace_dir` (`503`) ;
//! - Plafonds taille fichier/requête (`413`) et quota `storage_limit_mib` (`507`) sans fichier partiel.

#![forbid(unsafe_code)]
#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    clippy::too_many_lines,
    clippy::too_many_arguments
)]

mod common;

use std::os::unix::fs::PermissionsExt as _;
use std::path::Path;

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use common::{
    FixtureDaemon, RunningWebServer, extract_set_cookie_pair, plain_http_client, recv_json,
    with_json,
};
use serde_json::{Value, json};
use unleash_client::ClientConfig;
use unleash_domain::StreamId;
use unleash_protocol::ClientKind;
use unleash_testkit::local_test_dir;
use unleash_web::auth::aiguard_proxy::{
    AIGUARD_AUTH_VERSION_V3, AiGuardRequestSignatureInput, HEADER_AIGUARD_AUTH_SIG,
    HEADER_AIGUARD_AUTH_TS, HEADER_AIGUARD_AUTH_VERSION, HEADER_AIGUARD_BODY_SHA256,
    HEADER_AIGUARD_GENERATION, HEADER_AIGUARD_NONCE, HEADER_AIGUARD_OWNER_DISPLAY_NAME,
    HEADER_AIGUARD_OWNER_PRINCIPAL, HEADER_AIGUARD_TENANT_ID, HEADER_AIGUARD_WORKSPACE_ID,
    compute_aiguard_request_hmac_v3, sha256_hex_lower,
};
use unleash_web::problem::CONTENT_TYPE_PROBLEM_JSON;
use unleash_web::{
    AuthMode, CSRF_HEADER_NAME, LOCAL_SESSION_COOKIE_NAME, MAX_WORKSPACE_FILE_BYTES,
    MAX_WORKSPACE_FILES_BODY_BYTES, MAX_WORKSPACE_IMPORT_FILES, PersistentConfinedUiConfig,
    STRICT_CSP, WebAuthConfig, WebAuthStatus, WebConfig, WebServerOptions,
    WorkspaceFilesImportResponse, WorkspaceFilesListResponse, WorkspaceRuntimeOptions,
};
use uuid::Uuid;

async fn start_local_server(
    workspace_dir: Option<std::path::PathBuf>,
    storage_limit_mib: Option<u64>,
) -> (FixtureDaemon, RunningWebServer, String) {
    let daemon = FixtureDaemon::start(StreamId::from_u128(0x0323_0012));
    let cfg = WebConfig {
        listen_addr: "127.0.0.1:0".parse().expect("addr"),
        auth_mode: AuthMode::None,
        ..WebConfig::default()
    };
    let options = WebServerOptions {
        workspace_runtime: Some(WorkspaceRuntimeOptions {
            workspace_dir,
            storage_limit_mib,
            ..WorkspaceRuntimeOptions::default()
        }),
        ..WebServerOptions::default()
    };
    let srv = RunningWebServer::start(cfg, daemon.client_config(), options).await;
    let origin = format!("http://{}", srv.addr);
    (daemon, srv, origin)
}

async fn login_local(http: &reqwest::Client, origin: &str) -> (String, String) {
    let resp = http
        .get(format!("{origin}/api/v1/auth/status"))
        .send()
        .await
        .expect("auth status");
    assert_eq!(resp.status().as_u16(), 200);
    let (tok, _) =
        extract_set_cookie_pair(&resp, LOCAL_SESSION_COOKIE_NAME).expect("session cookie");
    let status: WebAuthStatus = recv_json(resp).await;
    let csrf = status.csrf_token.expect("csrf token");
    (format!("{LOCAL_SESSION_COOKIE_NAME}={tok}"), csrf)
}

fn assert_no_temp_files(dir: &Path) {
    let leftovers: Vec<String> = std::fs::read_dir(dir)
        .expect("read workspace dir")
        .flatten()
        .filter_map(|e| e.file_name().to_str().map(str::to_owned))
        .filter(|name| name.starts_with(".unleash-upload-tmp-"))
        .collect();
    assert!(
        leftovers.is_empty(),
        "aucun fichier temporaire résiduel ne doit subsister : {leftovers:?}"
    );
}

fn assert_problem_json(resp: &reqwest::Response, expected_status: u16) {
    assert_eq!(resp.status().as_u16(), expected_status);
    let ct = resp
        .headers()
        .get("content-type")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    assert!(
        ct.starts_with(CONTENT_TYPE_PROBLEM_JSON),
        "Content-Type RFC 7807 attendu, reçu `{ct}`"
    );
    assert_eq!(
        resp.headers()
            .get("cache-control")
            .and_then(|v| v.to_str().ok()),
        Some("no-store")
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn m323_b12_post_writes_exact_utf8_and_binary_files_with_safe_permissions_and_get_persists() {
    let sandbox = local_test_dir("b12-ws-happy").expect("sandbox");
    let ws_dir = sandbox.path().join("workspace");
    std::fs::create_dir_all(&ws_dir).expect("mkdir ws");

    // Pré-peuplement d'un fichier caché, d'un sous-répertoire et d'un lien symbolique :
    // GET ne doit lister que les fichiers réguliers directs non cachés, tout en comptant
    // l'usage disque réel (y compris sous-répertoires, sans suivre les symlinks).
    std::fs::write(ws_dir.join(".env"), b"SECRET=ignored\n").expect("write .env");
    std::fs::create_dir_all(ws_dir.join("nested")).expect("mkdir nested");
    std::fs::write(ws_dir.join("nested/existing.bin"), vec![0x42_u8; 128]).expect("write nested");
    let outside = sandbox.path().join("outside.txt");
    std::fs::write(&outside, b"OUTSIDE_DATA").expect("write outside");
    std::os::unix::fs::symlink(&outside, ws_dir.join("linked.txt")).expect("symlink");

    let (_daemon, srv, origin) = start_local_server(Some(ws_dir.clone()), Some(4)).await;
    let http = srv.http_client();
    let (cookie, csrf) = login_local(&http, &origin).await;

    // 1. GET initial : liste vide (caché / dossier / symlink filtrés), headers sécurité stricts.
    let initial_get = http
        .get(format!("{origin}/api/v1/workspace/files"))
        .header("cookie", &cookie)
        .send()
        .await
        .expect("initial GET");
    assert_eq!(initial_get.status().as_u16(), 200);
    assert_eq!(
        initial_get
            .headers()
            .get("cache-control")
            .and_then(|v| v.to_str().ok()),
        Some("no-store")
    );
    assert_eq!(
        initial_get
            .headers()
            .get("content-security-policy")
            .and_then(|v| v.to_str().ok()),
        Some(STRICT_CSP)
    );
    assert_eq!(
        initial_get
            .headers()
            .get("x-content-type-options")
            .and_then(|v| v.to_str().ok()),
        Some("nosniff")
    );
    assert_eq!(
        initial_get
            .headers()
            .get("x-frame-options")
            .and_then(|v| v.to_str().ok()),
        Some("DENY")
    );
    let initial_body: WorkspaceFilesListResponse = recv_json(initial_get).await;
    assert_eq!(initial_body.workspace_dir, ws_dir.display().to_string());
    assert!(initial_body.files.is_empty());
    assert_eq!(initial_body.storage_limit_mib, Some(4));
    assert_eq!(initial_body.storage_used_bytes, 128 + 15);

    // 2. POST avec fichier UTF-8 accentué, fichier binaire brut (dont NULs) et fichier vide.
    let utf8_bytes = "Rapport technique — été 2027\nLigne 2 : éàü€\n".as_bytes();
    let bin_bytes: Vec<u8> = (0u8..=255u8).chain([0x00, 0xFF, 0xFE, 0x7F]).collect();
    let post_resp = with_json(
        http.post(format!("{origin}/api/v1/workspace/files"))
            .header("cookie", &cookie)
            .header("origin", &origin)
            .header(CSRF_HEADER_NAME, &csrf),
        &json!({
            "files": [
                {
                    "name": "rapport-été.txt",
                    "content_base64": BASE64_STANDARD.encode(utf8_bytes),
                },
                {
                    "name": "blob.bin",
                    "content_base64": BASE64_STANDARD.encode(&bin_bytes),
                },
                {
                    "name": "empty.dat",
                    "content_base64": "",
                }
            ]
        }),
    )
    .send()
    .await
    .expect("POST import");
    assert_eq!(post_resp.status().as_u16(), 200);
    assert_eq!(
        post_resp
            .headers()
            .get("cache-control")
            .and_then(|v| v.to_str().ok()),
        Some("no-store")
    );
    let imported_body: WorkspaceFilesImportResponse = recv_json(post_resp).await;
    assert_eq!(imported_body.workspace_dir, ws_dir.display().to_string());
    assert_eq!(
        imported_body.imported,
        vec![
            String::from("rapport-été.txt"),
            String::from("blob.bin"),
            String::from("empty.dat"),
        ]
    );
    let listed_names: Vec<&str> = imported_body
        .files
        .iter()
        .map(|f| f.name.as_str())
        .collect();
    assert_eq!(
        listed_names,
        vec!["blob.bin", "empty.dat", "rapport-été.txt"]
    );
    assert_eq!(imported_body.storage_limit_mib, Some(4));
    let expected_total_bytes =
        u64::try_from(128 + 15 + utf8_bytes.len() + bin_bytes.len()).expect("u64");
    assert_eq!(imported_body.storage_used_bytes, expected_total_bytes);

    // 3. Vérification disque réelle (octets exacts, permissions non-world-readable, 0 tmp).
    assert_eq!(
        std::fs::read(ws_dir.join("rapport-été.txt")).expect("read utf8"),
        utf8_bytes
    );
    assert_eq!(
        std::fs::read(ws_dir.join("blob.bin")).expect("read bin"),
        bin_bytes
    );
    assert_eq!(
        std::fs::read(ws_dir.join("empty.dat")).expect("read empty"),
        b""
    );
    for fname in ["rapport-été.txt", "blob.bin", "empty.dat"] {
        let mode = std::fs::symlink_metadata(ws_dir.join(fname))
            .expect("meta")
            .permissions()
            .mode();
        assert_eq!(
            mode & 0o007,
            0,
            "fichier {fname} ne doit jamais être world-readable (mode={mode:o})"
        );
        assert_eq!(
            mode & 0o077,
            0,
            "fichier {fname} doit être confiné 0600 (mode={mode:o})"
        );
    }
    assert_no_temp_files(&ws_dir);

    // 4. GET ultérieur (rechargement F5) : liste persistée, tailles et RFC 3339 valides.
    let persisted_get = http
        .get(format!("{origin}/api/v1/workspace/files"))
        .header("cookie", &cookie)
        .send()
        .await
        .expect("persisted GET");
    assert_eq!(persisted_get.status().as_u16(), 200);
    let persisted_body: WorkspaceFilesListResponse = recv_json(persisted_get).await;
    assert_eq!(persisted_body.files.len(), 3);
    assert_eq!(persisted_body.files[0].name, "blob.bin");
    assert_eq!(
        persisted_body.files[0].size_bytes,
        u64::try_from(bin_bytes.len()).expect("u64")
    );
    assert_eq!(persisted_body.files[1].name, "empty.dat");
    assert_eq!(persisted_body.files[1].size_bytes, 0);
    assert_eq!(persisted_body.files[2].name, "rapport-été.txt");
    assert_eq!(
        persisted_body.files[2].size_bytes,
        u64::try_from(utf8_bytes.len()).expect("u64")
    );
    for entry in &persisted_body.files {
        assert!(
            chrono::DateTime::parse_from_rfc3339(&entry.modified_at).is_ok(),
            "modified_at doit être un RFC 3339 valide : {}",
            entry.modified_at
        );
    }
    assert_eq!(persisted_body.storage_used_bytes, expected_total_bytes);

    // 5. `/api/v1/auth/status` reflète immédiatement l'usage disque rafraîchi (cache invalidé/mis à jour).
    let auth_after = http
        .get(format!("{origin}/api/v1/auth/status"))
        .header("cookie", &cookie)
        .send()
        .await
        .expect("auth status after import");
    assert_eq!(auth_after.status().as_u16(), 200);
    let status_after: WebAuthStatus = recv_json(auth_after).await;
    assert_eq!(status_after.storage_used_bytes, Some(expected_total_bytes));

    // 6. Méthodes non autorisées (DELETE / PUT) -> 405 RFC 7807 + Allow: GET, POST.
    for resp in [
        http.delete(format!("{origin}/api/v1/workspace/files"))
            .header("cookie", &cookie)
            .send()
            .await
            .expect("DELETE"),
        http.put(format!("{origin}/api/v1/workspace/files"))
            .header("cookie", &cookie)
            .send()
            .await
            .expect("PUT"),
    ] {
        assert_problem_json(&resp, 405);
        assert_eq!(
            resp.headers().get("allow").and_then(|v| v.to_str().ok()),
            Some("GET, POST")
        );
    }

    srv.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn m323_b12_rejects_path_traversal_hidden_controls_symlinks_and_dirs_without_writing() {
    let sandbox = local_test_dir("b12-ws-traversal").expect("sandbox");
    let ws_dir = sandbox.path().join("workspace");
    std::fs::create_dir_all(&ws_dir).expect("mkdir ws");

    let outside_secret = sandbox.path().join("outside-canary.txt");
    std::fs::write(&outside_secret, b"DO_NOT_OVERWRITE").expect("write outside");
    let evil_symlink = ws_dir.join("symlink-target.txt");
    std::os::unix::fs::symlink(&outside_secret, &evil_symlink).expect("symlink");
    let existing_subdir = ws_dir.join("existing-folder");
    std::fs::create_dir_all(&existing_subdir).expect("mkdir subdir");

    let (_daemon, srv, origin) = start_local_server(Some(ws_dir.clone()), None).await;
    let http = srv.http_client();
    let (cookie, csrf) = login_local(&http, &origin).await;

    let sample_b64 = BASE64_STANDARD.encode(b"payload");
    let too_long = "x".repeat(256);

    for bad_name in [
        "../evil.txt",
        "a/b",
        "a\\b",
        ".env",
        ".git",
        ".unleash",
        ".ssh",
        ".",
        "..",
        "foo..bar",
        "nul\0byte.txt",
        "ctrl\nname.txt",
        "",
        "   ",
        too_long.as_str(),
    ] {
        let resp = with_json(
            http.post(format!("{origin}/api/v1/workspace/files"))
                .header("cookie", &cookie)
                .header("origin", &origin)
                .header(CSRF_HEADER_NAME, &csrf),
            &json!({
                "files": [{ "name": bad_name, "content_base64": sample_b64 }]
            }),
        )
        .send()
        .await
        .expect("POST bad name");
        assert_problem_json(&resp, 400);
    }
    assert!(!sandbox.path().join("evil.txt").exists());
    assert!(!ws_dir.join(".env").exists());

    // Symlink existant ciblé -> 403 Forbidden sans modifier la cible externe ni écrire de voisin.
    let symlink_resp = with_json(
        http.post(format!("{origin}/api/v1/workspace/files"))
            .header("cookie", &cookie)
            .header("origin", &origin)
            .header(CSRF_HEADER_NAME, &csrf),
        &json!({
            "files": [
                { "name": "atomic-neighbor.txt", "content_base64": sample_b64 },
                { "name": "symlink-target.txt", "content_base64": sample_b64 }
            ]
        }),
    )
    .send()
    .await
    .expect("POST symlink");
    assert_problem_json(&symlink_resp, 403);
    assert_eq!(
        std::fs::read(&outside_secret).expect("outside intact"),
        b"DO_NOT_OVERWRITE"
    );
    assert!(
        !ws_dir.join("atomic-neighbor.txt").exists(),
        "aucun fichier du lot ne doit être écrit si un élément cible un symlink"
    );

    // Répertoire existant au même nom -> 400 sans écrasement.
    let dir_resp = with_json(
        http.post(format!("{origin}/api/v1/workspace/files"))
            .header("cookie", &cookie)
            .header("origin", &origin)
            .header(CSRF_HEADER_NAME, &csrf),
        &json!({
            "files": [{ "name": "existing-folder", "content_base64": sample_b64 }]
        }),
    )
    .send()
    .await
    .expect("POST existing dir");
    assert_problem_json(&dir_resp, 400);
    assert!(existing_subdir.is_dir());

    // Charges invalides : liste vide, base64 invalide, trop de fichiers, JSON cassé (0 fuite serde_json).
    let empty_resp = with_json(
        http.post(format!("{origin}/api/v1/workspace/files"))
            .header("cookie", &cookie)
            .header("origin", &origin)
            .header(CSRF_HEADER_NAME, &csrf),
        &json!({ "files": [] }),
    )
    .send()
    .await
    .expect("empty");
    assert_problem_json(&empty_resp, 400);

    let bad_b64 = with_json(
        http.post(format!("{origin}/api/v1/workspace/files"))
            .header("cookie", &cookie)
            .header("origin", &origin)
            .header(CSRF_HEADER_NAME, &csrf),
        &json!({ "files": [{ "name": "bad.txt", "content_base64": "***not-base64***" }] }),
    )
    .send()
    .await
    .expect("bad b64");
    assert_problem_json(&bad_b64, 400);

    let too_many_items: Vec<Value> = (0..=MAX_WORKSPACE_IMPORT_FILES)
        .map(|i| json!({ "name": format!("f-{i}.txt"), "content_base64": "" }))
        .collect();
    let too_many_resp = with_json(
        http.post(format!("{origin}/api/v1/workspace/files"))
            .header("cookie", &cookie)
            .header("origin", &origin)
            .header(CSRF_HEADER_NAME, &csrf),
        &json!({ "files": too_many_items }),
    )
    .send()
    .await
    .expect("too many");
    assert_problem_json(&too_many_resp, 400);

    let bad_json = http
        .post(format!("{origin}/api/v1/workspace/files"))
        .header("cookie", &cookie)
        .header("origin", &origin)
        .header(CSRF_HEADER_NAME, &csrf)
        .header("content-type", "application/json")
        .body("{invalid-json")
        .send()
        .await
        .expect("bad json");
    assert_problem_json(&bad_json, 400);
    let bad_json_body: Value = recv_json(bad_json).await;
    assert!(!bad_json_body.to_string().contains("serde_json"));

    assert_no_temp_files(&ws_dir);
    srv.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn m323_b12_enforces_auth_401_csrf_origin_403_and_persistent_confined_ui() {
    let sandbox = local_test_dir("b12-ws-auth").expect("sandbox");
    let ws_dir = sandbox.path().join("workspace");
    std::fs::create_dir_all(&ws_dir).expect("mkdir ws");

    let (_daemon, srv, origin) = start_local_server(Some(ws_dir.clone()), None).await;
    let anon = plain_http_client();
    let http = srv.http_client();
    let (cookie, csrf) = login_local(&http, &origin).await;
    let valid_payload = json!({
        "files": [{ "name": "auth-check.txt", "content_base64": BASE64_STANDARD.encode(b"ok") }]
    });

    // 1. Sans authentification -> 401 sur GET et POST.
    let unauth_get = anon
        .get(format!("{origin}/api/v1/workspace/files"))
        .send()
        .await
        .expect("unauth get");
    assert_problem_json(&unauth_get, 401);

    let unauth_post = with_json(
        anon.post(format!("{origin}/api/v1/workspace/files"))
            .header("origin", &origin),
        &valid_payload,
    )
    .send()
    .await
    .expect("unauth post");
    assert_problem_json(&unauth_post, 401);

    // 2. Sans Origin, Origin forgée, Sec-Fetch-Site cross-site, sans CSRF, mauvais CSRF -> 403.
    let no_origin = with_json(
        http.post(format!("{origin}/api/v1/workspace/files"))
            .header("cookie", &cookie)
            .header(CSRF_HEADER_NAME, &csrf),
        &valid_payload,
    )
    .send()
    .await
    .expect("no origin");
    assert_problem_json(&no_origin, 403);

    let forged_origin = with_json(
        http.post(format!("{origin}/api/v1/workspace/files"))
            .header("cookie", &cookie)
            .header("origin", "https://attacker.example")
            .header(CSRF_HEADER_NAME, &csrf),
        &valid_payload,
    )
    .send()
    .await
    .expect("forged origin");
    assert_problem_json(&forged_origin, 403);

    let cross_site = with_json(
        http.post(format!("{origin}/api/v1/workspace/files"))
            .header("cookie", &cookie)
            .header("origin", &origin)
            .header("sec-fetch-site", "cross-site")
            .header(CSRF_HEADER_NAME, &csrf),
        &valid_payload,
    )
    .send()
    .await
    .expect("cross site");
    assert_problem_json(&cross_site, 403);

    let no_csrf = with_json(
        http.post(format!("{origin}/api/v1/workspace/files"))
            .header("cookie", &cookie)
            .header("origin", &origin),
        &valid_payload,
    )
    .send()
    .await
    .expect("no csrf");
    assert_problem_json(&no_csrf, 403);

    let wrong_csrf = with_json(
        http.post(format!("{origin}/api/v1/workspace/files"))
            .header("cookie", &cookie)
            .header("origin", &origin)
            .header(CSRF_HEADER_NAME, "wrong-csrf-token"),
        &valid_payload,
    )
    .send()
    .await
    .expect("wrong csrf");
    assert_problem_json(&wrong_csrf, 403);

    assert!(!ws_dir.join("auth-check.txt").exists());
    srv.shutdown().await;

    // 3. Mode PersistentConfinedUi avec `base_path` et signature HMAC v3 : POST + GET OK,
    //    et mauvais propriétaire -> 403.
    let confined_daemon = FixtureDaemon::start(StreamId::from_u128(0x0323_0013));
    let hmac_key = [0x3Cu8; 32];
    let key_path = sandbox.path().join("proxy-hmac.key");
    std::fs::write(&key_path, hex::encode(hmac_key)).expect("write hmac key");
    std::fs::set_permissions(&key_path, std::fs::Permissions::from_mode(0o400)).expect("chmod 400");

    let tenant_id = Uuid::from_u128(0x1111_2222_3333_4444_5555_6666_7777_0012);
    let workspace_id = Uuid::from_u128(0xaaaa_bbbb_cccc_dddd_eeee_ffff_0000_0012);
    let base_path = format!("/ui-proxy/workspaces/{workspace_id}");
    let public_origin = "https://workspace.example";

    let confined_cfg = WebConfig {
        listen_addr: "127.0.0.1:0".parse().expect("listen"),
        public_origin: Some(String::from(public_origin)),
        base_path: Some(base_path.clone()),
        auth_mode: AuthMode::PersistentConfinedUi,
        auth: WebAuthConfig {
            persistent_confined_ui: Some(PersistentConfinedUiConfig {
                workspace_id,
                tenant_id,
                owner_principal_id: String::from("alice"),
                proxy_auth_key_file: key_path,
                workspace_label: Some(String::from("Workspace Alpha")),
                return_url: Some(String::from("https://portal.example/workspaces")),
                model_profile_id: None,
                c14_relay_configured: false,
                allow_local_api_keys: false,
                max_clock_skew_secs: 60,
                expected_generation: Some(2),
                data_workspace_id: None,
                data_workspace_slug: None,
                data_workspace_label: None,
                allow_public_workspace_read: false,
            }),
            ..WebAuthConfig::default()
        },
        ..WebConfig::default()
    };
    let confined_opts = WebServerOptions {
        workspace_runtime: Some(WorkspaceRuntimeOptions {
            workspace_dir: Some(ws_dir.clone()),
            storage_limit_mib: Some(2),
            ..WorkspaceRuntimeOptions::default()
        }),
        ..WebServerOptions::default()
    };
    let confined_srv = RunningWebServer::start(
        confined_cfg,
        ClientConfig::new(
            confined_daemon.socket_path.clone(),
            ClientKind::Gui,
            "1.0.0",
        ),
        confined_opts,
    )
    .await;
    let now_ts = chrono::Utc::now().timestamp();
    let sign = |req: reqwest::RequestBuilder, owner: &str| -> reqwest::RequestBuilder {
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
                &hmac_key,
                &AiGuardRequestSignatureInput {
                    tenant_id,
                    owner_principal_id: owner,
                    owner_display_name: owner,
                    workspace_id,
                    data_workspace_id: None,
                    generation: 2,
                    ts_unix: now_ts,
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
            .header(HEADER_AIGUARD_OWNER_DISPLAY_NAME, owner)
            .header(HEADER_AIGUARD_WORKSPACE_ID, workspace_id.to_string())
            .header(HEADER_AIGUARD_GENERATION, "2")
            .header(HEADER_AIGUARD_AUTH_TS, now_ts.to_string())
            .header(HEADER_AIGUARD_NONCE, nonce)
            .header(HEADER_AIGUARD_BODY_SHA256, body_sha256)
            .header(HEADER_AIGUARD_AUTH_SIG, sig)
    };

    let status_resp = sign(
        anon.get(format!(
            "http://{}{base_path}/api/v1/auth/status",
            confined_srv.addr
        )),
        "alice",
    )
    .send()
    .await
    .expect("confined status");
    assert_eq!(status_resp.status().as_u16(), 200);
    let confined_status: WebAuthStatus = recv_json(status_resp).await;
    let confined_csrf = confined_status.csrf_token.expect("confined csrf");

    let wrong_owner = sign(
        anon.get(format!(
            "http://{}{base_path}/api/v1/workspace/files",
            confined_srv.addr
        )),
        "bob",
    )
    .send()
    .await
    .expect("wrong owner");
    assert_problem_json(&wrong_owner, 403);

    let post_confined = sign(
        anon.post(format!(
            "http://{}{base_path}/api/v1/workspace/files",
            confined_srv.addr
        ))
        .header("origin", public_origin)
        .header("sec-fetch-site", "same-origin")
        .header(CSRF_HEADER_NAME, &confined_csrf)
        .header("content-type", "application/json")
        .body(
            json!({
                "files": [{ "name": "confined.txt", "content_base64": BASE64_STANDARD.encode(b"confined-data") }]
            })
            .to_string(),
        ),
        "alice",
    )
    .send()
    .await
    .expect("confined post");
    assert_eq!(post_confined.status().as_u16(), 200);
    let post_body: WorkspaceFilesImportResponse = recv_json(post_confined).await;
    assert_eq!(post_body.imported, vec![String::from("confined.txt")]);
    assert_eq!(
        std::fs::read(ws_dir.join("confined.txt")).expect("read confined"),
        b"confined-data"
    );

    confined_srv.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn m323_b12_returns_503_when_workspace_dir_absent_missing_or_symlink() {
    // 1. workspace_dir = None -> 503 RFC 7807 sur GET et POST.
    let (_d1, srv1, origin1) = start_local_server(None, None).await;
    let http1 = srv1.http_client();
    let (cookie1, csrf1) = login_local(&http1, &origin1).await;

    let get_none = http1
        .get(format!("{origin1}/api/v1/workspace/files"))
        .header("cookie", &cookie1)
        .send()
        .await
        .expect("get none");
    assert_problem_json(&get_none, 503);
    let get_none_body: Value = recv_json(get_none).await;
    assert_eq!(get_none_body["error_code"], "SERVICE_UNAVAILABLE");

    let post_none = with_json(
        http1
            .post(format!("{origin1}/api/v1/workspace/files"))
            .header("cookie", &cookie1)
            .header("origin", &origin1)
            .header(CSRF_HEADER_NAME, &csrf1),
        &json!({
            "files": [{ "name": "test.txt", "content_base64": BASE64_STANDARD.encode(b"hi") }]
        }),
    )
    .send()
    .await
    .expect("post none");
    assert_problem_json(&post_none, 503);
    srv1.shutdown().await;

    // 2. workspace_dir inexistant ou symlink -> 503 fail-closed sans auto-création ni fuite chemin.
    let sandbox = local_test_dir("b12-ws-missing").expect("sandbox");
    let missing_dir = sandbox.path().join("unmounted-pvc");
    let (_d2, srv2, origin2) = start_local_server(Some(missing_dir.clone()), None).await;
    let http2 = srv2.http_client();
    let (cookie2, csrf2) = login_local(&http2, &origin2).await;

    let get_missing = http2
        .get(format!("{origin2}/api/v1/workspace/files"))
        .header("cookie", &cookie2)
        .send()
        .await
        .expect("get missing");
    assert_problem_json(&get_missing, 503);
    let missing_body: Value = recv_json(get_missing).await;
    assert!(!missing_body.to_string().contains("unmounted-pvc"));
    assert!(!missing_dir.exists());

    let post_missing = with_json(
        http2
            .post(format!("{origin2}/api/v1/workspace/files"))
            .header("cookie", &cookie2)
            .header("origin", &origin2)
            .header(CSRF_HEADER_NAME, &csrf2),
        &json!({
            "files": [{ "name": "test.txt", "content_base64": BASE64_STANDARD.encode(b"hi") }]
        }),
    )
    .send()
    .await
    .expect("post missing");
    assert_problem_json(&post_missing, 503);
    assert!(!missing_dir.exists());
    srv2.shutdown().await;

    let real_dir = sandbox.path().join("real-dir");
    std::fs::create_dir_all(&real_dir).expect("mkdir real");
    let sym_ws = sandbox.path().join("symlink-ws");
    std::os::unix::fs::symlink(&real_dir, &sym_ws).expect("symlink ws");
    let (_d3, srv3, origin3) = start_local_server(Some(sym_ws), None).await;
    let http3 = srv3.http_client();
    let (cookie3, _) = login_local(&http3, &origin3).await;
    let get_sym = http3
        .get(format!("{origin3}/api/v1/workspace/files"))
        .header("cookie", &cookie3)
        .send()
        .await
        .expect("get sym");
    assert_problem_json(&get_sym, 503);
    srv3.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn m323_b12_enforces_size_limits_413_and_storage_quota_507_without_partial_files() {
    let sandbox = local_test_dir("b12-ws-limits").expect("sandbox");
    let ws_dir = sandbox.path().join("workspace");
    std::fs::create_dir_all(&ws_dir).expect("mkdir ws");

    // Quota strict : 1 MiB (1_048_576 octets).
    let (_daemon, srv, origin) = start_local_server(Some(ws_dir.clone()), Some(1)).await;
    let http = srv.http_client();
    let (cookie, csrf) = login_local(&http, &origin).await;

    // 1. Fichier individuel > 8 MiB -> 413 Payload Too Large (rejet avant écriture).
    let over_single_file = vec![b'A'; MAX_WORKSPACE_FILE_BYTES + 1];
    let resp_over_single = with_json(
        http.post(format!("{origin}/api/v1/workspace/files"))
            .header("cookie", &cookie)
            .header("origin", &origin)
            .header(CSRF_HEADER_NAME, &csrf),
        &json!({
            "files": [{
                "name": "too-big-single.bin",
                "content_base64": BASE64_STANDARD.encode(&over_single_file),
            }]
        }),
    )
    .send()
    .await
    .expect("over single");
    assert_problem_json(&resp_over_single, 413);
    assert!(!ws_dir.join("too-big-single.bin").exists());
    assert_no_temp_files(&ws_dir);

    // 2. Lot cumulé > 12 MiB décodés (2 fichiers de 6 MiB + 1 octet chacun) -> 413 Payload Too Large.
    let chunk_over_half = vec![b'B'; 6 * 1024 * 1024 + 1];
    let chunk_b64 = BASE64_STANDARD.encode(&chunk_over_half);
    let resp_over_total = with_json(
        http.post(format!("{origin}/api/v1/workspace/files"))
            .header("cookie", &cookie)
            .header("origin", &origin)
            .header(CSRF_HEADER_NAME, &csrf),
        &json!({
            "files": [
                { "name": "part1.bin", "content_base64": &chunk_b64 },
                { "name": "part2.bin", "content_base64": &chunk_b64 }
            ]
        }),
    )
    .send()
    .await
    .expect("over total");
    assert_problem_json(&resp_over_total, 413);
    assert!(!ws_dir.join("part1.bin").exists());
    assert!(!ws_dir.join("part2.bin").exists());
    assert_no_temp_files(&ws_dir);

    // 3. Corps HTTP brut > plafond route -> 413 propre avec `Connection: close` et serveur sain.
    {
        use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};
        use tokio::net::TcpStream;

        let declared_len = MAX_WORKSPACE_FILES_BODY_BYTES + 1024;
        let mut raw = TcpStream::connect(srv.addr).await.expect("tcp connect");
        let raw_headers = format!(
            "POST /api/v1/workspace/files HTTP/1.1\r\n\
             Host: {}\r\n\
             Origin: {origin}\r\n\
             Cookie: {cookie}\r\n\
             {CSRF_HEADER_NAME}: {csrf}\r\n\
             Content-Type: application/json\r\n\
             Content-Length: {declared_len}\r\n\
             Connection: close\r\n\r\n",
            srv.addr
        );
        raw.write_all(raw_headers.as_bytes())
            .await
            .expect("write oversized headers");
        let mut resp_text = String::new();
        raw.read_to_string(&mut resp_text)
            .await
            .expect("read 413 response");
        assert!(
            resp_text.starts_with("HTTP/1.1 413"),
            "corps > plafond route doit renvoyer HTTP 413, reçu : {resp_text}"
        );
        let lower = resp_text.to_ascii_lowercase();
        assert!(
            lower.contains("application/problem+json"),
            "réponse 413 doit être en application/problem+json : {resp_text}"
        );
        assert!(
            lower.contains("connection: close"),
            "réponse 413 doit porter Connection: close : {resp_text}"
        );
    }
    let health = http
        .get(format!("{origin}/api/v1/healthz"))
        .send()
        .await
        .expect("healthz after 413");
    assert_eq!(health.status().as_u16(), 200);

    // 4. Quota storage_limit_mib = 1 MiB :
    //    a) Import initial 600 KiB -> 200 OK.
    let first_bytes = vec![0x5Au8; 600 * 1024];
    let ok_first = with_json(
        http.post(format!("{origin}/api/v1/workspace/files"))
            .header("cookie", &cookie)
            .header("origin", &origin)
            .header(CSRF_HEADER_NAME, &csrf),
        &json!({
            "files": [{
                "name": "first.bin",
                "content_base64": BASE64_STANDARD.encode(&first_bytes),
            }]
        }),
    )
    .send()
    .await
    .expect("first 600k");
    assert_eq!(ok_first.status().as_u16(), 200);
    let first_body: WorkspaceFilesImportResponse = recv_json(ok_first).await;
    assert_eq!(first_body.storage_used_bytes, 600 * 1024);

    //    b) Ajout de 500 KiB (600 + 500 > 1024 KiB) -> 507 Insufficient Storage, 0 fichier partiel/tmp.
    let second_bytes = vec![0x7Bu8; 500 * 1024];
    let over_quota = with_json(
        http.post(format!("{origin}/api/v1/workspace/files"))
            .header("cookie", &cookie)
            .header("origin", &origin)
            .header(CSRF_HEADER_NAME, &csrf),
        &json!({
            "files": [{
                "name": "second.bin",
                "content_base64": BASE64_STANDARD.encode(&second_bytes),
            }]
        }),
    )
    .send()
    .await
    .expect("over quota");
    assert_problem_json(&over_quota, 507);
    let over_quota_body: Value = recv_json(over_quota).await;
    assert_eq!(over_quota_body["error_code"], "INSUFFICIENT_STORAGE");
    assert_eq!(over_quota_body["code"], "BudgetExceeded");
    assert!(!ws_dir.join("second.bin").exists());
    assert_eq!(
        std::fs::read(ws_dir.join("first.bin")).expect("first intact"),
        first_bytes
    );
    assert_no_temp_files(&ws_dir);

    //    c) Remplacement de `first.bin` (600 KiB -> 900 KiB <= 1024 KiB) -> 200 OK (delta net).
    let replaced_bytes = vec![0x33u8; 900 * 1024];
    let ok_replace = with_json(
        http.post(format!("{origin}/api/v1/workspace/files"))
            .header("cookie", &cookie)
            .header("origin", &origin)
            .header(CSRF_HEADER_NAME, &csrf),
        &json!({
            "files": [{
                "name": "first.bin",
                "content_base64": BASE64_STANDARD.encode(&replaced_bytes),
            }]
        }),
    )
    .send()
    .await
    .expect("replace 900k");
    assert_eq!(ok_replace.status().as_u16(), 200);
    let replace_body: WorkspaceFilesImportResponse = recv_json(ok_replace).await;
    assert_eq!(replace_body.storage_used_bytes, 900 * 1024);
    assert_eq!(
        std::fs::read(ws_dir.join("first.bin")).expect("first replaced"),
        replaced_bytes
    );

    //    d) Remplacement de `first.bin` par 1100 KiB (> 1024 KiB) -> 507 sans altérer `first.bin`.
    let too_large_replace = vec![0x99u8; 1100 * 1024];
    let quota_replace = with_json(
        http.post(format!("{origin}/api/v1/workspace/files"))
            .header("cookie", &cookie)
            .header("origin", &origin)
            .header(CSRF_HEADER_NAME, &csrf),
        &json!({
            "files": [{
                "name": "first.bin",
                "content_base64": BASE64_STANDARD.encode(&too_large_replace),
            }]
        }),
    )
    .send()
    .await
    .expect("replace over quota");
    assert_problem_json(&quota_replace, 507);
    assert_eq!(
        std::fs::read(ws_dir.join("first.bin")).expect("first still 900k"),
        replaced_bytes
    );
    assert_no_temp_files(&ws_dir);

    srv.shutdown().await;
}
