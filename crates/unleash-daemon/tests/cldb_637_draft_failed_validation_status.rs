// SPDX-License-Identifier: Apache-2.0
//! CLDB-637 : un brouillon Studio dont la validation echoue ne doit pas etre liste comme
//! validated dans SearchRegistry ni conserver un validation_report_id en echec.

#![expect(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    reason = "Tests de regression CLDB-637 sur SearchRegistry et ValidateSkill"
)]

use std::os::unix::fs::PermissionsExt as _;

use rusqlite::params;
use serde_json::{Map, Value, json};
use unleash_client::{ClientConfig, UnleashClient};
use unleash_daemon::{DaemonConfig, DaemonStartOutcome, UnleashDaemon};
use unleash_domain::{ActorId, CommandId, ProjectId, RequestId, Revision, Sha256Digest};
use unleash_protocol::{
    ClientKind, CommandEnvelope, EventCausationKind, ProtocolVersion, QueryEnvelope, ReceiptState,
    Sensitivity,
};
use unleash_store::{
    AggregateKind, CommandMutation, CommitCommandRequest, EventAppendSpec, StoreConfig, StoreError,
    UnleashStore, WriteCriticality,
};
use uuid::Uuid;

const PROJ_A: ProjectId = ProjectId::from_u128(0x6370_0001);

