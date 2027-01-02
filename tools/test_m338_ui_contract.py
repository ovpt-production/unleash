# SPDX-License-Identifier: Apache-2.0
"""Design system adoption contract in product views, outside reusable primitives."""
from pathlib import Path
import re
import unittest

SRC = Path(__file__).resolve().parents[1] / "apps/gui-renderer/src"


class ProductViews(unittest.TestCase):
    def test_023_choose_ds_controls_in_spaces(self):
        # Restrict to native elements (including multiline tags), never <OvptSelect>.
        native = re.compile(r'<(?:select|details|dialog|table)(?=[\s>])|<input\s[^>]*?\btype="(?:checkbox|radio|file|date|range)"')
        findings = []
        for view in sorted((SRC / "spaces").rglob("*.tsx")):
            if ".test." in view.name or "__tests__" in view.parts:
                continue
            text = view.read_text(encoding="utf-8")
            for hit in native.finditer(text):
                line = text.count("\n", 0, hit.start()) + 1
                findings.append(f"{view.relative_to(SRC)}:{line}")
        self.assertEqual(len(findings), 0, "Native controls outside DS primitives: " + ", ".join(findings))

    def test_024_terminal_copy_runs_through_i18n(self):
        source = (SRC / "spaces/TerminalsSpace.tsx").read_text(encoding="utf-8")
        raw = re.findall(r'(?:>\s*|["`])(Colonnes|Redimensionner|Saisir une commande)(?=[<"` ])', source)
        self.assertEqual(raw, [])


if __name__ == "__main__":
    unittest.main()
