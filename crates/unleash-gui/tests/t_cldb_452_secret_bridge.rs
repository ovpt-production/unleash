// SPDX-License-Identifier: Apache-2.0
//! CLDB-452 : preuve sur le vrai hôte desktop Tauri (`GuiAppState`, `configure_builder`,
//! `SecretImportSessionRegistry`, `gui_complete_native_secret_import`) et `unleash-gui-core`
//! que `BeginSecretImport` connecteur lie `session_id` comme `secret_ref_id`, rejette tout
//! 3e UUID arbitraire et préserve la compatibilité `t_qualif_track_d`.
#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::too_many_lines,
    reason = "Test d'intégration Tauri CLDB-452"
)]

use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use chrono::Utc;
use serde_json::{Map, Value, json};
use tauri::Manager as _;
use tauri::ipc::InvokeBody;
use tauri::webview::InvokeRequest;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{UnixListener, UnixStream};
use tokio::task::JoinHandle;
use unleash_client::ClientConfig;
use unleash_domain::{
    AuthorityGeneration, CommandId, DaemonEpoch, DaemonInstanceId, ReceiptId, Revision, SecretRef,
    Sequence, StreamId,
};
use unleash_gui::{
    GuiAppState, GuiCommandInput, NativeSecretImportOutcome, NativeSecretImportState,
    PlatformSecretPromptReader, configure_builder,
};
use unleash_gui_core::extract_begin_secret_import_meta;
use unleash_platform::keyring::{ExposeSecret as _, KeyringPort, LocalSecureKeyring};
use unleash_platform::{ScriptedSecretPrompt, bind_private_unix_listener, verify_same_uid_peer};
use unleash_protocol::{
    ClientKind, CommandEnvelope, CommandReceipt, EventCursor, HelloRequest, HelloResponse,
    MAX_FRAME_BYTES, OperationName, ProtocolVersion, ReceiptState, from_json_str_strict,
};
use uuid::Uuid;

struct HostFixtureDaemon {
    socket_path: PathBuf,
    accept_task: JoinHandle<()>,
    _sandbox: tempfile::TempDir,
}

impl HostFixtureDaemon {
    fn start() -> Self {
        let sandbox = tempfile::Builder::new()
            .prefix("g")
            .rand_bytes(4)
            .tempdir()
            .expect("répertoire temporaire");
        let rdv = sandbox.path().join("r");
        unleash_platform::ensure_private_rendezvous_dir(&rdv).expect("rdv privé");
        let socket_path = rdv.join("daemon.sock");
        let std_listener = bind_private_unix_listener(&socket_path).expect("socket Unix");
        std_listener.set_nonblocking(true).expect("nonblocking");
        let listener = UnixListener::from_std(std_listener).expect("UnixListener");
        let seq = Arc::new(Mutex::new(1u64));
        let accept_task = tokio::spawn(async move {
            while let Ok((stream, _)) = listener.accept().await {
                let s = Arc::clone(&seq);
                tokio::spawn(async move {
                    let _ = serve_conn(stream, s).await;
                });
            }
        });
        Self {
            socket_path,
            accept_task,
            _sandbox: sandbox,
        }
    }

    fn gui_config(&self) -> ClientConfig {
        ClientConfig::new(self.socket_path.clone(), ClientKind::Gui, "0.1.0")
            .with_timeouts(Duration::from_secs(2), Duration::from_secs(2))
    }
}

impl Drop for HostFixtureDaemon {
    fn drop(&mut self) {
        self.accept_task.abort();
    }
}

async fn read_frame(stream: &mut UnixStream) -> std::io::Result<Option<String>> {
    let mut hdr = [0u8; 4];
    match stream.read_exact(&mut hdr).await {
        Ok(_) => {}
        Err(e) if e.kind() == std::io::ErrorKind::UnexpectedEof => return Ok(None),
        Err(e) => return Err(e),
    }
    let len = u32::from_be_bytes(hdr) as usize;
    assert!(len <= MAX_FRAME_BYTES);
    let mut body = vec![0u8; len];
    stream.read_exact(&mut body).await?;
    Ok(Some(String::from_utf8(body).expect("UTF-8")))
}

async fn write_json<T: serde::Serialize>(stream: &mut UnixStream, val: &T) -> std::io::Result<()> {
    let bytes = serde_json::to_vec(val).expect("json");
    let len = u32::try_from(bytes.len()).expect("u32");
    stream.write_all(&len.to_be_bytes()).await?;
    stream.write_all(&bytes).await?;
    stream.flush().await
}

