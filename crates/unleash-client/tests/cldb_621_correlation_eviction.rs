// SPDX-License-Identifier: Apache-2.0
//! CLDB-621 : `CommandCorrelationQueue` doit purger par éviction bornée les commandes soldées
//! (`Confirmed` / `Failed`) tout en préservant intégralement les commandes `Pending`, `Uncertain`
//! et `StaleLineageRejected`.

#![expect(
    clippy::expect_used,
    reason = "Tests d'intégration CLDB-621 sur unleash-client::CommandCorrelationQueue"
)]

use chrono::Utc;
use serde_json::{Map, json};
use unleash_client::{CommandCorrelationQueue, CorrelationState};
use unleash_domain::{
    AuthorityGeneration, CommandId, ProjectId, ReceiptId, RequestId, Revision, Sequence, StreamId,
};
use unleash_protocol::{
    CommandEnvelope, CommandReceipt, ErrorCode, EventCursor, IpcError, ProtocolVersion, ReasonCode,
    ReceiptState, RetryClass,
};
use uuid::Uuid;

fn envelope_with_payload(cmd_id: CommandId, payload_bytes: usize) -> CommandEnvelope {
    let mut payload = Map::new();
    payload.insert(
        String::from("terminal_input"),
        json!("x".repeat(payload_bytes)),
    );
    CommandEnvelope {
        protocol_version: ProtocolVersion,
        request_id: RequestId::from_u128(1),
        command_id: cmd_id,
        authority_generation: AuthorityGeneration::from_u128(0x100),
        actor_ref: None,
        project_id: Some(ProjectId::from_u128(0x200)),
        aggregate_id: Uuid::from_u128(0x300),
        expected_revision: Revision::new(1),
        command_type: String::from("SendTerminalInput"),
        payload,
    }
}

fn confirmed_receipt(cmd_id: CommandId, seq: u64) -> CommandReceipt {
    CommandReceipt {
        receipt_id: ReceiptId::from_u128(u128::from(seq) + 0x5000),
        command_id: cmd_id,
        accepted_at: Utc::now(),
        aggregate_id: Uuid::from_u128(0x300),
        new_revision: Revision::new(seq),
        operation_id: None,
        state: ReceiptState::Completed,
        event_cursor: EventCursor::new(StreamId::from_u128(0x900), Sequence::new(seq)),
        result_ref: None,
    }
}

#[test]
fn cldb_621_eviction_bornee_des_commandes_confirmees_et_echouees() {
    let mut queue = CommandCorrelationQueue::in_memory();
    let payload_size = 64 * 1024;
    let total = 200_u64;

    for i in 1..=total {
        let cmd_id = CommandId::from_u128(u128::from(i));
        let now_ms = i64::try_from(i).expect("i64") * 10;
        queue
            .enqueue(envelope_with_payload(cmd_id, payload_size), now_ms)
            .expect("enqueue");
        let _ = queue
            .prepare_attempt(cmd_id, RequestId::from_u128(u128::from(i) + 10_000), now_ms)
            .expect("prepare_attempt");
        if i % 5 == 0 {
            let err = IpcError::new(
                ErrorCode::InvalidArgument,
                None,
                "rejet terminal",
                RetryClass::Never,
            );
            queue
                .record_error(cmd_id, err, None, now_ms + 1)
                .expect("record_error");
        } else {
            queue
                .record_receipt(cmd_id, confirmed_receipt(cmd_id, i), now_ms + 1)
                .expect("record_receipt");
        }
    }

    let kept_count = queue.entries().count();
    let retained_bytes: usize = queue
        .entries()
        .map(|entry| {
            entry
                .envelope
                .payload
                .get("terminal_input")
                .and_then(|v| v.as_str())
                .map_or(0, str::len)
        })
        .sum();
    assert!(
        kept_count <= 32,
        "CLDB-621 : la file conserve trop d'entrées soldées ({kept_count} > 32)"
    );
    assert!(
        retained_bytes < 4 * 1024 * 1024,
        "CLDB-621 : mémoire retenue pour les charges utiles soldées trop élevée ({retained_bytes} octets)"
    );
    // La commande la plus récente reste consultable.
    let newest = CommandId::from_u128(u128::from(total));
    assert!(
        queue.get(newest).is_some(),
        "CLDB-621 : l'entrée soldée la plus récente doit être conservée"
    );
    // La plus ancienne a bien été évincée.
    let oldest = CommandId::from_u128(1);
    assert!(
        queue.get(oldest).is_none(),
        "CLDB-621 : les anciennes commandes soldées doivent être évincées"
    );
}

#[test]
fn cldb_621_eviction_ne_retire_jamais_pending_uncertain_ni_stale_lineage() {
    let mut queue = CommandCorrelationQueue::in_memory();

    let pending_id = CommandId::from_u128(0xAA01);
    let uncertain_id = CommandId::from_u128(0xAA02);
    let stale_id = CommandId::from_u128(0xAA03);

    queue
        .enqueue(envelope_with_payload(pending_id, 64), 1)
        .expect("enqueue pending");

    queue
        .enqueue(envelope_with_payload(uncertain_id, 64), 2)
        .expect("enqueue uncertain");
    let _ = queue
        .prepare_attempt(uncertain_id, RequestId::from_u128(0xBB02), 3)
        .expect("prepare uncertain");

    queue
        .enqueue(envelope_with_payload(stale_id, 64), 4)
        .expect("enqueue stale");
    let stale_err = IpcError::new(
        ErrorCode::StaleFence,
        Some(ReasonCode::StaleAuthorityGeneration),
        "génération obsolète",
        RetryClass::Never,
    );
    queue
        .record_error(
            stale_id,
            stale_err,
            Some(AuthorityGeneration::from_u128(0x999)),
            5,
        )
        .expect("record stale");

    // Inonder la file avec 80 commandes soldées plus récentes.
    for i in 1..=80_u64 {
        let cmd_id = CommandId::from_u128(0xCC00 + u128::from(i));
        let ts = 100 + i64::try_from(i).expect("i64");
        queue
            .enqueue(envelope_with_payload(cmd_id, 64), ts)
            .expect("enqueue settled");
        queue
            .record_receipt(cmd_id, confirmed_receipt(cmd_id, i), ts + 1)
            .expect("confirm settled");
    }

    assert!(matches!(
        queue.get(pending_id).map(|e| &e.state),
        Some(CorrelationState::Pending { .. })
    ));
    assert!(matches!(
        queue.get(uncertain_id).map(|e| &e.state),
        Some(CorrelationState::Uncertain { .. })
    ));
    assert!(matches!(
        queue.get(stale_id).map(|e| &e.state),
        Some(CorrelationState::StaleLineageRejected { .. })
    ));
    let settled_count = queue
        .entries()
        .filter(|e| {
            matches!(
                e.state,
                CorrelationState::Confirmed { .. } | CorrelationState::Failed { .. }
            )
        })
        .count();
    assert!(
        settled_count <= 32,
        "CLDB-621 : le nombre d'entrées soldées doit être borné à 32 (observé {settled_count})"
    );
}
