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


class Guided(Local):
    def setUp(self):
        super().setUp()
        self.p=self.client.create_project('Vente')
        self.template='template.replay-rows'

    def draft(self,name='Clôture',**fields):
        key=uid()
        payload=dict(template_id=self.template,name=name,goal='Rapprocher les mouvements',
                     completion_criteria=['Totaux vérifiés'],model_policy='forbidden',budget_micros=0)
        payload.update(fields)
        receipt=self.c('CreateGuidedSetupDraft',key,0,payload,self.p)
        self.assertEqual((receipt['new_revision'],receipt['state'],receipt['result_ref']),(1,'completed','guided-draft:'+key))
        return key

    def read(self,key,**args):
        return self.q('GetGuidedSetupDraft',dict(draft_id=key,**args),self.p)

    def verify(self,key,rev):
        receipt=self.c('ValidateGuidedSetup',key,rev,dict(draft_id=key,template_id=self.template),self.p)
        value=self.q('GetGuidedSetupValidation',dict(draft_id=key,draft_revision=rev),self.p)
        self.assertEqual(value['draft_id'],key)
        self.assertEqual(value['draft_revision'],rev)
        self.assertEqual(receipt['result_ref'],'guided-validation:'+value['validation_id'])
        self.assertEqual(self.q('GetGuidedSetupValidation',dict(validation_id=value['validation_id']),self.p),value)
        return value

    def ready(self,key,rev=1):
        row=self.read(key,revision=rev)
        v=self.verify(key,rev)
        pre=self.q('GetSetupPreview',dict(draft_id=key,draft_revision=rev,template_id=self.template),self.p)
        self.assertEqual((v['status'],v['content_hash'],v['preview_digest']),('valid',row['content_hash'],pre['preview_digest']))
        self.assertEqual((pre['source_mode'],pre['draft_id']),('replay',key))
        return dict(draft_id=key,template_id=self.template,draft_revision=rev,validation_id=v['validation_id'],
                    content_hash=row['content_hash'],preview_digest=v['preview_digest'],model_policy='forbidden')

    def test_j0_discovery_pagination_and_version(self):
        templates=self.pages('ListGuidedTemplates',self.p,size=2)
        names=[v['template_id'] for v in templates]
        self.assertEqual(len(names),len(set(names)))
        self.assertEqual(names[0],'template.reconcile-csv')
        self.assertIn(self.template,names)
        self.assertEqual(self.pages('ListGuidedTemplates',self.p,dict(scope_kind='project')),[])
        t=next(x for x in templates if x['template_id']==self.template)
        key=self.draft(template_digest=t['digest'],template_version_id=self.template+'@'+str(t['version']))
        row=self.read(key)
        self.assertEqual(row['template_version_id'],self.template+'@'+str(t['version']))
        self.assertEqual((row['goal'],row['completion_criteria'],row['budget_micros']),
                         ('Rapprocher les mouvements',['Totaux vérifiés'],0))
        other=next(x for x in templates if x['template_id']=='template.reconcile-csv')
        self.check_refused(lambda:self.draft(template_digest=other['digest']),'ContractViolation')
        self.check_refused(lambda:self.draft(template_version_id='template.reconcile-csv@1'),'InvalidArgument')
        self.assertEqual(self.db('SELECT COUNT(*) FROM guided_setup_drafts'),[(1,)])

    def test_empty_goal_and_criteria_have_specific_diagnostics(self):
        d=self.draft(goal='',completion_criteria=[])
        v=self.verify(d,1)
        self.assertEqual(v['status'],'invalid')
        self.assertEqual({x['code'] for x in v['diagnostics']},{'GOAL_TITLE_REQUIRED','GOAL_CRITERIA_REQUIRED'})
        self.assertEqual(self.db('SELECT COUNT(*) FROM guided_setup_applications'),[(0,)])
        self.assertEqual(self.q('ListGoals',{},self.p)['items'],[])

    def test_005_blank_criteria_do_not_validate(self):
        d=self.draft(completion_criteria=[' ','\t'])
        v=self.verify(d,1)
        self.observe('all criteria blank, validation='+v['status'])
        self.assertEqual(v['status'],'invalid')

    def test_rename_keeps_data_then_explicit_null_clears(self):
        d=self.draft(parameters={'period':'mars','limit':12},sources=['Tableur'],policy_refs=[])
        original=self.read(d)
        self.c('SaveGuidedSetupDraft',d,1,dict(name='Revue'),self.p)
        changed=self.read(d,revision=2)
        self.assertEqual(changed['name'],'Revue')
        for field in ('parameters','sources','goal','completion_criteria','model_policy','budget_micros'):
            self.assertEqual(changed.get(field),original.get(field))
        cleared=dict(name=None,goal=None,completion_criteria=None,parameters=None,sources=None,budget_micros=None,policy_refs=None)
        self.c('SaveGuidedSetupDraft',d,2,cleared,self.p)
        final=self.read(d)
        self.assertEqual((final['revision'],final['name'],final['goal'],final['completion_criteria'],final['sources'],
                          final['parameters'],final.get('budget_micros')),(3,'','',[],[],{},None))
        self.assertNotEqual(final['content_hash'],original['content_hash'])
        self.assertEqual(self.verify(d,3)['status'],'invalid')

    def test_block_stale_validation_and_old_revision_after_save(self):
        d=self.draft()
        old=self.ready(d)
        self.c('SaveGuidedSetupDraft',d,1,dict(goal='Revue différente'),self.p)
        self.check_refused(lambda:self.read(d,revision=1),'RevisionConflict')
        self.check_refused(lambda:self.q('GetSetupPreview',dict(draft_id=d,draft_revision=1),self.p),'RevisionConflict')
        self.check_refused(lambda:self.c('SaveGuidedSetupDraft',d,1,dict(name='Perdu'),self.p),'RevisionConflict')
        self.check_refused(lambda:self.c('ApplyGuidedSetup',d,1,old,self.p),'ContractViolation','RevisionConflict')
        self.assertEqual(self.read(d)['goal'],'Revue différente')
        self.assertEqual(self.db('SELECT COUNT(*) FROM guided_setup_applications'),[(0,)])
        new=self.ready(d,2)
        self.assertNotEqual(old['preview_digest'],new['preview_digest'])
        self.assertNotEqual(old['content_hash'],new['content_hash'])
        self.c('ApplyGuidedSetup',d,2,new,self.p)
        self.assertEqual(self.read(d)['state'],'applied')

    def test_reject_foreign_draft_and_preview_without_side_effects(self):
        one,two=self.draft(),self.draft(goal='Autre objectif')
        a,b=self.ready(one),self.ready(two)
        self.check_refused(lambda:self.q('GetSetupPreview',dict(draft_id=one,template_id='template.reconcile-csv'),self.p),'InvalidArgument')
        self.check_refused(lambda:self.q('GetGuidedSetupValidation',dict(draft_id=two,validation_id=a['validation_id']),self.p),
                           'InvalidArgument','NotFoundOrHidden')
        for item in [dict(a,validation_id=b['validation_id']),dict(a,content_hash=b['content_hash']),
                     dict(a,preview_digest=b['preview_digest']),dict(a,draft_revision=2),dict(a,template_id='wrong')]:
            self.check_refused(lambda:self.c('ApplyGuidedSetup',one,1,item,self.p),
                               'InvalidArgument','ContractViolation','RevisionConflict','NotFoundOrHidden')
        self.assertEqual(self.db('SELECT COUNT(*) FROM guided_setup_applications'),[(0,)])
        self.assertEqual(self.db('SELECT COUNT(*) FROM goals'),[(0,)])

    def test_application_materializes_one_goal_one_mission_and_zero_runs(self):
        d=self.draft()
        body=self.ready(d)
        idem=uid()
        initial=self.c('ApplyGuidedSetup',d,1,body,self.p,idem)
        again=self.c('ApplyGuidedSetup',d,1,body,self.p,idem)
        distinct=self.c('ApplyGuidedSetup',d,1,body,self.p)
        self.assertEqual(initial,again)
        self.assertEqual(distinct['result_ref'],initial['result_ref'])
        self.assertNotEqual(distinct['command_id'],initial['command_id'])
        state=self.read(d)
        self.assertEqual((state['revision'],state['state'],state['applied_receipt_id']),(2,'applied',initial['receipt_id']))
        g=self.q('ListGoals',{},self.p)['items']
        m=self.q('ListMissions',{},self.p)['items']
        self.assertEqual((len(g),len(m)),(1,1))
        self.assertEqual((g[0]['project_id'],m[0]['goal_id'],g[0]['state'],m[0]['state']),
                         (self.p,g[0]['goal_id'],'active','ready'))
        self.assertEqual(self.db('SELECT goal_id,mission_id,prepared_run_id FROM guided_setup_applications WHERE draft_id=?',d),
                         [(g[0]['goal_id'],m[0]['mission_id'],None)])
        self.assertEqual(self.q('ListRuns',{},self.p)['items'],[])
        self.assertEqual(self.db('SELECT COUNT(*) FROM invocations'),[(0,)])
        self.check_refused(lambda:self.c('SaveGuidedSetupDraft',d,2,dict(name='Forbidden'),self.p),'ContractViolation')
        self.assertEqual(self.read(d),state)

    def test_006_distinct_names_same_document_use_the_applied_draft(self):
        abandoned=self.draft(name='Ancien atelier')
        chosen=self.draft(name='Nouvel atelier')
        self.assertEqual(self.read(abandoned)['content_hash'],self.read(chosen)['content_hash'])
        self.c('ApplyGuidedSetup',chosen,1,self.ready(chosen),self.p)
        g=self.q('ListGoals',{},self.p)['items']
        self.assertEqual(len(g),1)
        self.assertEqual(self.db('SELECT draft_id FROM guided_setup_applications WHERE goal_id=?',g[0]['goal_id']),[(chosen,)])
        self.assertEqual(self.q('GetGoal',dict(goal_id=g[0]['goal_id']),self.p)['title'],g[0]['title'])
        self.observe('goal shows unused draft name='+str(g[0]['title']=='Ancien atelier'))
        self.assertNotEqual(g[0]['title'],'Ancien atelier')

    def test_concurrent_application_creates_exactly_one_pair(self):
        d=self.draft()
        body=self.ready(d)
        def apply():return self.c('ApplyGuidedSetup',d,1,body,self.p)
        responses=self.race(apply,apply)
        self.assertEqual([x for x,_ in responses],[None,None])
        self.assertEqual(responses[0][1]['result_ref'],responses[1][1]['result_ref'])
        for table in ('guided_setup_applications','goals','missions'):
            self.assertEqual(self.db(f'SELECT COUNT(*) FROM {table}'),[(1,)])
        self.assertEqual(self.db('SELECT COUNT(*) FROM workflow_runs'),[(0,)])


if __name__=='__main__':
    unittest.main(verbosity=2)

