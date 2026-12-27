// SPDX-License-Identifier: Apache-2.0
//! CLDB-616 : remplacer la référence de secret d'un compte connecteur doit marquer
//! `local_purge_pending = 1` et purger l'ancien secret dans le trousseau (immédiatement ou au redémarrage).

#![expect(
    clippy::expect_used,
    reason = "Tests d'intégration CLDB-616 sur UnleashDaemon et KeyringPort"
)]

use std::os::unix::fs::PermissionsExt;
use std::path::Path;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

use secrecy::SecretString;
use serde_json::{Value, json};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use tokio::task::JoinHandle;
use unleash_client::{ClientConfig, UnleashClient};
use unleash_connectors::{EndpointSecurityPolicy, HttpTimeouts};
use unleash_daemon::{
    ConnectorRuntimeConfig, DaemonConfig, DaemonHandle, DaemonStartOutcome,
    NotionConnectorEndpointConfig, UnleashDaemon,
};
use unleash_domain::{CommandId, RequestId, Revision, SecretRef};
use unleash_platform::{
    KeyringBackendKind, KeyringError, KeyringPort, LocalSecureKeyring, SecretStatus, effective_uid,
};
use unleash_protocol::{ClientKind, CommandEnvelope, ProtocolVersion};
use unleash_store::{StoreConfig, UnleashStore, WriteCriticality};
use uuid::Uuid;

struct ToggleDeleteKeyring {
    inner: LocalSecureKeyring,
    fail_delete: AtomicBool,
}

impl ToggleDeleteKeyring {
    fn new() -> Self {
        Self {
            inner: LocalSecureKeyring::new(),
            fail_delete: AtomicBool::new(false),
        }
    }

    fn set_fail_delete(&self, fail: bool) {
        self.fail_delete.store(fail, Ordering::SeqCst);
    }
}

impl KeyringPort for ToggleDeleteKeyring {
    fn backend_kind(&self) -> KeyringBackendKind {
        self.inner.backend_kind()
    }

    fn store(&self, reference: &SecretRef, secret: SecretString) -> Result<(), KeyringError> {
        self.inner.store(reference, secret)
    }

    fn load(&self, reference: &SecretRef) -> Result<SecretString, KeyringError> {
        self.inner.load(reference)
    }

    fn delete(&self, reference: &SecretRef) -> Result<(), KeyringError> {
        if self.fail_delete.load(Ordering::SeqCst) {
            return Err(KeyringError::Locked);
        }
        self.inner.delete(reference)
    }

    fn status(&self, reference: &SecretRef) -> Result<SecretStatus, KeyringError> {
        self.inner.status(reference)
    }
}

struct MockNotionServer {
    base_url: String,
    task: JoinHandle<()>,
}

impl MockNotionServer {
    async fn start() -> Self {
        let listener = TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind loopback notion stub");
        let port = listener.local_addr().expect("local_addr").port();
        let base_url = format!("http://127.0.0.1:{port}");
        let task = tokio::spawn(async move {
            loop {
                let Ok((mut stream, _)) = listener.accept().await else {
                    break;
                };
                tokio::spawn(async move {
                    let mut buf = [0_u8; 4096];
                    let _ = stream.read(&mut buf).await;
                    let body = serde_json::to_vec(&json!({
                        "object": "user",
                        "id": "bot-notion-cldb-616",
                        "type": "bot",
                        "bot": {
                            "workspace_id": "ws-notion-cldb-616",
                            "workspace_name": "Workspace 616"
                        },
                        "scopes": ["read_content"]
                    }))
                    .expect("serialize notion mock");
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        body.len()
                    );
                    let _ = stream.write_all(resp.as_bytes()).await;
                    let _ = stream.write_all(&body).await;
                    let _ = stream.shutdown().await;
                });
            }
        });
        Self { base_url, task }
    }

    fn runtime_cfg(&self) -> ConnectorRuntimeConfig {
        ConnectorRuntimeConfig {
            notion: NotionConnectorEndpointConfig {
                api_base_url: format!("{}/notion/v1", self.base_url),
                notion_version: String::from("2022-06-28"),
                security_policy: EndpointSecurityPolicy::LoopbackHttpForTest,
                timeouts: HttpTimeouts::default(),
            },
            ..ConnectorRuntimeConfig::default()
        }
    }
}

