// SPDX-License-Identifier: Apache-2.0
#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing
)]

use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

use chrono::Utc;
use serde_json::{Map, json};
use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};
use tokio::net::{UnixListener, UnixStream};
use tokio::sync::{Mutex, oneshot};
use tokio::task::JoinHandle;
use unleash_client::{ClientConfig, CommandCorrelationQueue, CorrelationState};
use unleash_domain::{
    AuthorityGeneration, CommandId, DaemonEpoch, DaemonInstanceId, OperationId, ReceiptId,
    Sequence, StreamId,
};
use unleash_gui_core::{GuiCommandInput, PresentationCore, StreamLimits};
use unleash_platform::{bind_private_unix_listener, verify_same_uid_peer};
use unleash_protocol::{
    ClientKind, ClientUploadSegment, CommandEnvelope, CommandReceipt, EventCursor, HelloRequest,
    HelloResponse, MAX_FRAME_BYTES, OperationName, ProtocolVersion, ReceiptState,
    from_json_str_strict,
};
use uuid::Uuid;

struct BarrierDaemon {
    socket_path: PathBuf,
    upload_segments_seen: Arc<AtomicUsize>,
    accept_task: JoinHandle<()>,
    _sandbox: tempfile::TempDir,
}

impl Drop for BarrierDaemon {
    fn drop(&mut self) {
        self.accept_task.abort();
    }
}

impl BarrierDaemon {
    fn start(
        slow_cmd: CommandId,
        entered_tx: oneshot::Sender<()>,
        release_rx: oneshot::Receiver<()>,
    ) -> Self {
        let sandbox = tempfile::Builder::new()
            .prefix("c")
            .rand_bytes(3)
            .tempdir()
            .expect("temp dir");
        let rdv = sandbox.path().join("r");
        unleash_platform::ensure_private_rendezvous_dir(&rdv).expect("rdv");
        let socket_path = rdv.join("d.s");
        let std_listener = bind_private_unix_listener(&socket_path).expect("unix bind");
        std_listener.set_nonblocking(true).expect("nonblocking");
        let listener = UnixListener::from_std(std_listener).expect("tokio listener");

        let entered_slot = Arc::new(Mutex::new(Some(entered_tx)));
        let release_slot = Arc::new(Mutex::new(Some(release_rx)));
        let upload_segments_seen = Arc::new(AtomicUsize::new(0));
        let segments_bg = Arc::clone(&upload_segments_seen);
        let active_stream = StreamId::from_u128(0xC1D8_0405);

        let accept_task = tokio::spawn(async move {
            while let Ok((stream, _)) = listener.accept().await {
                let entered = Arc::clone(&entered_slot);
                let release = Arc::clone(&release_slot);
                let segments = Arc::clone(&segments_bg);
                tokio::spawn(async move {
                    let _ = handle_barrier_conn(
                        stream,
                        active_stream,
                        slow_cmd,
                        entered,
                        release,
                        segments,
                    )
                    .await;
                });
            }
        });

        Self {
            socket_path,
            upload_segments_seen,
            accept_task,
            _sandbox: sandbox,
        }
    }

    fn client_config(&self) -> ClientConfig {
        ClientConfig::new(self.socket_path.clone(), ClientKind::Gui, "1.0.0")
            .with_timeouts(Duration::from_secs(5), Duration::from_secs(5))
    }
}

async fn read_frame(stream: &mut UnixStream) -> std::io::Result<Option<String>> {
    let mut header = [0u8; 4];
    match stream.read_exact(&mut header).await {
        Ok(_) => {}
        Err(e) if e.kind() == std::io::ErrorKind::UnexpectedEof => return Ok(None),
        Err(e) => return Err(e),
    }
    let len = u32::from_be_bytes(header) as usize;
    let mut body = vec![0u8; len];
    stream.read_exact(&mut body).await?;
    Ok(Some(String::from_utf8(body).expect("utf8")))
}

async fn write_json<T: serde::Serialize>(
    stream: &mut UnixStream,
    value: &T,
) -> std::io::Result<()> {
    let bytes = serde_json::to_vec(value).expect("serialize");
    let len = u32::try_from(bytes.len()).expect("u32 len");
    stream.write_all(&len.to_be_bytes()).await?;
    stream.write_all(&bytes).await?;
    stream.flush().await
}

