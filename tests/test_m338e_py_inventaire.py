"""Équivalence des deux lecteurs TOML et restitution des versions de paquets sur entrées fictives."""
from base64 import b64encode
from urllib.parse import unquote

import pytest
import yaml

from tools import generate_sbom as formats


def legacy(monkeypatch, fn, *args):
    with monkeypatch.context() as mp:
        mp.setattr(formats, "tomllib", None)
        return fn(*args)


def test_native_and_legacy_loaders_keep_the_same_multiline_members(monkeypatch):
    manifest = '''
[workspace]
members = [
  "core", # un commentaire
  "ui/budget",
]
exclude = ["apps/legacy"]
[workspace.package]
version = "1.3.8"
license = "Apache-2.0"
'''
    expected = formats._parse_workspace_manifest_text(manifest)
    assert expected["members"] == ["core", "ui/budget"] and expected["exclude"] == ["apps/legacy"]
    assert legacy(monkeypatch, formats._parse_workspace_manifest_text, manifest) == expected
    assert formats._parse_workspace_manifest_text("")["version"] == "0.0.0"


def test_single_quoted_toml_members_do_not_disappear_in_the_legacy_reader(monkeypatch):
    manifest = "[workspace]\nmembers = ['app', 'engine']\nexclude = ['demo']\n"
    expected = formats._parse_workspace_manifest_text(manifest)
    actual = legacy(monkeypatch, formats._parse_workspace_manifest_text, manifest)
    assert actual == expected, (actual["members"], actual["exclude"])


def test_root_package_order_does_not_change_workspace_version(monkeypatch):
    data = '[workspace.package]\nversion = "2.0.0"\n[package]\nname = "local"\nversion = "1.0.0"\n'
    expected = formats._parse_workspace_manifest_text(data)["version"]
    actual = legacy(monkeypatch, formats._parse_workspace_manifest_text, data)["version"]
    assert actual == expected == "2.0.0", (actual, expected)


@pytest.mark.parametrize("line", ['license.workspace = true', 'license = { workspace = true }',
                                   'license = "MIT"', "license = 'MIT'", ""])
def test_member_metadata_agrees_across_reader_generations(monkeypatch, line):
    doc = f'[dependencies]\nextra = "1"\n[package]\n\nname = "desk" # exemple\n{line}\n'
    expected = formats._parse_member_crate_manifest_text(doc, "Apache-2.0")
    assert expected == ("desk", "MIT" if "MIT" in line else "Apache-2.0")
    assert legacy(monkeypatch, formats._parse_member_crate_manifest_text, doc, "Apache-2.0") == expected


def test_lock_file_and_non_ascii_names_roundtrip(monkeypatch):
    lock = '''
version = 4
[[package]]
name = "atelier"
version = "2.0.0"
dependencies = [
  "paper",
]
[[package]]
name = 'paper'
version = '1.2.3'
source = "registry+example.invalid/data#1" # référence
checksum = "AAAA"
[metadata]
name = "ignore"
'''
    first = formats.parse_cargo_lock_text(lock)
    assert first == legacy(monkeypatch, formats.parse_cargo_lock_text, lock)
    assert [(i["name"], i["scope"]) for i in first] == [("atelier", "workspace"), ("paper", "external")]
    assert first[1]["source"].endswith("#1") and first[1]["hashes"][0]["content"] == "aaaa"
    assert formats._strip_toml_comment('q="a\\"#d" #suite').strip() == 'q="a\\"#d"'
    assert formats._strip_toml_comment("q='a#d' #suite").strip() == "q='a#d'"


@pytest.mark.parametrize("basis,unit", [("sha256", 32), ("sha384", 48), ("sha512", 64)])
def test_inline_and_block_package_metadata_are_equivalent(basis, unit):
    marker = basis + "-" + b64encode(b"Z" * unit).decode()
    data = ("lockfileVersion: '9.0'\npackages:\n"
            f"  '@editor/table@2.1.0':\n    resolution: {{integrity: {marker}}}\n"
            f"  'paper@1.2.3(peer@1.0)':\n    resolution:\n      integrity: {marker}\n"
            "    engines:\n      node: '>=18'\n# commentaire\nsnapshots:\n  ignored@1.0.0: {}\n")
    items = formats.parse_pnpm_lock_text(data)
    assert [(i["name"], i["version"]) for i in items] == [("@editor/table", "2.1.0"), ("paper", "1.2.3")]
    assert items[0]["hashes"] == items[1]["hashes"]
    assert items[0]["hashes"][0]["content"] == (b"Z" * unit).hex()


@pytest.mark.parametrize("representation", [
    "packages:\n  paper@1.0.0: {}\n",
    "packages: # section\n  paper@1.0.0:\n    resolution: {}\n",
    "packages:\n    paper@1.0.0:\n        resolution: {}\n",
])
def test_same_package_with_another_valid_yaml_style_is_still_counted(representation):
    assert list(yaml.safe_load(representation)["packages"]) == ["paper@1.0.0"]
    packages = formats.parse_pnpm_lock_text(representation)
    assert [(p["name"], p["version"]) for p in packages] == [("paper", "1.0.0")], packages


@pytest.mark.parametrize("key", ["", "name", "@root", "name@", "'@base/name@'"])
def test_empty_or_absent_package_version_does_not_create_an_unusable_link(key):
    with pytest.raises(ValueError):
        formats._split_pnpm_package_key(key)


@pytest.mark.parametrize("family,name", [("cargo", "name"), ("npm", "@work/papier"), ("npm", "résumé")])
def test_version_and_scope_survive_encoded_package_url(family, name):
    url = formats.make_purl(family, name, "1.0.2+beta")
    assert unquote(url) == f"pkg:{family}/{name}@1.0.2+beta"
    assert "%2B" in url


def test_version_inventory_does_not_recognize_unrelated_ecosystems():
    with pytest.raises(ValueError):
        formats.make_purl("other", "work", "1.0")