impl Drop for MockNotionServer {
    fn drop(&mut self) {
        self.task.abort();
    }
}

fn build_cmd(
    client: &UnleashClient,
    id: u128,
    aggregate_id: Uuid,
    expected_revision: Revision,
    command_type: &str,
    payload: Value,
) -> CommandEnvelope {
    CommandEnvelope {
        protocol_version: ProtocolVersion,
        request_id: RequestId::from_u128(id),
        command_id: CommandId::from_u128(id),
        authority_generation: client.hello().authority_generation,
        actor_ref: None,
        project_id: None,
        aggregate_id,
        expected_revision,
        command_type: command_type.to_owned(),
        payload: serde_json::from_value(payload).expect("payload map"),
    }
}

async fn start_daemon(
    data: &Path,
    rdv: &Path,
    keyring: Arc<dyn KeyringPort>,
    runtime: ConnectorRuntimeConfig,
) -> DaemonHandle {
    std::fs::set_permissions(rdv, std::fs::Permissions::from_mode(0o700)).expect("chmod rdv");
    let cfg = DaemonConfig {
        data_root: Some(data.to_path_buf()),
        rendezvous_dir: Some(rdv.to_path_buf()),
        provider_keyring: keyring,
        connector_runtime: Arc::new(runtime),
        ..DaemonConfig::default()
    };
    let DaemonStartOutcome::Started(handle) =
        UnleashDaemon::start(cfg).await.expect("daemon start")
    else {
        panic!("expected DaemonStartOutcome::Started");
    };
    handle
}

async fn seed_secret_refs(
    data_root: &Path,
    target_account_id: &str,
    old_sec_id: &str,
    old_opaque: &str,
    new_sec_id: &str,
    new_opaque: &str,
) {
    let mut sc = StoreConfig::new(data_root);
    sc.owner_uid = effective_uid();
    let tid = target_account_id.to_owned();
    let old_sid = old_sec_id.to_owned();
    let old_op = old_opaque.to_owned();
    let new_sid = new_sec_id.to_owned();
    let new_op = new_opaque.to_owned();
    tokio::task::spawn_blocking(move || {
        let store = UnleashStore::open(sc).expect("open store");
        store
            .execute_in_writer_tx(WriteCriticality::Normal, move |tx, now| {
                for (sid, op) in [(&old_sid, &old_op), (&new_sid, &new_op)] {
                    tx.execute(
                        "INSERT INTO secret_references(
                            secret_ref_id, opaque_secret_ref, namespace, purpose, secret_kind,
                            target_kind, target_id, scope_kind, scope_id, backend_kind,
                            status, revision, created_at_ms, updated_at_ms
                         ) VALUES(?1, ?2, 'connectors', 'connector_auth', 'api_token',
                                  'connector', ?3, 'user', 'default', 'local_keyring',
                                  'active', 1, ?4, ?4)",
                        rusqlite::params![sid, op, tid, now.as_i64()],
                    )?;
                }
                Ok(())
            })
            .expect("seed secret refs");
        store.shutdown().expect("shutdown seed store");
    })
    .await
    .expect("join seed");
}

async fn read_secret_row(data_root: &Path, secret_ref_id: &str) -> (String, i64) {
    let mut sc = StoreConfig::new(data_root);
    sc.owner_uid = effective_uid();
    let sid = secret_ref_id.to_owned();
    tokio::task::spawn_blocking(move || {
        let store = UnleashStore::open(sc).expect("open store");
        let row = store
            .read_snapshot(|conn, _| {
                Ok(conn.query_row(
                    "SELECT status, local_purge_pending FROM secret_references WHERE secret_ref_id = ?1",
                    [&sid],
                    |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?)),
                )?)
            })
            .expect("query secret_references");
        store.shutdown().expect("shutdown store");
        row
    })
    .await
    .expect("join read_secret_row")
}

