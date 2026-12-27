// SPDX-License-Identifier: Apache-2.0
//! CLDB-625 : un sujet déjà suspendu dans un premier projet (ou suspendu puis repris globalement)
//! doit pouvoir être suspendu/révoqué dans un second projet, tout en continuant de masquer les
//! entités (ex. agents) appartenant à un autre projet.

#![expect(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    reason = "Tests d'intégration IPC CLDB-625 sur UnleashDaemon"
)]

use std::os::unix::fs::PermissionsExt as _;

use rusqlite::params;
use serde_json::{Map, Value, json};
use unleash_client::{ClientConfig, ClientError, UnleashClient};
use unleash_daemon::{DaemonConfig, DaemonStartOutcome, UnleashDaemon};
use unleash_domain::{ActorId, AgentId, CommandId, ProjectId, RequestId, Revision};
use unleash_protocol::{
    ClientKind, CommandEnvelope, ErrorCode, EventCausationKind, ProtocolVersion, ReceiptState,
    Sensitivity,
};
use unleash_store::{
    AggregateKind, CommandMutation, CommitCommandRequest, EventAppendSpec, StoreConfig,
    UnleashStore, WriteCriticality,
};
use uuid::Uuid;

const PROJECT_A: ProjectId = ProjectId::from_u128(0x6250_0001);
const PROJECT_B: ProjectId = ProjectId::from_u128(0x6250_0002);
const AGENT_A: AgentId = AgentId::from_u128(0x6250_a001);
const AGENT_B: AgentId = AgentId::from_u128(0x6250_b002);

