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


import hashlib  # noqa: E402


class Documents(Local):
    def setUp(self):
        super().setUp()
        self.p=self.client.create_project('Vente')
        self.file=self.folder/'Relevé été.csv'
        src=dict(kind='directory',label='Collecte',path_or_uri=str(self.folder),read_only=True)
        edit=dict(name='Vente',description='Rapprochement',weight=1,primary_root_path=str(self.folder),
                  sources=[src],repositories=[],settings_json={})
        self.c('ReviseProject',self.p,1,edit,self.p)
        self.assertEqual(self.q('GetProject',{},self.p)['primary_root_path'],str(self.folder))

    def submit(self,raw,target=None,cid=None,path=None,**args):
        path=path or self.file
        path.write_bytes(raw)
        body=dict(source=dict(kind='project_file',path=path.name),**args)
        receipt=self.c('ImportAutomationData',target or uid(),0,body,self.p,cid)
        ref=receipt['result_ref']
        self.assertTrue(ref.startswith('automation-data:'))
        row=self.q('GetAutomationDataRevision',dict(data_revision_id=ref.split(':')[1]),self.p)
        self.assertEqual('automation-data:'+row['data_revision_id'],ref)
        self.assertEqual(row['validation_receipt_id'],receipt['receipt_id'])
        return receipt,row

    def test_artifact_readback_preserves_quotes_unicode_and_leading_zeroes(self):
        raw='nom,montant\r\n"Été, taxe",000030\r\n"Ligne\nsuivante",001\r\n'.encode()
        receipt,row=self.submit(raw)
        self.assertEqual(row['row_count'],2)
        self.assertEqual(self.q('GetAutomationDataRevision',dict(source_binding_id=row['source_binding_id']),self.p),row)
        self.assertEqual(row['content_hash'],'sha256:'+hashlib.sha256(raw).hexdigest())
        self.assertEqual(self.db('SELECT row_count,content_hash FROM automation_data_revisions'),
                         [(2,row['content_hash'])])
        self.assertEqual(self.db('SELECT COUNT(*) FROM source_bindings WHERE project_id=?',self.p),[(1,)])
        self.assertEqual(self.file.read_bytes(),raw)

    def test_semicolon_import_and_new_revision_by_corrected_content(self):
        _,initial=self.submit('date;prix\nLundi;42,12\nVendredi;0,2\n'.encode(),parser_profile='csv_semicolon')
        first=initial['data_revision_id']
        source=initial['source_binding_id']
        _,latest=self.submit('date;prix\nLundi;39,00\n'.encode(),source_binding_id=source,parser_profile='csv_semicolon',
                             parent_data_revision_ref=first,correction_provenance_ref='Facture corrigée')
        self.assertEqual(latest['parent_data_revision_id'],first)
        self.assertEqual(latest['source_binding_id'],source)
        self.assertEqual(latest['correction_provenance_ref'],'Facture corrigée')
        self.assertNotEqual(latest['content_hash'],initial['content_hash'])
        self.assertEqual((initial['row_count'],latest['row_count']),(2,1))
        self.assertEqual(self.q('GetAutomationDataRevision',dict(source_binding_id=source),self.p),latest)
        self.assertEqual(self.q('GetAutomationDataRevision',dict(data_revision_id=first),self.p),initial)
        self.assertEqual(self.db('SELECT COUNT(*) FROM automation_data_revisions'),[(2,)])

    def test_replay_of_same_command_after_file_change_returns_original_revision(self):
        target,cmd=uid(),uid()
        a,x=self.submit(b'code,name\n1,A\n',target,cmd)
        b,y=self.submit(b'code,name\n2,B\n3,Z\n',target,cmd)
        self.assertEqual(a,b)
        self.assertEqual(x,y)
        self.assertEqual(self.db('SELECT COUNT(*) FROM automation_data_revisions'),[(1,)])
        self.assertEqual(self.db('SELECT COUNT(*) FROM source_bindings'),[(1,)])
        other,z=self.submit(b'code,name\n2,B\n3,Z\n')
        self.assertNotEqual(z['content_hash'],x['content_hash'])
        self.assertEqual(z['row_count'],2)
        self.assertEqual(z['source_binding_id'],x['source_binding_id'])

    def test_broken_rows_leave_no_unusable_source(self):
        for raw in [b'\n',b'A,A\nalpha,beta\n',b'item,amount\nA,20,subtotal\n',b'id,name\n1,\xff\n']:
            code,_=self.code(lambda:self.submit(raw))
            self.assertEqual(code,'InvalidArgument')
            self.assertEqual(self.db('SELECT COUNT(*) FROM automation_data_revisions'),[(0,)])
            self.assertEqual(self.db('SELECT COUNT(*) FROM source_bindings'),[(0,)])
        _,row=self.submit(b'A,B\n1,2\n')
        self.assertEqual(row['row_count'],1)

    def test_maximum_rows_and_parse_profile_require_no_side_effect_on_failure(self):
        raw=b'id,month\n1,April\n2,May\n'
        for invalid in [dict(max_rows=0),dict(max_rows=1),dict(parser_profile='undefined'),dict(schema_ref='{broken')]:
            self.check_refused(lambda:self.submit(raw,**invalid),'InvalidArgument')
        self.assertEqual(self.db('SELECT COUNT(*) FROM automation_data_revisions'),[(0,)])
        _,row=self.submit(raw,max_rows=2)
        self.assertEqual(row['row_count'],2)
        self.assertEqual(self.db('SELECT COUNT(*) FROM automation_data_revisions'),[(1,)])

    def test_empty_header_only_and_missing_file(self):
        self.check_refused(lambda:self.c('ImportAutomationData',uid(),0,
            dict(source=dict(kind='project_file',path='pas-encore.csv')),self.p),'InvalidArgument','NotFoundOrHidden')
        _,row=self.submit(b'id,month\n')
        self.assertEqual(row['row_count'],0)
        self.assertEqual(self.db('SELECT row_count FROM automation_data_revisions'),[(0,)])

    def test_late_selection_cannot_mix_source_and_revision(self):
        _,a=self.submit(b'period,value\nMarch,20\n')
        _,b=self.submit(b'period,value\nJune,30\n',path=self.folder/'Autre.csv')
        self.assertNotEqual(a['source_binding_id'],b['source_binding_id'])
        self.check_refused(lambda:self.q('GetAutomationDataRevision',dict(
            data_revision_id=a['data_revision_id'],source_binding_id=b['source_binding_id']),self.p),
            'InvalidArgument','NotFoundOrHidden')
        self.assertEqual(self.db('SELECT COUNT(*) FROM automation_data_revisions'),[(2,)])

    def test_two_identical_concurrent_imports_have_one_receipt(self):
        target,cmd=uid(),uid()
        self.file.write_bytes(b'code,price\n01,140\n')
        payload=dict(source=dict(kind='project_file',path=self.file.name))
        def go():return self.c('ImportAutomationData',target,0,payload,self.p,cmd)
        attempts=self.race(go,go)
        self.assertEqual(self.db('SELECT COUNT(*) FROM automation_data_revisions'),[(1,)])
        self.assertEqual(self.db('SELECT COUNT(*) FROM source_bindings'),[(1,)])
        self.assertEqual([x for x,_ in attempts],[None,None])
        self.assertEqual(attempts[0][1],attempts[1][1])

    def test_draft_validation_and_edit_revoke_previous_report(self):
        draft=uid()
        content=json.dumps(dict(template_id='template.replay-rows',goal='Bilan',parameters={}))
        data=dict(entry_id='invoice',origin_kind='manual',supported_modes=['replay'],content=content)
        self.c('CreateAutomationDraft',draft,0,data,self.p)
        def read():
            return self.q('GetAutomationDraft',dict(draft_id=draft),self.p)
        a=read()
        self.assertEqual((a['entry_id'],a['supported_modes'],a['revision']),('invoice',['replay'],1))
        r=self.c('ValidateAutomationDraft',draft,1,dict(draft_id=draft,draft_revision=1),self.p)
        self.assertEqual(r['new_revision'],2)
        b=read()
        self.assertTrue(b['validation_report_id'])
        self.check_refused(lambda:self.c('SaveAutomationDraft',draft,1,dict(content='{}'),self.p),'RevisionConflict')
        self.assertEqual(read(),b)
        self.c('SaveAutomationDraft',draft,2,dict(content='{}'),self.p)
        updated=read()
        self.assertEqual(updated['state'],'draft')
        self.assertEqual(updated['revision'],3)
        self.assertNotEqual(updated['content_hash'],a['content_hash'])
        self.assertIsNone(updated.get('validation_report_id'))
        self.assertEqual(self.q('SearchAutomations',dict(mode='replay'),self.p)['items'],[])
        self.assertEqual(self.db('SELECT COUNT(*) FROM workflow_runs'),[(0,)])


if __name__=='__main__':
    unittest.main(verbosity=2)

