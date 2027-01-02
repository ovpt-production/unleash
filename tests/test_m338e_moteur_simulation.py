# SPDX-License-Identifier: Apache-2.0
"""M338 E. End-to-end local CLI / ephemeral daemon / SQLite. No model or remote.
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


from demo import build_workflow_for_level  # noqa: E402


class Flow(Local):
    def setUp(self):
        super().setUp()
        self.p=self.client.create_project('Vente')

    def make(self,level='simple',label=None):
        key,doc=build_workflow_for_level(level,label)
        self.assertEqual(doc['budget']['max_llm_calls'],0)
        self.assertEqual(doc['budget']['max_cost_microusd'],0)
        draft=uid()
        text=json.dumps(doc,ensure_ascii=False)
        self.c('CreateWorkflowDraft',draft,0,dict(source=dict(kind='text',text=text)),self.p)
        return draft,key,text

    def validation(self,draft,rev=1,snapshot=None):
        vid=uid()
        reply=self.c('ValidateWorkflowDraft',vid,0,dict(draft_id=draft,draft_revision=rev,catalogue_snapshot_ref=snapshot),self.p)
        self.assertEqual(reply['aggregate_id'],vid)
        content=self.q('GetWorkflowValidation',dict(validation_report_id=vid),self.p)
        self.assertEqual((content['project_id'],content['draft_id'],content['draft_revision'],content['validation_report_id']),
                         (self.p,draft,rev,vid))
        return content

    def publish(self,draft,key,validation,version=0):
        self.assertEqual(validation['status'],'valid')
        body=dict(draft_id=draft,draft_revision=validation['draft_revision'],
                  validation_report_id=validation['validation_report_id'],
                  normalized_digest=validation['normalized_digest'],workflow_id=key,expected_previous_version=version)
        result=self.c('PublishWorkflowVersion',draft,body['draft_revision'],body,self.p)
        self.assertIn(result['state'],('accepted','completed'))
        return self.q('GetWorkflowVersion',dict(workflow_id=key,version=version+1),self.p)

    def workflow(self,level='simple'):
        d,key,text=self.make(level)
        v=self.validation(d)
        record=self.publish(d,key,v)
        self.assertEqual((record['workflow_id'],record['version'],record['content_hash'],record['validation_report_id']),
                         (key,1,v['normalized_digest'],v['validation_report_id']))
        return d,key,text,v,record


    def simulate(self,draft,report,seed=5,max_paths=16,fixtures=None):
        data=dict(draft_id=draft,validation_report_id=report['validation_report_id'],scenario_name='Plan A',
                  max_paths=max_paths,seed=seed,fixtures=fixtures or {})
        response=self.c('SimulateWorkflow',uid(),0,data,self.p)
        sid=response['result_ref'].split(':',1)[1]
        item=self.q('GetWorkflowSimulation',dict(simulation_id=sid),self.p)
        self.assertEqual(item['draft_id'],draft)
        self.assertEqual(item['project_id'],self.p)
        self.assertEqual(item['validation_report_id'],report['validation_report_id'])
        self.assertEqual(item['command_receipt_id'],response['receipt_id'])
        self.assertEqual(item['assumptions']['model_policy'],'forbidden')
        self.assertEqual(item['max_paths'],max_paths)
        self.assertEqual(self.db('SELECT COUNT(*) FROM workflow_runs'),[(0,)])
        self.assertEqual(self.db('SELECT COUNT(*) FROM actions'),[(0,)])
        self.assertEqual(self.db('SELECT COUNT(*) FROM model_calls'),[(0,)])
        return item

    def test_normalize_is_readable_and_does_not_change_definition(self):
        d,_,s=self.make()
        result=self.c('NormalizeWorkflowDraft',d,1,dict(draft_id=d,draft_revision=1),self.p)
        self.assertEqual(result['new_revision'],2)
        row=self.q('GetWorkflowDraft',dict(draft_id=d),self.p)
        self.assertEqual((row['draft_id'],row['revision']),(d,2))
        self.assertEqual(json.loads(row['text']),json.loads(s))
        self.check_refused(lambda:self.c('NormalizeWorkflowDraft',d,1,dict(draft_id=d,draft_revision=1),self.p),
                           'RevisionConflict')
        v=self.validation(d,2)
        self.assertEqual(v['status'],'valid')

    def test_simulation_of_linear_sequence_executes_no_effect(self):
        d,_,_=self.make()
        v=self.validation(d)
        item=self.simulate(d,v,max_paths=3)
        self.assertEqual(item['result_status'],'completed')
        self.assertEqual(item['unexplored_branches'],[])
        self.assertEqual([x['node_id'] for x in item['trace']['steps']],['collect','summarize','verify'])
        self.assertTrue(all(x['simulated'] is True for x in item['trace']['steps']))
        self.assertEqual(self.q('GetWorkflowSimulation',dict(draft_id=d),self.p),item)

    def test_008_single_path_limit_covers_one_whole_linear_path(self):
        d,_,_=self.make()
        item=self.simulate(d,self.validation(d),max_paths=1)
        self.assertEqual(item['explored_paths_count'],1)
        nodes=[x['node_id'] for x in item['trace']['steps']]
        self.observe('linear path, leaves='+','.join(nodes)+' status='+item['result_status'])
        self.assertEqual(nodes,['collect','summarize','verify'])
        self.assertEqual(item['result_status'],'completed')

    def test_009_recorded_seed_must_match_deterministic_assumptions(self):
        d,_,_=self.make()
        v=self.validation(d)
        seed=(1<<63)+7
        code,_=self.code(lambda:self.simulate(d,v,seed=seed))
        self.observe(f"unrepresentable seed={seed} rejected with code={code}")
        self.assertEqual(code,'InvalidArgument')
        self.assertEqual(self.db('SELECT COUNT(*) FROM workflow_simulations'),[(0,)])

    def test_seed_before_signed_boundary_survives(self):
        d,_,_=self.make()
        seed=(1<<63)-1
        item=self.simulate(d,self.validation(d),seed=seed)
        self.assertEqual(item['assumptions']['seed'],seed)
        self.assertEqual(item['fixture_seed'],seed)

    def test_foreign_validation_and_missing_report_cannot_create_simulation(self):
        one,_,_=self.make()
        two,_,_=self.make('intermediate')
        v=self.validation(two)
        for payload in [dict(draft_id=one),dict(draft_id=one,validation_report_id=v['validation_report_id'])]:
            self.check_refused(lambda:self.c('SimulateWorkflow',uid(),0,payload,self.p),'ContractViolation')
        self.assertEqual(self.db('SELECT COUNT(*) FROM workflow_simulations'),[(0,)])

    def test_simulation_and_draft_have_matching_identity(self):
        d,_,_=self.make()
        d2,_,_=self.make('intermediate')
        sim=self.simulate(d,self.validation(d))
        self.check_refused(lambda:self.q('GetWorkflowSimulation',dict(draft_id=d2,simulation_id=sim['simulation_id']),self.p),
                           'NotFoundOrHidden','InvalidArgument')
        self.assertEqual(self.q('GetWorkflowSimulation',dict(draft_id=d,simulation_id=sim['simulation_id']),self.p),sim)
        self.assertEqual(self.db('SELECT COUNT(*) FROM workflow_simulations'),[(1,)])

    def test_early_input_bounds_are_checked_and_leave_no_receipt_in_table(self):
        d,_,_=self.make()
        v=self.validation(d)
        for value in (0,100000):
            self.check_refused(lambda:self.simulate(d,v,max_paths=value),'InvalidArgument')
        self.check_refused(lambda:self.c('SimulateWorkflow',uid(),0,dict(draft_id=d,workflow_version_id='also'),self.p),
                           'InvalidArgument')
        self.assertEqual(self.db('SELECT COUNT(*) FROM workflow_simulations'),[(0,)])

    def test_exact_choice_and_unknown_result_are_distinct(self):
        d,_,_=self.make('intermediate')
        v=self.validation(d)
        for status,node in [('succeeded','audit_deep'),('failed','standard_check')]:
            item=self.simulate(d,v,fixtures={'results':{'ingest':{'status':status}}})
            self.assertEqual(item['result_status'],'completed')
            self.assertEqual([x['node_id'] for x in item['trace']['steps']],['ingest',node,'seal'])
        unknown=self.simulate(d,v)
        self.assertEqual(unknown['result_status'],'bounded_partial')
        self.assertTrue(unknown['unexplored_branches'])
        self.assertEqual([x['node_id'] for x in unknown['trace']['steps']],['ingest'])

    def test_010_exact_report_for_the_published_version_can_be_reused(self):
        _,_,_,v,row=self.workflow()
        simulation=dict(workflow_version_id=row['workflow_version_id'],max_paths=4)
        control=self.c('SimulateWorkflow',uid(),0,simulation,self.p)
        sid=control['result_ref'].split(':',1)[1]
        state=self.q('GetWorkflowSimulation',dict(simulation_id=sid),self.p)
        self.assertEqual(state['source_digest'],v['normalized_digest'])
        self.assertEqual(state['workflow_version_id'],row['workflow_version_id'])
        self.assertEqual(state['result_status'],'completed')
        self.assertEqual(self.db('SELECT COUNT(*) FROM workflow_runs'),[(0,)])
        self.assertEqual(self.db('SELECT validation_report_id FROM workflow_publication_versions WHERE workflow_version_id=?',
                                  row['workflow_version_id']),[(v['validation_report_id'],)])
        linked=dict(simulation,validation_report_id=row['validation_report_id'])
        code,result=self.code(lambda:self.c('SimulateWorkflow',uid(),0,linked,self.p))
        self.observe('published workflow without report=completed, same target with linked report='+str(code))
        self.assertIsNone(code)
        relinked=self.q('GetWorkflowSimulation',dict(simulation_id=result['result_ref'].split(':',1)[1]),self.p)
        self.assertEqual(relinked['validation_report_id'],v['validation_report_id'])
        self.assertEqual(relinked['source_digest'],state['source_digest'])

    def test_draft_simulation_digest_is_invalid_after_source_edit(self):
        d,_,s=self.make()
        v=self.validation(d)
        before=self.simulate(d,v)
        altered=json.loads(s)
        altered['description']='Autre description'
        self.c('SaveWorkflowDraft',d,1,dict(text=json.dumps(altered)),self.p)
        self.check_refused(lambda:self.simulate(d,v),'ContractViolation')
        self.assertEqual(self.q('GetWorkflowSimulation',dict(simulation_id=before['simulation_id']),self.p),before)
        after=self.simulate(d,self.validation(d,2))
        self.assertNotEqual(before['source_digest'],after['source_digest'])
        self.assertEqual(self.q('GetWorkflowSimulation',dict(draft_id=d),self.p),after)


if __name__=='__main__':
    unittest.main(verbosity=2)

