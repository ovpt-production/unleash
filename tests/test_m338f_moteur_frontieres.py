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
import time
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


from demo import build_workflow_for_level, _obs_step  # noqa: E402
from unleash_ipc import _default_for_each_inputs  # noqa: E402


class BatchBoundaries(Local):
    def setUp(self):
        super().setUp()
        self.p=self.client.create_project('Vente')
        self.m,self.scope=self.client.assign_mission(self.p)

    def workflow(self,source):
        key,d=build_workflow_for_level('simple')
        d['body']['steps']=[_obs_step('prepare','Préparer'),
              dict(id='balances',kind='for_each',items=dict(source='path',path=source),
                 max_items=22,batch_size=2,body=_obs_step('item','Comparer')),
              _obs_step('finish','Terminer')]
        d['budget']['max_step_activations']=64
        self.assertEqual((d['budget']['max_llm_calls'],d['budget']['max_cost_microusd']),(0,0))
        return key,d

    def execute(self,source,data=None,timeout=40):
        key,d=self.workflow(source)
        return self.client.create_validate_publish_run_workflow(self.p,self.m,self.scope,d,
                    workflow_id=key,reason='série de lots',inputs=data,timeout_s=timeout)

    def completed(self,rid,n):
        deadline=time.monotonic()+40
        while time.monotonic()<deadline:
            state=self.q('GetRun',dict(run_id=rid),self.p)
            if state['state'] in ('succeeded','failed','cancelled','blocked'):
                break
            time.sleep(.15)
        self.assertEqual(state['state'],'succeeded')
        self.assertEqual(state['replay_actions_total'],n+2)
        self.assertEqual(self.db('SELECT item_count,next_index FROM for_each_cursors WHERE run_id=?',rid),[(n,n)])
        self.assertEqual(self.db('SELECT COUNT(*) FROM actions WHERE run_id=?',rid),[(n+2,)])
        self.assertEqual(self.db('SELECT COUNT(*) FROM model_calls'),[(0,)])

    def test_PY_D003_deadline_after_a_running_response_is_unambiguous(self):
        data={'entries':['line-'+str(i) for i in range(22)]}
        r=self.execute('/input/entries',data,timeout=.28)
        self.assertTrue(r['timed_out'])
        self.assertEqual(r['run']['run_id'],r['run_id'])
        self.assertEqual(r['run']['state'],'running')
        self.completed(r['run_id'],22)
        self.observe('timed_out=true on a running response, 22 rows then completed with 24 actions')

    def test_nested_table_with_explicit_samples_is_accepted(self):
        r=self.execute('/input/ledger/entries',{'ledger':{'entries':[1,2]}})
        self.assertFalse(r['timed_out'])
        self.completed(r['run_id'],2)

    def test_003_nested_table_with_implicit_samples_is_not_left_prepared(self):
        path='/input/ledger/entries'
        _,d=self.workflow(path)
        generated=_default_for_each_inputs(d)
        code,r=self.code(lambda:self.execute(path))
        rows=self.db('SELECT state FROM workflow_runs')
        self.observe(f'nested table, sample derived={generated is not None}, code={code}, states={rows}')
        if code:
            self.assertIn(code,('InvalidArgument','ContractViolation'))
            self.assertEqual(rows,[],'Do not create a durable preparation with no valid table to start')
            return
        self.assertIsNotNone(generated)
        self.assertFalse(r['timed_out'])
        self.completed(r['run_id'],len(generated['ledger']['entries']))

    def test_escaped_column_name_with_explicit_samples_is_accepted(self):
        r=self.execute('/input/ventes~1été',{'ventes/été':['v1','v2']})
        self.assertFalse(r['timed_out'])
        self.completed(r['run_id'],2)

    def test_003_escaped_column_name_is_resolved_when_deriving_inputs(self):
        path='/input/ventes~1été'
        _,d=self.workflow(path)
        generated=_default_for_each_inputs(d)
        code,r=self.code(lambda:self.execute(path))
        self.observe(f'escaped separator, decoded key={"ventes/été" in (generated or {})}, code={code}, runs={len(self.db("SELECT state FROM workflow_runs"))}')
        self.assertIsNone(code)
        self.completed(r['run_id'],len(generated['ventes/été']))


if __name__=='__main__':
    unittest.main(verbosity=2)

