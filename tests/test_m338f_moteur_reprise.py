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


    def live(self,n=24):
        self.prepare('batch',max_items=n)
        run=self.create(dict(rows=['Document '+str(i) for i in range(n)]))
        self.c('StartRun',run,1,{},self.p)
        until=time.monotonic()+35
        while time.monotonic() < until:
            row=self.read(run)
            self.assertEqual(row['state'],'running','No active run at the intervention point')
            cursors=row.get('for_each_cursors',[])
            if cursors and 2<=cursors[0]['next_index']<n:
                return run,row
            time.sleep(.025)
        self.fail('No visible partial run')

    def test_explicit_pause_signal_and_receipt_replay_after_completion(self):
        target,progress=self.live()
        seen={x['action_id'] for x in progress['replay_actions']}
        pause,resume=uid(),uid()
        a=self.c('PauseRun',target,progress['revision'],{'reason':'Relecture intermédiaire'},self.p,pause)
        state=self.await_state(target,('paused','failed','cancelled','succeeded'))
        self.assertEqual(state['state'],'paused')
        self.assertGreaterEqual(state['revision'],a['new_revision'])
        events=self.db("SELECT event_type,aggregate_revision,json_extract(payload_json,'$.pause_requested') "
                       "FROM events WHERE command_id=? AND aggregate_id=?",pause,target)
        self.assertEqual(len(events),1)
        self.assertIn(events[0][0],('RunPaused','RunBlocked'))
        self.assertEqual(events[0][1:],(a['new_revision'],1))
        b=self.c('ResumeRun',target,state['revision'],{'reason':'Finir'},self.p,resume)
        self.assertEqual(b['new_revision'],state['revision']+1)
        complete=self.verify_complete(target)
        self.assertEqual(complete['for_each_cursors'][0]['next_index'],24)
        self.assertEqual(len(complete['replay_actions']),28)
        self.assertTrue(seen.issubset({x['action_id'] for x in complete['replay_actions']}))
        self.assertEqual(self.c('PauseRun',target,progress['revision'],{'reason':'Relecture intermédiaire'},self.p,pause),a)
        self.assertEqual(self.c('ResumeRun',target,state['revision'],{'reason':'Finir'},self.p,resume),b)
        self.assertEqual(self.receipt(pause),a)
        self.assertEqual(self.receipt(resume),b)
        after=self.read(target)
        self.assertEqual((after['state'],after['revision']),('succeeded',complete['revision']))
        self.assertEqual(after['replay_actions'],complete['replay_actions'])
        self.assertEqual(self.db('SELECT COUNT(*) FROM events WHERE command_id IN (?,?)',pause,resume),[(2,)])
        self.observe(f"{events[0][0]} carries pause_requested=1, 24 rows, 28 actions, no second mutation")

    def test_cancellation_receipt_keeps_last_command_and_no_second_event(self):
        target,progress=self.live()
        key=uid()
        cmd=dict(reason='Annuler la demande')
        result=self.c('CancelRun',target,progress['revision'],cmd,self.p,key)
        after=self.await_state(target,('cancelled','succeeded','failed'))
        self.assertEqual(after['state'],'cancelled')
        resolved=self.db('SELECT revision,ended_at_ms FROM workflow_runs WHERE run_id=?',target)
        self.assertEqual(resolved[0][0],after['revision'])
        self.assertIsNotNone(resolved[0][1])
        replay=self.c('CancelRun',target,progress['revision'],cmd,self.p,key)
        self.assertEqual(result,replay)
        self.assertEqual(self.receipt(key),result)
        self.assertEqual(self.db('SELECT revision,ended_at_ms FROM workflow_runs WHERE run_id=?',target),resolved)
        self.assertEqual(self.db('SELECT COUNT(*) FROM command_receipts WHERE command_id=?',key),[(1,)])
        self.assertEqual(self.db('SELECT COUNT(*) FROM events WHERE command_id=?',key),[(1,)])
        self.check_refused(lambda:self.c('CancelRun',target,progress['revision'],dict(reason='Autre motif'),self.p,key),
                           'IdempotencyConflict')
        self.assertEqual(self.db('SELECT COUNT(*) FROM model_calls'),[(0,)])

    def test_submission_receipt_after_later_message_is_not_a_new_send(self):
        thread=uid()
        job=uid()
        initial=dict(body='Régularisation de mars',audience='project')
        first=self.c('SendHumanMessage',thread,0,initial,self.p,job)
        self.c('SendHumanMessage',thread,1,dict(body='Pièces corrigées',audience='project',conversation_id=thread),self.p)
        replay=self.c('SendHumanMessage',thread,0,initial,self.p,job)
        self.assertEqual(first,replay)
        self.assertEqual(self.receipt(job),first)
        page=self.q('GetConversation',dict(conversation_id=thread),self.p)
        self.assertEqual(page['conversation']['last_message_preview'],'Pièces corrigées')
        self.assertEqual(page['conversation']['revision'],2)
        original=self.q('GetMessage',dict(message_id=first['result_ref'].split(':',1)[1],conversation_id=thread),self.p)
        self.assertEqual((original['body'],original['command_receipt_id']),('Régularisation de mars',first['receipt_id']))
        self.assertEqual(self.db('SELECT COUNT(*) FROM conversation_messages WHERE conversation_id=?',thread),[(2,)])

    def test_title_and_query_literal_in_one_page_and_several_pages(self):
        thread=uid()
        texts=['Dépenses _20%', 'Frais de train', 'Référence _20% payée', 'X201 témoin', 'Clôturé']
        for rev,body in enumerate(texts):
            self.c('SendHumanMessage',thread,rev,dict(body=body,audience='project'),self.p)
        hits=self.pages('SearchConversations',self.p,dict(query='_20%'),size=1,field='matching_messages')
        self.assertCountEqual([h['body'] for h in hits],[texts[0],texts[2]])
        self.assertEqual(len({h['message_id'] for h in hits}),2)
        self.assertTrue(all(h['conversation_id']==thread for h in hits))
        result=self.q('SearchConversations',dict(query='_20%',page_size=20),self.p)
        self.assertEqual([x['conversation_id'] for x in result['items']],[thread])
        self.assertCountEqual(result['matching_messages'],hits)
        self.assertEqual(self.db('SELECT COUNT(*) FROM conversation_messages WHERE conversation_id=?',thread),[(5,)])


if __name__=='__main__':
    unittest.main(verbosity=2)