fn seed_project_and_legacy_failed_draft(data_root: &std::path::Path) -> Uuid {
    let store = UnleashStore::open(StoreConfig::new(data_root)).expect("open store");
    let auth = store.active_authority_generation().expect("auth");
    let actor_str = format!("uid:{}", store.config().owner_uid);
    let actor = ActorId::new(actor_str.clone()).expect("actor");

    let mut ev_payload = Map::new();
    ev_payload.insert(
        String::from("name"),
        Value::String(String::from("Proj 637")),
    );
    ev_payload.insert(String::from("weight"), Value::from(1));
    store
        .commit_command(CommitCommandRequest {
            actor_id: actor,
            envelope: CommandEnvelope {
                protocol_version: ProtocolVersion,
                request_id: RequestId::from_u128(0x6371_0001),
                command_id: CommandId::from_u128(0x6371_0001),
                authority_generation: auth,
                actor_ref: None,
                project_id: Some(PROJ_A),
                aggregate_id: PROJ_A.as_uuid(),
                expected_revision: Revision::INITIAL,
                command_type: String::from("CreateProject"),
                payload: Map::new(),
            },
            target_aggregate: AggregateKind::Project,
            operation_id: None,
            receipt_state: ReceiptState::Completed,
            result_ref: None,
            retention_days_override: None,
            fence_assertion: None,
            mutation: CommandMutation::CreateProject {
                project_id: PROJ_A,
                name: String::from("Proj 637"),
                weight: 1,
            },
            events: vec![EventAppendSpec {
                event_type: String::from("ProjectCreated"),
                aggregate_type: AggregateKind::Project,
                aggregate_id: PROJ_A.as_uuid(),
                aggregate_revision: Revision::new(1),
                project_id: Some(PROJ_A),
                correlation_id: PROJ_A.as_uuid(),
                causation_kind: EventCausationKind::Command,
                causation_id: None,
                payload: ev_payload,
                sensitivity: Sensitivity::Project,
                outbox_destinations: Vec::new(),
            }],
            capacity_reservations: Vec::new(),
            budget_reservations: Vec::new(),
        })
        .expect("create project");

    // Brouillon preexistant pointant vers un evaluation_reports.result = failed (couvre studio_helpers.rs)
    let legacy_draft_id = Uuid::from_u128(0x6372_0001);
    let legacy_eval_id = Uuid::from_u128(0x6372_0002);
    let hash = Sha256Digest::from_bytes(b"cldb-637-legacy").as_prefixed_str();
    store
        .execute_in_writer_tx(WriteCriticality::Normal, move |tx, now| {
            let ts = now.as_i64();
            tx.execute(
                "INSERT OR IGNORE INTO principals(principal_id, principal_kind, actor_id, state, created_at_ms)
                 VALUES(?1, 'user', ?1, 'active', ?2)",
                params![actor_str, ts],
            )?;
            tx.execute(
                "INSERT INTO evaluation_reports(evaluation_report_id, subject_kind, subject_id, required_checks, judge_policy, result, content_hash, created_at_ms)
                 VALUES(?1, 'skill_draft', ?2, '[]', 'deterministic_validator', 'failed', ?3, ?4)",
                params![legacy_eval_id.to_string(), legacy_draft_id.to_string(), hash, ts],
            )?;
            tx.execute(
                "INSERT INTO registry_entries(entry_kind, scope_kind, scope_owner_key, entry_id, state, revision)
                 VALUES('skill', 'project', ?1, 'skill.legacy_failed', 'draft', 1)",
                params![PROJ_A.to_string()],
            )?;
            tx.execute(
                "INSERT INTO registry_drafts(draft_id, entry_kind, scope_kind, scope_owner_key, entry_id, content_hash, validation_report_id, revision)
                 VALUES(?1, 'skill', 'project', ?2, 'skill.legacy_failed', ?3, ?4, 1)",
                params![legacy_draft_id.to_string(), PROJ_A.to_string(), hash, legacy_eval_id.to_string()],
            )?;
            Ok(())
        })
        .expect("seed legacy failed draft");
    legacy_draft_id
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn cldb_637_brouillon_validation_echouee_nest_pas_liste_validated() {
    let rdv = tempfile::Builder::new()
        .prefix("u")
        .rand_bytes(3)
        .tempdir()
        .expect("rdv");
    std::fs::set_permissions(rdv.path(), std::fs::Permissions::from_mode(0o700)).expect("chmod");
    let data = tempfile::tempdir().expect("data");
    let dp = data.path().to_path_buf();
    let _legacy_id = tokio::task::spawn_blocking(move || seed_project_and_legacy_failed_draft(&dp))
        .await
        .expect("seed");

    let cfg = DaemonConfig {
        data_root: Some(data.path().to_path_buf()),
        rendezvous_dir: Some(rdv.path().to_path_buf()),
        ..DaemonConfig::default()
    };
    let DaemonStartOutcome::Started(handle) = UnleashDaemon::start(cfg).await.expect("start")
    else {
        panic!("daemon attendu demarre");
    };
    let mut client = UnleashClient::connect(ClientConfig::new(
        handle.socket_path().to_path_buf(),
        ClientKind::Cli,
        "cldb-637-studio",
    ))
    .await
    .expect("connect");
    let auth = client.hello().authority_generation;

    // 1. Brouillon invalide (instructions vides -> ValidateSkill result=failed).
    let bad_draft_id = Uuid::from_u128(0x6373_0001);
    let r_c = client
        .send_command(&CommandEnvelope {
            protocol_version: ProtocolVersion,
            request_id: RequestId::from_u128(0x6374_0001),
            command_id: CommandId::from_u128(0x6374_0001),
            authority_generation: auth,
            actor_ref: None,
            project_id: Some(PROJ_A),
            aggregate_id: bad_draft_id,
            expected_revision: Revision::INITIAL,
            command_type: String::from("CreateSkillDraft"),
            payload: json!({
                "skill_id": "skill.cldb637_bad",
                "scope_kind": "project",
                "content": "   "
            })
            .as_object()
            .cloned()
            .expect("obj"),
        })
        .await
        .expect("CreateSkillDraft bad");
    let _r_v = client
        .send_command(&CommandEnvelope {
            protocol_version: ProtocolVersion,
            request_id: RequestId::from_u128(0x6374_0002),
            command_id: CommandId::from_u128(0x6374_0002),
            authority_generation: auth,
            actor_ref: None,
            project_id: Some(PROJ_A),
            aggregate_id: bad_draft_id,
            expected_revision: r_c.new_revision,
            command_type: String::from("ValidateSkill"),
            payload: json!({"draft_id": bad_draft_id.to_string()})
                .as_object()
                .cloned()
                .expect("obj"),
        })
        .await
        .expect("ValidateSkill bad");

    // 2. Temoin : brouillon valide (ValidateSkill result=passed).
    let ok_draft_id = Uuid::from_u128(0x6373_0002);
    let r_c2 = client
        .send_command(&CommandEnvelope {
            protocol_version: ProtocolVersion,
            request_id: RequestId::from_u128(0x6374_0003),
            command_id: CommandId::from_u128(0x6374_0003),
            authority_generation: auth,
            actor_ref: None,
            project_id: Some(PROJ_A),
            aggregate_id: ok_draft_id,
            expected_revision: Revision::INITIAL,
            command_type: String::from("CreateSkillDraft"),
            payload: json!({
                "skill_id": "skill.cldb637_ok",
                "scope_kind": "project",
                "content": "# Skill valide
            Instructions completes."
            })
            .as_object()
            .cloned()
            .expect("obj"),
        })
        .await
        .expect("CreateSkillDraft ok");
    let _r_v2 = client
        .send_command(&CommandEnvelope {
            protocol_version: ProtocolVersion,
            request_id: RequestId::from_u128(0x6374_0004),
            command_id: CommandId::from_u128(0x6374_0004),
            authority_generation: auth,
            actor_ref: None,
            project_id: Some(PROJ_A),
            aggregate_id: ok_draft_id,
            expected_revision: r_c2.new_revision,
            command_type: String::from("ValidateSkill"),
            payload: json!({"draft_id": ok_draft_id.to_string()})
                .as_object()
                .cloned()
                .expect("obj"),
        })
        .await
        .expect("ValidateSkill ok");

    // 3. SearchRegistry filtre validated : doit contenir skill.cldb637_ok et JAMAIS les 2 brouillons en echec.
    let validated_resp = client
        .query(&QueryEnvelope {
            protocol_version: ProtocolVersion,
            request_id: RequestId::from_u128(0x6375_0001),
            query_type: String::from("SearchSkills"),
            project_id: Some(PROJ_A),
            payload: json!({
                "status": "validated"
            })
            .as_object()
            .cloned()
            .expect("obj"),
        })
        .await
        .expect("SearchRegistry validated");
    let validated_ids: Vec<String> = validated_resp
        .result
        .get("items")
        .and_then(Value::as_array)
        .expect("items")
        .iter()
        .filter_map(|it| it.get("id").and_then(Value::as_str).map(str::to_owned))
        .collect();
    assert!(
        validated_ids.iter().any(|id| id == "skill.cldb637_ok"),
        "temoin : le brouillon valide doit apparaitre sous status=validated (observe: {validated_ids:?})"
    );
    assert!(
        !validated_ids.iter().any(|id| id == "skill.cldb637_bad"),
        "CLDB-637 : un brouillon dont ValidateSkill a echoue ne doit pas etre liste validated (observe: {validated_ids:?})"
    );
    assert!(
        !validated_ids.iter().any(|id| id == "skill.legacy_failed"),
        "CLDB-637 : un brouillon pointant vers un rapport failed ne doit pas etre liste validated (observe: {validated_ids:?})"
    );

    drop(client);
    let _ = handle.shutdown_graceful("cldb-637-done").await;
    drop(handle);

    // 4. Verifie que registry_drafts.validation_report_id est bien NULL apres echec de ValidateSkill.
    let dp2 = data.path().to_path_buf();
    let bad_val_id: Option<String> = tokio::task::spawn_blocking(move || {
        let store = UnleashStore::open(StoreConfig::new(&dp2)).expect("reopen");
        store
            .read_snapshot(|conn, _| {
                conn.query_row(
                    "SELECT validation_report_id FROM registry_drafts WHERE draft_id = ?1",
                    [bad_draft_id.to_string()],
                    |r| r.get(0),
                )
                .map_err(StoreError::from_rusqlite)
            })
            .expect("read validation_report_id")
    })
    .await
    .expect("join");
    assert!(
        bad_val_id.is_none(),
        "CLDB-637 : ValidateSkill en echec ne doit pas ecrire validation_report_id (observe: {bad_val_id:?})"
    );
}
