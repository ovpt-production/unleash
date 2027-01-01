// SPDX-License-Identifier: Apache-2.0
//! M314 Security Audit — Permanent defensive unit/integration tests for `unleash-web`.
//!
//! Covers:
//! - H05 (Axes 7 & 1): Airgap / `local_only` web guard bypass via `"mistral"` provider_kind or
//!   disguised `placement_class: "self_hosted_private"` / `locality: "local_only"` pointing to
//!   external cloud / public IP endpoints.
//! - H06 (Axe 1): CSRF `Origin` validation bypass via leftmost comma-spoofed `X-Forwarded-Host`,
//!   duplicate `X-Forwarded-Host`, and duplicate `Host` headers in `PersistentConfinedUi` mode.
//! - H14 (Axes 5 & 7 — PROTEGE_TEST_AJOUTE): Post-logout / post-revocation ghost session rejection
//!   (`get_and_touch` returns `None`) and `Cache-Control: no-store` on authenticated JSON responses.

#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    clippy::too_many_lines,
    clippy::doc_markdown
)]

use std::net::SocketAddr;
use std::time::Duration;

use http::{HeaderMap, HeaderValue, header::HOST, header::ORIGIN};
use serde_json::{Map, Value, json};
use unleash_client::ClientConfig;
use unleash_protocol::ClientKind;

use super::*;
use crate::security::validate_origin_and_fetch_site_for_mode;
use crate::session::SessionStore;

async fn build_airgap_web_state() -> (tempfile::TempDir, Arc<WebAppState>) {
    let dir = tempfile::Builder::new()
        .prefix("m314-web-airgap")
        .tempdir()
        .expect("temp dir");
    let dist = dir.path().join("dist");
    std::fs::create_dir_all(&dist).expect("mkdir dist");
    std::fs::write(dist.join("index.html"), "<!doctype html><html></html>").expect("index");

    let cfg = WebConfig {
        listen_addr: "127.0.0.1:0".parse().expect("addr"),
        public_origin: Some(String::from("https://unleash-airgap.qa.k8s.home.arpa")),
        auth_mode: AuthMode::None,
        allow_unauthenticated_remote: true,
        dist_dir: Some(dist),
        ..WebConfig::default()
    };
    let client_cfg = ClientConfig::new(dir.path().join("daemon.sock"), ClientKind::Gui, "1.0.0");
    let server = WebServer::bind(cfg, client_cfg, WebServerOptions::default())
        .await
        .expect("bind web server");
    let state = server.control().state;
    (dir, state)
}

fn json_obj(v: Value) -> Map<String, Value> {
    match v {
        Value::Object(map) => map,
        other => panic!("expected json object, got {other:?}"),
    }
}

