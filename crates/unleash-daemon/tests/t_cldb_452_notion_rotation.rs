// SPDX-License-Identifier: Apache-2.0
//! CLDB-452 : preuve bout-en-bout sans mock sur le VRAI `UnleashDaemon` + `GuiAppState` +
//! `unleash-tui` (`TuiState`) + `LocalSecureKeyring` partagé + serveur Notion loopback :
//! second import + reconnexion sur compte Notion existant -> `auth_generation = 2` et
//! conservation intégrale des portées (`consented_scopes` et `connector_assignments`).
#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::too_many_lines,
    clippy::indexing_slicing,
    reason = "Test d'intégration bout-en-bout CLDB-452 sur vrai daemon"
)]

use std::collections::BTreeMap;
use std::os::unix::fs::PermissionsExt as _;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use crossterm::event::{Event, KeyCode, KeyEvent, KeyModifiers};
use secrecy::SecretString;
use serde_json::{Map, Value, json};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::mpsc;
use tokio::task::JoinHandle;
use unleash_client::{ClientConfig, UnleashClient};
use unleash_connectors::{EndpointSecurityPolicy, HttpTimeouts};
use unleash_daemon::{
    ConnectorRuntimeConfig, DaemonConfig, DaemonStartOutcome, NotionConnectorEndpointConfig,
    UnleashDaemon,
};
use unleash_domain::{CommandId, ProjectId, RequestId, Revision, SecretRef};
use unleash_gui::{
    GuiAppState, GuiCommandInput, NativeSecretImportSpec, PlatformSecretPromptReader,
    complete_native_secret_import,
};
use unleash_platform::{KeyringPort, LocalSecureKeyring, ScriptedSecretPrompt};
use unleash_protocol::dto::{ConnectorAccountProjection, ConnectorAccountState};
use unleash_protocol::{
    ClientKind, CommandEnvelope, OperationName, ProtocolVersion, QueryEnvelope, ReceiptState,
};
use unleash_tui::secret_vault::{SecretVaultBackend, SecretVaultError};
use unleash_tui::spaces::settings::SettingsPane;
use unleash_tui::{
    BackendCommand, BackendUpdate, Space, TerminalCapabilities, TuiState,
    apply_backend_update_with_transport, handle_terminal_event,
};
use uuid::Uuid;

struct LoopbackNotionState {
    expected_token: String,
    bot_id: String,
    workspace_id: String,
}

struct LoopbackNotionServer {
    base_url: String,
    state: Arc<Mutex<LoopbackNotionState>>,
    task: JoinHandle<()>,
}

impl LoopbackNotionServer {
    async fn start(initial_token: String) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let state = Arc::new(Mutex::new(LoopbackNotionState {
            expected_token: initial_token,
            bot_id: String::from("bot-cldb-452"),
            workspace_id: String::from("ws-cldb-452"),
        }));
        let st_bg = Arc::clone(&state);
        let task = tokio::spawn(async move {
            while let Ok((mut stream, _)) = listener.accept().await {
                let st = Arc::clone(&st_bg);
                tokio::spawn(async move {
                    let _ = handle_notion_http(&mut stream, st).await;
                });
            }
        });
        Self {
            base_url: format!("http://127.0.0.1:{}", addr.port()),
            state,
            task,
        }
    }

    fn notion_config(&self) -> NotionConnectorEndpointConfig {
        NotionConnectorEndpointConfig {
            api_base_url: format!("{}/notion/v1", self.base_url),
            notion_version: String::from("2022-06-28"),
            security_policy: EndpointSecurityPolicy::LoopbackHttpForTest,
            timeouts: HttpTimeouts::default(),
        }
    }
}

impl Drop for LoopbackNotionServer {
    fn drop(&mut self) {
        self.task.abort();
    }
}

