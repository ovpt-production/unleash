// SPDX-License-Identifier: Apache-2.0
//! M321 — Permanent integration & security tests for `unleash-web` inter-service routes:
//! - `GET /api/v1/suite/pending-summary` (auth, HMAC v3 `PersistentConfinedUi`, `Cache-Control: no-store`, canonical schema)
//! - `POST /api/v1/command/PublishArtifactToDam` (CSRF/auth/read-only/payload validation/fallback)
//! - `POST /api/v1/command/PromoteSkillToAifm` (CSRF/auth/read-only/contract validation/fallback)

#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    clippy::too_many_lines
)]

use std::os::unix::fs::PermissionsExt as _;

use serde_json::json;
use unleash_client::ClientConfig;
use unleash_protocol::ClientKind;

use super::*;
use crate::auth::aiguard_proxy as ap;

fn sign_aiguard_v3(
    hmac_key: &[u8],
    tenant_id: uuid::Uuid,
    ws_id: uuid::Uuid,
    method: &str,
    target: &str,
    body: &[u8],
) -> (i64, String, String, String) {
    let ts = chrono::Utc::now().timestamp();
    let nonce = uuid::Uuid::new_v4().simple().to_string();
    let body_sha = hex::encode(sha256_digest(body));
    let sig = hex::encode(
        ap::compute_aiguard_request_hmac_v3(
            hmac_key,
            &ap::AiGuardRequestSignatureInput {
                tenant_id,
                owner_principal_id: "m321-owner",
                owner_display_name: "M321 Owner",
                workspace_id: ws_id,
                data_workspace_id: None,
                generation: 1,
                ts_unix: ts,
                nonce: &nonce,
                method_upper: method,
                target,
                body_sha256: &body_sha,
            },
        )
        .as_ref(),
    );
    (ts, nonce, body_sha, sig)
}

