"""Independent branch controls for the local demo scripts.

All I/O seams are in-memory values. No fallback transport is permitted.
"""
from pathlib import Path
from contextlib import redirect_stdout, redirect_stderr, nullcontext
import io
import json
import sys
import types
import unittest
from unittest.mock import patch, Mock

sys.path.insert(0,str(Path(__file__).resolve().parents[1]/"tools/make"))
import demo
import test_quick
import unleash_ipc as ipc


class Branches(unittest.TestCase):
    def setUp(self):
        self.stream=io.StringIO()
        self.enterContext(redirect_stdout(self.stream))
        self.enterContext(redirect_stderr(self.stream))
        self.cli=ipc.UnleashCli(Path("inert"),Path("inert"))
        self.cli.command=Mock(return_value={})
        self.cli.query=Mock(return_value={"status":"valid","normalized_digest":"f"*64})
        self.cli.health=Mock(return_value={"status":"ok"})
        self.cli.status=Mock(return_value={})
        self.cli.create_project=Mock(return_value="local")
        self.cli.assign_mission=Mock(return_value=("mission",{}))
        self.cli.run_json=Mock(side_effect=AssertionError("unexpected external operation"))
        self.enterContext(patch.object(demo,"DaemonSession",lambda:nullcontext(self.cli)))
        self.enterContext(patch.object(test_quick,"DaemonSession",lambda:nullcontext(self.cli)))
        self.enterContext(patch.object(test_quick,"resolve_socket_path",lambda:None))
        self.enterContext(patch.dict(test_quick.os.environ,{"WEB_PORT":"7432"},clear=True))

    def test_all_declared_levels_honor_explicit_names(self):
        for level in ("simple","intermediate","complete","complex"):
            with self.subTest(level=level):
                name="proj_2027_"+level
                k,w=demo.build_workflow_for_level(level,name)
                self.assertEqual((k,w["workflow_id"]),(name,name))
                self.assertEqual(w["budget"]["max_llm_calls"],0)

    def test_terminal_delay_propagates_to_demo(self):
        self.cli.query.side_effect=[{"status":"valid","normalized_digest":"e"*64},{"state":"running"}]
        times=Mock(side_effect=[0,0,1,35])
        clock=types.SimpleNamespace(monotonic=times,sleep=Mock())
        with patch.object(ipc,"time",clock),patch.object(demo,"time",clock):
            with self.assertRaisesRegex(RuntimeError,"expiré"):
                demo.run_demo("simple",False)
        self.assertNotIn("[OK]",self.stream.getvalue())

    def test_no_numeric_iteration_with_unknown_cursor(self):
        self.cli.query.side_effect=[{"status":"valid","normalized_digest":"e"*64},
                                    {"state":"succeeded","for_each_cursors":[None,{"item_count":1,"next_index":3}]}]
        with self.assertRaisesRegex(RuntimeError,"incomplètes"):
            demo.run_demo("complete",False)

    def test_generate_missing_definition_id(self):
        _,doc=demo.build_workflow_for_level("simple")
        del doc["workflow_id"]
        result=self.cli.create_validate_publish_run_workflow("local","mission",{},doc,wait_terminal=False)
        self.assertTrue(result["workflow_id"].startswith("wf-"))
        args=self.cli.command.call_args_list
        self.assertEqual(json.loads(args[0].args[3]["source"]["text"])["workflow_id"],result["workflow_id"])
        self.assertEqual(args[2].args[3]["workflow_id"],args[3].args[3]["source"]["id"])
        self.assertNotIn("workflow_id",doc)

    def test_use_original_definition_id(self):
        old,doc=demo.build_workflow_for_level("simple")
        result=self.cli.create_validate_publish_run_workflow("local","mission",{},doc,wait_terminal=False)
        self.assertEqual(old,result["workflow_id"])
        self.assertEqual(old,self.cli.command.call_args_list[2].args[3]["workflow_id"])

    def test_set_new_definition_id_without_mutating_original(self):
        old,doc=demo.build_workflow_for_level("simple")
        new="nouveau"
        row=self.cli.create_validate_publish_run_workflow("local","mission",{},doc,workflow_id=new,wait_terminal=False)
        self.assertEqual(doc["workflow_id"],old)
        self.assertEqual(row["workflow_id"],new)
        self.assertEqual(json.loads(self.cli.command.call_args_list[0].args[3]["source"]["text"])["workflow_id"],new)

    def test_plain_workflow_has_no_implicit_input(self):
        for wf in [None,False,{},{"body":[]},{"body":{"steps":[None,0]}},
                   {"body":{"kind":"for_each","items":[]}},
                   {"body":{"kind":"for_each","items":{"source":"literal","value":[1]}}},
                   {"body":{"kind":"for_each","items":{"source":"path","path":None}}},
                   {"body":{"kind":"for_each","items":{"source":"path","path":"/results/header"}}},
                   {"body":{"kind":"for_each","items":{"source":"path","path":"/input/"}}},
                   {"body":{"kind":"for_each","items":{"source":"path","path":"/input/page/items"}}}]:
            with self.subTest(wf=wf):
                self.assertIsNone(ipc._default_for_each_inputs(wf))

    def test_loop_uses_default_number_for_missing_or_invalid_size(self):
        base={"kind":"for_each","items":{"source":"path","path":"/input/labels"}}
        for size in [None,0,-1,"5",1,2,3,4,500]:
            with self.subTest(size=size):
                loop={**base,"max_items":size}
                expected=size if size in (1,2) else 3
                self.assertEqual(len(ipc._default_for_each_inputs({"body":loop})["labels"]),expected)

    def test_fallback_branch_discovered_after_empty_and_absent_cases(self):
        fallback={"kind":"for_each","items":{"source":"path","path":"/input/labels"},"max_items":1}
        doc={"body":{"kind":"choice","cases":[{},False,{"then":"absent"}],"otherwise":fallback}}
        self.assertEqual(ipc._default_for_each_inputs(doc),{"labels":["lot-1"]})

    def test_contradictory_status_is_rejected_by_quick(self):
        self.cli.query.return_value={"status":"valid","valid":False}
        with self.assertRaisesRegex(RuntimeError,"Validation"):
            test_quick.main()
        self.assertEqual(self.cli.command.call_count,2)

    def test_invalid_validation_shapes(self):
        for doc in (None,[],False,{},{"status":None},{"status":None,"valid":None},{"valid":1},
                    {"status":"invalid"},{"valid":False},{"valid":None}):
            with self.subTest(doc=doc):
                self.assertFalse(ipc._is_validation_report_valid(doc))

    def test_validation_evidence_forms(self):
        for doc in ({"status":"valid"},{"valid":True},{"status":"valid","valid":True},
                    {"status":"valid","valid":None},{"status":None,"valid":True}):
            with self.subTest(doc=doc):
                self.assertTrue(ipc._is_validation_report_valid(doc))

    def test_simulation_without_reference_stops(self):
        for rcpt in ({},{"result_ref":""},{"result_ref":"workflow_simulation:"}):
            with self.subTest(rcpt=rcpt):
                self.cli.command.reset_mock()
                self.cli.command.return_value=rcpt
                with self.assertRaisesRegex(RuntimeError,"aucun simulation_id"):
                    test_quick.main()
                self.assertEqual(self.cli.command.call_count,3)
                self.cli.run_json.assert_not_called()

    def test_non_numeric_path_count_stops(self):
        self.cli.command.return_value={"result_ref":"sim42"}
        self.cli.query.side_effect=[{"valid":True},{"result_status":"completed","explored_paths_count":"1","trace":{"steps":[{}]}}]
        with self.assertRaisesRegex(RuntimeError,"simulation invalide"):
            test_quick.main()
        self.assertEqual(self.cli.query.call_args.args[1],{"simulation_id":"sim42"})

    def test_missing_trace_stops(self):
        self.cli.command.return_value={"result_ref":"simulation:sim42"}
        self.cli.query.side_effect=[{"valid":True},{"result_status":"completed","explored_paths_count":1}]
        with self.assertRaisesRegex(RuntimeError,"trace de simulation"):
            test_quick.main()
        self.cli.run_json.assert_not_called()

    def test_empty_manifest_times_out(self):
        self.cli.command.return_value={"result_ref":"simulation:sim42"}
        self.cli.run_json.side_effect=None
        self.cli.query.side_effect=[{"valid":True},{"result_status":"completed","explored_paths_count":1,
                                    "trace":{"steps":[{"id":"collect"}]}}]+[{}]*40
        clock=types.SimpleNamespace(monotonic=lambda:0,sleep=Mock())
        with patch.object(test_quick,"time",clock):
            with self.assertRaisesRegex(RuntimeError,"Sauvegarde non terminée"):
                test_quick.main()
        self.assertEqual(clock.sleep.call_count,40)

    def test_early_exit_with_or_without_diagnostic(self):
        for err in (io.BytesIO(b"interrupted"),None):
            with self.subTest(has_message=bool(err)):
                proc=types.SimpleNamespace(stdout=io.BytesIO(b"\n"),stderr=err,poll=lambda:2,returncode=2)
                with self.assertRaises(RuntimeError) as failure:
                    ipc._wait_ready_json(proc,1)
                self.assertIn("(2)",str(failure.exception))
                self.assertEqual("interrupted" in str(failure.exception),bool(err))

    def test_no_input_expires_without_a_last_line(self):
        proc=types.SimpleNamespace(stdout=io.BytesIO(),poll=lambda:None)
        with self.assertRaises(TimeoutError) as failure:
            ipc._wait_ready_json(proc,0)
        self.assertNotIn("dernière ligne",str(failure.exception))


    def test_partial_readiness_records(self):
        for record in [None,False,[],{"socket_path":"example.sock","authority_generation":22}]:
            with self.subTest(record=record):
                self.assertFalse(ipc._is_ready_record(record))

    def test_unavailable_output_fails_before_wait(self):
        proc=types.SimpleNamespace(stdout=None,poll=Mock())
        with self.assertRaises(AssertionError):
            ipc._wait_ready_json(proc,1)
        proc.poll.assert_not_called()

    def test_full_workflow_delegates_after_success_only(self):
        self.cli.query.side_effect=[{"status":"valid","normalized_digest":"f"*64},{"state":"succeeded"}]
        with patch.object(demo,"_try_optional_live_llm",autospec=True) as boundary:
            self.assertEqual(demo.run_demo("simple",True),0)
            boundary.assert_called_once_with(self.cli,"local")
        self.cli.run_json.assert_not_called()

    def test_full_workflow_never_delegates_after_failure(self):
        self.cli.query.side_effect=[{"status":"valid","normalized_digest":"f"*64},{"state":"failed"}]
        with patch.object(demo,"_try_optional_live_llm",autospec=True) as boundary:
            with self.assertRaises(RuntimeError):
                demo.run_demo("simple",True)
            boundary.assert_not_called()
        self.cli.run_json.assert_not_called()


if __name__=="__main__":
    unittest.main(verbosity=2)

