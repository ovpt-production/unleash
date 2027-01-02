# SPDX-License-Identifier: Apache-2.0
"""Read-only OSS, version and PTY projection checks. No external service."""
import json
from pathlib import Path
import re
import sqlite3
import unittest

ROOT = Path(__file__).resolve().parents[1]


def read(path):
    return (ROOT / path).read_text(encoding="utf-8")


class Compatibility(unittest.TestCase):
    def test_oss_mode_table(self):
        quick = read("README.md").split("## Quel mode lancer ?", 1)[1].split("---\n\n##", 1)[0]
        targets = set(re.findall(r"\bmake ([\w-]+)", quick))
        self.assertTrue({"up-mysql", "quickstart", "up-oidc", "up-web-docker", "k8s-dry-run"} <= targets)
        declared = set(re.findall(r"^([a-z0-9-]+):", read("Makefile"), re.M))
        self.assertFalse(targets - declared)
        links = re.findall(r"\]\(([^ )]+)", quick)
        self.assertTrue(all((ROOT / x).is_file() for x in links))
        self.assertTrue((ROOT / "crates/unleash-daemon/tests/t_f001_006_startup_barrier.rs").exists())

    def test_lease_observed_at_exact_deadline(self):
        # Run the production SQL projection, including the boundary at expiry.
        source = read("crates/unleash-daemon/src/ipc/core_admin.rs")
        sql = re.search(r'const ACTIVE_TERMINAL_LEASE_SQL: &str =\s*"([^"]+)"', source).group(1)
        query = """
            SELECT """ + sql + """
            FROM (SELECT 'live' state, 1 authority_generation, 'boot' boot_identity) p
            CROSS JOIN (SELECT 'detached' state) t
            CROSS JOIN (SELECT 1 authority_generation, 'boot' boot_identity, 1 daemon_epoch) d
            CROSS JOIN (SELECT 'held' state, 'terminal' resource_kind, 'principal' owner_type,
                       1 authority_generation, 1 daemon_epoch, 'boot' boot_identity,
                       100 expires_at_ms, 'lease-a' lease_id) l
        """
        db = sqlite3.connect(":memory:")
        try:
            values = [db.execute(query, {"observed_at_ms": at}).fetchone()[0] for at in (99, 100, 101)]
        finally:
            db.close()
        self.assertEqual(values, ["lease-a", None, None])

    def test_static_version_and_airgap_profiles(self):
        rust = re.search(r'^version = "([^"]+)"', read("Cargo.toml"), re.M).group(1)
        web = json.loads(read("apps/gui-renderer/package.json"))["version"]
        self.assertEqual(rust, web)
        for stage in ("dev", "qa"):
            profile = json.loads(read(f"deploy/k8s/overlays/homelab-{stage}-airgap/provider-nemotron.json"))
            self.assertIn("Nemotron-3.5-Bolt-E2B", profile["model"])

    def test_translation_parameter_parity(self):
        fr, en = (json.loads(read(f"apps/gui-renderer/src/i18n/locales/{lang}.json")) for lang in ("fr", "en"))
        self.assertEqual(fr.keys(), en.keys())
        def fields(value):
            return set(re.findall(r"{{\s*([\w.-]+)\s*}}", value))
        for key in fr:
            self.assertEqual(fields(fr[key]), fields(en[key]), key)


if __name__ == "__main__":
    unittest.main()
