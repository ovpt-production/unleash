// SPDX-License-Identifier: Apache-2.0
//! Tests d'intégration `Mandat 42` (`g0036-persistent-confined-ui`) :
//! - Mode `persistent_confined_ui` avec signature HMAC-SHA256 `ai-guard` (`x-aiguard-*`) ;
//! - Refus fail-closed : sans signature (`401`), signature invalide/expirée (`401`),
//!   autre `owner_principal_id` (`403`), autre `workspace_id` (`403`), autre `tenant_id` (`403`) ;
//! - Préfixe inverse-proxy `UNLEASH_WEB_BASE_PATH=/ui-proxy/workspaces/<uuid>` :
//!   réécriture CSP-safe de `index.html` (`<meta name="unleash-base-path">`, zéro `<base>`),
//!   assets, API `/api/v1/*`, SSE `/api/v1/events` (chemins préfixés ET strippés façon `ai-guard`) ;
//! - Imputation d'acteur `aiguard:<owner_principal_id>` vers `unleashd` (`AUD-UNL-022`).

#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::too_many_lines,
    clippy::too_many_arguments
)]

mod common;

use std::os::unix::fs::PermissionsExt as _;

use common::{FixtureDaemon, RunningWebServer, plain_http_client, recv_json};
use serde_json::{Value, json};
use unleash_client::ClientConfig;
use unleash_domain::StreamId;
use unleash_protocol::ClientKind;
use unleash_testkit::local_test_dir;
use unleash_web::auth::aiguard_proxy::{
    AIGUARD_AUTH_VERSION_V3, AiGuardRequestSignatureInput, HEADER_AIGUARD_AUTH_SIG,
    HEADER_AIGUARD_AUTH_TS, HEADER_AIGUARD_AUTH_VERSION, HEADER_AIGUARD_BODY_SHA256,
    HEADER_AIGUARD_DATA_WORKSPACE_ID, HEADER_AIGUARD_GENERATION, HEADER_AIGUARD_NONCE,
    HEADER_AIGUARD_OWNER_DISPLAY_NAME, HEADER_AIGUARD_OWNER_PRINCIPAL, HEADER_AIGUARD_TENANT_ID,
    HEADER_AIGUARD_WORKSPACE_ID, compute_aiguard_request_hmac_v3, sha256_hex_lower,
};
use unleash_web::{
    AuthMode, PersistentConfinedUiConfig, WebAuthConfig, WebConfig, WebServerOptions,
};
use uuid::Uuid;

fn write_confined_hmac_key(dir: &std::path::Path, key: &[u8]) -> std::path::PathBuf {
    let key_path = dir.join("ui-proxy-hmac.key");
    std::fs::write(&key_path, hex::encode(key)).expect("write hmac key");
    std::fs::set_permissions(&key_path, std::fs::Permissions::from_mode(0o400)).expect("chmod 400");
    key_path
}

fn make_dist_dir() -> tempfile::TempDir {
    let dir = local_test_dir("web-persistent-dist").expect("dist dir");
    std::fs::create_dir_all(dir.path().join("assets")).expect("mkdir assets");
    std::fs::write(
        dir.path().join("index.html"),
        "<!doctype html><html><head><link rel=\"icon\" href=\"./favicon.svg\" /><script type=\"module\" src=\"./assets/app.js\"></script></head><body><div id=\"root\"></div></body></html>",
    )
    .expect("index");
    std::fs::write(dir.path().join("assets/app.js"), "console.log('ok');").expect("app.js");
    std::fs::write(dir.path().join("favicon.svg"), "<svg></svg>").expect("favicon.svg");
    dir
}

