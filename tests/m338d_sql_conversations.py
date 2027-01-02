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


def uid(n):
    return f'00000000-0000-4000-8000-{n:012d}'


class Conversations(Scenario):
    def setUp(self):
        super().setUp()
        self.insert('principals',principal_id=uid(2),principal_kind='user',actor_id='writer',created_at_ms=101)
        for k in (0,1):
            self.insert('projects',project_id=uid(10+k),name=('Budget','Inventaire')[k],created_at_ms=102)
            self.insert('goals',goal_id=uid(20+k),project_id=uid(10+k),owner_kind='user',owner_user_id=uid(2),
                        completion_policy='human',state=('active','draft')[k],definition_ref='Goal',revision=1,created_at_ms=103)
            self.insert('missions',mission_id=uid(30+k),project_id=uid(10+k),goal_id=uid(20+k),owner_kind='user',
                        owner_user_id=uid(2),completion_policy='human',state=('active','paused')[k],revision=1)
            self.insert('agents',agent_id=uid(40+k),project_id=uid(10+k),state=('active','paused')[k],
                        level=('N','N+1')[k],revision=1)
            self.insert('conversations',conversation_id=uid(50+k),project_id=uid(10+k),mission_id=uid(30+k),
                        subject_kind='mission',subject_id=uid(30+k),title=('Bilan trimestriel','Mise à jour')[k],
                        state=('open','archived')[k],revision=1,created_at_ms=105,updated_at_ms=109)

    def send(self, message, text, conv=50, when=110):
        self.insert('conversation_messages',message_id=uid(message),conversation_id=uid(conv),
                    sender_principal_id=uid(2),audience='mission',body_text=text,created_at_ms=when)

    def page(self, pattern, project=None, mission=None, limit=10, offset=0):
        total=self.sql('conversations',2523,project,mission,pattern).fetchone()[0]
        rows=self.sql('conversations',2534,project,mission,pattern,limit,offset).fetchall()
        return total,rows

    def test_title_without_messages_is_one_hit(self):
        self.assertEqual(self.page('%Bilan%'),(1,[(uid(50),None)]))
        self.assertEqual(self.page('%Missing%'),(0,[]))

    def test_D003_title_only_does_not_promote_unrelated_message_to_matched_message(self):
        self.send(60,'Avril')
        self.assertEqual(self.page('%Bilan%'),(1,[(uid(50),None)]))

    def test_D003_count_and_offset_must_not_depend_on_unrelated_bodies(self):
        self.send(60,'Avril')
        self.send(61,'Mai',when=111)
        self.send(62,'Juin',when=112)
        self.assertEqual(self.page('%Bilan%',limit=1,offset=1),(1,[]))

    def test_D003_each_message_assigned_to_a_hit_must_match_the_term(self):
        self.send(60,'Avril')
        self.send(61,'Bilan de mai',when=111)
        total,hits=self.page('%Bilan%')
        self.assertEqual(total,len(hits))
        linked=[self.sql('conversations',2576,m).fetchone()[5] for _,m in hits if m]
        self.assertEqual(linked,['Bilan de mai'])

    def test_body_only_with_project_mission_and_literal_wildcards(self):
        self.send(60,'B_10% atteint')
        self.send(61,'BX100 atteint',when=111)
        self.send(62,'B_10% ailleurs',conv=51,when=112)
        pattern=r'%B\_10\%%'
        self.assertEqual(self.page(pattern),(2,[(uid(51),uid(62)),(uid(50),uid(60))]))
        self.assertEqual(self.page(pattern,uid(10),uid(30)),(1,[(uid(50),uid(60))]))
        self.assertEqual(self.page(pattern,uid(10),uid(31)),(0,[]))
        self.assertEqual(self.page(pattern,uid(11),uid(31)),(1,[(uid(51),uid(62))]))
        self.assertEqual(self.page(pattern,limit=1,offset=1),(2,[(uid(50),uid(60))]))

    def test_preview_by_thread_for_empty_and_multibyte_text(self):
        self.assertIsNone(self.sql('conversations',2342,uid(999)).fetchone())
        self.assertEqual(self.sql('conversations',2342,uid(50)).fetchone()[-1],'')
        content='À suivre 🗂 '+('ô'*180)
        self.send(60,content)
        self.assertEqual(self.sql('conversations',2342,uid(50)).fetchone()[-1],content[:160])
        self.assertEqual(self.sql('conversations',2342,uid(51)).fetchone()[-1],'')
        self.assertEqual(self.sql('conversations',2576,uid(60)).fetchone()[5],content)
        self.assertIsNone(self.sql('conversations',2576,uid(999)).fetchone())

    def test_older_page_and_recent_page_agree(self):
        for i in range(6):
            self.send(60+i,'Compte rendu '+str(i),when=110+i)
        self.send(90,'Autre projet',conv=51,when=150)
        for line in (2371,2416):
            self.assertEqual(self.sql('conversations',line,uid(50)).fetchone(),(6,))
            self.assertEqual(self.sql('conversations',line,uid(999)).fetchone(),(0,))
        for line in (2376,2424):
            self.assertEqual([x[0] for x in self.sql('conversations',line,uid(50),3,3)],[uid(63),uid(64),uid(65)])
            self.assertEqual(self.sql('conversations',line,uid(999),2,0).fetchall(),[])

    def test_UNL_B006_same_millisecond_preview_agrees_with_tail(self):
        self.send(69,'Question')
        self.send(60,'Réponse')
        last=self.sql('conversations',2424,uid(50),2,0).fetchall()[-1][5]
        self.assertEqual(self.sql('conversations',2342,uid(50)).fetchone()[-1],last)

    def test_list_filters_and_counts_match_for_permanent_and_empty_threads(self):
        self.send(60,'Partage')
        for filters,expected in [((None,None,None,None),[(uid(50),'Partage'),(uid(51),'')]),
                                 ((uid(10),uid(30),'mission','open'),[(uid(50),'Partage')]),
                                 ((uid(11),uid(31),'mission','archived'),[(uid(51),'')]),
                                 ((uid(10),uid(31),'mission','open'),[]),
                                 ((uid(10),uid(30),'agent','open'),[]),((uid(10),uid(30),'mission','archived'),[])]:
            with self.subTest(filters=filters):
                self.assertEqual(self.sql('conversations',2469,*filters).fetchone(),(len(expected),))
                rows=self.sql('conversations',2478,*filters,10,0).fetchall()
                self.assertEqual([(r[0],r[-1]) for r in rows],expected)

    def test_agent_has_one_open_session_and_closed_history(self):
        for sid,state in [(100,'closed'),(101,'open')]:
            self.insert('sessions',session_id=uid(sid),agent_id=uid(40),revision=1,state=state,created_at_ms=123)
        with self.assertRaisesRegex(sqlite3.IntegrityError,'UNIQUE'):
            self.insert('sessions',session_id=uid(102),agent_id=uid(40),revision=1,state='open',created_at_ms=130)
        self.assertEqual(self.sql('conversations',2721,uid(40)).fetchone()[-1],uid(101))
        self.assertIsNone(self.sql('conversations',2721,uid(41)).fetchone()[-1])
        self.assertIsNone(self.sql('conversations',2721,uid(999)).fetchone())
        self.assertEqual(self.sql('conversations',2752,None,None,None,10,0).fetchall()[1][-1],uid(101))
        self.assertEqual(self.sql('conversations',2744,None,None,None).fetchone(),(2,))
        self.assertEqual(self.sql('conversations',2803,uid(40)).fetchone(),(None,))
        self.insert('mission_assignments',assignment_id=uid(150),mission_id=uid(30),agent_id=uid(40),
                    role_version_id='role',scope_id=uid(10),scope_revision=1,assignment_epoch=4,state='active',revision=2)
        self.assertEqual(self.sql('conversations',2803,uid(40)).fetchone(),(4,))

    def test_conversation_message_content_is_fixed_but_processing_can_advance(self):
        self.send(60,'Compte rendu')
        with self.assertRaisesRegex(sqlite3.IntegrityError,'immutable'):
            self.db.execute("UPDATE conversation_messages SET body_text='Autre texte' WHERE message_id=?",(uid(60),))
        with self.assertRaisesRegex(sqlite3.IntegrityError,'never be deleted'):
            self.db.execute("DELETE FROM conversation_messages WHERE message_id=?",(uid(60),))
        self.db.execute("UPDATE conversation_messages SET needs_processing=1 WHERE message_id=?",(uid(60),))
        row=self.sql('conversations',2576,uid(60)).fetchone()
        self.assertEqual((row[5],row[8]),('Compte rendu',1))

    def test_goal_mission_agent_filters_do_not_mix_projects(self):
        for single,count,page,expected,values in [
                (2597,2617,2625,20,('active','user')),
                (2656,2682,2690,30,(uid(20),'active')),
                (2721,2744,2752,40,('N','active'))]:
            self.assertEqual(self.sql('conversations',single,uid(expected)).fetchone()[0],uid(expected))
            self.assertIsNone(self.sql('conversations',single,uid(999)).fetchone())
            for filters,n in [((None,None,None),2),((uid(10),*values),1),
                              ((uid(11),*values),0),((uid(10),'unknown',values[1]),0),
                              ((uid(10),values[0],'unknown'),0)]:
                self.assertEqual(self.sql('conversations',count,*filters).fetchone(),(n,))
                rows=self.sql('conversations',page,*filters,10,0).fetchall()
                self.assertEqual(len(rows),n)
                if n==1:self.assertEqual(rows[0][0],uid(expected))


if __name__ == '__main__':
    unittest.main()
