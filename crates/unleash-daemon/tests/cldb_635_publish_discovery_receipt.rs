// SPDX-License-Identifier: Apache-2.0
//! CLDB-635 : PublishSkillVersion / PublishRoleVersion doit exiger un reçu de découverte F009
//! appartenant au projet cible, non expiré et dont la décision est favorable à la création
//! (create/proceed, jamais reuse).

#![expect(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    reason = "Tests de régression CLDB-635 sur la validation du reçu de découverte à la publication Studio"
)]

use std::os::unix::fs::PermissionsExt as _;

use rusqlite::params;
use serde_json::{Map, Value, json};
use unleash_client::{ClientConfig, ClientError, UnleashClient};
use unleash_daemon::{DaemonConfig, DaemonStartOutcome, UnleashDaemon};
use unleash_domain::{
    ActorId, CommandId, DiscoveryReceiptId, ProjectId, RequestId, Revision, Sha256Digest,
};
use unleash_protocol::{
    ClientKind, CommandEnvelope, EventCausationKind, ProtocolVersion, ReasonCode, ReceiptState,
    Sensitivity,
};
use unleash_store::{
    AggregateKind, CommandMutation, CommitCommandRequest, EventAppendSpec, StoreConfig,
    UnleashStore, WriteCriticality,
};
use uuid::Uuid;

const PROJ_A: ProjectId = ProjectId::from_u128(0x6350_0001);
const PROJ_B: ProjectId = ProjectId::from_u128(0x6350_0002);

struct SeededReceipts {
    foreign_proj: DiscoveryReceiptId,
    expired: DiscoveryReceiptId,
    reuse_decision: DiscoveryReceiptId,
    valid: DiscoveryReceiptId,
}

