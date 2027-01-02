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
import html  # noqa: E402


class Reports(Local):
    def setUp(self):
        super().setUp()
        self.p=self.client.create_project('Rentrée')
        self.m,_=self.client.assign_mission(self.p)

    def create(self,subject_kind='mission',subject_id=None,fmt='json',sections=None):
        target=subject_id or self.m
        data=dict(subject=dict(kind=subject_kind,id=target),format=fmt,include_model_summary=False)
        if sections is not None:
            data['sections']=sections
        response=self.c('CreateReportSnapshot',uid(),0,data,self.p)
        self.assertEqual(response['state'],'completed')
        ref=response['result_ref']
        self.assertTrue(ref.startswith('report:'))
        rid=ref.split(':')[1]
        record=self.q('GetReportSnapshot',dict(report_id=rid),self.p)
        self.assertEqual((record['report_id'],record['project_id'],record['subject_kind'],record['subject_id']),
                         (rid,self.p,subject_kind,target))
        self.assertEqual((record['command_receipt_id'],record['format']),(response['receipt_id'],fmt))
        self.assertEqual(self.db('SELECT subject_kind,subject_id,content_hash FROM report_snapshots WHERE report_id=?',rid),
                         [(subject_kind,target,record['content_hash'])])
        return record

    def export(self,record,fmt,with_refs=False):
        rid=record['report_id']
        receipt=self.c('ExportReport',uid(),0,dict(report_id=rid,format=fmt,include_evidence_refs=with_refs),self.p)
        kind,eid,artifact=receipt['result_ref'].split(':',2)
        self.assertEqual(kind,'export')
        rows=self.db("SELECT relative_path,byte_length FROM object_records WHERE object_hash=? AND state='live'",artifact)
        self.assertEqual(len(rows),1)
        rel,n=rows[0]
        files=[f for f in self.session.data_root.rglob(Path(rel).name) if str(f).endswith('/'+rel)]
        self.assertEqual(len(files),1)
        raw=files[0].read_bytes()
        self.assertEqual((len(raw),'sha256:'+hashlib.sha256(raw).hexdigest()),(n,artifact))
        obj=json.loads(raw)
        self.assertEqual((obj['kind'],obj['report_id'],obj['export_id'],obj['format']),('report_export',rid,eid,fmt))
        self.assertEqual((obj['as_of_sequence'],obj['as_of_stream_id']),(record['as_of_sequence'],record['as_of_stream_id']))
        self.assertEqual(obj['include_evidence_refs'],with_refs)
        self.assertEqual(len(obj['manifest_files']),1)
        manifest=obj['manifest_files'][0]
        text=obj['report_content']
        self.assertEqual((manifest['byte_length'],manifest['sha256']),
                         (len(text.encode()),'sha256:'+hashlib.sha256(text.encode()).hexdigest()))
        return text

    def test_snapshot_identity_survives_three_formats_and_reopen(self):
        report=self.create()
        for fmt in ('json','markdown','html'):
            text=self.export(report,fmt)
            if fmt=='json':
                doc=json.loads(text)
            if fmt=='markdown':
                doc=json.loads(text.split('~~~json' if '~~~json' in text else chr(96)*3+'json')[1].split(chr(96)*3)[0])
            if fmt=='html':
                doc=json.loads(html.unescape(text.split('<pre>')[1].split('</pre>')[0]))
            self.assertEqual(doc['report_id'],report['report_id'])
            self.assertEqual(doc['subject'],dict(id=self.m,kind='mission'))
            self.assertEqual(doc['as_of_cursor']['sequence'],report['as_of_sequence'])
            self.assertEqual(doc['sections'],report['sections'])
        self.assertEqual(self.q('GetReportSnapshot',dict(report_id=report['report_id']),self.p),report)
        self.assertEqual(self.db("SELECT COUNT(*) FROM object_references WHERE owner_kind='artifact_export'"),[(3,)])
        self.observe('3 export payloads reopened, exact subject and manifest bytes verified')

    def test_snapshot_before_and_after_pause(self):
        before=self.create()
        self.c('PauseMission',self.m,1,dict(reason='Attente'),self.p)
        after=self.create()
        self.assertNotEqual(before['report_id'],after['report_id'])
        self.assertLess(before['as_of_sequence'],after['as_of_sequence'])
        self.assertNotEqual(before['content_hash'],after['content_hash'])
        self.assertEqual(self.q('GetReportSnapshot',dict(report_id=before['report_id']),self.p),before)
        diff=self.q('CompareReports',dict(left_report_id=before['report_id'],right_report_id=after['report_id']),self.p)
        self.assertEqual((diff['left_report_id'],diff['right_report_id']),(before['report_id'],after['report_id']))
        self.assertEqual(self.db('SELECT state,revision FROM missions WHERE mission_id=?',self.m),[('paused',2)])

    def test_listing_by_subject_and_format_with_cursor(self):
        self.assertEqual(self.q('ListReports',{},self.p)['items'],[])
        project=self.create('project',self.p)
        mission=self.create('mission',self.m)
        ids=[project['report_id'],mission['report_id']]
        self.assertCountEqual([row['report_id'] for row in self.pages('ListReports',self.p)],ids)
        for kind,sid,want in [('project',self.p,ids[0]),('mission',self.m,ids[1])]:
            result=self.pages('ListReports',self.p,dict(subject_kind=kind,subject_id=sid,format='json'))
            self.assertEqual([x['report_id'] for x in result],[want])
        self.assertEqual(self.pages('ListReports',self.p,dict(format='markdown')),[])

    def test_activity_and_costs_do_not_invent_zero(self):
        report=self.create(sections=['costs','evidence','uncertainties'])
        self.assertEqual(report['sections']['costs']['coverage'],'none_recorded')
        self.assertIsNone(self.q('ListReports',{},self.p)['items'][0].get('cost_summary'))
        self.assertEqual(self.db('SELECT COUNT(*) FROM model_calls'),[(0,)])
        doc=json.loads(self.export(report,'json',True))
        self.assertEqual(doc['sections']['costs']['coverage'],'none_recorded')

    def test_012_incomplete_flat_target_must_not_silently_switch_to_project(self):
        code,r=self.code(lambda:self.c('CreateReportSnapshot',uid(),0,
            dict(subject_id=self.m,format='json',include_model_summary=False),self.p))
        if not code:
            rid=r['result_ref'].split(':',1)[1]
            record=self.q('GetReportSnapshot',dict(report_id=rid),self.p)
            self.assertEqual(self.db('SELECT subject_id FROM report_snapshots WHERE report_id=?',rid),[(record['subject_id'],)])
            self.observe('mission ID provided without category, recorded subject='+record['subject_kind'])
            self.assertEqual(record['subject_id'],self.m)
        else:
            self.assertIn(code,('InvalidArgument','ContractViolation'))
            self.assertEqual(self.db('SELECT COUNT(*) FROM report_snapshots'),[(0,)])

    def test_013_contradictory_structured_and_flat_targets_should_fail(self):
        body=dict(subject_kind='project',subject_id=self.p,subject=dict(kind='mission',id=self.m),
                  format='json',include_model_summary=False)
        code,r=self.code(lambda:self.c('CreateReportSnapshot',uid(),0,body,self.p))
        if r:
            rid=r['result_ref'].split(':',1)[1]
            item=self.q('GetReportSnapshot',dict(report_id=rid),self.p)
            self.assertEqual(self.db('SELECT subject_kind,subject_id FROM report_snapshots WHERE report_id=?',rid),
                             [(item['subject_kind'],item['subject_id'])])
            self.observe('structured and flat subjects conflict, recorded subject='+item['subject_kind'])
        self.assertIn(code,('InvalidArgument','ContractViolation'))

    def test_stated_flat_target_round_trip(self):
        data=dict(subject_kind='mission',subject_id=self.m,format='json',include_model_summary=False)
        receipt=self.c('CreateReportSnapshot',uid(),0,data,self.p)
        rid=receipt['result_ref'].split(':',1)[1]
        item=self.q('GetReportSnapshot',dict(report_id=rid),self.p)
        self.assertEqual((item['subject_kind'],item['subject_id']),('mission',self.m))

    def test_report_idempotency_after_intervening_command(self):
        aggregate,request=uid(),uid()
        data=dict(subject_kind='mission',subject_id=self.m,format='json',include_model_summary=False)
        first=self.c('CreateReportSnapshot',aggregate,0,data,self.p,request)
        self.c('PauseMission',self.m,1,dict(reason='Attente'),self.p)
        second=self.c('CreateReportSnapshot',aggregate,0,data,self.p,request)
        self.assertEqual(first,second)
        self.assertEqual(self.db('SELECT COUNT(*) FROM report_snapshots'),[(1,)])
        self.assertEqual(self.receipt(request),first)


if __name__=='__main__':
    unittest.main(verbosity=2)

