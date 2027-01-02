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
import tempfile


class Delivery(Scenario):
    def event(self, n, aggregate='A', project='north', destination='feed', state='pending', due=100):
        self.insert('events',event_id=f'event-{n}',stream_id='feed-2027',sequence=n,aggregate_type='mission',
                    aggregate_id=aggregate,aggregate_revision=n,event_ordinal=0,event_type='Progress',
                    schema_version=1,project_id=project,actor_ref='writer',actor_id='writer',occurred_at_ms=n,
                    recorded_at_ms=n,payload_json=json.dumps({'ordinal':n}),payload_state='full',
                    payload_hash='synthetic',sensitivity='project',causation_kind='timer',
                    causation_id=f'timer-{n}',correlation_id=f'batch-{aggregate}')
        self.schedule(n,destination,state,due)

    def schedule(self, n, target, state='pending',due=100):
        self.insert('outbox',event_id=f'event-{n}',destination=target,state=state,
                    next_attempt_at_ms=due,delivery_key=f'{target}-{n}')

    def recipients(self,now=100,target='feed',limit=30):
        return [r[0] for r in self.sql('events',425,target,now,limit)]

    def test_delivery_is_sequential_per_destination_and_aggregate(self):
        self.event(1,due=120)
        self.event(2)
        self.event(3,aggregate='B')
        self.event(4,aggregate='C')
        self.schedule(2,'reports')
        self.assertEqual(self.recipients(),['event-3','event-4'])
        self.assertEqual(self.recipients(120,limit=1),['event-1'])
        self.assertEqual(self.recipients(120),['event-1','event-3','event-4'])
        self.assertEqual(self.recipients(110,target='reports'),['event-2'])
        self.assertEqual(self.sql('events',411).fetchone(),(0,))
        self.assertEqual(self.sql('events',484,'g',4,'event-1','feed').rowcount,1)
        self.assertEqual(self.sql('events',484,'g',4,'event-1','missing').rowcount,0)
        self.assertEqual(self.sql('events',411).fetchone(),(1,))
        self.assertEqual(self.recipients(120),['event-3','event-4'])
        self.assertEqual(self.sql('events',601,130,'event-1','feed').rowcount,1)
        self.assertEqual(self.recipients(130),['event-2','event-3','event-4'])
        self.assertEqual(self.sql('events',601,230,'event-1','feed').rowcount,0)
        self.assertEqual(self.db.execute("SELECT state,acked_at_ms,lease_epoch FROM outbox WHERE event_id='event-1'").fetchone(),
                         ('acked',130,None))

    def test_dead_letter_pins_successor_until_recovery(self):
        self.event(1)
        self.event(2)
        self.event(3,aggregate='B',project='south')
        self.assertEqual(self.sql('events',563,'event-1','feed').fetchone(),('pending',0,0))
        self.assertIsNone(self.sql('events',563,'event-1','other').fetchone())
        for n in (1,3):
            args=('dead_letter',3,3,'delayed' if n==1 else None,'1',f'event-{n}')
            self.assertEqual(self.sql('events',664,*args,'missing').rowcount,0)
            self.assertEqual(self.sql('events',664,*args,'feed').rowcount,1)
        self.assertEqual(self.recipients(),[])
        self.assertEqual(self.sql('events',601,120,'event-1','feed').rowcount,0)
        first=('feed','event-1','delayed',3,'1',None)
        second=('feed','event-3','',3,'1',None)
        self.assertEqual(self.sql('events',777).fetchall(),[first,second])
        for ids,result in [(['north'],[first]),(['south'],[second]),(['third'],[])]:
            self.assertEqual(self.sql('events',802,json.dumps(ids)).fetchall(),result)

    def test_retry_deadline_and_deferred_successor(self):
        self.event(1,state='leased')
        self.event(2)
        self.assertEqual(self.sql('events',633,2,900,'retry','event-1','missing').rowcount,0)
        self.assertEqual(self.sql('events',633,2,900,'retry','event-1','feed').rowcount,1)
        self.assertEqual(self.recipients(899),[])
        self.assertEqual(self.recipients(900),['event-1'])
        self.assertEqual(self.sql('events',563,'event-1','feed').fetchone(),('pending',2,0))
        self.assertEqual(self.sql('events',601,901,'event-1','feed').rowcount,1)
        self.assertEqual(self.recipients(901),['event-2'])

    def test_recovery_scope_freezes_and_disposal(self):
        self.event(1)
        self.event(2,aggregate='B',project='south')
        self.event(3,aggregate='C',project='west')
        self.insert('object_records',object_hash='capsule',object_generation=1,relative_path='capsule',
                    byte_length=2,media_type='application/json',state='live',created_at_ms=0)
        self.insert('restore_imports',restore_id='restore',command_receipt_id='r',backup_id='b',
                    source_authority_generation='before',target_authority_generation='after',
                    capsule_object_hash='capsule',coverage='partial',state='activated',frozen_scopes_json='[]',revision=1)
        for key in ('north','B'):
            self.insert('recovery_scope_freezes',scope_id=key,restore_id='restore',reason='pending',
                        global_freeze=0,state='frozen',created_at_ms=99)
        self.assertEqual(self.sql('events',400).fetchone(),(0,))
        self.assertEqual(self.recipients(),['event-3'])
        self.db.execute("UPDATE recovery_scope_freezes SET state='disposed' WHERE scope_id='north'")
        self.assertEqual(self.recipients(),['event-1','event-3'])
        self.db.execute("UPDATE recovery_scope_freezes SET global_freeze=1 WHERE scope_id='B'")
        self.assertEqual(self.sql('events',400).fetchone(),(1,))

    def test_stream_cursor_and_compaction_are_separate(self):
        self.event(1)
        self.event(2)
        self.event(3)
        self.assertEqual(self.sql('events',140,'feed-2027',2).fetchone(),(2,'full'))
        self.assertIsNone(self.sql('events',140,'another',2).fetchone())
        self.assertEqual(self.sql('events',190,'feed-2027').fetchone(),(3,))
        self.assertEqual(self.sql('events',190,'another').fetchone(),(0,))
        self.assertEqual([x[0] for x in self.sql('events',250,'feed-2027',1,1)],['event-2'])
        self.assertEqual(self.sql('events',250,'feed-2027',3,5).fetchall(),[])
        self.assertEqual(self.sql('events',159,'feed-2027',0).fetchone(),(0,))
        self.sql('events',601,150,'event-2','feed')
        self.assertEqual(self.sql('events',863,1).rowcount,0)
        self.assertEqual(self.sql('events',863,2).rowcount,1)
        self.assertEqual(self.sql('events',863,3).rowcount,0)
        self.assertEqual(self.sql('events',159,'feed-2027',0).fetchone(),(1,))
        self.assertEqual(self.sql('events',159,'feed-2027',2).fetchone(),(0,))
        self.assertEqual(self.sql('events',140,'feed-2027',2).fetchone(),(2,'tombstone'))

    def test_retention_waits_for_every_destination(self):
        self.event(1)
        self.schedule(1,'reports')
        self.event(2)
        self.sql('events',601,110,'event-1','feed')
        self.assertEqual(self.sql('events',1557,20).fetchall(),[])
        self.sql('events',601,121,'event-1','reports')
        self.assertEqual(self.sql('events',1557,1).fetchall(),[('event-1','mission','A','north',1)])
        self.assertEqual(self.sql('events',863,1).rowcount,1)
        self.assertEqual(self.sql('events',1557,20).fetchall(),[])
        self.assertEqual(self.db.execute("SELECT event_id,payload_state FROM events ORDER BY sequence").fetchall(),
                         [('event-1','tombstone'),('event-2','full')])

    def test_consumer_replay_and_accounted_retention(self):
        self.event(1)
        self.schedule(1,'reports')
        for consumer in ('feed','reports'):
            self.assertIsNone(self.sql('events',526,consumer,'event-1').fetchone())
            self.sql('events',543,consumer,'event-1',190,'result-'+consumer)
            self.assertEqual(self.sql('events',526,consumer,'event-1').fetchone(),('result-'+consumer,))
            with self.assertRaisesRegex(sqlite3.IntegrityError,'UNIQUE'):
                self.sql('events',543,consumer,'event-1',191,'duplicate')
        self.assertEqual(self.sql('events',833,500).rowcount,0)
        self.sql('events',601,200,'event-1','feed')
        self.assertEqual(self.sql('events',833,199).rowcount,0)
        self.assertEqual(self.sql('events',833,200).rowcount,1)
        self.assertEqual(self.db.execute('SELECT consumer_id,result_hash FROM inbox').fetchall(),
                         [('reports','result-reports')])
        self.assertEqual(self.sql('events',833,201).rowcount,0)

    def test_rollback_and_independent_connections_use_real_sqlite_transactions(self):
        self.event(1)
        self.event(2)
        with tempfile.TemporaryDirectory(prefix='m338-events-') as scratch:
            file=Path(scratch)/'queue.db'
            writer=sqlite3.connect(file,isolation_level=None,timeout=0)
            observer=sqlite3.connect(file,isolation_level=None,timeout=0)
            try:
                self.db.backup(writer)
                for c in (writer,observer):
                    c.execute('PRAGMA foreign_keys=ON')
                read=statement('events',425)
                lease=statement('events',484)
                def ids(c):
                    return [row[0] for row in c.execute(read,('feed',150,10))]
                writer.execute('BEGIN IMMEDIATE')
                writer.execute(lease,('g',1,'event-1','feed'))
                self.assertEqual(ids(observer),['event-1'])
                self.assertEqual(ids(writer),[])
                with self.assertRaisesRegex(sqlite3.OperationalError,'locked'):
                    observer.execute('BEGIN IMMEDIATE')
                writer.rollback()
                self.assertEqual(ids(writer),['event-1'])
                observer.execute('BEGIN IMMEDIATE')
                observer.execute(lease,('g',2,'event-1','feed'))
                observer.commit()
                self.assertEqual(ids(writer),[])
                self.assertEqual(writer.execute('SELECT lease_epoch FROM outbox WHERE event_id=?',('event-1',)).fetchone(),(2,))
            finally:
                observer.close()
                writer.close()
            with sqlite3.connect(file) as opened:
                self.assertEqual(opened.execute('SELECT state FROM outbox ORDER BY event_id').fetchall(),[('leased',),('pending',)])
                self.assertEqual(opened.execute('PRAGMA integrity_check').fetchone(),('ok',))
            opened.close()

    def test_receipt_not_retained_before_both_cutoffs_and_event_cursor(self):
        self.assertEqual(self.sql('conversations',3114,'mission','M',1).fetchone(),(0,))
        self.db.execute('BEGIN IMMEDIATE')
        try:
            self.sql('conversations',3122,'e','stream','mission','M',1,0,'Started','proj','writer',100,
                     '{"state":"active"}','h','project','cmd','receipt','trace')
            self.sql('conversations',3179,'writer','cmd','g','receipt','request','Start','digest',
                     'M','completed','{}',900,1,100)
            self.db.commit()
        except Exception:
            self.db.rollback()
            raise
        self.assertEqual(self.sql('conversations',3114,'mission','M',1).fetchone(),(1,))
        self.assertEqual(self.sql('events',1615,899,101).rowcount,0)
        self.assertEqual(self.sql('events',1615,900,99).rowcount,0)
        self.assertEqual(self.sql('events',1615,900,100).rowcount,1)
        self.assertEqual(self.sql('events',1615,901,110).rowcount,0)
        self.assertEqual(self.sql('conversations',3013,'writer','cmd').fetchone(),('receipt','digest','tombstone',None))


if __name__ == '__main__':
    unittest.main()