async fn serve_conn(mut stream: UnixStream, seq: Arc<Mutex<u64>>) -> std::io::Result<()> {
    verify_same_uid_peer(&stream)
        .map_err(|e| std::io::Error::new(std::io::ErrorKind::PermissionDenied, e))?;
    let Some(hello_raw) = read_frame(&mut stream).await? else {
        return Ok(());
    };
    let _hello: HelloRequest = from_json_str_strict(&hello_raw)
        .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidData, e))?;
    let stream_id = StreamId::from_u128(0x4520_0D01_0000_4000_8000_0000_0000_0001);
    let auth_gen = AuthorityGeneration::from_u128(0x4520_2D00_0000_4000_8000_0000_0000_0001);
    write_json(
        &mut stream,
        &HelloResponse {
            protocol_version: ProtocolVersion,
            authority_generation: auth_gen,
            daemon_epoch: DaemonEpoch::new(1),
            daemon_instance_id: DaemonInstanceId::from_u128(0xD000_4520),
            stream_id,
            max_frame_bytes: u32::try_from(MAX_FRAME_BYTES).expect("u32"),
            suggested_segment_bytes: 32 * 1024,
            idempotency_retention_seconds: 604_800,
            capabilities: Vec::new(),
        },
    )
    .await?;

    while let Some(frame) = read_frame(&mut stream).await? {
        let cmd: CommandEnvelope = from_json_str_strict(&frame)
            .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidData, e))?;
        let next_seq = {
            let mut g = seq.lock().unwrap();
            let cur = *g;
            *g += 1;
            cur
        };
        write_json(
            &mut stream,
            &CommandReceipt {
                receipt_id: ReceiptId::from_u128(0x4520_9900 + u128::from(next_seq)),
                command_id: cmd.command_id,
                accepted_at: Utc::now(),
                aggregate_id: cmd.aggregate_id,
                new_revision: Revision::new(1),
                operation_id: None,
                state: ReceiptState::Accepted,
                event_cursor: EventCursor {
                    stream_id,
                    sequence: Sequence::new(next_seq),
                },
                result_ref: Some(format!("secret-import-session:{}", cmd.aggregate_id)),
            },
        )
        .await?;
    }
    Ok(())
}

fn connector_begin_payload(account_id: Uuid) -> Map<String, Value> {
    let mut payload = Map::new();
    payload.insert(String::from("namespace"), json!("connectors"));
    payload.insert(String::from("purpose"), json!("connector_auth"));
    payload.insert(String::from("secret_kind"), json!("bearer_token"));
    payload.insert(String::from("target_kind"), json!("connector"));
    payload.insert(String::from("target_id"), json!(account_id.to_string()));
    payload
}

