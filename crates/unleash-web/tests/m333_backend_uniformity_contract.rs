// SPDX-License-Identifier: Apache-2.0
//! Suite permanente de tests de contrat `M333` (`OVPT-API-LOG-CONTRACT-v1` — Points 4, 5 & 6) :
//! - Axe 1 (Logs) : NDJSON top-level (`version`, `event`, `method`/`path`/`status` + `http_*`),
//!   niveaux (`0` 4xx en `error`), rédaction étendue zéro-secret/PII sans faux positif `sk-`.
//! - Axe 2 (RFC 7807 & Panic) : `application/problem+json`, `GuiErrorPayload` flatté (garde
//!   `403` `webBridge.ts`), `Allow` sur `405`, `428` & `503` normalisés, zéro fuite interne
//!   (`SQLITE_BUSY`, `/run/...`, `daemon.sock`, `serde_json`), filet anti-panic `CatchUnwindFuture`.
//! - Axe 3 (Observabilité & Timeouts) : `x-request-id` `[A-Za-z0-9._-]{1,128}` + `UUIDv4`,
//!   `GET /version` racine (zéro fallback SPA) + `HEAD`/`POST /version` `405 Allow: GET`,
//!   propagation sortante `x-request-id` + `traceparent`.

#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::too_many_lines,
    clippy::indexing_slicing
)]

mod common;

use std::sync::{Arc, Mutex};
use std::time::Duration;

use common::{
    FixtureDaemon, RunningWebServer, extract_set_cookie_pair, plain_http_client, recv_json,
};
use http::StatusCode;
use http_body_util::BodyExt as _;
use serde_json::{Value, json};
use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};
use tokio::net::{TcpListener, UnixListener};
use tracing::Instrument as _;
use unleash_client::ClientConfig;
use unleash_domain::StreamId;
use unleash_platform::bind_private_unix_listener;
use unleash_platform::logging::{
    EnvLogFilter, LogLevel, StderrTracingSubscriber, TraceContext, is_uuid_v4, scope_trace_context,
};
use unleash_protocol::{
    ClientKind, ErrorCode, HelloResponse, IpcError, ProtocolVersion, RetryClass,
};
use unleash_testkit::local_test_dir;
use unleash_web::problem::{CONTENT_TYPE_PROBLEM_JSON, catch_unwind_http};
use unleash_web::{
    AuthMode, CSRF_HEADER_NAME, LOCAL_SESSION_COOKIE_NAME, ModelsCatalogConfig,
    ModelsCatalogService, SkillsSyncConfig, SkillsSyncService, WebAuthStatus, WebConfig,
    WebServerOptions,
};

fn make_dist_dir_with_sentinel() -> tempfile::TempDir {
    let dir = local_test_dir("web-m333-dist").expect("dist dir");
    std::fs::write(
        dir.path().join("index.html"),
        "<!doctype html><html><body>SPA-SENTINEL</body></html>",
    )
    .expect("write index");
    dir
}

async fn start_anon_web_server(client_cfg: ClientConfig) -> (tempfile::TempDir, RunningWebServer) {
    let dist = make_dist_dir_with_sentinel();
    let cfg = WebConfig {
        listen_addr: "127.0.0.1:0".parse().expect("addr"),
        auth_mode: AuthMode::None,
        dist_dir: Some(dist.path().to_path_buf()),
        ..WebConfig::default()
    };
    let srv = RunningWebServer::start(cfg, client_cfg, WebServerOptions::default()).await;
    (dist, srv)
}

