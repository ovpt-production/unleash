# SPDX-License-Identifier: Apache-2.0
"""Offline M338 model contracts: economic model defaults in demo, seed, CLI and Cloud form."""
import json
import os
from pathlib import Path
import re
import runpy
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]


class ModelContractTests(unittest.TestCase):
    maxDiff = None

    def test_013_google_demo_and_qualification_seed_use_economic_model(self):
        demo = runpy.run_path(str(ROOT / "tools/make/demo.py"))
        pack = runpy.run_path(str(ROOT / "tools/e2e/setup_quick_test_pack.py"))
        # No outbound requests: use only the two pure profile builders.
        with patch.dict(os.environ, {"GOOGLE_API_KEY": "synthetic"}, clear=True):
            _, spec, _ = demo["_resolve_live_provider_from_env"]()
        profiles = pack["build_adr28_profiles"]("local", "sample", "")
        gemini_profiles = [p for _, _, p in profiles if p["provider_kind"] == "google_gemini"]
        seeded = [p["model"] for p in gemini_profiles]
        self.assertEqual([spec["model"], *seeded], ["gemini-3.5-flash-lite"] * 2)
        self.assertEqual((spec["input_micros"], spec["output_micros"]), (300000, 2500000))
        for profile in gemini_profiles:
            entry = profile["pricing"]["entry"]
            self.assertEqual(
                (
                    entry["input_micros_per_million"],
                    entry["cached_input_micros_per_million"],
                    entry["output_micros_per_million"],
                ),
                (300000, 75000, 2500000),
            )
        example = json.loads(
            (ROOT / "examples/06-providers-configuration/google-gemini.json").read_text(
                encoding="utf-8"
            )
        )
        self.assertEqual(example["model"], "gemini-3.5-flash-lite")
        self.assertEqual(
            (
                example["pricing"]["entry"]["input_micros_per_million"],
                example["pricing"]["entry"]["output_micros_per_million"],
            ),
            (300000, 2500000),
        )

    def test_014_cli_and_cloud_form_economic_presets(self):
        expected = {"gpt-6-luna", "claude-haiku-5-5", "gemini-3.5-flash-lite"}
        problems = {}
        for file in (
            "crates/unleash-cli/src/provider.rs",
            "apps/gui-renderer/src/components/CloudProviderProfileForm.tsx",
        ):
            source = (ROOT / file).read_text(encoding="utf-8")
            lists = re.findall(r"(?:suggested_models|suggestedModels):\s*&?\[([^\]]+)\]", source)
            self.assertTrue(lists, "update extractor for " + file)
            ids = set(re.findall(r'"([^"]+)"', " ".join(lists)))
            missing = expected - ids
            old = {name for name in ids if name.startswith("gemini-2.")}
            if missing or old:
                problems[file] = {"missing": sorted(missing), "obsolete": sorted(old)}
        self.assertEqual(problems, {})


if __name__ == "__main__":
    unittest.main()
