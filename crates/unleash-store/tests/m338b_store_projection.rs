// SPDX-License-Identifier: Apache-2.0
//! Native Rust port of `tools/test_m338b_store.py` (`M338-UNL-B006`).
//! Verifies that conversation preview (`list_conversations` / `read_conversation`),
//! forward pagination (`get_conversation`) and tail pagination (`get_conversation_tail`)
//! agree on the last message even when two messages share the exact same millisecond
//! timestamp and the later message has a lexicographically smaller `message_id`.

use std::error::Error;

use unleash_store::conversations::{GetConversationQuery, ListConversationsQuery};
use unleash_store::{StoreConfig, UnleashStore, WriteCriticality};
use unleash_testkit::local_test_dir;
use uuid::Uuid;

type TestResult = Result<(), Box<dyn Error>>;

fn verify_last_message_alignment(same_timestamp: bool) -> TestResult {
    let dir = local_test_dir("m338b-store-projection")?;
    let store = UnleashStore::open(StoreConfig::new(dir.path()))?;
    store.register_principal("p-m338b-chat", "user", "user:m338b-chat")?;

    let conversation_id = Uuid::parse_str("11100000-0000-4000-8000-000000000022")?;
    let first_msg_id = Uuid::parse_str("11100000-0000-4000-8000-000000000090")?;
    let second_msg_id = Uuid::parse_str("11100000-0000-4000-8000-000000000021")?;
    assert!(second_msg_id.to_string() < first_msg_id.to_string());

    let second_time: i64 = if same_timestamp { 1001 } else { 1002 };
    let conv_s = conversation_id.to_string();
    let msg1_s = first_msg_id.to_string();
    let msg2_s = second_msg_id.to_string();

    store.execute_in_writer_tx(WriteCriticality::Normal, move |tx, _| {
        tx.execute(
            "INSERT INTO conversations
                (conversation_id, subject_kind, subject_id, state, revision, created_at_ms, updated_at_ms)
             VALUES (?1, 'global', 'test', 'open', 3, 1000, 1002)",
            [&conv_s],
        )?;
        tx.execute(
            "INSERT INTO conversation_messages
                (message_id, conversation_id, sender_principal_id, recipient_agent_id,
                 audience, body_text, attachments_json, visible_to_n2, needs_processing,
                 scheduled_invocation_id, causation_event_id, command_receipt_id, created_at_ms)
             VALUES (?1, ?2, 'p-m338b-chat', NULL, 'project', 'première note', '[]', 1, 0, NULL, NULL, NULL, 1001)",
            rusqlite::params![msg1_s, conv_s],
        )?;
        tx.execute(
            "INSERT INTO conversation_messages
                (message_id, conversation_id, sender_principal_id, recipient_agent_id,
                 audience, body_text, attachments_json, visible_to_n2, needs_processing,
                 scheduled_invocation_id, causation_event_id, command_receipt_id, created_at_ms)
             VALUES (?1, ?2, 'p-m338b-chat', NULL, 'project', 'dernière note', '[]', 1, 0, NULL, NULL, NULL, ?3)",
            rusqlite::params![msg2_s, conv_s, second_time],
        )?;
        Ok(())
    })?;

    let listed = store.list_conversations(ListConversationsQuery {
        project_id: None,
        mission_id: None,
        subject_kind: None,
        state: None,
        limit: Some(10),
        offset: Some(0),
    })?;
    let listed_preview = listed
        .value
        .items
        .iter()
        .find(|item| item.conversation_id == conversation_id)
        .map(|item| item.last_message_preview.as_str());
    assert_eq!(listed_preview, Some("dernière note"));

    let detail = store.get_conversation(GetConversationQuery {
        conversation_id,
        limit: Some(2),
        offset: Some(0),
    })?;
    assert_eq!(
        detail.value.conversation.last_message_preview,
        "dernière note"
    );
    assert_eq!(
        detail.value.messages.last().map(|m| m.body_text.as_str()),
        Some("dernière note")
    );

    let tail = store.get_conversation_tail(conversation_id, Some(2), None)?;
    assert_eq!(
        tail.value.0.conversation.last_message_preview,
        "dernière note"
    );
    assert_eq!(
        tail.value.0.messages.last().map(|m| m.body_text.as_str()),
        Some("dernière note")
    );

    Ok(())
}

#[test]
fn m338b_b006_equal_timestamp_same_last_message() -> TestResult {
    verify_last_message_alignment(true)
}

#[test]
fn m338b_different_timestamps_control() -> TestResult {
    verify_last_message_alignment(false)
}
