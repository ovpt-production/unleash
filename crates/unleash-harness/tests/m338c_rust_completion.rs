// SPDX-License-Identifier: Apache-2.0
//! Native Rust port of `crates/unleash-harness/tests/m338c_rust_completion.py` (`M338-UNL-R003`).
//! Cross-checks completion predicate evaluation between the live mechanical replay engine
//! and durable `evaluate_workflow_guard_json` re-evaluation after body closure.

use std::collections::BTreeMap;
use std::error::Error;

use serde_json::{Map, Value, json};
use unleash_domain::{GuardTruth, evaluate_workflow_guard_json};
use unleash_harness::{
    ast::decode,
    compiler::{validate_local_references, validate_result_visibility},
    engine::automation::{
        AutomationError, ModelDispatchGate, NullModelPort, builtin_replay_capabilities,
        replay::{
            ActionInvocationOutcome, BatchSummary, EffectBarrierRegistry, EffectStatus,
            ReplayActionPort, ReplayExecutionBudget, ReplayExecutionContext, TargetObservation,
            execute_mechanical_replay_with_context,
        },
    },
};

type TestResult = Result<(), Box<dyn Error>>;

#[derive(Default)]
struct NoopJournal {
    results: BTreeMap<String, Value>,
}

impl ReplayActionPort for NoopJournal {
    fn execute_item(
        &mut self,
        id: &str,
        _: usize,
        _: &Value,
        _: &str,
    ) -> Result<ActionInvocationOutcome, AutomationError> {
        Ok(ActionInvocationOutcome {
            target: TargetObservation::UniqueMatch {
                target_id: id.to_owned(),
                business_identity: String::from("lot"),
            },
            effect: EffectStatus::Succeeded,
            mutation_count: 0,
        })
    }

    fn execute_batch_hook(&mut self, _: &str, _: &BatchSummary) -> Result<(), AutomationError> {
        Ok(())
    }

    fn on_body_closed_results(&mut self, results: &BTreeMap<String, Value>) {
        self.results = results.clone();
    }
}

fn verify_completion_parity(
    inputs: &Value,
    facts: &Value,
    field: &str,
    expected: GuardTruth,
) -> TestResult {
    let guard = json!({
        "op": "any",
        "terms": [
            {"op": "exists", "path": field},
            {"op": "eq", "path": "/facts/approved", "value": true}
        ]
    });
    let workflow = json!({
        "schema_version": "unleash.workflow.v1.2",
        "workflow_id": "m338c.completion.parity",
        "version": 1,
        "name": "Parité de complétion",
        "description": "Contrôle la parité moteur/reprise sans lignes synthétiques.",
        "model_policy": "forbidden",
        "bindings": {},
        "budget": {
            "max_duration_seconds": 120,
            "max_step_activations": 30,
            "max_llm_calls": 0,
            "max_output_tokens": 0,
            "max_cost_microusd": 0,
            "max_agent_executions": 0,
            "max_concurrent_action_executions": 1
        },
        "body": {
            "id": "prepare",
            "kind": "action",
            "scope_key": "implementation",
            "operation": {"id": "demo.data.observe", "version": 1},
            "contract_profile": {"id": "demo.contract.observe", "version": 1},
            "inputs": {},
            "timeout_seconds": 30,
            "max_attempts": 1,
            "retry_policy": "never"
        },
        "completion": {"success_when": guard}
    });

    let definition = decode(&serde_json::to_vec(&workflow)?)?;
    assert!(validate_local_references(&definition).is_empty());
    assert!(validate_result_visibility(&definition).is_empty());

    let mut journal = NoopJournal::default();
    let mut model = NullModelPort;
    let context = ReplayExecutionContext {
        pinned_inputs: inputs.as_object(),
        admitted_facts: facts.as_object(),
        has_automation_rows: false,
        ..Default::default()
    };
    let engine_outcome = execute_mechanical_replay_with_context(
        &definition,
        &[],
        &context,
        &ReplayExecutionBudget::default(),
        &mut journal,
        &mut ModelDispatchGate::forbidden(&mut model),
        &mut EffectBarrierRegistry::default(),
        &builtin_replay_capabilities(),
    );
    let engine_truth = match engine_outcome {
        Ok(_) => GuardTruth::True,
        Err(AutomationError::DoneNotMet { .. }) => GuardTruth::False,
        Err(AutomationError::GuardUnknown { .. }) => GuardTruth::Unknown,
        Err(other) => return Err(format!("unexpected engine outcome: {other:?}").into()),
    };

    let restored_with_empty_slice = evaluate_workflow_guard_json(
        &guard,
        inputs.as_object(),
        facts.as_object(),
        Some(&Map::new()),
        Some(&[]),
    )?;
    let restored_with_none = evaluate_workflow_guard_json(
        &guard,
        inputs.as_object(),
        facts.as_object(),
        Some(&Map::new()),
        None,
    )?;

    assert_eq!(engine_truth, expected, "engine mismatch for {field}");
    assert_eq!(
        restored_with_empty_slice, expected,
        "restored(Some(&[])) mismatch for {field}"
    );
    assert_eq!(
        restored_with_none, expected,
        "restored(None) mismatch for {field}"
    );
    Ok(())
}

#[test]
fn m338c_control_explicit_empty_rows_are_present() -> TestResult {
    verify_completion_parity(
        &json!({"rows": []}),
        &json!({"approved": false}),
        "/input/rows",
        GuardTruth::True,
    )
}

#[test]
fn m338c_control_missing_non_row_field() -> TestResult {
    verify_completion_parity(
        &json!({}),
        &json!({"approved": false}),
        "/input/other",
        GuardTruth::False,
    )
}

#[test]
fn m338c_control_empty_rows_have_no_first_item() -> TestResult {
    verify_completion_parity(
        &json!({}),
        &json!({"approved": false}),
        "/input/rows/0",
        GuardTruth::False,
    )
}

#[test]
fn m338c_control_positive_fact_survives_reload() -> TestResult {
    verify_completion_parity(
        &json!({}),
        &json!({"approved": true}),
        "/input/rows",
        GuardTruth::True,
    )
}

#[test]
fn m338c_missing_fact_remains_undetermined_until_decision() -> TestResult {
    verify_completion_parity(&json!({}), &json!({}), "/input/rows", GuardTruth::Unknown)
}

#[test]
fn m338c_negative_fact_must_not_satisfy_absent_rows() -> TestResult {
    verify_completion_parity(
        &json!({}),
        &json!({"approved": false}),
        "/input/rows",
        GuardTruth::False,
    )
}