#[tokio::test]
async fn m321_suite_pending_summary_and_commands_enforce_hmac_v3_and_return_canonical_json() {
    let dir = tempfile::Builder::new()
        .prefix("m321-web-hmac")
        .tempdir()
        .expect("tempdir");
    let dist = dir.path().join("dist");
    std::fs::create_dir_all(&dist).expect("mkdir dist");
    std::fs::write(dist.join("index.html"), "<!doctype html><html></html>").expect("index");

    let hmac_key = [0x42u8; 32];
    let key_file = dir.path().join("aiguard.key");
    std::fs::write(&key_file, hex::encode(hmac_key)).expect("write hmac key");
    std::fs::set_permissions(&key_file, std::fs::Permissions::from_mode(0o600)).expect("chmod");

    let tenant_id = uuid::Uuid::new_v4();
    let ws_id = uuid::Uuid::new_v4();

    let cfg = WebConfig {
        listen_addr: "127.0.0.1:0".parse().expect("addr"),
        auth_mode: AuthMode::PersistentConfinedUi,
        dist_dir: Some(dist),
        auth: crate::config::WebAuthConfig {
            persistent_confined_ui: Some(crate::config::PersistentConfinedUiConfig {
                workspace_id: ws_id,
                tenant_id,
                owner_principal_id: String::from("m321-owner"),
                proxy_auth_key_file: key_file,
                workspace_label: Some(String::from("Atelier M321")),
                return_url: Some(String::from(
                    "https://ai-guard.dev.k8s.home.arpa/workspaces",
                )),
                model_profile_id: None,
                c14_relay_configured: true,
                allow_local_api_keys: false,
                max_clock_skew_secs: 60,
                expected_generation: Some(1),
                data_workspace_id: None,
                data_workspace_slug: None,
                data_workspace_label: None,
                allow_public_workspace_read: false,
            }),
            ..crate::config::WebAuthConfig::default()
        },
        ..WebConfig::default()
    };

    let client_cfg = ClientConfig::new(dir.path().join("daemon.sock"), ClientKind::Gui, "1.0.0");
    let server = WebServer::bind(cfg, client_cfg, WebServerOptions::default())
        .await
        .expect("bind");
    let addr = server.local_addr();
    let (stop_tx, stop_rx) = tokio::sync::oneshot::channel::<()>();
    let handle = tokio::spawn(async move {
        let _ = server
            .serve_until(async {
                let _ = stop_rx.await;
            })
            .await;
    });

    let http = reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .expect("http client");

    // 1. Unauthenticated request to /api/v1/suite/pending-summary MUST fail with 401
    let unauth_resp = http
        .get(format!("http://{addr}/api/v1/suite/pending-summary"))
        .send()
        .await
        .expect("unauth GET");
    assert_eq!(unauth_resp.status().as_u16(), 401);

    // 2. Signed HMAC v3 GET /api/v1/suite/pending-summary returns canonical SuitePendingSummary + Cache-Control: no-store
    let target = "/api/v1/suite/pending-summary";
    let (ts, nonce, body_sha, sig) =
        sign_aiguard_v3(&hmac_key, tenant_id, ws_id, "GET", target, &[]);
    let summary_resp = http
        .get(format!("http://{addr}{target}"))
        .header(ap::HEADER_AIGUARD_AUTH_VERSION, ap::AIGUARD_AUTH_VERSION_V3)
        .header(ap::HEADER_AIGUARD_TENANT_ID, tenant_id.to_string())
        .header(ap::HEADER_AIGUARD_OWNER_PRINCIPAL, "m321-owner")
        .header(ap::HEADER_AIGUARD_OWNER_DISPLAY_NAME, "M321 Owner")
        .header(ap::HEADER_AIGUARD_WORKSPACE_ID, ws_id.to_string())
        .header(ap::HEADER_AIGUARD_GENERATION, "1")
        .header(ap::HEADER_AIGUARD_AUTH_TS, ts.to_string())
        .header(ap::HEADER_AIGUARD_NONCE, &nonce)
        .header(ap::HEADER_AIGUARD_BODY_SHA256, &body_sha)
        .header(ap::HEADER_AIGUARD_AUTH_SIG, &sig)
        .send()
        .await
        .expect("signed GET pending-summary");
    assert_eq!(summary_resp.status().as_u16(), 200);
    assert_eq!(
        summary_resp
            .headers()
            .get(http::header::CACHE_CONTROL)
            .and_then(|v| v.to_str().ok()),
        Some("no-store")
    );
    let summary_json: crate::suite::SuitePendingSummary =
        serde_json::from_str(&summary_resp.text().await.expect("body")).expect("json");
    assert_eq!(summary_json.app, "unleash");
    assert_eq!(summary_json.buckets.len(), 4);

    // 2b. Obtain CSRF token via signed /api/v1/auth/status (also confirms CSRF is required on POST)
    let auth_target = "/api/v1/auth/status";
    let (ts_a, nonce_a, body_sha_a, sig_a) =
        sign_aiguard_v3(&hmac_key, tenant_id, ws_id, "GET", auth_target, &[]);
    let auth_resp = http
        .get(format!("http://{addr}{auth_target}"))
        .header(ap::HEADER_AIGUARD_AUTH_VERSION, ap::AIGUARD_AUTH_VERSION_V3)
        .header(ap::HEADER_AIGUARD_TENANT_ID, tenant_id.to_string())
        .header(ap::HEADER_AIGUARD_OWNER_PRINCIPAL, "m321-owner")
        .header(ap::HEADER_AIGUARD_OWNER_DISPLAY_NAME, "M321 Owner")
        .header(ap::HEADER_AIGUARD_WORKSPACE_ID, ws_id.to_string())
        .header(ap::HEADER_AIGUARD_GENERATION, "1")
        .header(ap::HEADER_AIGUARD_AUTH_TS, ts_a.to_string())
        .header(ap::HEADER_AIGUARD_NONCE, &nonce_a)
        .header(ap::HEADER_AIGUARD_BODY_SHA256, &body_sha_a)
        .header(ap::HEADER_AIGUARD_AUTH_SIG, &sig_a)
        .send()
        .await
        .expect("GET auth/status");
    assert_eq!(auth_resp.status().as_u16(), 200);
    let auth_json: serde_json::Value =
        serde_json::from_str(&auth_resp.text().await.expect("auth body")).expect("auth json");
    let csrf_token = auth_json
        .get("csrf_token")
        .and_then(serde_json::Value::as_str)
        .expect("csrf_token")
        .to_owned();

    // 3. Signed HMAC v3 POST /api/v1/command/PublishArtifactToDam returns clean fallback when DAM bridge not configured
    let pub_target = "/api/v1/command/PublishArtifactToDam";
    let pub_body = serde_json::to_vec(&json!({
        "dam_workspace_id": "finance-2026",
        "title": "Synthèse Trimestrielle",
        "format": "md",
        "content_markdown": "# Synthèse\n\nValidée.",
        "reindex_aifm": false,
        "open_in_scribe": true
    }))
    .expect("serialize pub");
    // Missing CSRF header MUST be rejected (403)
    let (ts2_no_csrf, nonce2_no_csrf, body_sha2_no_csrf, sig2_no_csrf) =
        sign_aiguard_v3(&hmac_key, tenant_id, ws_id, "POST", pub_target, &pub_body);
    let no_csrf_resp = http
        .post(format!("http://{addr}{pub_target}"))
        .header(http::header::ORIGIN, format!("http://{addr}"))
        .header(http::header::CONTENT_TYPE, "application/json")
        .header(ap::HEADER_AIGUARD_AUTH_VERSION, ap::AIGUARD_AUTH_VERSION_V3)
        .header(ap::HEADER_AIGUARD_TENANT_ID, tenant_id.to_string())
        .header(ap::HEADER_AIGUARD_OWNER_PRINCIPAL, "m321-owner")
        .header(ap::HEADER_AIGUARD_OWNER_DISPLAY_NAME, "M321 Owner")
        .header(ap::HEADER_AIGUARD_WORKSPACE_ID, ws_id.to_string())
        .header(ap::HEADER_AIGUARD_GENERATION, "1")
        .header(ap::HEADER_AIGUARD_AUTH_TS, ts2_no_csrf.to_string())
        .header(ap::HEADER_AIGUARD_NONCE, &nonce2_no_csrf)
        .header(ap::HEADER_AIGUARD_BODY_SHA256, &body_sha2_no_csrf)
        .header(ap::HEADER_AIGUARD_AUTH_SIG, &sig2_no_csrf)
        .body(pub_body.clone())
        .send()
        .await
        .expect("POST without csrf");
    assert_eq!(no_csrf_resp.status().as_u16(), 403);

    let (ts2, nonce2, body_sha2, sig2) =
        sign_aiguard_v3(&hmac_key, tenant_id, ws_id, "POST", pub_target, &pub_body);
    let pub_resp = http
        .post(format!("http://{addr}{pub_target}"))
        .header(http::header::ORIGIN, format!("http://{addr}"))
        .header(crate::CSRF_HEADER_NAME, &csrf_token)
        .header(http::header::CONTENT_TYPE, "application/json")
        .header(ap::HEADER_AIGUARD_AUTH_VERSION, ap::AIGUARD_AUTH_VERSION_V3)
        .header(ap::HEADER_AIGUARD_TENANT_ID, tenant_id.to_string())
        .header(ap::HEADER_AIGUARD_OWNER_PRINCIPAL, "m321-owner")
        .header(ap::HEADER_AIGUARD_OWNER_DISPLAY_NAME, "M321 Owner")
        .header(ap::HEADER_AIGUARD_WORKSPACE_ID, ws_id.to_string())
        .header(ap::HEADER_AIGUARD_GENERATION, "1")
        .header(ap::HEADER_AIGUARD_AUTH_TS, ts2.to_string())
        .header(ap::HEADER_AIGUARD_NONCE, &nonce2)
        .header(ap::HEADER_AIGUARD_BODY_SHA256, &body_sha2)
        .header(ap::HEADER_AIGUARD_AUTH_SIG, &sig2)
        .body(pub_body)
        .send()
        .await
        .expect("POST PublishArtifactToDam");
    assert_eq!(pub_resp.status().as_u16(), 200);
    let pub_json: crate::suite::PublishArtifactToDamResponse =
        serde_json::from_str(&pub_resp.text().await.expect("pub body")).expect("pub json");
    assert_eq!(pub_json.status, "deep_link_fallback");
    assert_eq!(pub_json.scribe_params.from, "unleash");
    assert_eq!(pub_json.scribe_params.ws, "finance-2026");

    // 4. Signed HMAC v3 POST /api/v1/command/PromoteSkillToAifm validates canonical contract
    let promo_target = "/api/v1/command/PromoteSkillToAifm";
    let promo_body = serde_json::to_vec(&json!({
        "skill_slug": "analyse-conformite-v2",
        "version": "1.2.0",
        "source_app": "unleash",
        "manifest": {
            "name": "Analyse conformité",
            "instructions": "Vérifier les règles RGPD."
        }
    }))
    .expect("serialize promo");
    let (ts3, nonce3, body_sha3, sig3) = sign_aiguard_v3(
        &hmac_key,
        tenant_id,
        ws_id,
        "POST",
        promo_target,
        &promo_body,
    );
    let promo_resp = http
        .post(format!("http://{addr}{promo_target}"))
        .header(http::header::ORIGIN, format!("http://{addr}"))
        .header(crate::CSRF_HEADER_NAME, &csrf_token)
        .header(http::header::CONTENT_TYPE, "application/json")
        .header(ap::HEADER_AIGUARD_AUTH_VERSION, ap::AIGUARD_AUTH_VERSION_V3)
        .header(ap::HEADER_AIGUARD_TENANT_ID, tenant_id.to_string())
        .header(ap::HEADER_AIGUARD_OWNER_PRINCIPAL, "m321-owner")
        .header(ap::HEADER_AIGUARD_OWNER_DISPLAY_NAME, "M321 Owner")
        .header(ap::HEADER_AIGUARD_WORKSPACE_ID, ws_id.to_string())
        .header(ap::HEADER_AIGUARD_GENERATION, "1")
        .header(ap::HEADER_AIGUARD_AUTH_TS, ts3.to_string())
        .header(ap::HEADER_AIGUARD_NONCE, &nonce3)
        .header(ap::HEADER_AIGUARD_BODY_SHA256, &body_sha3)
        .header(ap::HEADER_AIGUARD_AUTH_SIG, &sig3)
        .body(promo_body)
        .send()
        .await
        .expect("POST PromoteSkillToAifm");
    assert_eq!(promo_resp.status().as_u16(), 200);
    let promo_json: crate::suite::PromoteSkillToAifmResponse =
        serde_json::from_str(&promo_resp.text().await.expect("promo body")).expect("promo json");
    assert_eq!(promo_json.contract.skill_slug, "analyse-conformite-v2");
    assert_eq!(promo_json.contract.source_app, "unleash");

    // 5. Rejects unknown extra fields (e.g., client-supplied target URL injection attempt)
    let inject_body = serde_json::to_vec(&json!({
        "dam_workspace_id": "finance-2026",
        "title": "Test",
        "format": "md",
        "content_markdown": "Hello",
        "target_url": "http://169.254.169.254/latest/meta-data"
    }))
    .expect("serialize inject");
    let (ts4, nonce4, body_sha4, sig4) = sign_aiguard_v3(
        &hmac_key,
        tenant_id,
        ws_id,
        "POST",
        pub_target,
        &inject_body,
    );
    let inject_resp = http
        .post(format!("http://{addr}{pub_target}"))
        .header(http::header::ORIGIN, format!("http://{addr}"))
        .header(crate::CSRF_HEADER_NAME, &csrf_token)
        .header(http::header::CONTENT_TYPE, "application/json")
        .header(ap::HEADER_AIGUARD_AUTH_VERSION, ap::AIGUARD_AUTH_VERSION_V3)
        .header(ap::HEADER_AIGUARD_TENANT_ID, tenant_id.to_string())
        .header(ap::HEADER_AIGUARD_OWNER_PRINCIPAL, "m321-owner")
        .header(ap::HEADER_AIGUARD_OWNER_DISPLAY_NAME, "M321 Owner")
        .header(ap::HEADER_AIGUARD_WORKSPACE_ID, ws_id.to_string())
        .header(ap::HEADER_AIGUARD_GENERATION, "1")
        .header(ap::HEADER_AIGUARD_AUTH_TS, ts4.to_string())
        .header(ap::HEADER_AIGUARD_NONCE, &nonce4)
        .header(ap::HEADER_AIGUARD_BODY_SHA256, &body_sha4)
        .header(ap::HEADER_AIGUARD_AUTH_SIG, &sig4)
        .body(inject_body)
        .send()
        .await
        .expect("POST inject");
    assert_eq!(inject_resp.status().as_u16(), 400);

    // 6. W-04: Signed HMAC v3 POST /api/v1/command/SendArtifactToHector returns structured fallback
    let hector_target = "/api/v1/command/SendArtifactToHector";
    let hector_body = serde_json::to_vec(&json!({
        "mission_id": "mission-q4-42",
        "title": "Rapport FinOps Q4",
        "content_markdown": "# Synthèse Q4\nOK.",
        "artifact_kind": "report",
        "workspace": "finance-2026"
    }))
    .expect("serialize hector");
    let (ts5, nonce5, body_sha5, sig5) = sign_aiguard_v3(
        &hmac_key,
        tenant_id,
        ws_id,
        "POST",
        hector_target,
        &hector_body,
    );
    let hector_resp = http
        .post(format!("http://{addr}{hector_target}"))
        .header(http::header::ORIGIN, format!("http://{addr}"))
        .header(crate::CSRF_HEADER_NAME, &csrf_token)
        .header(http::header::CONTENT_TYPE, "application/json")
        .header(ap::HEADER_AIGUARD_AUTH_VERSION, ap::AIGUARD_AUTH_VERSION_V3)
        .header(ap::HEADER_AIGUARD_TENANT_ID, tenant_id.to_string())
        .header(ap::HEADER_AIGUARD_OWNER_PRINCIPAL, "m321-owner")
        .header(ap::HEADER_AIGUARD_OWNER_DISPLAY_NAME, "M321 Owner")
        .header(ap::HEADER_AIGUARD_WORKSPACE_ID, ws_id.to_string())
        .header(ap::HEADER_AIGUARD_GENERATION, "1")
        .header(ap::HEADER_AIGUARD_AUTH_TS, ts5.to_string())
        .header(ap::HEADER_AIGUARD_NONCE, &nonce5)
        .header(ap::HEADER_AIGUARD_BODY_SHA256, &body_sha5)
        .header(ap::HEADER_AIGUARD_AUTH_SIG, &sig5)
        .body(hector_body)
        .send()
        .await
        .expect("POST SendArtifactToHector");
    assert_eq!(hector_resp.status().as_u16(), 200);
    let hector_json: crate::suite::SendArtifactToHectorResponse =
        serde_json::from_str(&hector_resp.text().await.expect("hector body")).expect("hector json");
    assert_eq!(hector_json.status, "deep_link_fallback");
    assert_eq!(hector_json.hector_params.from, "unleash");
    assert_eq!(hector_json.hector_params.action, "attach");
    assert_eq!(hector_json.hector_params.inspect, "mission-q4-42");

    // 7. B-07: POST /api/v1/suite/emergency-revoke fails closed without auth (401), requires MFA Step-Up (428) on browser session, and rejects unverifiable X-AIGuard-Step-Up (401)
    let rev_target = "/api/v1/suite/emergency-revoke";
    let rev_body = serde_json::to_vec(&json!({
        "subject": "m321-owner",
        "confirm_subject": "m321-owner",
        "reason": "Incident de sécurité critique",
        "revocation_receipt_id": "rev-m321-001"
    }))
    .expect("serialize revoke");

    // 7a. Unauthenticated -> 401
    let unauth_rev = http
        .post(format!("http://{addr}{rev_target}"))
        .header(http::header::CONTENT_TYPE, "application/json")
        .body(rev_body.clone())
        .send()
        .await
        .expect("unauth revoke");
    assert_eq!(unauth_rev.status().as_u16(), 401);

    // 7b. Invalid bridge token -> 401 (fail-closed)
    let bad_bridge_rev = http
        .post(format!("http://{addr}{rev_target}"))
        .header(http::header::CONTENT_TYPE, "application/json")
        .header(crate::suite::SUITE_BRIDGE_TOKEN_HEADER, "invalid-token")
        .header(crate::suite::SUITE_ACTOR_SUB_HEADER, "admin-sec")
        .body(rev_body.clone())
        .send()
        .await
        .expect("bad bridge revoke");
    assert_eq!(bad_bridge_rev.status().as_u16(), 401);

    // 7c. Authenticated session without X-AIGuard-Step-Up -> 428 Precondition Required
    let (ts6, nonce6, body_sha6, sig6) =
        sign_aiguard_v3(&hmac_key, tenant_id, ws_id, "POST", rev_target, &rev_body);
    let no_mfa_rev = http
        .post(format!("http://{addr}{rev_target}"))
        .header(http::header::ORIGIN, format!("http://{addr}"))
        .header(crate::CSRF_HEADER_NAME, &csrf_token)
        .header(http::header::CONTENT_TYPE, "application/json")
        .header(ap::HEADER_AIGUARD_AUTH_VERSION, ap::AIGUARD_AUTH_VERSION_V3)
        .header(ap::HEADER_AIGUARD_TENANT_ID, tenant_id.to_string())
        .header(ap::HEADER_AIGUARD_OWNER_PRINCIPAL, "m321-owner")
        .header(ap::HEADER_AIGUARD_OWNER_DISPLAY_NAME, "M321 Owner")
        .header(ap::HEADER_AIGUARD_WORKSPACE_ID, ws_id.to_string())
        .header(ap::HEADER_AIGUARD_GENERATION, "1")
        .header(ap::HEADER_AIGUARD_AUTH_TS, ts6.to_string())
        .header(ap::HEADER_AIGUARD_NONCE, &nonce6)
        .header(ap::HEADER_AIGUARD_BODY_SHA256, &body_sha6)
        .header(ap::HEADER_AIGUARD_AUTH_SIG, &sig6)
        .body(rev_body.clone())
        .send()
        .await
        .expect("no mfa revoke");
    assert_eq!(no_mfa_rev.status().as_u16(), 428);

    // 7d. Authenticated session with a non-empty but unverifiable X-AIGuard-Step-Up -> 401
    let (ts7, nonce7, body_sha7, sig7) =
        sign_aiguard_v3(&hmac_key, tenant_id, ws_id, "POST", rev_target, &rev_body);
    let dummy_rev = http
        .post(format!("http://{addr}{rev_target}"))
        .header(http::header::ORIGIN, format!("http://{addr}"))
        .header(crate::CSRF_HEADER_NAME, &csrf_token)
        .header(crate::suite::MFA_STEP_UP_HEADER, "loa2-verified-token")
        .header(http::header::CONTENT_TYPE, "application/json")
        .header(ap::HEADER_AIGUARD_AUTH_VERSION, ap::AIGUARD_AUTH_VERSION_V3)
        .header(ap::HEADER_AIGUARD_TENANT_ID, tenant_id.to_string())
        .header(ap::HEADER_AIGUARD_OWNER_PRINCIPAL, "m321-owner")
        .header(ap::HEADER_AIGUARD_OWNER_DISPLAY_NAME, "M321 Owner")
        .header(ap::HEADER_AIGUARD_WORKSPACE_ID, ws_id.to_string())
        .header(ap::HEADER_AIGUARD_GENERATION, "1")
        .header(ap::HEADER_AIGUARD_AUTH_TS, ts7.to_string())
        .header(ap::HEADER_AIGUARD_NONCE, &nonce7)
        .header(ap::HEADER_AIGUARD_BODY_SHA256, &body_sha7)
        .header(ap::HEADER_AIGUARD_AUTH_SIG, &sig7)
        .body(rev_body)
        .send()
        .await
        .expect("dummy revoke");
    assert_eq!(dummy_rev.status().as_u16(), 401);

    // 8. R-02: POST /api/v1/suite/workspaces/provision (401 unauth / bad bridge, 201 created, 200 already_exists idempotent)
    let prov_target = "/api/v1/suite/workspaces/provision";
    let prov_body = serde_json::to_vec(&json!({
        "slug": "finops-eu",
        "display_name": "FinOps Europe",
        "idp_group": "ovpt-finops",
        "security_profile": "strict",
        "apps": ["unleash", "dam", "aifm"],
        "idempotency_key": "idem-m321-001"
    }))
    .expect("serialize provision");

    let unauth_prov = http
        .post(format!("http://{addr}{prov_target}"))
        .header(http::header::CONTENT_TYPE, "application/json")
        .body(prov_body.clone())
        .send()
        .await
        .expect("unauth prov");
    assert_eq!(unauth_prov.status().as_u16(), 401);

    let bad_bridge_prov = http
        .post(format!("http://{addr}{prov_target}"))
        .header(http::header::CONTENT_TYPE, "application/json")
        .header(crate::suite::SUITE_BRIDGE_TOKEN_HEADER, "invalid-token")
        .header(crate::suite::SUITE_ACTOR_SUB_HEADER, "admin-sec")
        .body(prov_body.clone())
        .send()
        .await
        .expect("bad bridge prov");
    assert_eq!(bad_bridge_prov.status().as_u16(), 401);

    // 8a. First call creates workspace -> 201 Created
    let (ts8, nonce8, body_sha8, sig8) =
        sign_aiguard_v3(&hmac_key, tenant_id, ws_id, "POST", prov_target, &prov_body);
    let prov_created = http
        .post(format!("http://{addr}{prov_target}"))
        .header(http::header::ORIGIN, format!("http://{addr}"))
        .header(crate::CSRF_HEADER_NAME, &csrf_token)
        .header(http::header::CONTENT_TYPE, "application/json")
        .header(ap::HEADER_AIGUARD_AUTH_VERSION, ap::AIGUARD_AUTH_VERSION_V3)
        .header(ap::HEADER_AIGUARD_TENANT_ID, tenant_id.to_string())
        .header(ap::HEADER_AIGUARD_OWNER_PRINCIPAL, "m321-owner")
        .header(ap::HEADER_AIGUARD_OWNER_DISPLAY_NAME, "M321 Owner")
        .header(ap::HEADER_AIGUARD_WORKSPACE_ID, ws_id.to_string())
        .header(ap::HEADER_AIGUARD_GENERATION, "1")
        .header(ap::HEADER_AIGUARD_AUTH_TS, ts8.to_string())
        .header(ap::HEADER_AIGUARD_NONCE, &nonce8)
        .header(ap::HEADER_AIGUARD_BODY_SHA256, &body_sha8)
        .header(ap::HEADER_AIGUARD_AUTH_SIG, &sig8)
        .body(prov_body.clone())
        .send()
        .await
        .expect("prov created");
    assert_eq!(prov_created.status().as_u16(), 201);
    let prov_json_1: crate::suite::SuiteProvisionWorkspaceResponse =
        serde_json::from_str(&prov_created.text().await.expect("prov body 1")).expect("prov json");
    assert_eq!(prov_json_1.app, "unleash");
    assert_eq!(prov_json_1.status, "created");
    assert_eq!(prov_json_1.slug, "finops-eu");
    assert_eq!(prov_json_1.idempotency_key, "idem-m321-001");

    // 8b. Second call for same slug -> 200 OK already_exists (idempotent)
    let (ts9, nonce9, body_sha9, sig9) =
        sign_aiguard_v3(&hmac_key, tenant_id, ws_id, "POST", prov_target, &prov_body);
    let prov_existing = http
        .post(format!("http://{addr}{prov_target}"))
        .header(http::header::ORIGIN, format!("http://{addr}"))
        .header(crate::CSRF_HEADER_NAME, &csrf_token)
        .header(http::header::CONTENT_TYPE, "application/json")
        .header(ap::HEADER_AIGUARD_AUTH_VERSION, ap::AIGUARD_AUTH_VERSION_V3)
        .header(ap::HEADER_AIGUARD_TENANT_ID, tenant_id.to_string())
        .header(ap::HEADER_AIGUARD_OWNER_PRINCIPAL, "m321-owner")
        .header(ap::HEADER_AIGUARD_OWNER_DISPLAY_NAME, "M321 Owner")
        .header(ap::HEADER_AIGUARD_WORKSPACE_ID, ws_id.to_string())
        .header(ap::HEADER_AIGUARD_GENERATION, "1")
        .header(ap::HEADER_AIGUARD_AUTH_TS, ts9.to_string())
        .header(ap::HEADER_AIGUARD_NONCE, &nonce9)
        .header(ap::HEADER_AIGUARD_BODY_SHA256, &body_sha9)
        .header(ap::HEADER_AIGUARD_AUTH_SIG, &sig9)
        .body(prov_body)
        .send()
        .await
        .expect("prov existing");
    assert_eq!(prov_existing.status().as_u16(), 200);
    let prov_json_2: crate::suite::SuiteProvisionWorkspaceResponse =
        serde_json::from_str(&prov_existing.text().await.expect("prov body 2")).expect("prov json");
    assert_eq!(prov_json_2.status, "already_exists");
    assert_eq!(prov_json_2.slug, "finops-eu");

    let _ = stop_tx.send(());
    let _ = handle.await;
}

