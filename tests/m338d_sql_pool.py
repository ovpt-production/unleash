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


class ExecutionCapacity(Scenario):
    def pool(self, slots=4, mode='soft', reserve=1, burst=2, escalation=60):
        self.sql('budgets', 346, 'pool', slots, slots, 0, mode, reserve, burst, escalation, 1)

    def current(self):
        return self.sql('admission', 598, 'pool').fetchone()

    def must_reject(self, **args):
        try:
            self.pool(**args)
        except sqlite3.IntegrityError as e:
            self.assertEqual(e.sqlite_errorcode, sqlite3.SQLITE_CONSTRAINT_CHECK)
            self.assertIsNone(self.current())
            return
        self.fail(f'Unexpected execution settings persisted, queue reads {self.current()}')

    def test_D001_burst_is_an_integer_in_the_queue_read_contract(self):
        self.must_reject(burst=None)

    def test_D001_escalation_is_an_integer_in_the_queue_read_contract(self):
        self.must_reject(escalation=None)

    def test_D002_hard_reservation_requires_two_slots(self):
        self.must_reject(slots=1, mode='hard')

    def test_D002_control_reservation_is_positive(self):
        self.must_reject(reserve=0)

    def test_D002_control_reservation_cannot_exceed_half_capacity(self):
        self.must_reject(slots=4, reserve=3)

    def test_lower_bounds_and_initial_absence(self):
        self.assertIsNone(self.current())
        self.assertIsNone(self.sql('budgets', 239).fetchone())
        self.assertEqual(self.sql('budgets', 264, 'pool').fetchone(), (0,))
        self.pool(slots=1, escalation=10, burst=1)
        self.assertEqual(self.current(), ('soft', 1, 1, 10))
        self.assertEqual(self.sql('budgets', 239).fetchall(), [('pool',)])
        self.assertEqual(self.sql('budgets', 264, 'pool').fetchone(), (1,))

    def test_upper_bounds(self):
        self.pool(50, 'hard', 25, 2, 600)
        self.assertEqual(self.current(), ('hard', 25, 2, 600))

    def test_invalid_nonnull_limits(self):
        for args in [dict(slots=0), dict(slots=51), dict(mode='other'), dict(burst=0),
                     dict(escalation=9), dict(escalation=601), dict(reserve=None)]:
            with self.subTest(**args):
                self.must_reject(**args)

    def test_draining_keeps_occupied_capacity_until_release(self):
        self.pool()
        for line in (315, 404, 456, 633):
            self.assertIsNone(self.sql('budgets', line, 'absent').fetchone())
        self.assertEqual(self.sql('budgets', 315, 'pool').fetchone(), (4, 1))
        self.assertEqual(self.sql('budgets', 456, 'pool').fetchone(), ('execution', 4, 50, 0, 'soft', 1))
        for line in (325, 418, 486, 509, 643):
            self.assertEqual(self.sql('budgets', line, 'pool').fetchone(), (0,))
        for key, lane, amount in [('batch', 'work', 2), ('admin', 'control', 1)]:
            self.sql('budgets', 527, key, 'pool', 'run', key, lane, amount, 'epoch-a', 4, 500)
        self.db.execute("UPDATE capacity_reservations SET state='reconciling' WHERE reservation_id='batch'")
        for line in (325, 418, 486, 643):
            self.assertEqual(self.sql('budgets', line, 'pool').fetchone(), (3,))
        self.assertEqual(self.sql('budgets', 509, 'pool').fetchone(), (2,))
        self.assertEqual(self.sql('budgets', 586, 'batch').fetchone(), (1,))
        self.assertEqual(self.sql('budgets', 586, 'missing').fetchone(), (0,))
        self.assertEqual(self.sql('budgets', 365, 1,4,1,'soft',1,2,60,2,'pool').rowcount, 1)
        self.assertEqual(self.sql('budgets', 365, 1,4,1,'soft',1,2,60,2,'absent').rowcount, 0)
        self.assertEqual(self.sql('budgets', 633, 'pool').fetchone(), (1,4,1,2))
        self.assertEqual(self.sql('budgets', 611, 'batch').fetchone(), ('pool',))
        self.assertEqual(self.sql('budgets', 625, 520, 'batch').rowcount, 1)
        self.assertEqual(self.sql('budgets', 625, 520, 'absent').rowcount, 0)
        self.assertIsNone(self.sql('budgets', 611, 'batch').fetchone())
        self.assertEqual(self.sql('budgets', 643, 'pool').fetchone(), (1,))
        self.assertEqual(self.sql('budgets', 657, 1, 3, 'absent').rowcount, 0)
        self.assertEqual(self.sql('budgets', 657, 1, 3, 'pool').rowcount, 1)
        self.assertEqual(self.sql('budgets', 404, 'pool').fetchone(), (1,1,50,1,3))
        self.assertEqual(self.sql('budgets', 666, 1, 4, 'absent').rowcount, 0)
        self.assertEqual(self.sql('budgets', 666, 1, 4, 'pool').rowcount, 1)
        self.assertEqual(self.sql('budgets', 404, 'pool').fetchone(), (1,1,50,0,4))
        self.assertEqual(self.sql('budgets', 509, 'pool').fetchone(), (0,))


