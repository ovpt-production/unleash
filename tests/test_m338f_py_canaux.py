"""Contrat transversal du seul calcul des noms OCI. Aucun registre ou workflow n’est exécuté."""
from datetime import date
import importlib.util
from pathlib import Path
import sys

import pytest


ROOT = Path(__file__).resolve().parents[1]
DAY = date(2028, 2, 29)
STABLE = "v28.02.29.2"


@pytest.fixture
def tags(monkeypatch):
    spec = importlib.util.spec_from_file_location("m338f_canaux", ROOT / ".github/scripts/resolve_oci_tags.py")
    mod = importlib.util.module_from_spec(spec)
    monkeypatch.setitem(sys.modules, spec.name, mod)
    spec.loader.exec_module(mod)
    return mod


def plan(tags, **options):
    source = dict(event_name="push", ref_type="branch", ref_name="main",
                  git_tags=["v28.02.29.1", "v28.02.29.0", "v28.02.29.4-rc.2"],
                  today_utc=DAY, include_legacy_fallback=False)
    return tags.resolve_oci_tags(**{**source, **options})


@pytest.mark.parametrize("role,branch,expected", [
    ("publish", "dev", "dev"), ("publish", "main", "qa"), ("release", STABLE, "prod"),
    ("release", STABLE + "-rc.3", "prerelease"),
])
@pytest.mark.parametrize("preview", [False, True])
def test_local_calendar_plan_has_expected_primary_name(tags, role, branch, expected, preview):
    result = plan(tags, workflow_role=role, ref_name=branch,
                  ref_type="tag" if role == "release" else "branch", dry_run=preview)
    primary = STABLE + "-" + expected if role == "publish" else branch
    assert (result.channel, result.base_calver, result.primary_tag) == (expected, STABLE, primary)
    assert result.tags == ([primary, "latest"] if expected == "prod" else [primary])
    assert result.should_push is (not preview)
    assert result.update_latest is (expected == "prod" and not preview)


@pytest.mark.parametrize("suffix", ["rc.0", "rc.3", "beta.1", "dev", "qa"])
@pytest.mark.parametrize("preview", [True, False])
def test_prerelease_cannot_become_latest_in_a_stable_plan(tags, suffix, preview):
    tag = STABLE + "-" + suffix
    try:
        result = plan(tags, workflow_role="release", ref_name=tag, ref_type="tag",
                      prerelease_mode="false", dry_run=preview)
    except ValueError:
        return
    assert not result.update_latest and "latest" not in result.tags, (result.channel, result.tags)


@pytest.mark.parametrize("channel", ["", "qa", "dev"])
@pytest.mark.parametrize("branch", ["feature/wizard", "fix/retry"])
def test_work_branch_stays_out_of_the_version_plan(tags, channel, branch):
    try:
        result = plan(tags, explicit_channel=channel, ref_name=branch)
    except ValueError:
        return
    assert result.tags == [] and not result.should_push, (result.channel, result.tags, result.should_push)


@pytest.mark.parametrize("name,expected", [("main", "qa"), ("dev", "dev")])
@pytest.mark.parametrize("space", [" ", "  ", "\t", ""])
def test_normalized_name_survives_roundtrip(tags, name, expected, space):
    value = STABLE + "-" + expected
    try:
        result = plan(tags, ref_name=name, explicit_tag=space + value + space)
    except ValueError:
        assert space
        return
    assert result.tags == [value] and result.primary_tag == value, repr(result.primary_tag)


@pytest.mark.parametrize("day,expected", [
    ("v27.02.29.0", False), ("v28.02.29.0", True), ("v28.04.31.0", False),
    ("v28.12.31.12", True), ("v28.12.31.1-rc.0", True), ("v28.12.31.1-rc.", False),
])
def test_gregorian_dates_and_stage_labels(tags, day, expected):
    assert (tags.parse_calver(day) is not None) is expected


def test_same_day_source_is_unique_across_duplicate_input(tags):
    history = ["v28.02.29.0", "v28.02.29.1", "v28.02.29.1", "v28.02.29.2-dev"]
    actual = tags.compute_release_source_candidates(STABLE + "-rc.2", "", iter(history),
                                                     commit_date_utc=DAY, include_legacy_fallback=False)
    assert actual == [STABLE + "-qa", "v28.02.29.1", STABLE + "-dev"]
