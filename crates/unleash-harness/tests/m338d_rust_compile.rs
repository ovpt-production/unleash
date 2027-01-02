// SPDX-License-Identifier: Apache-2.0
//! F006. Cross-compile catalogue entries, literal trees and typed conditions.
#![allow(clippy::unwrap_used, clippy::indexing_slicing)]
use serde_json::{Value, json};
use unleash_harness::compiler::{
    CompilationDiagnostic as Diagnostic, CompileWorkflowError as Error, CompiledWorkflow,
    compile_workflow,
};
use unleash_harness::profile::Profile;
fn document() -> Value {
    serde_json::from_str(include_str!(
        "../../../.claude/examples/merge-only-workflow.json"
    ))
    .unwrap()
}
fn catalog() -> Vec<(Value, Value)> {
    let parse = |s: &str| serde_json::from_str::<Value>(s).unwrap();
    vec![
        (
            parse(include_str!("../../../.claude/examples/role.json")),
            parse(include_str!("../../../.claude/examples/skill.json")),
        ),
        (
            parse(include_str!(
                "../../../.claude/examples/integration-role.json"
            )),
            parse(include_str!(
                "../../../.claude/examples/integration-skill.json"
            )),
        ),
    ]
}
fn compile(v: &Value, c: &[(Value, Value)]) -> Result<CompiledWorkflow, Error> {
    compile_workflow(&serde_json::to_vec_pretty(v).unwrap(), c)
}
#[test]
fn m338d_compilation_permutations_preserve_nested_literals_and_declared_budgets() {
    let mut c = catalog();
    let mut v = document();
    v["body"]["steps"][0]["inputs"]["options"] = json!([{"amount":3.0,"note":"é té","active":true,"next":null},-2.0,12.875,{"tags":["a","b"]}]);
    let first = compile(&v, &c).unwrap();
    c.reverse();
    let second = compile_workflow(&first.normalized_bytes, &c).unwrap();
    assert_eq!(first, second);
    assert_eq!(first.profile, Profile::V1);
    assert_eq!(
        (
            first.bounds.activation_upper_bound,
            first.bounds.max_step_activations
        ),
        (5, 100)
    );
    assert!(first.diagnostics.is_empty());
    assert!(!first.diagnostics_truncated);
    let canonical: Value = serde_json::from_slice(&first.normalized_bytes).unwrap();
    assert_eq!(
        canonical["body"]["steps"][0]["inputs"]["options"],
        json!([{"amount":3,"note":"é té","active":true,"next":null},-2,12.875,{"tags":["a","b"]}])
    );
}
#[test]
fn m338d_sequential_activation_budget_is_large_enough_for_one_attempt_of_each_step() {
    let mut wf = document();
    for index in [0, 1] {
        wf["body"]["steps"][index]["max_attempts"] = json!(1);
    }
    wf["budget"]["max_step_activations"] = json!(3);
    let c = catalog();
    let exact = compile(&wf, &c).unwrap();
    assert_eq!(exact.bounds.activation_upper_bound, 3);
    wf["budget"]["max_step_activations"] = json!(1);
    if let Ok(result) = compile(&wf, &c) {
        assert!(
            !result.diagnostics.is_empty(),
            "a sequence requiring three single-attempt activations validated with a budget of {}",
            result.bounds.max_step_activations
        );
    }
}
#[test]
fn m338d_unsupported_and_stale_catalogue_versions_do_not_compile() {
    let wf = document();
    let c = catalog();
    let mut variants = vec![
        vec![],
        vec![c[0].clone()],
        vec![c[0].clone(), c[0].clone(), c[1].clone()],
    ];
    for key in [
        "schema_version",
        "skills",
        "entry_skill",
        "role_id",
        "version",
    ] {
        let mut row = c.clone();
        row[0].0.as_object_mut().unwrap().remove(key);
        variants.push(row);
    }
    for key in ["scope", "skill_id", "version", "schema_version"] {
        let mut row = c.clone();
        row[0].1.as_object_mut().unwrap().remove(key);
        variants.push(row);
    }
    for key in ["scope", "id", "version"] {
        let mut row = c.clone();
        row[0].0["entry_skill"].as_object_mut().unwrap().remove(key);
        variants.push(row);
    }
    for (field, val) in [
        ("id", json!("")),
        ("version", json!(0)),
        ("scope", json!("global")),
    ] {
        let mut row = c.clone();
        row[0].0["entry_skill"][field] = val;
        variants.push(row);
    }
    let mut other = c.clone();
    other[1].0["skills"] = json!([]);
    variants.push(other);
    for (i, candidate) in variants.into_iter().enumerate() {
        assert!(
            compile(&wf, &candidate).is_err(),
            "unexpected catalogue {i}"
        );
    }
}
#[test]
fn m338d_typed_output_and_status_comparisons_select_the_correct_producer() {
    let mut c = catalog();
    c[0].1["output_schema"] = json!({"type":"object","properties":{"leaf":{"type":"integer"}}});
    c[1].1["output_schema"] = json!({"type":"object","properties":{"leaf":{"type":"boolean"}}});
    let mut doc = document();
    for (node, correct) in [
        ("develop", json!(5)),
        ("merge", json!(true)),
        ("delivery", json!(true)),
    ] {
        let path = format!("/results/{node}/outputs/leaf");
        for op in ["eq", "ne"] {
            for candidate in [json!(5), json!(true), json!("five"), Value::Null] {
                doc["completion"]["success_when"] = json!({"op":op,"path":path,"value":candidate});
                let result = compile(&doc, &c);
                assert_eq!(
                    result.is_ok(),
                    candidate == correct,
                    "{node} {op} {candidate} {result:?}"
                );
                if let Err(e) = result {
                    assert!(matches!(
                        e,
                        Error::Diagnostic(Diagnostic::IncompatibleResultOutput { .. })
                    ));
                }
            }
        }
        doc["completion"]["success_when"] = json!({"op":"exists","path":path});
        assert!(compile(&doc, &c).is_ok());
        for operator in ["lt", "lte", "gt", "gte"] {
            doc["completion"]["success_when"] = json!({"op":operator,"path":path,"value":0});
            assert_eq!(compile(&doc, &c).is_ok(), node == "develop");
        }
        doc["completion"]["success_when"] =
            json!({"op":"in","path":path,"values":[correct,"wrong"]});
        assert!(compile(&doc, &c).is_err());
        for value in [json!(true), json!("succeeded")] {
            doc["completion"]["success_when"] =
                json!({"op":"eq","path":format!("/results/{node}/status"),"value":value});
            assert_eq!(compile(&doc, &c).is_ok(), value.is_string());
        }
    }
}
#[test]
fn m338d_nested_guard_diagnostics_use_json_pointer_escapes_and_priority() {
    let mut c = catalog();
    c[1].1["output_schema"] = json!({"type":"object","properties":{"a/b":{"type":"object","properties":{"~ref":{"type":"null"}}}}});
    let mut d = document();
    let path = "/results/merge/outputs/a~1b/~0ref";
    for (v, ok) in [(Value::Null, true), (json!("text"), false)] {
        d["completion"]["success_when"] = json!({"op":"all","terms":[{"op":"not","term":{"op":"eq","value":v,"path":path}},{"op":"exists","path":"/input/ready"}]});
        let result = compile(&d, &c);
        if ok {
            result.unwrap();
        } else {
            assert!(
                matches!(result,Err(Error::Diagnostic(Diagnostic::IncompatibleResultOutput{pointer,..})) if pointer=="/completion/success_when/terms/0/term/path")
            );
        }
    }
    d["completion"]["success_when"] = json!({"op":"any","terms":[{"op":"eq","value":3,"path":path},{"op":"eq","value":true,"path":"/results/develop/status"}]});
    let result = compile(&d, &c);
    assert!(
        matches!(result,Err(Error::Diagnostic(Diagnostic::IncompatibleResultStatus{pointer,..})) if pointer=="/completion/success_when/terms/1/path")
    );
}
#[test]
fn m338d_unknown_local_reference_and_late_binding_are_diagnosed() {
    let mut d = document();
    let c = catalog();
    d["completion"]["success_when"] = json!({"op":"exists","path":"/results/not-found/status"});
    assert!(matches!(
        compile(&d, &c),
        Err(Error::Diagnostic(Diagnostic::LocalReference(_)))
    ));
    let mut late = document();
    late["bindings"]["developer"] = json!({"mode":"late","level":"N","capability_ceiling":[],"contract_profile":{"id":"fixture.contract","version":1}});
    assert!(matches!(compile(&late, &c), Err(Error::Decode(_))));
    late["bindings"]["developer"]["capability_ceiling"] = json!(["fixture.inspect"]);
    assert!(matches!(
        compile(&late, &c),
        Err(Error::UnsupportedLateBinding(_))
    ));
}
#[test]
fn m338d_forbidden_local_fail_and_reprofiled_workflow_are_distinct() {
    let local = json!({"workflow_id":"orders","version":1,"schema_version":"unleash.workflow.v1.1","name":"orders","description":"synthetic local",
   "model_policy":"forbidden","bindings":{},"budget":{"max_duration_seconds":1,"max_step_activations":1,"max_llm_calls":0,"max_output_tokens":0,"max_cost_microusd":0,"max_agent_executions":0,"max_concurrent_action_executions":0},
   "body":{"kind":"fail","id":"root","message":"no rows","code":"NO_ROWS"},"completion":{"success_when":{"path":"/results/root/status","op":"exists"}}});
    let mut v = local.clone();
    let result = compile(&v, &[]).unwrap();
    assert_eq!(result.profile, Profile::V1_1);
    assert_eq!(result.bounds.activation_upper_bound, 1);
    assert_eq!(
        serde_json::from_slice::<Value>(&result.normalized_bytes).unwrap(),
        local
    );
    v["schema_version"] = json!("unleash.workflow.v1.2");
    assert!(compile(&v, &[]).is_err());
}
