// SPDX-License-Identifier: Apache-2.0
//! FIAB-1394. Les conditions de fin conservent les mêmes lignes après apport de preuve.

use std::{collections::BTreeMap, error::Error};

use serde_json::{Value, json};
use unleash_domain::{GuardTruth, evaluate_workflow_guard_json};
use unleash_harness::{
    ast::decode,
    compiler::{validate_local_references, validate_result_visibility},
    engine::automation::{
        AutomationError, ModelDispatchGate, NullModelPort, builtin_replay_capabilities,
        replay::{
            ActionInvocationOutcome, BatchSummary, EffectBarrierRegistry, EffectStatus,
            ForEachExecutionResult, ReplayActionPort, ReplayExecutionBudget,
            ReplayExecutionContext, TargetObservation, execute_mechanical_replay_with_context,
        },
    },
};

type TestResult = Result<(), Box<dyn Error>>;
type Outcome = Result<ForEachExecutionResult, AutomationError>;

#[derive(Default, Debug)]
struct Journal {
    calls: Vec<String>,
    results: BTreeMap<String, Value>,
}

impl ReplayActionPort for Journal {
    fn execute_item(
        &mut self,
        id: &str,
        _: usize,
        _: &Value,
        _: &str,
    ) -> Result<ActionInvocationOutcome, AutomationError> {
        self.calls.push(id.to_owned());
        Ok(ActionInvocationOutcome {
            target: TargetObservation::UniqueMatch {
                target_id: id.to_owned(),
                business_identity: "lot".to_owned(),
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

fn action(id: &str) -> Value {
    json!({
        "id": id, "kind": "action", "scope_key": "implementation",
        "operation": {"id": "demo.data.observe", "version": 1},
        "contract_profile": {"id": "demo.contract.observe", "version": 1},
        "inputs": {}, "timeout_seconds": 30, "max_attempts": 1, "retry_policy": "never"
    })
}

fn run(
    body: &Value,
    done: &Value,
    input: &Value,
    external: Option<&[Value]>,
) -> Result<(Outcome, Journal), Box<dyn Error>> {
    let source = json!({
        "schema_version":"unleash.workflow.v1.2", "workflow_id":"orders.preview", "version":1,
        "name":"Contrôle des lignes", "description":"Examiner les lignes importées et attendre la revue.",
        "model_policy":"forbidden", "bindings":{},
        "budget":{"max_duration_seconds":120,"max_step_activations":30,"max_llm_calls":0,
            "max_output_tokens":0,"max_cost_microusd":0,"max_agent_executions":0,
            "max_concurrent_action_executions":1},
        "body":body, "completion":{"success_when":done}
    });
    let definition = decode(&serde_json::to_vec(&source)?)?;
    assert!(validate_local_references(&definition).is_empty());
    assert!(validate_result_visibility(&definition).is_empty());
    let mut journal = Journal::default();
    let mut model = NullModelPort;
    let context = ReplayExecutionContext {
        pinned_inputs: input.as_object(),
        has_automation_rows: external.is_some(),
        automation_data_revision_ref: external.map(|_| "export-1"),
        ..Default::default()
    };
    let result = execute_mechanical_replay_with_context(
        &definition,
        external.unwrap_or_default(),
        &context,
        &ReplayExecutionBudget::default(),
        &mut journal,
        &mut ModelDispatchGate::forbidden(&mut model),
        &mut EffectBarrierRegistry::default(),
        &builtin_replay_capabilities(),
    );
    Ok((result, journal))
}

fn exceptions() -> Value {
    json!({"op":"any","terms":[
        {"op":"not","term":{"op":"exists","path":"/input/rows/0"}},
        review()
    ]})
}

fn review() -> Value {
    json!({"op":"eq","path":"/facts/review","value":true})
}

fn check(
    condition: &Value,
    imported: bool,
    choice: Option<bool>,
    expected: GuardTruth,
) -> TestResult {
    let rows = [
        json!({"row_id":"row-000000","cells":{"id":"A12"}}),
        json!({"row_id":"row-000001","cells":{"id":"B73"}}),
    ];
    let pinned = if imported {
        json!({"week":12})
    } else {
        json!({"week":12,"rows":rows})
    };
    let external = imported.then_some(&rows[..]);
    let (result, journal) = run(&action("prepare"), condition, &pinned, external)?;
    assert!(matches!(result, Err(AutomationError::GuardUnknown { .. })));
    assert_eq!(journal.calls, ["prepare"]);

    let encoded = serde_json::to_string(&journal.results)?;
    assert!(!encoded.contains("A12") && !encoded.contains("B73"));
    let frozen = serde_json::from_str(&encoded)?;
    let facts = choice.map_or_else(|| json!({"other":true}), |v| json!({"review":v}));
    let observed = evaluate_workflow_guard_json(
        condition,
        pinned.as_object(),
        facts.as_object(),
        Some(&frozen),
        Some(&[]),
    )?;
    let reference = evaluate_workflow_guard_json(
        condition,
        pinned.as_object(),
        facts.as_object(),
        None,
        external,
    )?;
    assert_eq!(reference, expected);
    assert_eq!(
        observed, reference,
        "R7 lignes de reprise, revue {choice:?}, résultats {encoded}"
    );
    Ok(())
}

#[test]
fn negative_review_cannot_accept_an_imported_exception() -> TestResult {
    check(&exceptions(), true, Some(false), GuardTruth::False)
}

#[test]
fn an_unrelated_fact_cannot_replace_the_missing_review() -> TestResult {
    check(&exceptions(), true, None, GuardTruth::Unknown)
}

#[test]
fn positive_review_and_an_existing_row_succeed() -> TestResult {
    let guard = json!({"op":"all","terms":[
        {"op":"exists","path":"/input/rows/0"},
        review()
    ]});
    check(&guard, true, Some(true), GuardTruth::True)
}

#[test]
fn repeated_cell_checks_keep_their_own_verdicts() -> TestResult {
    let guard = json!({"op":"all","terms":[
        {"op":"eq","path":"/input/rows/0/cells/id","value":"A12"},
        review(),
        {"op":"not","term":{"op":"eq","path":"/input/rows/0/cells/id","value":"B73"}},
        {"op":"in","path":"/input/rows/1/cells/id","values":["B73","C98"]},
        {"op":"not","term":{"op":"exists","path":"/input/rows/2"}}
    ]});
    check(&guard, true, Some(true), GuardTruth::True)?;
    check(&guard, true, Some(false), GuardTruth::False)
}

#[test]
fn pinned_rows_and_positive_review_still_work() -> TestResult {
    check(&exceptions(), false, Some(false), GuardTruth::False)?;
    check(&exceptions(), false, Some(true), GuardTruth::True)?;
    check(&exceptions(), true, Some(true), GuardTruth::True)
}

#[test]
fn a_fact_without_an_input_test_keeps_its_own_truth() -> TestResult {
    check(&review(), true, Some(true), GuardTruth::True)?;
    check(&review(), true, Some(false), GuardTruth::False)?;
    check(&review(), true, None, GuardTruth::Unknown)
}

#[test]
fn successful_completion_keeps_the_ordinary_body_results() -> TestResult {
    let guard = json!({"op":"exists","path":"/input/rows/0"});
    let rows = [json!({"row_id":"row-000000","cells":{"id":"A12"}})];
    let (result, journal) = run(&action("prepare"), &guard, &json!({}), Some(&rows))?;
    assert!(result.is_ok());
    assert_eq!(journal.results.len(), 1);
    assert!(journal.results.contains_key("prepare"));
    Ok(())
}
