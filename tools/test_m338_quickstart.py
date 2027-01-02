# SPDX-License-Identifier: Apache-2.0
"""Offline OSS contracts: dry-run recipes and model selection only."""
import os
from pathlib import Path
import re
import runpy
import shlex
import subprocess
import tempfile
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]


class QuickStartContracts(unittest.TestCase):
    maxDiff = None

    def test_011_sqlite_dotenv_reaches_quickstart(self):
        # examples/env/local-sqlite.env.example explicitly supports copying to .env.
        with tempfile.TemporaryDirectory() as work:
            folder = Path(work)
            (folder / "Makefile").write_bytes((ROOT / "Makefile").read_bytes())
            inputs = {"WEB_PORT": "7548", "PROFILE": "release", "DATA_ROOT": str(folder / "data")}
            (folder / ".env").write_text("".join(f"{k}={v}\n" for k, v in inputs.items()))
            command = subprocess.check_output(
                ["make", "-n", "quickstart"], cwd=folder, text=True,
                env={"PATH": os.environ["PATH"], "HOME": work},
            )
            pairs = dict(arg.split("=", 1) for arg in shlex.split(command) if "=" in arg)
            self.assertEqual({k: pairs.get(k) for k in inputs}, inputs)

    def test_012_public_contribution_instructions_are_reachable(self):
        source = (ROOT / "CONTRIBUTING.md").read_text(encoding="utf-8")
        links = re.findall(r"\]\(([^ )]+)", source)
        missing = {ref.split("#")[0] for ref in links if ":" not in ref and not (ROOT / ref.split("#")[0]).exists()}
        self.assertEqual(sorted(missing), [])

    def test_013_google_demo_and_qualification_seed_use_economic_model(self):
        demo = runpy.run_path(str(ROOT / "tools/make/demo.py"))
        pack = runpy.run_path(str(ROOT / "tools/e2e/setup_quick_test_pack.py"))
        # No outbound requests: use only the two pure profile builders.
        with patch.dict(os.environ, {"GOOGLE_API_KEY": "synthetic"}, clear=True):
            _, spec, _ = demo["_resolve_live_provider_from_env"]()
        profiles = pack["build_adr28_profiles"]("local", "sample", "")
        seeded = [p["model"] for _, _, p in profiles if p["provider_kind"] == "google_gemini"]
        self.assertEqual([spec["model"], *seeded], ["gemini-3.5-flash-lite"] * 2)

    def test_014_cli_and_cloud_form_economic_presets(self):
        expected = {"gpt-6-luna", "claude-haiku-5-5", "gemini-3.5-flash-lite"}
        problems = {}
        for file in ("crates/unleash-cli/src/provider.rs", "apps/gui-renderer/src/components/CloudProviderProfileForm.tsx"):
            source = (ROOT / file).read_text(encoding="utf-8")
            lists = re.findall(r'(?:suggested_models|suggestedModels):\s*&?\[([^\]]+)\]', source)
            self.assertTrue(lists, "update extractor for " + file)
            ids = set(re.findall(r'"([^"]+)"', " ".join(lists)))
            missing = expected - ids
            old = {name for name in ids if name.startswith("gemini-2.")}
            if missing or old:
                problems[file] = {"missing": sorted(missing), "obsolete": sorted(old)}
        self.assertEqual(problems, {})


if __name__ == "__main__":
    unittest.main()
