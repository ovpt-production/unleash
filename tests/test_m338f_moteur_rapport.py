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


    def report(self,draft,rev=1):
        vid=uid()
        issue=self.c('ValidateWorkflowDraft',vid,0,dict(draft_id=draft,draft_revision=rev,catalogue_snapshot_ref=None),self.p)
        self.assertEqual(issue['result_ref'],'workflow-validation:'+vid)
        bare=self.q('GetWorkflowValidation',dict(validation_report_id=vid),self.p)
        tagged=self.q('GetWorkflowValidation',dict(validation_report_id=issue['result_ref']),self.p)
        self.assertEqual(tagged,bare)
        self.assertEqual((tagged['draft_id'],tagged['draft_revision'],tagged['project_id']),(draft,rev,self.p))
        self.assertEqual(self.db('SELECT validation_report_id FROM workflow_validation_reports WHERE validation_report_id=?',vid),[(vid,)])
        return issue,tagged

    def execute_sim(self,params):
        command=uid()
        receipt=self.c('SimulateWorkflow',uid(),0,params,self.p,command)
        self.assertEqual(self.receipt(command),receipt)
        sim=receipt['result_ref'].split(':',1)[1]
        item=self.q('GetWorkflowSimulation',dict(simulation_id=sim),self.p)
        self.assertEqual(item['command_receipt_id'],receipt['receipt_id'])
        self.assertEqual(self.db('SELECT project_id FROM workflow_simulations WHERE simulation_id=?',sim),[(self.p,)])
        return item

    def test_D031_prefixed_and_plain_references_publish_the_same_verified_document(self):
        d,key,_=self.make()
        receipt,v=self.report(d)
        record=self.publish(d,key,v)
        self.assertEqual(record['validation_report_id'],v['validation_report_id'])
        self.assertEqual(record['content_hash'],v['normalized_digest'])
        self.assertEqual(self.db('SELECT workflow_id,version,validation_report_id FROM workflow_publication_versions'),
                         [(key,1,v['validation_report_id'])])
        self.assertEqual(self.q('GetWorkflowValidation',dict(validation_report_id=receipt['result_ref']),self.p),v)
        self.observe('prefixed, bare and persisted publication references resolve one report')

    def test_prefix_handling_does_not_accept_other_kinds_double_tags_or_empty_key(self):
        d,key,_=self.make()
        receipt,v=self.report(d)
        for ref in ('workflow-validation:','workflow-validation:'+receipt['result_ref'],
                    'report:'+v['validation_report_id'],'workflow-validation:missing'):
            self.check_refused(lambda:self.q('GetWorkflowValidation',dict(validation_report_id=ref),self.p),'InvalidArgument')
        self.assertEqual(self.db('SELECT COUNT(*) FROM workflow_validation_reports'),[(1,)])
        self.assertEqual(self.db('SELECT COUNT(*) FROM workflow_publication_versions'),[(0,)])

    def test_invalid_definition_preserves_diagnostics_under_both_lookup_forms(self):
        d,key,_=self.make()
        self.c('SaveWorkflowDraft',d,1,dict(text='{"broken":'),self.p)
        receipt,v=self.report(d,2)
        self.assertNotEqual(v['status'],'valid')
        self.assertTrue(v['diagnostics'])
        self.assertEqual(self.q('GetWorkflowDraft',dict(draft_id=d),self.p)['text'],'{"broken":')
        self.assertEqual(self.db('SELECT COUNT(*) FROM workflow_publication_versions'),[(0,)])

    def test_after_normalization_old_report_remains_historical_and_new_report_is_usable(self):
        d,key,_=self.make()
        old_ref,old=self.report(d)
        self.c('NormalizeWorkflowDraft',d,1,dict(draft_id=d,draft_revision=1),self.p)
        latest_ref,latest=self.report(d,2)
        self.assertEqual((old['draft_revision'],latest['draft_revision']),(1,2))
        self.assertNotEqual(old['draft_digest'],latest['draft_digest'])
        self.assertEqual(old['normalized_digest'],latest['normalized_digest'])
        self.assertEqual(self.q('GetWorkflowValidation',dict(validation_report_id=old_ref['result_ref']),self.p),old)
        self.check_refused(lambda:self.c('SimulateWorkflow',uid(),0,dict(draft_id=d,
                           validation_report_id=old['validation_report_id']),self.p),'ContractViolation')
        item=self.execute_sim(dict(draft_id=d,validation_report_id=latest['validation_report_id']))
        self.assertEqual(item['source_digest'],latest['draft_digest'])
        self.assertEqual(item['result_status'],'completed')
        self.assertEqual(item['validation_report_id'],latest['validation_report_id'])
        self.assertEqual(self.db('SELECT COUNT(*) FROM workflow_simulations'),[(1,)])

    def test_simulation_in_two_branches_uses_identifiers_of_each_version(self):
        d,key,text=self.make('intermediate')
        receipt,v=self.report(d)
        base=dict(draft_id=d,validation_report_id=v['validation_report_id'],max_paths=10)
        pair=[]
        for status,expected in [('succeeded','audit_deep'),('failed','standard_check')]:
            sim=self.execute_sim(dict(base,fixtures={'results':{'ingest':{'status':status}}}))
            self.assertEqual(sim['result_status'],'completed')
            self.assertEqual([x['node_id'] for x in sim['trace']['steps']],['ingest',expected,'seal'])
            pair.append(sim)
        self.assertNotEqual(pair[0]['simulation_id'],pair[1]['simulation_id'])
        self.assertEqual(self.q('GetWorkflowSimulation',dict(draft_id=d),self.p),pair[1])
        self.assertEqual(self.q('GetWorkflowSimulation',dict(simulation_id=pair[0]['simulation_id']),self.p),pair[0])
        self.assertEqual(self.db('SELECT COUNT(*) FROM model_calls'),[(0,)])

    def test_E010_report_after_tagged_lookup_matches_the_published_version(self):
        d,key,_=self.make()
        receipt,v=self.report(d)
        version=self.publish(d,key,v)
        control=self.execute_sim(dict(workflow_version_id=version['workflow_version_id']))
        self.assertEqual(control['result_status'],'completed')
        self.assertEqual(control['source_digest'],v['normalized_digest'])
        linked=version['validation_report_id']
        self.assertEqual(receipt['result_ref'],'workflow-validation:'+linked)
        body=dict(workflow_version_id=version['workflow_version_id'],validation_report_id=linked)
        code,answer=self.code(lambda:self.c('SimulateWorkflow',uid(),0,body,self.p))
        if code:
            self.assertEqual(code,'ContractViolation')
            self.assertEqual(self.db('SELECT COUNT(*) FROM workflow_simulations'),[(1,)])
        self.assertIsNone(code,'The publication links this report, but the same report cannot be supplied to the simulator')
        self.assertEqual(answer['state'],'completed')


if __name__=='__main__':
    unittest.main(verbosity=2)

