# SPDX-License-Identifier: Apache-2.0
"""M338 F. End-to-end local CLI / ephemeral daemon / SQLite. No model or remote.
Run against the four locally compiled binaries, with BIN_DIR and a short TMPDIR.
Only the private Unix socket created by the test is used.
"""
from pathlib import Path
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
import json
import os
import re
import sqlite3
import sys
import tempfile
import threading
import unittest
import uuid

sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'tools'/'make'))
from unleash_ipc import DaemonSession


def uid():
    return str(uuid.uuid4())


class Local(unittest.TestCase):
    def setUp(self):
        self.session=DaemonSession(force_ephemeral=True)
        self.client=self.enterContext(self.session)
        self.assertTrue(self.session.data_root.is_dir())
        self.assertEqual(self.session.data_root.parent,self.client.socket_path.parent.parent)
        self.scope=tempfile.TemporaryDirectory(prefix='moteur-')
        self.folder=Path(self.enterContext(self.scope))
        self.assertFalse(any(os.environ.get(k) for k in ('UNLEASH_SOCKET_PATH','SOCKET_PATH')))

    def tearDown(self):
        process=self.session._ephemeral.proc
        self.doCleanups()
        self.assertIsNotNone(process.poll())
        self.assertFalse(self.session.data_root.exists())
        self.assertFalse(self.folder.exists())

    def observe(self,summary):
        print('OBS '+self._testMethodName+' '+summary,flush=True)

    def q(self,op,payload=None,project=None):
        return self.client.query(op,payload or {},project)

    def c(self,op,target,revision,payload,project,command_id=None):
        if not command_id:
            return self.client.command(op,target,revision,payload,project)
        with tempfile.NamedTemporaryFile('w',suffix='.json') as f:
            json.dump(payload,f,ensure_ascii=False)
            f.flush()
            return self.client.run_json('op','command',op,'--aggregate',target,
                '--expected-revision',str(revision),'--project',project,'--payload','@'+f.name,
                '--command-id',command_id,'--authority-generation',self.client.authority_generation())['receipt']

    def code(self,call):
        try:
            return None,call()
        except RuntimeError as err:
            # Restrict diagnostic output to protocol error classes.
            for code in ('InvalidArgument','RevisionConflict','IdempotencyConflict','NotFoundOrHidden',
                         'ContractViolation','ResourceBusy','InternalFailure','BudgetExceeded'):
                if re.search(r'\b'+code+r'\b',str(err)):
                    return code,None
            self.fail('unexpected CLI failure outside the tested error classes')

    def check_refused(self,call,*allowed):
        actual,_=self.code(call)
        self.assertIn(actual,allowed)
        return actual

    def receipt(self,command_id):
        return self.client.run_json('op','receipt',command_id)['result']['receipt']

    def events(self,project,target,event):
        return self.q('SearchEvents',{'aggregate_id':target,'event_type':event,'page_size':20},project)['items']

    def db(self,sql,*params):
        self.assertTrue(sql.startswith('SELECT '))
        for item in self.session.data_root.rglob('*'):
            if not item.is_file() or item.is_symlink() or item.name.endswith(('-wal','-shm')):
                continue
            with item.open('rb') as raw:
                if raw.read(16)!=b'SQLite format 3\x00':
                    continue
            with closing(sqlite3.connect(item.as_uri()+'?mode=ro',uri=True)) as db:
                db.execute('PRAGMA query_only=ON')
                if db.execute("SELECT 1 FROM sqlite_schema WHERE name='projects' AND type='table'").fetchone():
                    return db.execute(sql,params).fetchall()
        self.fail('ephemeral application database absent')

    def race(self,left,right):
        self.client.authority_generation()
        ready=threading.Barrier(2)
        def run(call):
            ready.wait(timeout=8)
            return self.code(call)
        with ThreadPoolExecutor(max_workers=2) as pool:
            return list(pool.map(run,[left,right]))

    def pages(self,op,project,base=None,size=1,field='items'):
        next_cursor=None
        seen=set()
        found=[]
        for _ in range(32):
            payload=dict(base or {},page_size=size)
            if next_cursor:
                payload['opaque_cursor']=next_cursor
            reply=self.q(op,payload,project)
            page=reply[field]
            self.assertLessEqual(len(page),size)
            found.extend(page)
            next_cursor=reply.get('next_cursor')
            if not next_cursor:
                return found
            self.assertTrue(page)
            self.assertNotIn(next_cursor,seen)
            seen.add(next_cursor)
        self.fail('pagination did not terminate')


from decimal import Decimal  # noqa: E402
import hashlib  # noqa: E402