class Ledger(Scenario):
    def setUp(self):
        super().setUp()
        self.insert('principals',principal_id='operator',principal_kind='user',actor_id='client',created_at_ms=1)
        self.insert('actions',action_id='task',origin_kind='control_plane',control_principal_id='operator',
                    action_type='estimate',payload_hash='sample',policy_revision=0,authority_generation='g',
                    daemon_epoch=1,fence=1,state='prepared',reconcile_strategy='observe_then_decide',
                    revision=0,created_at_ms=110)
        self.sql('budgets',701,'cost','project','project-A','USD',500)

    def reserve(self):
        self.assertEqual(self.sql('budgets',839,300,1,'cost').rowcount,1)
        self.sql('budgets',846,'r','cost','task',300,'price-1','operation')

    def test_settlement_after_recovery_preserves_balances(self):
        self.reserve()
        self.assertEqual(self.sql('budgets',898,'task').rowcount,1)
        self.assertEqual(self.sql('budgets',898,'task').rowcount,0)
        self.assertEqual(self.sql('budgets',920,'task').fetchall(),[('r','cost',300)])
        self.assertEqual(self.sql('budgets',944,270,'r').rowcount,1)
        self.assertEqual(self.sql('budgets',950,270,300,'cost').rowcount,1)
        self.assertEqual(self.sql('budgets',920,'task').fetchall(),[])
        self.assertEqual(self.sql('budgets',985,'task').fetchall(),[])
        self.assertEqual(self.sql('budgets',691,'cost').fetchone(),(270,0,2))
        self.assertEqual(self.sql('budgets',742,'cost').fetchone(),('project','project-A','USD',500,270,0))
        self.assertEqual(self.sql('budgets',806,'cost').fetchone(),(500,270,0,2))

    def test_release_without_charging_and_replay(self):
        self.reserve()
        self.assertEqual(self.sql('budgets',985,'task').fetchall(),[('r','cost',300)])
        self.assertEqual(self.sql('budgets',1002,'r').rowcount,1)
        self.assertEqual(self.sql('budgets',1007,300,'cost').rowcount,1)
        self.assertEqual(self.sql('budgets',985,'task').fetchall(),[])
        self.assertEqual(self.sql('budgets',719,250,3,'cost').rowcount,1)
        self.assertEqual(self.sql('budgets',806,'cost').fetchone(),(250,0,0,3))

    def test_missing_identifiers_do_not_mutate_a_real_row(self):
        self.reserve()
        for line in (691,742,806,920,985):
            self.assertIsNone(self.sql('budgets',line,'absent').fetchone())
        for line,args in [(719,(250,3)),(839,(400,2)),(944,(270,)),(950,(270,300)),(1002,()),(1007,(300,))]:
            self.assertEqual(self.sql('budgets',line,*args,'absent').rowcount,0)
        self.assertEqual(self.sql('budgets',806,'cost').fetchone(),(500,0,300,1))
        self.assertEqual(self.sql('budgets',920,'task').fetchall(),[('r','cost',300)])

    def test_duplicate_charge_rolls_back_both_updates(self):
        self.reserve()
        self.db.execute('BEGIN IMMEDIATE')
        try:
            self.assertEqual(self.sql('budgets',839,400,2,'cost').rowcount,1)
            with self.assertRaisesRegex(sqlite3.IntegrityError,'UNIQUE'):
                self.sql('budgets',846,'another','cost','task',100,'price-1','operation')
        finally:
            self.db.execute('ROLLBACK')
        self.assertEqual(self.sql('budgets',806,'cost').fetchone(),(500,0,300,1))
        self.assertEqual(self.sql('budgets',920,'task').fetchall(),[('r','cost',300)])


if __name__ == '__main__':
    unittest.main()
