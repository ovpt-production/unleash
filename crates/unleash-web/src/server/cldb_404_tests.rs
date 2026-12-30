// SPDX-License-Identifier: Apache-2.0
#![allow(clippy::too_many_lines, clippy::field_reassign_with_default)]
#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing
)]

use std::os::unix::fs::PermissionsExt as _;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use chrono::Utc;
use serde_json::{Map, json};
use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};
use tokio::net::{TcpStream, UnixListener, UnixStream};
use tokio::sync::{mpsc, oneshot};
use tokio::task::JoinHandle;
use unleash_client::ClientConfig;
use unleash_domain::{
    AuthorityGeneration, DaemonEpoch, DaemonInstanceId, ProjectId, ReceiptId, Revision, Sequence,
    Sha256Digest, StreamId,
};
use unleash_platform::{bind_private_unix_listener, verify_same_uid_peer};
use unleash_protocol::{
    ClientKind, EventCausation, EventCursor, EventEnvelope, HelloRequest, HelloResponse,
    MAX_FRAME_BYTES, ProtocolVersion, QueryEnvelope, QueryResponse, Sensitivity,
    SubscribeEventsFrame, SubscribeEventsRequest, from_json_str_strict,
};
use uuid::Uuid;

use super::*;
use crate::auth::aiguard_proxy::{
    AIGUARD_AUTH_VERSION_V3, AiGuardRequestSignatureInput, EMPTY_BODY_SHA256_HEX,
    HEADER_AIGUARD_AUTH_SIG, HEADER_AIGUARD_AUTH_TS, HEADER_AIGUARD_AUTH_VERSION,
    HEADER_AIGUARD_BODY_SHA256, HEADER_AIGUARD_GENERATION, HEADER_AIGUARD_NONCE,
    HEADER_AIGUARD_OWNER_DISPLAY_NAME, HEADER_AIGUARD_OWNER_PRINCIPAL, HEADER_AIGUARD_TENANT_ID,
    HEADER_AIGUARD_WORKSPACE_ID, compute_aiguard_request_hmac_v3,
};
use crate::config::{PersistentConfinedUiConfig, WebAuthConfig};
use crate::{CSRF_HEADER_NAME, LOCAL_SESSION_COOKIE_NAME};

struct PushFixtureDaemon {
    socket_path: PathBuf,
    push_tx: mpsc::UnboundedSender<String>,
    accept_task: JoinHandle<()>,
    _sandbox: tempfile::TempDir,
}

impl Drop for PushFixtureDaemon {
    fn drop(&mut self) {
        self.accept_task.abort();
    }
}

impl PushFixtureDaemon {
    fn start() -> Self {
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

        let (push_tx, push_rx) = mpsc::unbounded_channel::<String>();
        let shared_rx = Arc::new(tokio::sync::Mutex::new(push_rx));
        let active_stream = StreamId::from_u128(0xC1D8_0404);
        let accept_task = tokio::spawn(async move {
            while let Ok((stream, _)) = listener.accept().await {
                let rx = Arc::clone(&shared_rx);
                tokio::spawn(async move {
                    let _ = handle_push_conn(stream, active_stream, rx).await;
                });
            }
        });

        Self {
            socket_path,
            push_tx,
            accept_task,
            _sandbox: sandbox,
        }
    }

    fn client_config(&self) -> ClientConfig {
        ClientConfig::new(self.socket_path.clone(), ClientKind::Gui, "1.0.0")
            .with_timeouts(Duration::from_secs(3), Duration::from_secs(3))
    }

    fn push_event_type(&self, event_type: &str) {
        let _ = self.push_tx.send(event_type.to_owned());
    }
}