fn assert_rfc7807_and_gui_compat(
    status: u16,
    content_type: &str,
    header_req_id: &str,
    body: &Value,
    expected_instance: &str,
) {
    assert!(
        content_type.starts_with(CONTENT_TYPE_PROBLEM_JSON),
        "Content-Type RFC 7807 attendu ({CONTENT_TYPE_PROBLEM_JSON}), reçu `{content_type}`"
    );
    assert_eq!(
        body.get("type").and_then(Value::as_str),
        Some("about:blank")
    );
    assert!(
        body.get("title")
            .and_then(Value::as_str)
            .is_some_and(|t| !t.is_empty()),
        "title RFC 7807 requis : {body}"
    );
    assert_eq!(
        body.get("status").and_then(Value::as_u64),
        Some(u64::from(status)),
        "status numérique RFC 7807 attendu : {body}"
    );
    assert!(
        body.get("error_code")
            .and_then(Value::as_str)
            .is_some_and(|c| !c.is_empty()
                && c.chars()
                    .all(|ch| ch.is_ascii_uppercase() || ch.is_ascii_digit() || ch == '_')),
        "error_code UPPER_SNAKE_CASE attendu : {body}"
    );
    let detail = body
        .get("detail")
        .and_then(Value::as_str)
        .expect("detail RFC 7807 requis");
    assert!(!detail.is_empty());
    assert_eq!(
        body.get("instance").and_then(Value::as_str),
        Some(expected_instance),
        "instance sans query string attendue : {body}"
    );
    assert_eq!(
        body.get("request_id").and_then(Value::as_str),
        Some(header_req_id),
        "request_id du corps doit correspondre exactement au header x-request-id : {body}"
    );
    // Compatibilité stricte `GuiErrorPayload` requise par `webBridge.ts` (en particulier 403).
    assert!(
        body.get("code")
            .and_then(Value::as_str)
            .is_some_and(|c| !c.is_empty()),
        "GuiErrorPayload.code requis : {body}"
    );
    assert!(
        body.get("retry_class")
            .and_then(Value::as_str)
            .is_some_and(|c| !c.is_empty()),
        "GuiErrorPayload.retry_class requis : {body}"
    );
    assert_eq!(
        body.get("message").and_then(Value::as_str),
        Some(detail),
        "GuiErrorPayload.message doit correspondre à detail : {body}"
    );
}

async fn open_local_session(http: &reqwest::Client, origin: &str) -> (String, String) {
    let status_resp = http
        .get(format!("{origin}/api/v1/auth/status"))
        .send()
        .await
        .expect("GET auth/status");
    assert_eq!(status_resp.status().as_u16(), 200);
    let (tok, _) = extract_set_cookie_pair(&status_resp, LOCAL_SESSION_COOKIE_NAME)
        .expect("local session cookie");
    let status: WebAuthStatus = recv_json(status_resp).await;
    let csrf = status.csrf_token.expect("csrf token");
    (format!("{LOCAL_SESSION_COOKIE_NAME}={tok}"), csrf)
}

async fn assert_problem_response(
    resp: reqwest::Response,
    expected_status: u16,
    expected_instance: &str,
) -> (String, Value) {
    assert_eq!(resp.status().as_u16(), expected_status);
    let ct = resp
        .headers()
        .get("content-type")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_owned();
    let rid = resp
        .headers()
        .get("x-request-id")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_owned();
    let body: Value = recv_json(resp).await;
    assert_rfc7807_and_gui_compat(expected_status, &ct, &rid, &body, expected_instance);
    (rid, body)
}