fn extract_cookie_pair(resp: &reqwest::Response, name: &str) -> Option<String> {
    resp.headers()
        .get_all(http::header::SET_COOKIE)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .find_map(|raw| {
            let first = raw.split(';').next()?.trim();
            first
                .strip_prefix(&format!("{name}="))
                .map(|tok| format!("{name}={tok}"))
        })
}

async fn start_local_none_server(
    prefix: &str,
    options: WebServerOptions,
) -> (
    tempfile::TempDir,
    SocketAddr,
    String,
    Arc<WebAppState>,
    tokio::sync::oneshot::Sender<()>,
    tokio::task::JoinHandle<()>,
) {
    let dir = tempfile::Builder::new()
        .prefix(prefix)
        .tempdir()
        .expect("tempdir");
    let dist = dir.path().join("dist");
    std::fs::create_dir_all(&dist).expect("mkdir dist");
    std::fs::write(dist.join("index.html"), "<!doctype html><html></html>").expect("index");
    let cfg = WebConfig {
        listen_addr: "127.0.0.1:0".parse().expect("addr"),
        auth_mode: AuthMode::None,
        dist_dir: Some(dist),
        ..WebConfig::default()
    };
    let client_cfg = ClientConfig::new(dir.path().join("daemon.sock"), ClientKind::Gui, "1.0.0");
    let server = WebServer::bind(cfg, client_cfg, options)
        .await
        .expect("bind");
    let addr = server.local_addr();
    let launch_token = server
        .initial_launch_token()
        .expect("launch token")
        .as_str()
        .to_owned();
    let state = server.control().state;
    let (stop_tx, stop_rx) = tokio::sync::oneshot::channel::<()>();
    let handle = tokio::spawn(async move {
        let _ = server
            .serve_until(async {
                let _ = stop_rx.await;
            })
            .await;
    });
    (dir, addr, launch_token, state, stop_tx, handle)
}

