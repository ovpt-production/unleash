// SPDX-License-Identifier: Apache-2.0
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use std::collections::BTreeMap;

use tokio::net::TcpListener;
use unleash_protocol::{PlacementClass, provider_probe::RemoteProbeDialect};

use super::ProbeTlsRoots;
use super::exchange::{ExchangeFailure, FrozenExchange, exchange};

#[tokio::test]
async fn cldb_439_closed_port_probe_exchange_is_not_unknown() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let closed_port = listener.local_addr().unwrap().port();
    drop(listener);

    let url = reqwest::Url::parse(&format!(
        "https://localhost:{closed_port}/v1/chat/completions"
    ))
    .unwrap();
    let extra = BTreeMap::new();
    let roots = ProbeTlsRoots::default();
    let res = exchange(
        FrozenExchange {
            url: &url,
            dialect: RemoteProbeDialect::OpenaiChatCompletions,
            body: b"{}",
            credential: None,
            custom_auth_header: None,
            use_bearer_auth: false,
            tls: None,
            extra_headers: &extra,
            placement: PlacementClass::ExternalCloud,
            connect_ms: 1_500,
            total_ms: 5_000,
        },
        5_000,
        &roots,
    )
    .await;
    let Err(err) = res else {
        panic!("port ferme doit echouer");
    };
    assert!(
        !matches!(err, ExchangeFailure::Unknown),
        "CLDB-439: une erreur de connexion sur sonde ne doit pas etre classee ExchangeFailure::Unknown, recu {err:?}"
    );
}

#[tokio::test]
async fn cldb_439_tls_alert_probe_exchange_stays_unknown() {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let srv = tokio::spawn(async move {
        if let Ok((mut sock, _)) = listener.accept().await {
            let mut buf = [0_u8; 512];
            let _ = sock.read(&mut buf).await;
            // Enregistrement TLS 1.2 Alert fatal handshake_failure (40) : aucune donnee HTTP.
            let _ = sock
                .write_all(&[0x15, 0x03, 0x03, 0x00, 0x02, 0x02, 0x28])
                .await;
            let _ = sock.shutdown().await;
        }
    });
    let url =
        reqwest::Url::parse(&format!("https://localhost:{port}/v1/chat/completions")).unwrap();
    let extra = BTreeMap::new();
    let roots = ProbeTlsRoots::default();
    let res = exchange(
        FrozenExchange {
            url: &url,
            dialect: RemoteProbeDialect::OpenaiChatCompletions,
            body: b"{}",
            credential: None,
            custom_auth_header: None,
            use_bearer_auth: false,
            tls: None,
            extra_headers: &extra,
            placement: PlacementClass::ExternalCloud,
            connect_ms: 1_500,
            total_ms: 5_000,
        },
        5_000,
        &roots,
    )
    .await;
    let _ = srv.await;
    let Err(err) = res else {
        panic!("echec de poignee de main TLS attendu");
    };
    assert!(
        matches!(err, ExchangeFailure::Unknown),
        "CLDB-439: un echec de poignee de main TLS doit rester ExchangeFailure::Unknown (T-F012-007/015), recu {err:?}"
    );
}
