// SPDX-License-Identifier: Apache-2.0
//! Tests d'intégration HTTP complets pour les exigences M306 Backend Web (`UX-02`, `UX-26`,
//! `UX-27`, `UX-29`, `UX-30`) :
//! - `GET /api/v1/models` : découverte dynamique (`c14-gateway` / `OpenAI` & OVPT, `astra-6.3`),
//!   cache TTL 60 s + `?refresh=1`, `Cache-Control: no-store`, repli gracieux sans `gpt-6-luna` ;
//! - `GET /api/v1/skills/synced` et `POST /api/v1/skills/sync` : lecture confinée `$UNLEASH_SKILLS_DIR`,
//!   pull authentifié depuis AIFM avec `ETag` `304 Not Modified`, purge des compétences dépubliées,
//!   rejet path traversal (`..`), enforcement CSRF/Origin sur POST, repli hors-ligne sur PVC ;
//! - `GET /api/v1/auth/status` enrichi (`workspace_dir`, `storage_limit_mib`, `storage_used_bytes`,
//!   `skills_dir`, `aifm_skills_url`, `ai_guard_providers_url`, `enterprise_policy_locked`,
//!   `k8s_managed_workspace`, + `persistent_workspace.skills_sync_status`) ;
//! - Assets statiques & SPA fallback sous `base_path` : MIME `image/webp`, réécriture HTML
//!   (`apple-touch-icon`, `icon-512`, `theme-sync.js`, `/favicons/`, `/logos/`) et routes SPA
//!   (`/chat`, `/skills`, `/settings/models`, `/workspaces`) en `200 OK text/html`.

#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::too_many_lines,
    clippy::too_many_arguments
)]

mod common;

use std::net::SocketAddr;
use std::os::unix::fs::PermissionsExt as _;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use bytes::Bytes;
use common::{FixtureDaemon, RunningWebServer, TestPki, plain_http_client, recv_json};
use http::{Request, Response, StatusCode};
use http_body_util::Full;
use hyper::body::Incoming;
use hyper::server::conn::http1;
use hyper::service::service_fn;
use hyper_util::rt::TokioIo;
use rustls_pki_types::pem::PemObject as _;
use rustls_pki_types::{CertificateDer, PrivateKeyDer};
use serde_json::{Value, json};
use tokio::net::TcpListener;
use tokio::task::JoinHandle;
use tokio_rustls::TlsAcceptor;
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
use unleash_web::{
    AuthMode, CSRF_HEADER_NAME, DynamicModelCatalogResponse, PersistentConfinedUiConfig,
    SyncedSkillsCatalog, WebAuthConfig, WebAuthStatus, WebConfig, WebServerOptions,
    WorkspaceRuntimeOptions,
};
use uuid::Uuid;

struct MockUpstreamState {
    models_status: StatusCode,
    models_body: Value,
    models_calls: AtomicUsize,
    skills_status: StatusCode,
    skills_etag: String,
    skills_body: Value,
    skills_calls: AtomicUsize,
}

struct LocalHttpsUpstream {
    addr: SocketAddr,
    state: Arc<Mutex<MockUpstreamState>>,
    task: JoinHandle<()>,
}

impl Drop for LocalHttpsUpstream {
    fn drop(&mut self) {
        self.task.abort();
    }
}

impl LocalHttpsUpstream {
    async fn start(pki: &TestPki, initial: MockUpstreamState) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind upstream");
        let addr = listener.local_addr().expect("upstream addr");

        let certs: Vec<CertificateDer<'static>> =
            CertificateDer::pem_slice_iter(&pki.server_cert_pem)
                .collect::<Result<Vec<_>, _>>()
                .expect("upstream cert");
        let key = PrivateKeyDer::from_pem_slice(&pki.server_key_pem).expect("upstream key");
        let provider = Arc::new(tokio_rustls::rustls::crypto::aws_lc_rs::default_provider());
        let tls_cfg = tokio_rustls::rustls::ServerConfig::builder_with_provider(provider)
            .with_safe_default_protocol_versions()
            .expect("tls versions")
            .with_no_client_auth()
            .with_single_cert(certs, key)
            .expect("tls cert");
        let acceptor = TlsAcceptor::from(Arc::new(tls_cfg));