async fn handle_barrier_conn(
    mut stream: UnixStream,
    active_stream: StreamId,
    slow_cmd: CommandId,
    entered_slot: Arc<Mutex<Option<oneshot::Sender<()>>>>,
    release_slot: Arc<Mutex<Option<oneshot::Receiver<()>>>>,
    upload_segments_seen: Arc<AtomicUsize>,
) -> std::io::Result<()> {
    verify_same_uid_peer(&stream)
        .map_err(|e| std::io::Error::new(std::io::ErrorKind::PermissionDenied, e))?;
    let Some(hello_raw) = read_frame(&mut stream).await? else {
        return Ok(());
    };
    let _hello: HelloRequest = from_json_str_strict(&hello_raw)
        .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidData, e))?;

    let hello_resp = HelloResponse {
        protocol_version: ProtocolVersion,
        authority_generation: AuthorityGeneration::from_u128(0x4050_0001),
        daemon_epoch: DaemonEpoch::new(1),
        daemon_instance_id: DaemonInstanceId::from_u128(0xD405_0001),
        stream_id: active_stream,
        max_frame_bytes: u32::try_from(MAX_FRAME_BYTES).expect("u32"),
        suggested_segment_bytes: 32 * 1024,
        idempotency_retention_seconds: 604_800,
        capabilities: vec![String::from("core_v2"), String::from("events")],
    };
    write_json(&mut stream, &hello_resp).await?;

    while let Some(raw) = read_frame(&mut stream).await? {
        if from_json_str_strict::<ClientUploadSegment>(&raw).is_ok() {
            upload_segments_seen.fetch_add(1, Ordering::SeqCst);
            continue;
        }
        let Ok(cmd) = from_json_str_strict::<CommandEnvelope>(&raw) else {
            break;
        };
        if cmd.command_id == slow_cmd {
            if let Some(tx) = entered_slot.lock().await.take() {
                let _ = tx.send(());
            }
            let rx = release_slot.lock().await.take();
            if let Some(rx) = rx {
                let _ = rx.await;
            }
        }
        let receipt = CommandReceipt {
            receipt_id: ReceiptId::from_u128(0x9405_0001),
            command_id: cmd.command_id,
            accepted_at: Utc::now(),
            aggregate_id: cmd.aggregate_id,
            new_revision: cmd.expected_revision.next(),
            operation_id: Some(OperationId::from_u128(0x8405_0001)),
            state: ReceiptState::Accepted,
            event_cursor: EventCursor::new(active_stream, Sequence::new(1)),
            result_ref: Some(String::from("ok")),
        };
        write_json(&mut stream, &receipt).await?;
    }
    Ok(())
}

#[tokio::test]
async fn cldb_405_commande_lente_operateur_ne_bloque_pas_autre_operateur() {
    let alice_cmd = CommandId::from_u128(0xA405_0001);
    let bob_cmd = CommandId::from_u128(0xB405_0001);
    let (entered_tx, entered_rx) = oneshot::channel();
    let (release_tx, release_rx) = oneshot::channel();
    let daemon = BarrierDaemon::start(alice_cmd, entered_tx, release_rx);

    let queue_dir = tempfile::tempdir().expect("queue dir");
    let queue_path = queue_dir.path().join("correlation.json");
    let queue = CommandCorrelationQueue::open_or_create(queue_path.clone()).expect("open queue");
    let core = Arc::new(PresentationCore::new(
        Some(daemon.client_config()),
        queue,
        StreamLimits::default(),
    ));

    let core_alice = Arc::clone(&core);
    let alice_task = tokio::spawn(async move {
        let mut payload = Map::new();
        payload.insert(String::from("name"), json!("Projet lent"));
        core_alice
            .submit_command_as_operator(
                OperationName::CreateProject,
                GuiCommandInput {
                    project_id: None,
                    aggregate_id: Uuid::from_u128(0x1405_0001),
                    expected_revision: 0,
                    command_id: alice_cmd,
                    payload,
                },
                Some("oidc:alice"),
            )
            .await
    });

    tokio::time::timeout(Duration::from_secs(2), entered_rx)
        .await
        .expect("la commande lente d'alice doit atteindre le daemon")
        .expect("barrier");

    let mut bob_payload = Map::new();
    bob_payload.insert(String::from("name"), json!("Projet rapide"));
    let bob_res = tokio::time::timeout(
        Duration::from_secs(2),
        core.submit_command_as_operator(
            OperationName::CreateProject,
            GuiCommandInput {
                project_id: None,
                aggregate_id: Uuid::from_u128(0x2405_0001),
                expected_revision: 0,
                command_id: bob_cmd,
                payload: bob_payload,
            },
            Some("oidc:bob"),
        ),
    )
    .await;

    // Libère Alice avant d'asserter pour ne laisser aucune tâche bloquée en cas d'échec RED.
    let _ = release_tx.send(());
    let alice_res = tokio::time::timeout(Duration::from_secs(2), alice_task)
        .await
        .expect("alice doit se terminer apres liberation")
        .expect("join alice");

    let (bob_receipt, _) = bob_res
        .expect("bob ne doit pas etre bloque par le verrou correlation_queue tenu par alice")
        .expect("bob doit reussir");
    assert_eq!(bob_receipt.command_id, bob_cmd);

    let (alice_receipt, _) = alice_res.expect("alice doit reussir apres liberation");
    assert_eq!(alice_receipt.command_id, alice_cmd);

    let reloaded = CommandCorrelationQueue::open_or_create(queue_path).expect("reload queue");
    assert!(
        matches!(
            reloaded.get(alice_cmd).map(|e| &e.state),
            Some(CorrelationState::Confirmed { .. })
        ),
        "alice doit etre confirmee dans la file de correlation"
    );
    assert!(
        matches!(
            reloaded.get(bob_cmd).map(|e| &e.state),
            Some(CorrelationState::Confirmed { .. })
        ),
        "bob doit etre confirme dans la file de correlation"
    );
}

