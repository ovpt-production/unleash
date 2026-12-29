// SPDX-License-Identifier: Apache-2.0
//! T-F005-003, T-F005-007, T-F019-005 — une entrée absente ne vaut pas une collection vide.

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
    items: Vec<Value>,
    results: BTreeMap<String, Value>,
}

impl ReplayActionPort for Journal {
    fn execute_item(
        &mut self,
        id: &str,
        _: usize,
        item: &Value,
        _: &str,
    ) -> Result<ActionInvocationOutcome, AutomationError> {
        self.calls.push(id.to_owned());
        self.items.push(item.clone());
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

fn choose(condition: &Value) -> Value {
    json!({
        "id":"route", "kind":"choice",
        "cases":[{"when":condition,"then":{
            "id":"lines", "kind":"for_each", "items":{"source":"path","path":"/input/rows"},
            "max_items":5, "batch_size":2, "body":action("record")
        }}],
        "otherwise":action("request_export")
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
        "name":"Contrôle des lignes", "description":"Demander un export en son absence.",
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

fn present() -> Value {
    json!({"op":"exists","path":"/input/rows"})
}

fn complete() -> Value {
    json!({"op":"eq","path":"/results/route/status","value":"succeeded"})
}

#[test]
fn missing_export_selects_the_request_instead_of_a_vacuous_loop() -> TestResult {
    let input = json!({"week":12});
    let (result, journal) = run(&choose(&present()), &complete(), &input, None)?;
    assert_eq!(
        journal.calls,
        ["request_export"],
        "R7 rows absentes, aucune réussite vide à la place du repli : {result:?} {journal:?}"
    );
    assert!(result.is_ok());
    assert!(!journal.results.contains_key("lines"));
    Ok(())
}

#[test]
fn absent_rows_cannot_satisfy_the_terminal_condition() -> TestResult {
    let input = json!({"week":12});
    let guard = present();
    assert_eq!(
        evaluate_workflow_guard_json(&guard, input.as_object(), None, None, None)?,
        GuardTruth::False
    );
    let (result, journal) = run(&action("prepare"), &guard, &input, None)?;
    assert_eq!(journal.calls, ["prepare"]);
    assert!(
        matches!(result, Err(AutomationError::DoneNotMet { .. })),
        "R7 rows absentes, succès final impossible : {result:?}"
    );
    Ok(())
}

#[test]
fn requesting_the_collection_explicitly_fails_if_missing() -> TestResult {
    let body = choose(&json!({"op":"eq","path":"/input/week","value":12}));
    let (result, journal) = run(&body, &complete(), &json!({"week":12}), None)?;
    assert!(journal.calls.is_empty());
    assert!(
        matches!(&result,Err(AutomationError::InputInvalid{message}) if message.contains("/input/rows")),
        "R7 rows absentes, collection obligatoire sur le chemin choisi : {result:?}"
    );
    Ok(())
}

#[test]
fn explicit_empty_and_populated_inputs_still_reach_the_loop() -> TestResult {
    for values in [vec![], vec![json!({"id":"A"})]] {
        let input = json!({"week":12, "rows":values});
        let (result, journal) = run(&choose(&present()), &complete(), &input, None)?;
        assert_eq!(result?.completed_count, values.len());
        assert_eq!(journal.calls, vec!["record"; values.len()]);
        assert!(journal.results.contains_key("lines"));
        assert!(!journal.results.contains_key("request_export"));
    }
    Ok(())
}

#[test]
fn imported_rows_are_present_even_when_the_import_is_empty() -> TestResult {
    for values in [vec![], vec![json!({"row_id":"A","cells":{"id":"A"}})]] {
        let input = json!({"week":12});
        let (result, journal) = run(&choose(&present()), &complete(), &input, Some(&values))?;
        assert_eq!(result?.completed_count, values.len());
        assert_eq!(journal.calls, vec!["record"; values.len()]);
        assert!(journal.results.contains_key("lines"));
    }
    Ok(())
}

#[test]
fn another_missing_field_uses_otherwise_and_a_null_field_remains_present() -> TestResult {
    let guard = json!({"op":"exists","path":"/input/lines"});
    let input = json!({"week":12});
    let (result, journal) = run(&choose(&guard), &complete(), &input, None)?;
    assert!(result.is_ok());
    assert_eq!(journal.calls, ["request_export"]);
    let (result, _) = run(
        &action("prepare"),
        &present(),
        &json!({"week":12,"rows":null}),
        None,
    )?;
    assert!(result.is_ok());
    Ok(())
}

fn loop_over_revision() -> Value {
    json!({
        "id":"scan", "kind":"for_each", "items":{"source":"path","path":"/input/rows"},
        "max_items":5, "batch_size":2, "body":action("record")
    })
}

fn approved() -> Value {
    json!({"op":"eq","path":"/input/rows/0/cells/status","value":"OK"})
}

fn row(status: &str) -> Value {
    json!({"row_id":"row-000000","cells":{"id":"A12","status":status}})
}

#[test]
fn old_parameters_cannot_validate_a_row_from_a_different_revision() -> TestResult {
    let old = json!({"week":12,"rows":[row("OK")]});
    let current = [row("REVIEW")];
    let (result, journal) = run(&loop_over_revision(), &approved(), &old, Some(&current))?;
    assert_eq!(journal.items, current);
    assert_eq!(journal.calls, ["record"]);
    assert!(
        matches!(result, Err(AutomationError::DoneNotMet { .. })),
        "R7 lignes actives, le verdict doit porter sur REVIEW : {result:?}"
    );
    Ok(())
}

#[test]
fn an_old_second_row_is_absent_from_the_current_revision() -> TestResult {
    let old = json!({"week":12,"rows":[row("OK"),{"row_id":"row-000001"}]});
    let done = json!({"op":"not","term":{"op":"exists","path":"/input/rows/1"}});
    let (result, journal) = run(&loop_over_revision(), &done, &old, Some(&[row("OK")]))?;
    assert_eq!(journal.items.len(), 1);
    assert!(result.is_ok(), "R7 lignes actives, seconde ligne disparue");
    Ok(())
}

#[test]
fn the_next_choice_sees_the_same_rows_as_the_loop() -> TestResult {
    let old = json!({"week":12,"rows":[row("OK")]});
    let body = json!({"id":"sequence","kind":"sequence","steps":[loop_over_revision(),{
        "id":"route","kind":"choice","cases":[{"when":approved(),"then":action("file")}],
        "otherwise":action("review")
    }]});
    let (result, journal) = run(&body, &complete(), &old, Some(&[row("REVIEW")]))?;
    assert_eq!(journal.calls, ["record", "review"], "R7 lignes actives");
    assert!(result.is_ok());
    Ok(())
}

#[test]
fn the_revision_can_also_replace_a_negative_answer() -> TestResult {
    let old = json!({"week":12,"rows":[row("REVIEW")]});
    let done = json!({"op":"all","terms":[approved(),{"op":"eq","path":"/input/week","value":12}]});
    let (result, journal) = run(&loop_over_revision(), &done, &old, Some(&[row("OK")]))?;
    assert_eq!(journal.items, [row("OK")]);
    assert!(result.is_ok(), "R7 lignes actives, ligne conforme perdue");
    Ok(())
}

#[test]
fn identical_parameters_or_a_missing_rows_parameter_keep_the_revision() -> TestResult {
    for old in [json!({"week":12}), json!({"week":12,"rows":[row("OK")]})] {
        let (result, journal) = run(&loop_over_revision(), &approved(), &old, Some(&[row("OK")]))?;
        assert_eq!(journal.items, [row("OK")]);
        assert!(result.is_ok());
    }
    Ok(())
}
