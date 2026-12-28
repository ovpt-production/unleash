// SPDX-License-Identifier: Apache-2.0
//! CLDB-631 : `ensure_c14_relay_profile` doit utiliser un identifiant stable déterministe
//! et ne pas créer de doublon de profil `aifm_relay` au réveil d'un atelier persistant.

#![allow(clippy::too_many_lines, clippy::items_after_statements)]
use super::*;
use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};
use tokio::net::UnixListener;
use unleash_domain::{
    AuthorityGeneration, DaemonEpoch, DaemonInstanceId, ReceiptId, Sequence, StreamId,
};
use unleash_protocol::{CommandEnvelope, EventCursor, HelloResponse, QueryEnvelope, QueryResponse};

async fn read_frame(s: &mut tokio::net::UnixStream) -> Option<Vec<u8>> {
    let mut len_buf = [0_u8; 4];
    s.read_exact(&mut len_buf).await.ok()?;
    let len = usize::try_from(u32::from_be_bytes(len_buf)).ok()?;
    let mut buf = vec![0_u8; len];
    s.read_exact(&mut buf).await.ok()?;
    Some(buf)
}

async fn write_frame<T: serde::Serialize>(s: &mut tokio::net::UnixStream, val: &T) {
    let body = serde_json::to_vec(val).expect("serialize frame");
    let len = u32::try_from(body.len()).expect("u32").to_be_bytes();
    s.write_all(&len).await.expect("write len");
    s.write_all(&body).await.expect("write body");
    s.flush().await.expect("flush");
}

async fn run_c14_calls_against_mock(cfg: &PersistentUiRuntimeConfig, calls: usize) -> Vec<Uuid> {
    let dir = tempfile::Builder::new()
        .prefix("c")
        .rand_bytes(3)
        .tempdir()
        .expect("short tempdir");
    use std::os::unix::fs::PermissionsExt as _;
    std::fs::set_permissions(dir.path(), std::fs::Permissions::from_mode(0o700))
        .expect("chmod 700");
    let sock_path = dir.path().join("u.sock");
    let listener = UnixListener::bind(&sock_path).expect("bind unix socket");
    std::fs::set_permissions(&sock_path, std::fs::Permissions::from_mode(0o600))
        .expect("chmod 600");
    let created = Arc::new(Mutex::new(Vec::<(Uuid, serde_json::Value)>::new()));
    let created_srv = Arc::clone(&created);

    let srv = tokio::spawn(async move {
        let Ok((mut stream, _)) = listener.accept().await else {
            return;
        };
        // 1. Hello handshake
        let _hello = read_frame(&mut stream).await;
        let auth = AuthorityGeneration::from_u128(0x6310_0001);
        let stream_id = StreamId::from_u128(0x6310_0002);
        let hello_resp = HelloResponse {
            protocol_version: ProtocolVersion,
            authority_generation: auth,
            daemon_epoch: DaemonEpoch::new(1),
            daemon_instance_id: DaemonInstanceId::from_u128(0x6310_0003),
            stream_id,
            max_frame_bytes: 8 * 1024 * 1024,
            suggested_segment_bytes: 1024 * 1024,
            idempotency_retention_seconds: 604_800,
            capabilities: vec![String::from("query_state"), String::from("administer")],
        };
        write_frame(&mut stream, &hello_resp).await;

        let mut seq = 1_u64;
        while let Some(raw) = read_frame(&mut stream).await {
            let val: serde_json::Value = serde_json::from_slice(&raw).expect("json frame");
            if val.get("query_type").is_some() {
                let q: QueryEnvelope = serde_json::from_value(val).expect("query");
                let items: Vec<serde_json::Value> = created_srv
                    .lock()
                    .expect("lock")
                    .iter()
                    .map(|(id, payload)| {
                        serde_json::json!({
                            "profile_id": id.to_string(),
                            "profile_version": 1,
                            "profile_version_ref": format!("{id}@1"),
                            "provider_kind": payload.get("provider_kind").cloned().unwrap_or_else(|| serde_json::json!("aifm_relay")),
                            "model": payload.get("model").cloned().unwrap_or_else(|| serde_json::json!("")),
                            "data_locality": "approved_remote",
                            "qualification": "untested"
                        })
                    })
                    .collect();
                let resp = QueryResponse {
                    request_id: q.request_id,
                    watermark: Some(EventCursor::new(stream_id, Sequence::new(seq))),
                    result: serde_json::json!({ "profiles": items }),
                };
                write_frame(&mut stream, &resp).await;
            } else if val.get("command_type").is_some() {
                let c: CommandEnvelope = serde_json::from_value(val).expect("cmd");
                seq += 1;
                created_srv
                    .lock()
                    .expect("lock")
                    .push((c.aggregate_id, serde_json::Value::Object(c.payload.clone())));
                let rcpt = serde_json::json!({
                    "receipt_id": ReceiptId::from_u128(0x6311_0000 + u128::from(seq)).to_string(),
                    "command_id": c.command_id.to_string(),
                    "accepted_at": "2026-12-26T12:00:00Z",
                    "aggregate_id": c.aggregate_id.to_string(),
                    "new_revision": 1,
                    "operation_id": null,
                    "state": "completed",
                    "event_cursor": {
                        "stream_id": stream_id.to_string(),
                        "sequence": seq
                    },
                    "result_ref": null
                });
                write_frame(&mut stream, &rcpt).await;
            }
        }
    });

    let mut client =
        UnleashClient::connect(ClientConfig::new(sock_path, ClientKind::Cli, "cldb-631"))
            .await
            .expect("connect mock daemon");
    for _ in 0..calls {
        ensure_c14_relay_profile(&mut client, cfg)
            .await
            .expect("ensure_c14_relay_profile");
    }
    drop(client);
    let _ = srv.await;
    created
        .lock()
        .expect("lock")
        .iter()
        .map(|(id, _)| *id)
        .collect()
}

#[tokio::test]
async fn cldb_631_ensure_c14_relay_profile_est_idempotent_et_identifiant_stable() {
    let mut cfg = sample_runtime_cfg(Uuid::from_u128(0x6310_aaaa), None);
    cfg.c14_relay_token_file = Some(PathBuf::from("/run/secrets/c14-relay.token"));

    // 1. Deux réveils successifs sur le même état ne doivent créer qu'un seul profil C14.
    let ids_first_session = run_c14_calls_against_mock(&cfg, 2).await;
    assert_eq!(
        ids_first_session.len(),
        1,
        "CLDB-631 : deux réveils successifs ne doivent pas créer de profil aifm_relay en double (créés: {ids_first_session:?})"
    );

    // 2. Un démarrage neuf avec la même configuration doit produire exactement le même profile_id stable.
    let ids_second_session = run_c14_calls_against_mock(&cfg, 1).await;
    assert_eq!(
        ids_second_session, ids_first_session,
        "CLDB-631 : l'identifiant du profil C14 doit être déterministe et stable entre démarrages"
    );
}
