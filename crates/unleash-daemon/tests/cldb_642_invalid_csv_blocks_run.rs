// SPDX-License-Identifier: Apache-2.0
//! CLDB-642 : ValidateAutomationData en echec doit persister un rapport invalid et CreateRun
//! doit refuser toute revision de donnees dont le rapport de validation est en echec ou cible
//! une autre version/mode d automatisation.

#![expect(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    reason = "Tests de regression CLDB-642 sur ValidateAutomationData et CreateRun"
)]

use std::os::unix::fs::PermissionsExt as _;

use serde_json::{Map, Value, json};
use unleash_client::{ClientConfig, ClientError, CommandCorrelationQueue, UnleashClient};
use unleash_daemon::{DaemonConfig, DaemonStartOutcome, UnleashDaemon};
use unleash_domain::{CommandId, MissionId, ProjectId, RequestId, Revision, RunId, Sha256Digest};
use unleash_protocol::dto::AutomationVersionProjection;
use unleash_protocol::{
    ClientKind, CommandEnvelope, ProtocolVersion, QueryEnvelope, ReasonCode, ReceiptState,
};
use uuid::Uuid;

const PROJ_A: ProjectId = ProjectId::from_u128(0x6420_0001);

async fn send_cmd(
    cli: &mut UnleashClient,
    seq: u128,
    proj: Option<ProjectId>,
    agg: Uuid,
    rev: Revision,
    kind: &str,
    payload: Value,
) -> Result<unleash_protocol::CommandReceipt, ClientError> {
    let auth = cli.hello().authority_generation;
    cli.send_command(&CommandEnvelope {
        protocol_version: ProtocolVersion,
        request_id: RequestId::from_u128(0x6421_0000 + seq),
        command_id: CommandId::from_u128(0x6421_0000 + seq),
        authority_generation: auth,
        actor_ref: None,
        project_id: proj,
        aggregate_id: agg,
        expected_revision: rev,
        command_type: kind.to_owned(),
        payload: payload.as_object().cloned().unwrap_or_else(Map::new),
    })
    .await
}

async fn upload_csv(cli: &mut UnleashClient, seq: u128, bytes: &[u8]) -> String {
    let cid = CommandId::from_u128(0x6422_0000 + seq);
    let env = CommandEnvelope {
        protocol_version: ProtocolVersion,
        request_id: RequestId::from_u128(0x6422_0000 + seq),
        command_id: cid,
        authority_generation: cli.hello().authority_generation,
        actor_ref: None,
        project_id: Some(PROJ_A),
        aggregate_id: cid.as_uuid(),
        expected_revision: Revision::INITIAL,
        command_type: String::from("ImportAutomationData"),
        payload: json!({
            "source": {
                "kind": "client_upload",
                "byte_length": bytes.len(),
                "sha256": Sha256Digest::from_bytes(bytes),
            },
            "parser_profile": "rfc4180",
        })
        .as_object()
        .cloned()
        .unwrap(),
    };
    let mut queue = CommandCorrelationQueue::in_memory();
    queue.enqueue(env, 100).unwrap();
    let (_, rcpt) = cli
        .upload_and_submit(
            &mut queue,
            cid,
            RequestId::from_u128(0x6423_0000 + seq),
            bytes,
            101,
        )
        .await
        .expect("upload csv");
    assert_eq!(rcpt.state, ReceiptState::Completed);
    rcpt.result_ref
        .unwrap()
        .strip_prefix("automation-data:")
        .unwrap()
        .to_owned()
}

