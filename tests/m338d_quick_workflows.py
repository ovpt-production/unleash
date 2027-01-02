"""First-run workflow tests with actual CLI, SQLite and an ephemeral local daemon."""
import contextlib
import io
from pathlib import Path
import sys
import unittest

sys.path.insert(0,str(Path(__file__).resolve().parents[1]/"tools"/"make"))
from demo import build_workflow_for_level
from unleash_ipc import DaemonSession


class FirstWorkflow(unittest.TestCase):
    def execute(self,level,items=None):
        key,doc=build_workflow_for_level(level)
        self.assertEqual(doc["budget"]["max_llm_calls"],0)
        self.assertEqual(doc["budget"]["max_cost_microusd"],0)
        session=DaemonSession(force_ephemeral=True)
        stage="boot"
        try:
            with session as app, contextlib.redirect_stdout(io.StringIO()):
                stage="project"
                project=app.create_project("codex-m338-offline")
                stage="mission"
                mission,scope=app.assign_mission(project)
                stage="publish_and_run"
                reply=app.create_validate_publish_run_workflow(
                    project,mission,scope,doc,workflow_id=key,reason="make demo ("+level+")",
                    timeout_s=55,inputs=None if items is None else {"lots":items},
                )
                stage="readback"
                run=app.query("GetRun",{"run_id":reply["run_id"]},project_id=project)
                self.assertEqual(run["run_id"],reply["run_id"])
                self.assertEqual(run["mission_id"],mission)
                self.assertEqual(run["project_id"],project)
                self.assertEqual(run["state"],reply["run"]["state"])
                self.assertEqual(run["purpose"],"operational")
                self.assertEqual(run["steps_coverage"]["status"],"complete")
                self.assertEqual(run["state"],"succeeded")
                actions=run.get("replay_actions",[])
                self.assertEqual(len(actions), run["replay_actions_total"])
                self.assertFalse(run.get("replay_actions_truncated",False))
                self.assertEqual(len(set(x["action_id"] for x in actions)),len(actions))
                controls=[x["definition_node_id"] for x in run["steps"] if x["state"]=="succeeded"]
                self.assertIn("seq_root",controls)
                print("Observed",level,len(actions),"actions",sorted({x["state"] for x in actions}),file=sys.stderr)
                return run
        except AssertionError:
            raise
        except Exception as exc:
            op=next((x for x in ("CreateRun","StartRun","PublishWorkflowVersion","ValidateWorkflowDraft","CreateWorkflowDraft","GetWorkflowValidation") if x in str(exc)),"unspecified")
            print("Observed failure at",level,op,file=sys.stderr)
            self.fail(f"{level} interrupted at {stage}/{op} ({type(exc).__name__})")
        finally:
            if session.data_root is not None:
                self.assertFalse(session.data_root.exists(),"temporary application data not removed")

    def leaves(self,run):
        actions=run["replay_actions"]
        self.assertTrue(all(x["state"]=="observed_success" for x in actions))
        return [s.get("definition_node_id") for s in actions]

    def test_linear(self):
        actions=self.leaves(self.execute("simple"))
        self.assertCountEqual(actions,["collect","summarize","verify"])

    def test_choice(self):
        actions=self.leaves(self.execute("intermediate"))
        self.assertIn("ingest",actions)
        self.assertIn("seal",actions)
        self.assertEqual(sum(actions.count(node) for node in ("audit_deep","standard_check")),1)

    def test_demonstrated_for_each_visits_items(self):
        state=self.execute("complete")
        self.assertGreater(self.leaves(state).count("process_item"),0)

    def check_batch(self,n):
        state=self.execute("complete",["entry-"+str(i) for i in range(n)])
        cursor=state["for_each_cursors"]
        self.assertEqual(len(cursor),1)
        self.assertEqual((cursor[0]["item_count"],cursor[0]["next_index"]),(n,n))
        self.assertEqual(self.leaves(state).count("process_item"),n)

    def test_for_each_supplied_one(self):
        self.check_batch(1)

    def test_for_each_supplied_three(self):
        self.check_batch(3)

    def test_for_each_supplied_maximum(self):
        self.check_batch(5)

    def test_multi_domain(self):
        snapshot=self.execute("complex")
        actions=self.leaves(snapshot)
        self.assertEqual(actions.count("preflight"),1)
        for k in ("finops_collect","finops_check","ops_health","ops_backup"):
            self.assertEqual(actions.count(k),1)
        self.assertEqual(sum(actions.count(n) for n in ("escalate_high","standard_publish")),1)


if __name__=="__main__":
    unittest.main(verbosity=2)
