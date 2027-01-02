// SPDX-License-Identifier: Apache-2.0
//! F006. Temporary SQLite only. Observe committed snapshots and command replay.
#![allow(
    clippy::unwrap_used,
    clippy::indexing_slicing,
    clippy::doc_markdown,
    clippy::unreadable_literal
)]
use std::{
    path::Path,
    sync::{Arc, Barrier},
};
use unleash_domain::{ActorId, CommandId, DraftId, ProjectId, RequestId, Revision, Sha256Digest};
use unleash_store::{
    StoreConfig, StoreError as Error, UnleashStore as Store, WriteCriticality,
    workflow_simulations::{
        DraftWorkflowFromIntentRequest as Create, NormalizeWorkflowDraftRequest as Normalize,
    },
};
// No Unix socket is opened by this store. Use the runner's isolated TMPDIR.
fn local_test_dir(prefix: &str) -> std::io::Result<tempfile::TempDir> {
    tempfile::Builder::new().prefix(prefix).tempdir()
}
const PROJECT: ProjectId = ProjectId::from_u128(77);
const DRAFT: DraftId = DraftId::from_u128(78);
const RAW: &str = "{\r\n  \"z\" : 2, \"a\": \"été\" }";
const NORMAL: &str = r#"{"a":"été","z":2}"#;
fn isolated(path: &Path) -> Store {
    let store = Store::open(StoreConfig::new(path)).unwrap();
    store
        .execute_in_writer_tx(WriteCriticality::Normal, |tx, now| {
            tx.execute(
                "INSERT INTO projects(project_id,name,created_at_ms) VALUES(?1,'Test orders',?2)",
                rusqlite::params![PROJECT.to_string(), now.as_i64()],
            )?;
            Ok(())
        })
        .unwrap();
    store
}
fn create(store: &Store, raw: &str) -> Create {
    Create {
        command_id: CommandId::from_u128(80),
        request_id: RequestId::from_u128(81),
        actor_id: ActorId::new("user:orders").unwrap(),
        authority_generation: store.active_authority_generation().unwrap(),
        draft_id: DRAFT.to_string(),
        project_id: PROJECT,
        intent_text: "Planifier".into(),
        initial_text_utf8: raw.into(),
        assumptions: vec!["jour ouvré".into()],
        open_questions: vec!["Quelle heure ?".into()],
    }
}
fn norm(store: &Store, key: u128, rev: u64) -> Normalize {
    Normalize {
        command_id: CommandId::from_u128(key),
        request_id: RequestId::from_u128(key + 1),
        actor_id: ActorId::new("user:orders").unwrap(),
        authority_generation: store.active_authority_generation().unwrap(),
        draft_id: DRAFT.to_string(),
        expected_revision: Revision::new(rev),
    }
}
fn events(store: &Store) -> (i64, i64) {
    store.read_snapshot(|db,_|{
   let n=db.query_row("SELECT COUNT(*),COUNT(DISTINCT causation_receipt_id) FROM events WHERE event_type='WorkflowDraftNormalized'",[],|r|Ok((r.get(0)?,r.get(1)?)))?;
   Ok(n)
 }).unwrap()
}
fn draft(store: &Store) -> (u64, String) {
    let v = store
        .get_workflow_draft_snapshot(DRAFT, PROJECT, None)
        .unwrap()
        .value;
    assert_eq!(v.text_hash, Sha256Digest::from_bytes(v.text.as_bytes()));
    (v.revision.as_u64(), v.text)
}
#[test]
fn m338d_commit_reopen_and_retry_a_noop_normalization_preserves_both_receipts() {
    let dir = local_test_dir("m338d-draft-history").unwrap();
    let s = isolated(dir.path());
    let mut req = create(&s, RAW);
    let original = s.draft_workflow_from_intent(req.clone()).unwrap();
    let mut normalize = norm(&s, 100, 1);
    let first = s.normalize_workflow_draft(normalize.clone()).unwrap();
    assert!(first.changed);
    assert!(!first.replayed);
    assert_eq!(
        (first.previous_byte_length, first.normalized_byte_length),
        (RAW.len(), NORMAL.len())
    );
    assert_eq!(first.normalized_text, NORMAL);
    assert_eq!(first.previous_hash, original.draft.text_hash);
    assert_eq!(first.draft.revision, first.receipt.new_revision);
    let second = s.normalize_workflow_draft(norm(&s, 110, 2)).unwrap();
    assert!(!second.changed);
    assert_eq!(second.normalized_hash, first.normalized_hash);
    assert_eq!(events(&s), (2, 2));
    s.shutdown().unwrap();
    let s = Store::open(StoreConfig::new(dir.path())).unwrap();
    req.request_id = RequestId::from_u128(333);
    normalize.request_id = RequestId::from_u128(334);
    let replay_create = s.draft_workflow_from_intent(req).unwrap();
    let mut replay = s.normalize_workflow_draft(normalize).unwrap();
    assert!(replay.replayed);
    replay.replayed = false;
    assert_eq!(replay, first);
    assert_eq!(replay_create.draft, original.draft);
    assert_eq!(replay_create.receipt, original.receipt);
    assert_eq!(draft(&s), (3, NORMAL.into()));
    assert_eq!(events(&s), (2, 2));
    assert!(
        s.inspect_command_receipt(
            &ActorId::new("user:orders").unwrap(),
            second.receipt.command_id
        )
        .is_ok()
    );
    s.shutdown().unwrap();
}
#[test]
fn m338d_conflict_does_not_consume_a_command_or_mutate_a_draft() {
    let dir = local_test_dir("m338d-draft-mismatch").unwrap();
    let s = isolated(dir.path());
    let req = create(&s, RAW);
    s.draft_workflow_from_intent(req.clone()).unwrap();
    for mut next in [req.clone(), req.clone(), req.clone()]
        .into_iter()
        .enumerate()
    {
        match next.0 {
            0 => next.1.initial_text_utf8 = NORMAL.into(),
            1 => next.1.assumptions.clear(),
            _ => next.1.open_questions.clear(),
        }
        assert!(matches!(
            s.draft_workflow_from_intent(next.1),
            Err(Error::IdempotencyConflict { .. })
        ));
    }
    let bad = norm(&s, 100, 0);
    assert!(matches!(
        s.normalize_workflow_draft(bad.clone()),
        Err(Error::RevisionConflict { .. })
    ));
    assert!(
        s.inspect_command_receipt(&bad.actor_id, bad.command_id)
            .is_err()
    );
    assert_eq!(events(&s), (0, 0));
    assert_eq!(draft(&s), (1, RAW.into()));
    let v = s.normalize_workflow_draft(norm(&s, 100, 1)).unwrap();
    assert_eq!(v.draft.revision, Revision::new(2));
    assert!(matches!(
        s.normalize_workflow_draft(norm(&s, 100, 2)),
        Err(Error::IdempotencyConflict { .. })
    ));
    assert_eq!(events(&s), (1, 1));
    assert_eq!(draft(&s), (2, NORMAL.into()));
    s.shutdown().unwrap();
}
#[test]
fn m338d_parallel_normalizers_have_one_durable_effect_per_revision() {
    for identical in [true, false] {
        let dir = local_test_dir("m338d-draft-race").unwrap();
        let s = isolated(dir.path());
        s.draft_workflow_from_intent(create(&s, RAW)).unwrap();
        let first = norm(&s, 100, 1);
        let mut second = norm(&s, if identical { 100 } else { 200 }, 1);
        second.request_id = RequestId::from_u128(201);
        let barrier = Arc::new(Barrier::new(2));
        let results = std::thread::scope(|scope| {
            let jobs = [first, second].map(|req| {
                let b = Arc::clone(&barrier);
                let store = &s;
                scope.spawn(move || {
                    b.wait();
                    store.normalize_workflow_draft(req)
                })
            });
            jobs.map(|job| job.join().unwrap())
        });
        assert_eq!(
            results
                .iter()
                .filter(|x| matches!(x,Ok(r) if !r.replayed))
                .count(),
            1
        );
        if identical {
            assert_eq!(
                results
                    .iter()
                    .filter(|x| matches!(x,Ok(r) if r.replayed))
                    .count(),
                1
            );
            assert_eq!(
                results[0].as_ref().unwrap().receipt,
                results[1].as_ref().unwrap().receipt
            );
        } else {
            assert_eq!(
                results
                    .iter()
                    .filter(|x| matches!(x, Err(Error::RevisionConflict { .. })))
                    .count(),
                1
            );
        }
        assert_eq!(events(&s), (1, 1));
        s.shutdown().unwrap();
        let s = Store::open(StoreConfig::new(dir.path())).unwrap();
        assert_eq!(draft(&s), (2, NORMAL.into()));
        assert_eq!(events(&s), (1, 1));
        s.shutdown().unwrap();
    }
}
#[test]
fn m338d_invalid_or_interrupted_draft_is_retained_and_never_partially_normalized() {
    for raw in ["{", "{\"nom\":", "[1,", "{\"items\":[1,2]} trailing"] {
        let dir = local_test_dir("m338d-draft-fail").unwrap();
        let s = isolated(dir.path());
        s.draft_workflow_from_intent(create(&s, raw)).unwrap();
        let req = norm(&s, 110, 1);
        assert!(matches!(
            s.normalize_workflow_draft(req.clone()),
            Err(Error::InvalidArgument { .. })
        ));
        assert!(
            s.inspect_command_receipt(&req.actor_id, req.command_id)
                .is_err()
        );
        assert_eq!(draft(&s), (1, raw.into()));
        assert_eq!(events(&s), (0, 0));
        s.shutdown().unwrap();
    }
}
#[test]
fn m338d_duplicate_keys_cannot_vanish_from_a_persisted_draft() {
    let mut losses = Vec::new();
    for raw in [
        r#"{"step":"draft","step":"release"}"#,
        r#"{"steps":[{"id":"a","id":"b"}]}"#,
    ] {
        let dir = local_test_dir("m338d-draft-duplicate").unwrap();
        let s = isolated(dir.path());
        assert!(unleash_protocol::parse_json_value_strict(raw).is_err());
        s.draft_workflow_from_intent(create(&s, raw)).unwrap();
        let req = norm(&s, 110, 1);
        let result = s.normalize_workflow_draft(req.clone());
        s.shutdown().unwrap();
        let s = Store::open(StoreConfig::new(dir.path())).unwrap();
        let stored = draft(&s);
        let count = events(&s);
        let receipt = s
            .inspect_command_receipt(&req.actor_id, req.command_id)
            .is_ok();
        s.shutdown().unwrap();
        if result.is_ok() || stored != (1, raw.into()) || count != (0, 0) || receipt {
            losses.push((stored, count, receipt));
        }
    }
    assert!(
        losses.is_empty(),
        "duplicate keys lost despite strict protocol rejection: {losses:?}"
    );
}
#[test]
fn m338d_normalization_never_rounds_a_numeric_identifier_in_a_persisted_draft() {
    let raw = r#"{"row":9007199254740993}"#;
    let dir = local_test_dir("m338d-draft-number").unwrap();
    let s = isolated(dir.path());
    s.draft_workflow_from_intent(create(&s, raw)).unwrap();
    let _ = s.normalize_workflow_draft(norm(&s, 110, 1));
    s.shutdown().unwrap();
    let s = Store::open(StoreConfig::new(dir.path())).unwrap();
    let current = draft(&s);
    s.shutdown().unwrap();
    assert_eq!(
        serde_json::from_str::<serde_json::Value>(&current.1).unwrap()["row"].as_u64(),
        Some(9007199254740993)
    );
}
