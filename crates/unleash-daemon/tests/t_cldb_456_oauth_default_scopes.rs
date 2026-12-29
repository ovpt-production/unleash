// SPDX-License-Identifier: Apache-2.0
//! CLDB-456 : `ConnectAccount` OAuth PKCE sans `requested_scopes` doit appliquer les scopes
//! minimaux par fournisseur (`drive.readonly` / `Files.Read`) tout en refusant un scope vide.
#![allow(clippy::too_many_lines)]
#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    reason = "Tests daemon CLDB-456"
)]

use std::os::unix::fs::PermissionsExt;
use std::sync::Arc;

use serde_json::json;
use unleash_client::{ClientConfig, ClientError, UnleashClient};
use unleash_connectors::{EndpointSecurityPolicy, HttpTimeouts};
use unleash_daemon::{
    ConnectorOAuthClientConfig, ConnectorRuntimeConfig, DaemonConfig, DaemonStartOutcome,
    UnleashDaemon,
};
use unleash_domain::{CommandId, RequestId, Revision};
use unleash_protocol::dto::{AccountConnectionProjection, AccountConnectionState};
use unleash_protocol::{
    ClientKind, CommandEnvelope, ErrorCode, ProtocolVersion, QueryEnvelope, ReasonCode,
    ReceiptState,
};
use uuid::Uuid;

fn test_oauth_client(client_id: &str, prefix: &str) -> ConnectorOAuthClientConfig {
    ConnectorOAuthClientConfig {
        client_id: client_id.to_owned(),
        public_client_credential: None,
        authorization_endpoint: format!("http://127.0.0.1:1/{prefix}/authorize"),
        token_endpoint: format!("http://127.0.0.1:1/{prefix}/token"),
        jwks_endpoint: Some(format!("http://127.0.0.1:1/{prefix}/jwks")),
        static_jwks: None,
        userinfo_endpoint: Some(format!("http://127.0.0.1:1/{prefix}/userinfo")),
        api_base_url: format!("http://127.0.0.1:1/{prefix}/api"),
        expected_issuer: None,
        security_policy: EndpointSecurityPolicy::LoopbackHttpForTest,
        timeouts: HttpTimeouts::default(),
    }
}