#[tokio::test]
async fn cldb_616_reconnexion_secret_ref_purge_ancien_jeton_du_trousseau() {
    let mock = MockNotionServer::start().await;
    let data = tempfile::Builder::new()
        .prefix("c6a")
        .rand_bytes(3)
        .tempdir()
        .expect("data dir");
    let rdv = tempfile::Builder::new()
        .prefix("r6a")
        .rand_bytes(3)
        .tempdir()
        .expect("rdv dir");
    let old_ref = SecretRef::new("keychain://ovpt/test/cldb616-old-a").expect("old ref");
    let new_ref = SecretRef::new("keychain://ovpt/test/cldb616-new-a").expect("new ref");

    let keyring = Arc::new(ToggleDeleteKeyring::new());
    keyring
        .store(
            &old_ref,
            SecretString::new(format!("test-val-{}", "old-a").into()),
        )
        .expect("store old");
    keyring
        .store(
            &new_ref,
            SecretString::new(format!("test-val-{}", "new-a").into()),
        )
        .expect("store new");

    let init_agg_a = Uuid::from_u128(0x6162_1001);
    seed_secret_refs(
        data.path(),
        &init_agg_a.to_string(),
        "sec-616-old-a",
        old_ref.as_opaque_str(),
        "sec-616-new-a",
        new_ref.as_opaque_str(),
    )
    .await;

    let handle = start_daemon(
        data.path(),
        rdv.path(),
        Arc::clone(&keyring) as Arc<dyn KeyringPort>,
        mock.runtime_cfg(),
    )
    .await;
    let mut cli = UnleashClient::connect(ClientConfig::new(
        handle.socket_path().to_path_buf(),
        ClientKind::Cli,
        "cldb-616",
    ))
    .await
    .expect("connect cli");

    let init_cmd = build_cmd(
        &cli,
        0x6160_1001,
        Uuid::from_u128(0x6162_1001),
        Revision::new(0),
        "ConnectAccount",
        json!({
            "provider": "notion",
            "auth_mode": "secret_ref",
            "secret_ref_id": "sec-616-old-a"
        }),
    );
    let init_receipt = cli
        .send_command(&init_cmd)
        .await
        .expect("connexion initiale secret_ref réussie");
    let created_acc_id = init_receipt
        .result_ref
        .as_deref()
        .and_then(|r| r.strip_prefix("connector-account:"))
        .expect("result_ref connector-account")
        .to_owned();

    let recon_cmd = build_cmd(
        &cli,
        0x6161_0001,
        Uuid::from_u128(0x6162_0001),
        Revision::new(1),
        "ConnectAccount",
        json!({
            "provider": "notion",
            "account_id": created_acc_id,
            "auth_mode": "secret_ref",
            "secret_ref_id": "sec-616-new-a"
        }),
    );
    cli.send_command(&recon_cmd)
        .await
        .expect("reconnexion secret_ref réussie");

    drop(cli);
    handle
        .shutdown_graceful("cldb-616-a")
        .await
        .expect("shutdown");

    let old_status = keyring.status(&old_ref).expect("status old");
    assert_eq!(
        old_status,
        SecretStatus::Missing,
        "CLDB-616 : l'ancien jeton remplacé reste présent dans le trousseau"
    );
    assert_eq!(
        keyring.status(&new_ref).expect("status new"),
        SecretStatus::Present,
        "le nouveau jeton doit rester présent dans le trousseau"
    );
    let (db_status, purge_pending) = read_secret_row(data.path(), "sec-616-old-a").await;
    assert_eq!(db_status, "revoked_local");
    assert_eq!(purge_pending, 0);
}

