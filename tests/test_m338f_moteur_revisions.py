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


import hashlib  # noqa: E402


class Revisions(Local):
    def setUp(self):
        super().setUp()
        self.p=self.client.create_project('Vente')
        self.file=self.folder/'Ventes – janvier.csv'
        src=dict(kind='directory',label='Collecte',path_or_uri=str(self.folder),read_only=True)
        edit=dict(name='Vente',description='Rapprochement',weight=1,primary_root_path=str(self.folder),
                  sources=[src],repositories=[],settings_json={})
        self.c('ReviseProject',self.p,1,edit,self.p)
        self.file.write_bytes('mois,montant\nMars,14\nAvril,39\n'.encode())

    def send(self,target,cid,**opts):
        body=dict(source=dict(kind='project_file',path=self.file.name),**opts)
        return self.c('ImportAutomationData',target,0,body,self.p,cid)

    def verify_import(self,receipt,target,cid):
        self.assertEqual(receipt['aggregate_id'],target)
        self.assertEqual(receipt['command_id'],cid)
        self.assertEqual(self.receipt(cid),receipt)
        prefix,rev=receipt['result_ref'].split(':',1)
        self.assertEqual(prefix,'automation-data')
        item=self.q('GetAutomationDataRevision',dict(data_revision_id=rev),self.p)
        self.assertEqual(item['validation_receipt_id'],receipt['receipt_id'])
        self.assertEqual(item['data_revision_id'],rev)
        self.assertEqual(self.db('SELECT aggregate_id FROM command_receipts WHERE command_id=?',cid),[(target,)])
        self.assertEqual(self.db('SELECT row_count FROM automation_data_revisions WHERE data_revision_id=?',rev),
                         [(item['row_count'],)])
        events=self.events(self.p,target,'AutomationDataImported')
        selected=[e for e in events if e['command_id']==cid]
        self.assertEqual(len(selected),1)
        event=selected[0]
        self.assertEqual(event['aggregate_id'],target)
        self.assertEqual(event['payload']['data_revision_id'],rev)
        self.assertEqual(event['payload']['content_hash'],item['content_hash'])
        return item,event

    def test_receipt_is_for_command_target_and_effect_is_for_distinct_revision(self):
        target,cid=uid(),uid()
        receipt=self.send(target,cid)
        item,event=self.verify_import(receipt,target,cid)
        self.assertNotEqual(item['data_revision_id'],target)
        self.assertEqual((event['aggregate_revision'],item['row_count']),(1,2))
        self.assertEqual(item['content_hash'],'sha256:'+hashlib.sha256(self.file.read_bytes()).hexdigest())

    def test_same_id_with_new_target_is_not_a_successful_replay(self):
        target,cid=uid(),uid()
        receipt=self.send(target,cid)
        alternate=uid()
        self.check_refused(lambda:self.send(alternate,cid),'IdempotencyConflict')
        self.assertEqual(self.events(self.p,alternate,'AutomationDataImported'),[])
        self.verify_import(receipt,target,cid)
        self.assertEqual(self.db('SELECT COUNT(*) FROM automation_data_revisions'),[(1,)])

    def test_replay_after_source_is_edited_is_bound_to_the_initial_receipt(self):
        target,cid=uid(),uid()
        first=self.send(target,cid)
        original=self.file.read_bytes()
        self.file.write_text('mois,montant\nJuin,3\n',encoding='utf-8')
        self.assertEqual(self.send(target,cid),first)
        item,_=self.verify_import(first,target,cid)
        self.assertEqual(item['content_hash'],'sha256:'+hashlib.sha256(original).hexdigest())
        self.assertEqual(self.db('SELECT COUNT(*) FROM automation_data_revisions'),[(1,)])
        self.check_refused(lambda:self.send(target,cid,max_rows=1),'IdempotencyConflict')
        self.assertEqual(self.db('SELECT COUNT(*) FROM automation_data_revisions'),[(1,)])

    def test_distinct_aggregates_correct_the_same_import(self):
        a,b,cid1,cid2=uid(),uid(),uid(),uid()
        first,e1=self.verify_import(self.send(a,cid1),a,cid1)
        self.file.write_text('mois,montant\nMars,41\n',encoding='utf-8')
        link=dict(parent_data_revision_ref=first['data_revision_id'],source_binding_id=first['source_binding_id'],
                  correction_provenance_ref='Correction opérateur')
        second,e2=self.verify_import(self.send(b,cid2,**link),b,cid2)
        self.assertEqual(second['parent_data_revision_id'],first['data_revision_id'])
        self.assertEqual((first['row_count'],second['row_count']),(2,1))
        self.assertNotEqual(first['data_revision_id'],second['data_revision_id'])
        self.assertEqual(e2['aggregate_revision'],1)
        self.assertEqual(self.q('GetAutomationDataRevision',dict(source_binding_id=first['source_binding_id']),self.p),second)
        self.assertEqual(self.q('GetAutomationDataRevision',dict(data_revision_id=first['data_revision_id']),self.p),first)
        self.assertEqual(self.db('SELECT COUNT(*) FROM source_bindings'),[(1,)])

    def test_001_reusing_aggregate_with_another_command_preserves_revision_correlation(self):
        target,cid1,cid2=uid(),uid(),uid()
        former=self.send(target,cid1)
        first,e1=self.verify_import(former,target,cid1)
        self.file.write_text('mois,montant\nFévrier,18\n',encoding='utf-8')
        code,response=self.code(lambda:self.send(target,cid2))
        if code:
            self.assertIn(code,('RevisionConflict','IdempotencyConflict','InvalidArgument'))
            self.assertEqual(self.db('SELECT COUNT(*) FROM automation_data_revisions'),[(1,)])
            return
        second,e2=self.verify_import(response,target,cid2)
        self.assertNotEqual(first['data_revision_id'],second['data_revision_id'])
        self.assertEqual(len(self.events(self.p,target,'AutomationDataImported')),2)
        self.assertGreater(e2['aggregate_revision'],e1['aggregate_revision'])
        self.observe(f"distinct commands, same target, second receipt={response['new_revision']}, event={e2['aggregate_revision']}")
        self.assertEqual(response['new_revision'],e2['aggregate_revision'])

    def test_existing_replay_during_an_unrelated_import_is_stable(self):
        first,other,cid1,cid2=uid(),uid(),uid(),uid()
        original=self.send(first,cid1)
        self.file.write_text('mois,montant\nAoût,90\n',encoding='utf-8')
        results=self.race(lambda:self.send(first,cid1),lambda:self.send(other,cid2))
        self.assertEqual([x for x,_ in results],[None,None])
        self.assertEqual(results[0][1],original)
        before,_=self.verify_import(original,first,cid1)
        after,_=self.verify_import(results[1][1],other,cid2)
        self.assertNotEqual(before['content_hash'],after['content_hash'])
        self.assertEqual((before['row_count'],after['row_count']),(2,1))
        self.assertEqual(self.db('SELECT COUNT(*) FROM automation_data_revisions'),[(2,)])

    def test_import_command_refused_before_any_source_or_receipt_exists(self):
        target,cid=uid(),uid()
        self.check_refused(lambda:self.send(target,cid,max_rows=1),'InvalidArgument')
        self.assertEqual(self.db('SELECT COUNT(*) FROM source_bindings'),[(0,)])
        self.assertEqual(self.db('SELECT COUNT(*) FROM command_receipts WHERE command_id=?',cid),[(0,)])
        self.assertEqual(self.events(self.p,target,'AutomationDataImported'),[])
        self.file.write_text('mois,montant\nMai,1\n',encoding='utf-8')
        row,_=self.verify_import(self.send(target,cid,max_rows=1),target,cid)
        self.assertEqual(row['row_count'],1)


if __name__=='__main__':
    unittest.main(verbosity=2)