#[allow(clippy::too_many_arguments)]
fn apply_aiguard_headers_with_data_ws(
    req: reqwest::RequestBuilder,
    key: &[u8],
    tenant_id: Uuid,
    owner: &str,
    display_name: &str,
    workspace_id: Uuid,
    data_workspace_id: Option<Uuid>,
    generation: u64,
    ts_unix: i64,
) -> reqwest::RequestBuilder {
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
                data_workspace_id,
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
    let mut builder = reqwest::RequestBuilder::from_parts(client, request)
        .header(HEADER_AIGUARD_AUTH_VERSION, AIGUARD_AUTH_VERSION_V3)
        .header(HEADER_AIGUARD_TENANT_ID, tenant_id.to_string())
        .header(HEADER_AIGUARD_OWNER_PRINCIPAL, owner)
        .header(HEADER_AIGUARD_OWNER_DISPLAY_NAME, display_name)
        .header(HEADER_AIGUARD_WORKSPACE_ID, workspace_id.to_string())
        .header(HEADER_AIGUARD_GENERATION, generation.to_string())
        .header(HEADER_AIGUARD_AUTH_TS, ts_unix.to_string())
        .header(HEADER_AIGUARD_NONCE, nonce)
        .header(HEADER_AIGUARD_BODY_SHA256, body_sha256)
        .header(HEADER_AIGUARD_AUTH_SIG, sig);
    if let Some(dws) = data_workspace_id {
        builder = builder.header(HEADER_AIGUARD_DATA_WORKSPACE_ID, dws.to_string());
    }
    builder
}

#[allow(clippy::too_many_arguments)]
fn apply_aiguard_headers(
    req: reqwest::RequestBuilder,
    key: &[u8],
    tenant_id: Uuid,
    owner: &str,
    display_name: &str,
    workspace_id: Uuid,
    generation: u64,
    ts_unix: i64,
) -> reqwest::RequestBuilder {
    apply_aiguard_headers_with_data_ws(
        req,
        key,
        tenant_id,
        owner,
        display_name,
        workspace_id,
        None,
        generation,
        ts_unix,
    )
}