async fn assert_rfc7807_401_400_403(
    anon_http: &reqwest::Client,
    http: &reqwest::Client,
    origin: &str,
    cookie: &str,
    csrf: &str,
) {
    // 0. 401 sans cookie de session -> RFC 7807.
    let (rid_401, _) = assert_problem_response(
        anon_http
            .post(format!("{origin}/api/v1/query/GetHealth"))
            .header("origin", origin)
            .header("content-type", "application/json")
            .header("x-request-id", "m333-req-401")
            .body("{}")
            .send()
            .await
            .expect("401"),
        401,
        "/api/v1/query/GetHealth",
    )
    .await;
    assert_eq!(rid_401, "m333-req-401");

    // 1. 400 JSON malformé -> RFC 7807 + zéro fuite `serde_json` (`expected`, `column`, `line`).
    let (rid_400, body_400) = assert_problem_response(
        http.post(format!("{origin}/api/v1/query/GetHealth"))
            .header("origin", origin)
            .header("cookie", cookie)
            .header(CSRF_HEADER_NAME, csrf)
            .header("content-type", "application/json")
            .header("x-request-id", "m333-req-400")
            .body("{not-valid-json")
            .send()
            .await
            .expect("400"),
        400,
        "/api/v1/query/GetHealth",
    )
    .await;
    assert_eq!(rid_400, "m333-req-400");
    let raw_400 = body_400.to_string().to_ascii_lowercase();
    for forbidden in [
        "serde_json",
        "at line",
        "column ",
        "expected ",
        "key must be",
    ] {
        assert!(
            !raw_400.contains(forbidden),
            "fuite serde_json `{forbidden}` dans 400 : {body_400}"
        );
    }

    // 2. 403 CSRF Origin -> RFC 7807 + `GuiErrorPayload` (`code`/`retry_class`/`message`)
    //    afin de ne pas déclencher le Kill-Switch logout dans `webBridge.ts:1007-1010`.
    let (_, body_403) = assert_problem_response(
        http.post(format!("{origin}/api/v1/query/GetHealth"))
            .header("origin", "https://evil.example")
            .header("x-request-id", "m333-req-403")
            .body("{}")
            .send()
            .await
            .expect("403"),
        403,
        "/api/v1/query/GetHealth",
    )
    .await;
    assert_eq!(body_403["code"], "CapabilityDenied");
}

