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


    def prepare(self,kind='simple',max_items=5):
        self.m,self.scope=self.client.assign_mission(self.p)
        if kind=='batch':
            from demo import _obs_step
            key,doc=build_workflow_for_level('simple')
            doc['body']['steps']=[
                _obs_step('prepare','Préparer'),
                dict(id='fork',kind='parallel',join='all',branches=[
                    _obs_step('debits','Débits'),_obs_step('credits','Crédits')]),
                dict(id='rows',kind='for_each',items={'source':'path','path':'/input/rows'},
                     max_items=max_items,batch_size=2,body=_obs_step('sum','Rapprocher')),
                _obs_step('archive','Archiver')]
            doc['budget']['max_step_activations']=max(24,max_items*2+10)
            self.assertEqual((doc['budget']['max_llm_calls'],doc['budget']['max_cost_microusd']),(0,0))
            draft=uid()
            self.c('CreateWorkflowDraft',draft,0,dict(source=dict(kind='text',text=json.dumps(doc,ensure_ascii=False))),self.p)
            validation=self.validation(draft)
            version=self.publish(draft,key,validation)
        else:
            draft,key,_,validation,version=self.workflow(kind)
        self.wfid=version['workflow_version_id']
        self.body=dict(mission_id=self.m,purpose='operational',predecessor_run_id=None,
                       selection_reason='Étude annuelle',scope_ref=self.scope,
                       source=dict(kind='workflow_version',id=key,version=1,digest=validation['normalized_digest']))

    def create(self,inputs=None,predecessor=None):
        target=uid()
        body=dict(self.body,predecessor_run_id=predecessor)
        if inputs is not None:
            body['inputs']=inputs
        result=self.c('CreateRun',target,0,body,self.p)
        self.assertEqual((result['aggregate_id'],result['new_revision']),(target,1))
        state=self.read(target)
        self.assertEqual((state['mission_id'],state['state'],state['revision'],state['workflow_version_id']),
                         (self.m,'prepared',1,self.wfid))
        return target

    def read(self,run):
        state=self.q('GetRun',dict(run_id=run),self.p)
        self.assertEqual((state['run_id'],state['project_id']),(run,self.p))
        self.assertEqual(state['purpose'],'operational')
        return state

    def await_state(self,run,states):
        deadline=time.monotonic()+40
        while True:
            state=self.read(run)
            if state['state'] in states:
                return state
            if time.monotonic()>=deadline:
                self.fail('Run did not reach expected state, last state '+state['state'])
            time.sleep(.15)

    def verify_complete(self,run):
        state=self.await_state(run,('succeeded','failed','cancelled','blocked'))
        self.assertEqual(state['state'],'succeeded')
        self.assertEqual(state['steps_coverage']['status'],'complete')
        actions=state['replay_actions']
        self.assertEqual(len(actions),state['replay_actions_total'])
        self.assertFalse(state.get('replay_actions_truncated'))
        self.assertTrue(all(a['state']=='observed_success' for a in actions))
        self.assertEqual(len({a['action_id'] for a in actions}),len(actions))
        self.assertEqual(self.db('SELECT COUNT(*) FROM actions WHERE run_id=?',run),[(len(actions),)])
        self.assertEqual(self.db('SELECT COUNT(*) FROM model_calls'),[(0,)])
        self.assertEqual(self.db('SELECT COUNT(*) FROM invocations'),[(0,)])
        self.assertEqual(self.db('SELECT state,revision FROM workflow_runs WHERE run_id=?',run),
                         [(state['state'],state['revision'])])
        return state


    def test_prepared_run_can_be_cancelled_but_not_paused(self):
        self.prepare()
        target=self.create()
        self.check_refused(lambda:self.c('PauseRun',target,1,dict(reason='Pause'),self.p),'ContractViolation')
        self.assertEqual(self.read(target)['state'],'prepared')
        r=self.c('CancelRun',target,1,dict(reason='Annulé'),self.p)
        self.assertEqual(r['new_revision'],2)
        self.assertEqual(self.read(target)['state'],'cancelled')
        self.check_refused(lambda:self.c('StartRun',target,2,{},self.p),'ContractViolation','RevisionConflict')
        self.assertEqual(self.db('SELECT state,revision FROM workflow_runs WHERE run_id=?',target),[('cancelled',2)])
        self.assertEqual(self.db('SELECT COUNT(*) FROM actions WHERE run_id=?',target),[(0,)])

    def test_start_replay_after_terminal_result_has_no_second_effect(self):
        self.prepare()
        target=self.create()
        operation=uid()
        before=self.c('StartRun',target,1,{},self.p,operation)
        state=self.verify_complete(target)
        self.assertCountEqual([v['definition_node_id'] for v in state['replay_actions']],['collect','summarize','verify'])
        repeated=self.c('StartRun',target,1,{},self.p,operation)
        self.assertEqual(repeated,before)
        self.assertEqual(self.receipt(operation),before)
        self.assertEqual(self.db('SELECT COUNT(*) FROM actions WHERE run_id=?',target),[(3,)])
        self.assertEqual(self.db('SELECT COUNT(*) FROM command_receipts WHERE command_id=?',operation),[(1,)])

    def test_terminal_state_is_immutable_under_control_requests(self):
        self.prepare('intermediate')
        target=self.create()
        self.c('StartRun',target,1,{},self.p)
        state=self.verify_complete(target)
        nodes=[a['definition_node_id'] for a in state['replay_actions']]
        self.assertCountEqual(nodes,['ingest','audit_deep','seal'])
        for op in ('CancelRun','PauseRun','ResumeRun'):
            self.check_refused(lambda:self.c(op,target,state['revision'],dict(run_id=target,reason='Tardif'),self.p),
                               'ContractViolation')
        final=self.read(target)
        self.assertEqual((final['state'],final['revision']),('succeeded',state['revision']))
        self.assertEqual(final['replay_actions'],state['replay_actions'])

    def test_empty_batch_has_no_phantom_action(self):
        self.prepare('batch')
        run=self.create(dict(rows=[]))
        self.c('StartRun',run,1,{},self.p)
        state=self.verify_complete(run)
        self.assertCountEqual([x['definition_node_id'] for x in state['replay_actions']],['prepare','debits','credits','archive'])
        self.assertEqual(self.db('SELECT item_count,next_index,batch_start FROM for_each_cursors WHERE run_id=?',run),
                         [(0,0,0)])

    def test_repeated_values_and_unicode_keep_all_logical_rows(self):
        self.prepare('batch')
        run=self.create(dict(rows=['Avril','Avril','40 €','Réf. 003','Avril']))
        self.c('StartRun',run,1,{},self.p)
        state=self.verify_complete(run)
        self.assertEqual(len(state['for_each_cursors']),1)
        cursor=state['for_each_cursors'][0]
        self.assertEqual((cursor['item_count'],cursor['next_index'],cursor['batch_start'],cursor['phase']),(5,5,5,'body'))
        self.assertEqual(self.db('SELECT item_count,next_index,batch_start FROM for_each_cursors WHERE run_id=?',run),
                         [(5,5,5)])
        self.assertCountEqual([x['definition_node_id'] for x in state['replay_actions']],
                              ['prepare','debits','credits','archive']+['sum']*5)
        self.observe('5 rows with duplicates, 9 actions, 0 model calls, 0 invocations')

    def test_011_too_many_rows_cannot_leave_an_unstartable_prepared_run(self):
        self.prepare('batch')
        target=uid()
        data=dict(self.body,inputs=dict(rows=list(range(6))))
        code,created=self.code(lambda:self.c('CreateRun',target,0,data,self.p))
        if code is not None:
            self.assertIn(code,('InvalidArgument','ContractViolation'))
            self.assertEqual(self.db('SELECT COUNT(*) FROM workflow_runs WHERE run_id=?',target),[(0,)])
            return
        self.assertEqual(created['new_revision'],1)
        self.check_refused(lambda:self.c('StartRun',target,1,{},self.p),'InvalidArgument')
        self.assertEqual(self.db('SELECT COUNT(*) FROM actions WHERE run_id=?',target),[(0,)])
        self.observe('6 rows with max_items=5: CreateRun accepted, StartRun refused, state='+self.read(target)['state'])
        self.assertEqual(self.db("SELECT COUNT(*) FROM workflow_runs WHERE run_id=? AND state='prepared'",target),[(0,)])

    def test_011_missing_or_malformed_batch_inputs_cannot_leave_prepared_runs(self):
        self.prepare('batch')
        stranded=[]
        for label,bad in [('absent',None),('text',{'rows':'not-a-list'}),('null',{'rows':None})]:
            target=uid()
            body=self.body if bad is None else dict(self.body,inputs=bad)
            code,result=self.code(lambda:self.c('CreateRun',target,0,body,self.p))
            if code:
                self.assertIn(code,('InvalidArgument','ContractViolation'))
                self.assertEqual(self.db('SELECT COUNT(*) FROM workflow_runs WHERE run_id=?',target),[(0,)])
                continue
            self.assertEqual(result['new_revision'],1)
            self.check_refused(lambda:self.c('StartRun',target,1,{},self.p),'InvalidArgument','ContractViolation')
            self.assertEqual(self.db('SELECT COUNT(*) FROM actions WHERE run_id=?',target),[(0,)])
            if self.read(target)['state']=='prepared':
                stranded.append(label)
        self.observe('prepared after start rejected='+','.join(stranded))
        self.assertEqual(stranded,[])

    def test_paginated_history_after_cancel_and_completion(self):
        self.prepare()
        cancelled=self.create()
        self.c('CancelRun',cancelled,1,{},self.p)
        done=self.create()
        self.c('StartRun',done,1,{},self.p)
        self.verify_complete(done)
        pending=self.create()
        found=self.pages('ListRuns',self.p,size=1)
        states=[(r['run_id'],r['state']) for r in found]
        self.assertCountEqual(states,[(cancelled,'cancelled'),(done,'succeeded'),(pending,'prepared')])
        self.assertTrue(all(r['mission_id']==self.m for r in found))
        for payload in [dict(page_size=0),dict(page_size=101),dict(page_size=None),dict(opaque_cursor='wrong cursor')]:
            self.check_refused(lambda:self.q('ListRuns',payload,self.p),'InvalidArgument')
        self.assertEqual(self.db('SELECT COUNT(*) FROM workflow_runs'),[(3,)])

    def test_cannot_fork_from_active_run(self):
        self.prepare()
        primary=self.create()
        fork=uid()
        code,_=self.code(lambda:self.c('CreateRun',fork,0,dict(self.body,predecessor_run_id=primary),self.p))
        self.assertIn(code,('ContractViolation','RevisionConflict','InvalidArgument','ResourceBusy'))
        self.assertEqual(self.db('SELECT run_id,state FROM workflow_runs'),[(primary,'prepared')])

    def test_two_start_intentions_do_not_duplicate_actions(self):
        self.prepare()
        run=self.create()
        attempts=self.race(lambda:self.c('StartRun',run,1,{},self.p),lambda:self.c('StartRun',run,1,{},self.p))
        self.assertEqual(sum(r is not None for _,r in attempts),1)
        self.assertIn(next(code for code,_ in attempts if code),('RevisionConflict','ContractViolation'))
        self.assertEqual(self.verify_complete(run)['replay_actions_total'],3)
        self.assertEqual(self.db("SELECT COUNT(*) FROM events WHERE aggregate_id=? AND event_type='RunStarted'",run),[(1,)])

    def test_wrong_version_coordinate_cannot_start(self):
        self.prepare()
        invalid=uid()
        bad=dict(self.body,source=dict(self.body['source'],version=77))
        self.check_refused(lambda:self.c('CreateRun',invalid,0,bad,self.p),'InvalidArgument','ContractViolation','NotFoundOrHidden')
        self.assertEqual(self.db('SELECT COUNT(*) FROM workflow_runs WHERE run_id=?',invalid),[(0,)])


if __name__=='__main__':
    unittest.main(verbosity=2)

