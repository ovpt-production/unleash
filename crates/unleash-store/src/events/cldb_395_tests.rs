// SPDX-License-Identifier: Apache-2.0
#![allow(clippy::too_many_lines, clippy::similar_names)]
#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing
)]

use std::sync::Arc;
use std::time::Duration;

use unleash_testkit::ManualClock;

use super::*;
use crate::{StoreConfig, UnleashStore, WriteCriticality};

#[test]
fn cldb_395_purge_protege_evenements_goal_ouvert_et_workflow_draft_non_publie() {
    let dir = tempfile::tempdir().expect("tempdir");
    let clock = Arc::new(ManualClock::new(1_770_000_000_000));
    let mut cfg = StoreConfig::new(dir.path());
    cfg.clock = clock.clone();
    let store = UnleashStore::open(cfg).expect("open store");

    let proj_id = Uuid::from_u128(0x3950_0001).to_string();
    let goal_open = Uuid::from_u128(0x3950_0002).to_string();
    let goal_closed = Uuid::from_u128(0x3950_0003).to_string();
    let draft_unpub = Uuid::from_u128(0x3950_0004).to_string();
    let draft_pub = Uuid::from_u128(0x3950_0005).to_string();

    let ev_goal_open = Uuid::from_u128(0x3951_0001).to_string();
    let ev_goal_closed = Uuid::from_u128(0x3951_0002).to_string();
    let ev_draft_unpub = Uuid::from_u128(0x3951_0003).to_string();
    let ev_draft_pub = Uuid::from_u128(0x3951_0004).to_string();

    let goal_payload = r#"{"title":"Migrer la paie avant la cloture","criteria":["zéro écart"],"constraints":["hors prod"],"priority":"high"}"#;
    let draft_payload = r#"{"open_questions":["Q1"],"assumptions":[]}"#;

    let proj_c = proj_id.clone();
    let go_c = goal_open.clone();
    let gc_c = goal_closed.clone();
    let du_c = draft_unpub.clone();
    let dp_c = draft_pub.clone();
    let evo = ev_goal_open.clone();
    let evc = ev_goal_closed.clone();
    let evdu = ev_draft_unpub.clone();
    let evdp = ev_draft_pub.clone();

    store
        .execute_in_writer_tx(WriteCriticality::Normal, move |tx, now| {
            let daemon = crate::commands::read_daemon_state_conn(tx)?;
            let stream = daemon.stream_id.to_string();
            let t = now.as_i64();
            let h = Sha256Digest::from_bytes(b"cldb-395").as_prefixed_str();

            tx.execute(
                "INSERT INTO principals (principal_id, principal_kind, actor_id, state, created_at_ms)
                 VALUES ('p-395', 'user', 'user:louis', 'active', ?1)",
                [t],
            )?;
            tx.execute(
                "INSERT INTO projects (project_id, name, weight, state, revision, created_at_ms)
                 VALUES (?1, 'Projet 395', 1, 'active', 1, ?2)",
                rusqlite::params![proj_c, t],
            )?;
            tx.execute(
                "INSERT INTO goals
                 (goal_id, project_id, owner_kind, owner_user_id, owner_agent_id, owner_epoch,
                  completion_policy, state, definition_ref, revision, created_at_ms)
                 VALUES
                 (?1, ?3, 'user', 'p-395', NULL, 0, 'human', 'draft', 'def.paie.v1', 1, ?4),
                 (?2, ?3, 'user', 'p-395', NULL, 0, 'human', 'achieved', 'def.clos.v1', 2, ?4)",
                rusqlite::params![go_c, gc_c, proj_c, t],
            )?;
            tx.execute(
                "INSERT INTO workflow_drafts
                 (draft_id, project_id, source_kind, text_hash, text_utf8, revision,
                  created_by_actor, created_at_ms, updated_at_ms)
                 VALUES
                 (?1, ?3, 'text', ?4, X'7b7d', 1, 'user:louis', ?5, ?5),
                 (?2, ?3, 'text', ?4, X'7b7d', 1, 'user:louis', ?5, ?5)",
                rusqlite::params![du_c, dp_c, proj_c, h, t],
            )?;
            // Publie draft_pub (révision 1) via workflow_validation_reports + workflow_publication_versions.
            let report_json = format!(r#"{{"draft_id":"{dp_c}","draft_revision":1}}"#);
            tx.execute(
                "INSERT INTO workflow_validation_catalogues (project_id, catalogue_digest, manifest_jcs)
                 VALUES (?1, ?2, X'7b7d')",
                rusqlite::params![proj_c, h],
            )?;
            tx.execute(
                "INSERT INTO workflow_validation_reports (validation_report_id, project_id, catalogue_digest, report_json)
                 VALUES ('vr-395', ?1, ?2, ?3)",
                rusqlite::params![proj_c, h, report_json],
            )?;
            tx.execute(
                "INSERT INTO workflow_versions (workflow_version_id, registry_version_id, schema_version, visibility, content_hash, created_at_ms, publication_project_id)
                 VALUES ('wv-395', NULL, 1, 'published', ?1, ?2, ?3)",
                rusqlite::params![h, t, proj_c],
            )?;
            tx.execute(
                "INSERT INTO workflow_publication_versions (workflow_version_id, workflow_id, version, validation_report_id)
                 VALUES ('wv-395', 'wf-395', 1, 'vr-395')",
                [],
            )?;

            for (ev_id, agg_type, agg_id, ev_type, payload) in [
                (&evo, "goal", &go_c, "GoalCreated", goal_payload),
                (&evc, "goal", &gc_c, "GoalCreated", goal_payload),
                (
                    &evdu,
                    "workflow_draft",
                    &du_c,
                    "WorkflowDraftCreatedFromIntent",
                    draft_payload,
                ),
                (
                    &evdp,
                    "workflow_draft",
                    &dp_c,
                    "WorkflowDraftCreatedFromIntent",
                    draft_payload,
                ),
            ] {
                tx.execute(
                    "INSERT INTO events(
                        event_id, stream_id, aggregate_type, aggregate_id, aggregate_revision, event_ordinal,
                        event_type, schema_version, project_id, actor_ref, actor_id, occurred_at_ms,
                        recorded_at_ms, payload_json, payload_state, payload_hash, sensitivity,
                        causation_kind, causation_id, correlation_id
                     ) VALUES(
                        ?1, ?2, ?3, ?4, 1, 0,
                        ?5, 1, ?6, 'user:louis', 'user:louis', ?7,
                        ?7, ?8, 'full', ?9, 'project',
                        'external', ?1, ?1
                     )",
                    rusqlite::params![ev_id, stream, agg_type, agg_id, ev_type, proj_c, t, payload, h],
                )?;
            }
            Ok(())
        })
        .expect("seed events");

    // Avance l'horloge de 8 jours (> 7 jours par défaut) et exécute PurgeHistory.
    clock.advance(Duration::from_secs(8 * 86_400));
    let _report = store
        .execute_retention_purge(RetentionPurgeRequest {
            scope_kind: "user".to_owned(),
            scope_id: "default".to_owned(),
            requested_by_actor: "user:louis".to_owned(),
            reason: "test purge cldb-395".to_owned(),
            older_than_override_ms: None,
            is_automatic_sweep: false,
        })
        .expect("execute purge");

    let read_ev = |id: &str| -> (String, String) {
        let id = id.to_owned();
        store
            .read_snapshot(move |conn, _| {
                conn.query_row(
                    "SELECT payload_state, payload_json FROM events WHERE event_id = ?1",
                    [id],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .map_err(StoreError::from_rusqlite)
            })
            .expect("read event")
    };

    let (st_go, pj_go) = read_ev(&ev_goal_open);
    assert_eq!(
        st_go, "full",
        "la charge GoalCreated d'un objectif encore ouvert ne doit pas etre purgee"
    );
    assert!(
        pj_go.contains("Migrer la paie avant la cloture"),
        "le titre de l'objectif ouvert doit rester intact apres purge"
    );

    let (st_gc, _) = read_ev(&ev_goal_closed);
    assert_eq!(
        st_gc, "tombstone",
        "temoin: un objectif atteint doit rester purgeable apres 7 jours"
    );

    let (st_du, pj_du) = read_ev(&ev_draft_unpub);
    assert_eq!(
        st_du, "full",
        "la charge d'un workflow_draft non publie ne doit pas etre purgee"
    );
    assert!(
        pj_du.contains("open_questions"),
        "les questions ouvertes du brouillon non publie doivent rester intactes"
    );

    let (st_dp, _) = read_ev(&ev_draft_pub);
    assert_eq!(
        st_dp, "tombstone",
        "temoin: un workflow_draft deja publie a sa revision courante peut etre purge"
    );
}
