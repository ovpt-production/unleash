"""Quick Start workflow, with only the command/query boundary replaced.

Project, validation, execution, simulation and read operations are synthetic.
No binary is launched. The clock and input stream have no real wait or network.
"""
from contextlib import nullcontext, redirect_stdout, redirect_stderr
from pathlib import Path
from types import SimpleNamespace
import io
import json
import sys
import unittest
from unittest.mock import patch

sys.path.insert(0,str(Path(__file__).resolve().parents[1]/"tools/make"))
import demo
import test_quick
import unleash_ipc as ipc


class Clock:
    def __init__(self):
        self.now=0
    def sleep(self,delay):
        self.now+=delay
    def monotonic(self):
        return self.now


OTHER="10000000-0000-4000-8000-000000000999"
PROJECT="10000000-0000-4000-8000-000000000101"
MISSION="10000000-0000-4000-8000-000000000102"
SIMULATION="10000000-0000-4000-8000-000000000103"


class Local(ipc.UnleashCli):
    def __init__(self, clock):
        self.clock=clock
        self.calls=[]
        self.changes={}
        self.latency={}
        self.counter={}
        self.receipts={}
        self.backup=None

    def create_project(self,name):
        return PROJECT

    def assign_mission(self,pid):
        assert pid==PROJECT
        return MISSION,{"revision":1}

    def health(self):
        return {"status":"ok"}

    def status(self):
        return {}

    def command(self,name,uid,revision,body,**kw):
        assert kw["project_id"]==PROJECT
        self.calls.append((name,uid,body,revision))
        self.receipts[name]=uid
        return {"result_ref":"workflow_simulation:"+SIMULATION} if name=="SimulateWorkflow" else {}

    def run_json(self,*args):
        assert args[:3]==("backup","request","--backup-id")
        self.backup=args[-1]

    def query(self,name,scope,**kw):
        self.clock.sleep(self.latency.get(name,0))
        self.counter[name]=self.counter.get(name,0)+1
        if name=="GetWorkflowValidation":
            assert scope=={"validation_report_id":self.receipts["ValidateWorkflowDraft"]}
            data={"project_id":PROJECT,"validation_report_id":scope["validation_report_id"],
                  "draft_id":self.receipts["CreateWorkflowDraft"],"draft_revision":1,
                  "status":"valid","normalized_digest":"f"*64}
        elif name=="GetRun":
            assert scope=={"run_id":self.receipts["CreateRun"]}
            data={"run_id":scope["run_id"],"mission_id":MISSION,"state":"succeeded",
                  "for_each_cursors":[{"item_count":3,"next_index":3}]}
        elif name=="GetWorkflowSimulation":
            assert scope=={"simulation_id":SIMULATION}
            data={"simulation_id":SIMULATION,"project_id":PROJECT,
                  "draft_id":self.receipts["CreateWorkflowDraft"],
                  "validation_report_id":self.receipts["ValidateWorkflowDraft"],
                  "result_status":"completed","scenario_name":"smoke-dry-run","fixture_seed":42,
                  "max_paths":8,"explored_paths_count":1,"trace":{"steps":[{"id":"collect"}]}}
        elif name=="GetBackupManifest":
            assert scope=={"backup_id":self.backup}
            data={"state":"completed","backup_id":self.backup}
        else:
            raise AssertionError(f"unplanned request {name}")
        change=self.changes.get(name,{})
        if callable(change):
            return change(data,self.counter[name])
        data.update(change)
        return data