#[tokio::test]
async fn cldb_616_reconnexion_secret_ref_trousseau_verrouille_reprend_la_purge_au_redemarrage() {
    let mock = MockNotionServer::start().await;
    let data = tempfile::Builder::new()
        .prefix("c6b")
        .rand_bytes(3)
        .tempdir()
        .expect("data dir");
    let rdv = tempfile::Builder::new()
        .prefix("r6b")
        .rand_bytes(3)
        .tempdir()
        .expect("rdv dir");
    let old_ref = SecretRef::new("keychain://ovpt/test/cldb616-old-b").expect("old ref");
    let new_ref = SecretRef::new("keychain://ovpt/test/cldb616-new-b").expect("new ref");

    let keyring = Arc::new(ToggleDeleteKeyring::new());
    keyring
        .store(
            &old_ref,
            SecretString::new(format!("test-val-{}", "old-b").into()),
        )
        .expect("store old");
    keyring
        .store(
            &new_ref,
            SecretString::new(format!("test-val-{}", "new-b").into()),
        )
        .expect("store new");
    keyring.set_fail_delete(true);

    let init_agg_b = Uuid::from_u128(0x6162_1002);
    seed_secret_refs(
        data.path(),
        &init_agg_b.to_string(),
        "sec-616-old-b",
        old_ref.as_opaque_str(),
        "sec-616-new-b",
        new_ref.as_opaque_str(),
    )
    .await;

    let handle1 = start_daemon(
        data.path(),
        rdv.path(),
        Arc::clone(&keyring) as Arc<dyn KeyringPort>,
        mock.runtime_cfg(),
    )
    .await;
    let mut cli1 = UnleashClient::connect(ClientConfig::new(
        handle1.socket_path().to_path_buf(),
        ClientKind::Cli,
        "cldb-616",
    ))
    .await
    .expect("connect cli1");

    let init_cmd = build_cmd(
        &cli1,
        0x6160_1002,
        Uuid::from_u128(0x6162_1002),
        Revision::new(0),
        "ConnectAccount",
        json!({
            "provider": "notion",
            "auth_mode": "secret_ref",
            "secret_ref_id": "sec-616-old-b"
        }),
    );
    let init_receipt = cli1
        .send_command(&init_cmd)
        .await
        .expect("connexion initiale secret_ref réussie");
    let created_acc_id = init_receipt
        .result_ref
        .as_deref()
        .and_then(|r| r.strip_prefix("connector-account:"))
        .expect("result_ref connector-account")
        .to_owned();

    let recon_cmd = build_cmd(
        &cli1,
        0x6161_0002,
        Uuid::from_u128(0x6162_0002),
        Revision::new(1),
        "ConnectAccount",
        json!({
            "provider": "notion",
            "account_id": created_acc_id,
            "auth_mode": "secret_ref",
            "secret_ref_id": "sec-616-new-b"
        }),
    );
    cli1.send_command(&recon_cmd)
        .await
        .expect("reconnexion réussie même si la suppression trousseau échoue");

    drop(cli1);
    handle1
        .shutdown_graceful("cldb-616-b1")
        .await
        .expect("shutdown 1");

    let (db_status_before, purge_pending_before) =
        read_secret_row(data.path(), "sec-616-old-b").await;
    assert_eq!(db_status_before, "revoked_local");
    assert_eq!(
        purge_pending_before, 1,
        "CLDB-616 : local_purge_pending doit valoir 1 quand la purge immédiate échoue"
    );

    // Déverrouiller et redémarrer : la reprise doit purger l'ancien jeton au démarrage.
    keyring.set_fail_delete(false);
    let handle2 = start_daemon(
        data.path(),
        rdv.path(),
        Arc::clone(&keyring) as Arc<dyn KeyringPort>,
        mock.runtime_cfg(),
    )
    .await;
    handle2
        .shutdown_graceful("cldb-616-b2")
        .await
        .expect("shutdown 2");

    assert_eq!(
        keyring.status(&old_ref).expect("status old after restart"),
        SecretStatus::Missing,
        "CLDB-616 : la reprise au redémarrage doit supprimer l'ancien jeton du trousseau"
    );
    let (_, purge_pending_after) = read_secret_row(data.path(), "sec-616-old-b").await;
    assert_eq!(purge_pending_after, 0);
}
