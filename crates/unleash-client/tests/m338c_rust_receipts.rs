// SPDX-License-Identifier: Apache-2.0
//! In-memory client queue. No socket or daemon, no filesystem writes.
#![allow(
    clippy::default_trait_access,
    clippy::indexing_slicing,
    clippy::unwrap_used
)]
use unleash_client::{
    ClientError, CommandCorrelationQueue as Queue, CorrelationState as State, build_upload_segments,
};
use unleash_domain::{
    AuthorityGeneration, CommandId, ProjectId, ReceiptId, RequestId, Revision, Sequence, StreamId,
};
use unleash_protocol::{
    CommandEnvelope, CommandReceipt, ErrorCode, EventCursor, IpcError, ProtocolVersion,
    ReceiptState, RetryClass,
};

fn command(n: u128) -> CommandEnvelope {
    CommandEnvelope {
        protocol_version: ProtocolVersion,
        request_id: RequestId::from_u128(1),
        command_id: CommandId::from_u128(n),
        authority_generation: AuthorityGeneration::from_u128(42),
        actor_ref: None,
        project_id: Some(ProjectId::from_u128(41)),
        aggregate_id: ProjectId::from_u128(43).as_uuid(),
        expected_revision: Revision::new(1),
        command_type: "PauseMission".into(),
        payload: Default::default(),
    }
}
fn receipt(n: u128) -> CommandReceipt {
    CommandReceipt {
        receipt_id: ReceiptId::from_u128(n + 99),
        command_id: CommandId::from_u128(n),
        accepted_at: Default::default(),
        aggregate_id: ProjectId::from_u128(43).as_uuid(),
        new_revision: Revision::new(2),
        operation_id: None,
        state: ReceiptState::Completed,
        event_cursor: EventCursor::new(StreamId::from_u128(46), Sequence::new(47)),
        result_ref: None,
    }
}
fn retryable() -> IpcError {
    IpcError::new(
        ErrorCode::ResourceBusy,
        None,
        "occupied",
        RetryClass::AfterBackoff,
    )
}
fn failed() -> IpcError {
    IpcError::new(
        ErrorCode::InvalidArgument,
        None,
        "invalid",
        RetryClass::Never,
    )
}
fn prepared() -> (Queue, CommandId) {
    let mut queue = Queue::in_memory();
    let env = command(8);
    let id = env.command_id;
    queue.enqueue(env, 10).unwrap();
    queue
        .prepare_attempt(id, RequestId::from_u128(2), 11)
        .unwrap();
    (queue, id)
}
#[test]
fn m338c_valid_receipt_prevents_retry_and_preserves_identity() {
    let (mut q, id) = prepared();
    q.record_error(id, retryable(), None, 12).unwrap();
    let next = q.prepare_attempt(id, RequestId::from_u128(3), 13).unwrap();
    assert_eq!(next.command_id, id);
    assert_eq!(next.aggregate_id, ProjectId::from_u128(43).as_uuid());
    assert_eq!(
        next.authority_generation,
        AuthorityGeneration::from_u128(42)
    );
    assert_eq!(next.request_id, RequestId::from_u128(3));
    q.record_receipt(id, receipt(8), 14).unwrap();
    assert!(matches!(
        q.prepare_attempt(id, RequestId::from_u128(4), 15),
        Err(ClientError::AlreadyTerminal { .. })
    ));
}
#[test]
fn m338c_wrong_command_id_is_rejected_without_state_change() {
    let (mut q, id) = prepared();
    let initial = q.get(id).cloned();
    assert!(matches!(
        q.record_receipt(id, receipt(9), 12),
        Err(ClientError::CorrelationMismatch { .. })
    ));
    assert_eq!(q.get(id), initial.as_ref());
}
#[test]
fn m338c_wrong_aggregate_cannot_settle_the_command() {
    let (mut q, id) = prepared();
    let mut ack = receipt(8);
    ack.aggregate_id = ProjectId::from_u128(999).as_uuid();
    let response = q.record_receipt(id, ack, 12);
    assert!(
        response.is_err(),
        "receipt for mission 999 accepted for mission 43"
    );
    assert!(matches!(q.get(id).unwrap().state, State::Uncertain { .. }));
}
#[test]
fn m338c_late_backoff_does_not_reopen_confirmed_command() {
    let (mut q, id) = prepared();
    q.prepare_attempt(id, RequestId::from_u128(3), 13).unwrap();
    q.record_receipt(id, receipt(8), 14).unwrap();
    let _ = q.record_error(id, retryable(), None, 11);
    assert!(
        q.prepare_attempt(id, RequestId::from_u128(4), 15).is_err(),
        "third transmission unexpectedly allowed after confirmation"
    );
}
#[test]
fn m338c_stale_failure_does_not_erase_a_durable_receipt() {
    let (mut q, id) = prepared();
    q.prepare_attempt(id, RequestId::from_u128(3), 13).unwrap();
    q.record_receipt(id, receipt(8), 14).unwrap();
    let _ = q.record_error(id, failed(), None, 11);
    assert!(
        matches!(q.get(id).unwrap().state, State::Confirmed { .. }),
        "confirmed command replaced with failure"
    );
}
#[test]
fn m338c_old_accepted_does_not_regress_completed() {
    let (mut q, id) = prepared();
    q.prepare_attempt(id, RequestId::from_u128(3), 13).unwrap();
    q.record_receipt(id, receipt(8), 14).unwrap();
    let mut older = receipt(8);
    older.state = ReceiptState::Accepted;
    let _ = q.record_receipt(id, older, 11);
    assert!(
        matches!(&q.get(id).unwrap().state,State::Confirmed{receipt:r} if r.state==ReceiptState::Completed),
        "older accepted receipt regressed a completed operation"
    );
}
#[test]
fn m338c_eviction_keeps_latest_settled_and_unsent_commands() {
    let mut q = Queue::in_memory();
    q.enqueue(command(999), 0).unwrap();
    for n in 1..=34u128 {
        q.enqueue(command(n), 0).unwrap();
        q.record_receipt(
            CommandId::from_u128(n),
            receipt(n),
            i64::try_from(n).unwrap(),
        )
        .unwrap();
    }
    assert_eq!(q.entries().count(), 33);
    assert!(q.get(CommandId::from_u128(999)).is_some());
    assert!(q.get(CommandId::from_u128(1)).is_none());
    assert!(q.get(CommandId::from_u128(2)).is_none());
    assert!(q.get(CommandId::from_u128(3)).is_some());
}
#[test]
fn m338c_upload_every_split_is_lossless() {
    let bytes = "A\r\n東京€;Été🙂".as_bytes();
    for n in 0..=bytes.len() {
        for suggested in 1..=bytes.len() {
            let (segments, info) = build_upload_segments(
                CommandId::from_u128(10),
                &bytes[..n],
                8192,
                u32::try_from(suggested).unwrap(),
            )
            .unwrap();
            let mut restored = Vec::new();
            for (i, s) in segments.iter().enumerate() {
                assert_eq!(u64::try_from(restored.len()).unwrap(), s.byte_offset);
                assert_eq!(u32::try_from(i).unwrap(), s.segment_index);
                assert_eq!(s.total_segments, info.total_segments);
                restored.extend(s.decode_and_validate().unwrap());
            }
            assert_eq!(restored, &bytes[..n]);
            assert_eq!(segments.len(), n.div_ceil(suggested).max(1));
        }
    }
}
#[test]
fn m338c_negotiated_frame_too_small_cannot_be_ignored() {
    let result = build_upload_segments(CommandId::from_u128(10), b"abc", 3, 1);
    // A JSON object with the segment coordinates alone cannot fit in 3 bytes.
    assert!(
        result.is_err(),
        "3-byte frame negotiated for a JSON upload; builder returned success"
    );
}