/// Session callers cannot treat a dummy `X-AIGuard-Step-Up` as MFA proof, and
/// cannot revoke another subject's sessions.
#[tokio::test]
async fn emergency_revoke_rejects_dummy_step_up_and_cross_subject() {
    let (_dir, addr, launch_token, state, stop_tx, handle) =
        start_local_none_server("m321-emergency-revoke-repro", WebServerOptions::default()).await;
    let victim = state
        .sessions
        .create_or_rotate(None, String::from("oidc:victim-operator"), None)
        .expect("victim session");
    let victim_token = victim.created.cookie_token.as_str().to_owned();
    let http = reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .expect("http client");

    let status_resp = http
        .get(format!("http://{addr}/api/v1/auth/status"))
        .header(
            http::header::AUTHORIZATION,
            format!("Bearer {launch_token}"),
        )
        .send()
        .await
        .expect("auth status");
    let cookie = extract_cookie_pair(&status_resp, crate::LOCAL_SESSION_COOKIE_NAME)
        .expect("attacker session cookie");
    let status_json: serde_json::Value =
        serde_json::from_str(&status_resp.text().await.expect("status body")).expect("status json");
    let csrf = status_json["csrf_token"].as_str().expect("csrf").to_owned();

    let rev_body = serde_json::to_vec(&json!({
        "subject": "victim-operator",
        "confirm_subject": "victim-operator",
        "reason": "Incident de sécurité critique",
        "revocation_receipt_id": "rev-repro-001"
    }))
    .expect("serialize revoke");
    let rev_resp = http
        .post(format!("http://{addr}/api/v1/suite/emergency-revoke"))
        .header(http::header::ORIGIN, format!("http://{addr}"))
        .header(http::header::COOKIE, &cookie)
        .header(crate::CSRF_HEADER_NAME, &csrf)
        .header(crate::suite::MFA_STEP_UP_HEADER, "dummy-not-mfa")
        .header(http::header::CONTENT_TYPE, "application/json")
        .body(rev_body)
        .send()
        .await
        .expect("dummy step-up revoke");

    let status = rev_resp.status().as_u16();
    let victim_still_active = state.sessions.get_and_touch(&victim_token).is_some();
    let _ = stop_tx.send(());
    let _ = handle.await;

    assert_eq!(status, 401);
    assert!(victim_still_active);
}

