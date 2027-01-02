# SPDX-License-Identifier: Apache-2.0
"""Single SQLite projection contract. Execute the SQL strings used by the store on an in-memory corpus."""
import re
import sqlite3
import unittest
from pathlib import Path

STORE = Path(__file__).resolve().parents[1] / 'crates/unleash-store/src'
SCHEMA = (STORE / 'schema.sql').read_text(encoding='utf-8')
CODE = (STORE / 'conversations.rs').read_text(encoding='utf-8')


def statement(section, start):
    block = CODE.split('fn ' + section + '(', 1)[1]
    sql = re.search('"' + re.escape(start) + r'[^"]+"', block).group()[1:-1]
    return sql


class StoreProjection(unittest.TestCase):
    def setUp(self):
        db = sqlite3.connect(':memory:')
        self.addCleanup(db.close)
        self.db = db
        # The two production tables are isolated from unrelated data and foreign keys.
        for table in ('conversations', 'conversation_messages'):
            db.executescript(re.search(r'CREATE TABLE ' + table + r' \([^;]+;', SCHEMA).group())
        self.thread = '11100000-0000-4000-8000-000000000022'
        db.execute("""INSERT INTO conversations (conversation_id,subject_kind,subject_id,state,revision,created_at_ms,updated_at_ms)
                      VALUES(?, 'global', 'test', 'open', 3, 1000, 1002)""", (self.thread,))

    def insert(self, number, time, body):
        sql = statement('tx_send_human_message', 'INSERT INTO conversation_messages(')
        self.db.execute(sql, (f'11100000-0000-4000-8000-{number:012}', self.thread, 'test', None,
                              'project', body, '[]', 1, 0, None, None, None, time))

    def check_preview(self, same_time):
        self.insert(90, 1001, "première note")
        self.insert(21, 1001 if same_time else 1002, "dernière note")
        preview = self.db.execute(statement('read_conversation_conn', 'SELECT c.conversation_id'), (self.thread,)).fetchone()[-1]
        self.assertEqual(preview, 'dernière note')
        endings = {}
        for section in ('read_conversation_tail_conn', 'read_conversation_detail_conn'):
            rows = self.db.execute(statement(section, 'SELECT message_id, conversation_id'), (self.thread, 2, 0)).fetchall()
            endings[section] = rows[-1][5]
        self.assertEqual(endings, dict.fromkeys(endings, preview))

    def test_B006_equal_timestamp_same_last_message(self):
        self.check_preview(True)

    def test_different_timestamps_control(self):
        self.check_preview(False)


if __name__ == '__main__':
    unittest.main()
