// SPDX-License-Identifier: Apache-2.0
#![allow(
    clippy::too_many_lines,
    clippy::field_reassign_with_default,
    clippy::ignored_unit_patterns
)]
#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing
)]

use std::collections::BTreeMap;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

use rusqlite::params;
use secrecy::{ExposeSecret, SecretString};
use serde_json::json;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use tokio::sync::Notify;
use unleash_client::{ClientConfig, UnleashClient};
use unleash_connectors::{EndpointSecurityPolicy, HttpTimeouts};
use unleash_domain::{ActorId, CommandId, RequestId, Revision, SecretRef};
use unleash_platform::{KeyringError, KeyringPort, LocalSecureKeyring, effective_uid};
use unleash_protocol::{ClientKind, CommandEnvelope, ProtocolVersion};
use unleash_store::{StoreConfig, UnleashStore, WriteCriticality};
use uuid::Uuid;

use crate::{
    ConnectorOAuthClientConfig, ConnectorRuntimeConfig, DaemonConfig, DaemonStartOutcome,
    UnleashDaemon,
};

struct MockOAuthState {
    hold_token_once: AtomicUsize,
    token_hit: Notify,
    token_release: Notify,
    hold_about_once: AtomicUsize,
    about_hit: Notify,
    about_release: Notify,
    about_hits: AtomicUsize,
}

async fn spawn_mock_oauth_server(state: Arc<MockOAuthState>) -> (u16, tokio::task::JoinHandle<()>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let handle = tokio::spawn(async move {
        loop {
            let Ok((mut stream, _)) = listener.accept().await else {
                break;
            };
            let st = Arc::clone(&state);
            tokio::spawn(async move {
                let mut buf = vec![0_u8; 4096];
                let n = stream.read(&mut buf).await.unwrap_or(0);
                let req = String::from_utf8_lossy(&buf[..n]).to_string();
                let first_line = req.lines().next().unwrap_or("");
                let body = if first_line.contains("POST /token") {
                    if st.hold_token_once.swap(0, Ordering::SeqCst) == 1 {
                        st.token_hit.notify_one();
                        st.token_release.notified().await;
                    }
                    let rotated = if req.contains("rt-391-ok") {
                        "rt-391-ok-rotated"
                    } else if req.contains("rt-391-probe") {
                        "rt-391-probe-rotated"
                    } else {
                        "rt-391-race-rotated"
                    };
                    json!({
                        "access_token": "at-391-fresh",
                        "token_type": "Bearer",
                        "refresh_token": rotated,
                        "expires_in": 3600,
                        "scope": "drive.readonly"
                    })
                    .to_string()
                } else if first_line.contains("GET /about") {
                    st.about_hits.fetch_add(1, Ordering::SeqCst);
                    if st.hold_about_once.swap(0, Ordering::SeqCst) == 1 {
                        st.about_hit.notify_one();
                        st.about_release.notified().await;
                    }
                    json!({
                        "user": {"emailAddress": "u391@example.test"},
                        "scope": "drive.readonly"
                    })
                    .to_string()
                } else if first_line.contains("GET /userinfo") {
                    json!({
                        "sub": "sub-391",
                        "iss": "https://accounts.google.com",
                        "email": "u391@example.test"
                    })
                    .to_string()
                } else {
                    "{}".to_owned()
                };
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                let _ = stream.write_all(resp.as_bytes()).await;
                let _ = stream.shutdown().await;
            });
        }
    });
    (port, handle)
}