        let state = Arc::new(Mutex::new(initial));
        let bg = Arc::clone(&state);
        let task = tokio::spawn(async move {
            while let Ok((stream, _)) = listener.accept().await {
                let acc = acceptor.clone();
                let st = Arc::clone(&bg);
                tokio::spawn(async move {
                    let Ok(tls) = acc.accept(stream).await else {
                        return;
                    };
                    let io = TokioIo::new(tls);
                    let svc = service_fn(move |req: Request<Incoming>| {
                        let s = Arc::clone(&st);
                        async move { Ok::<_, std::convert::Infallible>(handle_upstream(&req, &s)) }
                    });
                    let _ = http1::Builder::new().serve_connection(io, svc).await;
                });
            }
        });

        Self { addr, state, task }
    }
}

fn handle_upstream(
    req: &Request<Incoming>,
    state: &Arc<Mutex<MockUpstreamState>>,
) -> Response<Full<Bytes>> {
    let path = req.uri().path();
    if path == "/v1/models" || path == "/internal/v1/worker-missions/models" {
        let (status, body) = {
            let st = state.lock().expect("lock");
            st.models_calls.fetch_add(1, Ordering::SeqCst);
            (st.models_status, st.models_body.clone())
        };
        let bytes = serde_json::to_vec(&body).expect("json");
        return Response::builder()
            .status(status)
            .header("content-type", "application/json")
            .body(Full::new(Bytes::from(bytes)))
            .expect("resp");
    }
    if path == "/internal/v1/skills/published" {
        let inm = req
            .headers()
            .get(http::header::IF_NONE_MATCH)
            .and_then(|v| v.to_str().ok())
            .map(ToOwned::to_owned);
        let (status, etag, body) = {
            let st = state.lock().expect("lock");
            st.skills_calls.fetch_add(1, Ordering::SeqCst);
            (
                st.skills_status,
                st.skills_etag.clone(),
                st.skills_body.clone(),
            )
        };
        if status == StatusCode::OK && inm.as_deref() == Some(etag.as_str()) {
            return Response::builder()
                .status(StatusCode::NOT_MODIFIED)
                .header("etag", etag)
                .body(Full::new(Bytes::new()))
                .expect("304 resp");
        }
        let bytes = serde_json::to_vec(&body).expect("json");
        return Response::builder()
            .status(status)
            .header("content-type", "application/json")
            .header("etag", etag)
            .body(Full::new(Bytes::from(bytes)))
            .expect("skills resp");
    }
    Response::builder()
        .status(StatusCode::NOT_FOUND)
        .body(Full::new(Bytes::from_static(b"not found")))
        .expect("404")
}

