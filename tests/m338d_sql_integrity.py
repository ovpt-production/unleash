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


# Each complete row can be persisted with all original triggers, in dependency order.
# The second object supplies one distinguishing mutation per known business CHECK.
# Numbers locate the constraint at the baseline, not a result obtained from a
# rewritten SQL expression. SQLite itself must reject the intact INSERT.

FIXTURES = {'principals': ({'principal_id': 'operator',
                 'principal_kind': 'user',
                 'actor_id': 'actor_id',
                 'created_at_ms': 1000},
                {759: {'principal_kind': 'invalid'}}),
 'projects': ({'project_id': 'project', 'name': 'Atelier – clôture', 'created_at_ms': 1000},
              {788: {'weight': -1}, 790: {'revision': -1}}),
 'agents': ({'agent_id': 'agents',
             'level': 'N',
             'state': 'active',
             'revision': 1,
             'project_id': 'project'},
            {56: {'level': 'invalid'}, 60: {'state': 'invalid'}, 61: {'revision': -1}}),
 'alerts': ({'alert_id': 'alerts',
             'kind': 'kind',
             'severity': 'warning',
             'state': 'active',
             'subject_kind': 'subject_kind',
             'subject_id': 'subject_id',
             'title': 'Délai de traitement dépassé',
             'summary': 'Relancer le lot de paie',
             'created_at_ms': 1000,
             'updated_at_ms': 1000},
            {67: {'severity': 'invalid'},
             68: {'state': 'invalid'},
             69: {'blocking': -1},
             78: {'revision': -1}}),
 'sessions': ({'session_id': 'sessions',
               'agent_id': 'agents',
               'revision': 1,
               'state': 'open',
               'created_at_ms': 1000},
              {1207: {'revision': -1}, 1208: {'state': 'invalid'}}),
 'object_records': ({'object_hash': 'sample-content',
                     'object_generation': 1,
                     'relative_path': 'docs/data.json',
                     'byte_length': 245,
                     'media_type': 'application/json',
                     'state': 'live',
                     'created_at_ms': 1000},
                    {720: {'object_generation': -1},
                     722: {'byte_length': -1},
                     724: {'state': 'invalid'},
                     727: {'keep_by_policy': -1}}),
 'object_pins': ({'pin_id': 'object_pins',
                  'pin_kind': 'backup_barrier',
                  'owner_kind': 'owner_kind',
                  'owner_id': 'owner_id',
                  'authority_generation': 'authority_generation',
                  'state': 'held',
                  'created_at_ms': 1000},
                 {705: {'pin_kind': 'invalid'},
                  707: {'object_generation': -1},
                  711: {'state': 'invalid'},
                  714: {'object_hash': 'invalid'}}),
 'object_references': ({'reference_id': 'object_references',
                        'object_hash': 'sample-content',
                        'owner_kind': 'owner_kind',
                        'owner_id': 'owner_id',
                        'source_field': 'source_field',
                        'state': 'live'},
                       {735: {'state': 'invalid'}}),
 'object_deletions': ({'delete_operation_id': 'object_deletions',
                       'object_hash': 'sample-content',
                       'object_generation': 1,
                       'relative_path': 'relative_path',
                       'reason': 'reason',
                       'state': 'prepared',
                       'created_at_ms': 1000},
                      {693: {'object_generation': -1}, 697: {'state': 'invalid'}}),
 'source_bindings': ({'source_binding_id': 'source_bindings',
                      'project_id': 'project',
                      'kind': 'kind',
                      'target_ref': 'target_ref',
                      'state': 'state',
                      'revision': 1,
                      'created_at_ms': 1000},
                     {1241: {'revision': -1}}),
 'command_receipts': ({'actor_id': 'command_receipts',
                       'command_id': 'command_receipts',
                       'authority_generation': 'authority_generation',
                       'receipt_id': 'receipt_id',
                       'request_id': 'request_id',
                       'command_type': 'command_type',
                       'command_digest': 'command_digest',
                       'aggregate_id': 'aggregate_id',
                       'state': 'completed',
                       'response_state': 'full',
                       'response_retained_until_ms': 1000,
                       'committed_at_ms': 1000,
                       'response_json': '{"accepted":true}'},
                      {292: {'state': 'invalid'},
                       293: {'response_state': 'invalid'},
                       300: {'response_json': None}}),
 'goals': ({'goal_id': 'goals',
            'project_id': 'project',
            'owner_kind': 'user',
            'completion_policy': 'mechanical',
            'state': 'active',
            'definition_ref': 'definition_ref',
            'revision': 1,
            'created_at_ms': 1000,
            'owner_user_id': 'operator'},
           {505: {'owner_kind': 'invalid'},
            508: {'owner_epoch': -1},
            509: {'completion_policy': 'invalid'},
            510: {'state': 'invalid'},
            512: {'revision': -1},
            514: {'owner_user_id': None}}),
 'missions': ({'mission_id': 'missions',
               'project_id': 'project',
               'owner_kind': 'user',
               'completion_policy': 'mechanical',
               'state': 'active',
               'revision': 1,
               'owner_user_id': 'operator'},
              {629: {'owner_kind': 'invalid'},
               632: {'completion_policy': 'invalid'},
               635: {'state': 'invalid'},
               636: {'revision': -1},
               637: {'owner_user_id': None}}),
 'dependency_edges': ({'dependency_id': 'dependency_edges',
                       'project_id': 'project',
                       'producer_mission_id': 'missions',
                       'consumer_mission_id': 'next-mission',
                       'expected_resource_ref': 'expected_resource_ref',
                       'condition_json': '{}',
                       'state': 'pending',
                       'revision': 1,
                       'created_at_ms': 1000,
                       'updated_at_ms': 1000},
                      {1737: {'condition_json': 'invalid'},
                       1738: {'state': 'invalid'},
                       1740: {'revision': -1},
                       1743: {'consumer_mission_id': 'missions'}}),
 'workspaces': ({'workspace_id': 'workspaces',
                 'project_id': 'project',
                 'kind': 'directory',
                 'root_path': 'root_path',
                 'state': 'active',
                 'revision': 1,
                 'created_at_ms': 1000,
                 'updated_at_ms': 1000},
                {1749: {'kind': 'invalid'}, 1753: {'state': 'invalid'}, 1754: {'revision': -1}}),
 'worktrees': ({'worktree_id': 'worktrees',
                'project_id': 'project',
                'repo_id': 'repo_id',
                'canonical_path': 'canonical_path',
                'state': 'state',
                'created_at_ms': 1000},
               {1646: {'revision': -1}}),
 'integration_candidates': ({'candidate_id': 'integration_candidates',
                             'project_id': 'project',
                             'project_revision': 1,
                             'revision': 1,
                             'repo_id': 'repo_id',
                             'repository_root_path': 'repository_root_path',
                             'target_ref': 'target_ref',
                             'git_profile_digest': 'git_profile_digest',
                             'source_oid_json': '{}',
                             'new_oid_json': '{}'},
                            {797: {'project_revision': -1},
                             798: {'revision': -1},
                             799: {'repo_id': ''},
                             800: {'repository_root_path': ''},
                             801: {'target_ref': ''},
                             802: {'git_profile_digest': ''},
                             803: {'old_oid_json': '[]'},
                             804: {'source_oid_json': '[]'},
                             805: {'new_oid_json': '[]'}}),
 'workflow_drafts': ({'draft_id': 'workflow_drafts',
                      'project_id': 'project',
                      'source_kind': 'text',
                      'text_hash': 'sample-content',
                      'text_utf8': b'workflow: monthly-totals',
                      'revision': 1,
                      'created_by_actor': 'created_by_actor',
                      'created_at_ms': 1000,
                      'updated_at_ms': 1000},
                     {1541: {'source_kind': 'invalid'},
                      1543: {'text_utf8': b'X' * 1048577},
                      1544: {'revision': -1}}),
 'workflow_validation_catalogues': ({'project_id': 'project',
                                     'catalogue_digest': 'catalogue_digest',
                                     'manifest_jcs': b'{"version":1}'},
                                    {1606: {'manifest_jcs': b''}}),
 'workflow_validation_reports': ({'validation_report_id': 'workflow_validation_reports',
                                  'project_id': 'project',
                                  'catalogue_digest': 'catalogue_digest',
                                  'report_json': '{}'},
                                 {1614: {'report_json': 'invalid'}}),
 'workflow_versions': ({'workflow_version_id': 'workflow_versions',
                        'schema_version': 1,
                        'content_hash': 'sample-content',
                        'created_at_ms': 1000,
                        'publication_project_id': 'project'},
                       {1634: {'schema_version': -1}, 1635: {'visibility': 'invalid'}}),
 'workflow_version_drafts': ({'draft_id': 'workflow_version_drafts',
                              'project_id': 'project',
                              'workflow_version_id': 'workflow_versions',
                              'source_workflow_id': 'source_workflow_id',
                              'source_version': 1,
                              'text_hash': 'sample-content',
                              'revision': 1,
                              'created_by_actor': 'created_by_actor',
                              'created_at_ms': 1000},
                             {1624: {'source_version': -1}, 1626: {'revision': -1}}),
 'workflow_publication_versions': ({'workflow_version_id': 'workflow_versions',
                                    'workflow_id': 'workflow_id',
                                    'version': 1,
                                    'validation_report_id': 'workflow_validation_reports'},
                                   {1563: {'version': -1}}),
 'workflow_runs': ({'run_id': 'workflow_runs',
                    'mission_id': 'missions',
                    'workflow_version_id': 'workflow_versions',
                    'selection_reason': 'selection_reason',
                    'effective_bundle_hash': 'sample-content',
                    'state': 'running',
                    'revision': 1,
                    'started_at_ms': 1000,
                    'max_step_activations': 20,
                    'step_activations_used': 1},
                   {1572: {'purpose': 'invalid'},
                    1578: {'state': 'invalid'},
                    1579: {'revision': -1},
                    1582: {'max_step_activations': -1},
                    1583: {'max_step_activations': None},
                    1589: {'ended_at_ms': -1}}),
 'workflow_iterations': ({'iteration_id': 'workflow_iterations',
                          'run_id': 'workflow_runs',
                          'loop_node_id': 'loop_node_id',
                          'iteration_vector': 'iteration_vector',
                          'state': 'state',
                          'revision': 1},
                         {1556: {'revision': -1}}),
 'step_instances': ({'step_id': 'step_instances',
                     'run_id': 'workflow_runs',
                     'definition_node_id': 'definition_node_id',
                     'iteration_vector': 'iteration_vector',
                     'step_attempt': 1,
                     'state': 'ready',
                     'revision': 1},
                    {1251: {'step_attempt': -1}, 1252: {'state': 'invalid'}, 1253: {'revision': -1}}),
 'workflow_timers': ({'timer_id': 'workflow_timers',
                      'run_id': 'workflow_runs',
                      'timer_kind': 'await_invoice',
                      'due_at_ms': 1090,
                      'state': 'armed',
                      'revision': 1},
                     {1598: {'state': 'invalid'}, 1600: {'revision': -1}}),
 'for_each_cursors': ({'step_id': 'step_instances',
                       'run_id': 'workflow_runs',
                       'data_digest': 'data_digest',
                       'item_count': 1,
                       'next_index': 1,
                       'batch_start': 1,
                       'phase': 'body',
                       'revision': 1},
                      {492: {'item_count': -1},
                       493: {'next_index': -1},
                       494: {'batch_start': -1},
                       495: {'phase': 'invalid'},
                       497: {'revision': -1},
                       499: {'item_count': 0}}),
 'tasks': ({'task_id': 'tasks',
            'mission_id': 'missions',
            'run_id': 'workflow_runs',
            'contract_version_id': 'contract_version_id',
            'scope_id': 'scope_id',
            'scope_revision': 1,
            'state': 'state',
            'revision': 1},
           {1292: {'scope_revision': -1}, 1294: {'revision': -1}}),
 'events': ({'event_id': 'event_id',
             'stream_id': 'stream_id',
             'aggregate_type': 'workflow_run',
             'aggregate_id': 'workflow_runs',
             'aggregate_revision': 1,
             'event_ordinal': 1,
             'event_type': 'RunStarted',
             'schema_version': 1,
             'actor_ref': 'actor_ref',
             'actor_id': 'actor_id',
             'occurred_at_ms': 1000,
             'recorded_at_ms': 1000,
             'payload_json': '{}',
             'payload_state': 'full',
             'payload_hash': 'sample-content',
             'sensitivity': 'public',
             'causation_kind': 'timer',
             'causation_id': 'causation_id',
             'correlation_id': 'correlation_id',
             'sequence': 1,
             'project_id': 'project'},
            {428: {'aggregate_revision': -1},
             429: {'event_ordinal': -1},
             431: {'schema_version': -1},
             438: {'payload_state': 'invalid'},
             440: {'sensitivity': 'invalid'},
             443: {'causation_kind': 'invalid'},
             448: {'command_actor_id': 'invalid'},
             449: {'causation_receipt_id': 'invalid'}}),
 'inbox': ({'consumer_id': 'inbox',
            'event_id': 'event_id',
            'processed_at_ms': 1000,
            'result_hash': 'sample-content'},
           {}),
 'outbox': ({'event_id': 'event_id',
             'destination': 'destination',
             'state': 'pending',
             'next_attempt_at_ms': 1000,
             'delivery_key': 'delivery_key'},
            {743: {'state': 'invalid'},
             744: {'delivery_attempt': -1},
             745: {'permanent_failures': -1},
             753: {'rearm_count': -1}}),
 'mailbox_items': ({'mailbox_item_id': 'mailbox_items',
                    'recipient_agent_id': 'agents',
                    'event_id': 'event_id',
                    'visibility': 'visibility',
                    'wake_rule': 'wake_rule',
                    'state': 'pending',
                    'revision': 1},
                   {608: {'state': 'invalid'}, 609: {'revision': -1}}),
 'mission_assignments': ({'assignment_id': 'mission_assignments',
                          'mission_id': 'missions',
                          'agent_id': 'agents',
                          'role_version_id': 'role_version_id',
                          'scope_id': 'scope_id',
                          'scope_revision': 1,
                          'assignment_epoch': 1,
                          'state': 'active',
                          'revision': 1},
                         {619: {'scope_revision': -1},
                          620: {'assignment_epoch': -1},
                          621: {'state': 'invalid'},
                          622: {'revision': -1}}),
 'evidence': ({'evidence_id': 'evidence',
               'kind': 'claim',
               'object_hash': 'sample-content',
               'producer_id': 'producer_id',
               'observed_at_ms': 1000,
               'schema_version': 1,
               'availability': 'available'},
              {456: {'kind': 'invalid'},
               463: {'schema_version': -1},
               465: {'availability': 'invalid'}}),
 'daemon_state': ({'owner_uid': 1,
                   'authority_generation': 'authority_generation',
                   'daemon_epoch': 1,
                   'daemon_instance_id': 'daemon_instance_id',
                   'boot_identity': 'boot_identity',
                   'stream_id': 'stream_id',
                   'schema_version': 1,
                   'mode': 'ready',
                   'revision': 1,
                   'started_at_ms': 1000,
                   'singleton': 1},
                  {314: {'singleton': -1},
                   315: {'owner_uid': -1},
                   317: {'daemon_epoch': -1},
                   321: {'schema_version': -1},
                   322: {'mode': 'invalid'},
                   323: {'revision': -1}}),
 'context_manifests': ({'manifest_id': 'context_manifests',
                        'session_id': 'sessions',
                        'base_session_revision': 1,
                        'content_hash': 'sample-content',
                        'schema_version': 1,
                        'created_at_ms': 1000},
                       {307: {'base_session_revision': -1}, 309: {'schema_version': -1}}),
 'effective_bundles': ({'bundle_hash': 'sample-content',
                        'schema_version': 1,
                        'role_version_id': 'role_version_id',
                        'requested_model_profile_version_id': 'requested_model_profile_version_id',
                        'allowed_model_policy_hash': 'sample-content',
                        'initial_context_manifest_id': 'context_manifests',
                        'scope_id': 'scope_id',
                        'scope_revision': 1,
                        'content_object_hash': 'sample-content'},
                       {400: {'schema_version': -1}, 407: {'scope_revision': -1}}),
 'invocations': ({'invocation_id': 'invocations',
                  'agent_id': 'agents',
                  'session_id': 'sessions',
                  'trigger_event_id': 'event_id',
                  'effective_bundle_hash': 'sample-content',
                  'context_manifest_id': 'context_manifests',
                  'state': 'queued',
                  'revision': 1,
                  'created_at_ms': 1000,
                  'admission_class': 'work',
                  'run_id': 'workflow_runs',
                  'step_id': 'step_instances'},
                 {591: {'state': 'invalid'},
                  592: {'wait_reason': 'invalid'},
                  593: {'admission_class': 'invalid'},
                  594: {'revision': -1},
                  597: {'wait_reason': 'budget', 'state': 'running'},
                  598: {'admission_class': None}}),
 'invocation_attempts': ({'attempt_id': 'invocation_attempts',
                          'invocation_id': 'invocations',
                          'ordinal': 1,
                          'authority_generation': 'authority_generation',
                          'daemon_epoch': 1,
                          'fence': 1,
                          'state': 'admitted',
                          'started_at_ms': 1000},
                         {568: {'ordinal': -1},
                          570: {'daemon_epoch': -1},
                          571: {'fence': -1},
                          573: {'state': 'invalid'}}),
 'replay_workers': ({'replay_worker_id': 'replay_workers',
                     'run_id': 'workflow_runs',
                     'step_id': 'step_instances',
                     'attempt_ordinal': 1,
                     'authority_generation': 'authority_generation',
                     'daemon_epoch': 1,
                     'fence': 1,
                     'state': 'queued',
                     'revision': 1,
                     'admission_class': 'work',
                     'queued_at_ms': 1107},
                    {1057: {'attempt_ordinal': -1},
                     1059: {'daemon_epoch': -1},
                     1060: {'fence': -1},
                     1063: {'state': 'invalid'},
                     1065: {'admission_class': 'invalid'},
                     1066: {'revision': -1}}),
 'capacity_pools': ({'pool_id': 'capacity_pools',
                     'pool_kind': 'execution',
                     'scope_key': 'global',
                     'unit': 'slot',
                     'requested_limit': 4,
                     'effective_limit': 4,
                     'admissions_frozen': 0,
                     'hard_limit': 50,
                     'revision': 1,
                     'control_reserve_mode': 'soft',
                     'control_reserved_units': 1,
                     'control_burst_limit': 3,
                     'checkpoint_escalation_s': 30},
                    {254: {'requested_limit': -1},
                     255: {'effective_limit': -1},
                     256: {'admissions_frozen': -1},
                     257: {'hard_limit': -1},
                     258: {'control_reserve_mode': 'invalid'},
                     262: {'revision': -1},
                     264: {'requested_limit': 99},
                     265: {'pool_kind': 'invalid'}}),
 'capacity_reservations': ({'reservation_id': 'capacity_reservations',
                            'pool_id': 'capacity_pools',
                            'owner_type': 'agent_invocation',
                            'owner_id': 'invocations',
                            'amount': 1,
                            'state': 'held',
                            'authority_generation': 'authority_generation',
                            'daemon_epoch': 1,
                            'created_at_ms': 1000,
                            'admission_class': 'work'},
                           {272: {'owner_type': 'invalid'},
                            274: {'admission_class': 'invalid'},
                            275: {'amount': -1},
                            276: {'state': 'invalid'},
                            278: {'daemon_epoch': -1}}),
 'execution_reservation_owners': ({'reservation_id': 'capacity_reservations',
                                   'invocation_id': 'invocations'},
                                  {480: {'invocation_id': None},
                                   481: {'invocation_id': None,
                                         'replay_worker_id': 'replay_workers',
                                         'attempt_id': 'invocation_attempts'}}),
 'execution_scheduler_state': ({'pool_id': 'capacity_pools'}, {484: {'consecutive_controls': -1}}),
 'decision_chains': ({'decision_chain_id': 'decision_chains',
                      'subject_kind': 'subject_kind',
                      'subject_id': 'subject_id',
                      'category': 'category',
                      'policy_version': 'policy_version',
                      'consecutive_turns': 1,
                      'cumulative_turns': 1,
                      'reserved_turns': 1,
                      'state': 'open',
                      'revision': 1},
                     {334: {'consecutive_turns': -1},
                      335: {'cumulative_turns': -1},
                      336: {'reserved_turns': -1},
                      338: {'state': 'invalid'},
                      339: {'revision': -1}}),
 'budget_accounts': ({'account_id': 'budget_accounts',
                      'scope_type': 'global',
                      'scope_id': 'scope_id',
                      'currency': 'USD',
                      'limit_micros': 1000,
                      'spent_micros': 30,
                      'reserved_micros': 100,
                      'revision': 1},
                     {227: {'scope_type': 'invalid'},
                      230: {'limit_micros': -1},
                      231: {'spent_micros': -1},
                      232: {'reserved_micros': -1},
                      233: {'revision': -1}}),
 'actions': ({'action_id': 'actions',
              'origin_kind': 'invocation',
              'action_type': 'record_cost',
              'payload_hash': 'sample-content',
              'policy_revision': 1,
              'authority_generation': 'authority_generation',
              'daemon_epoch': 1,
              'fence': 1,
              'state': 'prepared',
              'reconcile_strategy': 'read_only_retryable',
              'revision': 1,
              'created_at_ms': 1000,
              'invocation_id': 'invocations',
              'attempt_id': 'invocation_attempts'},
             {}),
 'budget_reservations': ({'reservation_id': 'budget_reservations',
                          'account_id': 'budget_accounts',
                          'action_id': 'actions',
                          'reserved_micros': 100,
                          'state': 'held',
                          'pricing_version': 'pricing_version',
                          'max_request_hash': 'sample-content'},
                         {241: {'reserved_micros': -1},
                          242: {'settled_micros': -1},
                          243: {'state': 'invalid'}}),
 'backup_jobs': ({'backup_id': 'backup_jobs',
                  'state': 'complete',
                  'source_authority_generation': 'source_authority_generation',
                  'coverage': 'complete',
                  'created_at_ms': 1000,
                  'revision': 1,
                  'retention_tier': 'weekly'},
                 {148: {'state': 'invalid'},
                  155: {'retention_tier': 'invalid'},
                  157: {'revision': -1}}),
 'backup_requests': ({'backup_id': 'planned',
                      'receipt_id': 'receipt_id',
                      'action_id': 'action_id',
                      'actor_id': 'actor_id',
                      'principal_id': 'operator',
                      'authority_generation': 'authority_generation',
                      'daemon_epoch': 1,
                      'scope_revision': 1,
                      'policy_revision': 1,
                      'destination_path': 'destination_path',
                      'payload_digest': 'payload_digest',
                      'state': 'reserved',
                      'revision': 1,
                      'created_at_ms': 1000},
                     {167: {'daemon_epoch': -1},
                      168: {'scope_revision': -1},
                      169: {'policy_revision': -1},
                      172: {'state': 'invalid'},
                      173: {'revision': -1},
                      179: {'block_reason': 'invalid'},
                      180: {'state': 'executing'},
                      181: {'state': 'completed',
                            'dispatch_id': 'dispatch',
                            'barrier_pin_id': 'object_pins'}}),
 'restore_imports': ({'restore_id': 'restore_imports',
                      'command_receipt_id': 'command_receipt_id',
                      'backup_id': 'backup_id',
                      'source_authority_generation': 'initial',
                      'target_authority_generation': 'new',
                      'capsule_object_hash': 'sample-content',
                      'coverage': 'complete',
                      'state': 'prepared',
                      'frozen_scopes_json': '[]',
                      'revision': 1},
                     {1103: {'coverage': 'invalid'},
                      1104: {'state': 'invalid'},
                      1106: {'revision': -1},
                      1107: {'target_authority_generation': 'initial'}}),
 'restore_requests': ({'restore_id': 'restore_requests',
                       'command_receipt_id': 'receipt_id',
                       'backup_id': 'backup_id',
                       'source_authority_generation': 'source_authority_generation',
                       'state': 'requested',
                       'revision': 1},
                      {1131: {'state': 'invalid'}, 1134: {'revision': -1}, 1135: {'state': 'blocked'}}),
 'recovery_reports': ({'recovery_id': 'recovery_reports',
                       'authority_generation': 'authority_generation',
                       'daemon_epoch': 1,
                       'state': 'in_progress',
                       'inventory_coverage': 'complete',
                       'unresolved_count': 1,
                       'revision': 1,
                       'started_at_ms': 1000,
                       'updated_at_ms': 1000},
                      {2087: {'daemon_epoch': -1},
                       2089: {'state': 'invalid'},
                       2090: {'inventory_coverage': 'invalid'},
                       2091: {'unresolved_count': -1},
                       2092: {'items_json': 'invalid'},
                       2093: {'frozen_scopes_json': 'invalid'},
                       2094: {'ready_scopes_json': 'invalid'},
                       2097: {'revision': -1},
                       2101: {'completed_at_ms': -1}}),
 'recovery_scope_freezes': ({'scope_id': 'recovery_scope_freezes',
                             'restore_id': 'restore_imports',
                             'reason': 'reason',
                             'global_freeze': 0,
                             'state': 'frozen',
                             'created_at_ms': 1000},
                            {981: {'global_freeze': -1}, 982: {'state': 'invalid'}}),
 'retention_purges': ({'purge_id': 'retention_purges',
                       'policy_version': 'policy_version',
                       'scope_kind': 'scope_kind',
                       'scope_id': 'scope_id',
                       'reason': 'reason',
                       'requested_by_actor': 'requested_by_actor',
                       'effective_cutoffs_json': '{}',
                       'events_tombstoned_count': 1,
                       'receipts_tombstoned_count': 1,
                       'objects_purged_count': 1,
                       'protected_skipped_count': 1,
                       'executed_at_ms': 1000},
                      {1148: {'events_tombstoned_count': -1},
                       1149: {'receipts_tombstoned_count': -1},
                       1150: {'objects_purged_count': -1},
                       1151: {'protected_skipped_count': -1},
                       1154: {'wal_checkpoint_truncated': -1}}),
 'settings': ({'scope_kind': 'user',
               'scope_id': 'settings',
               'execution_pool_json': '{}',
               'retention_policy_json': '{}',
               'updated_at_ms': 1000,
               'updated_by_actor': 'updated_by_actor'},
              {1213: {'scope_kind': 'invalid'},
               1215: {'revision': -1},
               1226: {'model_policy_history_json': 'invalid'}}),
 'discovery_receipts': ({'discovery_receipt_id': 'discovery_receipts',
                         'authority_generation': 'authority_generation',
                         'decision': 'decision',
                         'content_hash': 'sample-content',
                         'created_at_ms': 1000},
                        {}),
 'evaluation_reports': ({'evaluation_report_id': 'evaluation_reports',
                         'subject_kind': 'subject_kind',
                         'subject_id': 'subject_id',
                         'required_checks': 'required_checks',
                         'judge_policy': 'judge_policy',
                         'result': 'result',
                         'content_hash': 'sample-content',
                         'created_at_ms': 1000},
                        {}),
 'registry_entries': ({'entry_kind': 'automation',
                       'scope_kind': 'project',
                       'scope_owner_key': 'project',
                       'entry_id': 'registry_entries',
                       'state': 'active',
                       'revision': 1},
                      {1024: {'entry_kind': 'invalid'},
                       1025: {'scope_kind': 'invalid'},
                       1029: {'revision': -1},
                       1031: {'scope_owner_key': ''}}),
 'registry_versions': ({'registry_version_id': 'registry_versions',
                        'entry_kind': 'automation',
                        'scope_kind': 'project',
                        'scope_owner_key': 'project',
                        'entry_id': 'registry_entries',
                        'version': 1,
                        'schema_version': 1,
                        'content_hash': 'sample-content',
                        'publication_state': 'published',
                        'author_principal_id': 'operator',
                        'discovery_receipt_id': 'discovery_receipts',
                        'evaluation_report_id': 'evaluation_reports',
                        'published_at_ms': 1000},
                       {1040: {'version': -1},
                        1041: {'schema_version': -1},
                        1043: {'publication_state': 'invalid'}}),
 'registry_aliases': ({'alias_id': 'registry_aliases',
                       'entry_kind': 'automation',
                       'scope_kind': 'project',
                       'scope_owner_key': 'project',
                       'entry_id': 'registry_entries',
                       'target_kind': 'version',
                       'target_id': 'target_id',
                       'revision': 1},
                      {994: {'target_kind': 'invalid'}, 996: {'revision': -1}}),
 'registry_drafts': ({'draft_id': 'registry_drafts',
                      'entry_kind': 'automation',
                      'scope_kind': 'project',
                      'scope_owner_key': 'project',
                      'entry_id': 'registry_entries',
                      'content_hash': 'sample-content',
                      'revision': 1},
                     {1018: {'revision': -1}}),
 'automation_versions': ({'automation_version_id': 'automation_versions',
                          'registry_version_id': 'registry_versions',
                          'parameter_schema_hash': 'parameter_schema_hash',
                          'content_hash': 'sample-content'},
                         {}),
 'automation_version_modes': ({'automation_version_id': 'automation_versions',
                               'automation_mode': 'replay',
                               'workflow_version_id': 'workflow_versions',
                               'model_policy': 'forbidden',
                               'driver_manifest_hash': 'sample-content',
                               'contract_manifest_hash': 'sample-content'},
                              {129: {'automation_mode': 'invalid'},
                               131: {'model_policy': 'invalid'},
                               135: {'automation_mode': 'supervised'}}),
 'automation_data_revisions': ({'data_revision_id': 'automation_data_revisions',
                                'source_binding_id': 'source_bindings',
                                'schema_hash': 'sample-content',
                                'parser_profile_hash': 'sample-content',
                                'content_hash': 'sample-content',
                                'row_count': 1,
                                'validation_receipt_id': 'receipt_id',
                                'created_at_ms': 1000},
                               {107: {'row_count': -1},
                                111: {'parent_data_revision_id': 'automation_data_revisions'}}),
 'automation_runs': ({'run_id': 'workflow_runs',
                      'automation_version_id': 'automation_versions',
                      'data_revision_id': 'automation_data_revisions',
                      'automation_mode': 'replay',
                      'model_policy': 'forbidden',
                      'driver_manifest_hash': 'sample-content'},
                     {118: {'automation_mode': 'invalid'},
                      119: {'model_policy': 'invalid'},
                      123: {'automation_mode': 'supervised'}}),
 'automation_drafts': ({'draft_id': 'automation_drafts',
                        'project_id': 'project',
                        'entry_id': 'entry_id',
                        'origin_kind': 'manual',
                        'content_hash': 'sample-content',
                        'state': 'draft',
                        'revision': 1,
                        'created_by_principal_id': 'operator',
                        'created_at_ms': 1000,
                        'updated_at_ms': 1000},
                       {2108: {'origin_kind': 'invalid'},
                        2114: {'supported_modes_json': 'invalid'},
                        2116: {'state': 'invalid'},
                        2117: {'revision': -1}}),
 'automation_evaluations': ({'evaluation_id': 'automation_evaluations',
                             'draft_id': 'automation_drafts',
                             'draft_revision': 1,
                             'candidate_content_hash': 'sample-content',
                             'qualification_workflow_version_id': 'workflow_versions',
                             'evaluation_run_id': 'workflow_runs',
                             'automation_mode': 'replay',
                             'model_policy': 'forbidden',
                             'target_category': 'simulation',
                             'target_ref': 'target_ref',
                             'state': 'prepared',
                             'command_receipt_id': 'receipt_id',
                             'revision': 1,
                             'created_at_ms': 1000,
                             'model_dispatch_count': 0,
                             'model_denied_attempt_count': 0},
                            {2126: {'draft_revision': -1},
                             2131: {'automation_mode': 'invalid'},
                             2132: {'model_policy': 'invalid'},
                             2133: {'target_category': 'invalid'},
                             2136: {'model_dispatch_count': -1},
                             2137: {'model_denied_attempt_count': -1},
                             2138: {'state': 'invalid'},
                             2139: {'limitations_json': 'invalid'},
                             2141: {'revision': -1},
                             2144: {'automation_mode': 'supervised'},
                             2146: {'model_dispatch_count': 2},
                             2147: {'completed_at_ms': -1}}),
 'supervision_checkpoints': ({'checkpoint_id': 'supervision_checkpoints',
                              'run_id': 'workflow_runs',
                              'step_id': 'step_instances',
                              'checkpoint_name': 'checkpoint_name',
                              'ordinal': 1,
                              'observation_status': 'observed',
                              'safe_to_continue': 1,
                              'effect_state': 'effect_state',
                              'state': 'open',
                              'revision': 1,
                              'created_at_ms': 1000},
                             {2155: {'ordinal': -1},
                              2156: {'observation_status': 'invalid'},
                              2157: {'safe_to_continue': -1},
                              2161: {'decision': 'invalid'},
                              2164: {'state': 'invalid'},
                              2165: {'revision': -1},
                              2170: {'decided_at_ms': -1},
                              2171: {'observation_status': 'unknown', 'safe_to_continue': 1},
                              2172: {'safe_to_continue': 0,
                                     'observation_status': 'unknown',
                                     'decision': 'continue'}}),
 'report_snapshots': ({'report_id': 'report_snapshots',
                       'subject_kind': 'subject_kind',
                       'subject_id': 'subject_id',
                       'schema_version': 1,
                       'boundary': 'current_transactional_snapshot',
                       'as_of_stream_id': 'as_of_stream_id',
                       'as_of_sequence': 1,
                       'access_policy_revision': 1,
                       'format': 'json',
                       'sections_json': '[]',
                       'content_hash': 'sample-content',
                       'created_by_principal_id': 'operator',
                       'command_receipt_id': 'receipt_id',
                       'created_at_ms': 1000},
                      {1964: {'schema_version': -1},
                       1965: {'boundary': 'invalid'},
                       1967: {'as_of_sequence': -1},
                       1968: {'access_policy_revision': -1},
                       1969: {'format': 'invalid'},
                       1970: {'sections_json': 'invalid'},
                       1971: {'missing_sources_json': 'invalid'},
                       1972: {'source_evidence_ids_json': 'invalid'}}),
 'conversations': ({'conversation_id': 'conversations',
                    'subject_kind': 'project',
                    'subject_id': 'project',
                    'state': 'open',
                    'revision': 1,
                    'created_at_ms': 1000,
                    'updated_at_ms': 1000,
                    'title': 'Factures',
                    'project_id': 'project'},
                   {1869: {'subject_kind': 'invalid'},
                    1872: {'participants_json': 'invalid'},
                    1873: {'state': 'invalid'},
                    1874: {'revision': -1}}),
 'conversation_messages': ({'message_id': 'conversation_messages',
                            'conversation_id': 'conversations',
                            'sender_principal_id': 'operator',
                            'audience': 'project',
                            'body_text': 'Classer les factures du trimestre',
                            'created_at_ms': 1000},
                           {1884: {'audience': 'invalid'},
                            1886: {'attachments_json': 'invalid'},
                            1887: {'visible_to_n2': -1},
                            1888: {'needs_processing': -1}}),
 'conversation_turns': ({'turn_id': 'conversation_turns',
                         'conversation_id': 'conversations',
                         'message_id': 'conversation_messages',
                         'invocation_id': 'invocations',
                         'agent_id': 'agents',
                         'session_id': 'sessions',
                         'action_id': 'action_id',
                         'principal_id': 'operator',
                         'command_receipt_id': 'receipt_id',
                         'authority_generation': 'authority_generation',
                         'daemon_epoch': 1,
                         'context_json': '{}',
                         'context_hash': 'sample-content',
                         'state': 'queued',
                         'created_at_ms': 1000,
                         'cancel_requested': 0},
                        {1907: {'daemon_epoch': -1},
                         1908: {'context_json': 'invalid'},
                         1910: {'state': 'invalid'},
                         1911: {'cancel_requested': -1},
                         1913: {'output_json': 'invalid'},
                         1916: {'local_attestation_json': 'invalid'}}),
 'domain_decisions': ({'decision_id': 'domain_decisions',
                       'decision_kind': 'goal_decision',
                       'subject_kind': 'subject_kind',
                       'subject_id': 'subject_id',
                       'verdict': 'verdict',
                       'reviewed_revision': 1,
                       'reason': 'reason',
                       'payload_json': '{}',
                       'decided_by_principal_id': 'operator',
                       'command_receipt_id': 'receipt_id',
                       'created_at_ms': 1000},
                      {1944: {'decision_kind': 'invalid'},
                       1949: {'owner_epoch': -1},
                       1950: {'reviewed_revision': -1},
                       1953: {'payload_json': 'invalid'}}),
 'guided_setup_drafts': ({'draft_id': 'guided_setup_drafts',
                          'template_version_id': 'template_version_id',
                          'content_hash': 'sample-content',
                          'revision': 1,
                          'created_by_actor': 'created_by_actor',
                          'created_at_ms': 1000,
                          'saved_at_ms': 1000},
                         {546: {'state': 'invalid'}, 547: {'revision': -1}, 554: {'state': 'applied'}}),
 'guided_setup_validations': ({'validation_id': 'guided_setup_validations',
                               'draft_id': 'guided_setup_drafts',
                               'draft_revision': 1,
                               'content_hash': 'sample-content',
                               'template_version_id': 'template_version_id',
                               'catalogue_digest': 'catalogue_digest',
                               'status': 'valid',
                               'preview_digest': 'preview_digest',
                               'command_receipt_id': 'receipt_id',
                               'validated_at_ms': 1000},
                              {1983: {'draft_revision': -1},
                               1987: {'status': ''},
                               1988: {'diagnostics_json': 'invalid'},
                               1989: {'missing_prerequisites_json': 'invalid'}}),
 'guided_setup_applications': ({'application_id': 'guided_setup_applications',
                                'draft_id': 'guided_setup_drafts',
                                'draft_revision': 1,
                                'content_hash': 'sample-content',
                                'validation_id': 'guided_setup_validations',
                                'preview_digest': 'preview_digest',
                                'applied_by_principal_id': 'operator',
                                'command_receipt_id': 'receipt_id',
                                'applied_at_ms': 1000},
                               {1998: {'draft_revision': -1},
                                2006: {'created_refs_json': 'invalid'},
                                2007: {'reused_refs_json': 'invalid'},
                                2008: {'remaining_steps_json': 'invalid'}}),
 'workflow_simulations': ({'simulation_id': 'workflow_simulations',
                           'project_id': 'project',
                           'source_digest': 'source_digest',
                           'scenario_name': 'scenario_name',
                           'fixture_seed': 1,
                           'max_paths': 5,
                           'explored_paths_count': 1,
                           'trace_json': '{}',
                           'result_status': 'completed',
                           'command_receipt_id': 'receipt_id',
                           'created_by_actor': 'created_by_actor',
                           'created_at_ms': 1000,
                           'draft_id': 'workflow_drafts'},
                          {2025: {'max_paths': -1},
                           2026: {'explored_paths_count': -1},
                           2027: {'unexplored_branches_json': 'invalid'},
                           2028: {'assumptions_json': 'invalid'},
                           2029: {'trace_json': 'invalid'},
                           2030: {'limitations_json': 'invalid'},
                           2031: {'result_status': 'invalid'},
                           2036: {'draft_id': None},
                           2037: {'explored_paths_count': 99}}),
 'source_snapshots': ({'snapshot_id': 'source_snapshots',
                       'project_id': 'project',
                       'source_kind': 'git_snapshot',
                       'source_ref': 'source_ref',
                       'content_digest': 'content_digest',
                       'generation': 1,
                       'consistency': 'git_tree_coherent',
                       'policy_revision': 1,
                       'revision': 1,
                       'observed_at_ms': 1000,
                       'state': 'live'},
                      {1702: {'source_kind': 'invalid'},
                       1705: {'generation': -1},
                       1706: {'consistency': 'invalid'},
                       1708: {'policy_revision': -1},
                       1709: {'revision': -1},
                       1712: {'state': 'invalid'}}),
 'index_generations': ({'generation_id': 'index_generations',
                        'project_id': 'project',
                        'snapshot_id': 'source_snapshots',
                        'index_db_relpath': 'index_db_relpath',
                        'analyzer_profile_json': '{}',
                        'watermark_stream_id': 'watermark_stream_id',
                        'watermark_sequence': 1,
                        'state': 'building',
                        'revision': 1,
                        'created_at_ms': 1000,
                        'updated_at_ms': 1000},
                       {1720: {'analyzer_profile_json': 'invalid'},
                        1722: {'watermark_sequence': -1},
                        1723: {'state': 'invalid'},
                        1724: {'revision': -1}}),
 'work_intents': ({'intent_id': 'work_intents',
                   'project_id': 'project',
                   'category': 'plans',
                   'objective': 'Produire le rapport',
                   'constraints_json': '[]',
                   'owner_principal_id': 'operator',
                   'authority_generation': 'authority_generation',
                   'command_receipt_id': 'receipt_id',
                   'revision': 1,
                   'created_at_ms': 1000},
                  {1527: {'category': ''},
                   1528: {'objective': ''},
                   1529: {'constraints_json': 'invalid'},
                   1534: {'revision': -1}}),
 'discovery_queries': ({'query_id': 'discovery_queries',
                        'project_id': 'project',
                        'project_revision': 1,
                        'intent_id': 'work_intents',
                        'intent_revision': 1,
                        'command_id': 'command_id',
                        'owner_principal_id': 'operator',
                        'authority_generation': 'authority_generation',
                        'command_receipt_id': 'receipt_id',
                        'request_json': '{}',
                        'page_json': '{}',
                        'coverage_ref': 'coverage_ref',
                        'catalog_revision': 1,
                        'observed_at_ms': 1000},
                       {354: {'project_revision': -1},
                        356: {'intent_revision': -1},
                        358: {'mission_revision': -1},
                        363: {'request_json': 'invalid'},
                        364: {'page_json': 'invalid'},
                        365: {'coverage_ref': ''},
                        366: {'catalog_revision': -1},
                        368: {'mission_id': 'invalid'},
                        369: {'query_id': 'work_intents'}}),
 'discovery_uses': ({'use_id': 'discovery_uses',
                     'discovery_receipt_id': 'discovery_receipts',
                     'project_id': 'project',
                     'use_kind': 'creation_observation',
                     'target_kind': 'target_kind',
                     'target_id': 'target_id',
                     'command_receipt_id': 'receipt_id',
                     'recorded_at_ms': 1000},
                    {1685: {'use_kind': 'invalid'},
                     1692: {'before_cursor_json': 'invalid'},
                     1693: {'after_cursor_json': 'invalid'},
                     1696: {'predecessor_use_id': 'discovery_uses'}})}


