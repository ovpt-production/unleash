// SPDX-License-Identifier: Apache-2.0
//! F019. Drive the real supervision machine through a persisted JSON checkpoint.
//! The sole fake port is a deterministic provider of supervisor decisions.
#![allow(
    clippy::unwrap_used,
    clippy::indexing_slicing,
    clippy::unreadable_literal,
    clippy::redundant_closure_for_method_calls,
    clippy::if_not_else,
    clippy::semicolon_if_nothing_returned
)]
use serde_json::{Value, json};
use unleash_domain::{ModelPolicy, ReconcileOutcome as Outcome, Sha256Digest};
use unleash_harness::engine::automation::{
    AutomationError as Error, ExecutionMode as Mode, ModelCallOutcome, ModelCallPort,
    ModelCallRequest, ModelDispatchGate, ModelRequestKind,
    supervision::{
        CheckpointPolicy::{LeaderReview as Review, MechanicalOnly as Mechanical},
        SupervisionSession as Session, SupervisionState as State, *,
    },
};
fn digest(data: &[u8]) -> Sha256Digest {
    Sha256Digest::from_bytes(data)
}
fn observation(step: &str, revision: u64) -> ObservationReport {
    ObservationReport {
        schema_version: "unleash.automation-observation.v1".into(),
        run_id: "run-a".into(),
        step_activation_id: step.into(),
        observed_revision: revision,
        outcome: ObservationOutcome::Observed,
        safe_to_continue: true,
        effect_state: EffectState::Known,
        reason: "applied".into(),
        action_refs: vec![format!("action-{step}")],
        assertion_refs: vec![format!("check-{step}")],
        log_refs: vec![format!("log-{step}")],
        capture_limits: vec![],
        mandatory_assertions_passed: true,
    }
}
fn uncertain(step: &str, actions: &[&str]) -> ObservationReport {
    let mut o = observation(step, 8);
    o.outcome = ObservationOutcome::Unknown;
    o.effect_state = EffectState::Unknown;
    o.mandatory_assertions_passed = false;
    o.safe_to_continue = false;
    o.action_refs = actions.iter().map(|x| x.to_string()).collect();
    o
}
fn block(id: &str, policy: CheckpointPolicy) -> BlockSpec {
    BlockSpec {
        block_id: id.into(),
        action_count: 2,
        checkpoint_policy: policy,
        approval_gate: ApprovalGatePolicy::None,
        declared_corrective_branches: vec!["fix".into()],
        declared_exception_routes: Vec::new(),
    }
}
fn limits() -> SupervisionBudget {
    SupervisionBudget {
        max_iterations: 12,
        max_supervisor_calls: 3,
        max_escalations: 1,
        max_cost_microusd: 30,
    }
}
fn start(blocks: &[BlockSpec], budget: SupervisionBudget) -> Session {
    Session::new(
        Mode::SupervisedBlocks,
        ModelPolicy::AllowedBounded,
        "orders".into(),
        2,
        digest(b"wf"),
        digest(b"data"),
        blocks.to_vec(),
        budget,
    )
    .unwrap()
}
fn snapshot(s: &Session) -> SupervisionCheckpoint {
    let cp = s.to_checkpoint().unwrap();
    let bytes = serde_json::to_vec(&cp).unwrap();
    let copy: SupervisionCheckpoint = serde_json::from_slice(&bytes).unwrap();
    assert_eq!(copy, cp);
    copy
}
fn restart(s: &Session, blocks: &[BlockSpec]) -> Session {
    let cp = snapshot(s);
    let old = s.fence();
    let revived = Session::resume_from_checkpoint(
        cp.clone(),
        blocks.to_vec(),
        cp.budget.clone(),
        digest(b"wf"),
        digest(b"data"),
    )
    .unwrap();
    let check = snapshot(&revived);
    assert_eq!(revived.fence(), old + 1);
    assert_eq!(check.completed_blocks, cp.completed_blocks);
    assert_eq!(check.total_actions_executed, cp.total_actions_executed);
    assert_eq!(check.iterations_used, cp.iterations_used);
    assert_eq!(check.supervisor_calls_used, cp.supervisor_calls_used);
    assert_eq!(check.cost_microusd_used, cp.cost_microusd_used);
    assert_eq!(check.state, cp.state);
    assert_eq!(check.last_observation, cp.last_observation);
    assert_eq!(check.unresolved_effects, cp.unresolved_effects);
    revived
}
fn advance(s: &mut Session, o: ObservationReport) -> Result<(), Error> {
    s.step_block(s.fence(), o)
}
fn apply(s: &mut Session, d: SupervisorDecision) -> Result<(), Error> {
    s.apply_supervisor_decision(s.fence(), d)
}
fn proceed() -> SupervisorDecision {
    SupervisorDecision::Continue {
        reason: "ok".into(),
        evidence_bundle_id: "b:8".into(),
        observed_revision: 8,
    }
}
fn reconcile(refs: &[&str]) -> SupervisorDecision {
    SupervisorDecision::Reconcile {
        reason: "recheck".into(),
        evidence_bundle_id: "b:8".into(),
        observed_revision: 8,
        target_action_refs: refs.iter().map(|x| x.to_string()).collect(),
    }
}
fn interrupt(s: &mut Session) {
    s.raise_human_challenge(HumanChallenge {
        reason: "review".into(),
        expected_account: "operator".into(),
    })
    .unwrap();
}
fn resumed() -> HumanReobservation {
    HumanReobservation {
        observed_account: "operator".into(),
        mandate_valid: true,
        preconditions_met: true,
    }
}
fn schema() -> jsonschema::Validator {
    let raw: Value = serde_json::from_str(include_str!(
        "../../../.claude/schemas/automation-observation.schema.json"
    ))
    .unwrap();
    jsonschema::draft202012::options().build(&raw).unwrap()
}
#[test]
fn m338d_observation_public_shape_decodes_on_both_sides() {
    let mut report = serde_json::to_value(observation("a", 8)).unwrap();
    report
        .as_object_mut()
        .unwrap()
        .remove("mandatory_assertions_passed");
    assert!(schema().is_valid(&report));
    let result = serde_json::from_value::<ObservationReport>(report);
    assert!(
        result.is_ok(),
        "schema-valid observation rejected by engine: {result:?}"
    );
}
#[test]
fn m338d_engine_observations_can_be_serialized_to_the_public_schema() {
    let report = observation("a", 8);
    report.validate().unwrap();
    let val = serde_json::to_value(report).unwrap();
    let errors: Vec<_> = schema()
        .iter_errors(&val)
        .map(|err| err.to_string())
        .collect();
    assert!(
        errors.is_empty(),
        "engine output differs from closed schema: {errors:?}"
    );
}
#[test]
fn m338d_observation_no_impossible_combinations() {
    for effect in [EffectState::None, EffectState::Known, EffectState::Unknown] {
        for outcome in [
            ObservationOutcome::Observed,
            ObservationOutcome::Unknown,
            ObservationOutcome::ExpectedFailure,
        ] {
            for safe in [false, true] {
                for assertions in [false, true] {
                    for with_ref in [false, true] {
                        let mut obs = observation("a", 8);
                        obs.effect_state = effect;
                        obs.outcome = outcome;
                        obs.safe_to_continue = safe;
                        obs.mandatory_assertions_passed = assertions;
                        if !with_ref {
                            obs.action_refs.clear();
                        }
                        let mut wire = serde_json::to_value(&obs).unwrap();
                        wire.as_object_mut()
                            .unwrap()
                            .remove("mandatory_assertions_passed");
                        let permitted = schema().is_valid(&wire) && (!safe || assertions);
                        assert_eq!(
                            obs.validate().is_ok(),
                            permitted,
                            "{effect:?} {outcome:?} safe={safe} assert={assertions} ref={with_ref}"
                        );
                    }
                }
            }
        }
    }
    for k in ["run_id", "step_activation_id", "schema_version"] {
        let mut val = serde_json::to_value(observation("a", 8)).unwrap();
        val[k] = json!(" ");
        assert!(
            serde_json::from_value::<ObservationReport>(val)
                .unwrap()
                .validate()
                .is_err(),
            "{k}"
        );
    }
}
#[test]
fn m338d_observation_lengths_and_lists_follow_the_same_contract() {
    let schema = schema();
    let mut accepted = Vec::new();
    for (key, value) in [
        ("run_id", json!("r".repeat(257))),
        ("step_activation_id", json!("s".repeat(257))),
        ("observed_revision", json!(9007199254740992_u64)),
        ("reason", json!("")),
        ("reason", json!("a".repeat(4097))),
        ("action_refs", json!([""])),
        ("action_refs", json!(["a", "a"])),
        ("assertion_refs", json!(["c", "c"])),
        ("log_refs", json!(["l", "l"])),
        ("capture_limits", json!(vec!["miss"; 129])),
    ] {
        let mut val = serde_json::to_value(observation("a", 8)).unwrap();
        val[key] = value;
        let candidate: ObservationReport = serde_json::from_value(val.clone()).unwrap();
        val.as_object_mut()
            .unwrap()
            .remove("mandatory_assertions_passed");
        assert!(!schema.is_valid(&val));
        let mut s = start(&[block("b", Mechanical)], limits());
        if advance(&mut s, candidate).is_ok() {
            assert_eq!(snapshot(&s).completed_blocks.len(), 1);
            accepted.push(key);
        }
    }
    assert!(
        accepted.is_empty(),
        "invalid fields still sealed the block: {accepted:?}"
    );
}
#[test]
fn m338d_initialization_is_bounded() {
    let make =
        |m, p, v, b| Session::new(m, p, "wf".into(), 1, digest(b"wf"), digest(b"data"), v, b);
    for m in [
        Mode::SupervisedBlocks,
        Mode::DeterministicReplay,
        Mode::AgentWorkflow,
    ] {
        for p in [ModelPolicy::AllowedBounded, ModelPolicy::Forbidden] {
            let result = make(m, p, vec![block("b", Review)], limits());
            assert_eq!(
                result.is_ok(),
                m == Mode::SupervisedBlocks && p == ModelPolicy::AllowedBounded
            );
        }
    }
    assert!(
        make(
            Mode::SupervisedBlocks,
            ModelPolicy::AllowedBounded,
            vec![],
            limits()
        )
        .is_err()
    );
    let mut b = limits();
    b.max_iterations = 0;
    assert!(
        make(
            Mode::SupervisedBlocks,
            ModelPolicy::AllowedBounded,
            vec![block("b", Mechanical)],
            b
        )
        .is_err()
    );
}
#[test]
fn m338d_human_pause_precedes_action_and_survives_three_reloads() {
    let blocks = [block("b", Mechanical)];
    let mut s = start(&blocks, limits());
    assert!(s.accept_step_intervention_done().is_err());
    assert!(s.complete_human_reobservation(resumed()).is_err());
    interrupt(&mut s);
    s = restart(&s, &blocks);
    assert!(advance(&mut s, observation("a", 8)).is_err());
    assert!(s.complete_human_reobservation(resumed()).is_err());
    s.accept_step_intervention_done().unwrap();
    s = restart(&s, &blocks);
    for x in [
        HumanReobservation {
            mandate_valid: false,
            ..resumed()
        },
        HumanReobservation {
            preconditions_met: false,
            ..resumed()
        },
    ] {
        let before = snapshot(&s);
        assert!(s.complete_human_reobservation(x).is_err());
        assert_eq!(snapshot(&s), before);
    }
    s.complete_human_reobservation(resumed()).unwrap();
    s = restart(&s, &blocks);
    assert_eq!(s.state(), &State::Ready);
    assert_eq!(snapshot(&s).total_actions_executed, 0);
    advance(&mut s, observation("a", 8)).unwrap();
    assert_eq!(
        s.state(),
        &State::Completed {
            blocks_executed: 1,
            total_actions_executed: 2
        }
    );
    assert!(
        s.raise_human_challenge(HumanChallenge {
            reason: "late".into(),
            expected_account: "operator".into()
        })
        .is_err()
    );
}
#[test]
fn m338d_pausing_a_pending_review_does_not_repeat_the_mechanical_effect() {
    let blocks = [block("b", Review)];
    let mut s = start(&blocks, limits());
    advance(&mut s, observation("a", 8)).unwrap();
    interrupt(&mut s);
    s = restart(&s, &blocks);
    s.accept_step_intervention_done().unwrap();
    s.complete_human_reobservation(resumed()).unwrap();
    let repeated = advance(&mut s, observation("a", 8));
    let cp = snapshot(&s);
    assert_eq!(
        (
            repeated.is_ok(),
            cp.iterations_used,
            cp.total_actions_executed
        ),
        (false, 1, 2),
        "a human pause must restore the pending review"
    );
    apply(&mut s, proceed()).unwrap();
}
#[test]
fn m338d_persistence_and_replay_identity() {
    let blocks = [block("b", Mechanical), block("next", Mechanical)];
    let mut s = start(&blocks, limits());
    advance(&mut s, observation("a", 8)).unwrap();
    let cp = snapshot(&s);
    let mut other_blocks = blocks.clone();
    other_blocks[0].action_count = 7;
    let mut other_budget = limits();
    other_budget.max_supervisor_calls = 7;
    for (bs, bgt, wf, data) in [
        (
            other_blocks.to_vec(),
            limits(),
            b"wf".as_slice(),
            b"data".as_slice(),
        ),
        (blocks.to_vec(), other_budget, b"wf", b"data"),
        (blocks.to_vec(), limits(), b"wf2", b"data"),
        (blocks.to_vec(), limits(), b"wf", b"data2"),
    ] {
        assert!(matches!(
            Session::resume_from_checkpoint(cp.clone(), bs, bgt, digest(wf), digest(data)),
            Err(Error::StaleEvidence { .. })
        ));
    }
    let mut reloaded = restart(&s, &blocks);
    assert!(matches!(
        reloaded.step_block(s.fence(), observation("b", 9)),
        Err(Error::StaleEvidence { .. })
    ));
    let before = snapshot(&reloaded);
    assert!(advance(&mut reloaded, observation("a", 8)).is_err());
    assert_eq!(snapshot(&reloaded), before);
    advance(&mut reloaded, observation("b", 9)).unwrap();
    let final_state = restart(&reloaded, &blocks);
    assert_eq!(
        final_state.state(),
        &State::Completed {
            blocks_executed: 2,
            total_actions_executed: 4
        }
    );
    assert_eq!(final_state.completed_blocks()[1].fence, reloaded.fence());
}
#[test]
fn m338d_same_observation_with_a_new_log_cannot_close_a_different_block() {
    let blocks = [block("b", Mechanical), block("next", Mechanical)];
    let mut s = start(&blocks, limits());
    let mut observed = observation("a", 8);
    advance(&mut s, observed.clone()).unwrap();
    s = restart(&s, &blocks);
    observed.log_refs.push("late-diagnostic".into());
    let retry = advance(&mut s, observed);
    let cp = snapshot(&s);
    assert_eq!(
        (
            retry.is_ok(),
            cp.completed_blocks.len(),
            cp.total_actions_executed
        ),
        (false, 1, 2),
        "same run, activation, revision and action were already sealed"
    );
}
#[test]
fn m338d_single_run_cannot_switch_its_identity_at_block_boundary() {
    let blocks = [block("b", Mechanical), block("next", Mechanical)];
    let mut s = start(&blocks, limits());
    advance(&mut s, observation("a", 8)).unwrap();
    s = restart(&s, &blocks);
    let mut next = observation("next", 9);
    next.run_id = "other-run".into();
    let retry = advance(&mut s, next);
    let cp = snapshot(&s);
    assert_eq!(
        (
            retry.is_ok(),
            cp.completed_blocks.len(),
            cp.total_actions_executed
        ),
        (false, 1, 2)
    );
}
#[test]
fn m338d_unknown_effect_reconciliation_matrix() {
    use Outcome::*;
    for policy in [Mechanical, Review] {
        let bs = [block("b", policy)];
        for x in [ConfirmedSuccess, ConfirmedFailureNoEffect] {
            for y in [ConfirmedSuccess, ConfirmedFailureNoEffect] {
                let mut s = start(&bs, limits());
                assert!(matches!(
                    advance(&mut s, uncertain("a", &["z", "a"])),
                    Err(Error::UnresolvedEffect { .. })
                ));
                s = restart(&s, &bs);
                let initial = snapshot(&s);
                assert_eq!(initial.unresolved_effects, ["a", "z"]);
                assert!(advance(&mut s, observation("a", 9)).is_err());
                assert!(
                    s.reconcile_unknown_effect("outside", ConfirmedSuccess)
                        .is_err()
                );
                for transient in [StillRunning, Conflict, Unknown] {
                    assert!(matches!(
                        s.reconcile_unknown_effect("a", transient),
                        Err(Error::UnresolvedEffect { .. })
                    ));
                    assert_eq!(snapshot(&s), initial);
                }
                s.reconcile_unknown_effect("z", x).unwrap();
                s = restart(&s, &bs);
                assert_eq!(snapshot(&s).unresolved_effects, ["a"]);
                s.reconcile_unknown_effect("a", y).unwrap();
                s = restart(&s, &bs);
                let cp = snapshot(&s);
                assert_eq!(cp.total_actions_executed, 2);
                assert!(cp.unresolved_effects.is_empty());
                if x == ConfirmedFailureNoEffect && y == ConfirmedFailureNoEffect {
                    assert_eq!(s.state(), &State::Ready);
                    continue;
                }
                assert!(advance(&mut s, observation("a", 9)).is_err());
                if x != y {
                    assert!(
                        s.reobserve_reconciled_block(s.fence(), observation("a", 9))
                            .is_err()
                    );
                    if policy == Mechanical {
                        assert!(
                            matches!(s.state(),State::SuspendedFailure{code,..} if code=="PARTIAL_EFFECT_FAILURE")
                        );
                    } else {
                        assert!(apply(&mut s, proceed()).is_err());
                    }
                } else {
                    assert!(
                        s.reobserve_reconciled_block(s.fence(), observation("a", 7))
                            .is_err()
                    );
                    assert!(
                        s.reobserve_reconciled_block(s.fence(), uncertain("a", &["z", "a"]))
                            .is_err()
                    );
                    s.reobserve_reconciled_block(s.fence(), observation("a", 9))
                        .unwrap();
                    if policy == Review {
                        apply(
                            &mut s,
                            SupervisorDecision::Continue {
                                reason: "ok".into(),
                                evidence_bundle_id: "b:9".into(),
                                observed_revision: 9,
                            },
                        )
                        .unwrap();
                    }
                    assert_eq!(
                        s.state(),
                        &State::Completed {
                            blocks_executed: 1,
                            total_actions_executed: 2
                        }
                    );
                    assert_eq!(snapshot(&s).iterations_used, 2);
                }
            }
        }
    }
}
#[test]
fn m338d_reobservation_is_tied_to_the_run_and_original_activation() {
    let blocks = [block("b", Mechanical)];
    let mut s = start(&blocks, limits());
    assert!(advance(&mut s, uncertain("a", &["action-a"])).is_err());
    s.reconcile_unknown_effect("action-a", Outcome::ConfirmedSuccess)
        .unwrap();
    let mut accepted = vec![];
    for (run, id, rev) in [
        ("other-run", "a", 9),
        ("run-a", "different-step", 1),
        ("other-run", "different-step", 1),
    ] {
        let mut x = restart(&s, &blocks);
        let mut o = observation(id, rev);
        o.run_id = run.into();
        if x.reobserve_reconciled_block(x.fence(), o).is_ok() {
            assert_eq!(snapshot(&x).completed_blocks.len(), 1);
            accepted.push((run, id, rev));
        }
    }
    assert!(
        accepted.is_empty(),
        "foreign observations closed the waiting block: {accepted:?}"
    );
}
#[test]
fn m338d_review_does_not_reopen_confirmed_work_for_an_unrelated_reference() {
    let blocks = [block("b", Review)];
    let mut s = start(&blocks, limits());
    advance(&mut s, observation("a", 8)).unwrap();
    let result = apply(&mut s, reconcile(&["action-not-in-report"]));
    if result.is_ok() {
        s = restart(&s, &blocks);
        s.reconcile_unknown_effect("action-not-in-report", Outcome::ConfirmedFailureNoEffect)
            .unwrap();
        let repeated = advance(&mut s, observation("a", 8));
        let cp = snapshot(&s);
        assert_eq!(
            (repeated.is_ok(), cp.total_actions_executed),
            (false, 2),
            "unrelated no-effect status reopened an observed action"
        );
    }
}
#[test]
fn m338d_review_targets_and_branches_are_checked_before_effects() {
    let blocks = [block("b", Review)];
    let mut s = start(&blocks, limits());
    assert!(apply(&mut s, proceed()).is_err());
    assert!(
        s.reconcile_unknown_effect("missing", Outcome::Unknown)
            .is_err()
    );
    assert!(
        s.reobserve_reconciled_block(s.fence(), observation("a", 8))
            .is_err()
    );
    advance(&mut s, observation("a", 8)).unwrap();
    let checkpoint = snapshot(&s);
    for (field, val) in [
        ("evidence_bundle_id", json!("x:8")),
        ("observed_revision", json!(7)),
    ] {
        let mut d = serde_json::to_value(proceed()).unwrap();
        d[field] = val;
        assert!(matches!(
            apply(&mut s, serde_json::from_value(d).unwrap()),
            Err(Error::StaleEvidence { .. })
        ));
    }
    for refs in [vec![], vec!["a", " "]] {
        assert!(apply(&mut s, reconcile(&refs)).is_err());
    }
    let correction = |id: &str| SupervisorDecision::Correct {
        reason: "repair".into(),
        evidence_bundle_id: "b:8".into(),
        observed_revision: 8,
        corrective_branch_id: id.into(),
    };
    assert!(apply(&mut s, correction("missing")).is_err());
    assert_eq!(snapshot(&s), checkpoint);
    apply(&mut s, correction("fix")).unwrap();
    assert_eq!(
        snapshot(&s).completed_blocks[0].decision,
        Some(correction("fix"))
    );
}
#[test]
fn m338d_failure_route_and_escalation_limit() {
    for route in [false, true] {
        for maximum in [0, 1] {
            let mut b = block("b", Mechanical);
            if route {
                b.declared_exception_routes.push("expected".into());
            }
            let mut budget = limits();
            budget.max_escalations = maximum;
            let mut s = start(&[b], budget);
            let mut obs = observation("a", 8);
            obs.outcome = ObservationOutcome::ExpectedFailure;
            obs.safe_to_continue = false;
            let seen = advance(&mut s, obs);
            assert_eq!(seen.is_ok(), route);
            if !route {
                assert!(
                    matches!(s.state(),State::SuspendedFailure{code,..}if code=="UNHANDLED_BLOCK_FAILURE")
                );
                continue;
            }
            assert!(apply(&mut s, proceed()).is_err());
            let result = apply(
                &mut s,
                SupervisorDecision::Escalate {
                    reason: "expert".into(),
                    evidence_bundle_id: "b:8".into(),
                    observed_revision: 8,
                },
            );
            assert_eq!(result.is_ok(), maximum == 1);
            assert_eq!(snapshot(&s).escalations_used, maximum);
            assert_eq!(matches!(s.state(), State::Escalated { .. }), maximum == 1);
        }
    }
}
#[test]
fn m338d_mechanical_failures_and_iteration_limit_are_recorded() {
    let bs = [block("b", Mechanical), block("c", Mechanical)];
    for checks in [true, false] {
        let mut s = start(&bs, limits());
        let mut obs = observation("a", 8);
        obs.safe_to_continue = false;
        obs.mandatory_assertions_passed = checks;
        assert!(advance(&mut s, obs).is_err());
        let after = restart(&s, &bs);
        assert!(
            matches!(after.state(),State::SuspendedFailure{code,..} if code=="BUSINESS_POSTCONDITION_FAILED")
        );
        assert_eq!(after.completed_blocks().len(), 0);
        assert_eq!(snapshot(&after).total_actions_executed, 2);
    }
    let mut budget = limits();
    budget.max_iterations = 1;
    let mut s = start(&bs, budget.clone());
    advance(&mut s, observation("a", 8)).unwrap();
    s = restart(&s, &bs);
    assert!(matches!(
        advance(&mut s, observation("c", 9)),
        Err(Error::SupervisionBudgetExhausted { .. })
    ));
    let mut y = start(&bs, budget);
    assert!(advance(&mut y, uncertain("a", &["action-a"])).is_err());
    y.reconcile_unknown_effect("action-a", Outcome::ConfirmedSuccess)
        .unwrap();
    assert!(matches!(
        y.reobserve_reconciled_block(y.fence(), observation("a", 9)),
        Err(Error::SupervisionBudgetExhausted { .. })
    ));
}
struct Fixture {
    payload: Option<Value>,
    cost: u64,
}
impl ModelCallPort for Fixture {
    fn invoke(&mut self, req: &ModelCallRequest) -> Result<ModelCallOutcome, Error> {
        assert_eq!(req.caller_step, "b");
        let payload = self.payload.clone().ok_or_else(|| Error::InputInvalid {
            message: "fixture interrupted".into(),
        })?;
        Ok(ModelCallOutcome {
            payload,
            cost_microusd: self.cost,
            output_tokens: 3,
        })
    }
}
fn request(cost: u64) -> ModelCallRequest {
    ModelCallRequest {
        kind: ModelRequestKind::TextGeneration,
        caller_step: "b".into(),
        request_ref: "request-1".into(),
        estimated_cost_microusd: cost,
    }
}
#[test]
fn m338d_model_counters_and_dispatch_errors_survive_restart() {
    let blocks = [block("b", Review)];
    for (estimate, actual, reply, calls, cost, completed) in [
        (31, 0, Some(json!({})), 0, 0, false),
        (5, 0, None, 1, 0, false),
        (5, 7, Some(json!({"decision":"unknown"})), 1, 7, false),
        (
            5,
            31,
            Some(serde_json::to_value(proceed()).unwrap()),
            1,
            31,
            false,
        ),
        (
            30,
            30,
            Some(serde_json::to_value(proceed()).unwrap()),
            1,
            30,
            true,
        ),
    ] {
        let mut budget = limits();
        budget.max_supervisor_calls = 1;
        let mut s = start(&blocks, budget);
        let mut stub = Fixture {
            payload: reply,
            cost: actual,
        };
        let mut gate =
            ModelDispatchGate::bounded(Mode::SupervisedBlocks, 2, 100, &mut stub).unwrap();
        assert!(
            s.invoke_supervisor(s.fence(), &mut gate, &request(estimate))
                .is_err()
        );
        advance(&mut s, observation("a", 8)).unwrap();
        let outcome = s.invoke_supervisor(s.fence(), &mut gate, &request(estimate));
        assert_eq!(outcome.is_ok(), completed);
        assert_eq!(gate.dispatch_count(), calls);
        s = restart(&s, &blocks);
        let cp = snapshot(&s);
        assert_eq!(u64::from(cp.supervisor_calls_used), calls);
        assert_eq!(cp.cost_microusd_used, cost);
        assert_eq!(cp.completed_blocks.len(), usize::from(completed));
        if calls == 1 {
            assert!(
                s.invoke_supervisor(s.fence(), &mut gate, &request(1))
                    .is_err()
            );
            assert_eq!(gate.dispatch_count(), 1);
        }
    }
}
#[test]
fn m338d_version_and_cost_boundaries_for_a_new_repair_draft() {
    let mut spec = RepairJobSpec {
        source_workflow_id: "orders".into(),
        source_version: 8,
        source_digest: digest(b"v8"),
        incident_ref: "incident".into(),
        repair_draft_id: "v9-draft".into(),
        new_cost_microusd: 8,
        mandate: RepairMandate::PreauthorizedBounded {
            policy_id: "fixture".into(),
            max_cost_microusd: 8,
        },
    };
    let plan = authorize_repair_job(&spec).unwrap();
    assert_eq!(
        (
            plan.source_version,
            plan.target_draft_version,
            plan.allocated_cost_microusd
        ),
        (8, 9, 8)
    );
    assert_eq!(plan.repair_draft_id, spec.repair_draft_id);
    assert_eq!(plan.incident_ref, spec.incident_ref);
    spec.new_cost_microusd = 9;
    assert!(matches!(
        authorize_repair_job(&spec),
        Err(Error::SupervisionBudgetExhausted { .. })
    ));
    spec.new_cost_microusd = 8;
    for which in ["incident", "draft"] {
        let mut empty = spec.clone();
        if which == "incident" {
            empty.incident_ref.clear()
        } else {
            empty.repair_draft_id.clear()
        }
        assert!(matches!(
            authorize_repair_job(&empty),
            Err(Error::InputInvalid { .. })
        ));
    }
    spec.source_version = u64::MAX;
    if let Ok(p) = authorize_repair_job(&spec) {
        assert!(
            p.target_draft_version > p.source_version,
            "saturated target reuses source version {}",
            p.source_version
        );
    }
}
#[test]
fn m338d_deprecated_version_allows_only_a_replay_already_pinned() {
    use ArtifactRegistryStatus::*;
    for new in [false, true] {
        assert!(check_artifact_eligibility(&Published, new).is_ok());
        assert_eq!(
            check_artifact_eligibility(
                &Deprecated {
                    reason: "old".into()
                },
                new
            )
            .is_ok(),
            !new
        );
        assert!(
            check_artifact_eligibility(
                &Revoked {
                    reason: "retired".into()
                },
                new
            )
            .is_err()
        );
        assert!(matches!(
            check_artifact_eligibility(
                &Purged {
                    missing_object_ref: "missing".into()
                },
                new
            ),
            Err(Error::BundleUnavailable { .. })
        ));
    }
}
