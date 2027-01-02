// SPDX-License-Identifier: Apache-2.0
//! F003. SQLite snapshots and exact-replay contracts for business evidence.
#![allow(clippy::unwrap_used, clippy::indexing_slicing, clippy::doc_markdown)]
#[allow(dead_code)]
#[path = "support/workflow_run.rs"]
mod setup;
use unleash_domain::{ActionId, ActorId, AgentLevel, RunId, Sha256Digest, TimestampMs};
use unleash_protocol::ReasonCode;
use unleash_store::{
    ContractualClosureRequest as Judgment, StoreConfig, TrustedObservationRecord as Observation,
    UnleashStore as Store, WorkerClaimRecord as Claim, WriteCriticality,
};
use uuid::Uuid;
const WORK: &str = "orders-worker";
const READER: &str = "delivery-reader";
const CHECK: &str = "orders-evaluator";
const SNAP: &str = "snapshot-orders-1";
const DOC: &[u8] = br#"{"orders":3}"#;
fn object() -> Sha256Digest {
    Sha256Digest::from_bytes(DOC)
}
fn setup(dir: &tempfile::TempDir) -> (Store, RunId) {
    let (f, cmd, caller) = setup::prepare(
        StoreConfig::new(dir.path()),
        ActorId::new("user:orders").unwrap(),
        AgentLevel::N,
        |_, _, _| {},
    );
    f.store.create_prepared_workflow_run(cmd, caller).unwrap();
    f.retain_object(DOC, "workflow_run", &f.run.to_string(), "orders");
    for (name, kind, id) in [
        (WORK, "agent", "agent:orders"),
        (READER, "service", "service:reader"),
        (CHECK, "system", "system:orders"),
    ] {
        f.store.register_principal(name, kind, id).unwrap();
    }
    (f.store, f.run)
}
fn claim(run: RunId, i: u128) -> Claim {
    Claim {
        evidence_id: Uuid::from_u128(i),
        run_id: Some(run),
        action_id: None,
        snapshot_ref: SNAP.into(),
        object_hash: object(),
        producer_id: WORK.into(),
        observed_at_ms: TimestampMs::new(1000),
        schema_version: 1,
    }
}
fn obs(run: RunId, i: u128) -> Observation {
    Observation {
        evidence_id: Uuid::from_u128(i),
        run_id: Some(run),
        action_id: None,
        snapshot_ref: SNAP.into(),
        object_hash: object(),
        producer_id: READER.into(),
        observed_at_ms: TimestampMs::new(1010),
        schema_version: 1,
    }
}
fn judge(run: RunId, idx: u128, subject: u128, items: &[u128]) -> Judgment {
    Judgment {
        judgment_evidence_id: Uuid::from_u128(idx),
        run_id: Some(run),
        expected_snapshot_ref: SNAP.into(),
        claim_id: Uuid::from_u128(subject),
        observation_ids: items.iter().map(|n| Uuid::from_u128(*n)).collect(),
        require_observation: true,
        object_hash: object(),
        judge_principal_id: CHECK.into(),
        judged_at_ms: TimestampMs::new(1020),
        schema_version: 1,
    }
}
fn counts(s: &Store) -> (i64, i64) {
    s.read_snapshot(|db,_|Ok(db.query_row("SELECT (SELECT count(*) FROM evidence WHERE kind='judgment'), (SELECT count(*) FROM events WHERE event_type='ContractualJudgmentRecorded')",[],|r|Ok((r.get(0)?,r.get(1)?)))?)).unwrap()
}
fn persisted(s: &Store, id: u128) -> (i64, i64, Option<String>) {
    s.read_snapshot(|db, _| {
        Ok(db.query_row(
            "SELECT schema_version,observed_at_ms,run_id FROM evidence WHERE evidence_id=?1",
            [Uuid::from_u128(id).to_string()],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )?)
    })
    .unwrap()
}
fn action(s: &Store, run: RunId, id: ActionId, state: &str) {
    let generation = s.active_authority_generation().unwrap().to_string();
    let state = state.to_owned();
    s.execute_in_writer_tx(WriteCriticality::Normal,move|tx,now|{
   tx.execute("INSERT INTO actions(action_id,origin_kind,control_principal_id,run_id,action_type,payload_hash,policy_revision,authority_generation,daemon_epoch,fence,state,reconcile_strategy,revision,created_at_ms,updated_at_ms)
   VALUES(?1,'control_plane',?2,?3,'verify',?4,0,?5,1,1,?6,'observe_then_decide',1,?7,?7)",
   rusqlite::params![id.to_string(),READER,run.to_string(),object().to_string(),generation,state,now.as_i64()])?;
   Ok(())
 }).unwrap();
}
#[test]
fn m338d_evidence_is_atomic_and_replay_stays_idempotent_after_reopen() {
    let dir = tempfile::tempdir().unwrap();
    let (s, run) = setup(&dir);
    let c = claim(run, 60);
    let o = obs(run, 61);
    let j = judge(run, 62, 60, &[61]);
    for _ in 0..2 {
        s.record_worker_claim(c.clone()).unwrap();
        s.record_trusted_observation(o.clone()).unwrap();
    }
    let first = s.record_contractual_closure_judgment(j.clone()).unwrap();
    assert!(!first.replayed);
    assert_eq!(first.observation_ids, j.observation_ids);
    assert_eq!(first.snapshot_ref, SNAP);
    assert_eq!(counts(&s), (1, 1));
    s.shutdown().unwrap();
    let s = Store::open(StoreConfig::new(dir.path())).unwrap();
    let mut replay = s.record_contractual_closure_judgment(j.clone()).unwrap();
    assert!(replay.replayed);
    replay.replayed = false;
    assert_eq!(replay, first);
    assert_eq!(counts(&s), (1, 1));
    for bad in [
        Judgment {
            schema_version: 2,
            ..j.clone()
        },
        Judgment {
            observation_ids: vec![],
            ..j.clone()
        },
        Judgment {
            claim_id: o.evidence_id,
            ..j.clone()
        },
        Judgment {
            require_observation: false,
            ..j
        },
    ] {
        assert_eq!(
            s.record_contractual_closure_judgment(bad)
                .unwrap_err()
                .reason_code(),
            Some(ReasonCode::ContractRejected)
        );
        assert_eq!(counts(&s), (1, 1));
    }
    assert_eq!(persisted(&s, 62), (1, 1020, Some(run.to_string())));
    s.shutdown().unwrap();
}
#[test]
fn m338d_missing_unrelated_or_wrong_kind_evidence_cannot_be_substituted() {
    let dir = tempfile::tempdir().unwrap();
    let (s, run) = setup(&dir);
    s.record_worker_claim(claim(run, 60)).unwrap();
    s.record_trusted_observation(obs(run, 61)).unwrap();
    s.record_trusted_observation(Observation {
        snapshot_ref: "older".into(),
        ..obs(run, 62)
    })
    .unwrap();
    s.record_trusted_observation(obs(setup::RUN, 63)).unwrap();
    for j in [
        judge(run, 80, 61, &[61]),
        judge(run, 80, 999, &[61]),
        judge(run, 80, 60, &[60]),
        judge(run, 80, 60, &[999]),
        judge(run, 80, 60, &[]),
        judge(run, 80, 60, &[61, 62]),
        judge(run, 80, 60, &[63]),
        judge(setup::RUN, 80, 60, &[63]),
        Judgment {
            expected_snapshot_ref: "wrong".into(),
            ..judge(run, 80, 60, &[61])
        },
    ] {
        assert!(s.record_contractual_closure_judgment(j).is_err());
        assert_eq!(counts(&s), (0, 0));
    }
    assert!(
        !s.record_contractual_closure_judgment(judge(run, 80, 60, &[61]))
            .unwrap()
            .replayed
    );
    assert_eq!(counts(&s), (1, 1));
    s.shutdown().unwrap();
}
#[test]
fn m338d_observation_replay_refuses_a_different_schema_version() {
    let dir = tempfile::tempdir().unwrap();
    let (s, run) = setup(&dir);
    let base = obs(run, 61);
    s.record_trusted_observation(base.clone()).unwrap();
    let drift = s.record_trusted_observation(Observation {
        schema_version: 2,
        ..base
    });
    let retained = persisted(&s, 61);
    s.shutdown().unwrap();
    assert_eq!(retained.0, 1);
    assert!(
        drift.is_err(),
        "observation v2 returned success although v1 remained stored"
    );
}
#[test]
fn m338d_claim_replay_refuses_a_different_schema_version() {
    let dir = tempfile::tempdir().unwrap();
    let (s, run) = setup(&dir);
    let base = claim(run, 60);
    s.record_worker_claim(base.clone()).unwrap();
    let drift = s.record_worker_claim(Claim {
        schema_version: 2,
        ..base
    });
    let retained = persisted(&s, 60);
    s.shutdown().unwrap();
    assert_eq!(retained.0, 1);
    assert!(
        drift.is_err(),
        "claim v2 returned success although v1 remained stored"
    );
}
#[test]
fn m338d_timestamps_cannot_place_judgment_before_the_observation_it_cites() {
    let dir = tempfile::tempdir().unwrap();
    let (s, run) = setup(&dir);
    s.record_worker_claim(claim(run, 60)).unwrap();
    s.record_trusted_observation(obs(run, 61)).unwrap();
    let j = Judgment {
        judged_at_ms: TimestampMs::new(1005),
        ..judge(run, 62, 60, &[61])
    };
    let result = s.record_contractual_closure_judgment(j);
    let effects = counts(&s);
    if result.is_ok() {
        assert_eq!(persisted(&s, 62).1, 1005);
        assert_eq!(persisted(&s, 61).1, 1010);
    }
    s.shutdown().unwrap();
    assert_eq!(
        effects,
        (0, 0),
        "a conclusion was committed before its cited observation"
    );
}
#[test]
fn m338d_duplicate_observation_ids_must_not_inflate_the_judgment() {
    let dir = tempfile::tempdir().unwrap();
    let (s, run) = setup(&dir);
    s.record_worker_claim(claim(run, 60)).unwrap();
    s.record_trusted_observation(obs(run, 61)).unwrap();
    let result = s.record_contractual_closure_judgment(judge(run, 62, 60, &[61, 61]));
    let effects = counts(&s);
    s.shutdown().unwrap();
    if let Ok(j) = result {
        assert_eq!(effects, (1, 1));
        assert_eq!(
            j.observation_ids.len(),
            1,
            "one physical receipt is counted twice"
        );
    } else {
        assert_eq!(effects, (0, 0));
    }
}
#[test]
fn m338d_closure_requires_observed_success_on_matching_action() {
    let dir = tempfile::tempdir().unwrap();
    let (s, run) = setup(&dir);
    for (i, state) in [
        "observed_failure",
        "outcome_unknown",
        "in_flight",
        "observed_success",
    ]
    .into_iter()
    .enumerate()
    {
        let n = 100 + i as u128 * 10;
        let id = ActionId::from_u128(n);
        action(&s, run, id, state);
        s.record_worker_claim(Claim {
            action_id: Some(id),
            ..claim(run, n + 1)
        })
        .unwrap();
        s.record_trusted_observation(Observation {
            action_id: Some(id),
            ..obs(run, n + 2)
        })
        .unwrap();
        let result = s.record_contractual_closure_judgment(judge(run, n + 3, n + 1, &[n + 2]));
        assert_eq!(
            result.is_ok(),
            state == "observed_success",
            "{state} => {result:?}"
        );
    }
    assert_eq!(counts(&s), (1, 1));
    s.shutdown().unwrap();
}
#[test]
fn m338d_closure_uses_the_run_of_the_real_action_not_just_the_two_reports() {
    let dir = tempfile::tempdir().unwrap();
    let (s, run) = setup(&dir);
    let id = ActionId::from_u128(700);
    action(&s, setup::RUN, id, "observed_success");
    assert_ne!(setup::RUN, run);
    let c = s.record_worker_claim(Claim {
        action_id: Some(id),
        ..claim(run, 60)
    });
    let o = s.record_trusted_observation(Observation {
        action_id: Some(id),
        ..obs(run, 61)
    });
    if c.is_ok() && o.is_ok() {
        let _ = s.record_contractual_closure_judgment(judge(run, 62, 60, &[61]));
    }
    let effects = counts(&s);
    s.shutdown().unwrap();
    assert_eq!(
        effects,
        (0, 0),
        "closure credited a successful action belonging to a different run"
    );
}
#[test]
fn m338d_rejected_metadata_never_allocates_an_evidence_identity() {
    let dir = tempfile::tempdir().unwrap();
    let (s, run) = setup(&dir);
    for bad in [
        Claim {
            schema_version: 0,
            ..claim(run, 60)
        },
        Claim {
            snapshot_ref: " ".into(),
            ..claim(run, 60)
        },
    ] {
        assert!(s.record_worker_claim(bad).is_err());
    }
    s.record_worker_claim(claim(run, 60)).unwrap();
    assert!(
        s.record_worker_claim(Claim {
            snapshot_ref: "elsewhere".into(),
            ..claim(run, 60)
        })
        .is_err()
    );
    assert!(s.record_trusted_observation(obs(run, 60)).is_err());
    s.record_trusted_observation(obs(run, 61)).unwrap();
    assert!(
        s.record_trusted_observation(Observation {
            run_id: Some(setup::RUN),
            ..obs(run, 61)
        })
        .is_err()
    );
    assert_eq!(persisted(&s, 60).0, 1);
    assert_eq!(counts(&s), (0, 0));
    s.shutdown().unwrap();
}