fn invoke_complete(body: Value) -> InvokeRequest {
    InvokeRequest {
        cmd: String::from("gui_complete_native_secret_import"),
        callback: tauri::ipc::CallbackFn(1),
        error: tauri::ipc::CallbackFn(2),
        url: "tauri://localhost".parse().expect("url"),
        body: InvokeBody::Json(body),
        headers: tauri::http::HeaderMap::new(),
        invoke_key: tauri::test::INVOKE_KEY.to_owned(),
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn cldb_452_tauri_host_binds_session_id_for_connector_and_rejects_third_uuid() {
    let secret_v1 = ["tok", "cldb452", "tauri", "v1"].join("-");
    let secret_v2 = ["tok", "cldb452", "tauri", "v2"].join("-");
    let secret_compat = ["tok", "cldb452", "tauri", "compat"].join("-");
    let secret_prompt = ["tok", "cldb452", "tauri", "prompt"].join("-");

    let account_id = Uuid::from_u128(0x4520_A001_0000_4000_8000_0000_0000_0001);
    let session_1 = Uuid::from_u128(0x4520_0001_0000_4000_8000_0000_0000_0001);
    let session_2 = Uuid::from_u128(0x4520_0002_0000_4000_8000_0000_0000_0002);
    let session_3 = Uuid::from_u128(0x4520_0003_0000_4000_8000_0000_0000_0003);
    let session_prompt = Uuid::from_u128(0x4520_0004_0000_4000_8000_0000_0000_0004);
    let third_uuid = Uuid::from_u128(0x4520_DEAD_0000_4000_8000_0000_0000_BEEF);

    let daemon = HostFixtureDaemon::start();
    let prompt = ScriptedSecretPrompt::new();
    prompt.push_secret(&secret_v1);
    prompt.push_secret(&secret_v2);
    prompt.push_secret(&secret_compat);
    prompt.push_secret(&secret_prompt);
    let keyring = Arc::new(LocalSecureKeyring::new());
    let keyring_port: Arc<dyn KeyringPort> = Arc::clone(&keyring) as Arc<dyn KeyringPort>;
    let reader = Arc::new(PlatformSecretPromptReader::new(prompt));

    let gui_state = GuiAppState::new(Some(daemon.gui_config()))
        .with_secret_reader(Arc::clone(&reader) as Arc<_>)
        .with_secret_keyring(Arc::clone(&keyring_port));

    // 2. Session 1 (import initial connecteur) via vrai GuiAppState::submit_command
    gui_state
        .submit_command(
            OperationName::BeginSecretImport,
            GuiCommandInput {
                project_id: None,
                aggregate_id: session_1,
                expected_revision: 0,
                command_id: CommandId::from_u128(0x4520_C001_0000_4000_8000_0000_0000_0001),
                payload: connector_begin_payload(account_id),
            },
        )
        .await
        .expect("BeginSecretImport session_1");

    // Session 2 (rotation sur le même account_id)
    gui_state
        .submit_command(
            OperationName::BeginSecretImport,
            GuiCommandInput {
                project_id: None,
                aggregate_id: session_2,
                expected_revision: 0,
                command_id: CommandId::from_u128(0x4520_C002_0000_4000_8000_0000_0000_0002),
                payload: connector_begin_payload(account_id),
            },
        )
        .await
        .expect("BeginSecretImport session_2");

    // Session 3 (compatibilité t_qualif_track_d : target_id accepté)
    gui_state
        .submit_command(
            OperationName::BeginSecretImport,
            GuiCommandInput {
                project_id: None,
                aggregate_id: session_3,
                expected_revision: 0,
                command_id: CommandId::from_u128(0x4520_C003_0000_4000_8000_0000_0000_0003),
                payload: connector_begin_payload(account_id),
            },
        )
        .await
        .expect("BeginSecretImport session_3");

    // Session 4 (native_os_prompt sans target_id)
    let mut prompt_payload = Map::new();
    prompt_payload.insert(String::from("namespace"), json!("providers.openai"));
    prompt_payload.insert(String::from("purpose"), json!("api_key"));
    prompt_payload.insert(String::from("target_kind"), json!("native_os_prompt"));
    gui_state
        .submit_command(
            OperationName::BeginSecretImport,
            GuiCommandInput {
                project_id: None,
                aggregate_id: session_prompt,
                expected_revision: 0,
                command_id: CommandId::from_u128(0x4520_C004_0000_4000_8000_0000_0000_0004),
                payload: prompt_payload,
            },
        )
        .await
        .expect("BeginSecretImport session_prompt");

    let app = configure_builder(tauri::test::mock_builder(), gui_state)
        .build(tauri::test::mock_context(tauri::test::noop_assets()))
        .expect("app Tauri");
    let main_win = app.get_webview_window("main").unwrap_or_else(|| {
        tauri::WebviewWindowBuilder::new(&app, "main", tauri::WebviewUrl::default())
            .build()
            .expect("fenêtre main")
    });

    // 3. Un 3e UUID arbitraire sur session_1 doit être rejeté fail-closed sans consommer la saisie
    let err_third = tauri::test::get_ipc_response(
        &main_win,
        invoke_complete(json!({
            "input": {
                "import_session_id": session_1.to_string(),
                "secret_ref_id": third_uuid.to_string(),
                "prompt_label": "connectors (connector_auth)",
                "purpose": "connector_auth",
                "max_bytes": null
            }
        })),
    )
    .expect_err("CLDB-452: un 3e UUID arbitraire doit être rejeté par l'hôte Tauri");
    assert!(!err_third.to_string().contains(&secret_v1));
    assert!(
        keyring
            .load(&SecretRef::new(third_uuid.to_string()).unwrap())
            .is_err()
    );

    // 4. session_1 comme secret_ref_id (contrat NativeSecretsSettings.tsx) doit réussir
    let resp1 = tauri::test::get_ipc_response(
        &main_win,
        invoke_complete(json!({
            "input": {
                "import_session_id": session_1.to_string(),
                "secret_ref_id": session_1.to_string(),
                "prompt_label": "connectors (connector_auth)",
                "purpose": "connector_auth",
                "max_bytes": null
            }
        })),
    )
    .expect("CLDB-452: l'hôte Tauri doit accepter session_id comme secret_ref_id pour BeginSecretImport connecteur");
    let out1: NativeSecretImportOutcome =
        serde_json::from_value(resp1.deserialize::<Value>().unwrap()).unwrap();
    assert_eq!(out1.state, NativeSecretImportState::Completed);
    assert_eq!(out1.secret_ref_id, session_1.to_string());
    assert_eq!(
        keyring
            .load(&SecretRef::new(session_1.to_string()).unwrap())
            .unwrap()
            .expose_secret(),
        secret_v1
    );

    // Rejeu refusé sur session_1 (même avec account_id)
    assert!(
        tauri::test::get_ipc_response(
            &main_win,
            invoke_complete(json!({
                "input": {
                    "import_session_id": session_1.to_string(),
                    "secret_ref_id": account_id.to_string(),
                    "prompt_label": "connectors (connector_auth)",
                    "purpose": "connector_auth",
                    "max_bytes": null
                }
            })),
        )
        .is_err()
    );

    // 5. Rotation session_2 sur le même account_id réussit sans écraser session_1
    let resp2 = tauri::test::get_ipc_response(
        &main_win,
        invoke_complete(json!({
            "input": {
                "import_session_id": session_2.to_string(),
                "secret_ref_id": session_2.to_string(),
                "prompt_label": "connectors (connector_auth)",
                "purpose": "connector_auth",
                "max_bytes": null
            }
        })),
    )
    .expect("CLDB-452: second import connecteur session_2 doit réussir");
    let out2: NativeSecretImportOutcome =
        serde_json::from_value(resp2.deserialize::<Value>().unwrap()).unwrap();
    assert_eq!(out2.state, NativeSecretImportState::Completed);
    assert_eq!(
        keyring
            .load(&SecretRef::new(session_2.to_string()).unwrap())
            .unwrap()
            .expose_secret(),
        secret_v2
    );
    assert_eq!(
        keyring
            .load(&SecretRef::new(session_1.to_string()).unwrap())
            .unwrap()
            .expose_secret(),
        secret_v1
    );

    // 6. Compatibilité t_qualif_track_d : session_3 accepte target_id=account_id tout en rejetant third_uuid
    assert!(
        tauri::test::get_ipc_response(
            &main_win,
            invoke_complete(json!({
                "input": {
                    "import_session_id": session_3.to_string(),
                    "secret_ref_id": third_uuid.to_string(),
                    "prompt_label": "connectors (connector_auth)",
                    "purpose": "connector_auth",
                    "max_bytes": null
                }
            })),
        )
        .is_err()
    );
    let resp3 = tauri::test::get_ipc_response(
        &main_win,
        invoke_complete(json!({
            "input": {
                "import_session_id": session_3.to_string(),
                "secret_ref_id": account_id.to_string(),
                "prompt_label": "connectors (connector_auth)",
                "purpose": "connector_auth",
                "max_bytes": null
            }
        })),
    )
    .expect("CLDB-452: compatibilité legacy target_id (t_qualif_track_d) doit être préservée");
    let out3: NativeSecretImportOutcome =
        serde_json::from_value(resp3.deserialize::<Value>().unwrap()).unwrap();
    assert_eq!(out3.state, NativeSecretImportState::Completed);
    assert_eq!(
        keyring
            .load(&SecretRef::new(account_id.to_string()).unwrap())
            .unwrap()
            .expose_secret(),
        secret_compat
    );

    // 7. native_os_prompt reste strictement lié à session_prompt
    assert!(
        tauri::test::get_ipc_response(
            &main_win,
            invoke_complete(json!({
                "input": {
                    "import_session_id": session_prompt.to_string(),
                    "secret_ref_id": third_uuid.to_string(),
                    "prompt_label": "providers.openai (api_key)",
                    "purpose": "api_key",
                    "max_bytes": null
                }
            })),
        )
        .is_err()
    );
    let resp4 = tauri::test::get_ipc_response(
        &main_win,
        invoke_complete(json!({
            "input": {
                "import_session_id": session_prompt.to_string(),
                "secret_ref_id": session_prompt.to_string(),
                "prompt_label": "providers.openai (api_key)",
                "purpose": "api_key",
                "max_bytes": null
            }
        })),
    )
    .expect("native_os_prompt lié à session_prompt doit réussir");
    let out4: NativeSecretImportOutcome =
        serde_json::from_value(resp4.deserialize::<Value>().unwrap()).unwrap();
    assert_eq!(out4.state, NativeSecretImportState::Completed);
    assert_eq!(
        keyring
            .load(&SecretRef::new(session_prompt.to_string()).unwrap())
            .unwrap()
            .expose_secret(),
        secret_prompt
    );

    // 8. Contrat unleash-gui-core : BeginSecretImport connecteur lie target_ref = session_id (aligne aussi unleash-web)
    let meta = extract_begin_secret_import_meta(
        OperationName::BeginSecretImport,
        &connector_begin_payload(account_id),
        session_1,
    )
    .expect("BeginSecretImportMeta attendu");
    assert_eq!(
        meta.target_ref,
        session_1.to_string(),
        "CLDB-452: extract_begin_secret_import_meta connecteur doit lier target_ref à session_id"
    );
}
