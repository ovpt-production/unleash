"""Preserve indentation when rendering a release from simulated Git records."""
import importlib.util
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch


path = Path(__file__).with_name("render_release_notes.py")
spec = importlib.util.spec_from_file_location("local_release", path)
notes = importlib.util.module_from_spec(spec)
spec.loader.exec_module(notes)


class BodyIndentation(unittest.TestCase):
    def read_note(self, records):
        target, previous = "a" * 40, "b" * 40
        raw = "".join(
            f"{revision}\0{subject}\0{body}\0" for revision, subject, body in records
        ).encode("utf-8")
        with tempfile.TemporaryDirectory() as work:
            folder = Path(work)
            config = folder / "release.json"
            config.write_text('{"schema":"ovpt.release.v1","slug":"demo"}', encoding="utf-8")
            output = folder / "notes.md"
            receipt = folder / "receipt.json"
            args = ["render_release_notes.py", "--manifest", str(config), "--repo-dir", work,
                    "--tag", "v26.12.26.1", "--previous-tag", "v26.12.26.0",
                    "--commit-sha", target, "--released-at", "2026-12-26T14:00:00Z",
                    "--out-md", str(output), "--out-json", str(receipt)]

            def history(argv, **kwargs):
                self.assertEqual(argv[0], "git")
                if argv[1] == "rev-parse":
                    value = "false" if "--is-shallow-repository" in argv else target
                elif argv[1] == "log" and "--no-walk" in argv:
                    value = previous
                elif argv[1] == "log":
                    self.assertIn("-z", argv)
                    self.assertIn("--format=%H%x00%s%x00%b", argv)
                    self.assertIn(previous + ".." + target, argv)
                    value = raw
                elif argv[1] == "rev-list":
                    value = str(len(records))
                else:
                    self.fail(f"unexpected request: {argv!r}")
                return subprocess.CompletedProcess(argv, 0, value, b"" if isinstance(value, bytes) else "")

            with patch.object(sys, "argv", args), patch.object(subprocess, "run", side_effect=history):
                self.assertEqual(notes.main(), 0)
            info = json.loads(receipt.read_text(encoding="utf-8"))
            self.assertEqual((info["tag"], info["previous_tag"], info["commit_sha"]),
                             ("v26.12.26.1", "v26.12.26.0", target))
            return output.read_text(encoding="utf-8")

    def check_body(self, body, expected):
        md = self.read_note([("a" * 40, "docs: exemple de migration", body)])
        self.assertIn("exemple de migration", md)
        self.assertEqual("### Breaking Changes\n" in md, expected, "indentation changed the release note")

    def test_indented_first_example_cannot_create_a_breaking_change(self):
        for space in ("    ", "\t"):
            for marker in ("BREAKING CHANGE", "BREAKING-CHANGE"):
                with self.subTest(space=repr(space), marker=marker):
                    self.check_body(f"{space}{marker}: option à retirer\n", False)

    def test_indented_fence_cannot_hide_a_later_announcement(self):
        for space in ("    ", "\t"):
            for fence in ("~~~", chr(96) * 3):
                with self.subTest(space=repr(space), fence=fence):
                    self.check_body(f"{space}{fence}texte\n\nBREAKING-CHANGE: option retirée\n", True)

    def test_regular_announcements_and_fenced_examples_are_unchanged(self):
        for body, expected in [
            ("BREAKING CHANGE: option retirée\n", True),
            ("Précisions\n\n    BREAKING CHANGE: exemple", False),
            ("~~~texte\nBREAKING CHANGE: exemple\n~~~", False),
            ("~~~\nexemple\n~~~\n\nBREAKING-CHANGE: mise à jour", True),
            ("", False),
        ]:
            with self.subTest(body=body):
                self.check_body(body, expected)

    def test_only_the_actual_change_is_present_in_the_breaking_section(self):
        md = self.read_note([
            ("a" * 40, "docs: exemple dans le guide", "    BREAKING CHANGE: ancien exemple\n"),
            ("c" * 40, "feat!: nouvelle règle", ""),
        ])
        section = md.split("### Breaking Changes\n", 1)[1].split("\n\n", 1)[0]
        self.assertIn("nouvelle règle", section)
        self.assertNotIn("exemple dans le guide", section, "indentation changed the release note")
        self.assertIn("exemple dans le guide", md)


if __name__ == "__main__":
    unittest.main()
