// SPDX-License-Identifier: Apache-2.0
//! Discovery, decision, and durable step observations. No services.
#![allow(
    clippy::cast_possible_truncation,
    clippy::cast_precision_loss,
    clippy::indexing_slicing,
    clippy::unwrap_used
)]
use serde_json::{Value, from_value, json};
use unleash_protocol::{
    discovery::{
        DeclareWorkIntentPayload as Intent, DiscoverResourcesPayload as Search,
        RecordDiscoveryDecisionPayload as Decision,
    },
    strict_json::from_json_str_strict,
    workflow_step::{
        WorkflowStepProjection as Step, WorkflowStepsCoverage as Coverage,
        WorkflowTerminalObservation as End,
    },
};
const MAX: u64 = (1 << 53) - 1;
const A: &str = "10000000-0000-4000-8000-000000000033";
const B: &str = "10000000-0000-4000-8000-000000000034";
const C: &str = "10000000-0000-4000-8000-000000000035";
const NIL: &str = "00000000-0000-0000-0000-000000000000";
fn change(mut v: Value, key: &str, value: Value) -> Value {
    v[key] = value;
    v
}
fn query() -> Value {
    json!({"intent_id":A,"intent_revision":1,"resource_kinds":["function","helper"],"query":"déjà",
        "scope":{"project_id":B,"repo_ids":["r"],"source_binding_ids":["s"],"registry_scopes":["global","project","repository"]},
        "consumer_context_ref":"ctx","include_unmerged":false,"required_freshness":"current","limit":5})
}
fn decision() -> Value {
    json!({"intent_id":A,"intent_revision":1,"query_ids":[B],"purpose":"pre_creation","decision":"create",
        "strategy":"new","candidate_ids":[],"justification":"no candidate","target_resource_id":null,
        "target_version_ref":null,"supersedes_receipt_id":null,"creation_use_id":null,"expected_catalog_revision":0})
}
fn step() -> Value {
    json!({"step_id":A,"definition_node_id":"first","iteration_vector":[],"step_attempt":1,"state":"running","revision":2})
}
fn terminal() -> Value {
    json!({"event_id":B,"event_type":"RunTerminated","definition_node_id":"first","state":"succeeded","revision":2,"observed_at_ms":1000})
}
#[test]
fn m338c_intent_kinds_and_nonblank_objectives() {
    let v = json!({"category":"api","objective":"search","mission_id":B,"constraints":["ready"],"deadline_at":null});
    for category in [
        "function",
        "helper",
        "class",
        "component",
        "api",
        "contract",
        "test",
        "skill",
        "role",
        "automation",
        "technical_resource",
    ] {
        let row = change(v.clone(), "category", json!(category));
        let intent = from_value::<Intent>(row.clone()).unwrap();
        assert_eq!(intent.category.as_str(), category);
        assert_eq!(serde_json::to_value(intent).unwrap(), row);
    }
    for (field, val) in [
        ("objective", json!("  ")),
        ("constraints", json!(["ready", "  "])),
        ("mission_id", json!(NIL)),
        ("deadline_at", json!("2026-02-29T10:00:00Z")),
    ] {
        assert!(
            from_value::<Intent>(change(v.clone(), field, val)).is_err(),
            "{field}"
        );
    }
    assert!(from_value::<Intent>(change(v, "mission_id", Value::Null)).is_ok());
}
#[test]
fn m338c_search_scope_and_freshness() {
    for (field, val) in [
        ("project_id", json!(NIL)),
        ("repo_ids", json!(["a", "a"])),
        ("repo_ids", json!([" "])),
        ("source_binding_ids", json!(["source", "source"])),
        ("source_binding_ids", json!([""])),
        ("registry_scopes", json!(["project", "project"])),
    ] {
        let mut bad = query();
        bad["scope"][field] = val;
        assert!(from_value::<Search>(bad).is_err(), "{field}");
    }
    for (field, val) in [
        ("intent_id", json!(NIL)),
        ("resource_kinds", json!([])),
        ("resource_kinds", json!(["api", "api"])),
        ("query", json!("  ")),
        ("consumer_context_ref", json!("  ")),
        ("opaque_cursor", json!("a/b")),
        ("opaque_cursor", json!("z".repeat(513))),
    ] {
        assert!(
            from_value::<Search>(change(query(), field, val)).is_err(),
            "{field}"
        );
    }
    for freshness in ["current", "current_or_explicitly_partial"] {
        let mut q = query();
        q["required_freshness"] = json!(freshness);
        q["consumer_context_ref"] = Value::Null;
        q["opaque_cursor"] = json!("_".repeat(512));
        assert_eq!(
            serde_json::to_value(from_value::<Search>(q.clone()).unwrap()).unwrap(),
            q
        );
    }
}
#[test]
fn m338c_search_and_decision_wire_limits() {
    for size in 0..=101 {
        assert_eq!(
            from_value::<Search>(change(query(), "limit", json!(size))).is_ok(),
            (1..=100).contains(&size)
        );
    }
    for revision in [0, 1, MAX, MAX + 1] {
        let val = json!(revision);
        assert_eq!(
            from_value::<Search>(change(query(), "intent_revision", val.clone())).is_ok(),
            (1..=MAX).contains(&revision)
        );
        assert_eq!(
            from_value::<Decision>(change(decision(), "intent_revision", val.clone())).is_ok(),
            (1..=MAX).contains(&revision)
        );
        assert_eq!(
            from_value::<Decision>(change(decision(), "expected_catalog_revision", val)).is_ok(),
            revision <= MAX
        );
    }
}
#[test]
fn m338c_only_supported_creation_profile() {
    for (field, value) in [
        ("intent_id", json!(NIL)),
        ("query_ids", json!([NIL])),
        ("query_ids", json!([A])),
        ("query_ids", json!([])),
        ("justification", json!(" ")),
        ("purpose", json!("posthoc_reconciliation")),
        ("decision", json!("reuse")),
        ("strategy", json!("copy")),
        ("candidate_ids", json!(["candidate"])),
        ("target_resource_id", json!("target")),
        ("target_version_ref", json!("version")),
        ("supersedes_receipt_id", json!(C)),
        ("creation_use_id", json!("created")),
    ] {
        assert!(
            from_value::<Decision>(change(decision(), field, value)).is_err(),
            "{field}"
        );
    }
    let recorded = from_value::<Decision>(decision()).unwrap();
    assert_eq!(recorded.query_id.to_string(), B);
    assert_eq!(recorded.expected_catalog_revision, 0);
}
#[test]
fn m338c_multiple_distinct_queries_per_declared_pre_creation_schema() {
    let input = change(decision(), "query_ids", json!([B, C]));
    let seen = from_json_str_strict::<Decision>(&input.to_string());
    assert!(
        seen.is_ok(),
        "schema permits one or more distinct query IDs but the runtime rejected the second: {seen:?}"
    );
}
#[test]
fn m338c_step_bounds_and_optional_fields() {
    assert!(from_value::<Step>(step()).is_ok());
    for (field, val) in [
        ("step_id", json!(NIL)),
        ("iteration_id", json!(NIL)),
        ("definition_node_id", json!(" ")),
        ("step_attempt", json!(0)),
        ("approval_required", json!(false)),
        ("failure_code", json!("attempt_failure")),
    ] {
        assert!(
            from_value::<Step>(change(step(), field, val)).is_err(),
            "{field}"
        );
    }
    for key in ["duration_ms", "approval_required", "failure_code"] {
        assert!(from_value::<Step>(change(step(), key, Value::Null)).is_err());
    }
    for key in ["duration_ms", "revision"] {
        for n in [0, 1, MAX, MAX + 1] {
            assert_eq!(
                from_value::<Step>(change(step(), key, json!(n))).is_ok(),
                n <= MAX
            );
        }
    }
    let failed = change(step(), "state", json!("failed"));
    for code in ["failed_input", " ", ""] {
        assert_eq!(
            from_value::<Step>(change(failed.clone(), "failure_code", json!(code))).is_ok(),
            !code.trim().is_empty()
        );
    }
}
#[test]
fn m338c_terminal_observation_only_while_terminal() {
    for outcome in ["succeeded", "failed", "cancelled", "running", "paused"] {
        assert_eq!(
            from_value::<End>(change(terminal(), "state", json!(outcome))).is_ok(),
            matches!(outcome, "succeeded" | "failed" | "cancelled")
        );
    }
    for (field, v) in [
        ("event_id", json!(NIL)),
        ("definition_node_id", json!(" ")),
        ("revision", json!(MAX + 1)),
    ] {
        assert!(
            from_value::<End>(change(terminal(), field, v)).is_err(),
            "{field}"
        );
    }
}
#[test]
fn m338c_step_coverage_retains_required_limit() {
    for status in ["complete", "truncated", "partial"] {
        for limit in [0, 999, 1000, 1001] {
            assert_eq!(
                from_value::<Coverage>(json!({"status":status,"limit":limit})).is_ok(),
                status != "partial" && limit == 1000
            );
        }
    }
}
#[test]
fn m338c_step_coverage_requires_named_properties() {
    let seen = from_json_str_strict::<Coverage>(r#"["complete",1000]"#);
    assert!(
        seen.is_err(),
        "array accepted as durable coverage marker: {seen:?}"
    );
}
#[test]
fn m338c_timestamp_must_survive_numeric_rendering() {
    let ms = 9_007_199_254_740_993_i64;
    let input = change(terminal(), "observed_at_ms", json!(ms));
    let seen = from_json_str_strict::<End>(&input.to_string());
    if let Ok(end) = seen {
        assert_eq!(
            end.observed_at_ms as f64 as i64, ms,
            "TypeScript number rounded the terminal event time"
        );
    }
}
