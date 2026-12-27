// SPDX-License-Identifier: Apache-2.0
//! CLDB-628 : borner `reason` au dispatch IPC (<= 16 KiB), découper les lots d'événements
//! `SubscribeEvents` dépassant 8 MiB au lieu de fermer silencieusement la socket, et renvoyer
//! une erreur IPC explicite (sans couper la connexion) lorsqu'une réponse de requête dépasse 8 MiB.

#![expect(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    reason = "Tests d'intégration IPC CLDB-628 sur UnleashDaemon"
)]

use std::os::unix::fs::PermissionsExt as _;
use std::time::Duration;

use rusqlite::params;
use serde_json::{Map, Value, json};
use unleash_client::{ClientConfig, ClientError, UnleashClient};
use unleash_daemon::{DaemonConfig, DaemonStartOutcome, UnleashDaemon};
use unleash_domain::{ActorId, CommandId, ProjectId, RequestId, Revision, Sequence, StreamId};
use unleash_protocol::{
    ClientKind, CommandEnvelope, ErrorCode, EventCausationKind, ProtocolVersion, QueryEnvelope,
    ReceiptState, Sensitivity, SubscribeEventsFrame, SubscribeEventsRequest,
};
use unleash_store::{
    AggregateKind, CommandMutation, CommitCommandRequest, EventAppendSpec, StoreConfig,
    UnleashStore, WriteCriticality,
};
use uuid::Uuid;

const PROJECT_A: ProjectId = ProjectId::from_u128(0x6280_0001);

