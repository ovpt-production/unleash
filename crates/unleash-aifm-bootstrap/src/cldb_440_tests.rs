// SPDX-License-Identifier: Apache-2.0
#![allow(clippy::indexing_slicing)]
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use std::sync::{Arc, Mutex};
use std::time::Duration;

use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use uuid::Uuid;

use super::*;
use crate::wire_v2::{SCHEMA_EVENT_RECEIPT_V2, WorkerEventKind, WorkerEventRequest};

struct SeenReq {
    idem: String,
    corr: String,
}

async fn spawn_events_server(
    responses: Vec<(u16, Option<u64>, String)>,
) -> (
    std::net::SocketAddr,
    Arc<Mutex<Vec<SeenReq>>>,
    tokio::task::JoinHandle<()>,
) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let seen = Arc::new(Mutex::new(Vec::new()));
    let seen_c = Arc::clone(&seen);
    let handle = tokio::spawn(async move {
        for (status, retry_after, body_tpl) in responses {
            let Ok(Ok((mut sock, _))) =
                tokio::time::timeout(Duration::from_secs(5), listener.accept()).await
            else {
                break;
            };
            let mut buf = vec![0u8; 8192];
            let n = sock.read(&mut buf).await.unwrap_or(0);
            let raw = String::from_utf8_lossy(&buf[..n]);
            let mut idem = String::new();
            let mut corr = String::new();
            for line in raw.lines() {
                if let Some((k, v)) = line.split_once(':') {
                    if k.eq_ignore_ascii_case("idempotency-key") {
                        idem = v.trim().to_owned();
                    } else if k.eq_ignore_ascii_case("x-correlation-id") {
                        corr = v.trim().to_owned();
                    }
                }
            }
            seen_c.lock().unwrap().push(SeenReq {
                idem,
                corr: corr.clone(),
            });
            let body = body_tpl.replace("__CORR__", &corr);
            let digest = prefixed_sha256(body.as_bytes());
            let reason = match status {
                200 => "OK",
                400 => "Bad Request",
                _ => "Service Unavailable",
            };
            let ra = retry_after
                .map(|s| format!("Retry-After: {s}\r\n"))
                .unwrap_or_default();
            let resp = format!(
                "HTTP/1.1 {status} {reason}\r\nContent-Type: application/json\r\nCache-Control: no-store\r\nX-Correlation-Id: {corr}\r\n{HEADER_RECEIPT_SHA256}: {digest}\r\n{ra}Content-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
            let _ = sock.write_all(resp.as_bytes()).await;
            let _ = sock.shutdown().await;
        }
    });
    (addr, seen, handle)
}

fn plain_test_client(port: u16) -> AifmHttpClient {
    AifmHttpClient {
        http: Client::builder().no_proxy().build().unwrap(),
        base_origin: format!("http://127.0.0.1:{port}"),
        bearer_token_path: None,
        fallback_bearer_token: Some(Zeroizing::new("test-tok-440".to_owned())),
        allow_external: false,
        data_workspace_scope: None,
    }
}

#[tokio::test]
async fn cldb_440_publish_event_retries_503_with_same_idempotency_key_and_bounds_attempts() {
    let m = Uuid::from_u128(0x4400_0001);
    let a = Uuid::from_u128(0x4400_0002);
    let ev_id = Uuid::from_u128(0x4400_0003);
    let req = WorkerEventRequest::new(
        m,
        a,
        1,
        WorkerEventKind::RunCompleted,
        "complete".to_owned(),
        "completed".to_owned(),
        100,
        None,
        None,
    )
    .unwrap();
    let err_503 = r#"{"code":"DATABASE_UNAVAILABLE","message":"bascule","correlation_id":"__CORR__","retryable":true}"#.to_owned();
    let ok_200 = format!(
        r#"{{"schema_version":"{SCHEMA_EVENT_RECEIPT_V2}","correlation_id":"__CORR__","event_id":"{ev_id}","sequence":1,"accepted":true}}"#
    );

    // 1. 503 transitoire puis 200 -> doit reussir avec meme Idempotency-Key et meme correlation_id.
    let (addr, seen, srv) =
        spawn_events_server(vec![(503, Some(0), err_503.clone()), (200, None, ok_200)]).await;
    let client = plain_test_client(addr.port());
    let receipt = client
        .publish_event("idem-440-retry-ok", &req)
        .await
        .expect("CLDB-440: publish_event doit reessayer un 503 transitoire sur /events");
    srv.await.unwrap();
    assert_eq!(receipt.sequence, 1);
    assert!(receipt.accepted);
    {
        let reqs = seen.lock().unwrap();
        assert_eq!(reqs.len(), 2);
        assert_eq!(reqs[0].idem, "idem-440-retry-ok");
        assert_eq!(reqs[1].idem, "idem-440-retry-ok");
        assert_eq!(reqs[0].corr, reqs[1].corr);
    }

    // 2. 503 persistant -> bornee a 4 tentatives (1 + 3 reprises) puis AifmUnavailable.
    let (addr2, seen2, srv2) = spawn_events_server(vec![
        (503, Some(0), err_503.clone()),
        (503, Some(0), err_503.clone()),
        (503, Some(0), err_503.clone()),
        (503, Some(0), err_503),
    ])
    .await;
    let client2 = plain_test_client(addr2.port());
    let err = client2
        .publish_event("idem-440-exhausted", &req)
        .await
        .expect_err("503 persistant doit finir en AifmUnavailable");
    srv2.await.unwrap();
    assert!(
        matches!(err, BootstrapError::AifmUnavailable { attempts: 4, .. }),
        "CLDB-440: la boucle de reprise doit etre bornee a 4 tentatives, recu {err:?}"
    );
    assert_eq!(seen2.lock().unwrap().len(), 4);

    // 3. Temoin : 400 non-retryable ne doit jamais etre reessaye (1 seule requete).
    let err_400 = r#"{"code":"SECRET_MATERIAL_FORBIDDEN","message":"secret","correlation_id":"__CORR__","retryable":false}"#.to_owned();
    let (addr3, seen3, srv3) = spawn_events_server(vec![(400, None, err_400)]).await;
    let client3 = plain_test_client(addr3.port());
    let r400 = client3
        .publish_event("idem-440-400", &req)
        .await
        .expect_err("400 doit echouer immediatement");
    srv3.await.unwrap();
    assert!(matches!(
        r400,
        BootstrapError::AifmRejected { status: 400, .. }
    ));
    assert_eq!(seen3.lock().unwrap().len(), 1);
}
