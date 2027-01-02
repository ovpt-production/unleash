"""M338-C. Functional SQL contracts using the product statements and SQLite in RAM."""
import os
from pathlib import Path
import sqlite3
import unittest

ROOT = Path(os.environ.get("M338_SOURCE_ROOT", "."))


def source(rel):
    return (ROOT / rel).read_text(encoding="utf-8")


def statement(body, start):
    # The reviewed Rust SQL literals have no escaped double quotes.
    pos = body.index('"' + start) + 1
    text = body[pos:body.index('"', pos)]
    if ";" in text:
        raise ValueError("Check statement boundary")
    return text.replace("\\\n", " ")


SCHEMA = source("crates/unleash-store/src/schema.sql")
BODY = source("crates/unleash-store/src/backup_requests.rs")
JOB = statement(BODY, "INSERT INTO backup_jobs ")
REQUEST = statement(BODY, "INSERT INTO backup_requests ")
CLAIM = statement(BODY, "UPDATE backup_requests SET state='claimed'")
START = statement(BODY, "UPDATE backup_requests SET state='executing'")
BLOCK = statement(BODY, "UPDATE backup_requests SET state='blocked'")
ABORT = statement(BODY, "UPDATE backup_jobs SET state='aborted'")


class Backups(unittest.TestCase):
    def setUp(self):
        self.db = sqlite3.connect(":memory:")
        self.addCleanup(self.db.close)
        # Keep the original data types, CHECK clauses and unique indexes.
        # External tables such as the object store are not part of this fixture.
        self.db.execute("PRAGMA foreign_keys=OFF")
        for name in ("backup_jobs", '"backup_requests"'):
            start = SCHEMA.index("CREATE TABLE " + name + " (")
            self.db.execute(SCHEMA[start:SCHEMA.index(";", start)])
        self.db.execute(JOB, ("b", "gen", "codex-m338-path", 100))
        self.db.execute(REQUEST, ("b", "r", "act", "a", "p", "gen", 1, 1, 1, "codex-m338-path", "fixture", 100))

    def claim(self, rev=1, key="b"):
        return self.db.execute(CLAIM, (key, 2, 2, 2, rev)).rowcount

    def start(self, rev=2, action="act"):
        return self.db.execute(START, ("b", "dispatch", "pin", action, rev)).rowcount

    def block(self, rev=2):
        return self.db.execute(BLOCK, ("b", "preflight_failed", rev)).rowcount

    def state(self):
        return self.db.execute("SELECT state,revision,dispatch_id,barrier_pin_id FROM backup_requests").fetchone()

    def test_stale_claim_and_start_cannot_consume_twice(self):
        self.assertEqual(self.claim(0), 0)
        self.assertEqual(self.claim(key="other"), 0)
        self.assertEqual(self.claim(), 1)
        self.assertEqual(self.claim(2), 0)
        self.assertEqual(self.start(1), 0)
        self.assertEqual(self.start(action="wrong"), 0)
        self.assertEqual(self.start(), 1)
        self.assertEqual(self.start(3), 0)
        self.assertEqual(self.block(3), 0)
        self.assertEqual(self.state(), ("executing", 3, "dispatch", "pin"))

    def test_block_has_exclusive_result_and_checked_generation(self):
        self.assertEqual(self.block(1), 0)
        self.assertEqual(self.claim(), 1)
        self.assertEqual(self.block(1), 0)
        self.assertEqual(self.block(), 1)
        self.assertEqual(self.start(3), 0)
        self.assertEqual(self.db.execute(ABORT, ("b", "earlier")).rowcount, 0)
        self.assertEqual(self.db.execute(ABORT, ("b", "gen")).rowcount, 1)
        self.assertEqual(self.db.execute(ABORT, ("b", "gen")).rowcount, 0)
        self.assertEqual(self.state(), ("blocked", 3, None, None))
        self.assertEqual(self.db.execute("SELECT state,revision FROM backup_jobs").fetchone(), ("aborted", 2))

    def test_rollback_restores_first_claim(self):
        self.db.commit()
        self.assertEqual(self.claim(), 1)
        self.db.rollback()
        self.assertEqual(self.state(), ("reserved", 1, None, None))
        self.assertEqual(self.claim(), 1)

    def test_incomplete_receipts_cannot_be_completed(self):
        self.claim()
        self.start()
        for d, j in ((None,None), ("ok",None), (None,"{}")):
            with self.assertRaises(sqlite3.IntegrityError):
                self.db.execute("UPDATE backup_requests SET state='completed',manifest_digest=?,manifest_json=?", (d,j))
            self.assertEqual(self.state()[0], "executing")
        self.db.execute("UPDATE backup_requests SET state='completed',manifest_digest='ok',manifest_json='{}'")
        self.assertEqual(self.state()[0], "completed")

    def test_missing_dispatch_and_barrier_and_unknown_states_are_rejected(self):
        for st, dispatch, barrier in (("bad",None,None), ("executing",None,"p"), ("executing","d",None)):
            with self.assertRaises(sqlite3.IntegrityError):
                self.db.execute("UPDATE backup_requests SET state=?,dispatch_id=?,barrier_pin_id=?", (st,dispatch,barrier))
        self.assertEqual(self.state(), ("reserved", 1, None, None))

    def test_strict_revision_boundaries(self):
        for field, rejected in (("revision", 0), ("policy_revision", -1), ("scope_revision", -1), ("daemon_epoch", -1)):
            with self.assertRaises(sqlite3.IntegrityError):
                self.db.execute("UPDATE backup_requests SET " + field + "=?", (rejected,))
            self.db.execute("UPDATE backup_requests SET " + field + "=?", (rejected+1,))
        with self.assertRaises(sqlite3.IntegrityError):
            self.db.execute("UPDATE backup_jobs SET revision=-1")
        self.db.execute("UPDATE backup_jobs SET revision=0")


    def test_dispatch_already_present_is_not_replaced(self):
        self.claim()
        self.db.execute("UPDATE backup_requests SET dispatch_id='prior'")
        self.assertEqual(self.start(), 0)
        self.assertEqual(self.block(), 0)
        self.assertEqual(self.state(), ("claimed",2,"prior",None))

    def test_job_contracts(self):
        for field in ("state","retention_tier"):
            with self.assertRaises(sqlite3.IntegrityError):
                self.db.execute("UPDATE backup_jobs SET "+field+"='not-implemented'")
        for tier in ("daily","weekly","manual"):
            self.db.execute("UPDATE backup_jobs SET retention_tier=?", (tier,))
        self.db.execute("UPDATE backup_requests SET block_reason='policy_changed'")
        with self.assertRaises(sqlite3.IntegrityError):
            self.db.execute("UPDATE backup_requests SET block_reason='not-implemented'")

if __name__ == "__main__":
    unittest.main()
