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


class Publication(Scenario):
    def auto(self,line,*args):
        return self.sql('automations',line,*args)

    def plan(self,line,*args):
        return self.sql('workflow_run_plan',line,*args)

    def setUp(self):
        super().setUp()
        self.insert('projects',project_id='sales',name='Sales',created_at_ms=101)
        self.insert('principals',principal_id='author',actor_id='writer',principal_kind='user',created_at_ms=102)
        self.insert('discovery_receipts',discovery_receipt_id='proof',authority_generation='g',decision='valid',
                    content_hash='report',created_at_ms=103)
        for obj in ('definition','workflow','driver','contract','data','bundle','schema','updated'):
            self.insert('object_records',object_hash=obj,relative_path='docs/'+obj,object_generation=1,byte_length=120,
                        media_type='application/json',state='live',created_at_ms=104)
        self.auto(2181,'draft','sales','entry_auto','manual',None,None,None,None,'definition','["replay"]','author',105)
        self.auto(2265,'assessment','automation_draft','draft','{}','local','passed','report',106)
        self.auto(2367,'assessment','validated',2,107,'draft')
        self.insert('workflow_versions',workflow_version_id='wf',schema_version=1,visibility='published',
                    content_hash='workflow',publication_project_id='sales',created_at_ms=108)
        self.insert('object_references',reference_id='definition-link',object_hash='workflow',owner_kind='workflow_version',
                    owner_id='wf',source_field='content_hash',state='live')
        self.insert('missions',mission_id='m',project_id='sales',owner_kind='user',owner_user_id='author',
                    completion_policy='human',state='active',revision=2)
        self.insert('workflow_runs',run_id='run',mission_id='m',workflow_version_id='wf',selection_reason='direct',
                    effective_bundle_hash='bundle',state='running',revision=1,started_at_ms=108)
        self.insert('step_instances',step_id='step',run_id='run',definition_node_id='step',iteration_vector='[]',
                    step_attempt=1,state='running',revision=1)
        self.auto(4204,'writer','publish','g','receipt','request','Publish','digest','draft','{}',200,1,109)
        self.insert('source_bindings',source_binding_id='source',project_id='sales',kind='table',target_ref='sheet',
                    state='active',revision=1,created_at_ms=109)

    def record(self,version=1,owner='sales',mode='replay',workflow='wf'):
        scope='global' if owner=='global' else 'project'
        rid=f'reg-{owner}-{version}'
        vid=f'auto-{owner}-{version}'
        if version==1:
            self.auto(2977,scope,owner,'entry_auto')
        else:
            self.assertEqual(self.auto(2965,version,scope,owner,'entry_auto').rowcount,1)
        self.auto(2984,rid,scope,owner,'entry_auto',version,'definition','author','proof','assessment',110+version)
        self.auto(3003,vid,rid,'schema','definition')
        self.auto(3015,vid,mode,workflow,'forbidden' if mode=='replay' else 'allowed_bounded','driver','contract')
        self.insert('object_references',reference_id=rid+'-object',object_hash='definition',owner_kind='registry_version',
                    owner_id=rid,source_field='content_hash',state='live')
        return vid,rid

    def test_revision_and_publication_round_trip_including_stale_edits(self):
        d=self.auto(3562,'draft').fetchone()
        self.assertEqual(d[10:13],('assessment','validated',2))
        self.assertEqual(self.auto(3630,'assessment').fetchone()[1:6],('automation_draft','draft','{}','local','passed'))
        self.assertEqual(self.auto(1291,'updated','["replay"]',3,110,'draft').rowcount,1)
        self.assertEqual(self.auto(3562,'draft').fetchone()[8:13],('updated','["replay"]',None,'draft',3))
        self.assertEqual(self.auto(2367,'assessment','validated',4,111,'draft').rowcount,1)
        self.assertEqual(self.auto(3031,5,112,'draft').rowcount,1)
        self.assertEqual(self.auto(3562,'draft').fetchone()[11:13],('published',5))
        self.assertEqual(self.auto(1291,'definition','[]',2,111,'other').rowcount,0)
        self.assertEqual(self.auto(2367,'assessment','validated',2,111,'other').rowcount,0)
        self.assertEqual(self.auto(3031,5,112,'other').rowcount,0)

    def test_version_increment_is_monotone_and_unique(self):
        coords=('project','sales','entry_auto')
        self.assertEqual(self.auto(2873,*coords).fetchone(),(0,))
        self.assertIsNone(self.auto(2890,*coords).fetchone())
        v,r=self.record()
        self.assertEqual(self.auto(2873,*coords).fetchone(),(1,))
        self.assertEqual(self.auto(2890,*coords).fetchone(),(1,))
        self.record(2)
        self.assertEqual(self.auto(2873,*coords).fetchone(),(2,))
        self.assertEqual(self.auto(2890,*coords).fetchone(),(2,))
        with self.assertRaisesRegex(sqlite3.IntegrityError,'UNIQUE'):
            self.auto(2984,'duplicate',*coords,2,'definition','author','proof','assessment',118)
        self.assertEqual(self.auto(2965,3,'project','east','entry_auto').rowcount,0)
        self.assertEqual(self.auto(2217,v).fetchone(),('entry_auto','project','sales'))
        self.assertEqual(self.auto(3286,v).fetchone(),(r,'published','project','sales','entry_auto',2))
        self.assertEqual(self.auto(3479,v).fetchone(),(r,'published',2))
        self.assertEqual(self.auto(3751,v).fetchone()[:7],(v,r,'project','sales','entry_auto',1,'published'))
        self.assertEqual(self.auto(3812,v).fetchall(),[(v,'replay','wf','forbidden','driver','contract')])

    def test_search_filters_pagination_and_replay_mode(self):
        a,_=self.record()
        b,r=self.record(2,mode='supervised')
        self.auto(3409,'deprecated',r)
        for filters,ids in [((None,None,None,None,None),[b,a]),
                             (('project','sales','published',r'%entry\_auto%','replay'),[a]),
                             (('project','sales','deprecated',None,'supervised'),[b]),
                             (('global',None,None,None,None),[]),((None,'south',None,None,None),[]),
                             ((None,None,'revoked',None,None),[]),((None,None,None,'%absent%',None),[]),
                             ((None,None,None,None,'missing'),[])]:
            self.assertEqual([x[0] for x in self.auto(4001,*filters,10)],ids)
        self.assertEqual([x[0] for x in self.auto(4001,None,None,None,None,None,1)],[b])

    def test_scope_and_exact_coordinates(self):
        a,r=self.record()
        b,g=self.record(owner='global')
        coords=('automation','entry_auto',1,'sales')
        self.assertEqual(self.plan(509,*coords,'project','sales').fetchall(),[(r,'definition','project','sales')])
        self.assertEqual(self.plan(509,*coords,'global','global').fetchall(),[(g,'definition','global','global')])
        self.assertEqual({x[0] for x in self.plan(509,*coords,None,None)},{r,g})
        self.assertEqual(self.plan(509,*coords,'project','elsewhere').fetchall(),[])
        self.assertEqual(self.plan(643,a,1,'definition','sales').fetchall(),[(a,'published')])
        self.assertEqual(self.plan(643,b,1,'definition','sales').fetchall(),[(b,'published')])
        self.assertEqual(self.plan(643,a,1,'definition','south').fetchall(),[])
        self.assertEqual(self.plan(643,a,2,'definition','sales').fetchall(),[])
        self.assertEqual(self.plan(643,a,1,'updated','sales').fetchall(),[])
        self.assertEqual(self.plan(687,a,'replay').fetchone(),('wf','forbidden','driver','contract'))
        self.assertIsNone(self.plan(687,a,'supervised').fetchone())
        self.assertEqual(self.plan(1529,a,'replay','wf','forbidden','driver','contract').fetchone(),('published',))
        self.assertIsNone(self.plan(1529,a,'replay','wf','forbidden','other-driver','contract').fetchone())

    def test_new_and_existing_runs_distinguish_deprecation(self):
        a,r=self.record()
        for state,new_ok,resume_ok in [('published',1,1),('deprecated',0,1),('revoked',0,0)]:
            self.assertEqual(self.auto(3409,state,r).rowcount,1)
            self.assertEqual(self.plan(1427,r,'definition',0).fetchone(),(new_ok,))
            self.assertEqual(self.plan(1427,r,'definition',1).fetchone(),(resume_ok,))
            self.db.execute('UPDATE workflow_versions SET visibility=? WHERE workflow_version_id=?',(state,'wf'))
            self.assertEqual(self.plan(819,'wf',0).fetchone(),('workflow',) if new_ok else None)
            self.assertEqual(self.plan(819,'wf',1).fetchone(),('workflow',) if resume_ok else None)
        self.assertEqual(self.auto(3409,'deprecated','absent').rowcount,0)

    def test_D006_publish_precheck_and_new_run_have_same_visibility_contract(self):
        source=(STORE/'automations.rs').read_text(encoding='utf-8')
        self.db.execute("UPDATE workflow_versions SET visibility='deprecated' WHERE workflow_version_id='wf'")
        before=self.auto(2721,'wf').fetchone()[0]
        self.assertEqual(before,'deprecated')
        body=source.split('fn verify_publishable_workflow_version_tx(',1)[1].split('\n}',1)[0]
        accepted=re.search(r'Some\(([^()]+)\)\s*=>\s*Ok\(\(\)\)',body)
        self.assertIsNotNone(accepted,'Recheck producer contract after source changes')
        labels=re.findall(r'"([a-z_]+)"',accepted[1])
        self.assertIn('published',labels)
        if 'deprecated' not in labels:
            self.assertRegex(body,r'Some\([^)]*\)\s*=>\s*Err')
            return
        a,_=self.record()
        self.assertEqual(self.plan(643,a,1,'definition','sales').fetchall(),[(a,'published')])
        wf=self.plan(687,a,'replay').fetchone()[0]
        self.assertEqual(self.plan(819,wf,0).fetchone(),('workflow',),
                         'A published mode must be resolvable for a new run, or be refused before publication')

    def test_revocation_removes_one_mode_but_not_an_independent_workflow(self):
        a,r=self.record()
        self.insert('workflow_versions',workflow_version_id='wf2',schema_version=1,visibility='published',
                    content_hash='updated',publication_project_id='sales',created_at_ms=100)
        self.record(2,workflow='wf2')
        self.assertEqual(self.auto(3449,'run').fetchall(),[])
        self.auto(3409,'revoked',r)
        self.assertEqual(self.auto(3414,a).rowcount,1)
        self.assertEqual(self.auto(3414,'unknown').rowcount,0)
        self.assertEqual(self.auto(3423,3,'project','sales','entry_auto').rowcount,1)
        self.assertEqual(self.auto(3423,3,'project','missing','entry_auto').rowcount,0)
        self.assertEqual(self.auto(3449,'run').fetchall(),[('wf',)])
        self.assertEqual(self.auto(2721,'wf2').fetchone(),('published',))
        self.assertEqual(self.auto(3479,a).fetchone(),(r,'revoked',3))

    def test_exact_workflow_publication_requires_live_object_and_reference(self):
        self.insert('workflow_validation_catalogues',project_id='sales',catalogue_digest='cat',manifest_jcs=b'{}')
        self.insert('workflow_validation_reports',validation_report_id='report',project_id='sales',
                    catalogue_digest='cat',report_json='{}')
        self.insert('workflow_publication_versions',workflow_version_id='wf',workflow_id='ledger',
                    version=1,validation_report_id='report')
        self.assertEqual(self.plan(571,'workflow','sales').fetchall(),[('wf',)])
        self.assertEqual(self.plan(571,'workflow','other').fetchall(),[])
        self.assertEqual(self.plan(571,'missing','sales').fetchall(),[])
        self.assertEqual(self.plan(1404,'workflow_version','wf','content_hash','workflow').fetchone(),(1,))
        self.assertEqual(self.plan(1404,'workflow_version','wf','content_hash','different').fetchone(),(0,))
        self.db.execute("UPDATE object_references SET state='tombstone'")
        self.assertEqual(self.plan(571,'workflow','sales').fetchall(),[])
        self.db.execute("UPDATE object_references SET state='live'")
        self.assertEqual(self.plan(2274,'run').fetchone(),('bundle','workflow',1,1))
        self.db.execute("UPDATE object_records SET state='tombstone' WHERE object_hash IN ('bundle','workflow')")
        self.assertEqual(self.plan(2274,'run').fetchone(),('bundle','workflow',0,0))
        self.assertEqual(self.plan(571,'workflow','sales').fetchall(),[])
        self.assertIsNone(self.plan(2274,'absent').fetchone())
        self.assertEqual(self.plan(1404,'workflow_version','wf','content_hash','workflow').fetchone(),(0,))

    def test_exact_data_revision_and_attachment_of_first_report(self):
        self.assertEqual(self.auto(3118,'data-v1').fetchone(),(0,))
        self.assertEqual(self.auto(3202,'source').fetchone(),('sales',))
        self.auto(3170,'data-v1','source',None,None,'schema','parser','data',350,'receipt',119)
        self.assertEqual(self.auto(3118,'data-v1').fetchone(),(1,))
        self.assertEqual(self.plan(750,'data-v1').fetchone(),('sales','data',350,None))
        self.assertIsNone(self.plan(750,'unknown').fetchone())
        self.assertEqual(self.auto(2009,'data-v1').fetchall(),[])
        self.insert('object_references',reference_id='schema-link',object_hash='schema',owner_kind='automation_data_revision',
                    owner_id='data-v1',source_field='schema_hash',state='live')
        self.assertEqual(self.auto(2009,'data-v1').fetchall(),[('schema','live')])
        self.auto(2265,'review-1','automation_data_revision','data-v1','{}','local','passed','report',124)
        self.auto(2265,'review-2','automation_data_revision','data-v1','{}','local','failed','report',124)
        self.assertEqual(self.plan(775,'data-v1').fetchone(),('failed','{}'))
        self.assertIsNone(self.plan(775,'missing').fetchone())
        self.assertEqual(self.auto(1704,'review-1','data-v1').rowcount,1)
        self.assertEqual(self.auto(1704,'review-2','data-v1').rowcount,0)
        self.assertEqual(self.auto(3849,'data-v1').fetchone()[6:10],('data',350,'receipt','review-1'))
        self.assertEqual(self.plan(774,'review-1').fetchone(),('passed','{}'))
        self.assertIsNone(self.plan(774,'missing').fetchone())
        a,_=self.record()
        self.assertEqual(self.auto(3253,'run').fetchone(),(0,))
        self.assertIsNone(self.plan(2012,'run').fetchone())
        self.insert('automation_runs',run_id='run',automation_version_id=a,data_revision_id='data-v1',
                    automation_mode='replay',model_policy='forbidden',driver_manifest_hash='driver')
        self.assertEqual(self.auto(3253,'run').fetchone(),(1,))
        self.assertEqual(self.plan(2012,'run').fetchone(),('data-v1','data',350))
        self.auto(3409,'revoked','reg-sales-1')
        self.assertEqual(self.auto(3449,'run').fetchone(),(a,))

    def test_evaluation_passed_report_and_checkpoint(self):
        self.auto(2442,'evaluation','draft',2,'definition','wf','run',None,'replay','forbidden','simulation',
                  'local','assessment',0,0,'passed','[]','receipt',117,118)
        self.assertEqual(self.auto(3674,'evaluation').fetchone()[14],'passed')
        self.assertEqual(self.auto(2758,'draft','definition','replay').fetchall(),[('{}',)])
        self.assertEqual(self.auto(2758,'draft','updated','replay').fetchall(),[])
        self.assertEqual(self.auto(3253,'run').fetchone(),(1,))
        self.assertEqual(self.auto(3223,'step','run').fetchone(),('running','running','sales'))
        self.assertIsNone(self.auto(3223,'step','missing').fetchone())
        self.auto(1872,'check','run','step','ready',1,'observed',1,'none',None,None,112,None)
        self.assertEqual(self.auto(3911,'check').fetchone()[13:15],('open',1))
        self.assertEqual(self.auto(2577,'continue','checked',None,None,'decided',2,113,'check').rowcount,1)
        self.assertEqual(self.auto(2577,'continue','checked',None,None,'decided',2,113,'missing').rowcount,0)
        self.assertEqual(self.auto(3911,'check').fetchone()[13:15],('decided',2))

    def test_receipt_against_wrong_actor_and_empty_targets(self):
        self.assertEqual(self.auto(4107,'writer','publish').fetchone(),('receipt','g','digest','full','{}'))
        self.assertIsNone(self.auto(4107,'another','publish').fetchone())
        for line in (2217,2629,2721,3202,3286,3479,3562,3630,3674,3751,3812,3849,3911,4324):
            self.assertIsNone(self.auto(line,'missing').fetchone())
        self.assertEqual(self.auto(2629,'run').fetchone(),('operational',))
        self.assertEqual(self.auto(4324,'run').fetchone(),(None,))
        for line,key in ((4232,'author'),(4249,'definition')):
            self.assertEqual(self.auto(line,key).fetchone(),(1,))
            self.assertEqual(self.auto(line,'missing').fetchone(),(0,))
        self.assertEqual(self.plan(799,'definition').fetchone(),(1,))
        self.assertEqual(self.plan(799,'missing').fetchone(),(0,))
        self.assertEqual(self.plan(862,'run').fetchone(),(0,))
        self.insert('object_references',reference_id='bundle-link',owner_kind='workflow_run',owner_id='run',
                    source_field='effective_bundle_hash',object_hash='bundle',state='live')
        self.assertEqual(self.plan(862,'run').fetchone(),(1,))
        self.auto(4204,'writer','run','g','started','request','CreateRun','digest','run-only-receipt','{}',200,1,109)
        self.assertEqual(self.plan(862,'run-only-receipt').fetchone(),(1,))


if __name__ == '__main__':
    unittest.main()