#[tokio::test]
async fn cldb_456_pkce_defaults_minimal_scopes_and_rejects_blank_entry() {
    let data = tempfile::Builder::new()
        .prefix("d")
        .rand_bytes(3)
        .tempdir()
        .unwrap();
    let rdv = tempfile::Builder::new()
        .prefix("r")
        .rand_bytes(3)
        .tempdir()
        .unwrap();
    std::fs::set_permissions(rdv.path(), std::fs::Permissions::from_mode(0o700)).unwrap();

    let cfg = DaemonConfig {
        data_root: Some(data.path().to_path_buf()),
        rendezvous_dir: Some(rdv.path().to_path_buf()),
        connector_runtime: Arc::new(ConnectorRuntimeConfig {
            official_google: Some(test_oauth_client("cldb456-google", "google")),
            official_microsoft: Some(test_oauth_client("cldb456-ms", "ms")),
            ..ConnectorRuntimeConfig::default()
        }),
        ..DaemonConfig::default()
    };
    let DaemonStartOutcome::Started(handle) = UnleashDaemon::start(cfg).await.unwrap() else {
        panic!("daemon attendu démarré");
    };
    let mut cli = UnleashClient::connect(ClientConfig::new(
        handle.socket_path().to_path_buf(),
        ClientKind::Cli,
        "t_cldb_456",
    ))
    .await
    .unwrap();

    let g_agg = Uuid::from_u128(0x4560_0001);
    let g_cmd = CommandEnvelope {
        protocol_version: ProtocolVersion,
        request_id: RequestId::from_u128(0x4561_0001),
        command_id: CommandId::from_u128(0x4561_0001),
        authority_generation: cli.hello().authority_generation,
        actor_ref: None,
        project_id: None,
        aggregate_id: g_agg,
        expected_revision: Revision::INITIAL,
        command_type: "ConnectAccount".to_owned(),
        payload: serde_json::from_value(json!({
            "provider": "google_drive",
            "auth_mode": "oauth_pkce",
            "client_profile": "ovpt_official",
            "pkce": true
        }))
        .unwrap(),
    };
    let g_rec = cli.send_command(&g_cmd).await.expect(
        "CLDB-456: ConnectAccount google_drive sans requested_scopes doit réussir avec le scope minimal par défaut",
    );
    assert_eq!(g_rec.state, ReceiptState::Completed);

    let g_conn: AccountConnectionProjection = serde_json::from_value(
        cli.query(&QueryEnvelope {
            protocol_version: ProtocolVersion,
            request_id: RequestId::from_u128(0x4561_0002),
            project_id: None,
            query_type: "GetAccountConnection".to_owned(),
            payload: serde_json::from_value(json!({ "connection_id": format!("conn-{g_agg}") }))
                .unwrap(),
        })
        .await
        .unwrap()
        .result,
    )
    .unwrap();
    assert_eq!(g_conn.state, AccountConnectionState::UserActionRequired);
    let g_url = g_conn
        .consent_url
        .as_deref()
        .expect("consent_url Google attendue");
    assert!(
        g_url.contains("drive.readonly") && g_url.contains("openid"),
        "CLDB-456: consent_url Google doit inclure drive.readonly et openid : {g_url}"
    );

    let m_agg = Uuid::from_u128(0x4560_0002);
    let m_cmd = CommandEnvelope {
        protocol_version: ProtocolVersion,
        request_id: RequestId::from_u128(0x4561_0003),
        command_id: CommandId::from_u128(0x4561_0003),
        authority_generation: cli.hello().authority_generation,
        actor_ref: None,
        project_id: None,
        aggregate_id: m_agg,
        expected_revision: Revision::INITIAL,
        command_type: "ConnectAccount".to_owned(),
        payload: serde_json::from_value(json!({
            "provider": "microsoft_graph",
            "auth_mode": "oauth_pkce",
            "client_profile": "ovpt_official",
            "pkce": true
        }))
        .unwrap(),
    };
    let m_rec = cli.send_command(&m_cmd).await.expect(
        "CLDB-456: ConnectAccount microsoft_graph sans requested_scopes doit réussir avec Files.Read",
    );
    assert_eq!(m_rec.state, ReceiptState::Completed);

    let m_conn: AccountConnectionProjection = serde_json::from_value(
        cli.query(&QueryEnvelope {
            protocol_version: ProtocolVersion,
            request_id: RequestId::from_u128(0x4561_0004),
            project_id: None,
            query_type: "GetAccountConnection".to_owned(),
            payload: serde_json::from_value(json!({ "connection_id": format!("conn-{m_agg}") }))
                .unwrap(),
        })
        .await
        .unwrap()
        .result,
    )
    .unwrap();
    let m_url = m_conn
        .consent_url
        .as_deref()
        .expect("consent_url OneDrive attendue");
    assert!(
        m_url.contains("Files.Read") && m_url.contains("offline_access"),
        "CLDB-456: consent_url OneDrive doit inclure Files.Read et offline_access : {m_url}"
    );

    let bad_cmd = CommandEnvelope {
        protocol_version: ProtocolVersion,
        request_id: RequestId::from_u128(0x4561_0005),
        command_id: CommandId::from_u128(0x4561_0005),
        authority_generation: cli.hello().authority_generation,
        actor_ref: None,
        project_id: None,
        aggregate_id: Uuid::from_u128(0x4560_0003),
        expected_revision: Revision::INITIAL,
        command_type: "ConnectAccount".to_owned(),
        payload: serde_json::from_value(json!({
            "provider": "google_drive",
            "auth_mode": "oauth_pkce",
            "client_profile": "ovpt_official",
            "pkce": true,
            "requested_scopes": ["  "]
        }))
        .unwrap(),
    };
    match cli.send_command(&bad_cmd).await {
        Err(ClientError::Remote(err)) => {
            assert_eq!(err.code, ErrorCode::InvalidArgument);
            assert_eq!(err.reason_code, Some(ReasonCode::InvalidRuleParameters));
        }
        other => panic!(
            "CLDB-456: un scope vide dans une liste explicite doit rester refusé, reçu {other:?}"
        ),
    }

    drop(cli);
    handle.shutdown_graceful("CLDB-456 done").await.unwrap();
}