/// H05 [Axes 7 & 1]: Airgap web guard MUST reject `"mistral"` cloud profiles AND any profile
/// disguised as `self_hosted_private` / `local_loopback` / `local_only` whose endpoint targets
/// an external cloud domain or public IP address.
#[tokio::test]
async fn m314_h05_web_airgap_blocks_mistral_and_disguised_cloud_endpoints() {
    let (_dir, state) = build_airgap_web_state().await;
    assert!(
        resolve_local_only_enforced(&state, None),
        "test fixture with airgap public_origin must activate local_only_enforced"
    );

    // 1. Explicit Mistral cloud provider_kind without placement_class override -> MUST be forbidden.
    let mistral_payload = json_obj(json!({
        "provider_kind": "mistral",
        "endpoint": "https://api.mistral.ai/v1",
        "model": "mistral-large-latest"
    }));
    assert!(
        enforce_provider_profile_web_guards(&state, &mistral_payload, "m314-actor").is_err(),
        "H05: mistral provider_kind MUST be rejected in Airgap mode"
    );

    let xai_payload = json_obj(json!({
        "provider_kind": "xai",
        "endpoint": "https://api.x.ai/v1",
        "model": "grok-4.20-non-reasoning"
    }));
    assert!(
        enforce_provider_profile_web_guards(&state, &xai_payload, "m314-actor").is_err(),
        "H05: xai provider_kind MUST be rejected in Airgap mode"
    );

    // 2. OpenAI cloud endpoint disguised as self_hosted_private -> MUST be forbidden.
    let disguised_openai = json_obj(json!({
        "provider_kind": "openai_compatible",
        "placement_class": "self_hosted_private",
        "endpoint": "https://api.openai.com/v1",
        "model": "gpt-6-luna"
    }));
    assert!(
        enforce_provider_profile_web_guards(&state, &disguised_openai, "m314-actor").is_err(),
        "H05: api.openai.com disguised as self_hosted_private MUST be rejected in Airgap mode"
    );

    // 3. Trailing-dot cloud FQDN disguised as local_only -> MUST be forbidden.
    let disguised_trailing_dot = json_obj(json!({
        "provider_kind": "openai_compatible",
        "locality": "local_only",
        "endpoint": "https://openrouter.ai./api/v1",
        "model": "openai/gpt-6-luna"
    }));
    assert!(
        enforce_provider_profile_web_guards(&state, &disguised_trailing_dot, "m314-actor").is_err(),
        "H05: openrouter.ai. disguised as local_only MUST be rejected in Airgap mode"
    );

    // 4. Public internet IP literal disguised as self_hosted_private -> MUST be forbidden.
    let public_ip_disguised = json_obj(json!({
        "provider_kind": "openai_compatible",
        "placement_class": "self_hosted_private",
        "endpoint": "https://8.8.8.8/v1",
        "model": "custom-model"
    }));
    assert!(
        enforce_provider_profile_web_guards(&state, &public_ip_disguised, "m314-actor").is_err(),
        "H05: public IP endpoint disguised as self_hosted_private MUST be rejected in Airgap mode"
    );

    // 5. Non-loopback endpoint disguised as local_loopback -> MUST be forbidden.
    let fake_loopback = json_obj(json!({
        "provider_kind": "ollama",
        "placement_class": "local_loopback",
        "endpoint": "https://api.anthropic.com/v1",
        "model": "claude-haiku-5-5"
    }));
    assert!(
        enforce_provider_profile_web_guards(&state, &fake_loopback, "m314-actor").is_err(),
        "H05: non-loopback cloud endpoint disguised as local_loopback MUST be rejected in Airgap mode"
    );

    // 6. Legitimate Airgap self-hosted private cluster / loopback endpoints MUST stay allowed.
    let legit_cluster = json_obj(json!({
        "provider_kind": "openai_compatible",
        "placement_class": "self_hosted_private",
        "endpoint": "https://engine-v1.ovpt-aifm-airgap.svc.cluster.local:8447/v1",
        "model": "qwen2.5-coder"
    }));
    assert!(
        enforce_provider_profile_web_guards(&state, &legit_cluster, "m314-actor").is_ok(),
        "legitimate internal cluster endpoint MUST remain accepted in Airgap mode"
    );

    let legit_loopback = json_obj(json!({
        "provider_kind": "ollama",
        "placement_class": "local_loopback",
        "endpoint": "http://127.0.0.1:11434/v1",
        "model": "llama3.1"
    }));
    assert!(
        enforce_provider_profile_web_guards(&state, &legit_loopback, "m314-actor").is_ok(),
        "legitimate loopback endpoint MUST remain accepted in Airgap mode"
    );

    // 7. OPENROUTER_FREE_ONLY MUST reject trailing-dot FQDN OpenRouter paid models while accepting :free.
    let trailing_dot_paid = json_obj(json!({
        "provider_kind": "openai_compatible",
        "endpoint": "https://openrouter.ai./api/v1",
        "model": "openai/gpt-6-luna"
    }));
    assert!(
        enforce_provider_profile_web_guards_with_flags(
            &trailing_dot_paid,
            "m314-actor",
            false,
            true
        )
        .is_err(),
        "H05: trailing-dot openrouter.ai. paid model MUST be blocked under OPENROUTER_FREE_ONLY"
    );
    let trailing_dot_free = json_obj(json!({
        "provider_kind": "openai_compatible",
        "endpoint": "https://openrouter.ai./api/v1",
        "model": "meta-llama/llama-3.3-70b-instruct:free"
    }));
    assert!(
        enforce_provider_profile_web_guards_with_flags(
            &trailing_dot_free,
            "m314-actor",
            false,
            true
        )
        .is_ok(),
        "OpenRouter :free model MUST remain allowed under OPENROUTER_FREE_ONLY"
    );
}

