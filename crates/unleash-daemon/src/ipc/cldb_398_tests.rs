// SPDX-License-Identifier: Apache-2.0
#![allow(clippy::too_many_lines)]
#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing
)]

use std::time::Duration;

use serde_json::Map;
use unleash_client::{ClientConfig, ClientError, EventStreamReader, UnleashClient};
use unleash_domain::{RequestId, Sequence};
use unleash_protocol::{
    ClientKind, ErrorCode, ProtocolVersion, QueryEnvelope, ReasonCode, SubscribeEventsFrame,
    SubscribeEventsRequest,
};

use crate::{DaemonConfig, DaemonStartOutcome, UnleashDaemon};

#[tokio::test]
async fn cldb_398_flux_sse_ne_saturent_pas_les_permis_ipc_des_commandes_et_sondes() {
    let dir = tempfile::Builder::new()
        .prefix("c")
        .rand_bytes(3)
        .tempdir()
        .expect("tempdir");
    let cfg = DaemonConfig {
        data_root: Some(dir.path().join("d")),
        rendezvous_dir: Some(dir.path().join("r")),
        max_connections: 8,
        shutdown_drain_timeout: Duration::from_secs(5),
        ..DaemonConfig::default()
    };
    let DaemonStartOutcome::Started(handle) =
        UnleashDaemon::start(cfg).await.expect("start daemon")
    else {
        panic!("daemon frais attendu");
    };
    handle.wait_ready().await.expect("wait ready");

    let stream_id = {
        let state = handle.test_runtime_state();
        state.store.latest_event_cursor().expect("cursor").stream_id
    };
    let client_cfg = ClientConfig::new(
        handle.socket_path().to_path_buf(),
        ClientKind::Cli,
        "cldb-398",
    );
    let sub_req = SubscribeEventsRequest {
        stream_id,
        after_sequence: Sequence::new(0),
        project_id: None,
        aggregate_id: None,
        batch_limit: 16,
    };

    // Ouvre autant de flux SubscribeEvents que possible (budget max_connections=8, part flux = 6).
    let mut open_streams = Vec::new();
    let mut rejected_backpressure = 0usize;
    for _ in 0..8 {
        match EventStreamReader::subscribe(&client_cfg, &sub_req).await {
            Ok(mut reader) => {
                match tokio::time::timeout(Duration::from_secs(3), reader.next_frame())
                    .await
                    .expect("timeout next_frame")
                {
                    Ok(Some(SubscribeEventsFrame::Events { .. })) => {
                        open_streams.push(reader);
                    }
                    Err(ClientError::Remote(ipc))
                        if ipc.code == ErrorCode::ResourceBusy
                            || ipc.reason_code == Some(ReasonCode::Backpressure) =>
                    {
                        rejected_backpressure += 1;
                    }
                    other => panic!("reponse inattendue sur SubscribeEvents: {other:?}"),
                }
            }
            Err(ClientError::Remote(ipc))
                if ipc.code == ErrorCode::ResourceBusy
                    || ipc.reason_code == Some(ReasonCode::Backpressure) =>
            {
                rejected_backpressure += 1;
            }
            Err(other) => panic!("erreur connexion inattendue: {other:?}"),
        }
    }

    assert!(
        open_streams.len() == 6 && rejected_backpressure == 2,
        "avec max_connections=8, seuls 6 flux d'abonnement doivent etre acceptes (25% reserves aux commandes/sondes), ouvert={} refuses={}",
        open_streams.len(),
        rejected_backpressure
    );

    // Pendant que tous les flux autorisés restent ouverts, une sonde/requête IPC doit toujours réussir.
    let probe_res = tokio::time::timeout(Duration::from_secs(3), async {
        let mut cli = UnleashClient::connect(client_cfg.clone()).await?;
        let qry = QueryEnvelope {
            protocol_version: ProtocolVersion,
            request_id: RequestId::from_u128(0xC1D8_0398),
            project_id: None,
            query_type: "GetDaemonStatus".to_owned(),
            payload: Map::new(),
        };
        cli.query(&qry).await
    })
    .await
    .expect("timeout probe query");
    assert!(
        probe_res.is_ok(),
        "une sonde GetDaemonStatus doit reussir meme avec tous les flux SSE ouverts: {probe_res:?}"
    );

    // Témoin : fermer un flux libère un permis de flux pour un nouvel abonnement.
    drop(open_streams.pop());
    let mut recovered = false;
    for _ in 0..30 {
        if let Ok(mut reader) = EventStreamReader::subscribe(&client_cfg, &sub_req).await
            && let Ok(Ok(Some(SubscribeEventsFrame::Events { .. }))) =
                tokio::time::timeout(Duration::from_secs(2), reader.next_frame()).await
        {
            open_streams.push(reader);
            recovered = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert!(
        recovered,
        "temoin : fermer un flux d'abonnement doit liberer le permis stream_permits"
    );

    drop(open_streams);
    handle
        .shutdown_graceful("cldb-398 done")
        .await
        .expect("shutdown");
}
