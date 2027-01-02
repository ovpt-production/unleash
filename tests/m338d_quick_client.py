"""Quick Start scenarios. Exercise production builders and command shaping without a daemon."""
from __future__ import annotations

import contextlib
import io
from pathlib import Path
import sys
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'tools' / 'make'))
import demo
import unleash_ipc


class Commands(unleash_ipc.UnleashCli):
    def __init__(self):
        self.sent = []

    def create_project(self, name):
        return "project"

    def assign_mission(self, project_id):
        return "mission", {"kind": "project", "revision": 1}

    def command(self, op, aggregate_id, expected_revision, payload=None, project_id=None, **kw):
        self.sent.append((op, aggregate_id, expected_revision, payload, project_id))
        return {"result_ref": op}

    def query(self, op, payload, project_id=None):
        if op == 'GetWorkflowValidation':
            return {"status": "valid", "normalized_digest": "synthetic"}
        if op == 'GetRun':
            return {
                "state": "succeeded",
                "run_id": payload["run_id"],
                "for_each_cursors": [{"item_count": 3, "next_index": 3}],
            }
        raise AssertionError(f'unexpected query {op}')


class QuickContract(unittest.TestCase):
    def dispatched(self, level):
        cli = Commands()
        with patch.object(demo, 'DaemonSession', return_value=contextlib.nullcontext(cli)):
            with contextlib.redirect_stdout(io.StringIO()):
                self.assertEqual(demo.run_demo(level, full_demo=False), 0)
        self.assertEqual([x[0] for x in cli.sent], [
            "CreateWorkflowDraft", "ValidateWorkflowDraft", "PublishWorkflowVersion",
            "CreateRun", "StartRun",
        ])
        self.assertTrue(all(c[4]=='project' for c in cli.sent))
        self.assertEqual(cli.sent[-1][1],cli.sent[-2][1])
        return cli.sent[-2][3]

    def test_linear_run_references_the_published_version(self):
        payload = self.dispatched("simple")
        self.assertEqual(payload["source"]["version"], 1)
        self.assertEqual(payload["source"]["digest"], "synthetic")
        self.assertEqual(payload["mission_id"], "mission")

    def test_unknown_level_has_no_effect(self):
        with patch.object(demo,'DaemonSession') as opened, contextlib.redirect_stderr(io.StringIO()):
            self.assertEqual(demo.run_demo("inconnu",full_demo=False),2)
            opened.assert_not_called()

    def test_manual_run_can_pass_the_three_items_unchanged(self):
        cli=Commands()
        key,doc=demo.build_workflow_for_level("complete")
        fixture={"lots":["A","B","C"]}
        cli.create_validate_publish_run_workflow("project","mission",{},doc,workflow_id=key,inputs=fixture)
        self.assertEqual(cli.sent[-2][3]["inputs"],fixture)

    def test_documented_complete_mode_supplies_its_iteration_source(self):
        _,doc=demo.build_workflow_for_level("complete")
        loop=next(node for node in doc["body"]["steps"] if node["kind"]=="for_each")
        self.assertEqual(loop["items"],{"source":"path","path":"/input/lots"})
        request=self.dispatched("complete")
        self.assertIn("lots",request.get("inputs",{}),"complete selects /input/lots without passing lots to CreateRun")
        lots=request["inputs"]["lots"]
        self.assertIsInstance(lots,list)
        self.assertGreater(len(lots),0)
        self.assertLessEqual(len(lots),loop["max_items"])


if __name__ == "__main__":
    unittest.main(verbosity=2)