#[tokio::test]
async fn cldb_405_upload_lent_operateur_ne_bloque_pas_autre_operateur() {
    let alice_cmd = CommandId::from_u128(0xA405_0002);
    let bob_cmd = CommandId::from_u128(0xB405_0002);
    let (entered_tx, entered_rx) = oneshot::channel();
    let (release_tx, release_rx) = oneshot::channel();
    let daemon = BarrierDaemon::start(alice_cmd, entered_tx, release_rx);

    let queue_dir = tempfile::tempdir().expect("queue dir");
    let queue_path = queue_dir.path().join("correlation.json");
    let queue = CommandCorrelationQueue::open_or_create(queue_path.clone()).expect("open queue");
    let core = Arc::new(PresentationCore::new(
        Some(daemon.client_config()),
        queue,
        StreamLimits::default(),
    ));

    let core_alice = Arc::clone(&core);
    let alice_task = tokio::spawn(async move {
        let mut payload = Map::new();
        payload.insert(
            String::from("source"),
            json!({
                "kind": "client_upload_inline",
                "csv_utf8": "id,label\n1,slow\n",
            }),
        );
        core_alice
            .submit_command_as_operator(
                OperationName::ImportAutomationData,
                GuiCommandInput {
                    project_id: None,
                    aggregate_id: Uuid::from_u128(0x1405_0002),
                    expected_revision: 0,
                    command_id: alice_cmd,
                    payload,
                },
                Some("oidc:alice"),
            )
            .await
    });

    tokio::time::timeout(Duration::from_secs(2), entered_rx)
        .await
        .expect("l'upload lent d'alice doit atteindre le daemon")
        .expect("barrier");

    let mut bob_payload = Map::new();
    bob_payload.insert(String::from("name"), json!("Projet rapide apres upload"));
    let bob_res = tokio::time::timeout(
        Duration::from_secs(2),
        core.submit_command_as_operator(
            OperationName::CreateProject,
            GuiCommandInput {
                project_id: None,
                aggregate_id: Uuid::from_u128(0x2405_0002),
                expected_revision: 0,
                command_id: bob_cmd,
                payload: bob_payload,
            },
            Some("oidc:bob"),
        ),
    )
    .await;

    let _ = release_tx.send(());
    let alice_res = tokio::time::timeout(Duration::from_secs(2), alice_task)
        .await
        .expect("alice upload doit se terminer")
        .expect("join alice");

    let (bob_receipt, _) = bob_res
        .expect("bob ne doit pas etre bloque pendant l'upload en vol d'alice")
        .expect("bob doit reussir");
    assert_eq!(bob_receipt.command_id, bob_cmd);

    let (alice_receipt, _) = alice_res.expect("alice upload doit reussir");
    assert_eq!(alice_receipt.command_id, alice_cmd);
    assert!(
        daemon.upload_segments_seen.load(Ordering::SeqCst) >= 1,
        "au moins un segment ClientUploadSegment doit avoir ete transmis"
    );

    let reloaded = CommandCorrelationQueue::open_or_create(queue_path).expect("reload queue");
    assert!(matches!(
        reloaded.get(alice_cmd).map(|e| &e.state),
        Some(CorrelationState::Confirmed { .. })
    ));
}
