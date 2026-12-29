// SPDX-License-Identifier: Apache-2.0
//! CLDB-626 : la purge d'historique doit respecter `events_min_days` configuré sur un projet
//! et la rotation Q-12 doit respecter `local_backups_daily` / `local_backups_weekly` configurés.

#![allow(clippy::too_many_lines, clippy::field_reassign_with_default)]
#![allow(clippy::expect_used)]

use std::sync::Arc;
use std::time::Duration;

use serde_json::Map;
use unleash_domain::{ActorId, IdGeneratorPort, ProjectId, RequestId, Revision};
use unleash_protocol::{CommandEnvelope, ProtocolVersion, ReceiptState};
use unleash_store::{
    AggregateKind, BackupRetentionTier, CallerAuthority, CallerRole, CommandMutation,
    CommitCommandRequest, PrepareBackupRequest, RetentionPolicySettings, RetentionPurgeRequest,
    SettingsPatch, SettingsScopeKind, StoreConfig, UnleashStore, WriteCriticality,
};
use unleash_testkit::{DeterministicIdGenerator, ManualClock};
use uuid::Uuid;

fn make_env(
    ids: &DeterministicIdGenerator,
    auth: unleash_domain::AuthorityGeneration,
    proj: Option<ProjectId>,
    agg: Uuid,
    rev: Revision,
    cmd_type: &str,
) -> CommandEnvelope {
    CommandEnvelope {
        protocol_version: ProtocolVersion,
        request_id: RequestId::from_uuid(ids.new_uuid()),
        command_id: ids.new_command_id(),
        authority_generation: auth,
        actor_ref: Some("user:louis".to_owned()),
        project_id: proj,
        aggregate_id: agg,
        expected_revision: rev,
        command_type: cmd_type.to_owned(),
        payload: Map::new(),
    }
}

fn seed_project(store: &UnleashStore, pid: ProjectId, name: &str) {
    let pid_str = pid.to_string();
    let name = name.to_owned();
    store
        .execute_in_writer_tx(WriteCriticality::Normal, move |tx, now| {
            tx.execute(
                "INSERT INTO projects(
                    project_id, name, weight, state, revision, created_at_ms, updated_at_ms
                 ) VALUES(?1, ?2, 1, 'active', 1, ?3, ?3)",
                rusqlite::params![pid_str, name, now.as_i64()],
            )?;
            Ok(())
        })
        .expect("seed project");
}

#[test]
fn cldb_626_retention_events_min_days_propre_au_projet_est_appliquee() {
    let dir = tempfile::tempdir().expect("tempdir");
    let clock = Arc::new(ManualClock::default());
    let ids = Arc::new(DeterministicIdGenerator::new(6261));
    let mut cfg = StoreConfig::new(dir.path());
    cfg.clock = clock.clone();
    cfg.id_generator = ids.clone();

    let store = UnleashStore::open(cfg).expect("open store");
    store
        .register_principal("p-626", "user", "user:louis")
        .expect("register principal");
    let auth = store.active_authority_generation().expect("auth");
    let admin = ActorId::new("user:louis").expect("actor");
    let human = CallerAuthority {
        actor_id: admin.clone(),
        role: CallerRole::HumanOperator,
    };

    let proj_long = ProjectId::from_uuid(Uuid::from_u128(0x6260_0001));
    let proj_default = ProjectId::from_uuid(Uuid::from_u128(0x6260_0002));
    seed_project(&store, proj_long, "proj-long-retention");
    seed_project(&store, proj_default, "proj-default-retention");

    let mut long_policy = RetentionPolicySettings::default();
    long_policy.events_min_days = 3650;
    store
        .commit_command(CommitCommandRequest {
            actor_id: admin,
            envelope: make_env(
                &ids,
                auth,
                Some(proj_long),
                proj_long.as_uuid(),
                Revision::INITIAL,
                "SetSettings",
            ),
            target_aggregate: AggregateKind::Settings,
            operation_id: None,
            receipt_state: ReceiptState::Completed,
            result_ref: None,
            retention_days_override: None,
            fence_assertion: None,
            mutation: CommandMutation::SetSettings {
                scope_kind: SettingsScopeKind::Project,
                scope_id: proj_long.to_string(),
                caller: human,
                patch: SettingsPatch {
                    execution_pool: None,
                    retention_policy: Some(long_policy),
                    confirm_retention_shortening: false,
                    analyzer_paths: None,
                    extra_typed: None,
                },
            },
            events: vec![],
            capacity_reservations: vec![],
            budget_reservations: vec![],
        })
        .expect("SetSettings project retention");

    let ev_long_id = Uuid::from_u128(0x6261_0001).to_string();
    let ev_default_id = Uuid::from_u128(0x6261_0002).to_string();
    let p_long_s = proj_long.to_string();
    let p_def_s = proj_default.to_string();
    let ev_l = ev_long_id.clone();
    let ev_d = ev_default_id.clone();
    store
        .execute_in_writer_tx(WriteCriticality::Normal, move |tx, now| {
            let hash = format!("sha256:{}", "a".repeat(64));
            for (eid, pid) in [(&ev_l, &p_long_s), (&ev_d, &p_def_s)] {
                tx.execute(
                    "INSERT INTO events(
                        event_id, stream_id, aggregate_type, aggregate_id, aggregate_revision,
                        event_ordinal, event_type, schema_version, project_id, actor_ref, actor_id,
                        occurred_at_ms, recorded_at_ms, payload_json, payload_state, payload_hash,
                        sensitivity, causation_kind, causation_id, causation_receipt_id, correlation_id
                     ) VALUES(
                        ?1, '00000000-0000-0000-0000-000000000001', 'note', ?1, 1,
                        0, 'NoteRecorded', 1, ?2, 'user:louis', 'user:louis',
                        ?3, ?3, '{\"msg\":\"cldb-626\"}', 'full', ?4,
                        'project', 'event', ?1, NULL, ?1
                     )",
                    rusqlite::params![eid, pid, now.as_i64(), hash],
                )?;
            }
            Ok(())
        })
        .expect("seed events");

    clock.advance(Duration::from_secs(60 * 86_400));

    let _ = store
        .execute_retention_purge(RetentionPurgeRequest {
            scope_kind: "user".to_owned(),
            scope_id: "default".to_owned(),
            requested_by_actor: "user:louis".to_owned(),
            reason: "purge cldb-626".to_owned(),
            older_than_override_ms: None,
            is_automatic_sweep: false,
        })
        .expect("execute_retention_purge");

    let (state_long, state_default): (String, String) = store
        .read_snapshot(|conn, _| {
            let s1: String = conn.query_row(
                "SELECT payload_state FROM events WHERE event_id = ?1",
                [&ev_long_id],
                |r| r.get(0),
            )?;
            let s2: String = conn.query_row(
                "SELECT payload_state FROM events WHERE event_id = ?1",
                [&ev_default_id],
                |r| r.get(0),
            )?;
            Ok((s1, s2))
        })
        .expect("read event states");

    assert_eq!(
        state_default, "tombstone",
        "témoin : l'événement du projet sans dérogation (7j par défaut) doit être tombstoné à 60j"
    );
    assert_eq!(
        state_long, "full",
        "CLDB-626 : l'événement du projet configuré à events_min_days=3650 doit être conservé à 60j"
    );
}

