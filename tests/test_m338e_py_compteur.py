"""Contrôle du lecteur de mesures de production sur des lignes et relevés JSON synthétiques."""
import pytest

from tools.ci import rust_coverage_ratchet as meter


def summary(covered=1, total=1):
    return dict(covered=covered, count=total, notcovered=max(0, total-covered))


def source(tmp_path, body, name="main", *, regions=(1, 1), branches=(0, 0), segments=None):
    target = tmp_path / "crates/sample/src" / (name + ".rs")
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text(body)
    return dict(filename=str(target), summary=dict(regions=summary(*regions), branches=summary(*branches),
                                                   lines=summary(*regions)), segments=segments or [])


def aggregate(tmp_path, *blocks, **kw):
    return meter.aggregate_llvm_cov_export({"data": [{"files": group} for group in blocks]},
                                            repo_root=tmp_path, crates=["sample"], **kw)


def segment(line, visits):
    return [[line, 1, visits, True, True, False], [line, 18, 0, False, False, False]]


def test_report_must_not_rename_complete_regions_as_complete_branches(tmp_path):
    entry = source(tmp_path, "fn score(x: bool) -> bool { if x { true } else { false } }",
                   regions=(3, 3), branches=(1, 2))
    report = aggregate(tmp_path, [entry])
    assert report["region_coverage_pct"] == 100
    assert report["branch_coverage_pct"] == 50, (report["metric_basis"], report["totals"]["branches"])
    assert report["files"][0]["branches_missed"] == 1


def test_absent_branch_counter_cannot_certify_a_100_percent_target(tmp_path):
    entry = source(tmp_path, "fn amount(y: bool) -> i32 { if y { 8 } else { 6 } }")
    entry["summary"].pop("branches")
    report = aggregate(tmp_path, [entry])
    ok, messages = meter.evaluate_ratchet(report, min_branch_pct=100, min_line_pct=100)
    assert not ok and messages, (ok, report["branch_coverage_pct"])


def test_separate_data_sections_must_be_accounted_for_or_rejected(tmp_path):
    a = source(tmp_path, "fn one() {}", name="a")
    b = source(tmp_path, "fn two() {}", name="b", regions=(0, 1))
    try:
        report = aggregate(tmp_path, [a], [b])
    except ValueError:
        return
    assert (report["files_counted"], report["region_coverage_pct"]) == (2, 50), (
        report["files_counted"], report["region_coverage_pct"])


def test_test_code_on_the_attribute_line_must_not_hide_the_next_product_function(tmp_path):
    text = "fn first() {}\n#[test] fn check() {}\nfn never_called() {}\n"
    entry = source(tmp_path, text, segments=segment(1, 1) + segment(2, 5) + segment(3, 0))
    report = aggregate(tmp_path, [entry])
    ignored = meter.compute_inline_test_lines(text)
    assert ignored == {2}, (sorted(ignored), report["region_coverage_pct"])
    assert report["region_coverage_pct"] == 50


def test_comment_containing_a_test_attribute_does_not_remove_production_lines(tmp_path):
    text = "/*\n#[test]\n*/\nfn never_called() {}\nfn hit() {}\n"
    parsed = meter.compute_inline_test_lines(text)
    assert 4 not in parsed, sorted(parsed)


def test_attribute_like_text_in_a_raw_literal_does_not_hide_the_next_function():
    text = 'const HELP: &str = r#"\n#[test]\n"#;\nfn keep() {}\n'
    ignored = meter.compute_inline_test_lines(text)
    assert ignored == set(), sorted(ignored)


@pytest.mark.parametrize("snippet", [
    'let s = r###"} {"###;', 'let s = br#" } ; {"#;', 'let c = cr" } ";',
    'let line = "one\\\n}";', 'let text = "before\n}";',
    "let marker = '}';", "let marker = '\\u{001f}';", "let x: &'a str = input;",
    "/* outer } /* internal { */\nend */", "// a brace }\nlet x = 1;",
])
def test_multiline_module_closes_after_strings_comments_and_lifetimes(snippet):
    text = "fn start() {}\n#[cfg(test)]\nmod tools {\n" + snippet + "\n}\nfn end() {}"
    assert meter.compute_inline_test_lines(text) == set(range(2, len(text.splitlines())))


@pytest.mark.parametrize("declaration", ["#[test]", "#[tokio::test]", "#[cfg(all(test, feature = \"small\"))]"])
def test_scoped_attributes_preserve_next_function(declaration):
    text = declaration + "\n// documentation\n\n#[allow(dead_code)]\nfn check() {\n if true {}\n}\nfn read() {}"
    assert meter.compute_inline_test_lines(text) == set(range(1, 8))


def test_file_filters_keep_only_application_sources(tmp_path):
    a = source(tmp_path, "fn main() {}", name="model")
    b = source(tmp_path, "fn other() {}", name="other")
    t = source(tmp_path, "fn check() {}", name="model_test")
    d = source(tmp_path, "fn documented() {}", name="glue")
    result = aggregate(tmp_path, [a, b, t, d], exclude_globs=["*/other.rs"],
                       documented_exclusions=[dict(path="", reason="empty"), dict(path="*/glue.rs", reason="integration")])
    assert [row["path"] for row in result["files"]] == ["crates/sample/src/model.rs"]
    assert result["excluded_by_glob"] == ["crates/sample/src/other.rs"]
    assert result["excluded_documented"][0]["reason"] == "integration" and result["excluded_test_files_count"] == 1


def test_segment_edges_on_the_same_line_do_not_duplicate_line_count():
    segments = [[1, 2, 0, True, True], [1, 3, 1, True, True], [3, 1, 0, True, True, False],
                [4, 1, 0, False, False, False], [4, 2, 4, True, True, True]]
    assert meter.count_production_segments(segments, set()) == (1, 3, 2, 3)
    assert meter.count_production_segments(segments, {3}) == (1, 2, 2, 2)


def test_empty_and_malformed_exports_are_not_valid_measurements(tmp_path):
    for payload in ({}, {"data": []}, {"data": [{}]}, {"data": [{"files": None}]}):
        with pytest.raises(ValueError):
            meter.aggregate_llvm_cov_export(payload, repo_root=tmp_path, crates=["sample"])
    measured = aggregate(tmp_path, [])
    assert not meter.evaluate_ratchet(measured, min_branch_pct=0, min_line_pct=0)[0]


def test_threshold_does_not_round_missing_decision_up_to_one_hundred(tmp_path):
    entry = source(tmp_path, "fn f() {}", regions=(24999, 25000), branches=(24999, 25000))
    report = aggregate(tmp_path, [entry])
    accepted, reasons = meter.evaluate_ratchet(report, min_branch_pct=100, min_line_pct=100)
    assert not accepted, (report["totals"]["regions"], report["branch_coverage_pct"], reasons)


@pytest.mark.parametrize("corrupt", [float("nan"), float("inf")])
def test_non_finite_percentage_can_never_prove_a_threshold(tmp_path, corrupt):
    result = aggregate(tmp_path, [source(tmp_path, "fn f() {}")])
    result.update(line_coverage_pct=corrupt, branch_coverage_pct=corrupt)
    passed, _ = meter.evaluate_ratchet(result, min_branch_pct=100, min_line_pct=100)
    assert not passed