async fn read_ipc_frame(stream: &mut UnixStream) -> std::io::Result<Option<String>> {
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

async fn write_ipc_json<T: serde::Serialize>(
    stream: &mut UnixStream,
    value: &T,
) -> std::io::Result<()> {
    let bytes = serde_json::to_vec(value).expect("serialize");
    let len = u32::try_from(bytes.len()).expect("u32 len");
    stream.write_all(&len.to_be_bytes()).await?;
    stream.write_all(&bytes).await?;
    stream.flush().await
}

fn build_event(stream_id: StreamId, seq: u64, event_type: String) -> EventEnvelope {
    EventEnvelope {
        event_id: Uuid::from_u128(0xE404_0000 + u128::from(seq)),
        stream_id,
        sequence: Sequence::new(seq),
        event_type,
        schema_version: 1,
        occurred_at: Utc::now(),
        recorded_at: Utc::now(),
        project_id: Some(ProjectId::from_u128(1)),
        aggregate_id: Uuid::from_u128(1),
        aggregate_revision: Revision::new(seq),
        actor_ref: String::from("uid:1000"),
        correlation_id: Uuid::from_u128(0xC404_0000 + u128::from(seq)),
        causation: EventCausation::from_command_receipt(ReceiptId::from_u128(1)),
        command_id: None,
        payload_hash: Sha256Digest::from_bytes(b"cldb-404"),
        payload: Map::new(),
        sensitivity: Sensitivity::Restricted,
    }
}

async fn handle_push_conn(
    mut stream: UnixStream,
    active_stream: StreamId,
    push_rx: Arc<tokio::sync::Mutex<mpsc::UnboundedReceiver<String>>>,
) -> std::io::Result<()> {
    verify_same_uid_peer(&stream)
        .map_err(|e| std::io::Error::new(std::io::ErrorKind::PermissionDenied, e))?;
    let Some(hello_raw) = read_ipc_frame(&mut stream).await? else {
        return Ok(());
    };
    let _hello: HelloRequest = from_json_str_strict(&hello_raw)
        .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidData, e))?;

    let hello_resp = HelloResponse {
        protocol_version: ProtocolVersion,
        authority_generation: AuthorityGeneration::from_u128(0x4040_0001),
        daemon_epoch: DaemonEpoch::new(1),
        daemon_instance_id: DaemonInstanceId::from_u128(0xD404_0001),
        stream_id: active_stream,
        max_frame_bytes: u32::try_from(MAX_FRAME_BYTES).expect("u32"),
        suggested_segment_bytes: 32 * 1024,
        idempotency_retention_seconds: 604_800,
        capabilities: vec![String::from("core_v2"), String::from("events")],
    };
    write_ipc_json(&mut stream, &hello_resp).await?;

    while let Some(raw) = read_ipc_frame(&mut stream).await? {
        if let Ok(query) = from_json_str_strict::<QueryEnvelope>(&raw) {
            let resp = QueryResponse {
                request_id: query.request_id,
                watermark: Some(EventCursor::new(active_stream, Sequence::new(1))),
                result: json!({ "query_type": query.query_type, "mode": "ready" }),
            };
            write_ipc_json(&mut stream, &resp).await?;
        } else if let Ok(sub) = from_json_str_strict::<SubscribeEventsRequest>(&raw) {
            let mut seq = sub.after_sequence.as_u64() + 1;
            let mut guard = push_rx.lock().await;
            while let Some(event_type) = guard.recv().await {
                let frame = SubscribeEventsFrame::Events {
                    events: vec![build_event(active_stream, seq, event_type)],
                    cursor: EventCursor::new(active_stream, Sequence::new(seq)),
                };
                if write_ipc_json(&mut stream, &frame).await.is_err() {
                    break;
                }
                seq += 1;
            }
            break;
        }
    }
    Ok(())
}

async fn start_server_with_sessions(
    daemon: &PushFixtureDaemon,
    sessions: Arc<SessionStore>,
) -> (SocketAddr, oneshot::Sender<()>, JoinHandle<()>) {
    let mut cfg = WebConfig::default();
    cfg.listen_addr = "127.0.0.1:0".parse().expect("addr");
    cfg.auth_mode = AuthMode::None;
    let options = WebServerOptions {
        heartbeat_interval: Duration::from_millis(40),
        ..Default::default()
    };
    let mut server = WebServer::bind(cfg, daemon.client_config(), options)
        .await
        .expect("bind");
    let app = Arc::into_inner(server.state).expect("unique app state");
    let replaced = WebAppState { sessions, ..app };
    server.state = Arc::new(replaced);
    let addr = server.local_addr();
    let (tx, rx) = oneshot::channel::<()>();
    let task = tokio::spawn(async move {
        let _ = server
            .serve_until(async move {
                let _ = rx.await;
            })
            .await;
    });
    (addr, tx, task)
}

