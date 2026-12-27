// SPDX-License-Identifier: Apache-2.0
//! CLDB-634 : un message avec recipient_agent_id (quelle que soit la portée : project, mission,
//! n2_visible, direct) ne doit ni être accepté en IPC ni réveiller un agent engagé dans un run
//! d automatisation model_policy=forbidden.

#![expect(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    reason = "Tests de régression CLDB-634 sur SendHumanMessage et consume_pending_manager_wakeups"
)]

use std::os::unix::fs::PermissionsExt as _;

use rusqlite::params;
use serde_json::{Map, Value, json};
use unleash_client::{ClientConfig, ClientError, UnleashClient};
use unleash_daemon::{DaemonConfig, DaemonStartOutcome, UnleashDaemon};
use unleash_domain::{
    ActorId, AgentId, CommandId, MissionId, ProjectId, RequestId, Revision, RunId, Sha256Digest,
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

const PROJ_A: ProjectId = ProjectId::from_u128(0x6340_0001);
const AGENT_FORB: AgentId = AgentId::from_u128(0x6340_0011);
const AGENT_FREE: AgentId = AgentId::from_u128(0x6340_0012);
const MISSION_FORB: MissionId = MissionId::from_u128(0x6340_0021);
const RUN_FORB: RunId = RunId::from_u128(0x6340_0031);

fn seed_forbidden_agent_fixture(data_root: &std::path::Path) {
    let store = UnleashStore::open(StoreConfig::new(data_root)).expect("open store");
    let auth = store.active_authority_generation().expect("auth");
    let actor_str = format!("uid:{}", store.config().owner_uid);
    let actor = ActorId::new(actor_str.clone()).expect("actor");

    let mut ev_payload = Map::new();
    ev_payload.insert(
        String::from("name"),
        Value::String(String::from("Proj 634")),
    );
    ev_payload.insert(String::from("weight"), Value::from(1));
    let committed = store
        .commit_command(CommitCommandRequest {
            actor_id: actor,
            envelope: CommandEnvelope {
                protocol_version: ProtocolVersion,
                request_id: RequestId::from_u128(0x6341_0001),
                command_id: CommandId::from_u128(0x6341_0001),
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
                name: String::from("Proj 634"),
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
    let receipt_id = committed.receipt().receipt_id.to_string();
    let hash = Sha256Digest::from_bytes(b"cldb-634-fixture").as_prefixed_str();

    store
        .execute_in_writer_tx(WriteCriticality::Normal, move |tx, now| {
            let ts = now.as_i64();
            tx.execute(
                "INSERT OR IGNORE INTO principals(principal_id, principal_kind, actor_id, state, created_at_ms)
                 VALUES(?1, 'user', ?1, 'active', ?2)",
                params![actor_str, ts],
            )?;
            for aid in [AGENT_FORB, AGENT_FREE] {
                tx.execute(
                    "INSERT INTO agents(agent_id, level, project_id, state, revision)
                     VALUES(?1, 'N+1', ?2, 'active', 1)",
                    params![aid.to_string(), PROJ_A.to_string()],
                )?;
            }
            tx.execute(
                "INSERT INTO missions(mission_id, project_id, owner_kind, owner_user_id, completion_policy, state, revision)
                 VALUES(?1, ?2, 'user', ?3, 'human', 'active', 1)",
                params![MISSION_FORB.to_string(), PROJ_A.to_string(), actor_str],
            )?;
            tx.execute(
                "INSERT INTO object_records(object_hash, object_generation, relative_path, byte_length, media_type, state, created_at_ms)
                 VALUES(?1, 1, 'cldb634.json', 16, 'application/json', 'live', ?2)",
                params![hash, ts],
            )?;
            let disc = Uuid::from_u128(0x6342_0001).to_string();
            let eval = Uuid::from_u128(0x6342_0002).to_string();
            tx.execute(
                "INSERT INTO discovery_receipts(discovery_receipt_id, authority_generation, decision, content_hash, created_at_ms)
                 VALUES(?1, ?2, 'create', ?3, ?4)",
                params![disc, auth.to_string(), hash, ts],
            )?;
            tx.execute(
                "INSERT INTO evaluation_reports(evaluation_report_id, subject_kind, subject_id, required_checks, judge_policy, result, content_hash, created_at_ms)
                 VALUES(?1, 'automation', 'auto.forb.634', '[]', 'test', 'passed', ?2, ?3)",
                params![eval, hash, ts],
            )?;
            tx.execute(
                "INSERT INTO registry_entries(entry_kind, scope_kind, scope_owner_key, entry_id, state, revision)
                 VALUES('automation', 'global', 'global', 'auto.forb.634', 'active', 1)",
                [],
            )?;
            tx.execute(
                "INSERT INTO registry_versions(registry_version_id, entry_kind, scope_kind, scope_owner_key, entry_id, version, schema_version, content_hash, publication_state, author_principal_id, discovery_receipt_id, evaluation_report_id, published_at_ms)
                 VALUES('automation:global:global:auto.forb.634@1', 'automation', 'global', 'global', 'auto.forb.634', 1, 1, ?1, 'published', ?2, ?3, ?4, ?5)",
                params![hash, actor_str, disc, eval, ts],
            )?;
            tx.execute(
                "INSERT INTO workflow_versions(workflow_version_id, schema_version, visibility, content_hash, created_at_ms)
                 VALUES('wf.634@1', 1, 'published', ?1, ?2)",
                params![hash, ts],
            )?;
            tx.execute(
                "INSERT INTO automation_versions(automation_version_id, registry_version_id, parameter_schema_hash, content_hash)
                 VALUES('auto.634@1', 'automation:global:global:auto.forb.634@1', ?1, ?1)",
                params![hash],
            )?;
            tx.execute(
                "INSERT INTO automation_version_modes(automation_version_id, automation_mode, workflow_version_id, model_policy, driver_manifest_hash, contract_manifest_hash)
                 VALUES('auto.634@1', 'replay', 'wf.634@1', 'forbidden', ?1, ?1)",
                params![hash],
            )?;
            tx.execute(
                "INSERT INTO workflow_runs(run_id, mission_id, workflow_version_id, purpose, selection_reason, effective_bundle_hash, state, revision, started_at_ms)
                 VALUES(?1, ?2, 'wf.634@1', 'operational', 'cldb-634', ?3, 'running', 1, ?4)",
                params![RUN_FORB.to_string(), MISSION_FORB.to_string(), hash, ts],
            )?;
            tx.execute(
                "INSERT INTO mission_assignments(assignment_id, mission_id, agent_id, role_version_id, scope_id, scope_revision, assignment_epoch, state, revision)
                 VALUES(?1, ?2, ?3, 'role.leader@1', 'scope.m1', 0, 0, 'active', 1)",
                params![Uuid::from_u128(0x6342_0003).to_string(), MISSION_FORB.to_string(), AGENT_FORB.to_string()],
            )?;
            tx.execute(
                "INSERT INTO source_bindings(source_binding_id, project_id, kind, target_ref, state, revision, created_at_ms)
                 VALUES('sb-634', ?1, 'csv', 'file:in.csv', 'active', 1, ?2)",
                params![PROJ_A.to_string(), ts],
            )?;
            tx.execute(
                "INSERT INTO automation_data_revisions(data_revision_id, source_binding_id, schema_hash, parser_profile_hash, content_hash, row_count, validation_receipt_id, created_at_ms)
                 VALUES('dr-634', 'sb-634', ?1, ?1, ?1, 1, ?2, ?3)",
                params![hash, receipt_id, ts],
            )?;
            tx.execute(
                "INSERT INTO automation_runs(run_id, automation_version_id, data_revision_id, automation_mode, model_policy, driver_manifest_hash)
                 VALUES(?1, 'auto.634@1', 'dr-634', 'replay', 'forbidden', ?2)",
                params![RUN_FORB.to_string(), hash],
            )?;
            Ok(())
        })
        .expect("seed forbidden run");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn cldb_634_ipc_refuse_toutes_audiences_vers_agent_sous_run_forbidden() {
    let rdv = tempfile::Builder::new()
        .prefix("u")
        .rand_bytes(3)
        .tempdir()
        .expect("rdv");
    std::fs::set_permissions(rdv.path(), std::fs::Permissions::from_mode(0o700)).expect("chmod");
    let data = tempfile::tempdir().expect("data");
    let dp = data.path().to_path_buf();
    tokio::task::spawn_blocking(move || seed_forbidden_agent_fixture(&dp))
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
        "cldb-634-ipc",
    ))
    .await
    .expect("connect");
    let auth = client.hello().authority_generation;

    for (idx, audience) in ["direct", "n2_visible", "project", "mission"]
        .iter()
        .enumerate()
    {
        let cmd = CommandEnvelope {
            protocol_version: ProtocolVersion,
            request_id: RequestId::from_u128(0x6343_0001 + idx as u128),
            command_id: CommandId::from_u128(0x6343_0001 + idx as u128),
            authority_generation: auth,
            actor_ref: None,
            project_id: Some(PROJ_A),
            aggregate_id: Uuid::from_u128(0x6344_0001 + idx as u128),
            expected_revision: Revision::INITIAL,
            command_type: String::from("SendHumanMessage"),
            payload: json!({
                "recipient_agent_id": AGENT_FORB,
                "audience": audience,
                "body": format!("ping {audience}")
            })
            .as_object()
            .cloned()
            .expect("obj"),
        };
        let res = client.send_command(&cmd).await;
        assert!(
            matches!(
                res,
                Err(ClientError::Remote(ref ipc))
                    if ipc.reason_code == Some(ReasonCode::ModelCallsForbidden)
            ),
            "CLDB-634 : audience '{audience}' avec recipient sous run forbidden doit renvoyer ModelCallsForbidden (obtenu: {res:?})"
        );
    }

    // Témoin : un agent hors run forbidden reste joignable en audience project.
    let witness_cmd = CommandEnvelope {
        protocol_version: ProtocolVersion,
        request_id: RequestId::from_u128(0x6343_0099),
        command_id: CommandId::from_u128(0x6343_0099),
        authority_generation: auth,
        actor_ref: None,
        project_id: Some(PROJ_A),
        aggregate_id: Uuid::from_u128(0x6344_0099),
        expected_revision: Revision::INITIAL,
        command_type: String::from("SendHumanMessage"),
        payload: json!({
            "recipient_agent_id": AGENT_FREE,
            "audience": "project",
            "body": "message témoin autorisé"
        })
        .as_object()
        .cloned()
        .expect("obj"),
    };
    client
        .send_command(&witness_cmd)
        .await
        .expect("témoin : un agent sans run forbidden doit rester joignable");

    drop(handle);
}

#[test]
fn cldb_634_consommateur_reveils_bloque_agent_sous_run_forbidden_sans_mission_id() {
    let data = tempfile::tempdir().expect("data");
    seed_forbidden_agent_fixture(data.path());
    let store = UnleashStore::open(StoreConfig::new(data.path())).expect("open");
    let actor_str = format!("uid:{}", store.config().owner_uid);

    store
        .execute_in_writer_tx(WriteCriticality::Normal, move |tx, now| {
            let ts = now.as_i64();
            tx.execute("UPDATE daemon_state SET mode = 'ready'", [])?;
            let conv_id = Uuid::from_u128(0x6345_0001).to_string();
            tx.execute(
                "INSERT INTO conversations(conversation_id, project_id, mission_id, subject_kind, subject_id, title, participants_json, state, revision, created_at_ms, updated_at_ms)
                 VALUES(?1, ?2, NULL, 'project', ?2, 'conv 634', '[]', 'open', 1, ?3, ?3)",
                params![conv_id, PROJ_A.to_string(), ts],
            )?;
            tx.execute(
                "INSERT INTO conversation_messages(message_id, conversation_id, sender_principal_id, recipient_agent_id, audience, body_text, attachments_json, visible_to_n2, needs_processing, created_at_ms)
                 VALUES(?1, ?2, ?3, ?4, 'project', 'ne pas réveiller', '[]', 1, 1, ?5)",
                params![Uuid::from_u128(0x6345_0002).to_string(), conv_id, actor_str, AGENT_FORB.to_string(), ts],
            )?;
            Ok(())
        })
        .expect("seed pending message");

    let summary = store
        .consume_pending_manager_wakeups()
        .expect("consume wakeups");
    let queued_forb: i64 = store
        .read_snapshot(|conn, _| {
            conn.query_row(
                "SELECT COUNT(*) FROM invocations WHERE agent_id = ?1",
                [AGENT_FORB.to_string()],
                |r| r.get(0),
            )
            .map_err(unleash_store::StoreError::from_rusqlite)
        })
        .expect("count invocations");
    assert_eq!(
        queued_forb, 0,
        "CLDB-634 : aucune invocation de réveil ne doit être créée pour un agent sous run forbidden sans mission_id (summary={summary:?})"
    );
}
