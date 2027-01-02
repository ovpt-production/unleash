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


from demo import build_workflow_for_level, default_inputs_for_level, _obs_step  # noqa: E402
from unleash_ipc import _default_for_each_inputs  # noqa: E402


class BatchDefaults(Local):
    def setUp(self):
        super().setUp()
        self.p=self.client.create_project('Vente')
        self.m,self.scope=self.client.assign_mission(self.p)

    def workflow(self,loops):
        key,d=build_workflow_for_level('simple')
        d['body']['steps']=[_obs_step('prepare','Préparer')]
        for name,path,maximum in loops:
            d['body']['steps'].append(dict(id=name,kind='for_each',items=dict(source='path',path=path),
                max_items=maximum,batch_size=1,body=_obs_step(name+'_item','Comparer')))
        d['body']['steps'].append(_obs_step('finish','Terminer'))
        d['budget']['max_step_activations']=50
        self.assertEqual((d['budget']['max_llm_calls'],d['budget']['max_cost_microusd']),(0,0))
        return key,d

    def execute(self,loops,data=None,timeout=40,wait=True):
        key,d=self.workflow(loops)
        return self.client.create_validate_publish_run_workflow(self.p,self.m,self.scope,d,
                    workflow_id=key,reason='série de lots',inputs=data,timeout_s=timeout,wait_terminal=wait)

    def verify_complete(self,result,expected):
        self.assertFalse(result['timed_out'])
        reply=result['run']
        self.assertEqual(reply['state'],'succeeded')
        rid=result['run_id']
        active=self.q('GetRun',dict(run_id=rid),self.p)
        self.assertEqual((active['project_id'],active['run_id'],active['mission_id'],active['state']),
                         (self.p,rid,self.m,'succeeded'))
        self.assertEqual(active['replay_actions_total'],2+sum(expected.values()))
        self.assertEqual(len(set(x['action_id'] for x in active['replay_actions'])),2+sum(expected.values()))
        actual={x['loop_id']:(x['item_count'],x['next_index']) for x in active['for_each_cursors']}
        self.assertEqual(actual,{k:(v,v) for k,v in expected.items()})
        actual_db={k:(n,i) for k,n,i in self.db('SELECT loop_id,item_count,next_index FROM for_each_cursors WHERE run_id=?',rid)}
        self.assertEqual(actual,actual_db)
        self.assertEqual(self.db('SELECT COUNT(*) FROM model_calls'),[(0,)])
        self.assertEqual(self.db('SELECT COUNT(*) FROM invocations'),[(0,)])

    def test_PY_D001_generated_complete_data_run_to_completion(self):
        key,doc=build_workflow_for_level('complete')
        self.assertEqual((doc['budget']['max_llm_calls'],doc['budget']['max_cost_microusd']),(0,0))
        # The built-in mechanical demo contains only local, zero-model observations.
        data=default_inputs_for_level('complete')
        self.assertEqual(data,dict(lots=['lot-1','lot-2','lot-3']))
        for step in doc['body']['steps']:
            if step['kind']=='parallel':
                for branch in step['branches']:
                    self.assertEqual(branch['operation']['id'],'demo.data.observe')
        r=self.client.create_validate_publish_run_workflow(self.p,self.m,self.scope,doc,workflow_id=key,
                              inputs=data,timeout_s=40,reason='complete')
        self.assertFalse(r['timed_out'])
        self.assertEqual(r['run']['state'],'succeeded')
        self.assertEqual(self.db('SELECT item_count,next_index FROM for_each_cursors WHERE run_id=?',r['run_id']),[(3,3)])
        leaf=[row for row in r['run']['replay_actions'] if row['definition_node_id']=='process_item']
        self.assertEqual(len(leaf),3)
        self.assertTrue(all(x['state']=='observed_success' for x in leaf))
        self.assertEqual(self.db('SELECT COUNT(*) FROM model_calls'),[(0,)])
        self.observe('3 supplied rows, 3 observed process_item actions, 0 model calls')

    def test_derived_loop_inputs_are_bounded_by_max_items(self):
        self.verify_complete(self.execute([('debits','/input/a',2),('credits','/input/b',5)]),{'debits':2,'credits':3})

    def test_explicit_empty_array_is_never_replaced_by_sample_rows(self):
        self.verify_complete(self.execute([('debits','/input/a',3)],{'a':[]}),{'debits':0})

    def test_explicit_single_shared_row_respects_two_bounds(self):
        self.verify_complete(self.execute([('first','/input/rows',1),('second','/input/rows',5)],
                                          {'rows':['a']}),{'first':1,'second':1})

    def test_002_shared_default_inputs_must_honor_both_loop_bounds(self):
        loops=[('first','/input/rows',1),('second','/input/rows',5)]
        _,doc=self.workflow(loops)
        derived=_default_for_each_inputs(doc)
        code,reply=self.code(lambda:self.execute(loops))
        rows=self.db('SELECT state FROM workflow_runs')
        self.observe(f"shared path, effective sample length={len(derived['rows'])}, code={code}, states={rows}")
        self.assertIsNone(code)
        self.verify_complete(reply,{'first':1,'second':1})

    def test_shared_defaults_reversing_order_has_same_effect(self):
        loops=[('first','/input/rows',5),('second','/input/rows',1)]
        self.verify_complete(self.execute(loops),{'first':1,'second':1})

    def test_default_timeout_is_not_reported_when_waiting_was_disabled(self):
        r=self.execute([('debits','/input/a',2)],wait=False)
        self.assertFalse(r['timed_out'])
        self.assertEqual(r['run'],{})
        state=self.await_terminal(r['run_id'])
        self.assertEqual(state['state'],'succeeded')

    def test_PY_D003_zero_wait_is_explicitly_flagged_without_losing_run(self):
        r=self.execute([('debits','/input/a',2)],timeout=0)
        self.assertTrue(r['timed_out'])
        self.assertEqual(r['run'],{})
        state=self.await_terminal(r['run_id'])
        self.assertEqual(state['state'],'succeeded')
        self.assertEqual(self.db('SELECT COUNT(*) FROM workflow_runs'),[(1,)])
        self.observe('timeout flag true, one recoverable run subsequently succeeded')

    def await_terminal(self,rid):
        until=time.monotonic()+35
        while time.monotonic()<until:
            s=self.q('GetRun',dict(run_id=rid),self.p)
            if s['state'] in ('succeeded','failed','cancelled','blocked'):
                return s
            time.sleep(.15)
        self.fail('no terminal run within 35s')


if __name__=='__main__':
    unittest.main(verbosity=2)

