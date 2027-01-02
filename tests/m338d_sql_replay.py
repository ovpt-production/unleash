# SPDX-License-Identifier: Apache-2.0
"""M338. SQLite contract tests using the repository schema and original SQL literals.
Run from the root of a clean Unleash checkout with the Python standard library.
No service, database path or product runtime is required.
"""
from functools import lru_cache
from pathlib import Path
import re
import sqlite3
import unittest

STORE = Path(__file__).resolve().parents[1] / 'crates' / 'unleash-store' / 'src'
SCHEMA = (STORE / 'schema.sql').read_text(encoding='utf-8')


@lru_cache(maxsize=None)
def statement(file, first_line):
    """Use the embedded statement verbatim. Fail closed if its location shifted."""
    lines = (STORE / (file + '.rs')).read_text(encoding='utf-8').splitlines(keepends=True)
    literal = re.search(r'"(?=(SELECT|INSERT|DELETE|UPDATE|WITH)\b)', lines[first_line - 1])
    if not literal:
        raise ValueError(f'Update SQL anchor for {file}:{first_line}')
    raw = ''.join(lines[first_line-1:])[literal.end():]
    match = re.match(r'((?:[^"\\]|\\.)*)"', raw, flags=re.DOTALL)
    if not match:
        raise ValueError(f'Incomplete statement {file}:{first_line}')
    return re.sub(r'\\\n[ \t]*', '', match[1]).replace('\\"', '"').replace('\\\\', '\\')


def connection():
    db = sqlite3.connect(':memory:', isolation_level=None)
    db.execute('PRAGMA foreign_keys = ON')
    db.executescript(SCHEMA)
    return db


class Scenario(unittest.TestCase):
    def setUp(self):
        self.db = connection()
        self.addCleanup(self.db.close)
        self.assertEqual(self.db.execute('PRAGMA foreign_keys').fetchone(), (1,))

    def tearDown(self):
        self.assertEqual(self.db.execute('PRAGMA foreign_key_check').fetchall(), [])
        self.assertFalse(self.db.in_transaction)

    def sql(self, source, line, *args):
        return self.db.execute(statement(source, line), args)

    def insert(self, table, **values):
        names = ','.join(values)
        marks = ','.join('?' for _ in values)
        self.db.execute(f'INSERT INTO {table} ({names}) VALUES ({marks})', tuple(values.values()))


import json


P='13d00000-0000-4000-8000-000000000022'
M='13d00000-0000-4000-8000-000000000023'
A='13d00000-0000-4000-8000-000000000024'
I='13d00000-0000-4000-8000-000000000025'
R='13d00000-0000-4000-8000-000000000026'