def check_at(line):
    lines = SCHEMA.splitlines(keepends=True)
    text = ''.join(lines[line-1:])
    start = re.search(r'\bCHECK\s*\(',lines[line-1],flags=re.I)
    if start is None:
        raise ValueError(f'Update constraint location for schema.sql:{line}')
    depth = 1
    for j in range(start.end(),len(text)):
        depth += (text[j]=='(')-(text[j]==')')
        if not depth:
            return ' '.join(text[start.end():j].split())
    raise ValueError(f'Malformed constraint at {line}')


class Catalogue(Scenario):
    def prerequisites(self, target):
        for table,(base,_) in FIXTURES.items():
            if table == target:
                break
            self.insert(table,**base)
            if table == 'missions':
                self.insert(table,**{**base,'mission_id':'next-mission'})
            if table == 'actions':
                self.insert('action_dispatches',dispatch_id='dispatch',action_id=base['action_id'],
                            ordinal=1,adapter_id='local',request_hash='request',started_at_ms=1010,
                            transport_state='pending')

    def check_table(self,table):
        self.prerequisites(table)
        base,negatives=FIXTURES[table]
        clock=self.db.execute('SELECT revision FROM admission_source_clock').fetchone()[0]
        for line,mutation in negatives.items():
            with self.subTest(table=table,check_line=line,field=tuple(mutation)):
                self.db.execute('SAVEPOINT before_invalid_row')
                try:
                    with self.assertRaises(sqlite3.IntegrityError) as err:
                        self.insert(table,**{**base,**mutation})
                    self.assertEqual(err.exception.sqlite_errorcode,sqlite3.SQLITE_CONSTRAINT_CHECK)
                    detail=' '.join(str(err.exception).split('failed: ',1)[-1].split())
                    self.assertEqual(detail,check_at(line))
                    self.assertEqual(self.db.execute(f'SELECT * FROM {table}').fetchall(),[])
                    self.assertEqual(self.db.execute('SELECT revision FROM admission_source_clock').fetchone(),(clock,))
                finally:
                    self.db.execute('ROLLBACK TO before_invalid_row')
                    self.db.execute('RELEASE before_invalid_row')
        self.insert(table,**base)
        found=self.db.execute(f'SELECT {",".join(base)} FROM {table}').fetchall()
        self.assertEqual(found,[tuple(base.values())])
        if f'TRIGGER admission_source_{table}_insert ' in SCHEMA:
            self.assertEqual(self.db.execute('SELECT revision FROM admission_source_clock').fetchone(),(clock+1,))
        self.assertEqual(self.db.execute('PRAGMA foreign_key_check').fetchall(),[])

    def test_change_clock_tracks_exactly_one_successful_insert_update_or_delete(self):
        transitions={
            'projects':('weight',3), 'agents':('state','paused'), 'sessions':('state','closed'),
            'object_records':('state','deleting'), 'missions':('state','paused'),
            'workflow_versions':('visibility','deprecated'), 'workflow_runs':('state','paused'),
            'step_instances':('state','queued'), 'workflow_timers':('state','cancelled'),
            'tasks':('revision',2), 'events':('payload_state','tombstone'),
            'daemon_state':('revision',2), 'context_manifests':('base_session_revision',2),
            'effective_bundles':('scope_revision',2), 'invocations':('state','running'),
            'invocation_attempts':('state','running'), 'replay_workers':('state','admitted'),
            'capacity_pools':('admissions_frozen',1), 'capacity_reservations':('state','released'),
            'execution_reservation_owners':('attempt_id','invocation_attempts'),
            'execution_scheduler_state':('consecutive_controls',3), 'budget_accounts':('limit_micros',600),
            'budget_reservations':('state','unknown'), 'recovery_scope_freezes':('state','disposed'),
            'settings':('revision',5), 'registry_entries':('revision',4),
            'registry_versions':('publication_state','deprecated')
        }
        def clock():
            return self.db.execute('SELECT revision FROM admission_source_clock').fetchone()[0]
        for table,(column,value) in transitions.items():
            with self.subTest(table=table):
                self.db.execute('SAVEPOINT inserted')
                try:
                    self.prerequisites(table)
                    prior=clock()
                    self.insert(table,**FIXTURES[table][0])
                    self.assertEqual(clock(),prior+1)
                    self.assertNotEqual(self.db.execute(f'SELECT {column} FROM {table}').fetchone(),(value,))
                    self.db.execute(f'UPDATE {table} SET {column}=?',(value,))
                    self.assertEqual(self.db.execute(f'SELECT {column} FROM {table}').fetchall(),[(value,)])
                    self.assertEqual(clock(),prior+2)
                    if table=='events':
                        with self.assertRaisesRegex(sqlite3.IntegrityError,'never'):
                            self.db.execute('DELETE FROM events')
                        self.assertEqual(clock(),prior+2)
                    else:
                        self.assertEqual(self.db.execute(f'DELETE FROM {table}').rowcount,1)
                        self.assertEqual(clock(),prior+3)
                        self.assertEqual(self.db.execute(f'SELECT * FROM {table}').fetchall(),[])
                    self.assertEqual(self.db.execute('PRAGMA foreign_key_check').fetchall(),[])
                finally:
                    self.db.execute('ROLLBACK TO inserted')
                    self.db.execute('RELEASE inserted')

    def test_data_revision_retained_until_its_last_active_run_finishes(self):
        self.prerequisites('automation_runs')
        def keep():return self.sql('events',1344,'automation_data_revisions').fetchone()[0]
        self.assertEqual(keep(),1)
        self.insert('automation_runs',**FIXTURES['automation_runs'][0])
        self.assertEqual(keep(),1)
        self.insert('workflow_runs',**{**FIXTURES['workflow_runs'][0],'run_id':'second'})
        self.insert('automation_runs',**{**FIXTURES['automation_runs'][0],'run_id':'second'})
        self.db.execute("UPDATE workflow_runs SET state='succeeded' WHERE run_id='workflow_runs'")
        self.assertEqual(keep(),1)
        self.db.execute("UPDATE workflow_runs SET state='failed' WHERE run_id='second'")
        self.assertEqual(keep(),0)

    def test_late_delivery_errors_do_not_reopen_terminal_aggregates(self):
        self.prerequisites('automation_runs')
        for table,id_field,line,closed in [
                ('missions','mission_id',687,'succeeded'),('workflow_runs','run_id',722,'failed'),
                ('goals','goal_id',730,'achieved'),('agents','agent_id',738,'retired')]:
            key=FIXTURES[table][0][id_field]
            self.assertEqual(self.sql('events',line,key).rowcount,1)
            select=f'SELECT state,revision FROM {table} WHERE {id_field}=?'
            self.assertEqual(self.db.execute(select,(key,)).fetchone(),('blocked',2))
            self.db.execute(f'UPDATE {table} SET state=? WHERE {id_field}=?',(closed,key))
            self.assertEqual(self.sql('events',line,key).rowcount,0)
            self.assertEqual(self.db.execute(select,(key,)).fetchone(),(closed,2))
        self.assertEqual(self.sql('events',693,'missions').fetchone(),('project',2))
        self.assertIsNone(self.sql('events',693,'absent').fetchone())

    def test_retention_releases_only_after_effective_end_state(self):
        self.prerequisites('domain_decisions')
        transitions=[
            (1029,'workflow_runs','workflow_runs','failed'),
            (1034,'missions','missions','succeeded'),(1039,'invocations','invocations','completed'),
            (1044,'goals','goals','achieved'),(1316,'context_manifests','agents','retired'),
            (1322,'tasks','missions','succeeded'),(1335,'conversation_turns','conversation_turns','cancelled')]
        for line,key,table,closed in transitions:
            self.db.execute('SAVEPOINT condition')
            try:
                self.assertEqual(self.sql('events',line,key).fetchone(),(1,))
                self.db.execute(f'UPDATE {table} SET state=?',(closed,))
                self.assertEqual(self.sql('events',line,key).fetchone(),(0,))
            finally:
                self.db.execute('ROLLBACK TO condition')
                self.db.execute('RELEASE condition')
        self.assertEqual(self.sql('events',1326,'invocation_attempts').fetchone(),(1,))
        self.db.execute("UPDATE invocations SET state='completed'")
        self.assertEqual(self.sql('events',1326,'invocation_attempts').fetchone(),(1,))
        self.db.execute("UPDATE missions SET state='succeeded'")
        self.assertEqual(self.sql('events',1326,'invocation_attempts').fetchone(),(0,))

    def test_object_kept_by_a_backup_or_published_version(self):
        self.prerequisites('domain_decisions')
        self.assertEqual(self.sql('events',1372,'different-object').fetchone(),(1,))
        self.db.execute("UPDATE object_pins SET state='released'")
        self.assertEqual(self.sql('events',1372,'different-object').fetchone(),(0,))
        for line in (1375,1377,1379,1381):
            self.assertEqual(self.sql('events',line,'sample-content').fetchone(),(1,))
            self.assertEqual(self.sql('events',line,'missing').fetchone(),(0,))
        self.assertEqual(self.sql('events',1381,'parameter_schema_hash').fetchone(),(1,))
        self.db.execute("UPDATE registry_versions SET publication_state='deprecated'")
        self.assertEqual(self.sql('events',1381,'parameter_schema_hash').fetchone(),(0,))

    def test_publication_tied_to_current_draft_revision(self):
        self.prerequisites('workflow_runs')
        def kept():
            return self.sql('events',1049,'workflow_drafts').fetchone()[0]
        self.assertEqual(kept(),1)
        self.db.execute("""UPDATE workflow_validation_reports
            SET report_json='{"draft_id":"workflow_drafts","draft_revision":1}'""")
        self.assertEqual(kept(),0)
        self.db.execute('UPDATE workflow_drafts SET revision=2')
        self.assertEqual(kept(),1)
        self.assertEqual(self.sql('events',1049,'missing').fetchone(),(0,))

    def test_D004_a_queued_replay_requires_a_class_readable_by_the_queue(self):
        # The queue reader parses worker ID and project ID before its non-null class.
        project='39d00000-0000-4000-8000-000000000022'
        worker='39d00000-0000-4000-8000-000000000023'
        self.insert('projects',**{**FIXTURES['projects'][0],'project_id':project})
        self.insert('principals',**FIXTURES['principals'][0])
        self.insert('missions',**{**FIXTURES['missions'][0],'project_id':project})
        self.insert('workflow_versions',**{**FIXTURES['workflow_versions'][0],'publication_project_id':project})
        for table in ('workflow_runs','step_instances'):
            self.insert(table,**FIXTURES[table][0])
        altered={**FIXTURES['replay_workers'][0],'admission_class':None,'replay_worker_id':worker}
        try:
            self.insert('replay_workers',**altered)
        except sqlite3.IntegrityError as e:
            self.assertEqual(e.sqlite_errorcode,sqlite3.SQLITE_CONSTRAINT_CHECK)
            return
        selected=[x[4] for x in self.sql('admission',603) if x[0]=='replay']
        self.assertEqual(selected,[], 'A replay without work class reached the non-null queue projection')


    def test_replay_waiting_is_excluded_and_class_survives_requeue(self):
        self.prerequisites('replay_workers')
        self.insert('replay_workers',**FIXTURES['replay_workers'][0])
        def queued():return [x for x in self.sql('admission',603) if x[0]=='replay']
        expected=('replay','replay_workers',1,'project','work',1107,None)
        self.assertEqual(queued(),[expected])
        self.db.execute("UPDATE replay_workers SET wait_reason='timer'")
        self.assertEqual(queued(),[])
        self.db.execute("UPDATE replay_workers SET wait_reason=NULL, state='ended', admission_class=NULL")
        self.assertEqual(queued(),[])
        self.db.execute("UPDATE replay_workers SET state='queued',admission_class='work'")
        self.assertEqual(queued(),[expected])
        self.db.execute("UPDATE invocations SET wait_reason='timer'")
        self.assertEqual(self.sql('admission',603).fetchall(),[expected])

    def test_unrelated_row_retry_does_not_change_snapshot_clock(self):
        self.prerequisites('workflow_runs')
        self.insert('workflow_runs',**FIXTURES['workflow_runs'][0])
        clock=lambda:self.db.execute('SELECT revision FROM admission_source_clock').fetchone()[0]
        before=clock()
        self.db.execute("UPDATE workflow_runs SET revision=revision+1 WHERE run_id='missing'")
        self.assertEqual(clock(),before)
        self.db.execute("UPDATE workflow_runs SET revision=revision+1 WHERE run_id='workflow_runs'")
        self.assertEqual(clock(),before+1)

    def test_two_successors_of_the_same_run_are_not_both_durable(self):
        self.prerequisites('workflow_runs')
        first=FIXTURES['workflow_runs'][0]
        self.insert('workflow_runs',**first)
        successor={**first,'predecessor_run_id':first['run_id'],'run_id':'successor'}
        self.insert('workflow_runs',**successor)
        with self.assertRaisesRegex(sqlite3.IntegrityError,'UNIQUE'):
            self.insert('workflow_runs',**{**successor,'run_id':'competing'})
        self.assertEqual(self.db.execute('SELECT run_id FROM workflow_runs WHERE predecessor_run_id IS NOT NULL').fetchall(),
                         [('successor',)])

    def test_receipt_identity_and_do_not_resurrect(self):
        self.prerequisites('command_receipts')
        self.insert('command_receipts',**FIXTURES['command_receipts'][0])
        source=FIXTURES['command_receipts'][0]
        self.db.execute("UPDATE command_receipts SET response_state='tombstone',response_json=NULL")
        with self.assertRaisesRegex(sqlite3.IntegrityError,'immutable'):
            self.db.execute("UPDATE command_receipts SET response_state='full',response_json='{}'")
        with self.assertRaisesRegex(sqlite3.IntegrityError,'immutable'):
            self.db.execute("UPDATE command_receipts SET command_id='second'")
        for line in (3013,3057):
            self.assertEqual(self.sql('conversations',line,source['actor_id'],source['command_id']).fetchone()[2:],
                             ('tombstone',None))
            self.assertIsNone(self.sql('conversations',line,source['actor_id'],'second').fetchone())

    def test_applied_setup_draft_is_immutable(self):
        self.prerequisites('guided_setup_drafts')
        self.insert('guided_setup_drafts',**FIXTURES['guided_setup_drafts'][0])
        self.db.execute("UPDATE guided_setup_drafts SET state='applied', applied_receipt_id='receipt_id'")
        for statement_text in ("UPDATE guided_setup_drafts SET revision=revision+1","DELETE FROM guided_setup_drafts"):
            with self.assertRaisesRegex(sqlite3.IntegrityError,'applied'):
                self.db.execute(statement_text)
        self.assertEqual(self.db.execute('SELECT state, revision FROM guided_setup_drafts').fetchall(),[('applied',1)])

    def test_revision_accepts_only_first_validation_report(self):
        self.prerequisites('automation_data_revisions')
        self.insert('automation_data_revisions',**FIXTURES['automation_data_revisions'][0])
        first=FIXTURES['evaluation_reports'][0]['evaluation_report_id']
        self.db.execute('UPDATE automation_data_revisions SET validation_report_id=?',(first,))
        for stmt in ('UPDATE automation_data_revisions SET validation_report_id=NULL',
                     'UPDATE automation_data_revisions SET row_count=0',
                     'DELETE FROM automation_data_revisions'):
            with self.assertRaisesRegex(sqlite3.IntegrityError,'immutable|never'):
                self.db.execute(stmt)
        self.assertEqual(self.db.execute('SELECT validation_report_id, row_count FROM automation_data_revisions').fetchall(),
                         [(first,1)])


def table_case(table):
    def check(self):
        self.check_table(table)
    return check


for name,(_fixture,counterexamples) in FIXTURES.items():
    if counterexamples:
        setattr(Catalogue,'test_table_'+name,table_case(name))


if __name__ == '__main__':
    unittest.main()
