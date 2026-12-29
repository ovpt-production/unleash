// SPDX-License-Identifier: Apache-2.0
#![allow(clippy::too_many_lines, clippy::field_reassign_with_default)]
#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing
)]

use std::time::{Duration, Instant};

use rusqlite::params;
use unleash_domain::{ActorId, ProjectId, Sha256Digest, TimestampMs};
use unleash_platform::effective_uid;
use unleash_store::{RetentionPurgeRequest, StoreConfig, UnleashStore, WriteCriticality};
use uuid::Uuid;

use crate::{DaemonConfig, DaemonStartOutcome, UnleashDaemon};

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn cldb_503_daemon_drains_internal_outbox_for_purge_while_protecting_active_run_actions() {
    let root = tempfile::Builder::new()
        .prefix("c")
        .rand_bytes(3)
        .tempdir()
        .unwrap();
    let data_dir = root.path().join("d");
    let rdv_dir = root.path().join("r");
    std::fs::create_dir_all(&data_dir).unwrap();
    std::fs::create_dir_all(&rdv_dir).unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&data_dir, std::fs::Permissions::from_mode(0o700)).unwrap();
        std::fs::set_permissions(&rdv_dir, std::fs::Permissions::from_mode(0o700)).unwrap();
    }

    let proj_id = ProjectId::from_u128(0x5030_0001);
    let mission_id = Uuid::from_u128(0x5030_0002);
    let active_run_id = Uuid::from_u128(0x5030_0003);
    let active_action_id = Uuid::from_u128(0x5030_0004);
    let done_event_id = Uuid::from_u128(0x5030_0010);
    let active_action_event_id = Uuid::from_u128(0x5030_0011);
    let actor_str = format!("uid:{}", effective_uid());

    let data_seed = data_dir.clone();
    let actor_seed = actor_str.clone();
    tokio::task::spawn_blocking(move || {
        let store = UnleashStore::open(StoreConfig::new(&data_seed)).unwrap();
        let actor = ActorId::new(actor_seed.clone()).unwrap();
        store
            .register_principal(actor.as_str(), "user", actor.as_str())
            .unwrap();
        let ds = store.daemon_state().unwrap();
        let stream_id = ds.stream_id.to_string();
        let auth_gen = ds.authority_generation.to_string();
        let digest = Sha256Digest::from_bytes(b"cldb-503").as_prefixed_str();
        store
            .execute_in_writer_tx(WriteCriticality::Normal, move |tx, now| {
                let old_ms = now.as_i64() - 100 * 86_400_000_i64;
                tx.execute(
                    "INSERT INTO projects(project_id, name, state, revision, created_at_ms, repositories_json)
                     VALUES (?1, 'p-503', 'active', 1, ?2, '[]')",
                    params![proj_id.to_string(), old_ms],
                )?;
                tx.execute(
                    "INSERT INTO missions(mission_id, project_id, owner_kind, owner_user_id, completion_policy, state, revision)
                     VALUES (?1, ?2, 'user', ?3, 'mechanical', 'active', 1)",
                    params![mission_id.to_string(), proj_id.to_string(), actor_seed],
                )?;
                tx.execute(
                    "INSERT INTO workflow_versions(workflow_version_id, schema_version, visibility, content_hash, created_at_ms)
                     VALUES ('wv-503', 1, 'published', ?1, ?2)",
                    params![digest, old_ms],
                )?;
                tx.execute(
                    "INSERT INTO workflow_runs(
                        run_id, mission_id, workflow_version_id, purpose, selection_reason,
                        effective_bundle_hash, state, revision, started_at_ms
                     ) VALUES (?1, ?2, 'wv-503', 'operational', 'cldb503', ?3, 'running', 1, ?4)",
                    params![active_run_id.to_string(), mission_id.to_string(), digest, old_ms],
                )?;
                tx.execute(
                    "INSERT INTO actions(
                        action_id, origin_kind, control_principal_id, run_id, step_id,
                        invocation_id, attempt_id, replay_worker_id, action_type, payload_hash,
                        authorization_ref, policy_revision, resource_lease_id, authority_generation,
                        daemon_epoch, fence, state, reconcile_strategy, provider_idempotency_key,
                        revision, created_at_ms, project_id, scope_key, subject_kind, subject_id,
                        updated_at_ms
                     ) VALUES(
                        ?1, 'control_plane', ?2, ?3, NULL,
                        NULL, NULL, NULL, 'TestAction', ?4,
                        'local:503', 1, NULL, ?5,
                        1, 0, 'observed_success', 'observe_then_decide', NULL,
                        1, ?6, ?7, 'scope:503', 'action', ?1,
                        ?6
                     )",
                    params![
                        active_action_id.to_string(),
                        actor_seed,
                        active_run_id.to_string(),
                        digest,
                        auth_gen,
                        old_ms,
                        proj_id.to_string(),
                    ],
                )?;
                // 1) Evenement ordinaire ancien avec entrees outbox pending sur clients, harness, scheduler.
                tx.execute(
                    "INSERT INTO events(
                        event_id, stream_id, aggregate_type, aggregate_id, aggregate_revision,
                        event_ordinal, event_type, schema_version, project_id, actor_ref,
                        actor_id, occurred_at_ms, recorded_at_ms, payload_json, payload_state,
                        payload_hash, sensitivity, causation_kind, causation_id, correlation_id
                     ) VALUES(
                        ?1, ?2, 'project', ?3, 1,
                        0, 'ProjectUpdated', 1, ?3, ?4,
                        ?4, ?5, ?5, '{\"note\":\"purge-me\"}', 'full',
                        ?6, 'project', 'event', ?1, ?1
                     )",
                    params![
                        done_event_id.to_string(),
                        stream_id,
                        proj_id.to_string(),
                        actor_seed,
                        old_ms,
                        digest,
                    ],
                )?;
                for dest in ["clients", "harness", "scheduler"] {
                    tx.execute(
                        "INSERT INTO outbox(
                            event_id, destination, state, delivery_attempt, next_attempt_at_ms,
                            authority_generation, consumer_version, delivery_key, rearm_count
                         ) VALUES(?1, ?2, 'pending', 0, ?3, ?4, 'v1', ?5, 0)",
                        params![
                            done_event_id.to_string(),
                            dest,
                            old_ms,
                            auth_gen,
                            format!("{done_event_id}:{dest}"),
                        ],
                    )?;
                }
                // 2) Evenement d'action terminee (observed_success) d'un workflow_run toujours running.
                tx.execute(
                    "INSERT INTO events(
                        event_id, stream_id, aggregate_type, aggregate_id, aggregate_revision,
                        event_ordinal, event_type, schema_version, project_id, actor_ref,
                        actor_id, occurred_at_ms, recorded_at_ms, payload_json, payload_state,
                        payload_hash, sensitivity, causation_kind, causation_id, correlation_id
                     ) VALUES(
                        ?1, ?2, 'action', ?3, 1,
                        0, 'ActionObserved', 1, ?4, ?5,
                        ?5, ?6, ?6, '{\"keep\":\"active-run\"}', 'full',
                        ?7, 'project', 'event', ?1, ?1
                     )",
                    params![
                        active_action_event_id.to_string(),
                        stream_id,
                        active_action_id.to_string(),
                        proj_id.to_string(),
                        actor_seed,
                        old_ms,
                        digest,
                    ],
                )?;
                tx.execute(
                    "INSERT INTO outbox(
                        event_id, destination, state, delivery_attempt, next_attempt_at_ms,
                        authority_generation, consumer_version, delivery_key, rearm_count
                     ) VALUES(?1, 'clients', 'pending', 0, ?2, ?3, 'v1', ?4, 0)",
                    params![
                        active_action_event_id.to_string(),
                        old_ms,
                        auth_gen,
                        format!("{active_action_event_id}:clients"),
                    ],
                )?;
                Ok(())
            })
            .unwrap();
        store.shutdown().unwrap();
    })
    .await
    .unwrap();

    let mut cfg = DaemonConfig::default();
    cfg.data_root = Some(data_dir.clone());
    cfg.rendezvous_dir = Some(rdv_dir.clone());
    let DaemonStartOutcome::Started(handle) = UnleashDaemon::start(cfg).await.unwrap() else {
        panic!("daemon doit demarrer");
    };

    let db_path = data_dir.join("unleash-authority.db");
    let deadline = Instant::now() + Duration::from_secs(4);
    let mut pending = i64::MAX;
    while Instant::now() < deadline {
        let p = db_path.clone();
        pending = tokio::task::spawn_blocking(move || {
            let c = rusqlite::Connection::open(p).unwrap();
            c.query_row(
                "SELECT COUNT(*) FROM outbox WHERE state != 'acked'",
                [],
                |r| r.get(0),
            )
            .unwrap()
        })
        .await
        .unwrap();
        if pending == 0 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    assert_eq!(
        pending, 0,
        "CLDB-503: le dispatcher interne du daemon doit consommer et acquitter les entrees outbox pending"
    );

    handle.shutdown_graceful("cldb-503").await.unwrap();

    // Executer la purge de retention : l'evenement ordinaire ancien (acked) doit etre tombstone,
    // tandis que l'evenement d'action lie a un workflow_run encore running doit rester protege.
    let data_purge = data_dir.clone();
    let actor_purge = actor_str.clone();
    let (done_state, action_state) = tokio::task::spawn_blocking(move || {
        let store = UnleashStore::open(StoreConfig::new(&data_purge)).unwrap();
        let now_ms = store.config().clock.now_ms();
        let report = store
            .execute_retention_purge(RetentionPurgeRequest {
                scope_kind: String::from("user"),
                scope_id: String::from("default"),
                requested_by_actor: actor_purge,
                reason: String::from("cldb-503 purge"),
                older_than_override_ms: Some(TimestampMs::new(
                    now_ms.as_i64() - 30 * 86_400_000_i64,
                )),
                is_automatic_sweep: false,
            })
            .unwrap();
        assert!(
            report.events_tombstoned_count >= 1,
            "CLDB-503: la purge doit tombstoner l'evenement ancien une fois l'outbox acquittee"
        );
        let pair = store
            .read_snapshot(move |conn, _| {
                let s1: String = conn.query_row(
                    "SELECT payload_state FROM events WHERE event_id = ?1",
                    [done_event_id.to_string()],
                    |r| r.get(0),
                )?;
                let s2: String = conn.query_row(
                    "SELECT payload_state FROM events WHERE event_id = ?1",
                    [active_action_event_id.to_string()],
                    |r| r.get(0),
                )?;
                Ok((s1, s2))
            })
            .unwrap();
        store.shutdown().unwrap();
        pair
    })
    .await
    .unwrap();

    assert_eq!(
        done_state, "tombstone",
        "CLDB-503: l'evenement ancien hors run actif doit etre purge"
    );
    assert_eq!(
        action_state, "full",
        "CLDB-503: l'evenement d'action d'un workflow_run non termine doit rester protege de la purge"
    );
}