class Fixture(unittest.TestCase):
    def setUp(self):
        self.clock=Clock()
        self.cli=Local(self.clock)
        self.out=io.StringIO()
        for module in (demo,ipc,test_quick):
            self.enterContext(patch.object(module,"time",self.clock))
        for module in (demo,test_quick):
            self.enterContext(patch.object(module,"DaemonSession",lambda:nullcontext(self.cli)))
        self.enterContext(patch.object(test_quick,"resolve_socket_path",lambda:None))
        self.enterContext(patch.dict(test_quick.os.environ,{"WEB_PORT":"7432"},clear=True))
        self.enterContext(redirect_stdout(self.out))
        self.enterContext(redirect_stderr(self.out))

    def publish(self,level="complete",**options):
        wid,doc=demo.build_workflow_for_level(level)
        return self.cli.create_validate_publish_run_workflow(PROJECT,MISSION,{},doc,workflow_id=wid,**options)

    def simulate(self,**changes):
        self.cli.changes["GetWorkflowSimulation"]=changes
        return test_quick.main()


class Workflow(Fixture):
    def test_complete_supplies_three_and_orders_commands(self):
        self.assertEqual(demo.run_demo("complete",False),0)
        self.assertEqual([x[0] for x in self.cli.calls],
                         ["CreateWorkflowDraft","ValidateWorkflowDraft","PublishWorkflowVersion","CreateRun","StartRun"])
        doc=json.loads(self.cli.calls[0][2]["source"]["text"])
        loop,=[x for x in doc["body"]["steps"] if x["kind"]=="for_each"]
        self.assertEqual(loop["items"]["path"],"/input/lots")
        args=self.cli.calls[3][2]
        self.assertEqual(args["inputs"],{"lots":["lot-1","lot-2","lot-3"]})
        self.assertLessEqual(len(args["inputs"]["lots"]),loop["max_items"])
        self.assertEqual(args["mission_id"],MISSION)
        self.assertEqual(self.cli.calls[3][1],self.cli.calls[4][1])

    def test_case_and_whitespace(self):
        self.assertEqual(demo.run_demo("  C omplete ",False),2)
        self.assertEqual(self.cli.calls,[])
        self.assertEqual(demo.run_demo("  COMPLETE ",False),0)
        self.assertEqual(len(self.cli.calls[3][2]["inputs"]["lots"]),3)

    def test_optional_inputs_for_plain_levels(self):
        for level in ("simple","intermediate","complex"):
            with self.subTest(level=level):
                self.cli.calls.clear()
                self.assertEqual(demo.run_demo(level,False),0)
                self.assertNotIn("inputs",self.cli.calls[3][2])

    def test_direct_caller_derives_lots(self):
        run=self.publish()
        self.assertEqual(run["run_id"],run["run"]["run_id"])
        self.assertEqual(len(self.cli.calls[3][2]["inputs"]["lots"]),3)

    def test_direct_caller_explicit_empty_is_not_rewritten(self):
        self.publish(inputs={"lots":[]},wait_terminal=False)
        self.assertEqual(self.cli.calls[3][2]["inputs"],{"lots":[]})

    def test_direct_caller_custom_lots(self):
        items=["Février","Mars","Avril","Mai","Juin"]
        self.publish(inputs={"lots":items},wait_terminal=False)
        self.assertEqual(self.cli.calls[3][2]["inputs"],{"lots":items})

    def test_same_input_reused_with_two_sizes(self):
        # Both loops consume the same list. Reversing them cannot change its safe length.
        def loop(limit):
            return {"kind":"for_each","max_items":limit,"items":{"source":"path","path":"/input/labels"}}
        def items(x,y):
            return ipc._default_for_each_inputs({"body":{"steps":[loop(x),loop(y)]}})["labels"]
        self.assertEqual(len(items(5,1)),1)
        self.assertEqual(len(items(1,5)),1,"same source must fit the smaller max_items in either order")

    def test_list_defaults_independent_paths_and_nested_choice(self):
        def loop(field,n):
            return {"kind":"for_each","items":{"source":"path","path":"/input/"+field},"max_items":n}
        wf={"body":{"steps":[{"cases":[{"then":loop("lots",2)}],"otherwise":loop("noms",1)},
                            {"branches":[loop("autres",5)]}]}}
        data=ipc._default_for_each_inputs(wf)
        self.assertEqual({k:len(v) for k,v in data.items()},{"noms":1,"lots":2,"autres":3})

    def test_missing_loop_receipt_must_not_announce_success(self):
        def no_cursor(row,_):
            del row["for_each_cursors"]
            return row
        self.cli.changes["GetRun"]=no_cursor
        with self.assertRaises(RuntimeError):
            demo.run_demo("complete",False)

    def test_invalid_loop_shape(self):
        self.cli.changes["GetRun"]={"for_each_cursors":"unavailable"}
        with self.assertRaises(RuntimeError):
            demo.run_demo("complete",False)

    def test_empty_loop_receipt_is_rejected(self):
        self.cli.changes["GetRun"]={"for_each_cursors":[]}
        with self.assertRaises(RuntimeError):
            demo.run_demo("complete",False)

    def test_partial_loop_is_rejected(self):
        self.cli.changes["GetRun"]={"for_each_cursors":[{"item_count":3,"next_index":2}]}
        with self.assertRaises(RuntimeError):
            demo.run_demo("complete",False)

    def test_foreign_success_does_not_close_run(self):
        self.cli.changes["GetRun"]={"run_id":OTHER}
        with self.assertRaises(RuntimeError):
            demo.run_demo("complete",False)

    def test_failed_run_is_not_presented_as_success(self):
        self.cli.changes["GetRun"]={"state":"failed"}
        with self.assertRaises(RuntimeError):
            demo.run_demo("complete",False)
        self.assertNotIn("[OK]",self.out.getvalue())

    def test_still_running_times_out_D003(self):
        self.cli.changes["GetRun"]={"state":"running"}
        r=self.publish(timeout_s=0.25)
        self.assertTrue(r["timed_out"])
        self.assertEqual(r["run"]["state"],"running")
        self.assertEqual(self.cli.counter["GetRun"],2)

    def test_terminal_received_too_late_D003_boundary(self):
        self.cli.latency["GetRun"]=3
        r=self.publish(timeout_s=1)
        self.assertTrue(r["timed_out"],"a 3 second GetRun overran the 1 second terminal deadline")

    def test_nonblocking_does_not_poll(self):
        r=self.publish(wait_terminal=False,timeout_s=0)
        self.assertFalse(r["timed_out"])
        self.assertEqual(r["run"],{})
        self.assertNotIn("GetRun",self.cli.counter)

    def test_false_valid_and_true_status_D002(self):
        self.cli.changes["GetWorkflowValidation"]={"valid":False}
        with self.assertRaises(RuntimeError):
            self.publish()
        self.assertNotIn("PublishWorkflowVersion",self.cli.receipts)

    def test_true_valid_and_false_status_D002(self):
        self.cli.changes["GetWorkflowValidation"]={"status":"invalid","valid":True}
        with self.assertRaises(RuntimeError):
            self.publish()
        self.assertNotIn("PublishWorkflowVersion",self.cli.receipts)

    def test_validation_from_another_draft(self):
        self.cli.changes["GetWorkflowValidation"]={"draft_id":OTHER}
        with self.assertRaises(RuntimeError):
            self.publish()

    def test_validation_from_another_revision(self):
        self.cli.changes["GetWorkflowValidation"]={"draft_revision":2}
        with self.assertRaises(RuntimeError):
            self.publish()

    def test_validation_from_another_report(self):
        self.cli.changes["GetWorkflowValidation"]={"validation_report_id":OTHER}
        with self.assertRaises(RuntimeError):
            self.publish()