fn seed_projects_and_receipts(data_root: &std::path::Path) -> SeededReceipts {
    let store = UnleashStore::open(StoreConfig::new(data_root)).expect("open store");
    let auth = store.active_authority_generation().expect("auth");
    let actor_str = format!("uid:{}", store.config().owner_uid);
    let actor = ActorId::new(actor_str.clone()).expect("actor");

    let mut receipt_id = String::new();
    for (idx, (pid, name)) in [(PROJ_A, "Proj 635 A"), (PROJ_B, "Proj 635 B")]
        .into_iter()
        .enumerate()
    {
        let mut ev_payload = Map::new();
        ev_payload.insert(String::from("name"), Value::String(name.to_owned()));
        ev_payload.insert(String::from("weight"), Value::from(1));
        let committed = store
            .commit_command(CommitCommandRequest {
                actor_id: actor.clone(),
                envelope: CommandEnvelope {
                    protocol_version: ProtocolVersion,
                    request_id: RequestId::from_u128(0x6351_0001 + idx as u128),
                    command_id: CommandId::from_u128(0x6351_0001 + idx as u128),
                    authority_generation: auth,
                    actor_ref: None,
                    project_id: Some(pid),
                    aggregate_id: pid.as_uuid(),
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
                    project_id: pid,
                    name: name.to_owned(),
                    weight: 1,
                },
                events: vec![EventAppendSpec {
                    event_type: String::from("ProjectCreated"),
                    aggregate_type: AggregateKind::Project,
                    aggregate_id: pid.as_uuid(),
                    aggregate_revision: Revision::new(1),
                    project_id: Some(pid),
                    correlation_id: pid.as_uuid(),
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
        if receipt_id.is_empty() {
            receipt_id = committed.receipt().receipt_id.to_string();
        }
    }

    let foreign_proj = DiscoveryReceiptId::from_uuid(Uuid::from_u128(0x6352_0001));
    let expired = DiscoveryReceiptId::from_uuid(Uuid::from_u128(0x6352_0002));
    let reuse_decision = DiscoveryReceiptId::from_uuid(Uuid::from_u128(0x6352_0003));
    let valid = DiscoveryReceiptId::from_uuid(Uuid::from_u128(0x6352_0004));
    let hash = Sha256Digest::from_bytes(b"cldb-635-disc").as_prefixed_str();

    store
        .execute_in_writer_tx(WriteCriticality::Normal, move |tx, now| {
            let ts = now.as_i64();
            tx.execute(
                "INSERT OR IGNORE INTO principals(principal_id, principal_kind, actor_id, state, created_at_ms)
                 VALUES(?1, 'user', ?1, 'active', ?2)",
                params![actor_str, ts],
            )?;
            let specs = [
                (foreign_proj, PROJ_B, "create", ts + 86_400_000, 1_u128),
                (expired, PROJ_A, "create", ts - 60_000, 2_u128),
                (reuse_decision, PROJ_A, "reuse", ts + 86_400_000, 3_u128),
                (valid, PROJ_A, "create", ts + 86_400_000, 4_u128),
            ];
            for (disc_id, proj_id, decision, valid_until_ms, n) in specs {
                let intent_id = Uuid::from_u128(0x6353_0000 + n).to_string();
                let query_id = Uuid::from_u128(0x6354_0000 + n).to_string();
                let q_cmd_id = Uuid::from_u128(0x6354_1000 + n).to_string();
                let dec_id = Uuid::from_u128(0x6355_0000 + n).to_string();
                let i_rcpt_id = Uuid::from_u128(0x6355_1000 + n).to_string();
                let i_cmd_id = Uuid::from_u128(0x6355_1100 + n).to_string();
                let q_rcpt_id = Uuid::from_u128(0x6355_1200 + n).to_string();
                let d_rcpt_id = Uuid::from_u128(0x6355_2000 + n).to_string();
                let d_cmd_id = Uuid::from_u128(0x6355_3000 + n).to_string();
                for (rid, cid) in [(&i_rcpt_id, &i_cmd_id), (&q_rcpt_id, &q_cmd_id), (&d_rcpt_id, &d_cmd_id)] {
                    tx.execute(
                        "INSERT INTO command_receipts(actor_id, command_id, authority_generation, receipt_id, request_id, command_type, command_digest, aggregate_id, state, response_state, response_json, response_retained_until_ms, committed_at_ms)
                         VALUES(?1, ?2, ?3, ?4, ?2, 'RecordDiscoveryDecision', ?5, ?2, 'completed', 'full', '{}', ?6, ?7)",
                        params![actor_str, cid, auth.to_string(), rid, hash, ts + 86_400_000, ts],
                    )?;
                }
                let _ = &receipt_id;
                tx.execute(
                    "INSERT INTO work_intents(intent_id, project_id, mission_id, category, objective, constraints_json, owner_principal_id, authority_generation, command_receipt_id, revision, created_at_ms)
                     VALUES(?1, ?2, NULL, 'technical_resource', 'cldb-635', '[]', ?3, ?4, ?5, 1, ?6)",
                    params![intent_id, proj_id.to_string(), actor_str, auth.to_string(), i_rcpt_id, ts],
                )?;
                tx.execute(
                    "INSERT INTO discovery_queries(query_id, project_id, project_revision, intent_id, intent_revision, mission_id, mission_revision, command_id, owner_principal_id, authority_generation, command_receipt_id, request_json, page_json, coverage_ref, catalog_revision, observed_at_ms)
                     VALUES(?1, ?2, 1, ?3, 1, NULL, NULL, ?4, ?5, ?6, ?7, '{}', '{}', 'local', 1, ?8)",
                    params![query_id, proj_id.to_string(), intent_id, q_cmd_id, actor_str, auth.to_string(), q_rcpt_id, ts],
                )?;
                tx.execute(
                    "INSERT INTO discovery_query_access_observations(query_id, actor_suspensions_json) VALUES(?1, '[]')",
                    params![query_id],
                )?;
                tx.execute(
                    "INSERT INTO discovery_receipts(discovery_receipt_id, authority_generation, decision, content_hash, created_at_ms)
                     VALUES(?1, ?2, ?3, ?4, ?5)",
                    params![disc_id.to_string(), auth.to_string(), decision, hash, ts],
                )?;
                tx.execute(
                    "INSERT INTO discovery_receipt_details(discovery_receipt_id, decision_id, command_receipt_id, project_id, query_id, owner_principal_id, object_generation, valid_until_ms)
                     VALUES(?1, ?2, ?3, ?4, ?5, ?6, 1, ?7)",
                    params![disc_id.to_string(), dec_id, d_rcpt_id, proj_id.to_string(), query_id, actor_str, valid_until_ms],
                )?;
            }
            Ok(())
        })
        .expect("seed receipts");

    SeededReceipts {
        foreign_proj,
        expired,
        reuse_decision,
        valid,
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn cldb_635_publish_skill_rejette_recu_hors_projet_expire_ou_reuse() {
    let rdv = tempfile::Builder::new()
        .prefix("u")
        .rand_bytes(3)
        .tempdir()
        .expect("rdv");
    std::fs::set_permissions(rdv.path(), std::fs::Permissions::from_mode(0o700)).expect("chmod");
    let data = tempfile::tempdir().expect("data");
    let dp = data.path().to_path_buf();
    let receipts = tokio::task::spawn_blocking(move || seed_projects_and_receipts(&dp))
        .await
        .expect("seed");

    let cfg = DaemonConfig {
        data_root: Some(data.path().to_path_buf()),
        rendezvous_dir: Some(rdv.path().to_path_buf()),
        ..DaemonConfig::default()
    };
    let DaemonStartOutcome::Started(handle) = UnleashDaemon::start(cfg).await.expect("start")
    else {
        panic!("daemon attendu démarré");
    };
    let mut client = UnleashClient::connect(ClientConfig::new(
        handle.socket_path().to_path_buf(),
        ClientKind::Cli,
        "cldb-635-studio",
    ))
    .await
    .expect("connect");
    let auth = client.hello().authority_generation;

    let draft_id = Uuid::from_u128(0x6356_0001);
    let create_rcpt = client
        .send_command(&CommandEnvelope {
            protocol_version: ProtocolVersion,
            request_id: RequestId::from_u128(0x6357_0001),
            command_id: CommandId::from_u128(0x6357_0001),
            authority_generation: auth,
            actor_ref: None,
            project_id: Some(PROJ_A),
            aggregate_id: draft_id,
            expected_revision: Revision::INITIAL,
            command_type: String::from("CreateSkillDraft"),
            payload: json!({
                "skill_id": "skill.cldb635",
                "scope_kind": "project",
                "content": "init",
                "discovery_receipt_id": receipts.valid
            })
            .as_object()
            .cloned()
            .expect("obj"),
        })
        .await
        .expect("CreateSkillDraft");

    let save_rcpt = client
        .send_command(&CommandEnvelope {
            protocol_version: ProtocolVersion,
            request_id: RequestId::from_u128(0x6357_0002),
            command_id: CommandId::from_u128(0x6357_0002),
            authority_generation: auth,
            actor_ref: None,
            project_id: Some(PROJ_A),
            aggregate_id: draft_id,
            expected_revision: create_rcpt.new_revision,
            command_type: String::from("SaveSkillDraft"),
            payload: json!({
                "skill_id": "skill.cldb635",
                "content": json!({
                    "title": "Skill 635",
                    "instructions_markdown": "# Skill 635 Valide.",
                    "contract": {},
                    "permissions": [],
                    "dependencies": [],
                    "metadata": {}
                }).to_string(),
                "reason": "cldb-635"
            })
            .as_object()
            .cloned()
            .expect("obj"),
        })
        .await
        .expect("SaveSkillDraft");

    let val_rcpt = client
        .send_command(&CommandEnvelope {
            protocol_version: ProtocolVersion,
            request_id: RequestId::from_u128(0x6357_0003),
            command_id: CommandId::from_u128(0x6357_0003),
            authority_generation: auth,
            actor_ref: None,
            project_id: Some(PROJ_A),
            aggregate_id: draft_id,
            expected_revision: save_rcpt.new_revision,
            command_type: String::from("ValidateSkill"),
            payload: json!({"draft_id": draft_id.to_string()})
                .as_object()
                .cloned()
                .expect("obj"),
        })
        .await
        .expect("ValidateSkill");

    for (idx, (label, bad_rcpt)) in [
        ("hors_projet", receipts.foreign_proj),
        ("expire", receipts.expired),
        ("decision_reuse", receipts.reuse_decision),
    ]
    .into_iter()
    .enumerate()
    {
        let res = client
            .send_command(&CommandEnvelope {
                protocol_version: ProtocolVersion,
                request_id: RequestId::from_u128(0x6357_0010 + idx as u128),
                command_id: CommandId::from_u128(0x6357_0010 + idx as u128),
                authority_generation: auth,
                actor_ref: None,
                project_id: Some(PROJ_A),
                aggregate_id: draft_id,
                expected_revision: val_rcpt.new_revision,
                command_type: String::from("PublishSkillVersion"),
                payload: json!({
                    "draft_id": draft_id.to_string(),
                    "discovery_receipt_id": bad_rcpt
                })
                .as_object()
                .cloned()
                .expect("obj"),
            })
            .await;
        assert!(
            matches!(
                res,
                Err(ClientError::Remote(ref ipc))
                    if ipc.reason_code == Some(ReasonCode::DiscoveryRequired)
            ),
            "CLDB-635 : PublishSkillVersion avec reçu '{label}' doit être refusé en DiscoveryRequired (obtenu: {res:?})"
        );
    }

    // Témoin : le reçu valide du même projet, non expiré et decision=create est accepté.
    let ok = client
        .send_command(&CommandEnvelope {
            protocol_version: ProtocolVersion,
            request_id: RequestId::from_u128(0x6357_0099),
            command_id: CommandId::from_u128(0x6357_0099),
            authority_generation: auth,
            actor_ref: None,
            project_id: Some(PROJ_A),
            aggregate_id: draft_id,
            expected_revision: val_rcpt.new_revision,
            command_type: String::from("PublishSkillVersion"),
            payload: json!({
                "draft_id": draft_id.to_string(),
                "discovery_receipt_id": receipts.valid
            })
            .as_object()
            .cloned()
            .expect("obj"),
        })
        .await;
    assert!(
        ok.is_ok(),
        "témoin : PublishSkillVersion avec reçu valide du projet A doit réussir (obtenu: {ok:?})"
    );

    drop(handle);
}