#[test]
fn m338c_upload_above_product_limit_is_rejected_at_admission() {
    let bytes = vec![b'x'; 10 * 1024 * 1024 + 1];
    assert!(matches!(
        build_upload_segments(CommandId::from_u128(10), &bytes, 8 * 1024 * 1024, 1024),
        Err(ClientError::UploadTooLarge { .. })
    ));
}
#[test]
fn m338c_idempotent_enqueue_and_explicit_recovery_conditions() {
    let (mut q, id) = prepared();
    let retained = q.get(id).cloned();
    q.enqueue(command(8), 20).unwrap();
    assert_eq!(q.get(id), retained.as_ref());
    let mut changed = command(8);
    changed.command_type = "ResumeMission".into();
    assert!(matches!(
        q.enqueue(changed, 21),
        Err(ClientError::LocalIdempotencyConflict { .. })
    ));
    let next = CommandId::from_u128(9);
    let req = RequestId::from_u128(9);
    let generation = AuthorityGeneration::from_u128(99);
    assert!(
        q.create_explicit_recovery_intention(id, id, req, generation)
            .is_err()
    );
    assert!(
        q.create_explicit_recovery_intention(id, next, req, generation)
            .is_err()
    );
    assert!(matches!(
        q.prepare_attempt(next, req, 22),
        Err(ClientError::UnknownCommand { .. })
    ));
}
