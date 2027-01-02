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


class WorkflowLifecycle(Scenario):
    def setUp(self):
        super().setUp()
        self.project='53d00000-0000-4000-8000-000000000022'
        self.run_id='53d00000-0000-4000-8000-000000000032'
        self.insert('projects',project_id=self.project,name='Quarter',created_at_ms=101)
        self.insert('principals',principal_id='author',principal_kind='user',actor_id='writer',created_at_ms=100)
        self.insert('missions',mission_id='mission',project_id=self.project,owner_kind='user',
                    owner_user_id='author',completion_policy='human',state='active',revision=1)
        self.insert('workflow_versions',workflow_version_id='v1',content_hash='document',
                    schema_version=1,publication_project_id=self.project,created_at_ms=101)
        self.insert('workflow_runs',run_id=self.run_id,mission_id='mission',workflow_version_id='v1',
                    selection_reason='chosen',effective_bundle_hash='bundle',state='running',
                    revision=2,started_at_ms=105)
        self.insert('step_instances',step_id='step',run_id=self.run_id,definition_node_id='node',
                    iteration_vector='[]',step_attempt=1,state='running',revision=2)
        self.insert('workflow_timers',timer_id='deadline',run_id=self.run_id,step_id='step',timer_kind='deadline',
                    due_at_ms=950,state='armed',revision=1)

    def workflow(self,line,*args):
        return self.sql('workflow_simulations',line,*args)

    def block(self,extra):
        self.db.execute("UPDATE workflow_runs SET state='blocked', revision=3")
        self.insert('events',event_id='block',stream_id='stream',aggregate_type='workflow_run',
                    aggregate_id=self.run_id,aggregate_revision=3,event_ordinal=0,event_type='RunBlocked',
                    schema_version=1,project_id=self.project,actor_ref='writer',actor_id='writer',occurred_at_ms=111,
                    recorded_at_ms=111,payload_json=json.dumps(dict(run_id=self.run_id,state='blocked',**extra)),
                    payload_state='full',payload_hash='synthetic',sensitivity='project',causation_kind='timer',
                    causation_id='timer',correlation_id='run')
        self.assertEqual(self.workflow(2567,None).fetchall(),[(self.run_id,'blocked',3,self.project)])
        self.assertEqual(self.workflow(2623,self.run_id).fetchone(),(0,))
        self.assertEqual(self.workflow(2635,self.run_id).fetchone(),(0,))
        self.assertEqual(self.workflow(2548,self.run_id).fetchall(),[])
        return self.workflow(2589,self.run_id).fetchone()[0]

    def test_D005_pause_command_without_active_work_yields_typed_boolean(self):
        # PauseRun payload, workflow_simulations.rs:901-908, after activities settle.
        flag=self.block(dict(pending_reconciliation_count=1,has_active_activities=False,reason='Waiting'))
        self.assertIn(flag,(0,1),'The reader asks SQLite for a bool from a present RunBlocked event')

    def test_D005_blocked_sequence_without_pause_must_not_be_treated_as_null(self):
        # Shape from admission/worker/output/sequence.rs:387-395 for a blocked step.
        flag=self.block(dict(workflow_version_id='v1',definition_hash='document',effective_bundle_hash='bundle',
                             definition_node_id='node',reason='waiting',ended_at_ms=None,
                             output_sha256='sample',contract_verdict_sequence=10))
        self.assertEqual(flag,0)

    def test_explicit_mission_pause_has_boolean_signal(self):
        self.assertEqual(self.block(dict(pause_requested=True,has_active_activities=False)),1)

    def test_explicit_active_work_is_a_pause_signal(self):
        self.assertEqual(self.block(dict(has_active_activities=True)),1)

    def test_deadline_is_a_distinct_kind_of_block(self):
        self.assertEqual(self.block(dict(code='DEADLINE_EXCEEDED',activities_closed=False)),0)

    def test_pause_resume_and_stale_cancel(self):
        self.assertIsNone(self.workflow(2589,self.run_id).fetchone())
        self.assertEqual(self.workflow(1987,self.run_id).fetchone(),(self.project,'running',2,None))
        self.assertEqual(self.workflow(2052,'paused',3,self.run_id).rowcount,1)
        self.assertEqual(self.workflow(1005,self.run_id).fetchone(),('paused',3))
        self.assertEqual(self.workflow(2087,'running',4,self.run_id).rowcount,1)
        self.assertEqual(self.workflow(2567,None).fetchall(),[])
        self.assertEqual(self.workflow(2139,'cancelling',5,None,self.run_id).rowcount,1)
        self.assertEqual(self.workflow(2567,None).fetchall(),[(self.run_id,'cancelling',5,self.project)])
        self.assertEqual(self.workflow(2567,'no-invocation').fetchall(),[])
        self.assertEqual(self.workflow(2603,'cancelled',6,112,self.run_id,'cancelling',4).rowcount,0)
        self.assertEqual(self.workflow(2603,'cancelled',6,113,self.run_id,'cancelling',5).rowcount,1)
        self.assertEqual(self.workflow(2603,'cancelled',7,114,self.run_id,'cancelling',5).rowcount,0)
        self.assertEqual(self.workflow(1987,self.run_id).fetchone(),(self.project,'cancelled',6,113))
        self.assertEqual(self.workflow(2567,None).fetchall(),[])
        for line in (1005,1987,1939,1968,2755,2800,2692):
            self.assertIsNone(self.workflow(line,'missing').fetchone())
        for line in (2052,2087):
            self.assertEqual(self.workflow(line,'running',100,'missing').rowcount,0)
        self.assertEqual(self.workflow(2139,'cancelling',5,None,'missing').rowcount,0)

    def test_cancellation_keeps_completed_steps_and_fired_timers(self):
        self.insert('step_instances',step_id='done',run_id=self.run_id,definition_node_id='done',
                    iteration_vector='[]',step_attempt=1,state='succeeded',revision=5)
        self.insert('workflow_timers',timer_id='tick',run_id=self.run_id,timer_kind='slowdown',
                    due_at_ms=100,state='fired',revision=3)
        self.insert('tasks',task_id='task',mission_id='mission',run_id=self.run_id,contract_version_id='contract',
                    scope_id='scope',scope_revision=1,state='queued',revision=1)
        self.assertEqual(self.workflow(1939,'step').fetchone(),(self.run_id,'running',self.project,'running',2))
        self.assertEqual(self.workflow(1968,'step').fetchone(),('running',2))
        self.assertEqual(self.workflow(2322,'mission').fetchall(),[(self.run_id,)])
        self.assertEqual(self.workflow(2322,'missing').fetchall(),[])
        for line,args in [(2456,()),(2461,()),(2480,('cancelled',))]:
            self.assertEqual(self.workflow(line,self.run_id,*args).rowcount,1)
            self.assertEqual(self.workflow(line,self.run_id,*args).rowcount,0)
        self.assertEqual(self.workflow(1968,'step').fetchone(),('cancelled',3))
        self.assertEqual(self.workflow(1968,'done').fetchone(),('succeeded',5))
        self.assertEqual(self.db.execute('SELECT timer_id,state,revision FROM workflow_timers ORDER BY timer_id').fetchall(),
                         [('deadline','cancelled',2),('tick','fired',3)])
        self.assertEqual(self.db.execute('SELECT state,revision FROM tasks').fetchone(),('cancelled',2))

    def test_queued_replay_cancelled_while_running_worker_keeps_slot(self):
        for i,state in enumerate(('queued','running','waiting_durable')):
            self.insert('replay_workers',replay_worker_id=state,run_id=self.run_id,step_id='step',attempt_ordinal=i+1,
                        authority_generation='g',daemon_epoch=1,fence=1,state=state,revision=6,admission_class='work')
        self.assertEqual(self.workflow(2635,self.run_id).fetchone(),(1,))
        self.assertEqual(self.workflow(2441,self.run_id).rowcount,2)
        self.assertEqual(self.workflow(2441,self.run_id).rowcount,0)
        rows=self.db.execute('SELECT replay_worker_id,state,admission_class,revision FROM replay_workers ORDER BY replay_worker_id').fetchall()
        self.assertEqual(rows,[('queued','ended',None,7),('running','running','work',6),
                               ('waiting_durable','ended',None,7)])
        self.db.execute("UPDATE workflow_runs SET state='cancelling'")
        self.assertEqual(self.workflow(2567,None).fetchall(),[])

    def test_draft_edit_and_version_differ_by_identity(self):
        text='factures : contrôle'.encode()
        self.workflow(1120,'draft',self.project,'hash-1',b'initial','writer',110)
        self.assertEqual(self.workflow(1773,'draft',self.project).fetchone(),('hash-1',))
        self.assertIsNone(self.workflow(1773,'draft','other').fetchone())
        self.assertEqual(self.workflow(1222,'hash-2',text,2,111,'draft').rowcount,1)
        self.assertEqual(self.workflow(1222,'unused',text,3,111,'other').rowcount,0)
        self.assertEqual(self.workflow(2755,'draft').fetchone(),('draft',self.project,'hash-2',text,2,'writer',110,111))
        self.assertEqual(self.workflow(1817,'v1').fetchone(),('published','document',self.project))
        self.assertIsNone(self.workflow(1817,'other').fetchone())

    def test_workflow_selection_published_legacy_and_filters(self):
        self.insert('workflow_validation_catalogues',project_id=self.project,catalogue_digest='cat',manifest_jcs=b'{}')
        self.insert('workflow_validation_reports',validation_report_id='review',project_id=self.project,
                    catalogue_digest='cat',report_json='{"draft_id":"D"}')
        self.insert('workflow_publication_versions',workflow_version_id='v1',workflow_id='flow',version=1,
                    validation_report_id='review')
        self.insert('workflow_versions',workflow_version_id='v0',content_hash='earlier',
                    schema_version=1,visibility='deprecated',created_at_ms=99)
        self.assertEqual(self.workflow(1877,'review',self.project).fetchone(),('{"draft_id":"D"}',))
        self.assertIsNone(self.workflow(1877,'review','elsewhere').fetchone())
        self.assertEqual(self.workflow(2908,'v1').fetchone()[2:5],('flow',1,'review'))
        self.assertEqual(self.workflow(2908,'v0').fetchone()[2:5],(None,None,None))
        self.assertIsNone(self.workflow(2908,'v2').fetchone())
        for project,visibility,want in [(None,None,['v1','v0']),(None,'deprecated',['v0']),
                                         (self.project,'published',['v1']),('other','published',[])]:
            self.assertEqual([x[0] for x in self.workflow(2935,project,visibility,10)],want)


if __name__ == '__main__':
    unittest.main()
