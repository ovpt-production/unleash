"""Vérification locale du calendrier et des métadonnées. Dépendance de test python-debian==1.0.1."""
from itertools import pairwise

import pytest
from debian.debian_support import Version

from tools import release_bundle as bundle


TAG = "v28.02.29.2"
STAGES = ("dev", "alpha", "beta", "rc")


def apple(tag):
    return tuple(map(int, bundle.macos_bundle_versions(tag)[1].split(".")))


def deb(tag):
    return Version(bundle.debian_version(tag))


def test_every_accepted_numbered_stage_is_ordered_on_macos():
    previous = 0
    count = 0
    for stage in STAGES:
        for index in range(-1, 9999):
            suffix = stage if index == -1 else f"{stage}.{index}"
            offset = bundle._prerelease_build_offset(suffix)
            assert previous < offset < 99000, (suffix, previous, offset)
            previous = offset
            count += 1
    assert count == 40000


@pytest.mark.parametrize("stage", STAGES)
@pytest.mark.parametrize("suffix", [".00", ".02", ".9999", ".10000", ".1.0", "A", "."])
def test_noncanonical_revisions_are_refused(stage, suffix):
    with pytest.raises(ValueError):
        bundle.validate_calver_tag(TAG + "-" + stage + suffix)


@pytest.mark.parametrize("stage", STAGES)
def test_numeric_prerelease_series_agree_within_each_family(stage):
    tags = [TAG + "-" + stage + suffix for suffix in ["", ".0", ".1", ".9", ".10", ".9998"]]
    tags += [TAG]
    for first, last in pairwise(tags):
        assert bundle.validate_calver_tag(first) == first
        assert apple(first) < apple(last)
        assert deb(first) < deb(last)


@pytest.mark.parametrize("first,second", list(pairwise(STAGES)))
@pytest.mark.parametrize("suffix", ["", ".0", ".9998"])
def test_debian_and_apple_agree_on_stage_promotion(first, second, suffix):
    before = bundle.validate_calver_tag(TAG + "-" + first + suffix)
    after = bundle.validate_calver_tag(TAG + "-" + second)
    assert apple(before) < apple(after)
    assert deb(before) < deb(after), (str(deb(before)), str(deb(after)), apple(before), apple(after))


@pytest.mark.parametrize("year,end,leap", [(27, 28, False), (28, 29, True), (99, 28, False)])
def test_end_of_february_and_following_day(year, end, leap):
    tag = f"v{year}.02.{end}.999"
    nxt = f"v{year}.03.01.0-dev"
    assert bundle.validate_calver_tag(tag) == tag
    assert apple(tag) < apple(nxt) and deb(tag) < deb(nxt)
    with pytest.raises(ValueError):
        bundle.validate_calver_tag(f"v{year}.02.{30 if leap else 29}.0")


@pytest.mark.parametrize("stage", STAGES)
def test_published_debian_filenames_contain_the_same_version(stage):
    tag = TAG + "-" + stage + ".12"
    names = bundle.expected_release_assets(tag)
    actual = {name for name in names if name.endswith(".deb")}
    assert actual == {"ovpt-unleash_" + str(deb(tag)) + "_" + arch + ".deb"
                      for arch in ("amd64", "arm64")}