/// Valid `OVPT_SUITE_BRIDGE_TOKEN` (`X-OVPT-Suite-Bridge-Token` + `X-OVPT-Actor-Sub`)
/// authorizes cross-subject emergency revocation (`200`) and invalidates victim sessions.
#[tokio::test]
async fn emergency_revoke_succeeds_with_valid_suite_bridge_token() {
    let bridge_secret = "m343-valid-suite-bridge-token-test"; // gitleaks:allow
    let opts = WebServerOptions {
        suite_bridge_token: Some(Zeroizing::new(String::from(bridge_secret))),
        ..WebServerOptions::default()
    };
    let (_dir, addr, _launch_token, state, stop_tx, handle) =
        start_local_none_server("m321-emergency-revoke-bridge", opts).await;
    let victim = state
        .sessions
        .create_or_rotate(None, String::from("oidc:victim-operator"), None)
        .expect("victim session");
    let victim_token = victim.created.cookie_token.as_str().to_owned();
    assert!(state.sessions.get_and_touch(&victim_token).is_some());

    let http = reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .expect("http client");
    let rev_body = serde_json::to_vec(&json!({
        "subject": "victim-operator",
        "confirm_subject": "victim-operator",
        "reason": "Compromission de poste confirmée par SOC",
        "revocation_receipt_id": "rev-bridge-200"
    }))
    .expect("serialize revoke");
    let rev_resp = http
        .post(format!("http://{addr}/api/v1/suite/emergency-revoke"))
        .header(http::header::ORIGIN, format!("http://{addr}"))
        .header(http::header::CONTENT_TYPE, "application/json")
        .header(crate::suite::SUITE_BRIDGE_TOKEN_HEADER, bridge_secret)
        .header(crate::suite::SUITE_ACTOR_SUB_HEADER, "aiguard-sec-admin")
        .body(rev_body)
        .send()
        .await
        .expect("valid bridge revoke");

    assert_eq!(rev_resp.status().as_u16(), 200);
    let rev_json: crate::suite::SuiteEmergencyRevokeResponse =
        serde_json::from_str(&rev_resp.text().await.expect("body")).expect("json");
    assert_eq!(rev_json.status, "revoked");
    assert_eq!(rev_json.subject, "victim-operator");
    assert_eq!(rev_json.actor_sub, "aiguard-sec-admin");
    assert_eq!(rev_json.sessions_revoked, 1);
    assert_eq!(rev_json.revocation_receipt_id, "rev-bridge-200");
    assert!(
        state.sessions.get_and_touch(&victim_token).is_none(),
        "victim session must be revoked after valid bridge emergency-revoke"
    );

    let _ = stop_tx.send(());
    let _ = handle.await;
}