fn write_confined_hmac_key(dir: &std::path::Path, key: &[u8]) -> std::path::PathBuf {
    let key_path = dir.join("ui-proxy-hmac.key");
    std::fs::write(&key_path, hex::encode(key)).expect("write hmac key");
    std::fs::set_permissions(&key_path, std::fs::Permissions::from_mode(0o400)).expect("chmod 400");
    key_path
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

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn t_ux26_ux27_ux29_ux30_web_models_skills_auth_status_and_assets_end_to_end() {
    let pki = TestPki::generate();
    let daemon = FixtureDaemon::start(StreamId::from_u128(0x0306_0001));

    let upstream = LocalHttpsUpstream::start(
        &pki,
        MockUpstreamState {
            models_status: StatusCode::OK,
            models_body: json!({
                "default_model_id": "astra-6.3",
                "models": [
                    {
                        "id": "astra-6.3",
                        "display_name": "Astra 6.3",
                        "provider": "OVPT Cloud (C14)",
                        "capabilities": ["text", "streaming", "tools", "reasoning", "vision"],
                        "context_window": 200_000,
                        "status": "active",
                        "is_default": true
                    },
                    {
                        "id": "claude-haiku-5-5",
                        "display_name": "Claude Haiku 5.5",
                        "provider": "OVPT Cloud (C14)",
                        "capabilities": ["text", "streaming", "tools"],
                        "context_window": 200_000,
                        "status": "active",
                        "is_default": false
                    }
                ]
            }),
            models_calls: AtomicUsize::new(0),
            skills_status: StatusCode::OK,
            skills_etag: String::from("\"v1\""),
            skills_body: json!({
                "skills": [
                    {
                        "id": "skill-audit-ovpt",
                        "name": "Audit OVPT",
                        "description": "Analyse conforme OVPT",
                        "version": "1.2.0",
                        "triggers": ["audit", "securite"],
                        "markdown": "# Audit OVPT\nConsignes verifiees.\n"
                    },
                    {
                        "id": "skill-triage-incidents",
                        "name": "Triage Incidents",
                        "description": "Classification incidents",
                        "version": "1.0.0",
                        "triggers": ["incident"],
                        "markdown": "# Triage\nEtapes de triage.\n"
                    }
                ]
            }),
            skills_calls: AtomicUsize::new(0),
        },
    )
    .await;

    // Préparer un répertoire dist réaliste avec logos WebP, favicons, apple-touch-icon, theme-sync.js.
    let dist = local_test_dir("m306-web-dist").expect("dist");
    std::fs::create_dir_all(dist.path().join("assets")).expect("mkdir assets");
    std::fs::create_dir_all(dist.path().join("favicons/unleash")).expect("mkdir favicons");
    std::fs::create_dir_all(dist.path().join("logos")).expect("mkdir logos");
    std::fs::write(
        dist.path().join("index.html"),
        concat!(
            "<!doctype html><html><head>",
            "<link rel=\"icon\" href=\"./favicon.svg\" />",
            "<link rel=\"apple-touch-icon\" href=\"./apple-touch-icon.png\" />",
            "<link rel=\"icon\" href=\"./icon-512.png\" />",
            "<link rel=\"icon\" href=\"./favicons/unleash/favicon-32x32.png\" />",
            "<link rel=\"preload\" as=\"image\" href=\"./logos/unleash-light.webp\" />",
            "<script src=\"./theme-sync.js\"></script>",
            "<script type=\"module\" src=\"./assets/app.js\"></script>",
            "</head><body><img src=\"/logos/unleash-dark.webp\" /></body></html>"
        ),
    )
    .expect("index.html");
    std::fs::write(dist.path().join("assets/app.js"), "console.log('m306');").expect("app.js");
    std::fs::write(dist.path().join("theme-sync.js"), "window.OvptTheme={};").expect("theme");
    std::fs::write(
        dist.path().join("logos/unleash-light.webp"),
        b"RIFF\x10\x00\x00\x00WEBPVP8 ",
    )
    .expect("webp");

    // Préparer WORKSPACE_DIR (avec 4096 octets mesurables) et UNLEASH_SKILLS_DIR.
    let runtime_root = local_test_dir("m306-runtime-pvc").expect("pvc");
    let workspace_dir = runtime_root.path().join("work");
    let skills_dir = runtime_root.path().join("skills");
    std::fs::create_dir_all(&workspace_dir).expect("mkdir work");
    std::fs::create_dir_all(&skills_dir).expect("mkdir skills");
    std::fs::write(workspace_dir.join("notes.txt"), vec![b'A'; 4096]).expect("write notes");

    let secret_dir = local_test_dir("m306-secret").expect("secret");
    let hmac_key = [0x36u8; 32];
    let key_path = write_confined_hmac_key(secret_dir.path(), &hmac_key);

    let tenant_id = Uuid::from_u128(0x1111_2222_3333_4444_5555_6666_7777_0306);
    let workspace_id = Uuid::from_u128(0xaaaa_bbbb_cccc_dddd_eeee_ffff_0000_0306);
    let base_path = format!("/ui-proxy/workspaces/{workspace_id}");
    let public_origin = "https://w-0306.ws.ai-guard.qa.k8s.home.arpa";

    let cfg = WebConfig {
        listen_addr: "127.0.0.1:0".parse().expect("listen"),
        public_origin: Some(public_origin.to_owned()),
        base_path: Some(base_path.clone()),
        dist_dir: Some(dist.path().to_path_buf()),
        auth_mode: AuthMode::PersistentConfinedUi,
        auth: WebAuthConfig {
            persistent_confined_ui: Some(PersistentConfinedUiConfig {
                workspace_id,
                tenant_id,
                owner_principal_id: String::from("michel-user"),
                proxy_auth_key_file: key_path,
                workspace_label: Some(String::from("Espace Michel")),
                return_url: Some(String::from("https://ai-guard.qa.k8s.home.arpa/workspaces")),
                model_profile_id: Some(String::from("astra-6.3")),
                c14_relay_configured: true,
                allow_local_api_keys: false,
                max_clock_skew_secs: 60,
                expected_generation: Some(1),
                data_workspace_id: None,
                data_workspace_slug: None,
                data_workspace_label: None,
                allow_public_workspace_read: false,
            }),
            ..WebAuthConfig::default()
        },
        ..WebConfig::default()
    };

    let options = WebServerOptions {
        workspace_runtime: Some(WorkspaceRuntimeOptions {
            workspace_dir: Some(workspace_dir.clone()),
            storage_limit_mib: Some(512),
            skills_dir: Some(skills_dir.clone()),
            models_catalog_url: Some(format!("https://{}/v1/models", upstream.addr)),
            aifm_skills_internal_url: Some(format!(
                "https://{}/internal/v1/skills/published",
                upstream.addr
            )),
            aifm_skills_public_url: Some(String::from("https://aifm.qa.k8s.home.arpa/skills")),
            ai_guard_providers_url: Some(String::from(
                "https://ai-guard.qa.k8s.home.arpa/providers",
            )),
            mtls_dir: None,
            ca_cert_file: Some(pki.ca_cert_path.clone()),
            enterprise_policy_locked: Some(true),
            platform_shared_profile_ids: None,
        }),
        ..WebServerOptions::default()
    };

    let client_cfg = ClientConfig::new(daemon.socket_path.clone(), ClientKind::Gui, "1.0.0");
    let srv = RunningWebServer::start(cfg, client_cfg, options).await;
    let http = plain_http_client();
    let now_ts = chrono::Utc::now().timestamp();

    let sign = |req: reqwest::RequestBuilder| {
        apply_aiguard_headers(
            req,
            &hmac_key,
            tenant_id,
            "michel-user",
            "Michel Martin",
            workspace_id,
            1,
            now_ts,
        )
    };

    // --- 1. UX-26 : GET /api/v1/models (auth required, dynamic Astra 6.3, TTL 60s, ?refresh=1, fallback) ---
    let unauth_models = http
        .get(format!("http://{}{base_path}/api/v1/models", srv.addr))
        .send()
        .await
        .expect("unauth models");
    assert_eq!(unauth_models.status().as_u16(), 401);

    let bad_method_models = sign(
        http.post(format!("http://{}{base_path}/api/v1/models", srv.addr))
            .header("origin", public_origin),
    )
    .send()
    .await
    .expect("post models");
    assert_eq!(bad_method_models.status().as_u16(), 405);

    let models_resp = sign(http.get(format!("http://{}{base_path}/api/v1/models", srv.addr)))
        .send()
        .await
        .expect("get models");
    assert_eq!(models_resp.status().as_u16(), 200);
    assert_eq!(
        models_resp
            .headers()
            .get("cache-control")
            .and_then(|v| v.to_str().ok()),
        Some("no-store")
    );
    let catalog: DynamicModelCatalogResponse = recv_json(models_resp).await;
    assert_eq!(catalog.source, "c14_gateway_live");
    assert!(catalog.policy_locked);
    assert_eq!(catalog.default_model_id.as_deref(), Some("astra-6.3"));
    assert_eq!(catalog.models.len(), 2);
    assert!(
        catalog
            .models
            .iter()
            .any(|m| m.id == "astra-6.3" && m.is_default)
    );
    assert!(
        !catalog.models.iter().any(|m| m.id == "gpt-6-luna"),
        "gpt-6-luna must never appear"
    );
    assert_eq!(
        upstream
            .state
            .lock()
            .expect("lock")
            .models_calls
            .load(Ordering::SeqCst),
        1
    );

    // Second call within TTL hits memory cache (upstream call count stays 1).
    let cached_resp = sign(http.get(format!("http://{}{base_path}/api/v1/models", srv.addr)))
        .send()
        .await
        .expect("cached models");
    assert_eq!(cached_resp.status().as_u16(), 200);
    assert_eq!(
        upstream
            .state
            .lock()
            .expect("lock")
            .models_calls
            .load(Ordering::SeqCst),
        1
    );

    // Update upstream payload (OpenAI format) and force refresh via `?refresh=1`.
    {
        let mut st = upstream.state.lock().expect("lock");
        st.models_body = json!({
            "object": "list",
            "data": [
                { "id": "astra-6.3", "display_name": "Astra 6.3", "owned_by": "OVPT Cloud" },
                { "id": "astra-6.4-preview", "display_name": "Astra 6.4 Preview", "owned_by": "OVPT Cloud" }
            ]
        });
    }
    let refresh_resp = sign(http.get(format!(
        "http://{}{base_path}/api/v1/models?refresh=1",
        srv.addr
    )))
    .send()
    .await
    .expect("refresh models");
    assert_eq!(refresh_resp.status().as_u16(), 200);
    let refreshed: DynamicModelCatalogResponse = recv_json(refresh_resp).await;
    assert_eq!(
        upstream
            .state
            .lock()
            .expect("lock")
            .models_calls
            .load(Ordering::SeqCst),
        2
    );
    assert!(
        refreshed.models.iter().any(|m| m.id == "astra-6.4-preview"),
        "new live model must appear after ?refresh=1"
    );

    // Upstream failure -> graceful fallback (200 OK, zero gpt-6-luna).
    {
        let mut st = upstream.state.lock().expect("lock");
        st.models_status = StatusCode::SERVICE_UNAVAILABLE;
    }
    let fallback_resp = sign(http.get(format!(
        "http://{}{base_path}/api/v1/models?refresh=1",
        srv.addr
    )))
    .send()
    .await
    .expect("fallback models");
    assert_eq!(fallback_resp.status().as_u16(), 200);
    let fallback: DynamicModelCatalogResponse = recv_json(fallback_resp).await;
    assert_ne!(fallback.source, "c14_gateway_live");
    assert!(fallback.policy_locked);
    assert!(!fallback.models.iter().any(|m| m.id == "gpt-6-luna"));

    // --- 2. UX-27 : GET /api/v1/auth/status enrichi + CSRF token ---
    let status_resp = sign(http.get(format!("http://{}{base_path}/api/v1/auth/status", srv.addr)))
        .send()
        .await
        .expect("auth status");
    assert_eq!(status_resp.status().as_u16(), 200);
    let auth_status: WebAuthStatus = recv_json(status_resp).await;
    assert!(auth_status.authenticated);
    assert_eq!(
        auth_status.workspace_dir.as_deref(),
        Some(workspace_dir.to_string_lossy().as_ref())
    );
    assert_eq!(auth_status.storage_limit_mib, Some(512));
    assert!(
        auth_status.storage_used_bytes.unwrap_or(0) >= 4096,
        "storage_used_bytes should count the 4096-byte file: {:?}",
        auth_status.storage_used_bytes
    );
    assert_eq!(
        auth_status.skills_dir.as_deref(),
        Some(skills_dir.to_string_lossy().as_ref())
    );
    assert_eq!(
        auth_status.aifm_skills_url.as_deref(),
        Some("https://aifm.qa.k8s.home.arpa/skills")
    );
    assert_eq!(
        auth_status.ai_guard_providers_url.as_deref(),
        Some("https://ai-guard.qa.k8s.home.arpa/providers")
    );
    assert!(auth_status.enterprise_policy_locked);
    assert!(auth_status.k8s_managed_workspace);

    let pw = auth_status
        .persistent_workspace
        .as_ref()
        .expect("persistent_workspace present");
    assert_eq!(pw.storage_limit_mib, Some(512));
    assert!(pw.storage_used_bytes.unwrap_or(0) >= 4096);
    assert_eq!(
        pw.skills_dir.as_deref(),
        Some(skills_dir.to_string_lossy().as_ref())
    );

    let csrf_token = auth_status
        .csrf_token
        .clone()
        .expect("csrf token issued for authenticated confined session");

    // --- 3. UX-27 : POST /api/v1/skills/sync (CSRF + pull + traversal rejection + ETag 304 + purge + offline) ---
    // Sans CSRF / Origin -> 403 Forbidden.
    let no_csrf_sync =
        sign(http.post(format!("http://{}{base_path}/api/v1/skills/sync", srv.addr)))
            .send()
            .await
            .expect("no csrf sync");
    assert_eq!(no_csrf_sync.status().as_u16(), 403);

    // Avec Origin + X-Unleash-CSRF -> pull AIFM, purge traversal, atomic PVC write.
    let sync_resp = sign(
        http.post(format!("http://{}{base_path}/api/v1/skills/sync", srv.addr))
            .header("origin", public_origin)
            .header(CSRF_HEADER_NAME, &csrf_token),
    )
    .send()
    .await
    .expect("skills sync v1");
    assert_eq!(sync_resp.status().as_u16(), 200);
    let synced_v1: SyncedSkillsCatalog = recv_json(sync_resp).await;
    assert_eq!(synced_v1.count, 2);
    assert_eq!(synced_v1.source, "aifm_live");
    assert!(synced_v1.enterprise_managed);
    assert!(synced_v1.skills.iter().any(|s| s.id == "skill-audit-ovpt"));
    assert!(
        synced_v1
            .skills
            .iter()
            .any(|s| s.id == "skill-triage-incidents")
    );
    assert!(
        !synced_v1.skills.iter().any(|s| s.id.contains("..")),
        "path traversal skill must be dropped"
    );
    assert!(skills_dir.join("manifest.json").is_file());
    assert!(skills_dir.join("skill-audit-ovpt/SKILL.md").is_file());
    assert!(!runtime_root.path().join("escape-traversal").exists());

    // GET /api/v1/skills/synced reads synced skills from PVC.
    let get_skills = sign(http.get(format!(
        "http://{}{base_path}/api/v1/skills/synced",
        srv.addr
    )))
    .send()
    .await
    .expect("get skills synced");
    assert_eq!(get_skills.status().as_u16(), 200);
    let read_back: SyncedSkillsCatalog = recv_json(get_skills).await;
    assert_eq!(read_back.count, 2);

    // Second POST /api/v1/skills/sync receives 304 Not Modified via If-None-Match.
    let sync_304 = sign(
        http.post(format!("http://{}{base_path}/api/v1/skills/sync", srv.addr))
            .header("origin", public_origin)
            .header(CSRF_HEADER_NAME, &csrf_token),
    )
    .send()
    .await
    .expect("skills sync 304");
    assert_eq!(sync_304.status().as_u16(), 200);
    let synced_304: SyncedSkillsCatalog = recv_json(sync_304).await;
    assert_eq!(synced_304.count, 2);

    // Poisoned AIFM payload containing `../escape-traversal` MUST fail closed and preserve PVC!
    {
        let mut st = upstream.state.lock().expect("lock");
        st.skills_etag = String::from("\"v-evil\"");
        st.skills_body = json!({
            "skills": [
                {
                    "id": "../escape-traversal",
                    "name": "Malicious Escape",
                    "markdown": "FORBIDDEN"
                }
            ]
        });
    }
    let sync_evil = sign(
        http.post(format!("http://{}{base_path}/api/v1/skills/sync", srv.addr))
            .header("origin", public_origin)
            .header(CSRF_HEADER_NAME, &csrf_token),
    )
    .send()
    .await
    .expect("skills sync evil");
    assert_eq!(sync_evil.status().as_u16(), 200);
    let evil_res: SyncedSkillsCatalog = recv_json(sync_evil).await;
    assert_eq!(evil_res.source, "pvc_cache_offline_fallback");
    assert_eq!(evil_res.count, 2);
    assert!(!runtime_root.path().join("escape-traversal").exists());

    // AIFM unpublishes `skill-triage-incidents` (ETag v2) -> purged from PVC.
    {
        let mut st = upstream.state.lock().expect("lock");
        st.skills_etag = String::from("\"v2\"");
        st.skills_body = json!({
            "skills": [
                {
                    "id": "skill-audit-ovpt",
                    "name": "Audit OVPT v2",
                    "description": "Version mise a jour",
                    "version": "2.0.0",
                    "triggers": ["audit"],
                    "markdown": "# Audit OVPT v2\n"
                }
            ]
        });
    }
    let sync_v2 = sign(
        http.post(format!("http://{}{base_path}/api/v1/skills/sync", srv.addr))
            .header("origin", public_origin)
            .header(CSRF_HEADER_NAME, &csrf_token),
    )
    .send()
    .await
    .expect("skills sync v2");
    assert_eq!(sync_v2.status().as_u16(), 200);
    let synced_v2: SyncedSkillsCatalog = recv_json(sync_v2).await;
    assert_eq!(synced_v2.count, 1);
    assert_eq!(
        synced_v2.skills.first().map(|s| s.version.as_str()),
        Some("2.0.0")
    );
    assert!(
        !skills_dir.join("skill-triage-incidents").exists(),
        "unpublished skill directory must be purged"
    );

    // AIFM offline (503) -> graceful PVC offline fallback retains `skill-audit-ovpt`.
    {
        let mut st = upstream.state.lock().expect("lock");
        st.skills_status = StatusCode::SERVICE_UNAVAILABLE;
    }
    let sync_offline = sign(
        http.post(format!("http://{}{base_path}/api/v1/skills/sync", srv.addr))
            .header("origin", public_origin)
            .header(CSRF_HEADER_NAME, &csrf_token),
    )
    .send()
    .await
    .expect("skills sync offline");
    assert_eq!(sync_offline.status().as_u16(), 200);
    let offline: SyncedSkillsCatalog = recv_json(sync_offline).await;
    assert_eq!(offline.source, "pvc_cache_offline_fallback");
    assert_eq!(offline.count, 1);
    assert_eq!(
        offline.skills.first().map(|s| s.id.as_str()),
        Some("skill-audit-ovpt")
    );

    // --- 4. UX-02 / UX-29 / UX-30 : WebP MIME, base_path HTML rewriting, SPA routes ---
    let webp_resp = sign(http.get(format!(
        "http://{}{base_path}/logos/unleash-light.webp",
        srv.addr
    )))
    .send()
    .await
    .expect("get webp");
    assert_eq!(webp_resp.status().as_u16(), 200);
    assert_eq!(
        webp_resp
            .headers()
            .get("content-type")
            .and_then(|v| v.to_str().ok()),
        Some("image/webp")
    );

    let theme_js_resp = sign(http.get(format!("http://{}{base_path}/theme-sync.js", srv.addr)))
        .send()
        .await
        .expect("get theme-sync.js");
    assert_eq!(theme_js_resp.status().as_u16(), 200);

    for spa_route in ["/chat", "/skills", "/settings/models", "/workspaces"] {
        let resp = sign(http.get(format!("http://{}{base_path}{spa_route}", srv.addr)))
            .send()
            .await
            .expect("spa route");
        assert_eq!(
            resp.status().as_u16(),
            200,
            "SPA route {spa_route} must return 200 OK"
        );
        assert_eq!(
            resp.headers()
                .get("content-type")
                .and_then(|v| v.to_str().ok()),
            Some("text/html; charset=utf-8")
        );
        let html = resp.text().await.expect("spa html");
        assert!(html.contains(&format!(
            "<meta name=\"unleash-base-path\" content=\"{base_path}\" />"
        )));
        assert!(html.contains(&format!("href=\"{base_path}/apple-touch-icon.png\"")));
        assert!(html.contains(&format!("href=\"{base_path}/icon-512.png\"")));
        assert!(html.contains(&format!("src=\"{base_path}/theme-sync.js\"")));
        assert!(html.contains(&format!(
            "href=\"{base_path}/favicons/unleash/favicon-32x32.png\""
        )));
        assert!(html.contains(&format!("href=\"{base_path}/logos/unleash-light.webp\"")));
        assert!(html.contains(&format!("src=\"{base_path}/logos/unleash-dark.webp\"")));
    }

    srv.shutdown().await;
}