async fn read_until_marker(stream: &mut TcpStream, acc: &mut String, marker: &str) {
    let mut buf = [0u8; 4096];
    let deadline = tokio::time::Instant::now() + Duration::from_secs(3);
    while !acc.contains(marker) {
        let rem = deadline.saturating_duration_since(tokio::time::Instant::now());
        assert!(
            !rem.is_zero(),
            "delai depasse en attendant `{marker}`; recu: {acc}"
        );
        let n = tokio::time::timeout(rem, stream.read(&mut buf))
            .await
            .expect("timeout lecture SSE")
            .expect("read SSE");
        assert!(
            n > 0,
            "flux SSE ferme avant reception de `{marker}`; recu: {acc}"
        );
        acc.push_str(&String::from_utf8_lossy(&buf[..n]));
    }
}

async fn send_status_query(addr: SocketAddr, cookie: &str, csrf: &str) -> String {
    let mut tcp = TcpStream::connect(addr).await.expect("connect query");
    let req = format!(
        "POST /api/v1/query/GetDaemonStatus HTTP/1.1\r\n\
         Host: {addr}\r\n\
         Origin: http://{addr}\r\n\
         Cookie: {LOCAL_SESSION_COOKIE_NAME}={cookie}\r\n\
         {CSRF_HEADER_NAME}: {csrf}\r\n\
         Content-Type: application/json\r\n\
         Content-Length: 2\r\n\
         Connection: close\r\n\r\n{{}}"
    );
    tcp.write_all(req.as_bytes()).await.expect("write query");
    let mut resp = Vec::new();
    tokio::time::timeout(Duration::from_secs(2), tcp.read_to_end(&mut resp))
        .await
        .expect("timeout query")
        .expect("read query");
    String::from_utf8_lossy(&resp).into_owned()
}

#[tokio::test]
async fn cldb_404_sse_ferme_flux_apres_expiration_absolue_session() {
    let daemon = PushFixtureDaemon::start();
    let sessions = Arc::new(SessionStore::new(
        Duration::from_millis(260),
        Duration::from_millis(260),
    ));
    let created = sessions
        .create_or_rotate(None, String::from("oidc:alice"), None)
        .expect("create session")
        .created;
    let (addr, shutdown_tx, server_task) =
        start_server_with_sessions(&daemon, Arc::clone(&sessions)).await;

    let mut sse = TcpStream::connect(addr).await.expect("connect SSE");
    let sse_req = format!(
        "GET /api/v1/events HTTP/1.1\r\n\
         Host: {addr}\r\n\
         Origin: http://{addr}\r\n\
         Cookie: {LOCAL_SESSION_COOKIE_NAME}={}\r\n\
         {CSRF_HEADER_NAME}: {}\r\n\
         Connection: close\r\n\r\n",
        created.cookie_token.as_str(),
        created.snapshot.csrf_token.as_str(),
    );
    sse.write_all(sse_req.as_bytes()).await.expect("write SSE");

    let mut received = String::new();
    read_until_marker(&mut sse, &mut received, "snapshot_loaded").await;

    // Témoin nominal : avant expiration, un événement poussé arrive sur le flux SSE.
    daemon.push_event_type("CLDB404_EVENT_AVANT_EXPIRATION");
    read_until_marker(&mut sse, &mut received, "CLDB404_EVENT_AVANT_EXPIRATION").await;

    // Laisse expirer la durée absolue de session (260 ms) et confirme le 401 ordinaire.
    tokio::time::sleep(Duration::from_millis(340)).await;
    let ordinary = send_status_query(
        addr,
        created.cookie_token.as_str(),
        created.snapshot.csrf_token.as_str(),
    )
    .await;
    assert!(
        ordinary.starts_with("HTTP/1.1 401 "),
        "une requete ordinaire apres expiration doit recevoir 401, recu: {ordinary}"
    );

    // Pousse un événement sensible après expiration : le flux SSE doit se fermer sans le livrer.
    daemon.push_event_type("CLDB404_CANARI_APRES_EXPIRATION");
    let mut tail = Vec::new();
    let eof_res = tokio::time::timeout(Duration::from_secs(2), sse.read_to_end(&mut tail)).await;
    let tail_str = String::from_utf8_lossy(&tail);
    assert!(
        !tail_str.contains("CLDB404_CANARI_APRES_EXPIRATION"),
        "le flux SSE a livre un evenement apres expiration absolue de la session"
    );
    assert!(
        eof_res.is_ok(),
        "le flux SSE est reste ouvert apres expiration absolue de la session"
    );

    let _ = shutdown_tx.send(());
    let _ = tokio::time::timeout(Duration::from_secs(2), server_task).await;
}

