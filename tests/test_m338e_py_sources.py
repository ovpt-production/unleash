"""Contrôle du paquet source OSS sur une archive synthétique. Aucun appel de Git ni transport."""
from hashlib import sha256
import importlib.util
from io import BytesIO
import json
from pathlib import Path
import sys
import tarfile

import pytest


SCRIPT = Path(__file__).resolve().parents[1] / "tools/source-package.py"
SPEC = importlib.util.spec_from_file_location("source_m338e", SCRIPT)
source = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(source)
REV = "a" * 40
TREE = "b" * 40
PREFIX = "ovpt-unleash-" + REV[:12] + "/"


def archive(records):
    buffer = BytesIO()
    with tarfile.open(fileobj=buffer, mode="w") as tar:
        folder = tarfile.TarInfo(PREFIX)
        folder.type = tarfile.DIRTYPE
        tar.addfile(folder)
        for name, value in records:
            entry = tarfile.TarInfo(PREFIX + name)
            if value is None:
                entry.type = tarfile.DIRTYPE
                tar.addfile(entry)
            else:
                entry.size = len(value)
                entry.mode = 0o755 if name.endswith(".sh") else 0o644
                tar.addfile(entry, BytesIO(value))
    return buffer.getvalue()


def inventory(data):
    with tarfile.open(fileobj=BytesIO(data), mode="r:*") as stream:
        return source.archive_inventory(stream, PREFIX)


def package(tmp_path, monkeypatch, **options):
    files = {path: ("Sample file " + path + "\n").encode() for path in source.RELEASE_FILES}
    files.update({"docs/Guide été.md": b"onboarding", "start.sh": b"example"})
    if missing := options.get("missing"):
        del files[missing]
    if empty := options.get("empty"):
        files[empty] = b""
    raw = archive(list(files.items()))
    fake_git = {("rev-parse", "--verify"): REV.encode(), ("rev-parse", REV + "^{tree}"): TREE.encode(),
                ("show", "-s"): b"100", ("-c", "tar.umask=0022"): raw}
    monkeypatch.setattr(source, "git", lambda *args: fake_git[args[:2]])
    lock_mapping = {path: sha256(value).hexdigest() for path, value in files.items() if Path(path).name in source.LOCK_FILES}
    graph = {"commit": options.get("graph_commit", REV), "lock_sha256": options.get("locks", lock_mapping)}
    inputs = tmp_path / "inputs"
    inputs.mkdir()
    bom = {"metadata": {"component": {"version": options.get("bom_commit", REV)}}}
    (inputs / "sbom.source-candidate.cdx.json").write_text(json.dumps(bom))
    (inputs / "THIRD-PARTY-LICENSES.candidate").write_text("OVPT Unleash source candidate " + options.get("notice", REV) + "\n")
    (inputs / "source-lock-graph.json").write_text(json.dumps(graph))
    output = tmp_path / "output"
    monkeypatch.setattr(sys, "argv", [str(SCRIPT), REV, str(output), "--inputs", str(inputs)])
    source.main()
    return output, raw


def test_source_and_delivery_receipt_match_every_output_byte(tmp_path, monkeypatch, capsys):
    folder, raw = package(tmp_path, monkeypatch)
    receipt = json.loads((folder / "source-package-receipt.json").read_text())
    assert json.loads(capsys.readouterr().out) == receipt
    packed = (folder / (PREFIX[:-1] + "-source.tar.gz")).read_bytes()
    assert receipt["commit"] == REV and receipt["tree"] == TREE
    assert receipt["archive_bytes"] == len(packed)
    assert receipt["archive_sha256"] == sha256(packed).hexdigest()
    assert receipt["git_tar_sha256"] == sha256(raw).hexdigest()
    assert receipt["source_build"] == "not_run" and receipt["reproduced_byte_for_byte"] is True
    listed = inventory(packed)
    for name in receipt["embedded_sha256"]:
        assert listed.pop(name)["sha256"] == receipt["embedded_sha256"][name]
    assert listed == inventory(raw) and listed["start.sh"]["mode"] == 0o755
    assert listed["docs/Guide été.md"]["bytes"] == len(b"onboarding")


@pytest.mark.parametrize("option", [dict(graph_commit=TREE), dict(bom_commit=TREE), dict(notice=TREE),
                                    dict(locks={}), dict(missing="README.md")])
def test_mixed_versions_and_missing_quick_start_stop_before_output(tmp_path, monkeypatch, option):
    with pytest.raises(ValueError):
        package(tmp_path, monkeypatch, **option)
    assert not (tmp_path / "output").exists()


@pytest.mark.parametrize("name", ["README.md", "Cargo.lock", "apps/gui-renderer/pnpm-lock.yaml"])
def test_empty_required_file_never_gets_a_complete_source_receipt(tmp_path, monkeypatch, name):
    try:
        folder, _ = package(tmp_path, monkeypatch, empty=name)
    except ValueError:
        return
    receipt = json.loads((folder / "source-package-receipt.json").read_text())
    pytest.fail(f"{name} is empty, source status={receipt['status']}, reproduced={receipt['reproduced_byte_for_byte']}")


def test_archive_rejects_duplicate_members_and_preserves_a_directory():
    single = inventory(archive([("formats/", None), ("formats/test.txt", b"sample")]))
    assert single["formats"]["type"] == "directory" and single["formats/test.txt"]["bytes"] == 6
    with pytest.raises(ValueError, match="duplicate source"):
        inventory(archive([("guide.md", b"one"), ("guide.md", b"two")]))


def test_output_order_does_not_depend_on_the_metadata_mapping():
    raw = archive([("docs/", None), ("docs/notes.md", b"review")])
    a = source.assemble(raw, PREFIX, {"b": b"beta", "a": b"alpha"}, 1700)
    b = source.assemble(raw, PREFIX, {"a": b"alpha", "b": b"beta"}, 1700)
    assert a == b
    assert list(inventory(a)) == ["docs", "docs/notes.md", "a", "b"]