fn seed_projects_and_agents(data_path: &std::path::Path) {
    let store = UnleashStore::open(StoreConfig::new(data_path)).expect("open store");
    let authority = store.active_authority_generation().expect("authority");
    let actor = ActorId::new(format!("uid:{}", store.config().owner_uid)).expect("actor");
    for (idx, (pid, name)) in [(PROJECT_A, "Projet A"), (PROJECT_B, "Projet B")]
        .into_iter()
        .enumerate()
    {
        let cid = 0x6251_0000 + u128::try_from(idx).expect("u128") + 1;
        let mut ev_payload = Map::new();
        ev_payload.insert(String::from("name"), Value::String(name.to_owned()));
        ev_payload.insert(String::from("weight"), Value::from(1));
        store
            .commit_command(CommitCommandRequest {
                actor_id: actor.clone(),
                envelope: CommandEnvelope {
                    protocol_version: ProtocolVersion,
                    request_id: RequestId::from_u128(cid),
                    command_id: CommandId::from_u128(cid),
                    authority_generation: authority,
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
    }

    store
        .execute_in_writer_tx(WriteCriticality::Normal, |tx, _| {
            tx.execute(
                "INSERT INTO agents(agent_id, level, project_id, state, revision)
                 VALUES(?1, 'N+1', ?2, 'active', 1), (?3, 'N+1', ?4, 'active', 1)",
                params![
                    AGENT_A.to_string(),
                    PROJECT_A.to_string(),
                    AGENT_B.to_string(),
                    PROJECT_B.to_string(),
                ],
            )?;
            Ok(())
        })
        .expect("seed agents");
}

fn cmd(
    id: u128,
    auth: unleash_domain::AuthorityGeneration,
    cmd_type: &str,
    project_id: Option<ProjectId>,
    aggregate_id: Uuid,
    expected_revision: Revision,
    payload: Value,
) -> CommandEnvelope {
    CommandEnvelope {
        protocol_version: ProtocolVersion,
        request_id: RequestId::from_u128(id),
        command_id: CommandId::from_u128(id),
        authority_generation: auth,
        actor_ref: None,
        project_id,
        aggregate_id,
        expected_revision,
        command_type: cmd_type.to_owned(),
        payload: payload.as_object().cloned().expect("object payload"),
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn cldb_625_sujet_suspendu_peut_etre_suspendu_dans_un_second_projet() {
    let rdv = tempfile::Builder::new()
        .prefix("u")
        .rand_bytes(3)
        .tempdir()
        .expect("rdv");
    std::fs::set_permissions(rdv.path(), std::fs::Permissions::from_mode(0o700)).expect("chmod");
    let data = tempfile::tempdir().expect("data");
    let data_path = data.path().to_path_buf();
    tokio::task::spawn_blocking(move || seed_projects_and_agents(&data_path))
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
        "cldb-625",
    ))
    .await
    .expect("connect");
    let auth = client.hello().authority_generation;

    // 1. Suspendre un acteur dans le projet A, puis le suspendre aussi dans le projet B.
    let susp_a = cmd(
        0x6252_0001,
        auth,
        "SuspendSubject",
        Some(PROJECT_A),
        Uuid::from_u128(0x6253_0001),
        Revision::INITIAL,
        json!({
            "subject_kind": "actor",
            "subject_id": "user:operateur-multiscopes",
            "scope_kind": "project",
            "scope_id": PROJECT_A.to_string(),
            "reason": "incident projet A"
        }),
    );
    let r_a = client
        .send_command(&susp_a)
        .await
        .expect("suspension projet A doit réussir");
    assert_eq!(r_a.state, ReceiptState::Completed);

    let susp_b = cmd(
        0x6252_0002,
        auth,
        "SuspendSubject",
        Some(PROJECT_B),
        Uuid::from_u128(0x6253_0002),
        Revision::INITIAL,
        json!({
            "subject_kind": "actor",
            "subject_id": "user:operateur-multiscopes",
            "scope_kind": "project",
            "scope_id": PROJECT_B.to_string(),
            "reason": "incident projet B"
        }),
    );
    let r_b = client.send_command(&susp_b).await;
    assert!(
        r_b.is_ok(),
        "CLDB-625 : un sujet déjà suspendu dans le projet A doit pouvoir être suspendu dans le projet B (obtenu: {r_b:?})"
    );

    // 2. Suspendre puis reprendre un agent globalement, puis le suspendre dans son propre projet A.
    let glob_agg = Uuid::from_u128(0x6253_0003);
    let susp_glob = cmd(
        0x6252_0003,
        auth,
        "SuspendSubject",
        None,
        glob_agg,
        Revision::INITIAL,
        json!({
            "subject_kind": "agent",
            "subject_id": AGENT_A.to_string(),
            "scope_kind": "global",
            "scope_id": "global",
            "reason": "pause globale"
        }),
    );
    client
        .send_command(&susp_glob)
        .await
        .expect("suspension globale agent A");

    let resume_glob = cmd(
        0x6252_0004,
        auth,
        "ResumeSubject",
        None,
        glob_agg,
        Revision::new(1),
        json!({
            "subject_kind": "agent",
            "subject_id": AGENT_A.to_string(),
            "scope_kind": "global",
            "scope_id": "global",
            "reason": "reprise globale"
        }),
    );
    client
        .send_command(&resume_glob)
        .await
        .expect("reprise globale agent A");

    let susp_agent_proj = cmd(
        0x6252_0005,
        auth,
        "SuspendSubject",
        Some(PROJECT_A),
        Uuid::from_u128(0x6253_0004),
        Revision::INITIAL,
        json!({
            "subject_kind": "agent",
            "subject_id": AGENT_A.to_string(),
            "scope_kind": "project",
            "scope_id": PROJECT_A.to_string(),
            "reason": "suspension locale apres reprise globale"
        }),
    );
    let r_ag = client.send_command(&susp_agent_proj).await;
    assert!(
        r_ag.is_ok(),
        "CLDB-625 : un agent ayant eu une suspension globale doit pouvoir être suspendu dans son projet (obtenu: {r_ag:?})"
    );

    // 3. Témoin : un agent appartenant au projet B reste masqué si on tente de le suspendre dans le projet A.
    let foreign_agent = cmd(
        0x6252_0006,
        auth,
        "SuspendSubject",
        Some(PROJECT_A),
        Uuid::from_u128(0x6253_0005),
        Revision::INITIAL,
        json!({
            "subject_kind": "agent",
            "subject_id": AGENT_B.to_string(),
            "scope_kind": "project",
            "scope_id": PROJECT_A.to_string(),
            "reason": "tentative inter-projet"
        }),
    );
    let foreign_res = client.send_command(&foreign_agent).await;
    assert!(
        matches!(
            foreign_res,
            Err(ClientError::Remote(ref ipc)) if ipc.code == ErrorCode::NotFoundOrHidden
        ),
        "témoin : un agent d'un autre projet doit rester masqué (obtenu: {foreign_res:?})"
    );

    drop(handle);
}