#[tokio::test]
async fn t_m42_persistent_confined_ui_base_path_assets_api_sse_and_fail_closed_auth() {
    let daemon = FixtureDaemon::start(StreamId::from_u128(0x0042_0001));
    let dist = make_dist_dir();
    let secret_dir = local_test_dir("web-persistent-secret").expect("secret dir");
    let hmac_key = [0x5Au8; 32];
    let key_path = write_confined_hmac_key(secret_dir.path(), &hmac_key);

    let tenant_id = Uuid::from_u128(0x1111_2222_3333_4444_5555_6666_7777_8888);
    let workspace_id = Uuid::from_u128(0xaaaa_bbbb_cccc_dddd_eeee_ffff_0000_0042);
    let base_path = format!("/ui-proxy/workspaces/{workspace_id}");

    let cfg = WebConfig {
        listen_addr: "127.0.0.1:0".parse().expect("listen"),
        public_origin: Some(String::from("https://ai-guard.qa.k8s.home.arpa")),
        base_path: Some(base_path.clone()),
        dist_dir: Some(dist.path().to_path_buf()),
        auth_mode: AuthMode::PersistentConfinedUi,
        auth: WebAuthConfig {
            persistent_confined_ui: Some(PersistentConfinedUiConfig {
                workspace_id,
                tenant_id,
                owner_principal_id: String::from("alice-ent-a"),
                proxy_auth_key_file: key_path,
                workspace_label: Some(String::from("Atelier Confidentiel Alpha")),
                return_url: Some(String::from("https://hector.qa.k8s.home.arpa/workspaces")),
                model_profile_id: Some(String::from("c14-sovereign-default")),
                c14_relay_configured: true,
                allow_local_api_keys: false,
                max_clock_skew_secs: 60,
                expected_generation: None,
                data_workspace_id: None,
                data_workspace_slug: None,
                data_workspace_label: None,
                allow_public_workspace_read: false,
            }),
            ..WebAuthConfig::default()
        },
        ..WebConfig::default()
    };
    let client_cfg = ClientConfig::new(daemon.socket_path.clone(), ClientKind::Gui, "1.0.0");
    let srv = RunningWebServer::start(cfg, client_cfg, WebServerOptions::default()).await;
    let http = plain_http_client();
    let now_ts = chrono::Utc::now().timestamp();

    // 1. `/api/v1/healthz` reste accessible sans signature pour kubelet/probe.
    let healthz = http
        .get(format!("http://{}/api/v1/healthz", srv.addr))
        .send()
        .await
        .expect("healthz");
    assert_eq!(healthz.status().as_u16(), 200);

    // 2. Sans signature -> 401 Unauthorized (même sur `/` et `/api/v1/auth/status`).
    let unsigned_root = http
        .get(format!("http://{}{base_path}/", srv.addr))
        .send()
        .await
        .expect("unsigned root");
    assert_eq!(unsigned_root.status().as_u16(), 401);

    let unsigned_status = http
        .get(format!("http://{}{base_path}/api/v1/auth/status", srv.addr))
        .send()
        .await
        .expect("unsigned status");
    assert_eq!(unsigned_status.status().as_u16(), 401);

    // 3. Mauvaise signature -> 401 Unauthorized.
    let bad_key = [0xFFu8; 32];
    let bad_sig = apply_aiguard_headers(
        http.get(format!("http://{}{base_path}/api/v1/auth/status", srv.addr)),
        &bad_key,
        tenant_id,
        "alice-ent-a",
        "Alice Martin",
        workspace_id,
        1,
        now_ts,
    )
    .send()
    .await
    .expect("bad sig");
    assert_eq!(bad_sig.status().as_u16(), 401);

    // 4. Autre propriétaire (signature valide mais owner divergent) -> 403 Forbidden.
    let wrong_owner = apply_aiguard_headers(
        http.get(format!("http://{}{base_path}/api/v1/auth/status", srv.addr)),
        &hmac_key,
        tenant_id,
        "bob-ent-a",
        "Bob Martin",
        workspace_id,
        1,
        now_ts,
    )
    .send()
    .await
    .expect("wrong owner");
    assert_eq!(wrong_owner.status().as_u16(), 403);

    // 5. Autre workspace_id (signature valide) -> 403 Forbidden.
    let wrong_ws = apply_aiguard_headers(
        http.get(format!("http://{}{base_path}/api/v1/auth/status", srv.addr)),
        &hmac_key,
        tenant_id,
        "alice-ent-a",
        "Alice Martin",
        Uuid::from_u128(0xdead_beef_0000_0000_0000_0000_0000_0001),
        1,
        now_ts,
    )
    .send()
    .await
    .expect("wrong ws");
    assert_eq!(wrong_ws.status().as_u16(), 403);

    // 6. Autre tenant_id (signature valide) -> 403 Forbidden.
    let wrong_tenant = apply_aiguard_headers(
        http.get(format!("http://{}{base_path}/api/v1/auth/status", srv.addr)),
        &hmac_key,
        Uuid::from_u128(0x9999_8888_7777_6666_5555_4444_3333_2222),
        "alice-ent-a",
        "Alice Martin",
        workspace_id,
        1,
        now_ts,
    )
    .send()
    .await
    .expect("wrong tenant");
    assert_eq!(wrong_tenant.status().as_u16(), 403);

    // 7. Requête nominale signée sur préfixe `UNLEASH_WEB_BASE_PATH` :
    //    `index.html` réécrit sans `<base>`, avec `<meta name="unleash-base-path">` et assets préfixés.
    let html_resp = apply_aiguard_headers(
        http.get(format!("http://{}{base_path}", srv.addr)),
        &hmac_key,
        tenant_id,
        "alice-ent-a",
        "Alice Martin",
        workspace_id,
        3,
        now_ts,
    )
    .send()
    .await
    .expect("signed html");
    assert_eq!(html_resp.status().as_u16(), 200);
    let html = html_resp.text().await.expect("html text");
    assert!(
        html.contains(&format!(
            "<meta name=\"unleash-base-path\" content=\"{base_path}\" />"
        )),
        "meta unleash-base-path manquant dans index.html : {html}"
    );
    assert!(
        !html.contains("<base "),
        "aucune balise <base> ne doit être injectée (incompatibilité base-uri 'none') : {html}"
    );
    assert!(
        html.contains(&format!("src=\"{base_path}/assets/app.js\"")),
        "asset JS non réécrit sous base_path : {html}"
    );
    assert!(
        html.contains(&format!("href=\"{base_path}/favicon.svg\"")),
        "favicon non réécrite sous base_path : {html}"
    );

    // Asset JS accessible sous préfixe ET sous chemin strippé (façon ai-guard ui_proxy.rs).
    for asset_url in [
        format!("http://{}{base_path}/assets/app.js", srv.addr),
        format!("http://{}/assets/app.js", srv.addr),
    ] {
        let js_resp = apply_aiguard_headers(
            http.get(&asset_url),
            &hmac_key,
            tenant_id,
            "alice-ent-a",
            "Alice Martin",
            workspace_id,
            3,
            now_ts,
        )
        .send()
        .await
        .expect("asset js");
        assert_eq!(
            js_resp.status().as_u16(),
            200,
            "asset URL failed: {asset_url}"
        );
    }

    // 8. `/api/v1/auth/status` retourne `persistent_workspace` + `csrf_token` sans `Set-Cookie`.
    let status_resp = apply_aiguard_headers(
        http.get(format!("http://{}/api/v1/auth/status", srv.addr)),
        &hmac_key,
        tenant_id,
        "alice-ent-a",
        "Alice Martin",
        workspace_id,
        3,
        now_ts,
    )
    .send()
    .await
    .expect("auth status");
    assert_eq!(status_resp.status().as_u16(), 200);
    assert!(
        status_resp
            .headers()
            .get(reqwest::header::SET_COOKIE)
            .is_none(),
        "persistent_confined_ui ne doit pas émettre Set-Cookie"
    );
    let status_json: Value = recv_json(status_resp).await;
    assert_eq!(
        status_json.get("auth_mode").and_then(Value::as_str),
        Some("persistent_confined_ui")
    );
    assert_eq!(
        status_json.get("authenticated").and_then(Value::as_bool),
        Some(true)
    );
    assert_eq!(
        status_json.get("actor_label").and_then(Value::as_str),
        Some("aiguard:alice-ent-a")
    );
    assert_eq!(
        status_json.get("display_name").and_then(Value::as_str),
        Some("Alice Martin")
    );
    let csrf = status_json
        .get("csrf_token")
        .and_then(Value::as_str)
        .expect("csrf_token")
        .to_owned();
    let pw = status_json
        .get("persistent_workspace")
        .expect("persistent_workspace metadata");
    assert_eq!(
        pw.get("label").and_then(Value::as_str),
        Some("Atelier Confidentiel Alpha")
    );
    assert_eq!(
        pw.get("return_url").and_then(Value::as_str),
        Some("https://hector.qa.k8s.home.arpa/workspaces")
    );
    assert_eq!(
        pw.get("guardport_mode").and_then(Value::as_str),
        Some("required_fail_closed")
    );
    assert_eq!(
        pw.get("c14_relay_configured").and_then(Value::as_bool),
        Some(true)
    );
    assert_eq!(
        pw.get("allow_local_api_keys").and_then(Value::as_bool),
        Some(false)
    );

    // 9. POST `/api/v1/command/CreateProject` exige `X-Unleash-CSRF` + `Origin` valide,
    //    et propage `unleash.operator:aiguard:alice-ent-a` dans le Hello IPC vers `unleashd`.
    let cmd_body = json!({
        "command_id": Uuid::new_v4().to_string(),
        "aggregate_id": Uuid::new_v4().to_string(),
        "project_id": null,
        "expected_revision": 0,
        "payload": { "name": "Tâche X" }
    });
    let no_csrf = apply_aiguard_headers(
        http.post(format!(
            "http://{}{base_path}/api/v1/command/CreateProject",
            srv.addr
        ))
        .header("Origin", "https://ai-guard.qa.k8s.home.arpa")
        .header("Sec-Fetch-Site", "same-origin")
        .header("Content-Type", "application/json")
        .body(cmd_body.to_string()),
        &hmac_key,
        tenant_id,
        "alice-ent-a",
        "Alice Martin",
        workspace_id,
        3,
        now_ts,
    )
    .send()
    .await
    .expect("no csrf");
    assert_eq!(no_csrf.status().as_u16(), 403);

    let ok_cmd = apply_aiguard_headers(
        http.post(format!(
            "http://{}{base_path}/api/v1/command/CreateProject",
            srv.addr
        ))
        .header("Origin", "https://ai-guard.qa.k8s.home.arpa")
        .header("Sec-Fetch-Site", "same-origin")
        .header("X-Unleash-CSRF", &csrf)
        .header("Content-Type", "application/json")
        .body(cmd_body.to_string()),
        &hmac_key,
        tenant_id,
        "alice-ent-a",
        "Alice Martin",
        workspace_id,
        3,
        now_ts,
    )
    .send()
    .await
    .expect("ok cmd");
    assert_eq!(ok_cmd.status().as_u16(), 200);

    // AUD-P5-UNLEASH-008 : une origine étrangère HTTPS doit être refusée fail-closed (`403`).
    let evil_origin_cmd = apply_aiguard_headers(
        http.post(format!(
            "http://{}{base_path}/api/v1/command/CreateProject",
            srv.addr
        ))
        .header("Origin", "https://evil.example")
        .header("Sec-Fetch-Site", "same-origin")
        .header("X-Unleash-CSRF", &csrf)
        .header("Content-Type", "application/json")
        .body(cmd_body.to_string()),
        &hmac_key,
        tenant_id,
        "alice-ent-a",
        "Alice Martin",
        workspace_id,
        3,
        now_ts,
    )
    .send()
    .await
    .expect("evil origin cmd");
    assert_eq!(evil_origin_cmd.status().as_u16(), 403);

    // Vérifie que le daemon a bien reçu `CreateProject` sous l'identité attestée `aiguard:alice-ent-a`.
    let hellos = daemon.state.lock().expect("lock").received_hellos.clone();
    assert!(
        hellos.iter().any(|hello| hello
            .capabilities
            .iter()
            .any(|c| c == "unleash.operator:aiguard:alice-ent-a")),
        "expected attested operator capability unleash.operator:aiguard:alice-ent-a, got {hellos:?}"
    );

    // 10. Flux SSE `/api/v1/events` sous préfixe `UNLEASH_WEB_BASE_PATH` retourne 200 text/event-stream.
    let sse_resp = apply_aiguard_headers(
        http.get(format!("http://{}{base_path}/api/v1/events", srv.addr))
            .header("Accept", "text/event-stream")
            .header("X-Unleash-CSRF", &csrf)
            .header("Sec-Fetch-Site", "same-origin"),
        &hmac_key,
        tenant_id,
        "alice-ent-a",
        "Alice Martin",
        workspace_id,
        3,
        now_ts,
    )
    .send()
    .await
    .expect("sse");
    assert_eq!(sse_resp.status().as_u16(), 200);
    let ct = sse_resp
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    assert!(
        ct.starts_with("text/event-stream"),
        "expected text/event-stream, got {ct}"
    );
    drop(sse_resp);

    srv.shutdown().await;
}