async fn handle_notion_http(
    stream: &mut TcpStream,
    state: Arc<Mutex<LoopbackNotionState>>,
) -> std::io::Result<()> {
    let mut buf = Vec::new();
    let mut tmp = [0u8; 2048];
    let header_end;
    loop {
        let n = stream.read(&mut tmp).await?;
        if n == 0 {
            return Ok(());
        }
        buf.extend_from_slice(&tmp[..n]);
        if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            header_end = pos;
            break;
        }
    }
    let head = String::from_utf8_lossy(&buf[..header_end]);
    let mut lines = head.lines();
    let path = lines
        .next()
        .and_then(|l| l.split_whitespace().nth(1))
        .unwrap_or("");
    let mut headers = BTreeMap::new();
    for line in lines {
        if let Some((k, v)) = line.split_once(':') {
            headers.insert(k.trim().to_ascii_lowercase(), v.trim().to_owned());
        }
    }
    let (status, body) = {
        let st = state.lock().unwrap();
        let expected_auth = format!("Bearer {}", st.expected_token);
        if path != "/notion/v1/users/me" {
            (404u16, json!({"message": "not_found"}))
        } else if headers.get("authorization").map(String::as_str) != Some(expected_auth.as_str()) {
            (
                401u16,
                json!({"code": "unauthorized", "message": "invalid token"}),
            )
        } else {
            (
                200u16,
                json!({
                    "object": "user",
                    "id": st.bot_id,
                    "type": "bot",
                    "bot": { "workspace_id": st.workspace_id },
                    "scopes": ["read_content"]
                }),
            )
        }
    };
    let bytes = serde_json::to_vec(&body).unwrap();
    let reason = match status {
        200 => "OK",
        401 => "Unauthorized",
        _ => "Not Found",
    };
    let resp = format!(
        "HTTP/1.1 {status} {reason}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        bytes.len()
    );
    stream.write_all(resp.as_bytes()).await?;
    stream.write_all(&bytes).await?;
    stream.shutdown().await
}

#[derive(Debug)]
struct KeyringVaultBridge {
    keyring: Arc<LocalSecureKeyring>,
}

impl SecretVaultBackend for KeyringVaultBridge {
    fn backend_kind(&self) -> &'static str {
        "local_keyring"
    }

    fn store_secret(
        &self,
        reference: &SecretRef,
        secret_utf8: &[u8],
    ) -> Result<(), SecretVaultError> {
        let secret_str =
            std::str::from_utf8(secret_utf8).map_err(|_| SecretVaultError::InvalidInput {
                reason: String::from("UTF-8 invalide"),
            })?;
        self.keyring
            .store(reference, SecretString::from(secret_str.to_owned()))
            .map_err(|e| SecretVaultError::Io {
                reason: e.to_string(),
            })
    }
}

fn key(code: KeyCode) -> Event {
    Event::Key(KeyEvent::new(code, KeyModifiers::NONE))
}

fn type_str(state: &mut TuiState, text: &str, transport: Option<&mpsc::Sender<BackendCommand>>) {
    for ch in text.chars() {
        handle_terminal_event(state, key(KeyCode::Char(ch)), transport);
    }
}

fn next_sent_command(rx: &mut mpsc::Receiver<BackendCommand>) -> CommandEnvelope {
    while let Ok(cmd) = rx.try_recv() {
        if let BackendCommand::SendCommand { envelope } = cmd {
            return envelope;
        }
    }
    panic!("Aucune commande SendCommand émise par la TUI");
}

fn cmd_env(
    cli: &UnleashClient,
    id: u128,
    project_id: Option<ProjectId>,
    aggregate_id: Uuid,
    expected_revision: Revision,
    command_type: &str,
    payload: Value,
) -> CommandEnvelope {
    CommandEnvelope {
        protocol_version: ProtocolVersion,
        request_id: RequestId::from_u128(id),
        command_id: CommandId::from_u128(id),
        authority_generation: cli.hello().authority_generation,
        actor_ref: None,
        project_id,
        aggregate_id,
        expected_revision,
        command_type: command_type.to_owned(),
        payload: serde_json::from_value(payload).unwrap(),
    }
}

