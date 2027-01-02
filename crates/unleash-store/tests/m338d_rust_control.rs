// SPDX-License-Identifier: Apache-2.0
//! F006 / F003. Run-plan snapshots, delayed receipts and atomic late binding.
#![allow(clippy::unwrap_used, clippy::indexing_slicing, clippy::doc_markdown)]
#[allow(dead_code)]
#[path = "support/workflow_run.rs"]
mod setup;
use serde_json::{Value, json};
use setup::RUN;
use unleash_domain::{
    ActorId, AgentLevel, CommandId, ProjectId, RequestId, Revision, RunId, RunState,
};
use unleash_store::{
    CallerAuthority, LateSlotBindingRequest as Bind, StoreConfig, StoreError as Error,
    UnleashStore as Store,
    workflow_simulations::{
        CancelRunRequest as Cancel, PauseRunRequest as Pause, ResumeRunRequest as Resume,
    },
};
fn actor() -> ActorId {
    ActorId::new("user:orders").unwrap()
}
fn create(dir: &tempfile::TempDir) -> (setup::Fixture, CallerAuthority, ProjectId) {
    let (f, cmd, caller) = setup::prepare(
        StoreConfig::new(dir.path()),
        actor(),
        AgentLevel::N,
        |wf, scope, p| {
            scope["scopes"]["implementation"] =
                json!({"scope_id":p.to_string(),"scope_revision":1});
            wf["budget"]["max_step_activations"] = json!(20);
            let mut second = wf["body"].clone();
            second["id"] = json!("verify");
            second["binding"] = json!("future");
            wf["body"] = json!({"id":"seq","kind":"sequence","steps":[wf["body"].clone(),second]});
        },
    );
    let project = cmd.project_id.unwrap();
    f.store
        .create_prepared_workflow_run(cmd, caller.clone())
        .unwrap();
    (f, caller, project)
}
fn bind(revision: u64) -> Bind {
    Bind {
        run_id: RUN,
        expected_revision: Revision::new(revision),
        slot_id: "future".into(),
        role_id: "role.fixture".into(),
        role_version: 1,
        role_scope_kind: None,
        role_scope_owner_id: None,
        actor_id: actor(),
    }
}
fn current(store: &Store, run: RunId) -> (String, i64, i64) {
    store.read_snapshot(|conn,_|{
   let summary=conn.query_row("SELECT state,revision,(SELECT count(*) FROM events WHERE aggregate_id=?1) FROM workflow_runs WHERE run_id=?1",
    [run.to_string()],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?)))?;
   Ok(summary)
 }).unwrap()
}
fn pause(s: &Store, run_id: RunId, n: u128, rev: u64) -> Pause {
    Pause {
        run_id,
        command_id: CommandId::from_u128(n),
        request_id: RequestId::from_u128(n + 10),
        actor_id: actor(),
        authority_generation: s.active_authority_generation().unwrap(),
        expected_revision: Revision::new(rev),
        activities_reconciled: true,
        reason: "operator pause".into(),
    }
}
fn resume(s: &Store, run_id: RunId, n: u128, rev: u64) -> Resume {
    Resume {
        run_id,
        command_id: CommandId::from_u128(n),
        request_id: RequestId::from_u128(n + 10),
        actor_id: actor(),
        authority_generation: s.active_authority_generation().unwrap(),
        expected_revision: Revision::new(rev),
        reason: "continue".into(),
    }
}
fn cancel(s: &Store, run_id: RunId, n: u128, rev: u64) -> Cancel {
    Cancel {
        run_id,
        command_id: CommandId::from_u128(n),
        request_id: RequestId::from_u128(n + 10),
        actor_id: actor(),
        authority_generation: s.active_authority_generation().unwrap(),
        expected_revision: Revision::new(rev),
        reconcile_immediately: true,
        reason: "stop".into(),
    }
}
#[test]
fn m338d_binding_is_atomic_and_survives_reload() {
    let dir = tempfile::tempdir().unwrap();
    let (f, caller, project) = create(&dir);
    let before = f.store.get_run_snapshot(RUN, project, None).unwrap().value;
    assert_eq!(
        before
            .plan
            .as_ref()
            .unwrap()
            .pointer("/bindings/future/state"),
        Some(&json!("unbound"))
    );
    let initial = current(&f.store, RUN);
    for candidate in [
        Bind {
            slot_id: " ".into(),
            ..bind(1)
        },
        Bind {
            slot_id: "absent".into(),
            ..bind(1)
        },
        Bind {
            slot_id: "developer".into(),
            ..bind(1)
        },
        Bind {
            role_id: " ".into(),
            ..bind(1)
        },
        Bind {
            role_id: "missing".into(),
            ..bind(1)
        },
        Bind {
            role_version: 0,
            ..bind(1)
        },
        bind(8),
    ] {
        assert!(f.store.bind_late_workflow_slot(candidate).is_err());
        assert_eq!(current(&f.store, RUN), initial);
        assert_eq!(
            json!(f.store.get_run_snapshot(RUN, project, None).unwrap().value),
            json!(before)
        );
    }
    let applied = f.store.bind_late_workflow_slot(bind(1)).unwrap();
    assert_eq!(applied.run_revision, Revision::new(2));
    assert_eq!(applied.role_version_id, "role-v1");
    assert!(!applied.skill_bound_event_ids.is_empty());
    let after = f.store.get_run_snapshot(RUN, project, None).unwrap().value;
    assert_eq!(after.revision, 2);
    let plan = after.plan.as_ref().unwrap();
    assert_eq!(
        plan.pointer("/bindings/future/state"),
        Some(&json!("bound"))
    );
    assert_eq!(
        plan.pointer("/bindings/future/execution_versions/compiler/id"),
        Some(&json!("workflow-compiler"))
    );
    assert_eq!(
        plan.pointer("/bindings/future/role/registry_version_id"),
        Some(&json!("role-v1"))
    );
    for id in std::iter::once(applied.role_bound_event_id).chain(applied.skill_bound_event_ids) {
        let n:i64=f.store.read_snapshot(|db,_|{
      Ok(db.query_row("SELECT COUNT(DISTINCT destination) FROM outbox WHERE event_id=?1 AND state='pending'",[id.to_string()],|r|r.get(0))?)
   }).unwrap();
        assert_eq!(n, 2);
    }
    let start = f.envelope(125, RUN.as_uuid(), Revision::new(2), "StartRun");
    f.store.shutdown().unwrap();
    let s = Store::open(StoreConfig::new(dir.path())).unwrap();
    assert_eq!(
        json!(s.get_run_snapshot(RUN, project, None).unwrap().value),
        json!(after)
    );
    assert!(s.bind_late_workflow_slot(bind(2)).is_err());
    s.start_prepared_workflow_run(start, caller).unwrap();
    let active = s.get_run_snapshot(RUN, project, None).unwrap().value;
    assert_eq!(active.state, "running");
    assert_eq!(active.revision, 3);
    assert!(!active.steps.is_empty());
    s.shutdown().unwrap();
}
#[test]
fn m338d_pause_and_cancel_reject_stale_revisions_without_events() {
    let dir = tempfile::tempdir().unwrap();
    let (f, _, _) = create(&dir);
    let s = f.store;
    let initial = current(&s, f.run);
    for older in [0, 1, 3] {
        assert!(matches!(
            s.pause_run(pause(&s, f.run, 105, older)),
            Err(Error::RevisionConflict { .. })
        ));
        assert!(matches!(
            s.cancel_run(cancel(&s, f.run, 106, older)),
            Err(Error::RevisionConflict { .. })
        ));
        assert_eq!(current(&s, f.run), initial);
    }
    let mut p = pause(&s, f.run, 105, 2);
    let first = s.pause_run(p.clone()).unwrap();
    assert_eq!(first.state, RunState::Paused);
    assert_eq!(first.revision, first.receipt.new_revision);
    p.request_id = RequestId::from_u128(150);
    let replay = s.pause_run(p.clone()).unwrap();
    assert!(replay.replayed);
    assert_eq!(replay.receipt, first.receipt);
    assert_eq!(replay.state, first.state);
    p.reason = "new command body".into();
    assert!(matches!(
        s.pause_run(p),
        Err(Error::IdempotencyConflict { .. })
    ));
    let next = s.resume_run(resume(&s, f.run, 155, 3)).unwrap();
    assert_eq!(next.state, RunState::Running);
    assert_eq!(next.revision, Revision::new(4));
    let final_state = s.cancel_run(cancel(&s, f.run, 160, 4)).unwrap();
    assert_eq!(final_state.state, RunState::Cancelled);
    assert!(final_state.ended_at_ms.is_some());
    let closed = current(&s, f.run);
    assert!(s.resume_run(resume(&s, f.run, 161, 5)).is_err());
    assert_eq!(current(&s, f.run), closed);
    assert!(
        !s.is_run_cancellable_at_revision(f.run, Revision::new(5))
            .unwrap()
    );
    s.shutdown().unwrap();
}
#[test]
fn m338d_replaying_pause_after_resume_must_not_return_a_later_revision_under_the_old_receipt() {
    let dir = tempfile::tempdir().unwrap();
    let (f, _, _) = create(&dir);
    let s = f.store;
    let mut p = pause(&s, f.run, 105, 2);
    let first = s.pause_run(p.clone()).unwrap();
    let resumed = s.resume_run(resume(&s, f.run, 155, 3)).unwrap();
    assert_eq!(resumed.state, RunState::Running);
    let current_state = current(&s, f.run);
    s.shutdown().unwrap();
    let s = Store::open(StoreConfig::new(dir.path())).unwrap();
    p.request_id = RequestId::from_u128(208);
    let replay = s.pause_run(p).unwrap();
    assert!(replay.replayed);
    assert_eq!(replay.receipt, first.receipt);
    assert_eq!(current(&s, f.run), current_state);
    s.shutdown().unwrap();
    assert_eq!(
        (replay.state, replay.revision),
        (first.state, first.receipt.new_revision),
        "replay mixed a prior pause receipt and the current run projection"
    );
}
#[test]
fn m338d_resume_replay_after_cancel_cannot_announce_a_later_terminal_state() {
    let dir = tempfile::tempdir().unwrap();
    let (f, _, _) = create(&dir);
    let s = f.store;
    s.pause_run(pause(&s, f.run, 105, 2)).unwrap();
    let mut r = resume(&s, f.run, 155, 3);
    let first = s.resume_run(r.clone()).unwrap();
    let cancelled = s.cancel_run(cancel(&s, f.run, 160, 4)).unwrap();
    assert_eq!(cancelled.state, RunState::Cancelled);
    let before = current(&s, f.run);
    r.request_id = RequestId::from_u128(222);
    let replay = s.resume_run(r).unwrap();
    assert!(replay.replayed);
    assert_eq!(first.receipt, replay.receipt);
    assert_eq!(current(&s, f.run), before);
    s.shutdown().unwrap();
    assert_eq!(
        (replay.state, replay.revision, replay.ended_at_ms.is_some()),
        (first.state, first.revision, false)
    );
}
#[test]
fn m338d_same_late_slot_revision_has_at_most_one_winner() {
    let dir = tempfile::tempdir().unwrap();
    let (f, _, project) = create(&dir);
    let s = f.store;
    let results = std::thread::scope(|scope| {
        let a = scope.spawn(|| s.bind_late_workflow_slot(bind(1)));
        let b = scope.spawn(|| s.bind_late_workflow_slot(bind(1)));
        [a.join().unwrap(), b.join().unwrap()]
    });
    assert_eq!(
        results.iter().filter(|v| v.is_ok()).count(),
        1,
        "concurrent binding results {results:?}"
    );
    let projection = s.get_run_snapshot(RUN, project, None).unwrap().value;
    assert_eq!(projection.revision, 2);
    assert_eq!(
        projection
            .plan
            .as_ref()
            .unwrap()
            .pointer("/bindings/future/state"),
        Some(&Value::String("bound".into()))
    );
    s.shutdown().unwrap();
}