#[tokio::test]
async fn m55_persistent_confined_ui_rejects_mismatched_or_missing_data_workspace_header_with_403() {
    let dist = make_dist_dir();
    let secret_dir = local_test_dir("pui-m55-secret").expect("secret dir");
    let daemon = FixtureDaemon::start(StreamId::from_u128(0x0055_0001));
    let hmac_key = [0x6Bu8; 32];
    let key_path = write_confined_hmac_key(secret_dir.path(), &hmac_key);

    let tenant_id = Uuid::from_u128(0x1111_2222_3333_4444_5555_6666_7777_8888);
    let atelier_workspace_id = Uuid::from_u128(0xaaaa_bbbb_cccc_dddd_eeee_ffff_0000_0055);
    let data_ws_b = Uuid::from_u128(0xbbbb_bbbb_bbbb_4bbb_8bbb_bbbb_bbbb_bbbb);
    let data_ws_d = Uuid::from_u128(0xdddd_dddd_dddd_4ddd_8ddd_dddd_dddd_dddd);
    let base_path = format!("/ui-proxy/workspaces/{atelier_workspace_id}");

    let cfg = WebConfig {
        listen_addr: "127.0.0.1:0".parse().expect("listen"),
        public_origin: Some(String::from("https://ai-guard.qa.k8s.home.arpa")),
        base_path: Some(base_path.clone()),
        dist_dir: Some(dist.path().to_path_buf()),
        auth_mode: AuthMode::PersistentConfinedUi,
        auth: WebAuthConfig {
            persistent_confined_ui: Some(PersistentConfinedUiConfig {
                workspace_id: atelier_workspace_id,
                tenant_id,
                owner_principal_id: String::from("user-w"),
                proxy_auth_key_file: key_path,
                workspace_label: Some(String::from("Atelier Persistant W")),
                return_url: Some(String::from("https://hector.qa.k8s.home.arpa/workspaces")),
                model_profile_id: Some(String::from("c14-sovereign-default")),
                c14_relay_configured: true,
                allow_local_api_keys: false,
                max_clock_skew_secs: 60,
                expected_generation: Some(4),
                data_workspace_id: Some(data_ws_b),
                data_workspace_slug: Some(String::from("ws-rh")),
                data_workspace_label: Some(String::from("Ressources Humaines")),
                allow_public_workspace_read: true,
            }),
            ..WebAuthConfig::default()
        },
        ..WebConfig::default()
    };
    let client_cfg = ClientConfig::new(daemon.socket_path.clone(), ClientKind::Gui, "1.0.0");
    let srv = RunningWebServer::start(cfg, client_cfg, WebServerOptions::default()).await;
    let http = plain_http_client();
    let now_ts = chrono::Utc::now().timestamp();

    let apply_v3 = |req: reqwest::RequestBuilder, data_ws: Uuid| -> reqwest::RequestBuilder {
        apply_aiguard_headers_with_data_ws(
            req,
            &hmac_key,
            tenant_id,
            "user-w",
            "Utilisateur W",
            atelier_workspace_id,
            Some(data_ws),
            4,
            now_ts,
        )
    };

    // 1. Valid signed X-AIGuard-Data-Workspace-Id == AIGUARD_DATA_WORKSPACE_ID (B) -> 200 OK
    let ok_status = apply_v3(
        http.get(format!("http://{}{base_path}/api/v1/auth/status", srv.addr)),
        data_ws_b,
    )
    .send()
    .await
    .expect("ok status");
    assert_eq!(ok_status.status().as_u16(), 200);
    let body: Value = recv_json(ok_status).await;
    let scope = body
        .get("data_workspace_scope")
        .expect("data_workspace_scope");
    assert_eq!(scope.get("slug").and_then(Value::as_str), Some("ws-rh"));
    assert_eq!(
        scope.get("label").and_then(Value::as_str),
        Some("Ressources Humaines")
    );
    assert_eq!(
        scope
            .get("allow_public_workspace_read")
            .and_then(Value::as_bool),
        Some(true)
    );
    assert_eq!(scope.get("confined").and_then(Value::as_bool), Some(true));

    // 2. X-AIGuard-Data-Workspace-Id == D != AIGUARD_DATA_WORKSPACE_ID (B) -> HTTP 403 Forbidden!
    let mismatch_status = apply_v3(
        http.get(format!("http://{}{base_path}/api/v1/auth/status", srv.addr)),
        data_ws_d,
    )
    .send()
    .await
    .expect("mismatch status");
    assert_eq!(
        mismatch_status.status().as_u16(),
        403,
        "divergent X-AIGuard-Data-Workspace-Id MUST return HTTP 403 Forbidden"
    );

    // 3. Missing X-AIGuard-Data-Workspace-Id (v1-signed without header) -> HTTP 403 Forbidden!
    let missing_hdr = apply_aiguard_headers(
        http.get(format!("http://{}{base_path}/api/v1/auth/status", srv.addr)),
        &hmac_key,
        tenant_id,
        "user-w",
        "Utilisateur W",
        atelier_workspace_id,
        4,
        now_ts,
    )
    .send()
    .await
    .expect("missing data ws header");
    assert_eq!(
        missing_hdr.status().as_u16(),
        403,
        "missing X-AIGuard-Data-Workspace-Id MUST fail closed with HTTP 403 Forbidden"
    );

    // 4. M315 [56] HTTP E2E: stale generation N (3) when expected=N+1 (4) -> 401 Unauthorized.
    let stale_gen = apply_aiguard_headers_with_data_ws(
        http.get(format!("http://{}{base_path}/api/v1/auth/status", srv.addr)),
        &hmac_key,
        tenant_id,
        "user-w",
        "Utilisateur W",
        atelier_workspace_id,
        Some(data_ws_b),
        3,
        now_ts,
    )
    .send()
    .await
    .expect("stale gen");
    assert_eq!(
        stale_gen.status().as_u16(),
        401,
        "stale generation N when expected=N+1 MUST return 401 Unauthorized"
    );

    // 5. M315 [56] HTTP E2E: replay of exact same nonce -> 401 Unauthorized;
    //    method/path/body substitution -> 401 Unauthorized.
    let fixed_nonce = Uuid::new_v4().simple().to_string();
    let status_target = format!("{base_path}/api/v1/auth/status");
    let fixed_sig = hex::encode(
        compute_aiguard_request_hmac_v3(
            &hmac_key,
            &AiGuardRequestSignatureInput {
                tenant_id,
                owner_principal_id: "user-w",
                owner_display_name: "Utilisateur W",
                workspace_id: atelier_workspace_id,
                data_workspace_id: Some(data_ws_b),
                generation: 4,
                ts_unix: now_ts,
                nonce: &fixed_nonce,
                method_upper: "GET",
                target: &status_target,
                body_sha256: unleash_web::auth::aiguard_proxy::EMPTY_BODY_SHA256_HEX,
            },
        )
        .as_ref(),
    );
    let send_fixed = |req: reqwest::RequestBuilder| {
        req.header(HEADER_AIGUARD_AUTH_VERSION, AIGUARD_AUTH_VERSION_V3)
            .header(HEADER_AIGUARD_TENANT_ID, tenant_id.to_string())
            .header(HEADER_AIGUARD_OWNER_PRINCIPAL, "user-w")
            .header(HEADER_AIGUARD_OWNER_DISPLAY_NAME, "Utilisateur W")
            .header(
                HEADER_AIGUARD_WORKSPACE_ID,
                atelier_workspace_id.to_string(),
            )
            .header(HEADER_AIGUARD_DATA_WORKSPACE_ID, data_ws_b.to_string())
            .header(HEADER_AIGUARD_GENERATION, "4")
            .header(HEADER_AIGUARD_AUTH_TS, now_ts.to_string())
            .header(HEADER_AIGUARD_NONCE, &fixed_nonce)
            .header(
                HEADER_AIGUARD_BODY_SHA256,
                unleash_web::auth::aiguard_proxy::EMPTY_BODY_SHA256_HEX,
            )
            .header(HEADER_AIGUARD_AUTH_SIG, &fixed_sig)
    };
    let first_use = send_fixed(http.get(format!("http://{}{status_target}", srv.addr)))
        .send()
        .await
        .expect("first use");
    assert_eq!(first_use.status().as_u16(), 200);

    let replayed = send_fixed(http.get(format!("http://{}{status_target}", srv.addr)))
        .send()
        .await
        .expect("replayed nonce");
    assert_eq!(
        replayed.status().as_u16(),
        401,
        "replaying same nonce MUST return 401 Unauthorized"
    );

    let method_swapped = send_fixed(http.post(format!("http://{}{status_target}", srv.addr)))
        .send()
        .await
        .expect("method swapped");
    assert_eq!(
        method_swapped.status().as_u16(),
        401,
        "method substitution MUST return 401 Unauthorized"
    );

    let path_swapped =
        send_fixed(http.get(format!("http://{}{base_path}/api/v1/operations", srv.addr)))
            .send()
            .await
            .expect("path swapped");
    assert_eq!(
        path_swapped.status().as_u16(),
        401,
        "path substitution MUST return 401 Unauthorized"
    );

    let body_swapped = send_fixed(
        http.get(format!("http://{}{status_target}", srv.addr))
            .body("{\"tampered\":true}"),
    )
    .send()
    .await
    .expect("body swapped");
    assert_eq!(
        body_swapped.status().as_u16(),
        401,
        "body substitution MUST return 401 Unauthorized"
    );

    srv.shutdown().await;
}