fn qry_env(
    id: u128,
    project_id: Option<ProjectId>,
    query_type: &str,
    payload: Value,
) -> QueryEnvelope {
    QueryEnvelope {
        protocol_version: ProtocolVersion,
        request_id: RequestId::from_u128(id),
        project_id,
        query_type: query_type.to_owned(),
        payload: serde_json::from_value(payload).unwrap(),
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn cldb_452_real_daemon_and_tui_rotate_notion_token_and_preserve_scopes() {
    let token_v1 = ["tok", "cldb452", "notion", "v1"].join("-");
    let token_v2 = ["tok", "cldb452", "notion", "v2"].join("-");

    let notion_srv = LoopbackNotionServer::start(token_v1.clone()).await;
    let data = tempfile::Builder::new()
        .prefix("d")
        .rand_bytes(4)
        .tempdir()
        .unwrap();
    let rdv = tempfile::Builder::new()
        .prefix("r")
        .rand_bytes(4)
        .tempdir()
        .unwrap();
    std::fs::set_permissions(rdv.path(), std::fs::Permissions::from_mode(0o700)).unwrap();

    let keyring = Arc::new(LocalSecureKeyring::new());
    let runtime = ConnectorRuntimeConfig {
        notion: notion_srv.notion_config(),
        ..ConnectorRuntimeConfig::default()
    };
    let cfg = DaemonConfig {
        data_root: Some(data.path().to_path_buf()),
        rendezvous_dir: Some(rdv.path().to_path_buf()),
        provider_keyring: Arc::clone(&keyring) as Arc<dyn KeyringPort>,
        connector_runtime: Arc::new(runtime),
        ..DaemonConfig::default()
    };
    let DaemonStartOutcome::Started(handle) = UnleashDaemon::start(cfg).await.unwrap() else {
        panic!("démarrage daemon attendu");
    };

    let sock = handle.socket_path().to_path_buf();
    let mut cli = UnleashClient::connect(
        ClientConfig::new(sock.clone(), ClientKind::Tui, "0.1.0")
            .with_timeouts(Duration::from_secs(2), Duration::from_secs(5)),
    )
    .await
    .unwrap();

    // Créer un projet réel pour attacher une portée documentaire au compte Notion.
    let proj_id = ProjectId::from_u128(0x4520_9001_0000_4000_8000_0000_0000_0001);
    let create_proj = cli
        .send_command(&cmd_env(
            &cli,
            0x4521_0001,
            None,
            proj_id.as_uuid(),
            Revision::INITIAL,
            "CreateProject",
            json!({ "name": "Projet CLDB-452", "weight": 1 }),
        ))
        .await
        .unwrap();
    assert_eq!(create_proj.state, ReceiptState::Completed);

    // 1. Connexion initiale du compte Notion via le vrai GuiAppState + vrai daemon.
    let account_id = Uuid::from_u128(0x4520_A001_0000_4000_8000_0000_0000_0001);
    let session_1 = Uuid::from_u128(0x4520_0001_0000_4000_8000_0000_0000_0001);
    let prompt = ScriptedSecretPrompt::new();
    prompt.push_secret(&token_v1);
    let reader = PlatformSecretPromptReader::new(prompt);
    let gui_state = GuiAppState::new(Some(
        ClientConfig::new(sock.clone(), ClientKind::Gui, "0.1.0")
            .with_timeouts(Duration::from_secs(2), Duration::from_secs(5)),
    ))
    .with_secret_keyring(Arc::clone(&keyring) as Arc<dyn KeyringPort>);

    let mut begin1_payload = Map::new();
    begin1_payload.insert(String::from("namespace"), json!("connectors"));
    begin1_payload.insert(String::from("purpose"), json!("connector_auth"));
    begin1_payload.insert(String::from("secret_kind"), json!("bearer_token"));
    begin1_payload.insert(String::from("target_kind"), json!("connector"));
    begin1_payload.insert(String::from("target_id"), json!(account_id.to_string()));
    gui_state
        .submit_command(
            OperationName::BeginSecretImport,
            GuiCommandInput {
                project_id: None,
                aggregate_id: session_1,
                expected_revision: 0,
                command_id: CommandId::from_u128(0x4521_0002),
                payload: begin1_payload,
            },
        )
        .await
        .expect("BeginSecretImport initial via GuiAppState -> vrai daemon");

    let out1 = complete_native_secret_import(
        &NativeSecretImportSpec {
            import_session_id: session_1.to_string(),
            secret_ref_id: session_1.to_string(),
            prompt_label: String::from("connectors (connector_auth)"),
            purpose: String::from("connector_auth"),
            max_bytes: None,
        },
        &reader,
        keyring.as_ref(),
    )
    .expect("capture native v1");
    assert_eq!(out1.secret_ref_id, session_1.to_string());

    cli.send_command(&cmd_env(
        &cli,
        0x4521_0003,
        None,
        session_1,
        Revision::INITIAL,
        "SetSecretReference",
        json!({
            "secret_ref_id": session_1.to_string(),
            "opaque_secret_ref": session_1.to_string(),
            "target_kind": "connector",
            "target_id": account_id.to_string(),
            "reason": "Import initial CLDB-452"
        }),
    ))
    .await
    .unwrap();

    let conn1 = cli
        .send_command(&cmd_env(
            &cli,
            0x4521_0004,
            None,
            account_id,
            Revision::INITIAL,
            "ConnectAccount",
            json!({
                "provider": "notion",
                "auth_mode": "secret_ref",
                "client_profile": "internal_token",
                "secret_ref_id": session_1.to_string(),
                "requested_scopes": ["read_content"]
            }),
        ))
        .await
        .unwrap();
    assert_eq!(conn1.state, ReceiptState::Completed);

    // Attacher une portée documentaire réelle au compte Notion existant.
    let assign_id = Uuid::from_u128(0x4520_B001_0000_4000_8000_0000_0000_0001);
    let assign_rcpt = cli
        .send_command(&cmd_env(
            &cli,
            0x4521_0005,
            Some(proj_id),
            assign_id,
            Revision::INITIAL,
            "AssignDocumentScope",
            json!({
                "connector_account_id": account_id.to_string(),
                "root": "/Specs/Notion",
                "access_mode": "read_only"
            }),
        ))
        .await
        .unwrap();
    assert_eq!(assign_rcpt.state, ReceiptState::Completed);

    let acc_before: ConnectorAccountProjection = serde_json::from_value(
        cli.query(&qry_env(
            0x4522_0001,
            None,
            "GetConnectorAccount",
            json!({ "connector_account_id": account_id.to_string() }),
        ))
        .await
        .unwrap()
        .result,
    )
    .unwrap();
    assert_eq!(acc_before.status, ConnectorAccountState::Active);
    assert_eq!(acc_before.auth_generation, 1);
    assert_eq!(acc_before.revision, 1);

    // 2. Régénération du jeton côté Notion -> TestConnectorAccount passe le compte en auth_required (rev=2).
    {
        notion_srv.state.lock().unwrap().expected_token = token_v2.clone();
    }
    cli.send_command(&cmd_env(
        &cli,
        0x4521_0006,
        None,
        account_id,
        Revision::new(1),
        "TestConnectorAccount",
        json!({
            "connector_account_id": account_id.to_string(),
            "provider": "notion",
            "auth_mode": "secret_ref",
            "bounded_check": true,
            "max_items": 10
        }),
    ))
    .await
    .unwrap();

    let list_acc_resp = cli
        .query(&qry_env(
            0x4522_0002,
            None,
            "ListConnectorAccounts",
            json!({}),
        ))
        .await
        .unwrap();
    let refs_before_resp = cli
        .query(&qry_env(
            0x4522_0003,
            None,
            "GetSecretReferenceStatus",
            json!({}),
        ))
        .await
        .unwrap();

    // 3. Conduire la vraie TUI sur les projections réelles du daemon pour réimporter et reconnecter.
    let mut tui = TuiState::new(TerminalCapabilities::default());
    tui.set_secret_vault(Arc::new(KeyringVaultBridge {
        keyring: Arc::clone(&keyring),
    }));
    let (tx, mut rx) = mpsc::channel::<BackendCommand>(64);
    let transport = Some(&tx);
    apply_backend_update_with_transport(
        &mut tui,
        BackendUpdate::Connected { cursor: None },
        transport,
    );
    apply_backend_update_with_transport(
        &mut tui,
        BackendUpdate::Lineage {
            authority_generation: cli.hello().authority_generation,
        },
        transport,
    );
    apply_backend_update_with_transport(
        &mut tui,
        BackendUpdate::QueryAnswered {
            operation: OperationName::ListConnectorAccounts,
            project_id: None,
            result: list_acc_resp.result,
            watermark: list_acc_resp.watermark,
        },
        transport,
    );
    apply_backend_update_with_transport(
        &mut tui,
        BackendUpdate::QueryAnswered {
            operation: OperationName::GetSecretReferenceStatus,
            project_id: None,
            result: refs_before_resp.result,
            watermark: refs_before_resp.watermark,
        },
        transport,
    );
    handle_terminal_event(&mut tui, key(KeyCode::Char('0')), transport);
    assert_eq!(tui.active_space, Space::Settings);
    tui.spaces.settings.pane = SettingsPane::ConnectorsOAuth;
    tui.spaces.settings.selected_connector = 0;
    tui.spaces.settings.secret_target_index = 1;
    while rx.try_recv().is_ok() {}

    // 3a. Réimport du jeton v2 depuis la TUI -> BeginSecretImport sur le vrai daemon.
    handle_terminal_event(&mut tui, key(KeyCode::Char('s')), transport);
    type_str(&mut tui, &token_v2, transport);
    handle_terminal_event(&mut tui, key(KeyCode::Enter), transport);
    let begin2_env = next_sent_command(&mut rx);
    assert_eq!(begin2_env.command_type, "BeginSecretImport");
    assert_ne!(
        begin2_env.aggregate_id, account_id,
        "CLDB-452: le second BeginSecretImport TUI sur le vrai daemon ne doit pas réutiliser account_id"
    );
    let begin2_rcpt = cli
        .send_command(&begin2_env)
        .await
        .expect("CLDB-452: BeginSecretImport rotatif doit être accepté par le vrai daemon");
    assert_eq!(begin2_rcpt.state, ReceiptState::Completed);

    // 3b. Retour du reçu au TUI -> écriture dans le LocalSecureKeyring partagé + SetSecretReference.
    apply_backend_update_with_transport(
        &mut tui,
        BackendUpdate::Receipt {
            receipt: begin2_rcpt,
        },
        transport,
    );
    let setref2_env = next_sent_command(&mut rx);
    assert_eq!(setref2_env.command_type, "SetSecretReference");
    let new_secret_ref_id = setref2_env
        .payload
        .get("secret_ref_id")
        .and_then(Value::as_str)
        .unwrap()
        .to_owned();
    assert_ne!(new_secret_ref_id, session_1.to_string());
    let setref2_rcpt = cli
        .send_command(&setref2_env)
        .await
        .expect("CLDB-452: SetSecretReference rotatif doit être accepté par le vrai daemon");
    assert_eq!(setref2_rcpt.state, ReceiptState::Completed);
    apply_backend_update_with_transport(
        &mut tui,
        BackendUpdate::Receipt {
            receipt: setref2_rcpt,
        },
        transport,
    );

    // 3c. Rafraîchir GetSecretReferenceStatus depuis le vrai daemon et reconnecter ('o'+'y').
    let refs_after_resp = cli
        .query(&qry_env(
            0x4522_0004,
            None,
            "GetSecretReferenceStatus",
            json!({}),
        ))
        .await
        .unwrap();
    apply_backend_update_with_transport(
        &mut tui,
        BackendUpdate::QueryAnswered {
            operation: OperationName::GetSecretReferenceStatus,
            project_id: None,
            result: refs_after_resp.result,
            watermark: refs_after_resp.watermark,
        },
        transport,
    );
    while rx.try_recv().is_ok() {}

    handle_terminal_event(&mut tui, key(KeyCode::Char('o')), transport);
    handle_terminal_event(&mut tui, key(KeyCode::Char('y')), transport);
    let recon_env = next_sent_command(&mut rx);
    assert_eq!(recon_env.command_type, "ConnectAccount");
    assert_ne!(
        recon_env.aggregate_id, account_id,
        "CLDB-452: ConnectAccount rotatif doit utiliser un aggregate_id neuf distinct de account_id"
    );
    assert_eq!(
        recon_env
            .payload
            .get("secret_ref_id")
            .and_then(Value::as_str),
        Some(new_secret_ref_id.as_str()),
        "CLDB-452: ConnectAccount rotatif doit transmettre la nouvelle référence active importée"
    );
    let recon_rcpt = cli
        .send_command(&recon_env)
        .await
        .expect("CLDB-452: ConnectAccount rotatif doit réussir sur le vrai daemon");
    assert_eq!(recon_rcpt.state, ReceiptState::Completed);

    // 4. Vérifications finales sur le vrai daemon : auth_generation=2 + portées conservées.
    let acc_after: ConnectorAccountProjection = serde_json::from_value(
        cli.query(&qry_env(
            0x4522_0005,
            None,
            "GetConnectorAccount",
            json!({ "connector_account_id": account_id.to_string() }),
        ))
        .await
        .unwrap()
        .result,
    )
    .unwrap();
    assert_eq!(acc_after.status, ConnectorAccountState::Active);
    assert_eq!(acc_after.auth_generation, 2);
    assert_eq!(acc_after.revision, 3);
    assert_eq!(
        acc_after.secret_ref_id.as_deref(),
        Some(new_secret_ref_id.as_str())
    );
    assert_eq!(
        acc_after.consented_scopes,
        vec![String::from("read_content")]
    );

    let assignments_after = cli
        .query(&qry_env(
            0x4522_0006,
            Some(proj_id),
            "ListAssignments",
            json!({}),
        ))
        .await
        .unwrap();
    let items = assignments_after
        .result
        .get("items")
        .and_then(Value::as_array)
        .expect("items ListAssignments");
    assert_eq!(
        items.len(),
        1,
        "CLDB-452: la portée documentaire existante doit être conservée après rotation"
    );
    assert_eq!(
        items[0].get("assignment_id").and_then(Value::as_str),
        Some(assign_id.to_string().as_str())
    );

    let refs_final = cli
        .query(&qry_env(
            0x4522_0007,
            None,
            "GetSecretReferenceStatus",
            json!({}),
        ))
        .await
        .unwrap();
    let ref_items = refs_final
        .result
        .get("items")
        .and_then(Value::as_array)
        .expect("items GetSecretReferenceStatus");
    let status_of = |id: &str| {
        ref_items
            .iter()
            .find(|r| r.get("secret_ref_id").and_then(Value::as_str) == Some(id))
            .and_then(|r| r.get("status").and_then(Value::as_str))
    };
    assert_eq!(status_of(&session_1.to_string()), Some("revoked_local"));
    assert_eq!(status_of(&new_secret_ref_id), Some("active"));

    handle.shutdown_graceful("cldb-452-done").await.unwrap();
}