/// `PersistentConfinedUi` dedicated single-workspace pods keep access to instance admin
/// commands (`SetSettings` user/default) and catalog queries (`#120` & `#123` exemptions).
#[tokio::test]
async fn persistent_confined_ui_is_exempt_from_multi_tenant_instance_admin_block() {
    let dir = tempfile::Builder::new()
        .prefix("m343-confined-exempt")
        .tempdir()
        .expect("tempdir");
    let hmac_key = [0x55u8; 32];
    let key_file = dir.path().join("aiguard.key");
    std::fs::write(&key_file, hex::encode(hmac_key)).expect("write key");
    std::fs::set_permissions(&key_file, std::fs::Permissions::from_mode(0o600)).expect("chmod");
    let tenant_id = uuid::Uuid::new_v4();
    let ws_id = uuid::Uuid::new_v4();
    let cfg = WebConfig {
        listen_addr: "127.0.0.1:0".parse().expect("addr"),
        auth_mode: AuthMode::PersistentConfinedUi,
        auth: crate::config::WebAuthConfig {
            persistent_confined_ui: Some(crate::config::PersistentConfinedUiConfig {
                workspace_id: ws_id,
                tenant_id,
                owner_principal_id: String::from("confined-owner"),
                proxy_auth_key_file: key_file,
                workspace_label: Some(String::from("Atelier Confiné")),
                return_url: None,
                model_profile_id: None,
                c14_relay_configured: false,
                allow_local_api_keys: true,
                max_clock_skew_secs: 60,
                expected_generation: Some(1),
                data_workspace_id: None,
                data_workspace_slug: Some(String::from("ws-confined")),
                data_workspace_label: Some(String::from("WS Confiné")),
                allow_public_workspace_read: false,
            }),
            ..crate::config::WebAuthConfig::default()
        },
        ..WebConfig::default()
    };
    let client_cfg = ClientConfig::new(dir.path().join("missing.sock"), ClientKind::Gui, "1.0.0");
    let server = WebServer::bind(cfg, client_cfg, WebServerOptions::default())
        .await
        .expect("bind");
    let state = server.control().state;
    assert!(is_dedicated_confined_workspace(&state));
    assert!(is_workspace_global_query(
        &state,
        OperationName::ListProviderProfiles
    ));
    assert!(is_workspace_global_command(
        &state,
        OperationName::SetSettings
    ));
    let mut cmd = GuiCommandInput {
        command_id: uuid::Uuid::new_v4().into(),
        aggregate_id: uuid::Uuid::nil(),
        project_id: None,
        expected_revision: 0,
        payload: serde_json::Map::new(),
    };
    assert!(
        authorize_command_workspace(
            &state,
            "ws-confined",
            OperationName::SetSettings,
            &mut cmd,
            "aiguard:confined-owner",
        )
        .await
        .is_ok(),
        "PersistentConfinedUi must allow SetSettings without multi-tenant 403"
    );
}

