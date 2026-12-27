// SPDX-License-Identifier: Apache-2.0
//! CLDB-627 : `SetSettings` doit permettre de configurer des clients OAuth `bring_your_own`
//! (`google_drive` et `onedrive`, sans jamais accepter de secret) afin que `ConnectAccount`
//! en mode `bring_your_own` produise une URL de consentement avec le `client_id` configuré.

#![expect(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    reason = "Tests d'intégration IPC CLDB-627 sur UnleashDaemon"
)]

use std::os::unix::fs::PermissionsExt as _;

use serde_json::{Value, json};
use unleash_client::{ClientConfig, ClientError, UnleashClient};
use unleash_daemon::{DaemonConfig, DaemonStartOutcome, UnleashDaemon};
use unleash_domain::{CommandId, RequestId, Revision};
use unleash_protocol::dto::AccountConnectionProjection;
use unleash_protocol::{ClientKind, CommandEnvelope, ErrorCode, ProtocolVersion, QueryEnvelope};
use uuid::Uuid;

fn cmd(
    id: u128,
    auth: unleash_domain::AuthorityGeneration,
    cmd_type: &str,
    aggregate_id: Uuid,
    expected_revision: Revision,
    payload: Value,
) -> CommandEnvelope {
    CommandEnvelope {
        protocol_version: ProtocolVersion,
        request_id: RequestId::from_u128(id),
        command_id: CommandId::from_u128(id),
        authority_generation: auth,
        actor_ref: None,
        project_id: None,
        aggregate_id,
        expected_revision,
        command_type: cmd_type.to_owned(),
        payload: payload.as_object().cloned().expect("object payload"),
    }
}