#[test]
fn cldb_626_rotation_sauvegardes_quotidiennes_respecte_local_backups_daily() {
    let dir = tempfile::tempdir().expect("tempdir");
    let clock = Arc::new(ManualClock::default());
    let ids = Arc::new(DeterministicIdGenerator::new(6262));
    let mut cfg = StoreConfig::new(dir.path());
    cfg.clock = clock.clone();
    cfg.id_generator = ids.clone();

    let store = UnleashStore::open(cfg).expect("open store");
    store
        .register_principal("p-626b", "user", "user:louis")
        .expect("register principal");
    let auth = store.active_authority_generation().expect("auth");
    let admin = ActorId::new("user:louis").expect("actor");
    let human = CallerAuthority {
        actor_id: admin.clone(),
        role: CallerRole::HumanOperator,
    };

    let mut custom_policy = RetentionPolicySettings::default();
    custom_policy.local_backups_daily = 10;
    store
        .commit_command(CommitCommandRequest {
            actor_id: admin,
            envelope: make_env(
                &ids,
                auth,
                None,
                Uuid::from_u128(0x6262_0001),
                Revision::INITIAL,
                "SetSettings",
            ),
            target_aggregate: AggregateKind::Settings,
            operation_id: None,
            receipt_state: ReceiptState::Completed,
            result_ref: None,
            retention_days_override: None,
            fence_assertion: None,
            mutation: CommandMutation::SetSettings {
                scope_kind: SettingsScopeKind::User,
                scope_id: "default".to_owned(),
                caller: human,
                patch: SettingsPatch {
                    execution_pool: None,
                    retention_policy: Some(custom_policy),
                    confirm_retention_shortening: false,
                    analyzer_paths: None,
                    extra_typed: None,
                },
            },
            events: vec![],
            capacity_reservations: vec![],
            budget_reservations: vec![],
        })
        .expect("SetSettings local_backups_daily=10");

    let backups_root = dir.path().join("backups");
    let first_backup = backups_root.join("daily-0");
    for i in 0..9 {
        clock.advance(Duration::from_secs(3600));
        store
            .prepare_backup(PrepareBackupRequest {
                destination_dir: backups_root.join(format!("daily-{i}")),
                retention_tier: BackupRetentionTier::Daily,
                coverage: "db_and_objects".to_owned(),
            })
            .expect("prepare daily backup");
    }

    assert!(
        first_backup.is_dir(),
        "CLDB-626 : avec local_backups_daily=10, la 1re sauvegarde quotidienne ne doit pas être supprimée à la 8e/9e"
    );

    // Témoin : au-delà de 10 sauvegardes quotidiennes, la plus ancienne est bien élaguée.
    for i in 9..11 {
        clock.advance(Duration::from_secs(3600));
        store
            .prepare_backup(PrepareBackupRequest {
                destination_dir: backups_root.join(format!("daily-{i}")),
                retention_tier: BackupRetentionTier::Daily,
                coverage: "db_and_objects".to_owned(),
            })
            .expect("prepare extra daily backup");
    }
    assert!(
        !first_backup.exists(),
        "témoin : à la 11e sauvegarde quotidienne (> local_backups_daily=10), la plus ancienne doit être supprimée"
    );
}