async fn assert_rfc7807_404_405_428(
    http: &reqwest::Client,
    origin: &str,
    cookie: &str,
    csrf: &str,
) {
    // 3. 404 route API inconnue & opération inconnue (sans refléter le nom arbitraire).
    let (rid_404, body_404) = assert_problem_response(
        http.get(format!("{origin}/api/v1/unknown-route?token=secret999"))
            .header("x-request-id", "a")
            .send()
            .await
            .expect("404"),
        404,
        "/api/v1/unknown-route",
    )
    .await;
    assert_eq!(rid_404, "a", "x-request-id 1 caractère doit être accepté");
    assert!(!body_404.to_string().contains("secret999"));

    let (_, body_404_op) = assert_problem_response(
        http.post(format!("{origin}/api/v1/query/OpLeakSentinelXYZ"))
            .header("origin", origin)
            .header("cookie", cookie)
            .header(CSRF_HEADER_NAME, csrf)
            .header("content-type", "application/json")
            .body("{}")
            .send()
            .await
            .expect("404 unknown op"),
        404,
        "/api/v1/query/OpLeakSentinelXYZ",
    )
    .await;
    assert!(
        !body_404_op["detail"]
            .as_str()
            .unwrap_or("")
            .contains("OpLeakSentinelXYZ")
    );

    // 4. 405 Method Not Allowed -> Allow header + RFC 7807.
    let resp_405 = http
        .get(format!("{origin}/api/v1/query/GetHealth"))
        .header("x-request-id", "m333-req-405")
        .send()
        .await
        .expect("405");
    assert_eq!(
        resp_405
            .headers()
            .get("allow")
            .and_then(|v| v.to_str().ok()),
        Some("POST")
    );
    let _ = assert_problem_response(resp_405, 405, "/api/v1/query/GetHealth").await;

    // 5. 428 Precondition Required sur `/api/v1/suite/emergency-revoke` sans `X-AIGuard-Step-Up`.
    let (_, body_428) = assert_problem_response(
        http.post(format!("{origin}/api/v1/suite/emergency-revoke"))
            .header("origin", origin)
            .header("cookie", cookie)
            .header(CSRF_HEADER_NAME, csrf)
            .header("content-type", "application/json")
            .header("x-request-id", "m333-req-428")
            .body(r#"{"subject":"user-1","reason":"incident"}"#)
            .send()
            .await
            .expect("428"),
        428,
        "/api/v1/suite/emergency-revoke",
    )
    .await;
    assert_eq!(body_428["error"], "mfa_step_up_required");
    assert_eq!(body_428["error_code"], "MFA_STEP_UP_REQUIRED");
}

#[tokio::test]
async fn t_m333_rfc7807_contract_400_401_403_404_405_428_and_no_serde_leak() {
    let daemon = FixtureDaemon::start(StreamId::from_u128(0x0333_0001));
    let (_dist, srv) = start_anon_web_server(daemon.client_config()).await;
    let anon_http = plain_http_client();
    let http = srv.http_client();
    let origin = format!("http://{}", srv.addr);
    let (cookie, csrf) = open_local_session(&http, &origin).await;

    assert_rfc7807_401_400_403(&anon_http, &http, &origin, &cookie, &csrf).await;
    assert_rfc7807_404_405_428(&http, &origin, &cookie, &csrf).await;

    srv.shutdown().await;
}

fn spawn_leak_uds_daemon(sock_path: &std::path::Path) -> tokio::task::JoinHandle<()> {
    let std_listener = bind_private_unix_listener(sock_path).expect("bind uds");
    std_listener.set_nonblocking(true).expect("nonblocking");
    let listener = UnixListener::from_std(std_listener).expect("tokio uds");

    tokio::spawn(async move {
        while let Ok((mut stream, _)) = listener.accept().await {
            tokio::spawn(async move {
                loop {
                    let mut len_buf = [0u8; 4];
                    if stream.read_exact(&mut len_buf).await.is_err() {
                        break;
                    }
                    let len = u32::from_be_bytes(len_buf) as usize;
                    let mut payload = vec![0u8; len];
                    if stream.read_exact(&mut payload).await.is_err() {
                        break;
                    }
                    let text = String::from_utf8(payload).unwrap_or_default();
                    let reply_bytes = if text.contains("client_kind") {
                        let hello = HelloResponse {
                            protocol_version: ProtocolVersion,
                            authority_generation: unleash_domain::AuthorityGeneration::from_u128(1),
                            daemon_epoch: unleash_domain::DaemonEpoch::new(1),
                            daemon_instance_id: unleash_domain::DaemonInstanceId::from_u128(1),
                            stream_id: StreamId::from_u128(1),
                            max_frame_bytes: 8 * 1024 * 1024,
                            suggested_segment_bytes: 32 * 1024,
                            idempotency_retention_seconds: 604_800,
                            capabilities: vec![String::from("core_v2"), String::from("events")],
                        };
                        serde_json::to_vec(&hello).unwrap()
                    } else if text.contains("trace_context_v1") {
                        continue;
                    } else {
                        let ipc = IpcError::new(
                            ErrorCode::InternalFailure,
                            None,
                            "SQLITE_BUSY: database locked at /run/unleash-rdv/daemon.sock (rusqlite::Error)",
                            RetryClass::AfterBackoff,
                        );
                        serde_json::to_vec(&ipc).unwrap()
                    };
                    let frame_len = u32::try_from(reply_bytes.len()).unwrap().to_be_bytes();
                    if stream.write_all(&frame_len).await.is_err()
                        || stream.write_all(&reply_bytes).await.is_err()
                    {
                        break;
                    }
                }
            });
        }
    })
}

#[tokio::test]
async fn t_m333_no_internal_sqlite_or_uds_leak_on_502_and_503_kube_probe() {
    // 1. Daemon UDS qui renvoie une erreur `InternalFailure` chargée d'infos SQLite + chemin socket.
    let sandbox = local_test_dir("web-m333-leak-daemon").expect("sandbox");
    let rdv = sandbox.path().join("rdv");
    unleash_platform::ensure_private_rendezvous_dir(&rdv).expect("rdv");
    let sock_path = rdv.join("daemon.sock");
    let leak_daemon = spawn_leak_uds_daemon(&sock_path);

    let (_dist, srv) = start_anon_web_server(
        ClientConfig::new(sock_path, ClientKind::Gui, "1.0.0")
            .with_timeouts(Duration::from_secs(3), Duration::from_secs(3)),
    )
    .await;
    let http = srv.http_client();
    let origin = format!("http://{}", srv.addr);
    let (cookie, csrf) = open_local_session(&http, &origin).await;

    let (_, body_502) = assert_problem_response(
        http.post(format!("{origin}/api/v1/query/GetHealth"))
            .header("origin", &origin)
            .header("cookie", &cookie)
            .header(CSRF_HEADER_NAME, &csrf)
            .header("content-type", "application/json")
            .header("x-request-id", "m333-req-502")
            .body(r#"{"project_id":null,"payload":{}}"#)
            .send()
            .await
            .expect("502"),
        502,
        "/api/v1/query/GetHealth",
    )
    .await;
    let raw_502 = body_502.to_string();
    for forbidden in ["SQLITE_BUSY", "rusqlite", "/run/unleash-rdv", "daemon.sock"] {
        assert!(
            !raw_502.contains(forbidden),
            "fuite interne `{forbidden}` sur 502 : {body_502}"
        );
    }

    srv.shutdown().await;
    leak_daemon.abort();

    // 2. Sonde `kube-probe/1.31` sur `/readyz` daemon arrêté -> 503 RFC 7807 avec `request_id` UUIDv4.
    let (_down_dist, down_srv) = start_anon_web_server(ClientConfig::new(
        sandbox.path().join("missing-daemon.sock"),
        ClientKind::Gui,
        "1.0.0",
    ))
    .await;
    let (rid_503, body_503) = assert_problem_response(
        http.get(format!("http://{}/readyz", down_srv.addr))
            .header("user-agent", "kube-probe/1.31")
            .send()
            .await
            .expect("503 kube-probe"),
        503,
        "/readyz",
    )
    .await;
    assert!(
        is_uuid_v4(&rid_503),
        "x-request-id généré doit être UUIDv4 : {rid_503}"
    );
    assert_eq!(body_503["health_status"], "degraded");
    assert_eq!(body_503["daemon"], "unavailable");
    assert!(!body_503.to_string().contains("missing-daemon.sock"));
    down_srv.shutdown().await;
}

#[tokio::test]
async fn t_m333_panic_safety_net_logs_error_and_returns_rfc7807_500() {
    let buffer = Arc::new(Mutex::new(Vec::new()));
    let filter = EnvLogFilter::parse(LogLevel::Info, None);
    let subscriber =
        StderrTracingSubscriber::with_json_buffer("unleash-web", filter, Arc::clone(&buffer))
            .with_version("v26.12.31.1");
    let dispatch = tracing::Dispatch::new(subscriber);
    let _guard = tracing::dispatcher::set_default(&dispatch);

    let req_id = "22222222-3333-4444-8555-666666666666";
    let panic_secret = "INTERNAL_PANIC_STACK_CANARY_DO_NOT_LEAK";
    let span = tracing::info_span!(
        "http.request",
        request_id = req_id,
        trace_id = "4bf92f3577b34da6a3ce929d0e0e4736",
        span_id = "00f067aa0ba902b7"
    );
    let resp = catch_unwind_http(
        async move {
            panic!("{panic_secret}");
        },
        req_id,
        Some("/api/v1/operations"),
        false,
    )
    .instrument(span)
    .await;

    assert_eq!(resp.status(), StatusCode::INTERNAL_SERVER_ERROR);
    let ct = resp
        .headers()
        .get("content-type")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_owned();
    let hdr_rid = resp
        .headers()
        .get("x-request-id")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_owned();
    assert_eq!(hdr_rid, req_id);
    let bytes = resp.into_body().collect().await.unwrap().to_bytes();
    let body_text = String::from_utf8(bytes.to_vec()).unwrap();
    assert!(!body_text.contains(panic_secret));
    let body: Value = serde_json::from_str(&body_text).unwrap();
    assert_rfc7807_and_gui_compat(500, &ct, &hdr_rid, &body, "/api/v1/operations");
    assert_eq!(body["error_code"], "INTERNAL_ERROR");

    let log_raw = String::from_utf8(buffer.lock().unwrap().clone()).unwrap();
    let log_json: Value = serde_json::from_str(log_raw.lines().next().expect("panic log")).unwrap();
    assert_eq!(log_json["level"], "error");
    assert_eq!(log_json["event"], "http.request.panic");
    assert_eq!(log_json["request_id"], req_id);
    assert_eq!(log_json["error_code"], "INTERNAL_ERROR");
}

#[tokio::test]
async fn t_m333_version_root_and_x_request_id_bounds_and_uuidv4_regeneration() {
    let daemon = FixtureDaemon::start(StreamId::from_u128(0x0333_0002));
    let (_dist, srv) = start_anon_web_server(daemon.client_config()).await;
    let http = plain_http_client();
    let origin = format!("http://{}", srv.addr);

    // 1. GET /version racine + alias -> JSON OVPT-VERSION-1 (jamais SPA-SENTINEL).
    let max_128 = "r".repeat(128);
    let resp_v = http
        .get(format!("{origin}/version"))
        .header("x-request-id", &max_128)
        .send()
        .await
        .expect("GET /version");
    assert_eq!(resp_v.status().as_u16(), 200);
    assert_eq!(
        resp_v
            .headers()
            .get("x-request-id")
            .and_then(|v| v.to_str().ok()),
        Some(max_128.as_str())
    );
    assert_eq!(
        resp_v
            .headers()
            .get("cache-control")
            .and_then(|v| v.to_str().ok()),
        Some("no-store")
    );
    let v_text = resp_v.text().await.expect("version text");
    assert!(!v_text.contains("SPA-SENTINEL"));
    let v_json: Value = serde_json::from_str(&v_text).expect("version json");
    assert_eq!(v_json.as_object().map(serde_json::Map::len), Some(4));
    assert_eq!(v_json["product"], "unleash");

    // 2. HEAD /version & POST /version (même sans Origin) -> 405 RFC 7807 + Allow: GET (jamais SPA).
    for resp in [
        http.head(format!("{origin}/version"))
            .send()
            .await
            .expect("HEAD /version"),
        http.post(format!("{origin}/version"))
            .send()
            .await
            .expect("POST /version"),
    ] {
        assert_eq!(resp.status().as_u16(), 405);
        assert_eq!(
            resp.headers().get("allow").and_then(|v| v.to_str().ok()),
            Some("GET")
        );
        let ct = resp
            .headers()
            .get("content-type")
            .and_then(|v| v.to_str().ok())
            .unwrap_or("");
        assert!(ct.starts_with(CONTENT_TYPE_PROBLEM_JSON));
        let rid = resp
            .headers()
            .get("x-request-id")
            .and_then(|v| v.to_str().ok())
            .unwrap_or("");
        assert!(is_uuid_v4(rid), "x-request-id UUIDv4 attendu : {rid}");
    }

    // 3. Rejet 129 chars / espace / préfixes secrets -> régénération UUIDv4 RFC 4122.
    let over_129 = "x".repeat(129);
    for invalid in [
        over_129.as_str(),
        "bad id with spaces",
        "sk-proj-secret123456",
        "hvs.secret123456",
        "ghp_secret123456",
    ] {
        let resp = http
            .get(format!("{origin}/healthz"))
            .header("x-request-id", invalid)
            .send()
            .await
            .expect("invalid req id");
        assert_eq!(resp.status().as_u16(), 200);
        let echoed = resp
            .headers()
            .get("x-request-id")
            .and_then(|v| v.to_str().ok())
            .expect("echoed x-request-id");
        assert_ne!(echoed, invalid);
        assert!(
            is_uuid_v4(echoed),
            "UUIDv4 attendu après rejet `{invalid}`, reçu `{echoed}`"
        );
    }

    srv.shutdown().await;
}

#[tokio::test]
async fn t_m333_outbound_trace_propagation_models_catalog_skills_sync_and_connectors() {
    // 1. Capture HTTP locale pour ModelsCatalogService et SkillsSyncService.
    let captured_headers: Arc<Mutex<Vec<(String, String)>>> = Arc::new(Mutex::new(Vec::new()));
    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind capture");
    let addr = listener.local_addr().expect("addr");
    let cap_bg = Arc::clone(&captured_headers);
    let server_task = tokio::spawn(async move {
        for _ in 0..2 {
            let Ok((mut sock, _)) = listener.accept().await else {
                break;
            };
            let mut buf = vec![0u8; 4096];
            let n = sock.read(&mut buf).await.unwrap_or(0);
            let req_text = String::from_utf8_lossy(&buf[..n]).to_string();
            let mut req_id = String::new();
            let mut tp = String::new();
            for line in req_text.lines() {
                if let Some((k, v)) = line.split_once(':') {
                    if k.eq_ignore_ascii_case("x-request-id") {
                        req_id = v.trim().to_owned();
                    } else if k.eq_ignore_ascii_case("traceparent") {
                        tp = v.trim().to_owned();
                    }
                }
            }
            cap_bg.lock().unwrap().push((req_id, tp));
            let body = if req_text.contains("/skills") {
                json!({ "skills": [] }).to_string()
            } else {
                json!({ "models": [] }).to_string()
            };
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            );
            let _ = sock.write_all(resp.as_bytes()).await;
        }
    });

    let ctx = TraceContext::from_incoming(
        Some("33333333-4444-4555-8666-777777777777"),
        Some("00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01"),
        None,
    );
    let expected_tp = ctx.traceparent();

    let models_cfg = ModelsCatalogConfig {
        catalog_url: Some(format!("http://{addr}/v1/models")),
        mtls_dir: None,
        ca_cert_file: None,
        bearer_token_file: None,
        policy_locked: false,
        cache_ttl: Duration::from_secs(60),
        platform_shared_profile_ids: Vec::new(),
    };
    let models_svc = ModelsCatalogService::new(models_cfg);

    let skills_dir = local_test_dir("web-m333-skills").expect("skills dir");
    let skills_cfg = SkillsSyncConfig {
        skills_dir: Some(skills_dir.path().to_path_buf()),
        aifm_skills_internal_url: Some(format!("http://{addr}/v1/skills/published")),
        aifm_skills_public_url: None,
        mtls_dir: None,
        ca_cert_file: None,
        bearer_token_file: None,
        enterprise_managed: true,
        sync_interval: Duration::from_secs(3600),
    };
    let skills_svc = SkillsSyncService::new(skills_cfg);

    let daemon = FixtureDaemon::start(StreamId::from_u128(0x0333_0003));
    let core = unleash_gui_core::PresentationCore::new(
        Some(daemon.client_config()),
        unleash_client::CommandCorrelationQueue::in_memory(),
        unleash_gui_core::StreamLimits::default(),
    );

    scope_trace_context(ctx.clone(), async {
        let _ = models_svc.get_catalog(&core, true).await;
        let _ = skills_svc.sync_now().await;
    })
    .await;

    let _ = tokio::time::timeout(Duration::from_secs(3), server_task).await;
    let captured = captured_headers.lock().unwrap().clone();
    assert_eq!(
        captured.len(),
        2,
        "2 requêtes sortantes attendues : {captured:?}"
    );
    for (rid, tp) in captured {
        assert_eq!(rid, "33333333-4444-4555-8666-777777777777");
        assert_eq!(tp, expected_tp);
    }
}
