// SPDX-License-Identifier: Apache-2.0
//! Contract of completion predicates at body closure and replay.
#![allow(
    dead_code,
    unreachable_pub,
    clippy::indexing_slicing,
    clippy::needless_pass_by_value,
    clippy::unwrap_used
)]
use serde_json::{Value, json};
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum GuardTruth {
    True,
    False,
    Unknown,
}
use GuardTruth::{False as F, True as T, Unknown as U};
#[path = "../src/workflow_guard.rs"]
mod guards;
use guards::evaluate_workflow_guard_json as evaluate;
fn truth(guard: Value, input: Value) -> Result<GuardTruth, String> {
    evaluate(&guard, input.as_object(), None, None, None)
}
#[test]
fn m338c_all_ternary_truth_table_cases() {
    let pred = |p| json!({"op":"exists","path":p});
    let samples = [
        pred("/input/has"),
        pred("/input/not_there"),
        pred("/facts/pending"),
    ];
    let actual = |guard| truth(guard, json!({"has":null})).unwrap();
    let all = [[T, F, U], [F, F, F], [U, F, U]];
    let any = [[T, T, T], [T, F, U], [T, U, U]];
    for (i, p) in samples.iter().enumerate() {
        assert_eq!(actual(json!({"op":"not","term":p})), [F, T, U][i]);
        for (j, q) in samples.iter().enumerate() {
            assert_eq!(actual(json!({"op":"all","terms":[p,q]})), all[i][j]);
            assert_eq!(actual(json!({"op":"any","terms":[p,q]})), any[i][j]);
        }
    }
    let decisive = pred("/input/has");
    let wrong = json!({"op":"eq","path":"/input/has","value":false});
    assert!(
        truth(
            json!({"op":"any","terms":[decisive,wrong]}),
            json!({"has":null})
        )
        .is_err()
    );
}
#[test]
fn m338c_compare_scalar_boundaries() {
    for (input, expected, result) in [
        (json!("révision"), json!("révision"), T),
        (json!("a"), json!("A"), F),
        (json!(true), json!(false), F),
        (json!(true), json!(true), T),
        (json!(0), json!(0), T),
        (json!(-1), json!(1), F),
        (Value::Null, Value::Null, T),
    ] {
        let d = json!({"x":input});
        for (op, state) in [("eq", result), ("ne", if result == T { F } else { T })] {
            assert_eq!(
                truth(
                    json!({"op":op,"path":"/input/x","value":expected}),
                    d.clone()
                )
                .unwrap(),
                state
            );
        }
        assert_eq!(
            truth(json!({"op":"in","path":"/input/x","values":[expected]}), d).unwrap(),
            result
        );
    }
    for (v, w) in [
        (json!(1), json!(true)),
        (json!(1), json!("1")),
        (json!(true), json!(null)),
        (json!(1), json!([])),
        (json!(true), json!({})),
        (json!(1.5), json!(1)),
    ] {
        assert!(
            truth(
                json!({"op":"eq","path":"/input/x","value":w}),
                json!({"x":v})
            )
            .is_err()
        );
    }
    assert!(
        truth(
            json!({"op":"in","path":"/input/x","values":[1,true]}),
            json!({"x":1})
        )
        .is_err()
    );
}
#[test]
fn m338c_safe_integer_relation_table() {
    let values = [-9_007_199_254_740_991i64, -1, 0, 1, 9_007_199_254_740_991];
    for x in values {
        for y in values {
            for (op, b) in [
                ("lt", x < y),
                ("gt", x > y),
                ("lte", x <= y),
                ("gte", x >= y),
            ] {
                assert_eq!(
                    truth(json!({"op":op,"path":"/input/n","value":y}), json!({"n":x})).unwrap(),
                    if b { T } else { F }
                );
            }
        }
        for y in [-9_007_199_254_740_992i64, 9_007_199_254_740_992] {
            for op in ["eq", "gte"] {
                for (observed, bound) in [(x, y), (y, x)] {
                    assert!(
                        truth(
                            json!({"op":op,"path":"/input/n","value":bound}),
                            json!({"n":observed})
                        )
                        .is_err()
                    );
                }
            }
        }
    }
}
#[test]
fn m338c_map_array_escapes_absent_and_unknown_are_distinct() {
    let data = json!({"":{"v":1},"arr":[{"a/b~":1}],"literal":{"01":true},"zero":0});
    let results = json!({"first":{"data":["résultat"]}});
    let facts = json!({"ready":true});
    for (p, state) in [
        ("/input", T),
        ("/input//v", T),
        ("/input/arr/0/a~1b~0", T),
        ("/input/literal/01", T),
        ("/input/missing", F),
        ("/input/arr/1", F),
        ("/input/arr/k", F),
        ("/input/zero/1", F),
        ("/facts", T),
        ("/facts/ready", T),
        ("/facts/pending", U),
        ("/results", F),
        ("/results/first", T),
        ("/results/first/data/0", T),
        ("/results/first/data/1", F),
        ("/results/missing", F),
        ("/other", F),
        ("/input/rows", T),
        ("/input/rows/0", T),
        ("/input/rows/1", F),
    ] {
        let value = evaluate(
            &json!({"op":"exists","path":p}),
            data.as_object(),
            facts.as_object(),
            results.as_object(),
            Some(&[json!("x")]),
        )
        .unwrap();
        assert_eq!(value, state, "{p}");
    }
    for p in ["/facts", "/input/x", "/results/c"] {
        assert_eq!(
            truth(json!({"op":"exists","path":p}), Value::Null).unwrap(),
            U
        );
    }
    let guard = json!({"op":"eq","path":"/input/not_there","value":"sample"});
    assert_eq!(truth(guard, data).unwrap(), U);
}
#[test]
fn m338c_saved_row_predicates_include_the_full_term_pointer() {
    let one = json!({"op":"exists","path":"/input/rows"});
    let guard = json!({"op":"all","terms":[one,{"op":"not","term":{"op":"exists","path":"/input/rows/1"}}]});
    for (first, second, expected) in [
        (json!(true), json!(false), T),
        (json!(false), json!(false), F),
        (Value::Null, json!(false), U),
    ] {
        let saved = json!({"/input/rows":{"/terms/0/path":first,"/terms/1/term/path":second}});
        assert_eq!(
            evaluate(&guard, None, None, saved.as_object(), Some(&[])).unwrap(),
            expected
        );
    }
    let saved = json!({"/input/rows":{"/terms/0/path":false}});
    assert!(evaluate(&guard, None, None, saved.as_object(), Some(&[])).is_err());
    let saved = json!({"/input/rows":{"/path":false}});
    assert_eq!(
        evaluate(&one, None, None, saved.as_object(), Some(&[])).unwrap(),
        F
    );
    assert_eq!(
        evaluate(
            &json!({"op":"exists","path":"/input/rowsCount"}),
            None,
            None,
            saved.as_object(),
            None
        )
        .unwrap(),
        U
    );
}
#[test]
fn m338c_malformed_conditions_return_errors() {
    for bad in [
        Value::Null,
        json!({}),
        json!({"op":"?"}),
        json!({"op":"exists"}),
        json!({"op":"eq","path":"/input"}),
        json!({"op":"ne","path":"/input"}),
        json!({"op":"in","path":"/input","values":true}),
        json!({"op":"not"}),
        json!({"op":"gt","path":"/input"}),
        json!({"op":"any","terms":{}}),
    ] {
        assert!(truth(bad.clone(), json!({})).is_err(), "{bad}");
    }
}
#[test]
fn m338c_frozen_rows_do_not_turn_malformed_comparisons_into_true() {
    let saved = json!({"/input/rows":{"/path":true}});
    let mut accepted = Vec::new();
    for op in ["lt", "eq", "in", "unsupported"] {
        let malformed = json!({"op":op,"path":"/input/rows/0/amount"});
        assert!(evaluate(&malformed, None, None, None, None).is_err());
        if evaluate(&malformed, None, None, saved.as_object(), None) == Ok(T) {
            accepted.push(op);
        }
    }
    assert!(
        accepted.is_empty(),
        "Missing operands or unknown operator accepted on replay: {accepted:?}"
    );
}
#[test]
fn m338c_array_member_matches_json_pointer_resolution() {
    let data = json!({"input":{"rows":[{"id":"a"},{"id":"b"}]}});
    let mut different = Vec::new();
    for suffix in ["0", "1", "2", "00", "01", "+1", "-1", "1.0"] {
        let p = format!("/input/rows/{suffix}/id");
        let expected = if data.pointer(&p).is_some() { T } else { F };
        let got = truth(json!({"op":"exists","path":p}), data["input"].clone()).unwrap();
        if got != expected {
            different.push((p, expected, got));
        }
    }
    assert!(different.is_empty(), "Array pointer aliases: {different:?}");
}
#[test]
fn m338c_empty_key_is_not_the_root() {
    let data = json!({"input":{"":"one"}});
    assert_eq!(data.pointer("/input/"), Some(&json!("one")));
    assert_eq!(
        truth(
            json!({"op":"eq","path":"/input/","value":"one"}),
            data["input"].clone()
        ),
        Ok(T)
    );
}
#[test]
fn m338c_empty_automatic_rows_must_not_add_a_field_after_body_closed() {
    let pinned = json!({"project":"A"});
    let facts = json!({"approved":false});
    let guard = json!({"op":"any","terms":[
        {"op":"exists","path":"/input/rows"},
        {"op":"eq","path":"/facts/approved","value":true}
    ]});
    // A non-automation workflow has no top-level rows. The writer explicitly
    // passes Some(&[]) at re-evaluation after a missing fact arrives.
    let before = evaluate(&guard, pinned.as_object(), None, None, None).unwrap();
    let after = evaluate(
        &guard,
        pinned.as_object(),
        facts.as_object(),
        Some(&serde_json::Map::new()),
        Some(&[]),
    )
    .unwrap();
    assert_eq!(before, U);
    assert_eq!(
        after, F,
        "Adding a false fact must not satisfy the missing rows predicate"
    );
}
