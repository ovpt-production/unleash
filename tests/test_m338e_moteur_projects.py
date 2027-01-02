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


class Projects(Local):
    def project(self,name='Atelier d’été',weight=1):
        p=uid()
        receipt=self.c('CreateProject',p,0,dict(name=name,weight=weight,workspace_slug=' PARIS '),p)
        self.assertEqual((receipt['aggregate_id'],receipt['new_revision'],receipt['state']),(p,1,'completed'))
        return p

    def patch(self,name='Comptabilité',path=None):
        return dict(name=name,description='Totaux et août',weight=6,primary_root_path=path,
                    sources=[],repositories=[],settings_json={})

    def test_j0_then_scoped_and_global_listing(self):
        self.assertEqual(self.q('ListProjects'),[])
        self.assertEqual(self.client.run_json('project','list')['result'],[])
        a=self.project(weight=1)
        b=self.client.create_project('Vente')
        self.assertEqual({x['project_id'] for x in self.q('ListProjects')},{a,b})
        self.assertEqual([x['project_id'] for x in self.q('ListProjects',{},b)],[b])
        row=self.q('GetProject',{},a)
        self.assertEqual((row['project_id'],row['name'],row['weight'],row['revision'],row['state']),
                         (a,'Atelier d’été',1,1,'active'))
        self.assertEqual(row['settings_json']['workspace_slug'],'paris')
        self.assertEqual(self.db('SELECT name,weight,revision FROM projects WHERE project_id=?',a),
                         [('Atelier d’été',1,1)])
        self.assertEqual(self.events(a,a,'ProjectCreated')[0]['payload']['name'],row['name'])

    def test_upper_weight_limit_and_rejected_payloads(self):
        p=self.project(weight=10)
        for payload in [dict(name=' '),dict(name='Impossible',weight=11),dict(name='Impossible',weight=0)]:
            other=uid()
            self.check_refused(lambda:self.c('CreateProject',other,0,payload,other),'InvalidArgument')
            self.assertEqual(self.db('SELECT revision FROM projects WHERE project_id=?',other),[])
        self.assertEqual([(x['project_id'],x['weight']) for x in self.q('ListProjects')],[(p,10)])

    def test_command_receipt_and_replay_are_bound_to_single_creation(self):
        p,cid=uid(),uid()
        payload=dict(name='Dépenses',weight=4)
        one=self.c('CreateProject',p,0,payload,p,cid)
        two=self.c('CreateProject',p,0,dict(weight=4,name='Dépenses'),p,cid)
        self.assertEqual(self.receipt(cid),one)
        self.assertEqual(one,two)
        self.check_refused(lambda:self.c('CreateProject',p,0,dict(name='autre'),p,cid),'IdempotencyConflict')
        self.assertEqual(self.db('SELECT name,revision FROM projects WHERE project_id=?',p),[('Dépenses',1)])
        self.assertEqual(len(self.events(p,p,'ProjectCreated')),1)

    def test_double_create_concurrent_same_intention(self):
        p,cid=uid(),uid()
        def create():return self.c('CreateProject',p,0,dict(name='Ensemble'),p,cid)
        responses=self.race(create,create)
        self.assertEqual([e for e,_ in responses],[None,None])
        self.assertEqual(responses[0][1],responses[1][1])
        self.assertEqual(self.db('SELECT name,revision FROM projects WHERE project_id=?',p),[('Ensemble',1)])
        self.assertEqual(len(self.events(p,p,'ProjectCreated')),1)

    def test_one_winner_two_editors_and_after_conflict_reload(self):
        p=self.project()
        values=('Est','Ouest')
        results=self.race(*(lambda v=v:self.c('ReviseProject',p,1,self.patch(v),p) for v in values))
        self.assertCountEqual([v for v,_ in results],[None,'RevisionConflict'])
        winner=next(i for i,(code,_) in enumerate(results) if code is None)
        current=self.q('GetProject',{},p)
        self.assertEqual((current['revision'],current['name']),(2,values[winner]))
        self.assertEqual(self.db('SELECT name, revision FROM projects WHERE project_id=?',p),[(values[winner],2)])
        self.assertEqual(len(self.events(p,p,'ProjectRevised')),1)
        self.c('ReviseProject',p,2,self.patch('Ensemble'),p)
        self.assertEqual(self.q('GetProject',{},p)['revision'],3)
        self.assertEqual(self.db('SELECT name,revision FROM projects WHERE project_id=?',p),[('Ensemble',3)])
        self.observe('1 winner, 1 conflict, 1 successful retry after reload')

    def test_001_creation_and_revision_store_the_same_normalized_name(self):
        p=self.project('  Stock  ')
        before=self.q('GetProject',{},p)['name']
        self.c('ReviseProject',p,1,self.patch('  Stock  '),p)
        after=self.q('GetProject',{},p)['name']
        self.assertEqual(self.db('SELECT name FROM projects WHERE project_id=?',p),[(after,)])
        self.observe(f'CreateProject length {len(before)}, ReviseProject length {len(after)}')
        self.assertEqual(before,after)

    def test_002_revision_event_describes_the_committed_value(self):
        p=self.project()
        self.c('ReviseProject',p,1,self.patch('  Stock  '),p)
        current=self.q('GetProject',{},p)
        first=self.events(p,p,'ProjectRevised')[0]
        self.assertEqual(current['revision'],first['aggregate_revision'])
        self.assertEqual(self.db('SELECT name FROM projects WHERE project_id=?',p),[(current['name'],)])
        self.assertEqual(first['payload']['name'],current['name'])

    def test_directory_adoption_matches_projection_and_deduplicates_true_path(self):
        p=self.project()
        folder=self.folder/'Ventes et dépôts'
        folder.mkdir()
        source=dict(kind='directory',path_or_uri=str(folder),label='Ventes',read_only=True)
        edit=dict(self.patch(),sources=[source],adopt_workspace={'root_path':str(folder)})
        receipt=self.c('ReviseProject',p,1,edit,p)
        ws=receipt['result_ref'].split(':',1)[1]
        self.assertEqual(receipt['result_ref'],'workspace:'+ws)
        self.assertEqual(self.events(p,p,'ProjectRevised')[0]['payload']['adopted_workspace_id'],ws)
        self.assertEqual(self.q('GetProject',{},p)['sources'],[source])
        self.assertEqual(self.q('GetProject',{},p)['settings_json']['workspace_slug'],'paris')
        row=self.q('GetWorkspace',dict(workspace_id=ws),p)
        self.assertEqual((row['project_id'],row['root_path'],row['kind'],row['status']),
                         (p,str(folder.resolve()),'directory','active'))
        edit['adopt_workspace']['root_path']=str(folder)+'/'
        repeat=self.c('ReviseProject',p,2,edit,p)
        self.assertEqual(repeat['result_ref'],receipt['result_ref'])
        self.assertEqual(self.db('SELECT workspace_id,revision FROM workspaces WHERE project_id=?',p),[(ws,1)])
        self.assertEqual(self.q('ListWorkspaces',dict(state='active',kind='directory'),p)['items'],[row])
        self.assertEqual(self.q('ListWorkspaces',dict(state='retired'),p)['items'],[])
        self.observe('2 edits, 1 stable workspace, 1 declared source')

    def test_missing_folder_does_not_commit_new_name_or_revision(self):
        p=self.project()
        edit=dict(self.patch(),adopt_workspace={'root_path':str(self.folder/'unavailable')})
        self.check_refused(lambda:self.c('ReviseProject',p,1,edit,p),'InvalidArgument')
        self.assertEqual(self.db('SELECT name,revision FROM projects WHERE project_id=?',p),[('Atelier d’été',1)])
        self.assertEqual(self.events(p,p,'ProjectRevised'),[])
        self.assertEqual(self.q('ListWorkspaces',{},p)['items'],[])

    def test_folder_reuses_resource_after_project_edit_without_re_adoption(self):
        p=self.project()
        edit=self.patch(path=str(self.folder))
        edit['adopt_workspace']=dict(root_path=str(self.folder))
        response=self.c('ReviseProject',p,1,edit,p)
        wid=response['result_ref'].split(':',1)[1]
        before=self.q('GetWorkspace',dict(workspace_id=wid),p)
        del edit['adopt_workspace']
        edit['description']='dossier satisfait'
        self.c('ReviseProject',p,2,edit,p)
        self.assertEqual(before,self.q('GetWorkspace',dict(workspace_id=wid),p))
        self.assertEqual(self.q('GetProject',{},p)['description'],edit['description'])
        self.assertEqual(self.db('SELECT workspace_id FROM workspaces'),[(wid,)])


if __name__=='__main__':
    unittest.main(verbosity=2)

