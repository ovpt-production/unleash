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


class GoalsAndMissions(Local):
    def setUp(self):
        super().setUp()
        self.p=self.client.create_project('Rentrée')

    def goal(self,title='Résumé de rentrée'):
        g=uid()
        fields=dict(title=title,completion_policy='human',definition_ref='rapport',criteria=['Cohérence'],
                    constraints=['Une page'],priority=2)
        r=self.c('CreateGoal',g,0,fields,self.p)
        self.assertEqual((r['state'],r['new_revision'],r['result_ref']),('completed',1,'goal:'+g))
        return g

    def assign(self,state='active',g=None):
        m=uid()
        fields=dict(completion_policy='mechanical',state=state)
        if g:
            fields['goal_id']=g
        r=self.c('AssignMission',m,0,fields,self.p)
        self.assertEqual(r['new_revision'],1)
        self.assertEqual(self.get(m)['state'],state)
        return m

    def get(self,m):
        return self.q('GetMission',dict(mission_id=m),self.p)

    def test_goal_create_edit_no_replacement_on_conflict(self):
        g=self.goal()
        r=self.q('GetGoal',dict(goal_id=g),self.p)
        self.assertEqual((r['title'],r['definition_ref'],r['revision'],r['state']),
                         ('Résumé de rentrée','rapport',1,'draft'))
        self.c('ReviseGoal',g,1,dict(definition_ref='rapport-v2',completion_policy='mechanical'),self.p)
        self.check_refused(lambda:self.c('ReviseGoal',g,1,dict(definition_ref='stale'),self.p),'RevisionConflict')
        item=self.q('GetGoal',dict(goal_id=g),self.p)
        self.assertEqual((item['title'],item['definition_ref'],item['revision'],item['completion_policy']),
                         ('Résumé de rentrée','rapport-v2',2,'mechanical'))
        self.assertEqual(self.db('SELECT definition_ref,revision FROM goals WHERE goal_id=?',g),[('rapport-v2',2)])
        self.assertEqual(len(self.events(self.p,g,'GoalRevised')),1)

    def test_003_all_documented_goal_edits_round_trip(self):
        g=self.goal()
        refused=[]
        changes=[('title','Rapport'),('criteria',['Liste des résultats']),('constraints',['Deux pages']),('priority',1)]
        for field,value in changes:
            previous=self.q('GetGoal',dict(goal_id=g),self.p)
            rc,response=self.code(lambda:self.c('ReviseGoal',g,previous['revision'],{field:value,'reason':'Demande'},self.p))
            if rc:
                self.assertEqual(rc,'InvalidArgument')
                refused.append(field)
                self.assertEqual(self.q('GetGoal',dict(goal_id=g),self.p),previous)
                continue
            self.assertEqual(response['new_revision'],previous['revision']+1)
            events=self.events(self.p,g,'GoalRevised')
            self.assertEqual(len([v for v in events if v['payload'].get(field)==value]),1)
        self.observe('unsupported fields '+','.join(refused))
        self.assertEqual(refused,[])

    def test_004_documented_mission_edits_round_trip(self):
        m=self.assign()
        refused=[]
        for field,value in [('title','Total mensuel'),('mandate','Comparer les factures'),('dependencies',[])]:
            old=self.get(m)
            rc,response=self.code(lambda:self.c('ReviseMission',m,old['revision'],{field:value,'reason':'Demande'},self.p))
            if rc:
                self.assertEqual(rc,'InvalidArgument')
                refused.append(field)
                self.assertEqual(self.get(m),old)
                continue
            self.assertEqual(response['new_revision'],old['revision']+1)
            events=self.events(self.p,m,'MissionRevised')
            self.assertTrue(any(v['payload'].get(field)==value for v in events))
        self.observe('unsupported fields '+','.join(refused))
        self.assertEqual(refused,[])

    def test_create_goal_rejects_empty_title_without_residue(self):
        for title in ('','  '):
            g=uid()
            self.check_refused(lambda:self.c('CreateGoal',g,0,dict(title=title,completion_policy='human',
                               definition_ref='reference'),self.p),'InvalidArgument')
            self.check_refused(lambda:self.q('GetGoal',dict(goal_id=g),self.p),'NotFoundOrHidden')
            self.assertEqual(self.db('SELECT revision FROM goals WHERE goal_id=?',g),[])
        self.assertEqual(self.q('ListGoals',{},self.p)['items'],[])

    def test_goal_paging_and_filter_return_exact_entities(self):
        targets=[self.goal('Lot '+str(i)) for i in range(3)]
        self.assertCountEqual([row['goal_id'] for row in self.pages('ListGoals',self.p,dict(state='draft'))],targets)
        self.assertEqual(self.pages('ListGoals',self.p,dict(state='cancelled')),[])
        self.assertEqual(len(self.db('SELECT goal_id FROM goals WHERE project_id=?',self.p)),3)

    def test_pause_resume_cancel_and_replay_old_request(self):
        m=self.assign()
        original=uid()
        first=self.c('PauseMission',m,1,dict(reason='En attente'),self.p,original)
        self.assertEqual(self.get(m)['state'],'paused')
        self.check_refused(lambda:self.c('ResumeMission',m,1,dict(reason='Erreur'),self.p),'RevisionConflict')
        self.assertEqual(self.get(m)['revision'],2)
        self.c('ResumeMission',m,2,dict(reason='Go'),self.p)
        self.assertEqual(self.get(m)['state'],'active')
        replay=self.c('PauseMission',m,1,dict(reason='En attente'),self.p,original)
        self.assertEqual(replay,first)
        self.assertEqual(self.get(m)['state'],'active')
        self.c('CancelMission',m,3,dict(reason='Terminé'),self.p)
        self.check_refused(lambda:self.c('ResumeMission',m,4,dict(reason='Nouvel essai'),self.p),'ContractViolation')
        self.assertEqual(self.db('SELECT state,revision FROM missions WHERE mission_id=?',m),[('cancelled',4)])
        self.assertEqual(len(self.events(self.p,m,'MissionPaused')),1)

    def test_transitions_for_unstarted_missions(self):
        for state in ('proposed','ready'):
            m=self.assign(state)
            self.check_refused(lambda:self.c('PauseMission',m,1,dict(reason='Inactif'),self.p),'ContractViolation')
            self.assertEqual(self.get(m)['state'],state)
            self.c('CancelMission',m,1,dict(reason='Terminé'),self.p)
            self.assertEqual(self.get(m)['state'],'cancelled')
            self.assertEqual(self.db('SELECT state,revision FROM missions WHERE mission_id=?',m),[('cancelled',2)])

    def test_revision_and_working_policy_change(self):
        m=self.assign()
        self.c('ReviseMission',m,1,dict(completion_policy='human'),self.p)
        self.assertEqual(self.get(m)['completion_policy'],'human')
        self.check_refused(lambda:self.c('ReviseMission',m,1,dict(completion_policy='mechanical'),self.p),'RevisionConflict')
        self.assertEqual(self.db('SELECT completion_policy,revision FROM missions WHERE mission_id=?',m),[('human',2)])

    def test_assignment_alternate_paths_and_state_paging(self):
        g=self.goal()
        ms={state:self.assign(state,g) for state in ('proposed','ready','active')}
        unrelated=self.assign()
        self.assertCountEqual([r['mission_id'] for r in self.pages('ListMissions',self.p,dict(goal_id=g))],list(ms.values()))
        self.assertCountEqual([r['mission_id'] for r in self.pages('ListMissions',self.p,dict(state='active'))],
                              [ms['active'],unrelated])
        self.assertEqual(self.pages('ListMissions',self.p,dict(state='cancelled')),[])
        for payload in [dict(page_size=0),dict(page_size=101),dict(opaque_cursor='wrong'),dict(state='none')]:
            self.check_refused(lambda:self.q('ListMissions',payload,self.p),'InvalidArgument')
        self.assertEqual(len(self.db('SELECT mission_id FROM missions')),4)

    def test_invalid_assignments_leave_no_record(self):
        for invalid in [dict(completion_policy='unknown'),dict(state='paused'),dict(state='succeeded')]:
            m=uid()
            self.check_refused(lambda:self.c('AssignMission',m,0,invalid,self.p),'InvalidArgument')
            self.assertEqual(self.db('SELECT revision FROM missions WHERE mission_id=?',m),[])
        self.assertEqual(self.q('ListMissions',{},self.p)['items'],[])

    def test_concurrent_mission_transition_only_one_effect(self):
        m=self.assign()
        def issue(op):
            return self.c(op,m,1,dict(reason='Ensemble'),self.p)
        results=self.race(lambda:issue('PauseMission'),lambda:issue('CancelMission'))
        self.assertCountEqual([k for k,_ in results],[None,'RevisionConflict'])
        expected='paused' if results[0][0] is None else 'cancelled'
        item=self.get(m)
        self.assertEqual((item['state'],item['revision']),(expected,2))
        self.assertEqual(self.db('SELECT state,revision FROM missions WHERE mission_id=?',m),[(expected,2)])
        self.assertEqual(len(self.db("SELECT event_id FROM events WHERE aggregate_id=? AND aggregate_revision=2",m)),1)

    def test_dependency_cycle_rejected_with_exact_graph_retained(self):
        a,b,c=self.assign(),self.assign(),self.assign()
        def link(source,target,name):
            key=uid()
            self.c('RequestDependency',key,0,dict(producer_mission_id=source,consumer_mission_id=target,
                   expected_resource_ref=name,condition={'state':'ready'}),self.p)
            return key
        ab=link(a,b,'charges.csv')
        bc=link(b,c,'totaux.csv')
        self.check_refused(lambda:link(c,a,'cycle.csv'),'ContractViolation')
        self.check_refused(lambda:link(a,a,'self.csv'),'ContractViolation','InvalidArgument')
        self.assertEqual(self.q('GetDependency',dict(dependency_id=ab),self.p)['expected_resource_ref'],'charges.csv')
        self.assertEqual(len(self.db('SELECT dependency_id FROM dependency_edges WHERE project_id=?',self.p)),2)
        self.assertCountEqual([x['dependency_id'] for x in self.pages('ListDependencies',self.p)],[ab,bc])
        self.assertEqual([x['dependency_id'] for x in self.pages('ListDependencies',self.p,dict(consumer_mission_id=b))],[ab])


if __name__=='__main__':
    unittest.main(verbosity=2)