#[test]
fn m315_56_golden_vector_cross_repo_parity_with_ai_guard() {
    // Vecteurs dorés verrouillés octet pour octet avec `ai-guard/tests/m315_bucket2_hardening.rs`.
    let key = [0x42_u8; 32];
    let tenant_id = Uuid::from_u128(0x1111_2222_3333_4444_5555_6666_7777_8888);
    let workspace_id = Uuid::from_u128(0xaaaa_bbbb_cccc_dddd_eeee_ffff_0000_1111);
    let data_workspace_id = Uuid::from_u128(0xdead_beef_cafe_babe_0123_4567_89ab_cdef);
    let body = br#"{"action":"run"}"#;
    let body_sha256 = sha256_hex_lower(body);
    assert_eq!(
        body_sha256,
        "ad3c2a08c5c85ca19511fa98f4c129be3b8ef474023f0e2209e7affbdd6cfb72"
    );
    let vector_nonce = Uuid::from_u128(0x0123_4567_89ab_cdef_0123_4567_89ab_cdef)
        .simple()
        .to_string();

    let unscoped = hex::encode(
        compute_aiguard_request_hmac_v3(
            &key,
            &AiGuardRequestSignatureInput {
                tenant_id,
                owner_principal_id: "user-alice",
                owner_display_name: "Alice Martin",
                workspace_id,
                data_workspace_id: None,
                generation: 7,
                ts_unix: 1_800_000_000,
                nonce: &vector_nonce,
                method_upper: "POST",
                target: "/api/v1/commands?mode=strict",
                body_sha256: &body_sha256,
            },
        )
        .as_ref(),
    );
    assert_eq!(
        unscoped,
        "3acb04116a15177a805f2df9539dacccb18262b0c7b4e24c01b0968c1faa8286"
    );

    let scoped = hex::encode(
        compute_aiguard_request_hmac_v3(
            &key,
            &AiGuardRequestSignatureInput {
                tenant_id,
                owner_principal_id: "user-alice",
                owner_display_name: "Alice Martin",
                workspace_id,
                data_workspace_id: Some(data_workspace_id),
                generation: 7,
                ts_unix: 1_800_000_000,
                nonce: &vector_nonce,
                method_upper: "POST",
                target: "/api/v1/commands?mode=strict",
                body_sha256: &body_sha256,
            },
        )
        .as_ref(),
    );
    assert_eq!(
        scoped,
        "917782157134fb990d0e59a97004ff4e5227d0cebc9114c2cd3522879ba84d1b"
    );
}
