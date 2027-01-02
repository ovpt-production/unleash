"""Versionnement et cohérence des fichiers de livraison avec des contenus temporaires fictifs."""
from hashlib import sha256

import pytest

from tools import release_bundle as bundle


TAG = "v28.02.29.2"


def version_tuple(tag):
    return tuple(int(part) for part in bundle.macos_bundle_versions(tag)[1].split("."))


@pytest.mark.parametrize("tag", ["v27.02.29.0", "v28.04.31.0", "v28.01.01.1000", "v28.01.01.0-rc.9999",
                                 "v27.01.01.0-rc.1.2", "v27.01.01.0-unreleased", "v27.01.01.0-latest",
                                 "v1.0.0", "", "v28.01.01.02"])
def test_invalid_calendar_and_ambiguous_stage_are_rejected(tag):
    with pytest.raises(ValueError):
        bundle.validate_calver_tag(tag)


def test_next_stable_fix_and_leap_day_remain_ordered():
    labels = ["v28.02.28.999", "v28.02.29.0-dev", "v28.02.29.0-beta.9", "v28.02.29.0-rc",
              "v28.02.29.0-rc.0", "v28.02.29.0-rc.9998", "v28.02.29.0", TAG, "v28.03.01.0"]
    values = [version_tuple(bundle.validate_calver_tag(label)) for label in labels]
    assert all(prev < nxt for prev, nxt in zip(values, values[1:]))
    assert bundle.debian_version(TAG + "-rc.2") == "28.02.29.2~rc.2"
    assert bundle.debian_version(TAG) == "28.02.29.2"
    assert bundle.macos_bundle_versions(TAG)[0] == "28.229.2"


@pytest.mark.parametrize("left,right", [("dev.4999", "alpha"), ("dev.5000", "alpha.0"),
                                         ("dev.9998", "alpha.1"), ("alpha.2", "alpha.02")])
def test_distinct_accepted_prereleases_must_never_collide_or_reverse(left, right):
    try:
        labels = [bundle.validate_calver_tag(TAG + "-" + stage) for stage in (left, right)]
    except ValueError:
        return
    a, b = map(version_tuple, labels)
    assert a < b, (labels, a, b)


@pytest.mark.parametrize("label", ["", " ", "v1..2", "v1.0-", "v1.0.", "x.lock", "x" * 65, "1:2"])
def test_invalid_asset_label(label):
    with pytest.raises(ValueError):
        bundle.validate_tag(label)


@pytest.mark.parametrize("arm", [False, True])
def test_expected_assets_are_aggregated_and_listed_once(tmp_path, arm):
    downloads = tmp_path / "input"
    expected = bundle.expected_release_assets(TAG + "-rc.2", include_linux_arm64=arm)
    assert len(set(expected)) == len(expected) == (10 if arm else 8)
    assert any("_arm64.deb" in f for f in expected) == arm
    contents = {}
    for i, name in enumerate(expected):
        folder = downloads / str(i % 3)
        folder.mkdir(parents=True, exist_ok=True)
        contents[name] = name.encode() * 5
        (folder / name).write_bytes(contents[name])
    target = tmp_path / "result"
    sums, actual = bundle.aggregate_release_assets(downloads, target, TAG + "-rc.2", include_linux_arm64=arm)
    assert actual == expected
    assert sums.read_text().splitlines() == [sha256(contents[name]).hexdigest() + "  " + name for name in expected]
    notes = bundle.render_notes(TAG + "-rc.2", "a" * 40, assets_dir=target, custom_notes="Test local")
    assert all(notes.count("| " + chr(96) + name + chr(96) + " |") == 1 for name in expected)
    assert "Test local" in notes and "Linux x86_64" in notes
    assert ("Linux ARM64" in notes) == arm
    with pytest.raises(FileExistsError):
        bundle.aggregate_release_assets(downloads, target, TAG + "-rc.2", include_linux_arm64=arm)


@pytest.mark.parametrize("condition,expected_error", [
    ("partial", "missing"), ("extra", "unexpected"), ("empty", "empty"), ("duplicate", "duplicate"),
])
def test_incomplete_delivery_never_starts_aggregation(tmp_path, condition, expected_error):
    incoming = tmp_path / "incoming"
    a, b = incoming / "a", incoming / "b"
    a.mkdir(parents=True)
    b.mkdir()
    target = tmp_path / "result"
    item = bundle.expected_release_assets(TAG)[0]
    (a / item).write_bytes(b"" if condition == "empty" else b"file")
    if condition == "extra":
        (b / "unexpected.json").write_text("{}")
    if condition == "duplicate":
        (b / item).write_bytes(b"other")
    with pytest.raises(ValueError, match=expected_error):
        bundle.aggregate_release_assets(incoming, target, TAG)
    assert not target.exists()


def test_size_rendering_and_empty_directory(tmp_path):
    assert [bundle._format_size(n) for n in (1, 1024, 1024**2)] == ["1 B", "1.0 KiB", "1.0 MiB"]
    assert "Multi-platform archives" in bundle.render_notes(TAG, "a" * 40, assets_dir=tmp_path)
    with pytest.raises(ValueError):
        bundle.write_sha256sums(tmp_path)
    with pytest.raises(NotADirectoryError):
        bundle.write_sha256sums(tmp_path / "absent")
    for labels in ([], [""], ["SHA256SUMS"], [".bad"]):
        with pytest.raises(ValueError):
            bundle.write_sha256sums(tmp_path, expected_assets=labels)
