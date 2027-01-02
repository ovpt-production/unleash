// SPDX-License-Identifier: Apache-2.0
//! Tests d'intégration du relais HTTPS Standby → Leader pour les appels S2S `ai-guard`
//! (`X-OVPT-Suite-Bridge-Token` + `X-OVPT-Actor-Sub`, `#128` + correctif en-têtes `crate::suite`).

#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing
)]

mod common;

use std::os::unix::fs::PermissionsExt as _;

use serde_json::json;
use unleash_domain::StreamId;
use unleash_testkit::local_test_dir;
use unleash_web::suite::{
    SUITE_ACTOR_SUB_HEADER, SUITE_BRIDGE_TOKEN_HEADER, SuiteEmergencyRevokeResponse,
    SuitePendingSummary,
};
use unleash_web::{AuthMode, WebConfig, WebServerOptions, WebTlsConfig};
use zeroize::Zeroizing;

use common::{FixtureDaemon, RunningWebServer, TestPki};

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn standby_relays_aiguard_s2s_suite_bridge_calls_over_https_to_leader() {
    let pki = TestPki::generate();
    let ca_pem = std::fs::read(&pki.ca_cert_path).expect("read ca");
    let key_dir = local_test_dir("ha-relay-s2s-key").expect("key dir");
    let key_file = key_dir.path().join("session.key");
    std::fs::write(
        &key_file,
        "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef\n",
    )
    .expect("write key");
    std::fs::set_permissions(&key_file, std::fs::Permissions::from_mode(0o600)).expect("chmod");
    let bridge_secret = "m343-ha-s2s-bridge-secret"; // gitleaks:allow

    let leader_daemon = FixtureDaemon::start(StreamId::from_u128(0x2800_0001));
    let standby_daemon = FixtureDaemon::start(StreamId::from_u128(0x2800_0002));

    let make_cfg = || WebConfig {
        listen_addr: "127.0.0.1:0".parse().expect("addr"),
        auth_mode: AuthMode::None,
        tls: Some(WebTlsConfig {
            cert_file: pki.server_cert_path.clone(),
            key_file: pki.server_key_path.clone(),
        }),
        session_signing_key_file: Some(key_file.clone()),
        ..WebConfig::default()
    };
    let make_opts = || WebServerOptions {
        ha_relay_ca_pem: Some(ca_pem.clone()),
        suite_bridge_token: Some(Zeroizing::new(String::from(bridge_secret))),
        ..WebServerOptions::default()
    };

    let leader =
        RunningWebServer::start(make_cfg(), leader_daemon.client_config(), make_opts()).await;
    let leader_url = format!("https://{}", leader.addr);
    standby_daemon
        .state
        .lock()
        .expect("lock")
        .ha_status_override = Some(json!({
        "ha_mode": "active_lease",
        "ha_role": "standby",
        "ha_leader_id": "leader-pod-0",
        "ha_leader_web_url": leader_url,
        "ha_leader_healthy": true,
    }));
    let standby =
        RunningWebServer::start(make_cfg(), standby_daemon.client_config(), make_opts()).await;
    let standby_url = format!("https://{}", standby.addr);
    let client = pki.https_client();

    // 1. GET /api/v1/suite/pending-summary via Standby with real S2S headers -> 200 from Leader.
    let summary_resp = client
        .get(format!("{standby_url}/api/v1/suite/pending-summary"))
        .header(SUITE_BRIDGE_TOKEN_HEADER, bridge_secret)
        .header(SUITE_ACTOR_SUB_HEADER, "aiguard-sec-admin")
        .send()
        .await
        .expect("standby s2s pending-summary");
    assert_eq!(summary_resp.status().as_u16(), 200);
    let summary: SuitePendingSummary =
        serde_json::from_str(&summary_resp.text().await.expect("body")).expect("json");
    assert_eq!(summary.app, "unleash");

    // 2. POST /api/v1/suite/emergency-revoke via Standby with real S2S headers -> 200 from Leader.
    let rev_body = serde_json::to_vec(&json!({
        "subject": "compromised-user",
        "confirm_subject": "compromised-user",
        "reason": "Compromission confirmée via relais Standby->Leader",
        "revocation_receipt_id": "rev-ha-s2s-001"
    }))
    .expect("serialize");
    let rev_resp = client
        .post(format!("{standby_url}/api/v1/suite/emergency-revoke"))
        .header("origin", &standby_url)
        .header("content-type", "application/json")
        .header(SUITE_BRIDGE_TOKEN_HEADER, bridge_secret)
        .header(SUITE_ACTOR_SUB_HEADER, "aiguard-sec-admin")
        .body(rev_body)
        .send()
        .await
        .expect("standby s2s emergency-revoke");
    assert_eq!(rev_resp.status().as_u16(), 200);
    let rev_json: SuiteEmergencyRevokeResponse =
        serde_json::from_str(&rev_resp.text().await.expect("rev body")).expect("rev json");
    assert_eq!(rev_json.status, "revoked");
    assert_eq!(rev_json.actor_sub, "aiguard-sec-admin");
    assert_eq!(rev_json.revocation_receipt_id, "rev-ha-s2s-001");

    // 3. Verify Standby actually relayed the queries to Leader (Leader daemon saw ListMissions/ListAlerts).
    let leader_queries = leader_daemon
        .state
        .lock()
        .expect("lock")
        .received_queries
        .clone();
    assert!(leader_queries.iter().any(|q| q == "ListMissions"));

    standby.shutdown().await;
    leader.shutdown().await;
}
