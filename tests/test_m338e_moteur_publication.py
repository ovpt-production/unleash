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


    def test_create_save_and_reject_stale_content(self):
        d,key,initial=self.make()
        self.assertEqual(self.q('GetWorkflowDraft',dict(draft_id=d),self.p)['text'],initial)
        update=json.loads(initial)
        update['name']='Mise à jour des ventes'
        edited=json.dumps(update,ensure_ascii=False)
        answer=self.c('SaveWorkflowDraft',d,1,dict(text=edited),self.p)
        self.assertEqual(answer['new_revision'],2)
        self.check_refused(lambda:self.c('SaveWorkflowDraft',d,1,dict(text=initial),self.p),'RevisionConflict')
        item=self.q('GetWorkflowDraft',dict(draft_id=d),self.p)
        self.assertEqual((item['project_id'],item['revision'],item['text']),(self.p,2,edited))
        self.assertEqual(self.db('SELECT text_utf8,revision FROM workflow_drafts WHERE draft_id=?',d),[(edited.encode(),2)])

    def test_simultaneous_draft_revisions(self):
        d,key,initial=self.make()
        edits=[initial+'\n',initial+'\n\n']
        results=self.race(*(lambda value=v:self.c('SaveWorkflowDraft',d,1,dict(text=value),self.p) for v in edits))
        self.assertCountEqual([c for c,_ in results],[None,'RevisionConflict'])
        expected=edits[next(i for i,(code,_) in enumerate(results) if code is None)]
        self.assertEqual(self.db('SELECT text_utf8,revision FROM workflow_drafts WHERE draft_id=?',d),
                         [(expected.encode(),2)])
        self.assertEqual(self.q('GetWorkflowDraft',dict(draft_id=d),self.p)['text'],expected)

    def test_revision_and_explicit_null_are_required_for_validation(self):
        d,key,_=self.make()
        for args in [dict(draft_id=d,draft_revision=1),dict(draft_id=d,draft_revision=0,catalogue_snapshot_ref=None)]:
            vid=uid()
            self.check_refused(lambda:self.c('ValidateWorkflowDraft',vid,0,args,self.p),'InvalidArgument')
            self.assertEqual(self.db('SELECT validation_report_id FROM workflow_validation_reports WHERE validation_report_id=?',vid),[])
        v=self.validation(d)
        self.assertEqual(v['status'],'valid')
        repeated=self.validation(d,1,v['catalogue_snapshot_ref'])
        self.assertEqual((repeated['status'],repeated['normalized_digest'],repeated['catalogue_snapshot_ref']),
                         ('valid',v['normalized_digest'],v['catalogue_snapshot_ref']))

    def test_publication_round_trip_by_key_and_by_id(self):
        d,key,_,v,record=self.workflow()
        direct=self.q('GetWorkflowVersion',dict(workflow_version_id=record['workflow_version_id']),self.p)
        self.assertEqual(direct,record)
        again=self.q('GetWorkflowVersion',dict(workflow_id=key,version=1,workflow_version_id=record['workflow_version_id']),self.p)
        self.assertEqual(record,again)
        self.assertEqual(self.db('SELECT workflow_id,version,validation_report_id FROM workflow_publication_versions'),
                         [(key,1,v['validation_report_id'])])
        self.assertEqual(self.db('SELECT COUNT(*) FROM workflow_runs'),[(0,)])

    def test_007_identifier_must_not_erase_contradictory_workflow_coordinates(self):
        _,key,_,_,record=self.workflow()
        other=key+'-autre'
        self.check_refused(lambda:self.q('GetWorkflowVersion',dict(workflow_id=other,version=8),self.p),
                           'NotFoundOrHidden','InvalidArgument')
        conflict=dict(workflow_version_id=record['workflow_version_id'],workflow_id=other,version=8)
        error,result=self.code(lambda:self.q('GetWorkflowVersion',conflict,self.p))
        if not error:
            self.assertEqual(result,record)
            self.observe(f"requested version 8, received version {result['version']}, other workflow ignored")
        self.assertIn(error,('NotFoundOrHidden','InvalidArgument','ContractViolation'))

    def test_007_two_existing_workflow_coordinates_may_not_refer_to_another_version(self):
        _,first,_,_,a=self.workflow()
        _,second,_,_,b=self.workflow('intermediate')
        self.assertNotEqual(first,second)
        self.assertNotEqual(a['workflow_version_id'],b['workflow_version_id'])
        query=dict(workflow_version_id=a['workflow_version_id'],workflow_id=second,version=1)
        error,result=self.code(lambda:self.q('GetWorkflowVersion',query,self.p))
        if not error:
            self.assertEqual(result,a)
        self.assertIn(error,('NotFoundOrHidden','InvalidArgument','ContractViolation'))

    def test_paged_workflow_and_draft_listings_keep_the_right_versions(self):
        first=self.workflow()
        second=self.workflow('intermediate')
        expected={first[-1]['workflow_version_id'],second[-1]['workflow_version_id']}
        self.assertEqual({x['workflow_version_id'] for x in self.pages('ListWorkflows',self.p)},expected)
        visible=self.q('ListWorkflows',dict(visibility='published'),self.p)
        self.assertEqual({x['workflow_version_id'] for x in visible['items']},expected)
        drafts=self.q('ListWorkflows',dict(visibility='draft'),self.p)
        self.assertGreater(len(drafts['action_catalogue']),0)
        self.assertEqual(len(drafts['items']),2)
        self.assertEqual(self.q('ListWorkflows',dict(visibility='revoked'),self.p)['items'],[])

    def test_report_for_another_draft_cannot_publish(self):
        d,key,_=self.make()
        other,_,_=self.make('intermediate')
        v=self.validation(other)
        self.check_refused(lambda:self.publish(d,key,v),'InvalidArgument','ContractViolation','RevisionConflict')
        self.assertEqual(self.db('SELECT COUNT(*) FROM workflow_publication_versions'),[(0,)])
        self.assertEqual(self.q('ListWorkflows',{},self.p)['items'],[])

    def test_stale_report_after_save_cannot_publish(self):
        d,key,text=self.make()
        v=self.validation(d)
        self.c('SaveWorkflowDraft',d,1,dict(text=text+'\n'),self.p)
        self.check_refused(lambda:self.publish(d,key,v),'InvalidArgument','ContractViolation','RevisionConflict')
        self.assertEqual(self.db('SELECT COUNT(*) FROM workflow_publication_versions'),[(0,)])
        current=self.validation(d,2)
        self.assertEqual(current['draft_revision'],2)
        self.assertEqual(self.publish(d,key,current)['validation_report_id'],current['validation_report_id'])

    def test_invalid_definition_and_repair_in_place(self):
        d,key,text=self.make()
        self.c('SaveWorkflowDraft',d,1,dict(text='{"broken":'),self.p)
        bad=self.validation(d,2)
        self.assertNotEqual(bad['status'],'valid')
        self.assertGreater(len(bad['diagnostics']),0)
        self.c('SaveWorkflowDraft',d,2,dict(text=text),self.p)
        repaired=self.validation(d,3)
        self.assertEqual(repaired['status'],'valid')
        self.assertNotEqual(bad['validation_report_id'],repaired['validation_report_id'])
        self.assertEqual(self.publish(d,key,repaired)['workflow_id'],key)


if __name__=='__main__':
    unittest.main(verbosity=2)