#[tokio::test]
async fn cldb_404_sse_ferme_flux_apres_expiration_inactivite_session() {
    let daemon = PushFixtureDaemon::start();
    let sessions = Arc::new(SessionStore::new(
        Duration::from_secs(30),
        Duration::from_millis(220),
    ));
    let created = sessions
        .create_or_rotate(None, String::from("oidc:bob"), None)
        .expect("create session")
        .created;
    let (addr, shutdown_tx, server_task) =
        start_server_with_sessions(&daemon, Arc::clone(&sessions)).await;

    let mut sse = TcpStream::connect(addr).await.expect("connect SSE");
    let sse_req = format!(
        "GET /api/v1/events HTTP/1.1\r\n\
         Host: {addr}\r\n\
         Origin: http://{addr}\r\n\
         Cookie: {LOCAL_SESSION_COOKIE_NAME}={}\r\n\
         {CSRF_HEADER_NAME}: {}\r\n\
         Connection: close\r\n\r\n",
        created.cookie_token.as_str(),
        created.snapshot.csrf_token.as_str(),
    );
    sse.write_all(sse_req.as_bytes()).await.expect("write SSE");

    let mut received = String::new();
    read_until_marker(&mut sse, &mut received, "snapshot_loaded").await;

    // Laisse expirer le délai d'inactivité (220 ms) malgré les heartbeats SSE toutes les 40 ms.
    tokio::time::sleep(Duration::from_millis(320)).await;
    daemon.push_event_type("CLDB404_CANARI_APRES_INACTIVITE");
    let mut tail = Vec::new();
    let eof_res = tokio::time::timeout(Duration::from_secs(2), sse.read_to_end(&mut tail)).await;
    let tail_str = String::from_utf8_lossy(&tail);
    assert!(
        !tail_str.contains("CLDB404_CANARI_APRES_INACTIVITE"),
        "le flux SSE a livre un evenement apres expiration d'inactivite"
    );
    assert!(
        eof_res.is_ok(),
        "le flux SSE est reste ouvert apres expiration d'inactivite"
    );

    let _ = shutdown_tx.send(());
    let _ = tokio::time::timeout(Duration::from_secs(2), server_task).await;
}

