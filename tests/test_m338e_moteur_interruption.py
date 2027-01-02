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


    def active_batch(self,n=24):
        self.prepare('batch',max_items=n)
        target=self.create(dict(rows=['lot-'+str(i) for i in range(n)]))
        self.c('StartRun',target,1,{},self.p)
        deadline=time.monotonic()+30
        while time.monotonic()<deadline:
            state=self.read(target)
            self.assertEqual(state['state'],'running','The batch must actually be active at the interruption point')
            cursors=state.get('for_each_cursors',[])
            progressed=cursors and cursors[0]['next_index']>=2
            if progressed and cursors[0]['next_index']<n:
                return target,state
            time.sleep(.025)
        self.fail('No visible intermediate batch checkpoint')

    def test_suspend_resume_same_rows_and_exact_action_ids(self):
        target,progress=self.active_batch()
        prior={x['action_id'] for x in progress['replay_actions']}
        response=self.c('PauseRun',target,progress['revision'],dict(reason='Vérifier les totaux'),self.p)
        paused=self.await_state(target,('paused','failed','cancelled','succeeded'))
        self.assertEqual(paused['state'],'paused')
        self.assertLess(paused['for_each_cursors'][0]['next_index'],24)
        self.assertGreaterEqual(paused['revision'],response['new_revision'])
        actions={a['action_id'] for a in paused['replay_actions']}
        self.assertTrue(prior.issubset(actions))
        self.check_refused(lambda:self.c('ResumeRun',target,progress['revision'],{},self.p),'RevisionConflict')
        stable=self.read(target)
        self.assertEqual(stable['state'],'paused')
        self.assertEqual({a['action_id'] for a in stable['replay_actions']},actions)
        self.c('ResumeRun',target,stable['revision'],dict(reason='Reprendre'),self.p)
        done=self.verify_complete(target)
        self.assertEqual(done['for_each_cursors'][0]['next_index'],24)
        ids={a['action_id'] for a in done['replay_actions']}
        self.assertTrue(actions.issubset(ids))
        self.assertEqual(len(ids),28)
        self.assertCountEqual([x['definition_node_id'] for x in done['replay_actions']],
                              ['prepare','debits','credits','archive']+['sum']*24)
        self.observe('paused after '+str(paused['for_each_cursors'][0]['next_index'])+' rows, 24 rows complete, 28 distinct actions')

    def test_cancel_during_processing_keeps_prefix_without_archive(self):
        target,progress=self.active_batch()
        command=uid()
        reason=dict(reason='Annuler le lot')
        receipt=self.c('CancelRun',target,progress['revision'],reason,self.p,command)
        end=self.await_state(target,('cancelled','succeeded','failed'))
        self.assertEqual(end['state'],'cancelled')
        self.assertLess(end['for_each_cursors'][0]['next_index'],24)
        self.assertNotIn('archive',[a.get('definition_node_id') for a in end['replay_actions']])
        recorded={a['action_id'] for a in end['replay_actions']}
        self.assertTrue({a['action_id'] for a in progress['replay_actions']}.issubset(recorded))
        self.assertEqual(self.c('CancelRun',target,progress['revision'],reason,self.p,command),receipt)
        self.assertEqual(self.db('SELECT state FROM workflow_runs WHERE run_id=?',target),[('cancelled',)])
        self.assertEqual({a[0] for a in self.db('SELECT action_id FROM actions WHERE run_id=?',target)},recorded)
        self.assertEqual(self.db('SELECT COUNT(*) FROM model_calls'),[(0,)])
        self.observe('cancelled while active, no final action, retained actions='+str(len(recorded)))

    def test_mission_pause_propagates_to_running_workflow_and_can_be_cancelled(self):
        target,progress=self.active_batch()
        info=self.q('GetMission',dict(mission_id=self.m),self.p)
        self.assertEqual(info['state'],'active')
        answer=self.c('PauseMission',self.m,info['revision'],dict(reason='Échéance'),self.p)
        paused=self.await_state(target,('paused','succeeded','cancelled','failed'))
        self.assertEqual(paused['state'],'paused')
        mission=self.q('GetMission',dict(mission_id=self.m),self.p)
        self.assertEqual(mission['state'],'paused')
        self.assertGreaterEqual(mission['revision'],answer['new_revision'])
        self.assertGreaterEqual(paused['for_each_cursors'][0]['next_index'],progress['for_each_cursors'][0]['next_index'])
        self.c('CancelMission',self.m,mission['revision'],dict(reason='Terminé'),self.p)
        end=self.await_state(target,('succeeded','cancelled','failed'))
        self.assertEqual(end['state'],'cancelled')
        self.assertEqual(self.q('GetMission',dict(mission_id=self.m),self.p)['state'],'cancelled')
        self.assertEqual(self.db('SELECT state FROM workflow_runs WHERE run_id=?',target),[('cancelled',)])
        self.assertNotIn('archive',[a['definition_node_id'] for a in end['replay_actions']])


if __name__=='__main__':
    unittest.main(verbosity=2)