fn seed_connector_account(
    store: &UnleashStore,
    account_id: &str,
    secret_ref_id: &str,
    opaque_ref: &str,
    binding_digest: &str,
) {
    let acc_id = account_id.to_owned();
    let sec_id = secret_ref_id.to_owned();
    let opq = opaque_ref.to_owned();
    let digest = binding_digest.to_owned();
    store
        .execute_in_writer_tx(WriteCriticality::Normal, move |tx, now| {
            let now_ms = now.as_i64();
            tx.execute(
                "INSERT INTO secret_references(
                    secret_ref_id, opaque_secret_ref, namespace, purpose, secret_kind,
                    target_kind, target_id, scope_kind, scope_id, backend_kind,
                    status, remote_revocation_state, local_purge_pending, revision,
                    created_at_ms, updated_at_ms
                 ) VALUES (
                    ?1, ?2, 'connector', 'oauth_refresh_token', 'refresh_token',
                    'connector_account', ?3, 'user', 'default', 'os_keychain',
                    'active', 'not_applicable', 0, 1, ?4, ?4
                 )",
                params![sec_id, opq, acc_id, now_ms],
            )?;
            tx.execute(
                "INSERT INTO connector_accounts(
                    connector_account_id, provider_kind, client_profile, profile_ref,
                    principal_issuer, principal_subject_type, principal_subject_id,
                    binding_digest, auth_generation, secret_ref_id, consented_scopes_json,
                    state, revision, created_at_ms, updated_at_ms
                 ) VALUES (
                    ?1, 'google_drive', 'bring_your_own', 'byo-391',
                    'https://accounts.google.com', 'user', 'sub-391',
                    ?2, 1, ?3, '[\"drive.readonly\"]',
                    'active', 1, ?4, ?4
                 )",
                params![acc_id, digest, sec_id, now_ms],
            )?;
            Ok(())
        })
        .unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn cldb_391_disconnect_during_oauth_refresh_never_leaves_rotated_secret() {
    let root = tempfile::Builder::new()
        .prefix("c")
        .rand_bytes(3)
        .tempdir()
        .unwrap();
    let data_dir = root.path().join("d");
    let rdv_dir = root.path().join("r");
    std::fs::create_dir_all(&data_dir).unwrap();
    std::fs::create_dir_all(&rdv_dir).unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&data_dir, std::fs::Permissions::from_mode(0o700)).unwrap();
        std::fs::set_permissions(&rdv_dir, std::fs::Permissions::from_mode(0o700)).unwrap();
    }

    let binding_digest = unleash_protocol::canonical_sha256(&json!({
        "provider_issuer": "https://accounts.google.com",
        "subject_type": "user",
        "subject_id": "sub-391",
        "tenant_or_workspace_id": null
    }))
    .unwrap()
    .as_prefixed_str();

    let sec_race = SecretRef::new("secret://connector/cldb-391-race").unwrap();
    let sec_ok = SecretRef::new("secret://connector/cldb-391-ok").unwrap();
    let sec_probe = SecretRef::new("secret://connector/cldb-391-probe").unwrap();
    let sec_old1 = SecretRef::new("secret://connector/cldb-391-old1").unwrap();
    let sec_new1 = SecretRef::new("secret://connector/cldb-391-new1").unwrap();
    let sec_old2 = SecretRef::new("secret://connector/cldb-391-old2").unwrap();
    let sec_new2 = SecretRef::new("secret://connector/cldb-391-new2").unwrap();
    let sec_part = SecretRef::new("secret://connector/cldb-391-part").unwrap();

    let data_dir_seed = data_dir.clone();
    let digest_seed = binding_digest.clone();
    tokio::task::spawn_blocking(move || {
        let store = UnleashStore::open(StoreConfig::new(&data_dir_seed)).unwrap();
        let actor = ActorId::new(format!("uid:{}", effective_uid())).unwrap();
        store
            .register_principal(actor.as_str(), "user", actor.as_str())
            .unwrap();
        seed_connector_account(
            &store,
            "acc-391-race",
            "sec-391-race",
            "secret://connector/cldb-391-race",
            &digest_seed,
        );
        seed_connector_account(
            &store,
            "acc-391-ok",
            "sec-391-ok",
            "secret://connector/cldb-391-ok",
            &digest_seed,
        );
        seed_connector_account(
            &store,
            "acc-391-probe",
            "sec-391-probe",
            "secret://connector/cldb-391-probe",
            &digest_seed,
        );
        seed_connector_account(
            &store,
            "acc-391-reconn1",
            "sec-391-old1",
            "secret://connector/cldb-391-old1",
            &digest_seed,
        );
        seed_connector_account(
            &store,
            "acc-391-reconn2",
            "sec-391-old2",
            "secret://connector/cldb-391-old2",
            &digest_seed,
        );
        seed_connector_account(
            &store,
            "acc-391-part",
            "sec-391-part",
            "secret://connector/cldb-391-part",
            &digest_seed,
        );
        store.shutdown().unwrap();
    })
    .await
    .unwrap();

    let keyring = Arc::new(LocalSecureKeyring::new());
    keyring
        .store(&sec_race, SecretString::from("rt-391-race".to_owned()))
        .unwrap();
    keyring
        .store(&sec_ok, SecretString::from("rt-391-ok".to_owned()))
        .unwrap();
    keyring
        .store(&sec_probe, SecretString::from("rt-391-probe".to_owned()))
        .unwrap();
    keyring
        .store(&sec_old1, SecretString::from("rt-391-old1".to_owned()))
        .unwrap();
    keyring
        .store(&sec_old2, SecretString::from("rt-391-old2".to_owned()))
        .unwrap();
    keyring
        .store(&sec_part, SecretString::from("rt-391-part".to_owned()))
        .unwrap();

    let mock_state = Arc::new(MockOAuthState {
        hold_token_once: AtomicUsize::new(1),
        token_hit: Notify::new(),
        token_release: Notify::new(),
        hold_about_once: AtomicUsize::new(0),
        about_hit: Notify::new(),
        about_release: Notify::new(),
        about_hits: AtomicUsize::new(0),
    });
    let (port, server_task) = spawn_mock_oauth_server(Arc::clone(&mock_state)).await;

    let mut byo_google = BTreeMap::new();
    byo_google.insert(
        "byo-391".to_owned(),
        ConnectorOAuthClientConfig {
            client_id: "client-391".to_owned(),
            public_client_credential: None,
            authorization_endpoint: format!("http://127.0.0.1:{port}/auth"),
            token_endpoint: format!("http://127.0.0.1:{port}/token"),
            jwks_endpoint: Some(format!("http://127.0.0.1:{port}/jwks")),
            static_jwks: None,
            userinfo_endpoint: Some(format!("http://127.0.0.1:{port}/userinfo")),
            api_base_url: format!("http://127.0.0.1:{port}"),
            expected_issuer: Some("https://accounts.google.com".to_owned()),
            security_policy: EndpointSecurityPolicy::LoopbackHttpForTest,
            timeouts: HttpTimeouts::default(),
        },
    );
    let mut cfg = DaemonConfig::default();
    cfg.data_root = Some(data_dir.clone());
    cfg.rendezvous_dir = Some(rdv_dir.clone());
    cfg.provider_keyring = Arc::clone(&keyring) as Arc<dyn KeyringPort>;
    cfg.connector_runtime = Arc::new(ConnectorRuntimeConfig {
        byo_google,
        ..ConnectorRuntimeConfig::default()
    });

    let DaemonStartOutcome::Started(handle) = UnleashDaemon::start(cfg).await.unwrap() else {
        panic!("UnleashDaemon::start doit demarrer");
    };
    let sock = handle.socket_path().to_path_buf();
    let auth_gen = handle.authority_generation();

    let make_client = || {
        let s = sock.clone();
        async move {
            UnleashClient::connect(ClientConfig::new(s, ClientKind::Cli, "0.1.0"))
                .await
                .unwrap()
        }
    };

    // Cas 1 : DisconnectAccount pendant l'attente reseau de refresh_and_rotate.
    let mut client_test = make_client().await;
    let test_cmd = CommandEnvelope {
        protocol_version: ProtocolVersion,
        request_id: RequestId::from_u128(0x3910_0001),
        command_id: CommandId::from_u128(0x3910_0001),
        authority_generation: auth_gen,
        actor_ref: None,
        project_id: None,
        aggregate_id: Uuid::from_u128(0x3910_0001),
        expected_revision: Revision::new(1),
        command_type: "TestConnectorAccount".to_owned(),
        payload: json!({"connector_account_id": "acc-391-race"})
            .as_object()
            .cloned()
            .unwrap(),
    };
    let mut test_task = tokio::spawn(async move { client_test.send_command(&test_cmd).await });

    tokio::select! {
        _ = mock_state.token_hit.notified() => {}
        early = &mut test_task => {
            panic!("TestConnectorAccount a retourne avant /token: {early:?}");
        }
        _ = tokio::time::sleep(Duration::from_secs(5)) => {
            panic!("timeout attente /token");
        }
    }

    let mut client_disc = make_client().await;
    let disc_cmd = CommandEnvelope {
        protocol_version: ProtocolVersion,
        request_id: RequestId::from_u128(0x3910_0002),
        command_id: CommandId::from_u128(0x3910_0002),
        authority_generation: auth_gen,
        actor_ref: None,
        project_id: None,
        aggregate_id: Uuid::from_u128(0x3910_0002),
        expected_revision: Revision::new(1),
        command_type: "DisconnectAccount".to_owned(),
        payload: json!({
            "connector_account_id": "acc-391-race",
            "reason": "deconnexion concurrente"
        })
        .as_object()
        .cloned()
        .unwrap(),
    };
    client_disc.send_command(&disc_cmd).await.unwrap();
    assert!(
        matches!(keyring.load(&sec_race), Err(KeyringError::NotFound)),
        "apres DisconnectAccount le trousseau doit etre vide"
    );

    mock_state.token_release.notify_one();
    let test_res = test_task.await.unwrap();
    assert!(
        test_res.is_err(),
        "TestConnectorAccount concurrent doit echouer apres DisconnectAccount"
    );
    assert_eq!(
        mock_state.about_hits.load(Ordering::SeqCst),
        0,
        "CLDB-391: refresh_and_rotate doit avorter avant la sonde /about sur compte deconnecte"
    );
    assert!(
        matches!(keyring.load(&sec_race), Err(KeyringError::NotFound)),
        "CLDB-391: aucun refresh_token tourne ne doit subsister dans le trousseau apres deconnexion"
    );

    // Cas 2 (temoin nominal) : compte actif conserve la rotation normale du refresh_token.
    let mut client_ok = make_client().await;
    let ok_cmd = CommandEnvelope {
        protocol_version: ProtocolVersion,
        request_id: RequestId::from_u128(0x3910_0003),
        command_id: CommandId::from_u128(0x3910_0003),
        authority_generation: auth_gen,
        actor_ref: None,
        project_id: None,
        aggregate_id: Uuid::from_u128(0x3910_0003),
        expected_revision: Revision::new(1),
        command_type: "TestConnectorAccount".to_owned(),
        payload: json!({"connector_account_id": "acc-391-ok"})
            .as_object()
            .cloned()
            .unwrap(),
    };
    client_ok.send_command(&ok_cmd).await.unwrap();
    let ok_secret = keyring
        .load(&sec_ok)
        .expect("temoin: le jeton tourne d'\''un compte actif doit rester en trousseau");
    assert_eq!(ok_secret.expose_secret(), "rt-391-ok-rotated");

    // Cas 3 : echec SQL (RevisionConflict) sur compte deconnecte apres rotation.
    mock_state.hold_about_once.store(1, Ordering::SeqCst);
    let mut client_probe = make_client().await;
    let probe_cmd = CommandEnvelope {
        protocol_version: ProtocolVersion,
        request_id: RequestId::from_u128(0x3910_0004),
        command_id: CommandId::from_u128(0x3910_0004),
        authority_generation: auth_gen,
        actor_ref: None,
        project_id: None,
        aggregate_id: Uuid::from_u128(0x3910_0004),
        expected_revision: Revision::new(1),
        command_type: "TestConnectorAccount".to_owned(),
        payload: json!({"connector_account_id": "acc-391-probe"})
            .as_object()
            .cloned()
            .unwrap(),
    };
    let probe_task = tokio::spawn(async move { client_probe.send_command(&probe_cmd).await });

    tokio::time::timeout(Duration::from_secs(5), mock_state.about_hit.notified())
        .await
        .expect("la sonde /about doit demarrer apres rotation du jeton");
    let db_path = data_dir.join("unleash-authority.db");
    tokio::task::spawn_blocking(move || {
        let conn = rusqlite::Connection::open(db_path).unwrap();
        conn.execute(
            "UPDATE connector_accounts SET state = 'disconnected', revision = revision + 1
             WHERE connector_account_id = 'acc-391-probe'",
            [],
        )
        .unwrap();
        conn.execute(
            "UPDATE secret_references SET status = 'revoked_local', local_purge_pending = 0
             WHERE secret_ref_id = 'sec-391-probe'",
            [],
        )
        .unwrap();
    })
    .await
    .unwrap();
    mock_state.about_release.notify_one();
    let probe_res = probe_task.await.unwrap();
    assert!(
        probe_res.is_err(),
        "TestConnectorAccount doit echouer en RevisionConflict si le compte a ete deconnecte"
    );
    assert!(
        matches!(keyring.load(&sec_probe), Err(KeyringError::NotFound)),
        "CLDB-391: l'\''echec SQL de commit doit purger le jeton tourne si le compte est deconnecte"
    );

    mock_state.hold_token_once.store(1, Ordering::SeqCst);
    let mut c4 = make_client().await;
    let cmd4 = CommandEnvelope {
        protocol_version: ProtocolVersion,
        request_id: RequestId::from_u128(0x3910_0005),
        command_id: CommandId::from_u128(0x3910_0005),
        authority_generation: auth_gen,
        actor_ref: None,
        project_id: None,
        aggregate_id: Uuid::from_u128(0x3910_0005),
        expected_revision: Revision::new(1),
        command_type: "TestConnectorAccount".to_owned(),
        payload: json!({"connector_account_id": "acc-391-reconn1"})
            .as_object()
            .cloned()
            .unwrap(),
    };
    let t4 = tokio::spawn(async move { c4.send_command(&cmd4).await });
    tokio::time::timeout(Duration::from_secs(5), mock_state.token_hit.notified())
        .await
        .unwrap();
    let db4 = data_dir.join("unleash-authority.db");
    tokio::task::spawn_blocking(move || {
        let conn = rusqlite::Connection::open(db4).unwrap();
        conn.execute(
            "INSERT INTO secret_references(secret_ref_id, opaque_secret_ref, namespace, purpose, secret_kind, target_kind, target_id, scope_kind, scope_id, backend_kind, status, remote_revocation_state, local_purge_pending, revision, created_at_ms, updated_at_ms)
             VALUES ('sec-391-new1', 'secret://connector/cldb-391-new1', 'connector', 'oauth_refresh_token', 'refresh_token', 'connector_account', 'acc-391-reconn1', 'user', 'default', 'os_keychain', 'active', 'not_applicable', 0, 1, 1000, 1000)", []
        ).unwrap();
        conn.execute("UPDATE secret_references SET status = 'revoked_local' WHERE secret_ref_id = 'sec-391-old1'", []).unwrap();
        conn.execute("UPDATE connector_accounts SET state = 'active', auth_generation = 2, secret_ref_id = 'sec-391-new1', revision = revision + 2 WHERE connector_account_id = 'acc-391-reconn1'", []).unwrap();
    }).await.unwrap();
    let _ = keyring.delete(&sec_old1);
    keyring
        .store(
            &sec_new1,
            SecretString::from("rt-391-new1-active".to_owned()),
        )
        .unwrap();
    mock_state.token_release.notify_one();
    assert!(t4.await.unwrap().is_err());
    assert_eq!(
        keyring
            .load(&sec_new1)
            .expect("CLDB-391: le nouveau secret actif apres reconnexion doit rester intact")
            .expose_secret(),
        "rt-391-new1-active"
    );
    assert!(matches!(
        keyring.load(&sec_old1),
        Err(KeyringError::NotFound)
    ));

    mock_state.hold_about_once.store(1, Ordering::SeqCst);
    let mut c5 = make_client().await;
    let cmd5 = CommandEnvelope {
        protocol_version: ProtocolVersion,
        request_id: RequestId::from_u128(0x3910_0006),
        command_id: CommandId::from_u128(0x3910_0006),
        authority_generation: auth_gen,
        actor_ref: None,
        project_id: None,
        aggregate_id: Uuid::from_u128(0x3910_0006),
        expected_revision: Revision::new(1),
        command_type: "TestConnectorAccount".to_owned(),
        payload: json!({"connector_account_id": "acc-391-reconn2"})
            .as_object()
            .cloned()
            .unwrap(),
    };
    let t5 = tokio::spawn(async move { c5.send_command(&cmd5).await });
    tokio::time::timeout(Duration::from_secs(5), mock_state.about_hit.notified())
        .await
        .unwrap();
    let db5 = data_dir.join("unleash-authority.db");
    tokio::task::spawn_blocking(move || {
        let conn = rusqlite::Connection::open(db5).unwrap();
        conn.execute(
            "INSERT INTO secret_references(secret_ref_id, opaque_secret_ref, namespace, purpose, secret_kind, target_kind, target_id, scope_kind, scope_id, backend_kind, status, remote_revocation_state, local_purge_pending, revision, created_at_ms, updated_at_ms)
             VALUES ('sec-391-new2', 'secret://connector/cldb-391-new2', 'connector', 'oauth_refresh_token', 'refresh_token', 'connector_account', 'acc-391-reconn2', 'user', 'default', 'os_keychain', 'active', 'not_applicable', 0, 1, 1000, 1000)", []
        ).unwrap();
        conn.execute("UPDATE secret_references SET status = 'revoked_local' WHERE secret_ref_id = 'sec-391-old2'", []).unwrap();
        conn.execute("UPDATE connector_accounts SET state = 'active', auth_generation = 2, secret_ref_id = 'sec-391-new2', revision = revision + 2 WHERE connector_account_id = 'acc-391-reconn2'", []).unwrap();
    }).await.unwrap();
    keyring
        .store(
            &sec_new2,
            SecretString::from("rt-391-new2-active".to_owned()),
        )
        .unwrap();
    mock_state.about_release.notify_one();
    assert!(t5.await.unwrap().is_err());
    assert_eq!(
        keyring
            .load(&sec_new2)
            .expect("CLDB-391: sec_new2 doit rester intact")
            .expose_secret(),
        "rt-391-new2-active"
    );
    assert!(
        matches!(keyring.load(&sec_old2), Err(KeyringError::NotFound)),
        "CLDB-391: sec_old2 tourne doit etre purge apres reconnexion gen 2"
    );

    mock_state.hold_token_once.store(1, Ordering::SeqCst);
    let about_before = mock_state.about_hits.load(Ordering::SeqCst);
    let mut c6 = make_client().await;
    let cmd6 = CommandEnvelope {
        protocol_version: ProtocolVersion,
        request_id: RequestId::from_u128(0x3910_0007),
        command_id: CommandId::from_u128(0x3910_0007),
        authority_generation: auth_gen,
        actor_ref: None,
        project_id: None,
        aggregate_id: Uuid::from_u128(0x3910_0007),
        expected_revision: Revision::new(1),
        command_type: "TestConnectorAccount".to_owned(),
        payload: json!({"connector_account_id": "acc-391-part"})
            .as_object()
            .cloned()
            .unwrap(),
    };
    let t6 = tokio::spawn(async move { c6.send_command(&cmd6).await });
    tokio::time::timeout(Duration::from_secs(5), mock_state.token_hit.notified())
        .await
        .unwrap();
    let db6 = data_dir.join("unleash-authority.db");
    tokio::task::spawn_blocking(move || {
        let conn = rusqlite::Connection::open(db6).unwrap();
        conn.execute("UPDATE connector_accounts SET state = 'disconnected', revision = revision + 1 WHERE connector_account_id = 'acc-391-part'", []).unwrap();
    }).await.unwrap();
    mock_state.token_release.notify_one();
    assert!(t6.await.unwrap().is_err());
    assert_eq!(
        mock_state.about_hits.load(Ordering::SeqCst),
        about_before,
        "CLDB-391: state=disconnected doit avorter avant /about"
    );
    assert!(matches!(
        keyring.load(&sec_part),
        Err(KeyringError::NotFound)
    ));

    handle.shutdown_graceful("cldb-391").await.unwrap();
    server_task.abort();
}