class Replay(Scenario):
    def setUp(self):
        super().setUp()
        self.insert('projects',project_id=P,name='Intake',created_at_ms=101)
        self.insert('principals',principal_id='author',actor_id='writer',principal_kind='user',created_at_ms=102)
        self.insert('agents',agent_id=A,project_id=P,state='active',level='N+1',revision=1)
        self.insert('goals',goal_id='goal',project_id=P,owner_kind='user',owner_user_id='author',
                    completion_policy='human',state='active',definition_ref='invoices',revision=1,created_at_ms=103)
        self.insert('missions',mission_id=M,project_id=P,goal_id='goal',owner_kind='user',owner_user_id='author',
                    completion_policy='human',state='active',revision=1)
        self.insert('workflow_versions',workflow_version_id='wf',schema_version=1,visibility='published',
                    content_hash='workflow',publication_project_id=P,created_at_ms=108)
        self.insert('workflow_runs',run_id=R,mission_id=M,workflow_version_id='wf',selection_reason='direct',
                    effective_bundle_hash='bundle',state='running',revision=1,started_at_ms=108,
                    max_step_activations=3,step_activations_used=2)
        self.insert('step_instances',step_id='step',run_id=R,definition_node_id='node',iteration_vector='[]',
                    step_attempt=1,state='running',revision=2)
        self.insert('replay_workers',replay_worker_id='worker',run_id=R,step_id='step',attempt_ordinal=1,
                    authority_generation='gen',daemon_epoch=1,fence=4,state='running',admission_class='work',revision=1)

    def m(self,n,*args):
        return self.sql('mechanical_replay',n,*args)

    def d(self,n,*args):
        return self.sql('decisions',n,*args)

    def event(self,key,seq,kind,payload,group='workflow_run',subject=R):
        self.insert('events',event_id=key,sequence=seq,stream_id='stream',aggregate_type=group,aggregate_id=subject,
                    aggregate_revision=seq,event_ordinal=0,event_type=kind,schema_version=1,project_id=P,
                    actor_ref='writer',actor_id='writer',occurred_at_ms=100+seq,recorded_at_ms=100+seq,
                    payload_json=json.dumps(payload),payload_state='full',payload_hash='h',sensitivity='project',
                    causation_kind='timer',causation_id='timer',correlation_id='trace')

    def test_clock_boundary_and_tie_break(self):
        for kind,step in [('step_deadline','step'),('run_deadline',None)]:
            self.insert('workflow_timers',timer_id=kind,run_id=R,step_id=step,timer_kind=kind,
                        due_at_ms=950,state='armed',revision=1)
        self.assertEqual(self.m(2308,R,949).fetchone(),(0,))
        self.assertEqual(self.m(2308,R,950).fetchone(),(1,))
        self.assertEqual(self.m(2331,949,None).fetchall(),[])
        self.assertEqual(self.m(2331,950,'other').fetchall(),[])
        self.assertEqual([x[0] for x in self.m(2331,950,None)],['run_deadline','step_deadline'])
        self.assertEqual(self.m(5218,R,'step',0).rowcount,1)
        self.assertEqual([x[0] for x in self.m(2331,951,R)],['run_deadline'])
        self.db.execute("UPDATE workflow_timers SET state='fired' WHERE timer_id='run_deadline'")
        self.assertEqual(self.m(2331,951,R).fetchall(),[])
        self.db.execute("UPDATE workflow_runs SET state='blocked'")
        self.assertEqual([x[0] for x in self.m(2331,951,R)],['run_deadline'])
        self.db.execute("UPDATE workflow_timers SET state='armed' WHERE timer_id='run_deadline'")
        self.assertEqual(self.m(5218,R,'step',1).rowcount,1)
        self.assertEqual(self.m(5218,R,'step',1).rowcount,0)
        self.assertEqual(self.m(2308,R,999).fetchone(),(0,))

    def test_start_receipt_and_suspension_route_the_same_execution(self):
        self.assertEqual(self.m(438).fetchall(),[])
        self.sql('automations',4204,'writer','start','gen','receipt','request','StartRun','digest',R,'{}',500,1,111)
        self.assertEqual(self.m(438).fetchall(),[(R,'workflow')])
        self.assertEqual(self.m(4360).fetchall(),[])
        self.db.execute("UPDATE workflow_runs SET state='blocked'")
        self.assertEqual(self.m(4360).fetchall(),[(R,'workflow')])
        self.db.execute("UPDATE step_instances SET state='cancelled'")
        self.assertEqual(self.m(438).fetchall(),[])
        self.db.execute("UPDATE workflow_runs SET purpose='evaluation'")
        self.assertEqual(self.m(4360).fetchall(),[])

    def test_batch_resume_keeps_first_input_and_output(self):
        self.m(1081,'step','loop',R,'digest',None,4)
        self.m(1081,'step','empty',R,'digest','data',0)
        self.assertEqual(set(x[0] for x in self.m(5093,'step',R)),{'loop','empty'})
        self.assertEqual(self.m(5113,'step',R).fetchall(),[('loop',)])
        self.assertEqual(self.m(1583,'step',R,'empty').fetchone(),('empty',0,0,'body'))
        self.assertEqual(self.m(1591,'step',R).fetchone(),('loop',0,0,'body'))
        self.assertEqual(self.m(6334,'step',R).fetchone(),('loop',0))
        self.assertEqual(self.m(1074,'revision-1','step','loop').rowcount,1)
        self.assertEqual(self.m(1074,'revision-2','step','loop').rowcount,1)
        self.assertEqual(self.m(1177,'first','step','loop',R).rowcount,1)
        self.assertEqual(self.m(1177,'second','step','loop',R).rowcount,1)
        self.assertEqual(self.m(2209,'step','loop').fetchone(),(0,'revision-1','first'))
        self.assertEqual(self.m(5113,'step',R).fetchall(),[])
        self.assertEqual(self.m(5093,'step',R).fetchall(),[('empty',)])
        self.db.execute("UPDATE for_each_cursors SET phase='after_batch',next_index=4,revision=2 WHERE loop_id='loop'")
        self.assertEqual(self.m(3254,'step','loop').fetchone(),(4,0,'after_batch',2,'first'))
        self.assertIsNone(self.m(1340,'step','loop',R,'revision-1',4).fetchone())
        self.assertEqual(self.m(3265,3,'step','loop').rowcount,1)
        self.assertEqual(self.m(1340,'step','loop',R,'revision-1',4).fetchone(),('first',))
        self.assertIsNone(self.m(1340,'step','loop',R,'revision-2',4).fetchone())
        for line,args in [(1074,('data','step','missing')),(1177,('value','step','loop','other')),
                          (3265,(3,'step','missing'))]:
            self.assertEqual(self.m(line,*args).rowcount,0)
        for line,args in [(1583,('step',R,'missing')),(1591,('step','other')),(6334,('missing',R)),
                          (2209,('step','unknown')),(3254,('step','unknown'))]:
            self.assertIsNone(self.m(line,*args).fetchone())

    def test_loop_outputs_and_parallel_join_are_correlated(self):
        for n in (1,2,3):
            self.event('e'+str(n),n,'ForEachItemCompleted',dict(step_id='step',loop_id='loop' if n<3 else 'other',
                       item_index=n,item_results_ref='one' if n==1 else None))
        self.assertEqual(self.m(1226,R,'step','loop').fetchall(),[(1,'one')])
        self.assertEqual(self.m(1257,R,'step','loop').fetchall(),[(1,'one'),(2,None)])
        self.assertEqual(self.m(6079,R,'k').fetchone(),(0,))
        self.event('joined',4,'ParallelJoinCommitted',dict(join_activation_key='k'))
        self.assertEqual(self.m(6079,R,'k').fetchone(),(1,))
        self.assertEqual(self.m(6079,R,'k2').fetchone(),(0,))
        self.assertEqual(self.m(5278,'stream').fetchone(),(4,))
        self.assertEqual(self.m(5278,'other').fetchone(),(0,))

    def test_activation_limit_and_compare_and_set(self):
        self.assertEqual(self.m(3082,'absent').rowcount,0)
        self.assertEqual(self.m(3082,R).rowcount,1)
        with self.assertRaisesRegex(sqlite3.IntegrityError,'CHECK'):
            self.m(3082,R)
        self.assertEqual(self.db.execute("SELECT revision,step_activations_used FROM workflow_runs").fetchone(),(1,3))
        self.assertEqual(self.m(4083,'paused',2,None,R,'running',1).rowcount,1)
        self.assertEqual(self.m(4083,'cancelled',3,300,R,'running',1).rowcount,0)
        self.assertEqual(self.m(4083,'cancelled',3,310,R,'paused',2).rowcount,1)
        self.assertEqual(self.db.execute('SELECT state,revision,ended_at_ms FROM workflow_runs').fetchone(),('cancelled',3,310))

    def test_worker_closure_and_live_selection(self):
        checks=[(1648,'worker',(1,R)),(1932,'worker',(1,)),(2288,'worker',(R,)),(5316,'worker',(4,)),
                (4685,R,('worker','step',1,1,'running')),(6805,R,('running',))]
        for line,key,want in checks:
            self.assertEqual(self.m(line,key).fetchone(),want)
            self.assertIsNone(self.m(line,'other').fetchone())
        self.assertEqual(self.m(2657,'worker',R,'step',4).fetchone(),(1,))
        self.assertEqual(self.m(2657,'worker',R,'step',5).fetchone(),(0,))
        self.assertEqual(self.m(4543,'waiting_durable',2,'worker').rowcount,1)
        self.assertEqual(self.db.execute('SELECT state,wait_reason,revision FROM replay_workers').fetchone(),
                         ('waiting_durable','waiting_owner',2))
        self.assertEqual(self.m(4543,'ended',3,'worker').rowcount,1)
        self.assertEqual(self.m(4543,'ended',3,'other').rowcount,0)
        self.assertEqual(self.m(6805,R).fetchone(),('ended',))

    def test_task_ends_once_without_reopening_siblings(self):
        self.insert('step_instances',step_id='done',run_id=R,definition_node_id='prior',iteration_vector='[]',
                    step_attempt=1,state='succeeded',revision=5)
        for line in (4062,5201,5480):
            self.db.execute('SAVEPOINT one_end')
            try:
                args=(R,) if line==4062 else (R,'step')
                self.assertEqual(self.m(line,*args).rowcount,1)
                self.assertEqual(self.m(line,'other',*args[1:]).rowcount,0)
                self.assertEqual(self.db.execute("SELECT state,revision FROM step_instances WHERE step_id='done'").fetchone(),
                                 ('succeeded',5))
            finally:
                self.db.execute('ROLLBACK TO one_end')
                self.db.execute('RELEASE one_end')
        self.assertEqual(self.m(4074,'step',R).rowcount,1)
        self.assertEqual(self.m(4074,'step',R).rowcount,0)

    def test_decision_page_uses_same_filters_as_count(self):
        for i,subject in enumerate(['mission','step_instance','workflow_run']):
            key=[M,'step',R][i]
            self.sql('automations',4204,'writer','publish'+str(i),'gen','receipt'+str(i),'request','Approve',
                     'digest',key,'{}',500,1,111)
            self.insert('domain_decisions',decision_id='d'+str(i),decision_kind='mission_decision' if i==0 else 'accept_step',
                        project_id=P,subject_kind=subject,subject_id=key,verdict='accepted',reviewed_revision=1,reason='review',
                        payload_json='{}',decided_by_principal_id='author',command_receipt_id='receipt'+str(i),created_at_ms=111)
        for values,want in [((None,None,None,None,None),['d0','d1','d2']),
                            ((P,'accept_step','step_instance','step','accepted'),['d1']),
                            ((P,'mission_decision','mission',M,'rejected'),[]),
                            ((P,'accept_step','step_instance','other','accepted'),[])]:
            self.assertEqual(self.d(1460,*values).fetchone(),(len(want),))
            self.assertEqual([x[0] for x in self.d(1476,*values,10,0)],want)
        self.assertEqual([x[0] for x in self.d(1476,None,None,None,None,None,1,1)],['d1'])
        for key in ('d0','d1','d2'):
            self.assertEqual(self.d(6618,key,'unused',M).fetchone(),(1,))
            self.assertEqual(self.d(6618,key,'unused','other').fetchone(),(0,))

    def test_completed_turn_is_not_resumed_as_outstanding(self):
        self.insert('decision_chains',decision_chain_id='chain',subject_kind='mission',subject_id=M,
                    category='manage',policy_version='1',consecutive_turns=0,cumulative_turns=0,
                    reserved_turns=1,state='open',revision=1)
        self.event('reserved',1,'DecisionChainTurnReserved',dict(invocation_id=I),'decision_chain','chain')
        self.assertEqual(self.d(4861,'chain').fetchall(),[(I,)])
        self.assertEqual(self.d(4219,'goal','manage').fetchall(),[(M,)])
        self.assertEqual(self.d(5866,'mission',M,'manage').fetchone(),(0,))
        self.assertIsNone(self.d(6174,'chain').fetchone())
        self.assertEqual(self.d(6649,'chain','step-complete').fetchone(),(0,))
        self.event('finished',2,'DecisionChainTurnFinished',dict(progressed=True,progress_event_id='step-complete'),
                   'decision_chain','chain')
        self.insert('decision_chain_turns',decision_chain_id='chain',invocation_id=I,event_sequence=2,cumulative_cost_micros='73')
        self.db.execute("UPDATE decision_chains SET state='closed',cumulative_turns=1,reserved_turns=0")
        self.assertEqual(self.d(4861,'chain').fetchall(),[])
        self.assertEqual(self.d(4219,'goal','manage').fetchall(),[])
        self.assertEqual(self.d(5866,'mission',M,'manage').fetchone(),(1,))
        self.assertEqual(self.d(6174,'chain').fetchone(),('73',))
        self.assertEqual(self.d(6649,'chain','step-complete').fetchone(),(1,))
        self.assertEqual(self.d(6649,'chain','step-missing').fetchone(),(0,))

    def charge(self,scopes):
        self.event('wake',1,'ManagerWakeupQueued',dict(subject_kind='mission',subject_id=M),'agent',A)
        self.insert('object_records',object_hash='object',object_generation=1,relative_path='docs/data',
                    byte_length=2,media_type='application/json',state='live',created_at_ms=101)
        self.insert('sessions',session_id='session',agent_id=A,revision=1,state='open',created_at_ms=101)
        self.insert('context_manifests',manifest_id='manifest',session_id='session',base_session_revision=1,
                    content_hash='object',schema_version=1,created_at_ms=101)
        self.insert('effective_bundles',bundle_hash='bundle',schema_version=1,role_version_id='lead',
                    requested_model_profile_version_id='local',allowed_model_policy_hash='plan',
                    initial_context_manifest_id='manifest',scope_id=P,scope_revision=1,content_object_hash='object')
        self.insert('invocations',invocation_id=I,agent_id=A,session_id='session',trigger_event_id='wake',
                    effective_bundle_hash='bundle',context_manifest_id='manifest',state='running',
                    admission_class='control',revision=1,created_at_ms=101)
        self.insert('invocation_attempts',attempt_id='attempt',invocation_id=I,ordinal=1,authority_generation='g',
                    daemon_epoch=1,fence=1,state='running',started_at_ms=102)
        self.insert('actions',action_id='one-action',origin_kind='invocation',invocation_id=I,attempt_id='attempt',
                    action_type='estimate',payload_hash='sample',policy_revision=0,authority_generation='g',
                    daemon_epoch=1,fence=1,state='prepared',reconcile_strategy='observe_then_decide',
                    revision=0,created_at_ms=110)
        self.assertEqual(self.d(4569,I).fetchone()[:3],('control',P,'ManagerWakeupQueued'))
        self.assertIsNone(self.d(4569,'other').fetchone())
        self.assertEqual(self.d(4616,I).fetchone(),(0,))
        for scope in scopes:
            self.sql('budgets',701,scope,scope,scope,'USD',1000)
            self.sql('budgets',839,100,1,scope)
            self.sql('budgets',846,'r-'+scope,scope,'one-action',100,'rate','price')
        rows=self.sql('budgets',920,'one-action').fetchall()
        self.assertEqual(len(rows),len(scopes))
        self.assertEqual(self.sql('budgets',898,'one-action').rowcount,len(scopes))
        for reservation,account,amount in rows:
            self.sql('budgets',944,73,reservation)
            self.sql('budgets',950,73,amount,account)
            self.assertEqual(self.sql('budgets',691,account).fetchone(),(73,0,2))
        self.assertEqual(self.d(4616,'different-invocation').fetchone(),(0,))
        return self.d(4616,I).fetchone()[0]

    def test_one_account_has_one_consumed_cost(self):
        self.assertEqual(self.charge(['global']),73)

    def test_D007_multiple_budget_scopes_do_not_triple_a_single_action_cost(self):
        self.assertEqual(self.charge(['global','project','provider']),73)


if __name__ == '__main__':
    unittest.main()
