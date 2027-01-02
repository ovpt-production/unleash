"""M338-UNL-D042. Same project and aggregate, new local SQLite database. No Web session."""
from pathlib import Path
import json
import sqlite3
import sys
import unittest
import uuid

sys.path.insert(0,str(Path(__file__).resolve().parents[1]/"tools"/"make"))
from unleash_ipc import DaemonSession

NAME="Papeterie été"

def readback(folder,pid):
    rows=[]
    for f in folder.rglob("*"):
        if not f.is_file() or f.name.endswith(("-wal","-shm")):
            continue
        with f.open("rb") as h:
            if h.read(16)!=b"SQLite format 3\x00":
                continue
        with sqlite3.connect(f.as_uri()+"?mode=ro",uri=True) as db:
            if db.execute("SELECT 1 FROM sqlite_schema WHERE name='projects' AND type='table'").fetchone():
                rows+=db.execute("SELECT name FROM projects WHERE project_id=?",(pid,)).fetchall()
    return rows

class InlineCreation(unittest.TestCase):
    def exercise(self,fields):
        session=DaemonSession(force_ephemeral=True)
        try:
            with session as app:
                pid=str(uuid.uuid4())
                payload={"name":NAME}
                if "weight" in fields:payload["weight"]=1
                if "project_id" in fields:payload["project_id"]=pid
                if "description" in fields:payload["description"]=""
                self.assertEqual(readback(session.data_root,pid),[])
                result="returned"
                try:
                    app.command("CreateProject",pid,0,payload,project_id=pid)
                except RuntimeError as err:
                    result="invalid payload" if "Payload CreateProject invalide" in str(err) else "command refused"
                projects=app.run_json("project","list")
                seen=pid in json.dumps(projects)
                rows=readback(session.data_root,pid)
                print("Observed",result,"CLI listed",seen,"SQLite rows",len(rows),file=sys.stderr)
                self.assertEqual((result,seen,rows),("returned",True,[(NAME,)]))
        finally:
            if session.data_root is not None:
                self.assertFalse(session.data_root.exists())

    def test_classic(self):
        self.exercise(("weight",))

    def test_minimal(self):
        self.exercise(())

    def test_inline_payload(self):
        self.exercise(("project_id","description"))

    def test_repeated_project_alone(self):
        self.exercise(("project_id",))

    def test_empty_description_alone(self):
        self.exercise(("description",))

if __name__=="__main__":
    unittest.main(verbosity=2)
