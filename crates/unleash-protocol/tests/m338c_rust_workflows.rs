// SPDX-License-Identifier: Apache-2.0
//! Wire-level editor, publication, catalogue and validation report invariants.
#![allow(
    clippy::indexing_slicing,
    clippy::needless_pass_by_value,
    clippy::unreadable_literal,
    clippy::unwrap_used
)]
use serde_json::{Value, from_value, json};
use unleash_protocol::{
    ValidateWorkflowDraftPayload as Draft, WorkflowValidationProjection as Report,
    strict_json::{from_json_str_strict, parse_json_value_strict},
    workflow_action_catalogue::WorkflowActionCatalogueEntry as Action,
    workflow_publication::PublishWorkflowVersionPayload as Publish,
};
const MAX: u64 = (1 << 53) - 1;
const VALID: &str =
    include_str!("../../../.claude/examples/ipc-get-workflow-validation-valid-response.json");
const INVALID: &str =
    include_str!("../../../.claude/examples/ipc-get-workflow-validation-invalid-response.json");
fn report(valid: bool) -> Value {
    let response: Value = serde_json::from_str(if valid { VALID } else { INVALID }).unwrap();
    response["result"].clone()
}
fn change(src: &Value, path: &str, value: Value) -> Value {
    let mut dst = src.clone();
    *dst.pointer_mut(path).unwrap() = value;
    dst
}
fn expects(report: Value, ok: bool) {
    let seen = from_json_str_strict::<Report>(&report.to_string());
    assert_eq!(seen.is_ok(), ok, "{report} {seen:?}");
    if ok {
        assert_eq!(serde_json::to_value(seen.unwrap()).unwrap(), report);
    }
}
#[test]
fn m338c_editor_valid_transition_matrix() {
    let valid = report(true);
    let invalid = report(false);
    expects(valid.clone(), true);
    expects(invalid.clone(), true);
    for path in ["/bounds", "/workflow_profile", "/required_capabilities"] {
        expects(change(&valid, path, Value::Null), false);
    }
    let mut no_digest = valid.clone();
    no_digest
        .as_object_mut()
        .unwrap()
        .remove("normalized_digest");
    expects(no_digest, false);
    let mut with_digest = invalid.clone();
    with_digest["normalized_digest"] = valid["normalized_digest"].clone();
    expects(with_digest, false);
    for severity in ["error", "warning", "info", "other"] {
        let diagnostics =
            change(&invalid, "/diagnostics/0/severity", json!(severity))["diagnostics"].clone();
        expects(
            change(&valid, "/diagnostics", diagnostics.clone()),
            matches!(severity, "warning" | "info"),
        );
        expects(
            change(&invalid, "/diagnostics", diagnostics),
            severity == "error",
        );
    }
    expects(change(&invalid, "/diagnostics", json!([])), false);
}
#[test]
fn m338c_editor_boundaries_versions_capabilities() {
    let valid = report(true);
    for n in [0, 1, 127, 128, 129] {
        expects(
            change(&valid, "/compiler_version", json!("é".repeat(n))),
            (1..=128).contains(&n),
        );
        expects(
            change(&valid, "/required_capabilities", json!(["a".repeat(n)])),
            (1..=128).contains(&n),
        );
    }
    for (caps, allowed) in [
        (json!([]), true),
        (json!(["cap.name-v2_1"]), true),
        (json!(["x", "x"]), false),
        (json!(["x.", "y"]), false),
        (json!(["x..y"]), false),
        (json!(["A"]), false),
        (json!(["café"]), false),
        (json!(["7"]), true),
    ] {
        expects(change(&valid, "/required_capabilities", caps), allowed);
    }
    for profile in [
        "unleash.workflow.v1",
        "unleash.workflow.v1.1",
        "unleash.workflow.v1.2",
    ] {
        let row = change(&valid, "/workflow_profile", json!(profile));
        for n in [0, 1, 50, 51, 255] {
            let v1 = profile == "unleash.workflow.v1";
            expects(
                change(&row, "/bounds/max_agent_executions", json!(n)),
                n <= 50 && (!v1 || n > 0),
            );
            expects(
                change(&row, "/bounds/max_concurrent_action_executions", json!(n)),
                n <= 50 && (!v1 || n == 0),
            );
        }
    }
    for n in [0, 1, 100000, 100001] {
        let row = change(&valid, "/bounds/max_step_activations", json!(100000));
        expects(
            change(&row, "/bounds/activation_upper_bound", json!(n)),
            (1..=100000).contains(&n),
        );
        let row = change(&valid, "/bounds/activation_upper_bound", json!(1));
        expects(
            change(&row, "/bounds/max_step_activations", json!(n)),
            (1..=100000).contains(&n),
        );
    }
}
#[test]
fn m338c_diagnostic_pointer_and_text() {
    let row = report(false);
    for (value, ok) in [
        ("", true),
        ("/", true),
        ("/a~1b/~0c", true),
        ("abc", false),
        ("/~", false),
        ("/~2", false),
        ("/a~~0", false),
    ] {
        expects(change(&row, "/diagnostics/0/pointer", json!(value)), ok);
    }
    for (value, ok) in [
        ("A", true),
        ("Code2", true),
        ("", false),
        ("é", false),
        ("Bad-1", false),
        ("x", false),
    ] {
        expects(change(&row, "/diagnostics/0/code", json!(value)), ok);
    }
    for key in ["message", "rule", "suggestion", "source_span_ref"] {
        for (value, ok) in [
            (json!("message"), true),
            (json!(""), false),
            (Value::Null, false),
        ] {
            let mut diag = row.clone();
            diag["diagnostics"][0][key] = value;
            expects(diag, ok);
        }
    }
    for (ids, ok) in [
        (json!(["first", "second"]), true),
        (json!([""]), false),
        (json!(["a", "a"]), false),
    ] {
        let mut diag = row.clone();
        diag["diagnostics"][0]["related_node_ids"] = ids;
        expects(diag, ok);
    }
}
#[test]
fn m338c_draft_version_and_revision() {
    let doc = report(true);
    let mut draft = json!({"draft_id":doc["draft_id"],"draft_revision":1,"catalogue_snapshot_ref":doc["catalogue_snapshot_ref"]});
    for n in [0, 1, 2, 255] {
        draft["catalogue_snapshot_ref"]["schema_version"] = json!(n);
        assert_eq!(from_value::<Draft>(draft.clone()).is_ok(), n == 1);
    }
    draft["catalogue_snapshot_ref"] = Value::Null;
    for n in [0, 1, MAX, MAX + 1] {
        draft["draft_revision"] = json!(n);
        assert_eq!(
            from_value::<Draft>(draft.clone()).is_ok(),
            (1..=MAX).contains(&n)
        );
    }
}
#[test]
fn m338c_publication_first_version_and_revision() {
    let d = report(true);
    let mut p = json!({"draft_id":d["draft_id"],"draft_revision":1,"validation_report_id":d["validation_report_id"],
     "normalized_digest":d["normalized_digest"],"workflow_id":"first.v2_0-prod","expected_previous_version":0});
    for n in [0, 1, MAX, MAX + 1] {
        assert_eq!(
            from_value::<Publish>(change(&p, "/draft_revision", json!(n))).is_ok(),
            (1..=MAX).contains(&n)
        );
    }
    for key in [
        "invalid.",
        "..",
        "first..second",
        "-x",
        "X",
        "é",
        "",
        "x/y",
        &"x".repeat(129),
    ] {
        assert!(
            from_value::<Publish>(change(&p, "/workflow_id", json!(key))).is_err(),
            "{key}"
        );
    }
    for key in ["1", "a.1-x_y", &"y".repeat(128)] {
        p["workflow_id"] = json!(key);
        let report = from_value::<Publish>(p.clone()).unwrap();
        assert_eq!(report.expected_previous_version(), 0);
        assert_eq!(report.workflow_id(), key);
        assert_eq!(serde_json::to_value(report).unwrap(), p);
    }
}
#[test]
fn m338c_catalogue_coordinate_and_support_contract() {
    let sample = json!({"operation_id":"Start.Run_1-x","operation_version":1,"execution_support":"publication_only"});
    for key in ["", "op name", "étape", "a/b", &"x".repeat(513)] {
        assert!(from_value::<Action>(change(&sample, "/operation_id", json!(key))).is_err());
    }
    for n in [0, 1, MAX, MAX + 1] {
        let row = change(&sample, "/operation_id", json!("a".repeat(512)));
        assert_eq!(
            from_value::<Action>(change(&row, "/operation_version", json!(n))).is_ok(),
            (1..=MAX).contains(&n)
        );
    }
    for support in ["qualified_local_replay", "publication_only", "unavailable"] {
        for reason in [None, Some(""), Some("   "), Some("offline")] {
            let mut row = change(&sample, "/execution_support", json!(support));
            if let Some(text) = reason {
                row["unavailable_reason"] = json!(text);
            }
            let expected = if support == "unavailable" {
                reason == Some("offline")
            } else {
                reason.is_none()
            };
            assert_eq!(from_value::<Action>(row.clone()).is_ok(), expected, "{row}");
        }
    }
}
#[test]
fn m338c_catalogue_deserialization_requires_an_object_like_the_typescript_type() {
    let sequence = json!(["Start.Run", 1, "publication_only"]);
    let accepted = from_json_str_strict::<Action>(&sequence.to_string());
    assert!(
        accepted.is_err(),
        "catalogue positional tuple became {accepted:?}"
    );
}
#[test]
fn m338c_strict_json_controls() {
    for raw in [
        r#"{"a":[1,{"b":2,"b":3}]}"#,
        r#"{"x":true,"x":null}"#,
        "[1,]",
        "{}[]",
    ] {
        assert!(parse_json_value_strict(raw).is_err());
    }
    let raw = r#"{"number":-1,"options":[null,1,0.5,true,"é"],"a":{"x":1},"b":{"x":2}}"#;
    assert_eq!(
        parse_json_value_strict(raw).unwrap(),
        serde_json::from_str::<Value>(raw).unwrap()
    );
}