class CanonicalDraft(Local):
    def setUp(self):
        super().setUp()
        self.p=self.client.create_project('Régularisation')

    def make(self,raw):
        d=uid()
        self.c('CreateWorkflowDraft',d,0,dict(source=dict(kind='text',text=raw)),self.p)
        self.assertEqual(self.read(d)['text'],raw)
        return d

    def read(self,d):
        return self.q('GetWorkflowDraft',dict(draft_id=d),self.p)

    def norm(self,d,rev=1,cmd=None):
        return self.c('NormalizeWorkflowDraft',d,rev,dict(draft_id=d,draft_revision=rev),self.p,cmd)

    def unchanged(self,d,raw):
        row=self.read(d)
        self.assertEqual((row['revision'],row['text']),(1,raw))
        self.assertEqual(self.db('SELECT revision,text_utf8 FROM workflow_drafts WHERE draft_id=?',d),[(1,raw.encode())])
        self.assertEqual(self.events(self.p,d,'WorkflowDraftNormalized'),[])
        self.assertEqual(self.db("SELECT COUNT(*) FROM command_receipts WHERE aggregate_id=? AND command_type='NormalizeWorkflowDraft'",d),[(0,)])

    def test_RD014_duplicate_keys_rejected_without_writing(self):
        for raw in ['{"step":"draft","step":"release"}','{"steps":[{"id":"a","id":"b"}]}',
                    '{"rows":{"name":"N","\\u006eame":"M"}}']:
            d=self.make(raw)
            self.check_refused(lambda:self.norm(d),'InvalidArgument')
            self.unchanged(d,raw)
        self.observe('3 duplicate-key variants left byte-identical with no normalization receipt')

    def test_RD015_large_integer_preserved_on_rejection(self):
        for raw in ['{"row":9007199254740993}','{"lot":[{"ref":-9007199254740993}]}',
                    '{"nested":[9007199254740992]}']:
            d=self.make(raw)
            self.check_refused(lambda:self.norm(d),'InvalidArgument')
            self.unchanged(d,raw)

    def test_last_safe_integer_and_accents_survive(self):
        raw=' {\r\n "z": [9007199254740991, -9007199254740991], "a":"Été" }'
        d=self.make(raw)
        response=self.norm(d)
        self.assertEqual(response['new_revision'],2)
        result=self.read(d)
        self.assertEqual(json.loads(result['text']),json.loads(raw))
        self.assertEqual(result['text'],'{"a":"Été","z":[9007199254740991,-9007199254740991]}')
        self.assertEqual(result['text_hash'],'sha256:'+hashlib.sha256(result['text'].encode()).hexdigest())
        ev=self.events(self.p,d,'WorkflowDraftNormalized')
        self.assertEqual(len(ev),1)
        self.assertEqual(ev[0]['payload']['normalized_byte_length'],len(result['text'].encode()))
        self.assertEqual(ev[0]['payload']['previous_byte_length'],len(raw.encode()))
        self.assertTrue(ev[0]['payload']['changed'])

    def test_001_large_integral_decimal_not_silently_rounded(self):
        self.exact_value_or_refusal('9007199254740993.0')

    def test_001_exponent_spelling_of_same_identifier_keeps_its_value(self):
        self.exact_value_or_refusal('9.007199254740993e15')

    def test_001_fractional_amount_preserves_the_original_decimal(self):
        self.exact_value_or_refusal('9007199254740990.75')

    def test_short_decimal_is_stable(self):
        self.exact_value_or_refusal('0.625',must_pass=True)

    def exact_value_or_refusal(self,literal,must_pass=False):
        raw='{"amount":'+literal+'}'
        d=self.make(raw)
        code,receipt=self.code(lambda:self.norm(d))
        if code:
            self.assertFalse(must_pass)
            self.assertEqual(code,'InvalidArgument')
            self.unchanged(d,raw)
            self.observe('precision refusal, no effect')
            return
        self.assertEqual(receipt['new_revision'],2)
        row=self.read(d)
        self.assertEqual(row['revision'],2)
        stored=self.db('SELECT text_utf8 FROM workflow_drafts WHERE draft_id=?',d)[0][0]
        self.assertEqual(stored,row['text'].encode())
        parsed=json.loads(stored,parse_float=Decimal,parse_int=Decimal)
        self.observe(f"input={literal}, persisted={parsed['amount']}")
        self.assertEqual(parsed['amount'],Decimal(literal))

    def test_concurrent_normalizers_have_one_durable_success(self):
        d=self.make('{"z": 4, "a": 2}')
        responses=self.race(lambda:self.norm(d),lambda:self.norm(d))
        self.assertCountEqual([c for c,r in responses],[None,'RevisionConflict'])
        self.assertEqual(self.db('SELECT revision,text_utf8 FROM workflow_drafts WHERE draft_id=?',d),[(2,b'{"a":2,"z":4}')])
        self.assertEqual(len(self.events(self.p,d,'WorkflowDraftNormalized')),1)

    def test_replay_after_noop_does_not_add_a_revision(self):
        d=self.make('{"x":"m"}')
        command_id=uid()
        one=self.norm(d,cmd=command_id)
        two=self.norm(d,cmd=command_id)
        self.assertEqual(one,two)
        self.assertEqual(self.receipt(command_id),one)
        self.assertEqual(self.read(d)['revision'],2)
        event=self.events(self.p,d,'WorkflowDraftNormalized')
        self.assertEqual(len(event),1)
        self.assertFalse(event[0]['payload']['changed'])

    def test_underterminated_document_then_valid_edit(self):
        raw='{"rows":[1,2'
        d=self.make(raw)
        self.check_refused(lambda:self.norm(d),'InvalidArgument')
        self.unchanged(d,raw)
        self.c('SaveWorkflowDraft',d,1,dict(text=raw+']}'),self.p)
        self.norm(d,rev=2)
        self.assertEqual(self.read(d)['text'],'{"rows":[1,2]}')


if __name__=='__main__':
    unittest.main(verbosity=2)

