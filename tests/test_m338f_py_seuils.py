"""Dénominateurs synthétiques. Le lecteur de mesures et le contrôle de seuil tournent sans compilateur."""
import pytest
from tools.ci import rust_coverage_ratchet as meter


def section(path, covered=1, total=1):
    return {"filename": "crates/" + path + "/src/lib.rs",
            "summary": {name: {"covered": covered, "count": total}
                        for name in ("regions", "lines", "branches")}}


def read(root, *entries):
    absolute = [dict(entry, filename=str(root / entry["filename"])) for entry in entries]
    return meter.aggregate_llvm_cov_export({"data": [{"files": absolute}]},
                                           repo_root=root, crates=["one", "two"])


def gate(row, *, branch=100.0, line=100.0, floors=None):
    ok, errors = meter.evaluate_ratchet(row, min_branch_pct=branch, min_line_pct=line,
                                        per_crate_min_branch_pct=floors)
    assert bool(errors) == (not ok)
    return ok


@pytest.mark.parametrize("a,b,global_floor,crate_floor,ok", [
    (1, 1, 100, 100, True), (1, 0, 100, 0, False),
    (1, 0, 50, 0, True), (1, 0, 50, .01, False), (0, 0, 1, 0, False),
    (0, 0, 0, 0, True), (0, 1, 50, 100, True), (0, 1, 50.01, 100, False),
])
def test_exact_floors_and_denominators(tmp_path, a, b, global_floor, crate_floor, ok):
    report = read(tmp_path, section("one", a), section("two", b))
    assert report["files_counted"] == 2
    assert report["totals"]["regions"] == dict(count=2, covered=a+b, notcovered=2-a-b)
    assert gate(report, branch=global_floor, line=global_floor, floors={"two": crate_floor}) is ok


@pytest.mark.parametrize("floor", [0, 1, 100])
def test_absent_crate_cannot_satisfy_an_explicit_floor(tmp_path, floor):
    report = read(tmp_path, section("one"))
    assert not gate(report, floors={"two": floor})
    assert not gate(report, floors={"unknown": floor})


def test_true_duplicate_does_not_inflate_the_denominator(tmp_path):
    single = section("one")
    assert read(tmp_path, single, single) == read(tmp_path, single)


@pytest.mark.parametrize("field", ["regions", "lines"])
def test_conflicting_duplicates_are_order_independent_or_rejected(tmp_path, field):
    good = section("one")
    partial = section("one")
    partial["summary"][field]["covered"] = 0
    outcomes = []
    for pair in [(good, partial), (partial, good)]:
        try:
            outcomes.append(gate(read(tmp_path, *pair)))
        except ValueError:
            outcomes.append("rejected")
    assert outcomes[0] == outcomes[1], (field, outcomes)


@pytest.mark.parametrize("group", ["regions", "lines"])
@pytest.mark.parametrize("covered,count", [(2, 1), (-1, 1), (1, 0), (0, -1), (True, 1), (1.5, 1)])
def test_invalid_counters_never_prove_complete_coverage(tmp_path, group, covered, count):
    invalid = section("two")
    invalid["summary"][group].update(covered=covered, count=count)
    try:
        report = read(tmp_path, section("one"), invalid)
    except ValueError:
        return
    assert not gate(report), (group, report["totals"][group],
                              report["region_coverage_pct"], report["line_coverage_pct"])


@pytest.mark.parametrize("metric", ["line_pct", "branch_pct", "region_pct"])
def test_unmeasured_file_is_not_reported_as_fully_tested(tmp_path, metric):
    report = read(tmp_path, section("one", 0, 0))
    assert not gate(report, branch=0, line=0)
    row = report["files"][0]
    assert report["per_crate"]["one"][metric] == 0
    assert row[metric] in (None, 0), (metric, row[metric])


@pytest.mark.parametrize("mode", ["branch", "line", "crate"])
@pytest.mark.parametrize("total", [100, 10_000, 20_001, 25_000, 1_000_000])
def test_one_missing_point_cannot_reach_an_exact_100_percent_floor(tmp_path, mode, total):
    report = read(tmp_path, section("one", total-1, total))
    ok = gate(report, branch=100 if mode == "branch" else 0,
              line=100 if mode == "line" else 0,
              floors={"one": 100} if mode == "crate" else None)
    assert not ok, (mode, total, report["line_coverage_pct"], report["branch_coverage_pct"])


def test_empty_summary_and_empty_scope_remain_inconclusive(tmp_path):
    assert not gate(read(tmp_path), branch=0, line=0)
    assert not gate(read(tmp_path, {"filename": "crates/one/src/main.rs"}), branch=0, line=0)


@pytest.mark.parametrize("payload", [{}, {"data": []}, {"data": [{"files": None}]}])
def test_unknown_report_structure_fails_before_scoring(tmp_path, payload):
    with pytest.raises(ValueError):
        meter.aggregate_llvm_cov_export(payload, repo_root=tmp_path, crates=["one"])