fn query(id: u128, query_type: &str, payload: Value) -> QueryEnvelope {
    QueryEnvelope {
        protocol_version: ProtocolVersion,
        request_id: RequestId::from_u128(id),
        query_type: query_type.to_owned(),
        project_id: None,
        payload: payload.as_object().cloned().expect("object payload"),
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn cldb_627_set_settings_configure_clients_byo_oauth_google_et_onedrive() {
    let rdv = tempfile::Builder::new()
        .prefix("u")
        .rand_bytes(3)
        .tempdir()
        .expect("rdv");
    std::fs::set_permissions(rdv.path(), std::fs::Permissions::from_mode(0o700)).expect("chmod");
    let data = tempfile::tempdir().expect("data");

    let cfg = DaemonConfig {
        data_root: Some(data.path().to_path_buf()),
        rendezvous_dir: Some(rdv.path().to_path_buf()),
        ..DaemonConfig::default()
    };
    let DaemonStartOutcome::Started(handle) = UnleashDaemon::start(cfg).await.expect("start")
    else {
        panic!("daemon attendu démarré");
    };
    let mut client = UnleashClient::connect(ClientConfig::new(
        handle.socket_path().to_path_buf(),
        ClientKind::Cli,
        "cldb-627",
    ))
    .await
    .expect("connect");
    let auth = client.hello().authority_generation;

    // 1. Configurer deux clients BYO (Google Drive + OneDrive) via SetSettings (user/default).
    let set_cmd = cmd(
        0x6270_0001,
        auth,
        "SetSettings",
        auth.as_uuid(),
        Revision::INITIAL,
        json!({
            "scope_kind": "user",
            "scope_id": "default",
            "patch": {
                "connector_oauth_clients": [
                    {
                        "provider": "google_drive",
                        "profile_ref": "byo-corp-google",
                        "client_id": "cldb627-google-client-id"
                    },
                    {
                        "provider": "onedrive",
                        "profile_ref": "byo-corp-ms",
                        "client_id": "cldb627-ms-client-id"
                    }
                ]
            }
        }),
    );
    let set_res = client.send_command(&set_cmd).await;
    assert!(
        set_res.is_ok(),
        "CLDB-627 : SetSettings doit accepter connector_oauth_clients pour configurer BYO OAuth (obtenu: {set_res:?})"
    );

    // 2. ConnectAccount bring_your_own Google Drive doit produire une URL de consentement avec le client_id configuré.
    let g_conn_id = Uuid::from_u128(0x6271_0001);
    let connect_google = cmd(
        0x6270_0002,
        auth,
        "ConnectAccount",
        g_conn_id,
        Revision::INITIAL,
        json!({
            "provider": "google_drive",
            "auth_mode": "oauth_pkce",
            "client_profile": "bring_your_own",
            "profile_ref": "byo-corp-google",
            "pkce": true,
            "requested_scopes": [
                "openid",
                "https://www.googleapis.com/auth/drive.readonly"
            ]
        }),
    );
    let g_res = client.send_command(&connect_google).await;
    assert!(
        g_res.is_ok(),
        "CLDB-627 : ConnectAccount bring_your_own Google Drive doit réussir après SetSettings (obtenu: {g_res:?})"
    );
    let g_proj_resp = client
        .query(&query(
            0x6272_0001,
            "GetAccountConnection",
            json!({ "connection_id": format!("conn-{g_conn_id}") }),
        ))
        .await
        .expect("GetAccountConnection google");
    let g_proj: AccountConnectionProjection =
        serde_json::from_value(g_proj_resp.result).expect("decode google conn");
    let g_url = g_proj.consent_url.as_deref().unwrap_or("");
    assert!(
        g_url.contains("client_id=cldb627-google-client-id"),
        "CLDB-627 : consent_url Google doit contenir client_id=cldb627-google-client-id (obtenu: {g_url})"
    );

    // 3. ConnectAccount bring_your_own OneDrive doit aussi résoudre le client_id configuré.
    let ms_conn_id = Uuid::from_u128(0x6271_0002);
    let connect_ms = cmd(
        0x6270_0003,
        auth,
        "ConnectAccount",
        ms_conn_id,
        Revision::INITIAL,
        json!({
            "provider": "onedrive",
            "auth_mode": "oauth_pkce",
            "client_profile": "bring_your_own",
            "profile_ref": "byo-corp-ms",
            "pkce": true,
            "requested_scopes": [
                "openid",
                "Files.Read"
            ]
        }),
    );
    let ms_res = client.send_command(&connect_ms).await;
    assert!(
        ms_res.is_ok(),
        "CLDB-627 : ConnectAccount bring_your_own OneDrive doit réussir après SetSettings (obtenu: {ms_res:?})"
    );
    let ms_proj_resp = client
        .query(&query(
            0x6272_0002,
            "GetAccountConnection",
            json!({ "connection_id": format!("conn-{ms_conn_id}") }),
        ))
        .await
        .expect("GetAccountConnection onedrive");
    let ms_proj: AccountConnectionProjection =
        serde_json::from_value(ms_proj_resp.result).expect("decode onedrive conn");
    let ms_url = ms_proj.consent_url.as_deref().unwrap_or("");
    assert!(
        ms_url.contains("client_id=cldb627-ms-client-id"),
        "CLDB-627 : consent_url OneDrive doit contenir client_id=cldb627-ms-client-id (obtenu: {ms_url})"
    );

    drop(handle);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn cldb_627_set_settings_refuse_champ_secret_et_profil_byo_inconnu_reste_ferme() {
    let rdv = tempfile::Builder::new()
        .prefix("u")
        .rand_bytes(3)
        .tempdir()
        .expect("rdv");
    std::fs::set_permissions(rdv.path(), std::fs::Permissions::from_mode(0o700)).expect("chmod");
    let data = tempfile::tempdir().expect("data");

    let cfg = DaemonConfig {
        data_root: Some(data.path().to_path_buf()),
        rendezvous_dir: Some(rdv.path().to_path_buf()),
        ..DaemonConfig::default()
    };
    let DaemonStartOutcome::Started(handle) = UnleashDaemon::start(cfg).await.expect("start")
    else {
        panic!("daemon attendu démarré");
    };
    let mut client = UnleashClient::connect(ClientConfig::new(
        handle.socket_path().to_path_buf(),
        ClientKind::Cli,
        "cldb-627-neg",
    ))
    .await
    .expect("connect");
    let auth = client.hello().authority_generation;

    // 1. Aucun champ secret ne doit être admis dans connector_oauth_clients.
    let with_secret = cmd(
        0x6273_0001,
        auth,
        "SetSettings",
        auth.as_uuid(),
        Revision::INITIAL,
        json!({
            "scope_kind": "user",
            "scope_id": "default",
            "patch": {
                "connector_oauth_clients": [
                    {
                        "provider": "google_drive",
                        "profile_ref": "byo-bad",
                        "client_id": "cid-1",
                        "client_secret": "fake-not-allowed-in-settings"
                    }
                ]
            }
        }),
    );
    let bad_res = client.send_command(&with_secret).await;
    assert!(
        matches!(
            bad_res,
            Err(ClientError::Remote(ref ipc)) if ipc.code == ErrorCode::InvalidArgument
        ),
        "CLDB-627 : SetSettings doit refuser tout champ supplémentaire (dont un secret) dans connector_oauth_clients (obtenu: {bad_res:?})"
    );

    // 2. Un profil bring_your_own non configuré reste refusé fail-closed.
    let unknown_byo = cmd(
        0x6273_0002,
        auth,
        "ConnectAccount",
        Uuid::from_u128(0x6273_0010),
        Revision::INITIAL,
        json!({
            "provider": "google_drive",
            "auth_mode": "oauth_pkce",
            "client_profile": "bring_your_own",
            "profile_ref": "byo-inexistant",
            "pkce": true,
            "requested_scopes": ["openid", "https://www.googleapis.com/auth/drive.readonly"]
        }),
    );
    let unk_res = client.send_command(&unknown_byo).await;
    assert!(
        matches!(
            unk_res,
            Err(ClientError::Remote(ref ipc)) if ipc.code == ErrorCode::InvalidArgument
        ),
        "témoin : un profil bring_your_own non configuré doit rester refusé fail-closed (obtenu: {unk_res:?})"
    );

    drop(handle);
}
