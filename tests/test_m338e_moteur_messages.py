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


class HumanMessages(Local):
    def setUp(self):
        super().setUp()
        self.p=self.client.create_project('Factures')
        self.thread=uid()

    def send(self,body,revision,cid=None):
        data={'body':body,'audience':'project'}
        if revision:
            data['conversation_id']=self.thread
        return self.c('SendHumanMessage',self.thread,revision,data,self.p,cid)

    def history(self,**criteria):
        return self.q('GetConversation',dict(conversation_id=self.thread,**criteria),self.p)

    def search(self,term,**criteria):
        return self.q('SearchConversations',dict(query=term,**criteria),self.p)

    def test_j0_and_unsubmitted_blank_message(self):
        self.assertEqual(self.q('ListConversations',{},self.p)['items'],[])
        for blank in ('','   '):
            self.check_refused(lambda:self.send(blank,0),'InvalidArgument')
            self.assertEqual(self.db('SELECT COUNT(*) FROM conversation_messages'),[(0,)])
        self.assertEqual(self.q('ListConversations',{},self.p)['items'],[])

    def test_visible_body_preserves_unicode_linebreaks_and_correlation(self):
        message='Dépôt à valider\nFacturé 20,37 € — reçu ✔'
        action=self.send(message,0)
        result=self.history()
        self.assertEqual(result['assistant_turns'],[])
        self.assertEqual(len(result['messages']),1)
        item=result['messages'][0]
        self.assertEqual((item['body'],item['conversation_id'],item['command_receipt_id']),
                         (message,self.thread,action['receipt_id']))
        self.assertFalse(item['needs_processing'])
        self.assertEqual(self.q('GetMessage',dict(message_id=item['message_id'],conversation_id=self.thread),self.p),item)
        self.assertEqual(self.db('SELECT body_text,command_receipt_id FROM conversation_messages WHERE message_id=?',
                         item['message_id']),[(message,action['receipt_id'])])
        self.assertEqual(self.db('SELECT COUNT(*) FROM invocations'),[(0,)])

    def test_forward_and_backward_pagination_reconstruct_same_order(self):
        expected=['Pièce '+str(i) for i in range(5)]
        for n,text in enumerate(expected):
            self.send(text,n)
        front=self.pages('GetConversation',self.p,dict(conversation_id=self.thread),size=2,field='messages')
        self.assertEqual([x['body'] for x in front],expected)
        chunks=[]
        marker='tail'
        while marker and len(chunks)<4:
            page=self.history(page_size=2,opaque_cursor=marker)
            marker=page.get('next_cursor')
            chunks.insert(0,[x['message_id'] for x in page['messages']])
        self.assertIsNone(marker)
        self.assertEqual([x for chunk in chunks for x in chunk],[x['message_id'] for x in front])
        self.assertEqual(self.history()['conversation']['last_message_preview'],expected[-1])
        self.assertEqual(self.history(page_size=2,opaque_cursor='tail_before_0')['messages'],[])
        for malformed in ('tail_before_x','p_','unknown'):
            self.check_refused(lambda:self.history(page_size=1,opaque_cursor=malformed),'InvalidArgument')

    def test_SQL_UNL_D003_search_excerpts_match_body_when_title_matches(self):
        self.send('Bilan du trimestre',0)
        self.send('Avril',1)
        self.send('Mai',2)
        search=self.search('Bilan')
        self.assertEqual([c['conversation_id'] for c in search['items']],[self.thread])
        self.assertEqual(self.history()['conversation']['title'],'Bilan du trimestre')
        hits=[m['body'] for m in search['matching_messages']]
        self.observe(f'{len(hits)} matching_messages for one real occurrence')
        self.assertEqual(hits,['Bilan du trimestre'])

    def test_SQL_UNL_D003_title_does_not_consume_unrelated_pages(self):
        self.send('Bilan du trimestre',0)
        self.send('Avril',1)
        self.send('Mai',2)
        first=self.search('Bilan',page_size=1)
        self.assertEqual(first['items'][0]['conversation_id'],self.thread)
        self.assertEqual([m['body'] for m in first['matching_messages']],['Bilan du trimestre'])
        self.assertFalse(first.get('next_cursor'))

    def test_body_only_filters_keep_literal_percent_and_underscore(self):
        self.send('Revue',0)
        self.send('A_12% est le seuil',1)
        self.send('AX123 est un code',2)
        result=self.search('A_12%')
        self.assertEqual([x['body'] for x in result['matching_messages']],['A_12% est le seuil'])
        self.assertEqual(self.search('Sans résultat')['matching_messages'],[])
        self.assertEqual(self.search('Sans résultat')['items'],[])

    def test_same_intention_after_a_followup_does_not_repeat_the_first_message(self):
        cmd=uid()
        original=self.send('Initial',0,cmd)
        self.send('Complément',1)
        receipt=self.send('Initial',0,cmd)
        self.assertEqual(original,receipt)
        self.assertEqual(self.receipt(cmd),original)
        current=self.history()
        self.assertEqual([m['body'] for m in current['messages']],['Initial','Complément'])
        self.assertEqual(current['conversation']['revision'],2)
        self.assertEqual(current['conversation']['last_message_preview'],'Complément')
        self.assertEqual(self.db('SELECT COUNT(*) FROM conversation_messages WHERE command_receipt_id=?',
                                  original['receipt_id']),[(1,)])
        self.check_refused(lambda:self.send('Modification',0,cmd),'IdempotencyConflict')
        self.assertEqual(self.db('SELECT COUNT(*) FROM conversation_messages'),[(2,)])

    def test_sequential_stale_reply_rejected_then_manual_recovery(self):
        self.send('Période',0)
        self.send('Janvier',1)
        self.check_refused(lambda:self.send('Février',1),'RevisionConflict')
        item=self.history()
        self.assertEqual(item['conversation']['revision'],2)
        self.assertEqual([x['body'] for x in item['messages']],['Période','Janvier'])
        self.send('Février',2)
        self.assertEqual([x['body'] for x in self.history()['messages']],['Période','Janvier','Février'])

    def test_004_concurrent_replies_preserve_the_supplied_revision(self):
        # Distinct client command IDs and the same aggregate/revision.
        double=0
        for n in range(6):
            self.thread=uid()
            self.send('Période',0)
            labels=('Janvier','Février')
            attempts=self.race(lambda:self.send(labels[0],1),lambda:self.send(labels[1],1))
            errors=[code for code,_ in attempts if code]
            successes=[r for code,r in attempts if code is None]
            item=self.history()
            stored=self.db('SELECT body_text FROM conversation_messages WHERE conversation_id=?',self.thread)
            self.assertEqual(len(item['messages']),len(stored))
            self.assertEqual(item['conversation']['revision'],len(stored))
            self.assertEqual(len(set(x['command_id'] for x in successes)),len(successes))
            if len(successes)==2:
                self.assertEqual(sorted(x['new_revision'] for x in successes),[2,3])
                self.assertCountEqual([row[0] for row in stored],['Période',*labels])
                double+=1
            else:
                self.assertEqual(errors,['RevisionConflict'])
                self.assertEqual(len(stored),2)
        self.observe(f'concurrent pairs=6 double commits={double} when expected_revision=1')
        self.assertEqual(double,0,'Two commands from revision 1 advanced the same thread to revision 3')


    def test_summary_retains_codepoints_after_preview_limit(self):
        long='Été '+('ô'*220)
        self.send(long,0)
        detail=self.history()
        self.assertEqual(detail['messages'][0]['body'],long)
        self.assertEqual(detail['conversation']['last_message_preview'],long[:160])
        self.assertEqual(self.q('ListConversations',{},self.p)['items'][0]['last_message_preview'],long[:160])


if __name__=='__main__':
    unittest.main(verbosity=2)