#[tokio::test]
async fn cldb_404_sse_reste_ouvert_en_persistent_confined_ui() {
    let daemon = PushFixtureDaemon::start();
    let dir = tempfile::Builder::new()
        .prefix("k")
        .rand_bytes(3)
        .tempdir()
        .expect("temp dir");
    let key_bytes: Vec<u8> = (0u8..32)
        .map(|i| i.wrapping_mul(7).wrapping_add(3))
        .collect();
    let key_file = dir.path().join("proxy-hmac.key");
    std::fs::write(&key_file, hex::encode(&key_bytes)).expect("write key");
    std::fs::set_permissions(&key_file, std::fs::Permissions::from_mode(0o600)).expect("chmod");

    let tenant_id = Uuid::from_u128(0x1111_4040);
    let workspace_id = Uuid::from_u128(0x2222_4040);
    let owner = "user-confined";
    let display = "Confined User";
    let generation = 3u64;

    let mut cfg = WebConfig::default();
    cfg.listen_addr = "127.0.0.1:0".parse().expect("addr");
    cfg.auth_mode = AuthMode::PersistentConfinedUi;
    cfg.auth = WebAuthConfig {
        persistent_confined_ui: Some(PersistentConfinedUiConfig {
            workspace_id,
            tenant_id,
            owner_principal_id: owner.to_owned(),
            proxy_auth_key_file: key_file,
            workspace_label: Some(String::from("Atelier test")),
            return_url: None,
            model_profile_id: None,
            c14_relay_configured: true,
            allow_local_api_keys: false,
            max_clock_skew_secs: 60,
            expected_generation: Some(generation),
            data_workspace_id: None,
            data_workspace_slug: None,
            data_workspace_label: None,
            allow_public_workspace_read: false,
        }),
        ..Default::default()
    };
    let options = WebServerOptions {
        heartbeat_interval: Duration::from_millis(40),
        ..Default::default()
    };
    let server = WebServer::bind(cfg, daemon.client_config(), options)
        .await
        .expect("bind confined");
    let addr = server.local_addr();
    let (shutdown_tx, shutdown_rx) = oneshot::channel::<()>();
    let server_task = tokio::spawn(async move {
        let _ = server
            .serve_until(async move {
                let _ = shutdown_rx.await;
            })
            .await;
    });

    let ts_unix = Utc::now().timestamp();
    let make_proxy_hdrs = |target: &str, nonce: &str| -> String {
        let sig_hex = hex::encode(
            compute_aiguard_request_hmac_v3(
                &key_bytes,
                &AiGuardRequestSignatureInput {
                    tenant_id,
                    owner_principal_id: owner,
                    owner_display_name: display,
                    workspace_id,
                    data_workspace_id: None,
                    generation,
                    ts_unix,
                    nonce,
                    method_upper: "GET",
                    target,
                    body_sha256: EMPTY_BODY_SHA256_HEX,
                },
            )
            .as_ref(),
        );
        format!(
            "{HEADER_AIGUARD_AUTH_VERSION}: {AIGUARD_AUTH_VERSION_V3}\r\n\
             {HEADER_AIGUARD_TENANT_ID}: {tenant_id}\r\n\
             {HEADER_AIGUARD_OWNER_PRINCIPAL}: {owner}\r\n\
             {HEADER_AIGUARD_OWNER_DISPLAY_NAME}: {display}\r\n\
             {HEADER_AIGUARD_WORKSPACE_ID}: {workspace_id}\r\n\
             {HEADER_AIGUARD_GENERATION}: {generation}\r\n\
             {HEADER_AIGUARD_AUTH_TS}: {ts_unix}\r\n\
             {HEADER_AIGUARD_NONCE}: {nonce}\r\n\
             {HEADER_AIGUARD_BODY_SHA256}: {EMPTY_BODY_SHA256_HEX}\r\n\
             {HEADER_AIGUARD_AUTH_SIG}: {sig_hex}\r\n"
        )
    };
    let status_proxy_hdrs =
        make_proxy_hdrs("/api/v1/auth/status", "c1db4040000000000000000000000001");
    let sse_proxy_hdrs = make_proxy_hdrs("/api/v1/events", "c1db4040000000000000000000000002");

    let mut status_tcp = TcpStream::connect(addr).await.expect("connect status");
    let status_req = format!(
        "GET /api/v1/auth/status HTTP/1.1\r\nHost: {addr}\r\n{status_proxy_hdrs}Connection: close\r\n\r\n"
    );
    status_tcp
        .write_all(status_req.as_bytes())
        .await
        .expect("write status");
    let mut status_buf = Vec::new();
    status_tcp
        .read_to_end(&mut status_buf)
        .await
        .expect("read status");
    let status_text = String::from_utf8_lossy(&status_buf);
    let body_idx = status_text.find("\r\n\r\n").expect("http body") + 4;
    let body_json: serde_json::Value =
        serde_json::from_str(&status_text[body_idx..]).expect("status json");
    let csrf = body_json["csrf_token"]
        .as_str()
        .expect("csrf_token")
        .to_owned();

    let mut sse = TcpStream::connect(addr).await.expect("connect SSE");
    let sse_req = format!(
        "GET /api/v1/events HTTP/1.1\r\n\
         Host: {addr}\r\n\
         Origin: http://{addr}\r\n\
         {sse_proxy_hdrs}\
         {CSRF_HEADER_NAME}: {csrf}\r\n\
         Connection: close\r\n\r\n"
    );
    sse.write_all(sse_req.as_bytes()).await.expect("write SSE");
    let mut received = String::new();
    read_until_marker(&mut sse, &mut received, "snapshot_loaded").await;

    // Attend plusieurs heartbeats puis pousse un événement : en mode confiné,
    // sessions est vide mais le flux doit rester actif et livrer l'événement.
    tokio::time::sleep(Duration::from_millis(120)).await;
    daemon.push_event_type("CLDB404_CONFINED_OK");
    read_until_marker(&mut sse, &mut received, "CLDB404_CONFINED_OK").await;

    let _ = shutdown_tx.send(());
    let _ = tokio::time::timeout(Duration::from_secs(2), server_task).await;
}