fn seed_large_events(data_path: &std::path::Path) -> StreamId {
    let store = UnleashStore::open(StoreConfig::new(data_path)).expect("open store");
    let authority = store.active_authority_generation().expect("authority");
    let actor = ActorId::new(format!("uid:{}", store.config().owner_uid)).expect("actor");

    let mut ev_payload = Map::new();
    ev_payload.insert(
        String::from("name"),
        Value::String(String::from("Proj 628")),
    );
    ev_payload.insert(String::from("weight"), Value::from(1));
    let committed = store
        .commit_command(CommitCommandRequest {
            actor_id: actor,
            envelope: CommandEnvelope {
                protocol_version: ProtocolVersion,
                request_id: RequestId::from_u128(0x6281_0001),
                command_id: CommandId::from_u128(0x6281_0001),
                authority_generation: authority,
                actor_ref: None,
                project_id: Some(PROJECT_A),
                aggregate_id: PROJECT_A.as_uuid(),
                expected_revision: Revision::INITIAL,
                command_type: String::from("CreateProject"),
                payload: Map::new(),
            },
            target_aggregate: AggregateKind::Project,
            operation_id: None,
            receipt_state: ReceiptState::Completed,
            result_ref: None,
            retention_days_override: None,
            fence_assertion: None,
            mutation: CommandMutation::CreateProject {
                project_id: PROJECT_A,
                name: String::from("Proj 628"),
                weight: 1,
            },
            events: vec![EventAppendSpec {
                event_type: String::from("ProjectCreated"),
                aggregate_type: AggregateKind::Project,
                aggregate_id: PROJECT_A.as_uuid(),
                aggregate_revision: Revision::new(1),
                project_id: Some(PROJECT_A),
                correlation_id: PROJECT_A.as_uuid(),
                causation_kind: EventCausationKind::Command,
                causation_id: None,
                payload: ev_payload,
                sensitivity: Sensitivity::Project,
                outbox_destinations: Vec::new(),
            }],
            capacity_reservations: Vec::new(),
            budget_reservations: Vec::new(),
        })
        .expect("create project");
    let stream_id = committed.receipt().event_cursor.stream_id;

    let big_body = "x".repeat(500_000);
    let payload_json = format!(r#"{{"body":"{big_body}"}}"#);
    let hash = format!("sha256:{}", "a".repeat(64));
    for i in 1..=18_u128 {
        let stream_str = stream_id.to_string();
        let proj_str = PROJECT_A.to_string();
        let payload_c = payload_json.clone();
        let hash_c = hash.clone();
        let ev_id = Uuid::from_u128(0x6282_0000 + i).to_string();
        store
            .execute_in_writer_tx(WriteCriticality::Normal, move |tx, now| {
                tx.execute(
                    "INSERT INTO events(
                        event_id, stream_id, aggregate_type, aggregate_id, aggregate_revision,
                        event_ordinal, event_type, schema_version, project_id, actor_ref, actor_id,
                        occurred_at_ms, recorded_at_ms, payload_json, payload_state, payload_hash,
                        sensitivity, causation_kind, causation_id, causation_receipt_id, correlation_id
                     ) VALUES(
                        ?1, ?2, 'project', ?3, ?4,
                        0, 'LargeAuditNote', 1, ?5, 'user:cldb628', 'user:cldb628',
                        ?6, ?6, ?7, 'full', ?8,
                        'project', 'event', ?1, NULL, ?1
                     )",
                    params![
                        ev_id,
                        stream_str,
                        PROJECT_A.to_string(),
                        i64::try_from(i + 1).expect("i64"),
                        proj_str,
                        now.as_i64(),
                        payload_c,
                        hash_c,
                    ],
                )?;
                Ok(())
            })
            .expect("seed large event");
    }

    stream_id
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn cldb_628_dispatch_ipc_borne_reason_et_accepte_reason_normale() {
    let rdv = tempfile::Builder::new()
        .prefix("u")
        .rand_bytes(3)
        .tempdir()
        .expect("rdv");
    std::fs::set_permissions(rdv.path(), std::fs::Permissions::from_mode(0o700)).expect("chmod");
    let data = tempfile::tempdir().expect("data");

    let cfg = DaemonConfig {
        data_root: Some(data.path().to_path_buf()),
        rendezvous_dir: Some(rdv.path().to_path_buf()),
        ..DaemonConfig::default()
    };
    let DaemonStartOutcome::Started(handle) = UnleashDaemon::start(cfg).await.expect("start")
    else {
        panic!("daemon attendu démarré");
    };
    let mut client = UnleashClient::connect(ClientConfig::new(
        handle.socket_path().to_path_buf(),
        ClientKind::Cli,
        "cldb-628-reason",
    ))
    .await
    .expect("connect");
    let auth = client.hello().authority_generation;

    let oversized_reason = "r".repeat(20_000);
    let oversized_cmd = CommandEnvelope {
        protocol_version: ProtocolVersion,
        request_id: RequestId::from_u128(0x6283_0001),
        command_id: CommandId::from_u128(0x6283_0001),
        authority_generation: auth,
        actor_ref: None,
        project_id: None,
        aggregate_id: Uuid::from_u128(0x6283_1001),
        expected_revision: Revision::INITIAL,
        command_type: String::from("SuspendSubject"),
        payload: json!({
            "subject_kind": "actor",
            "subject_id": "user:oversized-reason",
            "scope_kind": "global",
            "scope_id": "global",
            "reason": oversized_reason
        })
        .as_object()
        .cloned()
        .expect("obj"),
    };
    let res = client.send_command(&oversized_cmd).await;
    assert!(
        matches!(
            res,
            Err(ClientError::Remote(ref ipc)) if ipc.code == ErrorCode::InvalidArgument && ipc.message.contains("reason")
        ),
        "CLDB-628 : une commande avec un champ reason > 16 KiB doit être refusée en InvalidArgument au dispatch IPC (obtenu: {res:?})"
    );

    // Témoin : une raison normale reste acceptée sur la même connexion.
    let ok_cmd = CommandEnvelope {
        protocol_version: ProtocolVersion,
        request_id: RequestId::from_u128(0x6283_0002),
        command_id: CommandId::from_u128(0x6283_0002),
        authority_generation: auth,
        actor_ref: None,
        project_id: None,
        aggregate_id: Uuid::from_u128(0x6283_1002),
        expected_revision: Revision::INITIAL,
        command_type: String::from("SuspendSubject"),
        payload: json!({
            "subject_kind": "actor",
            "subject_id": "user:normal-reason",
            "scope_kind": "global",
            "scope_id": "global",
            "reason": "suspension légitime bornée"
        })
        .as_object()
        .cloned()
        .expect("obj"),
    };
    client
        .send_command(&ok_cmd)
        .await
        .expect("témoin : reason <= 16 KiB doit rester acceptée");

    drop(handle);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn cldb_628_subscribe_decoupe_lot_oversize_et_query_oversize_renvoie_erreur_sans_couper() {
    let rdv = tempfile::Builder::new()
        .prefix("u")
        .rand_bytes(3)
        .tempdir()
        .expect("rdv");
    std::fs::set_permissions(rdv.path(), std::fs::Permissions::from_mode(0o700)).expect("chmod");
    let data = tempfile::tempdir().expect("data");
    let data_path = data.path().to_path_buf();
    let stream_id = tokio::task::spawn_blocking(move || seed_large_events(&data_path))
        .await
        .expect("seed");

    let cfg = DaemonConfig {
        data_root: Some(data.path().to_path_buf()),
        rendezvous_dir: Some(rdv.path().to_path_buf()),
        ..DaemonConfig::default()
    };
    let DaemonStartOutcome::Started(handle) = UnleashDaemon::start(cfg).await.expect("start")
    else {
        panic!("daemon attendu démarré");
    };
    let mut client = UnleashClient::connect(ClientConfig::new(
        handle.socket_path().to_path_buf(),
        ClientKind::Cli,
        "cldb-628-stream",
    ))
    .await
    .expect("connect");

    // 1. SubscribeEvents avec batch_limit=50 sur 9 événements de 1 Mo (> 8 MiB ensemble) :
    // doit découper en plusieurs trames bornées et livrer les 9 événements sans couper la socket.
    let mut sub = client
        .subscribe_events(&SubscribeEventsRequest {
            stream_id,
            after_sequence: Sequence::new(0),
            project_id: Some(PROJECT_A),
            aggregate_id: None,
            batch_limit: 50,
        })
        .await
        .expect("subscribe");

    let mut received_large = 0_usize;
    let mut frame_count = 0_usize;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    while received_large < 18 {
        let rem = deadline.saturating_duration_since(tokio::time::Instant::now());
        let next = tokio::time::timeout(rem, sub.next_frame()).await;
        match next {
            Ok(Ok(Some(SubscribeEventsFrame::Events { events, .. }))) => {
                frame_count += 1;
                received_large += events
                    .iter()
                    .filter(|e| e.event_type == "LargeAuditNote")
                    .count();
            }
            other => {
                panic!(
                    "CLDB-628 : SubscribeEvents a interrompu le flux avant livraison des 9 événements (reçus={received_large}, trames={frame_count}, dernier={other:?})"
                );
            }
        }
    }
    assert!(
        frame_count >= 2,
        "CLDB-628 : un lot dépassant 8 MiB doit être découpé sur au moins 2 trames bornées (observé {frame_count})"
    );
    drop(sub);

    // 2. SearchEvents demandant les 9 Mo d'un coup doit renvoyer une erreur IPC explicite
    // (InvalidArgument) et conserver la connexion ouverte pour la requête suivante.
    let big_query = QueryEnvelope {
        protocol_version: ProtocolVersion,
        request_id: RequestId::from_u128(0x6284_0001),
        query_type: String::from("SearchEvents"),
        project_id: Some(PROJECT_A),
        payload: json!({
            "page_size": 50
        })
        .as_object()
        .cloned()
        .expect("obj"),
    };
    let big_res = client.query(&big_query).await;
    assert!(
        matches!(
            big_res,
            Err(ClientError::Remote(ref ipc)) if ipc.code == ErrorCode::InvalidArgument && ipc.message.contains("8 MiB")
        ),
        "CLDB-628 : une réponse de requête > 8 MiB doit renvoyer une erreur IPC InvalidArgument explicite au lieu de fermer silencieusement la connexion (obtenu: {big_res:?})"
    );

    // La même connexion reste exploitable après l'erreur.
    let status_q = QueryEnvelope {
        protocol_version: ProtocolVersion,
        request_id: RequestId::from_u128(0x6284_0002),
        query_type: String::from("GetDaemonStatus"),
        project_id: None,
        payload: Map::new(),
    };
    let status_res = client.query(&status_q).await;
    assert!(
        status_res.is_ok(),
        "CLDB-628 : la connexion IPC doit rester ouverte après un refus de réponse > 8 MiB (obtenu: {status_res:?})"
    );

    drop(handle);
}
