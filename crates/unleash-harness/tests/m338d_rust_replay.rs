// SPDX-License-Identifier: Apache-2.0
//! F019. Compare failures returned directly by an item adapter, batch adapter,
//! or invocation result. Reconstruct the persisted registry on every retry.
#![allow(
    clippy::unwrap_used,
    clippy::indexing_slicing,
    clippy::manual_string_new,
    clippy::default_trait_access
)]
use serde_json::{Value, json};
use unleash_domain::{ActionState, ReconcileOutcome as Outcome};
use unleash_harness::{
    ast::Definition,
    engine::automation::{AutomationError as Error, ModelDispatchGate, NullModelPort, replay::*},
    templates::{GuidedTemplateId, compile_template_from_value},
};
#[derive(Default)]
struct Calls {
    entries: Vec<(String, usize, Value)>,
    batches: Vec<(String, usize, usize)>,
    fault: Option<&'static str>,
    stop_before: Option<usize>,
}
impl ReplayActionPort for Calls {
    fn execute_item(
        &mut self,
        _: &str,
        index: usize,
        item: &Value,
        _: &str,
    ) -> Result<ActionInvocationOutcome, Error> {
        self.entries.push(("fallback".into(), index, item.clone()));
        Ok(success())
    }
    fn execute_item_with_key(
        &mut self,
        _: &str,
        index: usize,
        item: &Value,
        _: &str,
        key: &str,
    ) -> Result<ActionInvocationOutcome, Error> {
        self.entries.push((key.into(), index, item.clone()));
        let mut result = success();
        match self.fault {
            Some("unknown-error") => {
                return Err(Error::UnresolvedEffect {
                    effect_key: "delivery".into(),
                });
            }
            Some("mismatch-error") => {
                return Err(Error::BusinessPostconditionFailed {
                    detail: "not confirmed".into(),
                    locked_effect_key: Some("delivery".into()),
                });
            }
            Some("error-no-effect") => {
                return Err(Error::BusinessPostconditionFailed {
                    detail: "not attempted".into(),
                    locked_effect_key: None,
                });
            }
            Some("unknown-result") => {
                result.effect = EffectStatus::Unknown {
                    effect_key: "delivery".into(),
                }
            }
            Some("mismatch-result") => {
                result.effect = EffectStatus::BusinessMismatch {
                    detail: "not confirmed".into(),
                }
            }
            Some("missing") => result.target = TargetObservation::Missing,
            Some("multiple") => result.target = TargetObservation::Ambiguous { candidate_count: 2 },
            Some("drift") => {
                result.target = TargetObservation::IdentityDrift {
                    expected: "x".into(),
                    observed: "y".into(),
                }
            }
            Some("empty-target") => {
                result.target = TargetObservation::UniqueMatch {
                    target_id: "".into(),
                    business_identity: "".into(),
                }
            }
            _ => {}
        }
        Ok(result)
    }
    fn execute_batch_hook(&mut self, step: &str, batch: &BatchSummary) -> Result<(), Error> {
        self.batches
            .push((step.into(), batch.start_index, batch.end_exclusive));
        match self.fault {
            Some("batch-unknown") => Err(Error::UnresolvedEffect {
                effect_key: "batch".into(),
            }),
            Some("batch-locked") => Err(Error::BusinessPostconditionFailed {
                detail: "batch unknown".into(),
                locked_effect_key: Some("batch".into()),
            }),
            Some("batch-failed") => Err(Error::BusinessPostconditionFailed {
                detail: "not committed".into(),
                locked_effect_key: None,
            }),
            _ => Ok(()),
        }
    }
    fn checkpoint_poll(&mut self) -> Result<(), Error> {
        if self.stop_before == Some(self.entries.len()) {
            return Err(Error::HumanStepRequired {
                reason: "pause".into(),
            });
        }
        Ok(())
    }
}
fn success() -> ActionInvocationOutcome {
    ActionInvocationOutcome {
        target: TargetObservation::UniqueMatch {
            target_id: "document".into(),
            business_identity: "row".into(),
        },
        effect: EffectStatus::Succeeded,
        mutation_count: 1,
    }
}
fn definition() -> Definition {
    compile_template_from_value(
        GuidedTemplateId::ReplayRows,
        &json!({"procedure_id":"fixture.observe-row","procedure_version":1,
 "data_source":"in/orders.csv","target_scope":"orders","max_items":8,"batch_size":2}),
    )
    .unwrap()
    .definition
}
fn replay(
    port: &mut Calls,
    barrier: &mut EffectBarrierRegistry,
    items: &[Value],
    budget: &ReplayExecutionBudget,
) -> Result<ForEachExecutionResult, Error> {
    let mut stub = NullModelPort;
    let mut gate = ModelDispatchGate::forbidden(&mut stub);
    let result = execute_for_each_replay(&definition(), items, budget, port, &mut gate, barrier);
    assert_eq!((gate.dispatch_count(), gate.denied_attempt_count()), (0, 0));
    result
}
fn restore(registry: &EffectBarrierRegistry) -> EffectBarrierRegistry {
    let retained = serde_json::to_string(registry).unwrap();
    let loaded = serde_json::from_str(&retained).unwrap();
    assert_eq!(registry, &loaded);
    loaded
}
#[test]
fn m338d_every_checkpoint_resume_boundary_keeps_actions_and_batches_once() {
    let items = vec![
        json!({"row":"A"}),
        json!({"row":"B"}),
        json!({"row":"A"}),
        json!({"row":"D"}),
        json!({"row":"E"}),
    ];
    for cut in 0..=items.len() {
        let mut port = Calls {
            stop_before: Some(cut),
            ..Default::default()
        };
        let mut barriers = EffectBarrierRegistry::default();
        let partial = replay(&mut port, &mut barriers, &items, &Default::default());
        assert!(matches!(partial, Err(Error::HumanStepRequired { .. })));
        assert_eq!(port.entries.len(), cut);
        let mut saved = restore(&barriers);
        port.stop_before = None;
        let resumed = replay(&mut port, &mut saved, &items, &Default::default()).unwrap();
        assert_eq!(
            (
                resumed.item_count,
                resumed.completed_count,
                resumed.batch_count
            ),
            (5, 5, 3)
        );
        assert!(resumed.all_items_completed);
        assert_eq!(
            port.entries.iter().map(|x| x.2.clone()).collect::<Vec<_>>(),
            items
        );
        assert_ne!(port.entries[0].0, port.entries[2].0);
        assert_eq!(
            port.batches.iter().map(|v| (v.1, v.2)).collect::<Vec<_>>(),
            vec![(0, 2), (2, 4), (4, 5)]
        );
        let counts = (port.entries.len(), port.batches.len());
        let done = replay(&mut port, &mut saved, &items, &Default::default()).unwrap();
        assert_eq!(done.completed_count, 5);
        assert_eq!((port.entries.len(), port.batches.len()), counts);
    }
}
fn retry(fault: &'static str) -> (usize, usize, bool, usize) {
    let mut port = Calls {
        fault: Some(fault),
        ..Default::default()
    };
    let mut b = EffectBarrierRegistry::default();
    let one = [json!({"id":"A"})];
    assert!(
        replay(&mut port, &mut b, &one, &Default::default()).is_err(),
        "no initial fault {fault}"
    );
    let mut saved = restore(&b);
    let blocked = saved.pending_unknown_keys().len();
    port.fault = None;
    let second = replay(&mut port, &mut saved, &one, &Default::default());
    (
        port.entries.len(),
        port.batches.len(),
        second.is_ok(),
        blocked,
    )
}
#[test]
fn m338d_confirmed_absence_of_effect_allows_a_retry() {
    assert_eq!(retry("error-no-effect"), (2, 1, true, 0));
    assert_eq!(retry("batch-failed"), (1, 2, true, 0));
}
#[test]
fn m338d_ambiguous_result_and_mutation_failure_barriers_survive_restart() {
    for fault in ["missing", "multiple", "drift", "mismatch-result"] {
        assert_eq!(retry(fault), (1, 0, false, 1), "{fault}");
    }
    assert_eq!(retry("unknown-result"), (1, 0, false, 2));
    for fault in ["batch-unknown", "batch-locked"] {
        assert_eq!(retry(fault), (1, 1, false, 2), "{fault}");
    }
}
#[test]
fn m338d_item_port_unresolved_error_cannot_repeat_an_unreconciled_effect() {
    assert_eq!(
        retry("unknown-error"),
        (1, 0, false, 2),
        "unknown item error loses the dispatch barrier"
    );
}
#[test]
fn m338d_item_port_locked_error_cannot_repeat_an_unreconciled_effect() {
    assert_eq!(
        retry("mismatch-error"),
        (1, 0, false, 2),
        "an explicit locked_effect_key was ignored"
    );
}
#[test]
fn m338d_no_empty_target_identity_can_prove_success() {
    let mut p = Calls {
        fault: Some("empty-target"),
        ..Default::default()
    };
    let mut b = EffectBarrierRegistry::default();
    let r = replay(&mut p, &mut b, &[json!({"row":"A"})], &Default::default());
    assert!(
        r.is_err(),
        "row and batch marked complete despite absent target identity, calls = {} batches = {}",
        p.entries.len(),
        p.batches.len()
    );
}
#[test]
fn m338d_random_access_to_aliases_preserves_one_reconciliation_outcome() {
    let keys = ["logical", "item1", "item2"];
    for key in keys {
        for final_state in [Outcome::ConfirmedSuccess, Outcome::ConfirmedFailureNoEffect] {
            let mut b = EffectBarrierRegistry::default();
            b.mark_unknown_with_alias("item1", "logical");
            b.mark_unknown_with_alias("item2", "logical");
            b.link_alias("item1", "item2");
            b.link_alias("item1", "item1");
            assert_eq!(b.preferred_reconcile_key("item1"), "logical");
            for poll in [Outcome::StillRunning, Outcome::Conflict, Outcome::Unknown] {
                let seen = b.reconcile(key, poll);
                assert_eq!(seen.is_ok(), poll == Outcome::StillRunning);
                b = restore(&b);
                assert_eq!(b.pending_unknown_keys().len(), 3);
                for id in keys {
                    assert!(b.ensure_dispatchable(id).is_err());
                }
            }
            let value = b.reconcile(key, final_state).unwrap();
            let retry = final_state == Outcome::ConfirmedFailureNoEffect;
            assert_eq!(
                value,
                if retry {
                    ActionState::ObservedFailure
                } else {
                    ActionState::ObservedSuccess
                }
            );
            assert!(b.reconcile(key, final_state).is_err());
            assert!(b.pending_unknown_keys().is_empty());
            for id in keys {
                assert_eq!(b.ensure_dispatchable(id).is_ok(), retry);
            }
            if retry {
                b.mark_succeeded(key);
            }
            for id in keys {
                assert_eq!(b.state(id), Some(ActionState::ObservedSuccess));
                assert!(b.ensure_dispatchable(id).is_err());
            }
        }
    }
}
#[test]
fn m338d_retry_limits_are_checked_before_the_first_adapter_call() {
    let items = vec![json!("abc"), json!("def")];
    for b in [
        ReplayExecutionBudget {
            max_concurrent_workers: 0,
            ..Default::default()
        },
        ReplayExecutionBudget {
            max_concurrent_workers: 51,
            ..Default::default()
        },
        ReplayExecutionBudget {
            max_items: 0,
            ..Default::default()
        },
        ReplayExecutionBudget {
            max_items: 1,
            ..Default::default()
        },
        ReplayExecutionBudget {
            max_items: 10001,
            ..Default::default()
        },
        ReplayExecutionBudget {
            max_bytes: 1,
            ..Default::default()
        },
        ReplayExecutionBudget {
            max_steps: 1,
            ..Default::default()
        },
    ] {
        let mut port = Calls::default();
        let mut registry = EffectBarrierRegistry::default();
        assert!(replay(&mut port, &mut registry, &items, &b).is_err());
        assert!(port.entries.is_empty() && port.batches.is_empty());
        assert_eq!(registry, EffectBarrierRegistry::default());
    }
}
#[test]
fn m338d_pool_capacity_shrink_and_resume_keep_outstanding_units() {
    use AdmissionUnitKind::{AgentInvocation, ProviderProbe, ReplayWorker};
    assert!(AdmissionPool::new(0, 1).is_err());
    assert!(AdmissionPool::new(51, 1).is_err());
    let mut pool = AdmissionPool::new(4, 2).unwrap();
    for (kind, id) in [
        (AgentInvocation, "a"),
        (ReplayWorker, "r"),
        (ProviderProbe, "p"),
    ] {
        pool.acquire(kind, id).unwrap();
        assert!(pool.acquire(kind, id).is_err());
    }
    pool.acquire_browser_context("browser").unwrap();
    assert!(pool.acquire_browser_context("browser").is_err());
    pool.acquire_browser_context("tab").unwrap();
    assert!(pool.acquire_browser_context("third").is_err());
    assert_eq!(
        (
            pool.active_units(),
            pool.active_agents(),
            pool.active_replay_workers(),
            pool.active_probes(),
            pool.active_browser_contexts()
        ),
        (3, 1, 1, 1, 2)
    );
    pool.update_global_limit(1).unwrap();
    let mut after: AdmissionPool =
        serde_json::from_value(serde_json::to_value(&pool).unwrap()).unwrap();
    assert_eq!(after.active_units(), 3);
    assert!(after.acquire(ReplayWorker, "q").is_err());
    for (kind, id) in [
        (ReplayWorker, "r"),
        (AgentInvocation, "a"),
        (ProviderProbe, "p"),
    ] {
        assert!(after.release(kind, id));
        assert!(!after.release(kind, id));
    }
    assert!(after.acquire(ReplayWorker, "q").is_ok());
    assert!(after.release_browser_context("browser"));
    assert!(after.update_global_limit(0).is_err());
    assert!(after.update_global_limit(51).is_err());
    assert_eq!(after.global_limit(), 1);
}