class Smoke(Fixture):
    def test_nominal(self):
        self.assertEqual(self.simulate(),0)
        self.assertIn("[OK]",self.out.getvalue())
        self.assertEqual(self.cli.counter["GetBackupManifest"],1)
        self.assertEqual(self.cli.calls[2][2]["draft_id"],self.cli.calls[0][1])

    def test_failed_simulation(self):
        with self.assertRaises(RuntimeError):
            self.simulate(result_status="failed")
        self.assertIsNone(self.cli.backup)

    def test_zero_paths(self):
        with self.assertRaises(RuntimeError):
            self.simulate(explored_paths_count=0)

    def test_no_trace(self):
        with self.assertRaises(RuntimeError):
            self.simulate(trace={})

    def test_wrong_simulation_id(self):
        with self.assertRaises(RuntimeError):
            self.simulate(simulation_id=OTHER)

    def test_wrong_project_id(self):
        with self.assertRaises(RuntimeError):
            self.simulate(project_id=OTHER)

    def test_wrong_draft_id(self):
        with self.assertRaises(RuntimeError):
            self.simulate(draft_id=OTHER)

    def test_wrong_validation_id(self):
        with self.assertRaises(RuntimeError):
            self.simulate(validation_report_id=OTHER)

    def test_wrong_scenario(self):
        with self.assertRaises(RuntimeError):
            self.simulate(scenario_name="another-scenario")

    def test_invalid_boolean_path_count(self):
        with self.assertRaises(RuntimeError):
            self.simulate(explored_paths_count=True)

    def test_more_paths_than_the_documented_bound(self):
        with self.assertRaises(RuntimeError):
            self.simulate(explored_paths_count=9)

    def test_steps_is_a_string(self):
        with self.assertRaises(RuntimeError):
            self.simulate(trace={"steps":"no steps"})

    def test_steps_is_an_empty_object_in_a_list(self):
        with self.assertRaises(RuntimeError):
            self.simulate(trace={"steps":[{}]})

    def test_correct_delayed_result(self):
        self.cli.changes["GetBackupManifest"]=lambda x,n:{**x,"state":"completed" if n==3 else "waiting"}
        self.assertEqual(self.simulate(),0)
        self.assertEqual(self.cli.counter["GetBackupManifest"],3)
        self.assertAlmostEqual(self.clock.now,0.2)

    def test_ongoing_at_deadline(self):
        self.cli.changes["GetBackupManifest"]={"state":"waiting"}
        with self.assertRaises(RuntimeError):
            self.simulate()
        self.assertEqual(self.cli.counter["GetBackupManifest"],40)
        self.assertNotIn("[OK]",self.out.getvalue())

    def test_expired_threshold_must_not_print_success(self):
        self.cli.latency["GetWorkflowSimulation"]=30
        with self.assertRaises(RuntimeError):
            self.simulate()
        self.assertNotIn("[OK] test-quick",self.out.getvalue(),
                         "the caller receives failure while the preceding line claims success")

    def test_below_threshold_does_not_round_to_30(self):
        self.cli.latency["GetWorkflowSimulation"]=29.999
        self.assertEqual(self.simulate(),0)
        self.assertNotIn("30.00s (< 30s)",self.out.getvalue())


class Wait(Fixture):
    def lines(self,records):
        return SimpleNamespace(stdout=io.BytesIO(b"".join(records)),poll=lambda:None)

    def test_skip_progress_D004(self):
        record={"socket_path":"example.sock","authority_generation":"test"}
        data=self.lines([b'{"phase":"boot"}\n',b'{"socket_path":""}\n',b'pending\n',json.dumps(record).encode()+b"\n"])
        self.assertEqual(ipc._wait_ready_json(data,1),record)

    def test_invalid_lines_timeout_D004(self):
        data=self.lines([b'{"phase":"boot"}\n',b'{"x"}\n'])
        with self.assertRaises(TimeoutError):
            ipc._wait_ready_json(data,0.12)

    def test_ready_after_deadline_is_not_accepted(self):
        record=b'{"socket_path":"example.sock","authority_generation":"test"}\n'
        def late_read():
            self.clock.sleep(3)
            return record
        proc=SimpleNamespace(stdout=SimpleNamespace(readline=late_read),poll=lambda:None)
        with self.assertRaises(TimeoutError):
            ipc._wait_ready_json(proc,1)


if __name__=="__main__":
    unittest.main(verbosity=2)

