"""M338-UNL-D031. Compare both GetWorkflowValidation forms with one local daemon."""
import json
from pathlib import Path
import sys
import unittest
import uuid

sys.path.insert(0,str(Path(__file__).resolve().parents[1]/"tools"/"make"))
from demo import build_workflow_for_level
from unleash_ipc import DaemonSession

class FastPublication(unittest.TestCase):
    def read_report(self,form):
        session=DaemonSession(force_ephemeral=True)
        try:
            with session as app:
                p=app.create_project("codex-m338-publication")
                _,workflow=build_workflow_for_level("simple")
                draft=str(uuid.uuid4())
                val=str(uuid.uuid4())
                app.command("CreateWorkflowDraft",draft,0,{"source":{"kind":"text","text":json.dumps(workflow,ensure_ascii=False)}},project_id=p)
                reply=app.command("ValidateWorkflowDraft",val,0,{"draft_id":draft,"draft_revision":1,"catalogue_snapshot_ref":None},project_id=p)
                result=reply["result_ref"]
                self.assertEqual(result,"workflow-validation:"+val)
                keys={"manual":result.split(":",1)[1],"id":val,"quick":result}
                payload={"validation_report_id":keys[form]}
                try:
                    record=app.query("GetWorkflowValidation",payload,project_id=p)
                except RuntimeError:
                    record={}
                status=record.get("status")
                digest=bool(record.get("normalized_digest"))
                print("Observed",form,"prefix confirmed",True,"status",status,"digest available",digest,file=sys.stderr)
                self.assertEqual((status,digest),("valid",True))
        finally:
            if session.data_root is not None:
                self.assertFalse(session.data_root.exists())

    def test_receipt_suffix_used_in_manual_form(self):
        self.read_report("manual")

    def test_original_id_used_by_cli(self):
        self.read_report("id")

    def test_whole_reference_used_for_quick_release(self):
        self.read_report("quick")

if __name__=="__main__":
    unittest.main(verbosity=2)
