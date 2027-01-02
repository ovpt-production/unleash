// SPDX-License-Identifier: Apache-2.0
//! F013. Search hits, paged reads and replay of human messages in SQLite.
#![allow(
    clippy::unwrap_used,
    clippy::indexing_slicing,
    clippy::doc_markdown,
    clippy::manual_string_new,
    clippy::semicolon_if_nothing_returned
)]
use unleash_domain::{ActorId, CommandId, ProjectId, RequestId, Revision};
use unleash_store::{
    StoreConfig, StoreError as Error, UnleashStore as Store, WriteCriticality,
    conversations::{
        ConversationSubjectKind as Subject, GetConversationQuery as Get,
        ListConversationsQuery as List, MessageAudience as Audience,
        SearchConversationsQuery as Search, SendHumanMessageRequest as Send,
    },
};
use uuid::Uuid;
const PROJECT: ProjectId = ProjectId::from_u128(77);
const SECOND: ProjectId = ProjectId::from_u128(78);
const MAIN: Uuid = Uuid::from_u128(100);
fn fixture(dir: &tempfile::TempDir) -> Store {
    let s = Store::open(StoreConfig::new(dir.path())).unwrap();
    s.register_principal("user:orders", "user", "user:orders")
        .unwrap();
    s.execute_in_writer_tx(WriteCriticality::Normal, |tx, now| {
        for p in [PROJECT, SECOND] {
            tx.execute(
                "INSERT INTO projects(project_id,name,created_at_ms) VALUES(?1,'Orders',?2)",
                rusqlite::params![p.to_string(), now.as_i64()],
            )?;
        }
        Ok(())
    })
    .unwrap();
    s
}
fn send(s: &Store, n: u128, text: &str) -> Send {
    Send {
        actor_id: ActorId::new("user:orders").unwrap(),
        command_id: CommandId::from_u128(n),
        request_id: RequestId::from_u128(n + 500),
        authority_generation: s.active_authority_generation().unwrap(),
        conversation_id: Some(MAIN),
        project_id: Some(PROJECT),
        mission_id: None,
        subject_kind: Subject::Project,
        subject_id: PROJECT.to_string(),
        title: Some("Suivi des commandes".into()),
        sender_principal_id: "user:orders".into(),
        recipient_agent_id: None,
        audience: Audience::Project,
        body_text: text.into(),
        attachments: vec![],
        visible_to_n2: false,
        needs_processing: false,
        scheduled_invocation_id: None,
    }
}
fn get(offset: u32, limit: u32) -> Get {
    Get {
        conversation_id: MAIN,
        offset: Some(offset),
        limit: Some(limit),
    }
}
fn search(term: &str) -> Search {
    Search {
        term: term.into(),
        project_id: Some(PROJECT),
        ..Default::default()
    }
}
fn count(s: &Store) -> (i64, i64, i64) {
    s.read_snapshot(|db,_|Ok(db.query_row("SELECT (SELECT COUNT(*) FROM conversation_messages),(SELECT COUNT(*) FROM events WHERE event_type='HumanMessageSent'),(SELECT COUNT(DISTINCT command_receipt_id) FROM conversation_messages)",[],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?)))?)).unwrap()
}
#[test]
fn m338d_empty_then_first_write_and_exact_replay_after_restart() {
    let dir = tempfile::tempdir().unwrap();
    let s = fixture(&dir);
    assert_eq!(
        s.list_conversations(List::default()).unwrap().value.total,
        0
    );
    assert_eq!(
        s.search_conversations(search("first")).unwrap().value.total,
        0
    );
    assert!(s.get_conversation(get(0, 1)).is_err());
    assert!(s.search_conversations(search(" ")).is_err());
    for bad in [
        send(&s, 18, " "),
        Send {
            subject_id: "".into(),
            ..send(&s, 19, "first")
        },
    ] {
        assert!(matches!(
            s.send_human_message(bad),
            Err(Error::InvalidArgument { .. })
        ));
    }
    let mut req = send(&s, 18, "first");
    let first = s.send_human_message(req.clone()).unwrap();
    assert_eq!(
        first.message.command_receipt_id,
        Some(first.receipt.receipt_id)
    );
    assert_eq!(first.receipt.new_revision, Revision::new(1));
    assert_eq!(count(&s), (1, 1, 1));
    s.shutdown().unwrap();
    let s = Store::open(StoreConfig::new(dir.path())).unwrap();
    req.request_id = RequestId::from_u128(99);
    let replay = s.send_human_message(req.clone()).unwrap();
    assert!(replay.replayed);
    assert_eq!(first.receipt, replay.receipt);
    assert_eq!(first.message, replay.message);
    assert_eq!(
        s.get_message(first.message.message_id).unwrap().value,
        first.message
    );
    req.body_text = "different".into();
    assert!(matches!(
        s.send_human_message(req),
        Err(Error::IdempotencyConflict { .. })
    ));
    assert_eq!(count(&s), (1, 1, 1));
    s.shutdown().unwrap();
}
#[test]
fn m338d_bidirectional_page_assembly_does_not_skip_or_duplicate_rows() {
    let dir = tempfile::tempdir().unwrap();
    let s = fixture(&dir);
    for n in 1..=7 {
        s.send_human_message(send(&s, n, &format!("line {n}")))
            .unwrap();
    }
    let all = s.get_conversation(get(0, 200)).unwrap().value;
    assert_eq!(all.total_messages, 7);
    assert_eq!(all.conversation.revision, Revision::new(7));
    assert!(all.assistant_turns.is_empty());
    assert_eq!(all.next_offset, None);
    for size in [0, 1, 2, 3, 7, 9, 201] {
        let mut forward = vec![];
        let mut backward = vec![];
        let mut offset = 0;
        let mut before = None;
        loop {
            let part = s.get_conversation(get(offset, size)).unwrap().value;
            assert_eq!(part.total_messages, 7);
            assert!(!part.messages.is_empty());
            forward.extend(part.messages);
            match part.next_offset {
                None => break,
                Some(n) => {
                    assert!(n > offset && n < 7);
                    offset = n;
                }
            }
        }
        loop {
            let (part, prev) = s
                .get_conversation_tail(MAIN, Some(size), before)
                .unwrap()
                .value;
            assert!(!part.messages.is_empty());
            assert_eq!(part.total_messages, 7);
            let mut history = part.messages;
            history.extend(backward);
            backward = history;
            if let Some(n) = prev {
                assert!(n < before.unwrap_or(7));
                before = Some(n)
            } else {
                break;
            }
        }
        assert_eq!(forward, all.messages);
        assert_eq!(backward, all.messages);
    }
    assert!(
        s.get_conversation_tail(MAIN, Some(3), Some(0))
            .unwrap()
            .value
            .0
            .messages
            .is_empty()
    );
    assert!(
        s.get_conversation(get(100, 2))
            .unwrap()
            .value
            .messages
            .is_empty()
    );
    assert_eq!(count(&s), (7, 7, 7));
    s.shutdown().unwrap();
}
#[test]
fn m338d_literal_search_and_filters_do_not_match_wildcards() {
    let dir = tempfile::tempdir().unwrap();
    let s = fixture(&dir);
    for (n, text) in [
        (1, "100% complete"),
        (2, "row_1"),
        (3, "doc\\FR"),
        (4, "rowX1"),
    ] {
        s.send_human_message(send(&s, n, text)).unwrap();
    }
    let secondary = Send {
        project_id: Some(SECOND),
        conversation_id: Some(Uuid::from_u128(202)),
        subject_id: SECOND.to_string(),
        ..send(&s, 7, "100% complete")
    };
    s.send_human_message(secondary).unwrap();
    for (literal, body) in [("%", "100% complete"), ("_", "row_1"), ("\\", "doc\\FR")] {
        let hits = s.search_conversations(search(literal)).unwrap().value;
        assert_eq!(hits.total, 1);
        assert_eq!(
            hits.hits[0].matched_message.as_ref().unwrap().body_text,
            body
        );
    }
    let all = s
        .list_conversations(List {
            limit: Some(1),
            ..Default::default()
        })
        .unwrap()
        .value;
    assert_eq!(
        (all.total, all.items.len(), all.next_offset),
        (2, 1, Some(1))
    );
    let filtered = s
        .list_conversations(List {
            project_id: Some(PROJECT),
            state: Some("open".into()),
            subject_kind: Some(Subject::Project),
            ..Default::default()
        })
        .unwrap()
        .value;
    assert_eq!(filtered.total, 1);
    assert_eq!(filtered.items[0].conversation_id, MAIN);
    assert_eq!(
        s.list_conversations(List {
            state: Some("archived".into()),
            ..Default::default()
        })
        .unwrap()
        .value
        .total,
        0
    );
    s.shutdown().unwrap();
}
#[test]
fn m338d_title_only_search_does_not_claim_unrelated_messages_match() {
    let dir = tempfile::tempdir().unwrap();
    let s = fixture(&dir);
    for (i, text) in [(1, "first"), (2, "second"), (3, "third")] {
        s.send_human_message(send(&s, i, text)).unwrap();
    }
    s.shutdown().unwrap();
    let s = Store::open(StoreConfig::new(dir.path())).unwrap();
    let page = s
        .search_conversations(Search {
            limit: Some(1),
            ..search("commandes")
        })
        .unwrap()
        .value;
    let bodies: Vec<_> = page
        .hits
        .iter()
        .filter_map(|row| row.matched_message.as_ref().map(|m| m.body_text.as_str()))
        .collect();
    s.shutdown().unwrap();
    assert_eq!(
        (page.total, page.next_offset, bodies),
        (1, None, vec![]),
        "a title match produced one hit per unrelated body"
    );
}
#[test]
fn m338d_replayed_message_result_never_couples_an_old_receipt_to_a_different_revision() {
    let dir = tempfile::tempdir().unwrap();
    let s = fixture(&dir);
    let mut req = send(&s, 1, "first");
    let first = s.send_human_message(req.clone()).unwrap();
    s.send_human_message(send(&s, 2, "second")).unwrap();
    req.request_id = RequestId::from_u128(77);
    let second = s.send_human_message(req).unwrap();
    let live = s.get_conversation(get(0, 7)).unwrap().value;
    assert_eq!(first.receipt, second.receipt);
    assert_eq!(first.message, second.message);
    assert_eq!(live.conversation.revision, Revision::new(2));
    assert_eq!(count(&s), (2, 2, 2));
    s.shutdown().unwrap();
    assert_eq!(
        (
            second.conversation.revision,
            second.conversation.last_message_preview
        ),
        (
            first.receipt.new_revision,
            first.conversation.last_message_preview
        )
    );
}
#[test]
fn m338d_derived_titles_are_trimmed_and_bounded_by_characters() {
    let dir = tempfile::tempdir().unwrap();
    let s = fixture(&dir);
    for (n, raw, title) in [
        (1, "  Deux\n mots ".into(), "Deux mots".into()),
        (2, "é".repeat(80), "é".repeat(80)),
        (3, "é".repeat(81), format!("{}…", "é".repeat(79))),
        (
            4,
            format!("{} — {}", "A".repeat(30), "B".repeat(65)),
            format!("{}…", "A".repeat(30)),
        ),
    ] {
        let req = Send {
            conversation_id: Some(Uuid::from_u128(n)),
            title: None,
            ..send(&s, n, &raw)
        };
        let result = s.send_human_message(req).unwrap();
        assert_eq!(result.message.body_text, raw);
        assert_eq!(result.conversation.title, title);
    }
    s.shutdown().unwrap();
}
#[test]
fn m338d_accounting_for_non_matching_subjects_remains_atomic() {
    let dir = tempfile::tempdir().unwrap();
    let s = fixture(&dir);
    s.send_human_message(send(&s, 1, "valid")).unwrap();
    for candidate in [
        Send {
            subject_id: "other".into(),
            ..send(&s, 2, "wrong")
        },
        Send {
            project_id: Some(SECOND),
            ..send(&s, 3, "wrong")
        },
        Send {
            subject_kind: Subject::Global,
            ..send(&s, 4, "wrong")
        },
    ] {
        assert!(matches!(
            s.send_human_message(candidate),
            Err(Error::InvalidArgument { .. })
        ));
        assert_eq!(count(&s), (1, 1, 1));
    }
    assert_eq!(
        s.get_conversation(get(0, 1))
            .unwrap()
            .value
            .conversation
            .revision,
        Revision::new(1)
    );
    s.shutdown().unwrap();
}
