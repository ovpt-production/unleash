// SPDX-License-Identifier: Apache-2.0
//! F008. Drive parser -> observation -> execution policy -> claim -> completion.
#![allow(
    clippy::unwrap_used,
    clippy::indexing_slicing,
    clippy::unnecessary_wraps
)]
use CompletionDecision::{Allowed, Failed, NeedEvidence};
use VerdictStatus::{Fail, Pass, Unknown};
use serde_json::{Value, json};
use unleash_harness::contract::*;
const EXPECTED: &str = include_str!("../../../.claude/examples/expected-test-execution.json");
const BINDING: &str = include_str!("../../../.claude/examples/expected-execution-binding.json");
const OBSERVED: &str = include_str!("../../../.claude/examples/test-execution-observation.json");
const CLAIM: &str = include_str!("../../../.claude/examples/contract-claim.json");
fn evaluate(
    parsed: &ParsedTestReport,
    state: ProcessState,
    exit: Option<i32>,
    min: u32,
) -> (VerdictStatus, VerdictStatus, CompletionDecision) {
    let mut expected: ExpectedTestExecution = serde_json::from_str(EXPECTED).unwrap();
    let mut binding: SealedExecutionBinding = serde_json::from_str(BINDING).unwrap();
    let mut source: TestExecutionObservation = serde_json::from_str(OBSERVED).unwrap();
    let parser = VersionedId {
        id: parsed.parser_id.clone(),
        version: parsed.parser_version,
    };
    expected.command.parser_ref = parser.clone();
    expected.result_policy.min_cases = min;
    source.observed_command.parser_ref = parser;
    binding.expectation_ref = expected.exact_ref().unwrap();
    binding.verify_against_expectation(&expected).unwrap();
    let observation = observe_from_parsed_report(
        source.observation_id,
        source.producer_ref,
        &binding,
        source.observed_command,
        state,
        exit,
        parsed,
    )
    .unwrap();
    let serialized = serde_json::to_vec(&observation).unwrap();
    let reloaded: TestExecutionObservation = serde_json::from_slice(&serialized).unwrap();
    assert_eq!(observation, reloaded);
    let meta = ObservationMetadata {
        observation_cursor: Some(SealedCursor {
            stream_id: binding.sealed_cursor.stream_id.clone(),
            sequence: binding.sealed_cursor.sequence + 1,
        }),
        require_observation_cursor: true,
        has_package_failure: parsed.has_package_failure,
        report_sha256: Some(parsed.report_sha256),
        ..ObservationMetadata::default()
    };
    let observations = [(&reloaded, meta)];
    let exec = evaluate_test_execution_matches(Some(&binding), Some(&expected), &observations);
    let mut value: Value = serde_json::from_str(CLAIM).unwrap();
    value["proposition"]["expectation_ref"] =
        serde_json::to_value(&binding.expectation_ref).unwrap();
    let claim = parse_claim_value(&value).unwrap();
    let truth = evaluate_claim_predicate(
        PredicateRef {
            id: ClosedPredicateId::TestExpectationSatisfied,
            version: 1,
        },
        Some(&binding),
        Some(&expected),
        &claim,
        &observations,
    );
    let rules = [exec.status, truth.status].map(|status| RuleResult {
        severity: RuleSeverity::Required,
        on_unknown: OnUnknown::Block,
        status,
    });
    (
        exec.status,
        truth.status,
        evaluate_completion(&rules).completion(),
    )
}
fn done(input: &ParsedTestReport) -> (VerdictStatus, VerdictStatus, CompletionDecision) {
    evaluate(input, ProcessState::Exited, Some(0), 1)
}
fn junit(s: &str) -> ParsedTestReport {
    parse_test_report("parser.junit-xml", 1, s.as_bytes())
}
fn go(events: &[Value]) -> ParsedTestReport {
    let raw = events
        .iter()
        .map(Value::to_string)
        .collect::<Vec<_>>()
        .join("\n");
    parse_test_report("parser.go-test-json", 1, raw.as_bytes())
}
fn ev(action: &str, test: Option<&str>) -> Value {
    let mut event = json!({"Action":action,"Package":"example/orders"});
    if let Some(name) = test {
        event["Test"] = json!(name);
    }
    event
}
fn count(total: u32, passed: u32, failed: u32, skipped: u32) -> Option<CaseCounts> {
    Some(CaseCounts {
        total,
        passed,
        failed,
        skipped,
    })
}
#[test]
fn m338d_report_process_and_exit_are_both_required() {
    let pass = junit("<testsuite><testcase name='ok'/></testsuite>");
    let fail = junit("<testsuite><testcase name='x'><failure/></testcase></testsuite>");
    let interrupted = junit("<testsuite><testcase name='ok'/>");
    assert_eq!(done(&pass), (Pass, Pass, Allowed));
    assert_eq!(done(&fail), (Fail, Fail, Failed));
    assert_eq!(done(&interrupted), (Unknown, Unknown, NeedEvidence));
    for (state, code) in [
        (ProcessState::Exited, Some(1)),
        (ProcessState::Terminated, None),
    ] {
        for result in [&pass, &fail, &interrupted] {
            assert_eq!(evaluate(result, state, code, 1), (Fail, Fail, Failed));
        }
    }
    assert_eq!(
        evaluate(&pass, ProcessState::Unknown, None, 1),
        (Unknown, Unknown, NeedEvidence)
    );
    assert_eq!(
        evaluate(&fail, ProcessState::Unknown, None, 1),
        (Fail, Fail, Failed)
    );
    assert_eq!(
        evaluate(&pass, ProcessState::Exited, Some(0), 2),
        (Fail, Fail, Failed)
    );
}
#[test]
fn m338d_junit_real_nested_suites_multibyte_and_mixed_results() {
    let report=junit("\u{feff}<?xml version='1.0'?> <!--before--> <testsuites tests='4' failures='1' errors='1' skipped='1'>
 <testsuite name='outer' tests='4'><testsuite name='inner' tests='2'>
 <testcase name='prix &amp; coût' classname='Orders'/><testcase name='livraison'><skipped message='pause'/></testcase></testsuite>
 <testcase name='facture'><failure message='diff'><![CDATA[2 < 5]]></failure></testcase>
 <testcase name='étape'><error>A &#xE9; &#233; &lt; &gt; &quot; &apos;</error></testcase>
 </testsuite></testsuites><!--after-->");
    assert_eq!(report.parse_state, ParseState::Complete);
    assert_eq!(report.counts, count(4, 1, 2, 1));
    assert_eq!(report.errored_count, 1);
    assert_eq!(report.cases[0].name, "prix & coût");
    assert_eq!(report.cases[0].suite.as_deref(), Some("inner"));
    assert_eq!(report.cases[0].classname.as_deref(), Some("Orders"));
    assert_eq!(report.cases[1].message.as_deref(), Some("pause"));
    assert_eq!(report.cases[2].message.as_deref(), Some("diff: 2 < 5"));
    assert_eq!(report.cases[3].outcome, TestCaseOutcome::Errored);
    assert_eq!(report.cases[3].message.as_deref(), Some("A é é < > \" '"));
    assert_eq!(done(&report), (Fail, Fail, Failed));
}
#[test]
fn m338d_interruption_at_every_xml_character_before_root_close() {
    let document = "<?xml version='1.0'?><!--start--><testsuite tests='1'><testcase name='é'><system-out><![CDATA[one]]></system-out></testcase></testsuite>";
    for (offset, _) in document.char_indices() {
        let truncated = junit(&document[..offset]);
        assert_ne!(
            truncated.parse_state,
            ParseState::Complete,
            "accepted prefix {offset}"
        );
        assert!(truncated.counts.is_none());
        assert!(truncated.diagnostic.is_some());
    }
    assert_eq!(done(&junit(document)), (Pass, Pass, Allowed));
}
#[test]
fn m338d_junit_shape_text_and_summary_controls() {
    for bad in [
        "<testsuite></testsuites>",
        "<testcase name='x'/>",
        "<testsuite><testcase/></testsuite>",
        "<testsuite tests='1' tests='1'/>",
        "<testsuite tests='abc'/>",
        "<testsuite/><testsuite/>",
        "text<testsuite/>",
        "<testsuite/>trailing",
        "<testsuite><testcase name='x'><testsuite/></testcase></testsuite>",
        "<testsuite><testcase name='x'><testcase name='y'/></testcase></testsuite>",
        "<testsuite><testsuites/></testsuite>",
        "<testsuite name=x/>",
        "<testsuite name='a<b'/>",
    ] {
        let x = junit(bad);
        assert_ne!(x.parse_state, ParseState::Complete, "{bad}");
        assert!(x.cases.is_empty());
    }
    for field in ["tests", "failures", "errors", "skipped"] {
        let x = junit(&format!(
            "<testsuites {field}='2'><testsuite><testcase name='ok'/></testsuite></testsuites>"
        ));
        assert_eq!(x.parse_state, ParseState::Incomplete);
        assert_eq!(done(&x), (Unknown, Unknown, NeedEvidence));
    }
    let empty = junit("<testsuite tests='0'/>");
    assert_eq!(done(&empty), (Fail, Fail, Failed));
}
#[test]
fn m338d_junit_suite_failure_cannot_turn_into_success_after_export() {
    let mut greens = Vec::new();
    for tag in ["failure", "error"] {
        let report = junit(&format!(
            "<testsuite><testcase name='ok'/><{tag} message='teardown failed'/></testsuite>"
        ));
        if done(&report) == (Pass, Pass, Allowed) {
            greens.push((tag, report.counts));
        }
    }
    assert!(
        greens.is_empty(),
        "suite teardown failures ignored by parser and accepted as proof: {greens:?}"
    );
}
#[test]
fn m338d_junit_namespaced_failure_is_not_a_pass() {
    let report = junit(
        "<testsuite xmlns:j='urn:junit'><testcase name='broken'><j:failure>assertion failed</j:failure></testcase></testsuite>",
    );
    assert_ne!(
        done(&report),
        (Pass, Pass, Allowed),
        "unsupported qualified outcome must remain inconclusive"
    );
}
#[test]
fn m338d_junit_log_embedded_testcase_cannot_supply_required_case() {
    let report = junit(
        "<testsuite><system-out><testcase name='example-from-log'/></system-out></testsuite>",
    );
    assert_ne!(
        done(&report),
        (Pass, Pass, Allowed),
        "diagnostic output counted as an executed test"
    );
}
#[test]
fn m338d_junit_ignored_and_failure_do_not_depend_on_element_order() {
    for content in [
        "<skipped/><error/>",
        "<failure/><skipped/>",
        "<error/><failure/>",
        "<failure/><error/>",
    ] {
        let report = junit(&format!(
            "<testsuite><testcase name='broken'>{content}</testcase></testsuite>"
        ));
        assert_eq!(report.counts, count(1, 0, 1, 0));
        assert_eq!(done(&report), (Fail, Fail, Failed));
    }
}
#[test]
fn m338d_go_runtime_and_build_outcomes_are_preserved() {
    let test = Some("TestOrders");
    let p = go(&[
        ev("start", None),
        ev("run", test),
        ev("pause", test),
        ev("cont", test),
        ev("pass", test),
        ev("pass", None),
    ]);
    assert_eq!(p.counts, count(1, 1, 0, 0));
    assert_eq!(done(&p), (Pass, Pass, Allowed));
    let f = go(&[
        ev("run", test),
        json!({"Package":"example/orders","Test":"TestOrders","Action":"output","Output":" échec\n"}),
        ev("fail", test),
        ev("fail", None),
    ]);
    assert_eq!(f.cases[0].message.as_deref(), Some("échec"));
    assert_eq!(done(&f), (Fail, Fail, Failed));
    for terminal in [
        ev("fail", None),
        json!({"Action":"build-fail","ImportPath":"example/orders [example/orders.test]"}),
    ] {
        let x = go(&[ev("run", test), ev("pass", test), terminal]);
        assert!(x.has_package_failure);
        assert_eq!(x.counts, count(1, 1, 0, 0));
        assert_eq!(done(&x), (Fail, Fail, Failed));
    }
    let skipped = go(&[ev("run", test), ev("skip", test), ev("pass", None)]);
    assert_eq!(skipped.counts, count(1, 0, 0, 1));
    assert_eq!(done(&skipped), (Fail, Fail, Failed));
}
#[test]
fn m338d_go_repeated_runs_are_not_conflicting_terminals() {
    let t = Some("TestOrders");
    let report = go(&[
        ev("run", t),
        ev("pass", t),
        ev("run", t),
        ev("pass", t),
        ev("pass", None),
    ]);
    assert_eq!(report.counts, count(2, 2, 0, 0));
    assert_eq!(
        evaluate(&report, ProcessState::Exited, Some(0), 2),
        (Pass, Pass, Allowed)
    );
    for events in [
        vec![ev("run", t), ev("pass", t)],
        vec![ev("run", t), ev("pass", None)],
        vec![ev("run", t), ev("fail", t), ev("pass", None)],
        vec![ev("run", t), ev("fail", t), ev("pass", t), ev("pass", None)],
        vec![ev("pass", None), ev("fail", None)],
        vec![ev("other", t)],
        vec![ev("other", None)],
        vec![json!({"Action":"pass"})],
    ] {
        let invalid = go(&events);
        assert_eq!(invalid.parse_state, ParseState::Incomplete, "{events:?}");
        assert_eq!(done(&invalid), (Unknown, Unknown, NeedEvidence));
    }
}
#[test]
fn m338d_go_terminal_of_previous_package_run_cannot_cover_a_new_unfinished_run() {
    let t = Some("TestOrders");
    let report = go(&[
        ev("start", None),
        ev("run", t),
        ev("pass", t),
        ev("pass", None),
        ev("start", None),
    ]);
    assert_ne!(
        done(&report),
        (Pass, Pass, Allowed),
        "second start lacks its own package terminal"
    );
}
#[test]
fn m338d_go_collapsed_package_names_do_not_change_a_valid_failure_into_unknown() {
    let prefix = "p".repeat(512);
    let x = format!("{prefix}a");
    let y = format!("{prefix}b");
    let report = go(&[
        json!({"Package":x,"Test":"TestX","Action":"fail"}),
        json!({"Package":x,"Action":"fail"}),
        json!({"Package":y,"Test":"TestY","Action":"pass"}),
        json!({"Package":y,"Action":"pass"}),
    ]);
    assert_eq!(
        done(&report),
        (Fail, Fail, Failed),
        "a separate known package failure was lost: {:?}",
        report.diagnostic
    );
}
#[test]
fn m338d_unknown_report_formats_and_unavailable_data_do_not_turn_green() {
    for (id, version, expected) in [
        ("parser.cargo-test-text", 1, ParseState::Incomplete),
        ("parser.libtest-json", 1, ParseState::Incomplete),
        ("parser.junit-xml", 2, ParseState::Unavailable),
        ("parser.unknown", 1, ParseState::Unavailable),
    ] {
        let report = parse_test_report(id, version, b"ok");
        assert_eq!(report.parse_state, expected);
        assert!(report.counts.is_none());
        assert!(report.diagnostic.is_some());
    }
    for id in ["parser.junit-xml", "parser.go-test-json"] {
        for bytes in [
            &[0u8][..],
            &[0xffu8],
            &vec![b'a'; MAX_TEST_OUTPUT_BYTES + 1],
        ] {
            let r = parse_test_report(id, 1, bytes);
            assert_eq!(r.parse_state, ParseState::Unavailable);
            assert_eq!(done(&r), (Unknown, Unknown, NeedEvidence));
        }
    }
}