async fn publish_replay_automation(cli: &mut UnleashClient, dr_id: &str) -> (String, Sha256Digest) {
    let intent = send_cmd(
        cli, 10, Some(PROJ_A), Uuid::from_u128(0x6424_0001), Revision::INITIAL,
        "DeclareWorkIntent",
        json!({"category":"technical_resource","objective":"cldb642","mission_id":null,"constraints":[],"deadline_at":null}),
    ).await.unwrap();
    let disc = send_cmd(
        cli, 11, Some(PROJ_A), Uuid::from_u128(0x6424_0002), Revision::INITIAL,
        "DiscoverResources",
        json!({"intent_id":intent.aggregate_id,"intent_revision":intent.new_revision,
            "resource_kinds":["technical_resource"],"query":"cldb642",
            "scope":{"project_id":PROJ_A,"repo_ids":[],"source_binding_ids":[],"registry_scopes":["project"]},
            "consumer_context_ref":null,"include_unmerged":false,"required_freshness":"current","limit":20}),
    ).await.unwrap();
    let page = cli.query(&QueryEnvelope {
        protocol_version: ProtocolVersion,
        request_id: RequestId::from_u128(0x6424_0010),
        query_type: String::from("GetCommandReceipt"),
        project_id: Some(PROJ_A),
        payload: json!({"command_id":disc.command_id,"result_ref":disc.result_ref.as_deref().unwrap()}).as_object().cloned().unwrap(),
    }).await.unwrap();
    let dec = send_cmd(
        cli, 12, Some(PROJ_A), Uuid::from_u128(0x6424_0003), Revision::INITIAL,
        "RecordDiscoveryDecision",
        json!({"intent_id":intent.aggregate_id,"intent_revision":intent.new_revision,
            "query_ids":[page.result["query_id"].clone()],"purpose":"pre_creation","decision":"create",
            "strategy":"new","candidate_ids":[],"justification":"cldb642","target_resource_id":null,
            "target_version_ref":null,"supersedes_receipt_id":null,"creation_use_id":null,
            "expected_catalog_revision":page.result["catalog_revision"].clone()}),
    ).await.unwrap();
    let draft = Uuid::from_u128(0x6424_0004);
    let content = json!({
        "template_id": "template.replay-rows",
        "parameters": {
            "procedure_id": "fixture.observe-row",
            "procedure_version": 1,
            "data_source": "data/rows.csv",
            "target_scope": "implementation",
            "max_items": 5,
            "batch_size": 1
        }
    })
    .to_string();
    send_cmd(
        cli, 13, Some(PROJ_A), draft, Revision::INITIAL, "CreateAutomationDraft",
        json!({"entry_id":"auto.cldb642","origin_kind":"manual","discovery_receipt_id":dec.result_ref.unwrap(),"supported_modes":["replay"],"content":content}),
    ).await.unwrap();
    let val = send_cmd(
        cli,
        14,
        Some(PROJ_A),
        draft,
        Revision::new(1),
        "ValidateAutomationDraft",
        json!({"draft_id":draft.to_string(),"draft_revision":1}),
    )
    .await
    .unwrap();
    let vr = val
        .result_ref
        .unwrap()
        .strip_prefix("evaluation-report:")
        .unwrap()
        .to_owned();
    let eval = send_cmd(
        cli, 15, Some(PROJ_A), draft, Revision::new(2), "EvaluateAutomationDraft",
        json!({"draft_id":draft.to_string(),"template_id":"template.replay-rows","draft_revision":2,"data_revision_id":dr_id,
            "automation_mode":"replay","model_policy":"forbidden","target":"fixture","target_ref":"fixture://cldb642",
            "dry_run":true,"explicit_real_target_confirmed":false,"oracles":["schema","bounds","dry_run","data_revision"],"budget_micros":0,"seed":1}),
    ).await.unwrap();
    let ev = eval
        .result_ref
        .unwrap()
        .strip_prefix("automation-evaluation:")
        .unwrap()
        .to_owned();
    let publ = send_cmd(
        cli, 16, Some(PROJ_A), draft, Revision::new(2), "PublishAutomationVersion",
        json!({"draft_id":draft.to_string(),"draft_revision":2,"validation_report_id":vr,"evaluation_id":ev,"expected_previous_version":0,"release_notes":"cldb642"}),
    ).await.unwrap();
    let av = publ
        .result_ref
        .unwrap()
        .strip_prefix("automation-version:")
        .unwrap()
        .to_owned();
    let v: AutomationVersionProjection = serde_json::from_value(
        cli.query(&QueryEnvelope {
            protocol_version: ProtocolVersion,
            request_id: RequestId::from_u128(0x6424_0011),
            query_type: String::from("GetAutomationVersion"),
            project_id: Some(PROJ_A),
            payload: json!({"automation_version_id": av})
                .as_object()
                .cloned()
                .unwrap(),
        })
        .await
        .unwrap()
        .result,
    )
    .unwrap();
    (av, v.content_hash)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn cldb_642_csv_invalide_persiste_echec_et_bloque_create_run() {
    let rdv = tempfile::Builder::new()
        .prefix("u")
        .rand_bytes(3)
        .tempdir()
        .expect("rdv");
    std::fs::set_permissions(rdv.path(), std::fs::Permissions::from_mode(0o700)).expect("chmod");
    let data = tempfile::tempdir().expect("data");

    let cfg = DaemonConfig {
        data_root: Some(data.path().to_path_buf()),
        rendezvous_dir: Some(rdv.path().to_path_buf()),
        ..DaemonConfig::default()
    };
    let DaemonStartOutcome::Started(handle) = UnleashDaemon::start(cfg).await.expect("start")
    else {
        panic!("daemon attendu demarre");
    };
    let mut cli = UnleashClient::connect(ClientConfig::new(
        handle.socket_path().to_path_buf(),
        ClientKind::Cli,
        "cldb-642",
    ))
    .await
    .expect("connect");

    send_cmd(
        &mut cli,
        1,
        Some(PROJ_A),
        PROJ_A.as_uuid(),
        Revision::INITIAL,
        "CreateProject",
        json!({"name": "Proj 642", "weight": 1}),
    )
    .await
    .expect("CreateProject");

    let good_dr = upload_csv(
        &mut cli,
        1,
        b"id,amount
r1,100
r2,200
",
    )
    .await;
    let (av, av_digest) = publish_replay_automation(&mut cli, &good_dr).await;
    let bad_dr = upload_csv(
        &mut cli,
        2,
        b"id,amount
r1,100
r2,abc
",
    )
    .await;

    let params = json!({"join_key": "id", "amount_columns": ["amount"]});
    send_cmd(
        &mut cli, 20, Some(PROJ_A), Uuid::from_u128(0x6425_0001), Revision::INITIAL,
        "ValidateAutomationData",
        json!({"data_revision_id": good_dr, "automation_version_id": av, "automation_mode": "replay", "parameters": params}),
    ).await.expect("temoin : ValidateAutomationData bon CSV");

    let bad_val = send_cmd(
        &mut cli, 21, Some(PROJ_A), Uuid::from_u128(0x6425_0002), Revision::INITIAL,
        "ValidateAutomationData",
        json!({"data_revision_id": bad_dr, "automation_version_id": av, "automation_mode": "replay", "parameters": params}),
    ).await;
    assert!(
        matches!(
            bad_val,
            Err(ClientError::Remote(ref ipc)) if ipc.reason_code == Some(ReasonCode::AutomationInputInvalid)
        ),
        "ValidateAutomationData sur montant non numerique doit echouer en AutomationInputInvalid (obtenu: {bad_val:?})"
    );

    let mission = MissionId::from_u128(0x6426_0001);
    let m_rcpt = send_cmd(
        &mut cli, 30, Some(PROJ_A), mission.as_uuid(), Revision::INITIAL,
        "AssignMission",
        json!({"completion_policy": "mechanical", "scopes": {"implementation": {"kind": "project", "revision": 1}}}),
    ).await.expect("AssignMission");
    let scope_ref = m_rcpt
        .result_ref
        .unwrap()
        .strip_prefix("mission-scope:")
        .unwrap()
        .to_owned();

    // 1. CreateRun sur la revision CSV refusee doit etre bloque en ContractRejected.
    let bad_run = RunId::from_u128(0x6427_0001);
    let bad_create = send_cmd(
        &mut cli, 31, Some(PROJ_A), bad_run.as_uuid(), Revision::INITIAL,
        "CreateRun",
        json!({
            "mission_id": mission,
            "scope_ref": scope_ref,
            "source": {"kind":"automation_version","id":av,"version":1,"digest":av_digest,"automation_mode":"replay","data_revision_ref":bad_dr},
            "purpose": "operational",
            "selection_reason": "cldb-642 bad"
        }),
    ).await;
    assert!(
        matches!(
            bad_create,
            Err(ClientError::Remote(ref ipc)) if ipc.reason_code == Some(ReasonCode::ContractRejected)
        ),
        "CLDB-642 : CreateRun sur une revision CSV invalidee doit etre refuse en ContractRejected (obtenu: {bad_create:?})"
    );

    // 2. Temoin : CreateRun sur la revision validee reste accepte.
    let good_run = RunId::from_u128(0x6427_0002);
    let good_create = send_cmd(
        &mut cli, 32, Some(PROJ_A), good_run.as_uuid(), Revision::INITIAL,
        "CreateRun",
        json!({
            "mission_id": mission,
            "scope_ref": scope_ref,
            "source": {"kind":"automation_version","id":av,"version":1,"digest":av_digest,"automation_mode":"replay","data_revision_ref":good_dr},
            "purpose": "operational",
            "selection_reason": "cldb-642 good"
        }),
    ).await;
    assert!(
        good_create.is_ok(),
        "temoin : CreateRun sur une revision validee doit reussir (obtenu: {good_create:?})"
    );

    drop(cli);
    let _ = handle.shutdown_graceful("cldb-642-done").await;
    drop(handle);
}

async fn upload_csv_profile(
    cli: &mut UnleashClient,
    seq: u128,
    bytes: &[u8],
    profile: &str,
) -> String {
    let cid = CommandId::from_u128(0x6428_0000 + seq);
    let env = CommandEnvelope {
        protocol_version: ProtocolVersion,
        request_id: RequestId::from_u128(0x6428_0000 + seq),
        command_id: cid,
        authority_generation: cli.hello().authority_generation,
        actor_ref: None,
        project_id: Some(PROJ_A),
        aggregate_id: cid.as_uuid(),
        expected_revision: Revision::INITIAL,
        command_type: String::from("ImportAutomationData"),
        payload: json!({
            "source": {
                "kind": "client_upload",
                "byte_length": bytes.len(),
                "sha256": Sha256Digest::from_bytes(bytes),
            },
            "parser_profile": profile,
        })
        .as_object()
        .cloned()
        .unwrap(),
    };
    let mut queue = CommandCorrelationQueue::in_memory();
    queue.enqueue(env, 100).unwrap();
    let (_, rcpt) = cli
        .upload_and_submit(
            &mut queue,
            cid,
            RequestId::from_u128(0x6429_0000 + seq),
            bytes,
            101,
        )
        .await
        .expect("upload csv");
    assert_eq!(rcpt.state, ReceiptState::Completed);
    rcpt.result_ref
        .unwrap()
        .strip_prefix("automation-data:")
        .unwrap()
        .to_owned()
}

async fn publish_second_replay_automation(
    cli: &mut UnleashClient,
    dr_id: &str,
) -> (String, Sha256Digest) {
    let intent = send_cmd(
        cli, 110, Some(PROJ_A), Uuid::from_u128(0x642a_0001), Revision::INITIAL,
        "DeclareWorkIntent",
        json!({"category":"technical_resource","objective":"cldb642-v2","mission_id":null,"constraints":[],"deadline_at":null}),
    ).await.unwrap();
    let disc = send_cmd(
        cli, 111, Some(PROJ_A), Uuid::from_u128(0x642a_0002), Revision::INITIAL,
        "DiscoverResources",
        json!({"intent_id":intent.aggregate_id,"intent_revision":intent.new_revision,
            "resource_kinds":["technical_resource"],"query":"cldb642-v2",
            "scope":{"project_id":PROJ_A,"repo_ids":[],"source_binding_ids":[],"registry_scopes":["project"]},
            "consumer_context_ref":null,"include_unmerged":false,"required_freshness":"current","limit":20}),
    ).await.unwrap();
    let page = cli.query(&QueryEnvelope {
        protocol_version: ProtocolVersion,
        request_id: RequestId::from_u128(0x642a_0010),
        query_type: String::from("GetCommandReceipt"),
        project_id: Some(PROJ_A),
        payload: json!({"command_id":disc.command_id,"result_ref":disc.result_ref.as_deref().unwrap()}).as_object().cloned().unwrap(),
    }).await.unwrap();
    let dec = send_cmd(
        cli, 112, Some(PROJ_A), Uuid::from_u128(0x642a_0003), Revision::INITIAL,
        "RecordDiscoveryDecision",
        json!({"intent_id":intent.aggregate_id,"intent_revision":intent.new_revision,
            "query_ids":[page.result["query_id"].clone()],"purpose":"pre_creation","decision":"create",
            "strategy":"new","candidate_ids":[],"justification":"cldb642-v2","target_resource_id":null,
            "target_version_ref":null,"supersedes_receipt_id":null,"creation_use_id":null,
            "expected_catalog_revision":page.result["catalog_revision"].clone()}),
    ).await.unwrap();
    let draft = Uuid::from_u128(0x642a_0004);
    let content = json!({
        "template_id": "template.replay-rows",
        "parameters": {
            "procedure_id": "fixture.observe-row",
            "procedure_version": 1,
            "data_source": "data/rows.csv",
            "target_scope": "implementation",
            "max_items": 5,
            "batch_size": 1
        }
    })
    .to_string();
    send_cmd(
        cli, 113, Some(PROJ_A), draft, Revision::INITIAL, "CreateAutomationDraft",
        json!({"entry_id":"auto.cldb642.other","origin_kind":"manual","discovery_receipt_id":dec.result_ref.unwrap(),"supported_modes":["replay"],"content":content}),
    ).await.unwrap();
    let val = send_cmd(
        cli,
        114,
        Some(PROJ_A),
        draft,
        Revision::new(1),
        "ValidateAutomationDraft",
        json!({"draft_id":draft.to_string(),"draft_revision":1}),
    )
    .await
    .unwrap();
    let vr = val
        .result_ref
        .unwrap()
        .strip_prefix("evaluation-report:")
        .unwrap()
        .to_owned();
    let eval = send_cmd(
        cli, 115, Some(PROJ_A), draft, Revision::new(2), "EvaluateAutomationDraft",
        json!({"draft_id":draft.to_string(),"template_id":"template.replay-rows","draft_revision":2,"data_revision_id":dr_id,
            "automation_mode":"replay","model_policy":"forbidden","target":"fixture","target_ref":"fixture://cldb642-v2",
            "dry_run":true,"explicit_real_target_confirmed":false,"oracles":["schema","bounds","dry_run","data_revision"],"budget_micros":0,"seed":2}),
    ).await.unwrap();
    let ev = eval
        .result_ref
        .unwrap()
        .strip_prefix("automation-evaluation:")
        .unwrap()
        .to_owned();
    let publ = send_cmd(
        cli, 116, Some(PROJ_A), draft, Revision::new(2), "PublishAutomationVersion",
        json!({"draft_id":draft.to_string(),"draft_revision":2,"validation_report_id":vr,"evaluation_id":ev,"expected_previous_version":0,"release_notes":"cldb642-v2"}),
    ).await.unwrap();
    let av = publ
        .result_ref
        .unwrap()
        .strip_prefix("automation-version:")
        .unwrap()
        .to_owned();
    let v: AutomationVersionProjection = serde_json::from_value(
        cli.query(&QueryEnvelope {
            protocol_version: ProtocolVersion,
            request_id: RequestId::from_u128(0x642a_0011),
            query_type: String::from("GetAutomationVersion"),
            project_id: Some(PROJ_A),
            payload: json!({"automation_version_id": av})
                .as_object()
                .cloned()
                .unwrap(),
        })
        .await
        .unwrap()
        .result,
    )
    .unwrap();
    (av, v.content_hash)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn cldb_642_reutilisation_autre_version_et_echec_parametres_bloques() {
    let rdv = tempfile::Builder::new()
        .prefix("u")
        .rand_bytes(3)
        .tempdir()
        .expect("rdv");
    std::fs::set_permissions(rdv.path(), std::fs::Permissions::from_mode(0o700)).expect("chmod");
    let data = tempfile::tempdir().expect("data");
    let cfg = DaemonConfig {
        data_root: Some(data.path().to_path_buf()),
        rendezvous_dir: Some(rdv.path().to_path_buf()),
        ..DaemonConfig::default()
    };
    let DaemonStartOutcome::Started(handle) = UnleashDaemon::start(cfg).await.expect("start")
    else {
        panic!("daemon attendu demarre");
    };
    let mut cli = UnleashClient::connect(ClientConfig::new(
        handle.socket_path().to_path_buf(),
        ClientKind::Cli,
        "cldb-642-ext",
    ))
    .await
    .expect("connect");

    send_cmd(
        &mut cli,
        1,
        Some(PROJ_A),
        PROJ_A.as_uuid(),
        Revision::INITIAL,
        "CreateProject",
        json!({"name": "Proj Rel 642", "weight": 1}),
    )
    .await
    .expect("CreateProject");
    let good_dr = upload_csv(&mut cli, 1, b"id,amount\nr1,100\n").await;
    let (av1, av1_digest) = publish_replay_automation(&mut cli, &good_dr).await;
    let (av2, av2_digest) = publish_second_replay_automation(&mut cli, &good_dr).await;

    let params_ok = json!({"join_key": "id", "amount_columns": ["amount"]});
    send_cmd(
        &mut cli, 20, Some(PROJ_A), Uuid::from_u128(0x642b_0001), Revision::INITIAL,
        "ValidateAutomationData",
        json!({"data_revision_id": good_dr, "automation_version_id": av1, "automation_mode": "replay", "parameters": params_ok}),
    ).await.expect("Validate good_dr on av1");

    let mission = MissionId::from_u128(0x642b_0010);
    let m_rcpt = send_cmd(
        &mut cli, 30, Some(PROJ_A), mission.as_uuid(), Revision::INITIAL,
        "AssignMission",
        json!({"completion_policy": "mechanical", "scopes": {"implementation": {"kind": "project", "revision": 1}}}),
    ).await.expect("AssignMission");
    let scope_ref = m_rcpt
        .result_ref
        .unwrap()
        .strip_prefix("mission-scope:")
        .unwrap()
        .to_owned();

    // Reutiliser good_dr (valide pour av1) sur av2 -> ContractRejected.
    let cross_run = RunId::from_u128(0x642b_0020);
    let cross_res = send_cmd(
        &mut cli, 31, Some(PROJ_A), cross_run.as_uuid(), Revision::INITIAL,
        "CreateRun",
        json!({
            "mission_id": mission,
            "scope_ref": scope_ref,
            "source": {"kind":"automation_version","id":av2,"version":1,"digest":av2_digest,"automation_mode":"replay","data_revision_ref":good_dr},
            "purpose": "operational",
            "selection_reason": "cldb-642 cross-version"
        }),
    ).await;
    assert!(
        matches!(cross_res, Err(ClientError::Remote(ref ipc)) if ipc.reason_code == Some(ReasonCode::ContractRejected)),
        "CLDB-642 : rapport valide pour av1 doit etre refuse pour av2 ({cross_res:?})"
    );

    // Echec validation sur divergence de separateur bloque CreateRun, puis revalidation avec bon separateur debloque CreateRun.
    let semi_dr = upload_csv_profile(&mut cli, 5, b"id;amount\nr1;100\n", "csv_semicolon").await;
    let fail_val = send_cmd(
        &mut cli, 32, Some(PROJ_A), Uuid::from_u128(0x642b_0030), Revision::INITIAL,
        "ValidateAutomationData",
        json!({"data_revision_id": semi_dr, "automation_version_id": av1, "automation_mode": "replay", "parameters": {"separator": "comma", "amount_columns": ["amount"]}}),
    ).await;
    assert!(
        matches!(fail_val, Err(ClientError::Remote(ref ipc)) if ipc.reason_code == Some(ReasonCode::AutomationInputInvalid))
    );

    let blocked_run = RunId::from_u128(0x642b_0031);
    let blocked_res = send_cmd(
        &mut cli, 33, Some(PROJ_A), blocked_run.as_uuid(), Revision::INITIAL,
        "CreateRun",
        json!({
            "mission_id": mission,
            "scope_ref": scope_ref,
            "source": {"kind":"automation_version","id":av1,"version":1,"digest":av1_digest,"automation_mode":"replay","data_revision_ref":semi_dr},
            "purpose": "operational",
            "selection_reason": "cldb-642 after failed param val"
        }),
    ).await;
    assert!(
        matches!(blocked_res, Err(ClientError::Remote(ref ipc)) if ipc.reason_code == Some(ReasonCode::ContractRejected)),
        "CLDB-642 : echec de validation sur separateur doit bloquer CreateRun ({blocked_res:?})"
    );

    send_cmd(
        &mut cli, 34, Some(PROJ_A), Uuid::from_u128(0x642b_0032), Revision::INITIAL,
        "ValidateAutomationData",
        json!({"data_revision_id": semi_dr, "automation_version_id": av1, "automation_mode": "replay", "parameters": {"separator": "semicolon", "join_key": "id", "amount_columns": ["amount"]}}),
    ).await.expect("revalidation reussie");

    let ok_run = RunId::from_u128(0x642b_0033);
    let ok_res = send_cmd(
        &mut cli, 35, Some(PROJ_A), ok_run.as_uuid(), Revision::INITIAL,
        "CreateRun",
        json!({
            "mission_id": mission,
            "scope_ref": scope_ref,
            "source": {"kind":"automation_version","id":av1,"version":1,"digest":av1_digest,"automation_mode":"replay","data_revision_ref":semi_dr},
            "purpose": "operational",
            "selection_reason": "cldb-642 after reval"
        }),
    ).await;
    assert!(
        ok_res.is_ok(),
        "CLDB-642 : revalidation reussie doit debloquer CreateRun ({ok_res:?})"
    );

    drop(cli);
    let _ = handle.shutdown_graceful("cldb-642-ext-done").await;
}