#[tokio::test]
async fn m338_unl_028_suite_bridge_propagates_upstream_409_conflict_without_fallback() {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind mock suite bridge");
    let addr = listener.local_addr().expect("local addr");
    let server = tokio::spawn(async move {
        for status_body in [
            (
                "409 Conflict",
                r#"{"detail":"Conflit de version cible : rechargement requis."}"#,
            ),
            (
                "503 Service Unavailable",
                r#"{"detail":"temporarily down"}"#,
            ),
        ] {
            let Ok((mut stream, _)) = listener.accept().await else {
                break;
            };
            let mut buf = [0_u8; 4096];
            let _ = stream.read(&mut buf).await;
            let resp = format!(
                "HTTP/1.1 {}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                status_body.0,
                status_body.1.len(),
                status_body.1
            );
            let _ = stream.write_all(resp.as_bytes()).await;
            let _ = stream.shutdown().await;
        }
    });

    let url = reqwest::Url::parse(&format!("http://{addr}/v1/workspaces/ws/artifacts/ingest"))
        .expect("valid loopback url");
    let conflict = super::post_suite_bridge_to_url(
        url.clone(),
        "test-bridge-token",
        b"{}".to_vec(),
        "m338-owner",
        "corr-409",
    )
    .await
    .expect_err("HTTP 409 from upstream must return Err(HttpApiError::conflict), never Ok(None)");
    assert_eq!(conflict.status, StatusCode::CONFLICT);
    assert!(
        conflict
            .payload
            .message
            .contains("Conflit de version cible"),
        "detail={}",
        conflict.payload.message
    );

    // Control: upstream 503 still falls back cleanly to Ok(None) (structured deep_link_fallback).
    let unavailable = super::post_suite_bridge_to_url(
        url,
        "test-bridge-token",
        b"{}".to_vec(),
        "m338-owner",
        "corr-503",
    )
    .await
    .expect("HTTP 503 falls back cleanly");
    assert!(unavailable.is_none());

    let _ = server.await;
}