/// H06 [Axe 1]: CSRF `Origin` check in confined proxy mode MUST reject leftmost comma-spoofed
/// `X-Forwarded-Host`, duplicate `X-Forwarded-Host`, duplicate `Host`, and malformed host values.
#[test]
fn m314_h06_csrf_origin_rejects_leftmost_comma_spoofed_and_duplicate_x_forwarded_host() {
    let bound: SocketAddr = "127.0.0.1:7432".parse().expect("bound");

    // 1. Leftmost spoofed X-Forwarded-Host prepended by attacker before proxy-appended real host.
    let mut comma_spoof = HeaderMap::new();
    comma_spoof.insert(
        "x-forwarded-host",
        HeaderValue::from_static("evil.example, ws-ai-guard.dev.k8s.home.arpa"),
    );
    comma_spoof.insert(ORIGIN, HeaderValue::from_static("https://evil.example"));
    assert!(
        validate_origin_and_fetch_site_for_mode(&comma_spoof, None, bound, true, true, true)
            .is_err(),
        "H06: comma-separated multi-value X-Forwarded-Host MUST be rejected fail-closed"
    );

    // 2. Duplicate X-Forwarded-Host headers (header smuggling / first-wins bypass).
    let mut dup_xfh = HeaderMap::new();
    dup_xfh.append("x-forwarded-host", HeaderValue::from_static("evil.example"));
    dup_xfh.append(
        "x-forwarded-host",
        HeaderValue::from_static("ws-ai-guard.dev.k8s.home.arpa"),
    );
    dup_xfh.insert(ORIGIN, HeaderValue::from_static("https://evil.example"));
    assert!(
        validate_origin_and_fetch_site_for_mode(&dup_xfh, None, bound, true, true, true).is_err(),
        "H06: duplicate X-Forwarded-Host headers MUST be rejected"
    );

    // 3. Duplicate Host headers when X-Forwarded-Host is absent.
    let mut dup_host = HeaderMap::new();
    dup_host.append(HOST, HeaderValue::from_static("evil.example"));
    dup_host.append(
        HOST,
        HeaderValue::from_static("ws-ai-guard.dev.k8s.home.arpa"),
    );
    dup_host.insert(ORIGIN, HeaderValue::from_static("https://evil.example"));
    assert!(
        validate_origin_and_fetch_site_for_mode(&dup_host, None, bound, true, true, true).is_err(),
        "H06: duplicate Host headers MUST be rejected"
    );

    // 4. Malformed userinfo/path injection in X-Forwarded-Host.
    let mut malformed = HeaderMap::new();
    malformed.insert(
        "x-forwarded-host",
        HeaderValue::from_static("evil.example@ws-ai-guard.dev.k8s.home.arpa"),
    );
    malformed.insert(
        ORIGIN,
        HeaderValue::from_static("https://evil.example@ws-ai-guard.dev.k8s.home.arpa"),
    );
    assert!(
        validate_origin_and_fetch_site_for_mode(&malformed, None, bound, true, true, true).is_err(),
        "H06: malformed X-Forwarded-Host containing '@' MUST be rejected"
    );

    // 5. Clean single X-Forwarded-Host matching Origin MUST remain accepted.
    let mut valid = HeaderMap::new();
    valid.insert(
        "x-forwarded-host",
        HeaderValue::from_static("ws-ai-guard.dev.k8s.home.arpa"),
    );
    valid.insert(
        ORIGIN,
        HeaderValue::from_static("https://ws-ai-guard.dev.k8s.home.arpa"),
    );
    assert!(
        validate_origin_and_fetch_site_for_mode(&valid, None, bound, true, true, true).is_ok(),
        "single clean X-Forwarded-Host matching Origin MUST remain accepted"
    );
}

/// H14 [Axes 5 & 7 — PROTEGE_TEST_AJOUTE]: Revoked session tokens MUST immediately fail closed
/// (no ghost post-logout access), and REST JSON error/success responses enforce `Cache-Control: no-store`.
#[test]
fn m314_h14_revoked_session_has_no_ghost_access_and_json_responses_have_no_store() {
    let store = SessionStore::new(Duration::from_secs(3600), Duration::from_secs(900));
    let created = store
        .create_or_rotate(None, String::from("user:m314"), None)
        .expect("create session");
    let raw_token = created.created.cookie_token.as_str();

    assert!(
        store.get_and_touch(raw_token).is_some(),
        "fresh session must resolve before revocation"
    );

    // Revoke session (logout / revocation).
    let revoked = store.revoke(raw_token);
    assert!(
        revoked.is_some(),
        "revoke must return revoked session metadata"
    );

    // Immediate post-revocation lookup MUST fail closed (no ghost session).
    assert!(
        store.get_and_touch(raw_token).is_none(),
        "H14: revoked session token MUST NOT resolve after purge/logout"
    );
    assert!(
        store
            .get_and_touch_checked(raw_token)
            .expect("local store available")
            .is_none(),
        "H14: checked lookup of revoked session MUST return None"
    );

    // REST JSON responses built by `build_json_response` and `build_error_response` MUST carry `Cache-Control: no-store`.
    let ok_resp = build_json_response(StatusCode::OK, &json!({ "status": "ok" }), true, &[], false);
    assert_eq!(
        ok_resp
            .headers()
            .get(CACHE_CONTROL)
            .and_then(|v| v.to_str().ok()),
        Some("no-store"),
        "H14: REST JSON success responses MUST enforce Cache-Control: no-store"
    );

    let err_resp = build_error_response(&HttpApiError::unauthorized("Session révoquée"), true);
    assert_eq!(
        err_resp
            .headers()
            .get(CACHE_CONTROL)
            .and_then(|v| v.to_str().ok()),
        Some("no-store"),
        "H14: REST JSON error responses MUST enforce Cache-Control: no-store"
    );
}
