// SPDX-License-Identifier: Apache-2.0
//! Tests d'intégration IPC pour les supports DTO backend M313 Milestone 1 :
//! - `R2-V1-AUI-0938` (`ReadEvidence` exige `evidence_id`, rejette `digest`)
//! - `R2-V1-AUI-0927` (`SearchAutomations` expose le nom métier `name`)
//! - `R2-V1-AUI-1013` (`ReadSettings` expose `global_budget_limit_micros` & `budget_account`)
//! - `R2-V1-AUI-1030` (`GetOverview` expose `tasks[*].revision`)
//! - `R2-V1-AUI-1149` (`SearchAutomations { status: "draft" }` liste les brouillons `automation_drafts`)

#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::too_many_lines
)]

use std::os::unix::fs::PermissionsExt;

use rusqlite::params;
use serde_json::{Map, Value, json};
use unleash_client::{ClientConfig, ClientError, UnleashClient};
use unleash_daemon::{DaemonConfig, DaemonHandle, DaemonStartOutcome, UnleashDaemon};
use unleash_domain::{
    CommandId, EvidenceId, MissionId, ProjectId, RequestId, Revision, RunId, Sha256Digest, TaskId,
};
use unleash_protocol::dto::core_admin::GetOverviewResponse;
use unleash_protocol::dto::workflows_auto::SearchAutomationsResponse;
use unleash_protocol::{
    ClientKind, CommandEnvelope, ErrorCode, ProtocolVersion, QueryEnvelope, ReceiptState,
};
use unleash_store::{
    PrepareObjectRequest, PublishObjectReferenceRequest, StoreConfig, UnleashStore,
    WriteCriticality,
};
use unleash_testkit::local_test_dir;
use uuid::Uuid;

async fn start_daemon(config: DaemonConfig) -> (DaemonHandle, UnleashClient) {
    let DaemonStartOutcome::Started(daemon) = UnleashDaemon::start(config).await.unwrap() else {
        panic!("daemon attendu démarré");
    };
    let client = UnleashClient::connect(ClientConfig::new(
        daemon.socket_path().to_owned(),
        ClientKind::Cli,
        "m313-dto-support",
    ))
    .await
    .unwrap();
    (daemon, client)
}

fn qry(
    request_id: u128,
    project_id: Option<ProjectId>,
    query_type: &str,
    payload: Value,
) -> QueryEnvelope {
    let payload = match payload {
        Value::Object(map) => map,
        _ => Map::new(),
    };
    QueryEnvelope {
        protocol_version: ProtocolVersion,
        request_id: RequestId::from_u128(request_id),
        query_type: query_type.to_owned(),
        project_id,
        payload,
    }
}

#[tokio::test]
async fn test_m313_dto_support_overview_revision_budget_read_evidence_and_automations()
-> Result<(), Box<dyn std::error::Error>> {
    let data = local_test_dir("m313-dto-support-data")?;
    let rdv = local_test_dir("m313-dto-support-rdv")?;
    std::fs::set_permissions(rdv.path(), std::fs::Permissions::from_mode(0o700))?;
    let cfg = DaemonConfig {
        data_root: Some(data.path().to_path_buf()),
        rendezvous_dir: Some(rdv.path().to_path_buf()),
        ..DaemonConfig::default()
    };

    let (daemon, mut client) = start_daemon(cfg.clone()).await;
    let auth = client.hello().authority_generation;
    let project_id = ProjectId::from_u128(0x3130_0001);

    // 1. Créer un projet
    let create_proj = CommandEnvelope {
        protocol_version: ProtocolVersion,
        request_id: RequestId::from_u128(0x3130_0010),
        command_id: CommandId::from_u128(0x3130_0010),
        authority_generation: auth,
        actor_ref: None,
        project_id: Some(project_id),
        aggregate_id: project_id.as_uuid(),
        expected_revision: Revision::INITIAL,
        command_type: "CreateProject".to_owned(),
        payload: serde_json::from_value(json!({ "name": "Projet M313", "weight": 1 }))?,
    };
    assert_eq!(
        client.send_command(&create_proj).await?.state,
        ReceiptState::Completed
    );

    // 2. R2-V1-AUI-0938 : ReadEvidence refuse `{ digest: ... }` (deny_unknown_fields) et exige `evidence_id`.
    let bad_ev = client
        .query(&qry(
            0x3130_0020,
            Some(project_id),
            "ReadEvidence",
            json!({ "digest": "sha256:0000" }),
        ))
        .await;
    assert!(
        matches!(bad_ev, Err(ClientError::Remote(ref e)) if e.code == ErrorCode::InvalidArgument),
        "ReadEvidence avec `digest` doit être rejeté : {bad_ev:?}"
    );
    let missing_ev = client
        .query(&qry(
            0x3130_0021,
            Some(project_id),
            "ReadEvidence",
            json!({ "evidence_id": EvidenceId::from_u128(0x3130_9999) }),
        ))
        .await;
    assert!(
        matches!(missing_ev, Err(ClientError::Remote(ref e)) if e.code == ErrorCode::NotFoundOrHidden),
        "ReadEvidence avec `evidence_id` valide mais absent doit rendre NotFoundOrHidden : {missing_ev:?}"
    );

    // 3. R2-V1-AUI-1013 : SetSettings budget_account puis ReadSettings relit global_budget_limit_micros.
    let set_budget = CommandEnvelope {
        protocol_version: ProtocolVersion,
        request_id: RequestId::from_u128(0x3130_0030),
        command_id: CommandId::from_u128(0x3130_0030),
        authority_generation: auth,
        actor_ref: None,
        project_id: None,
        aggregate_id: auth.as_uuid(),
        expected_revision: Revision::INITIAL,
        command_type: "SetSettings".to_owned(),
        payload: serde_json::from_value(json!({
            "scope_kind": "user",
            "scope_id": "default",
            "patch": {
                "budget_account": {
                    "scope_type": "global",
                    "scope_id": "global",
                    "currency": "USD",
                    "limit_micros": 42_000_000_u64
                }
            }
        }))?,
    };
    let budget_rcpt = client.send_command(&set_budget).await?;
    assert!(
        matches!(
            budget_rcpt.state,
            ReceiptState::Accepted | ReceiptState::Completed
        ),
        "SetSettings receipt state={:?}",
        budget_rcpt.state
    );
    let read_settings = client
        .query(&qry(
            0x3130_0031,
            None,
            "ReadSettings",
            json!({ "scope_kind": "user", "scope_id": "default" }),
        ))
        .await?
        .result;
    assert_eq!(
        read_settings.get("global_budget_limit_micros"),
        Some(&json!(42_000_000_u64))
    );
    assert_eq!(
        read_settings.pointer("/budget_account/limit_micros"),
        Some(&json!(42_000_000_u64))
    );

    drop(client);
    daemon.shutdown_graceful("seed sql m313").await?;
    drop(daemon);

    // 4. Semer en base :
    // - une mission + workflow_version + workflow_run + task (révision 7) pour R2-V1-AUI-1030
    // - une automatisation publiée avec nom métier en CAS pour R2-V1-AUI-0927
    // - un brouillon d'automatisation dans `automation_drafts` avec nom métier pour R2-V1-AUI-1149
    let data_path = data.path().to_path_buf();
    let task_id = TaskId::from_u128(0x3130_0401);
    let draft_id = Uuid::from_u128(0x3130_0501).to_string();
    let draft_id_seed = draft_id.clone();
    tokio::task::spawn_blocking(move || -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
        let store = UnleashStore::open(StoreConfig::new(&data_path))?;
        let auth_gen = store.active_authority_generation()?;
        let pub_json = br#"{"name":"R\u00e9conciliation factures ERP","workflow_id":"auto.erp.reconcile"}"#;
        let pub_hash = Sha256Digest::from_bytes(pub_json);
        let pub_prep = store.prepare_object(PrepareObjectRequest {
            object_hash: pub_hash,
            byte_length: u64::try_from(pub_json.len())?,
            media_type: "application/json".to_owned(),
            owner_kind: "automation_version".to_owned(),
            owner_id: "av-m313-1".to_owned(),
        })?;
        store.write_prepared_object_bytes(&pub_prep, pub_json)?;
        store.publish_owned_object_reference(PublishObjectReferenceRequest {
            pin_id: pub_prep.pin_id,
            object_hash: pub_prep.object_hash,
            object_generation: pub_prep.object_generation,
            owner_kind: "automation_version".to_owned(),
            owner_id: "av-m313-1".to_owned(),
            source_field: "content_hash".to_owned(),
        })?;

        let draft_json = br#"{"name":"Brouillon paie mensuelle","workflow_id":"auto.payroll.draft"}"#;
        let draft_hash = Sha256Digest::from_bytes(draft_json);
        let draft_prep = store.prepare_object(PrepareObjectRequest {
            object_hash: draft_hash,
            byte_length: u64::try_from(draft_json.len())?,
            media_type: "application/json".to_owned(),
            owner_kind: "automation_draft".to_owned(),
            owner_id: draft_id_seed.clone(),
        })?;
        store.write_prepared_object_bytes(&draft_prep, draft_json)?;
        store.publish_owned_object_reference(PublishObjectReferenceRequest {
            pin_id: draft_prep.pin_id,
            object_hash: draft_prep.object_hash,
            object_generation: draft_prep.object_generation,
            owner_kind: "automation_draft".to_owned(),
            owner_id: draft_id_seed.clone(),
            source_field: "content_hash".to_owned(),
        })?;

        let mission_id = MissionId::from_u128(0x3130_0402);
        let run_id = RunId::from_u128(0x3130_0403);
        let wf_hash = Sha256Digest::from_bytes(b"wf-m313");
        let disc_hash = Sha256Digest::from_bytes(b"disc-m313");
        store.register_principal("p-m313", "user", "user:m313")?;
        store.register_workflow_version("wf.m313:1", "published", wf_hash)?;
        store.execute_in_writer_tx(WriteCriticality::Normal, move |tx, now| {
            let ts = now.as_i64();
            tx.execute(
                "INSERT INTO missions(mission_id, project_id, owner_kind, owner_user_id, completion_policy, state, revision)
                 VALUES(?1, ?2, 'user', 'p-m313', 'mechanical', 'active', 1)",
                params![mission_id.to_string(), project_id.to_string()],
            )?;
            tx.execute(
                "INSERT INTO workflow_runs(run_id, mission_id, workflow_version_id, selection_reason, effective_bundle_hash, state, revision, started_at_ms)
                 VALUES(?1, ?2, 'wf.m313:1', 'm313', ?3, 'running', 1, ?4)",
                params![run_id.to_string(), mission_id.to_string(), wf_hash.as_prefixed_str(), ts],
            )?;
            tx.execute(
                "INSERT INTO tasks(task_id, mission_id, run_id, contract_version_id, scope_id, scope_revision, state, revision)
                 VALUES(?1, ?2, ?3, 'contract.m313@1', 'scope-a', 1, 'ready', 7)",
                params![task_id.to_string(), mission_id.to_string(), run_id.to_string()],
            )?;
            tx.execute(
                "INSERT INTO discovery_receipts(discovery_receipt_id, authority_generation, decision, content_hash, created_at_ms)
                 VALUES('disc-m313', ?1, 'create', ?2, ?3)",
                params![auth_gen.to_string(), disc_hash.as_prefixed_str(), ts],
            )?;
            tx.execute(
                "INSERT INTO evaluation_reports(evaluation_report_id, subject_kind, subject_id, required_checks, judge_policy, result, content_hash, created_at_ms)
                 VALUES('eval-m313', 'automation', 'auto.erp.reconcile', '[]', 'deterministic.v1', 'pass', ?1, ?2)",
                params![disc_hash.as_prefixed_str(), ts],
            )?;
            tx.execute(
                "INSERT INTO registry_entries(entry_kind, scope_kind, scope_owner_key, entry_id, state, revision)
                 VALUES('automation', 'project', ?1, 'auto.erp.reconcile', 'published', 1)",
                params![project_id.to_string()],
            )?;
            tx.execute(
                "INSERT INTO registry_versions(
                    registry_version_id, entry_kind, scope_kind, scope_owner_key, entry_id,
                    version, schema_version, content_hash, publication_state,
                    author_principal_id, discovery_receipt_id, evaluation_report_id, published_at_ms
                 ) VALUES('rv-m313-1', 'automation', 'project', ?1, 'auto.erp.reconcile', 1, 1, ?2, 'published', 'p-m313', 'disc-m313', 'eval-m313', ?3)",
                params![project_id.to_string(), pub_hash.as_prefixed_str(), ts],
            )?;
            tx.execute(
                "INSERT INTO automation_versions(automation_version_id, registry_version_id, parameter_schema_hash, content_hash)
                 VALUES('av-m313-1', 'rv-m313-1', ?1, ?2)",
                params![disc_hash.as_prefixed_str(), pub_hash.as_prefixed_str()],
            )?;
            tx.execute(
                "INSERT INTO automation_version_modes(
                    automation_version_id, automation_mode, workflow_version_id, model_policy,
                    driver_manifest_hash, contract_manifest_hash
                 ) VALUES('av-m313-1', 'replay', 'wf.m313:1', 'forbidden', ?1, ?1)",
                params![pub_hash.as_prefixed_str()],
            )?;
            tx.execute(
                "INSERT INTO automation_drafts(
                    draft_id, project_id, entry_id, origin_kind, content_hash,
                    supported_modes_json, state, revision, created_by_principal_id,
                    created_at_ms, updated_at_ms
                 ) VALUES(?1, ?2, 'auto.payroll.draft', 'manual', ?3, '[\"replay\"]', 'validated', 3, 'p-m313', ?4, ?4)",
                params![draft_id_seed, project_id.to_string(), draft_hash.as_prefixed_str(), ts],
            )?;
            Ok(())
        })?;
        store.shutdown()?;
        Ok(())
    })
    .await?
    .map_err(|e| -> Box<dyn std::error::Error> { e })?;

    // 5. Redémarrer le daemon et vérifier AUI-1030, AUI-0927, AUI-1149 !
    let (daemon, mut client) = start_daemon(cfg).await;

    // R2-V1-AUI-1030 : GetOverview expose `tasks[*].revision == Some(7)`.
    let overview_raw = client
        .query(&qry(
            0x3130_0601,
            Some(project_id),
            "GetOverview",
            json!({}),
        ))
        .await?
        .result;
    let overview: GetOverviewResponse = serde_json::from_value(overview_raw)?;
    let found_task = overview
        .tasks
        .iter()
        .find(|t| t.task_id == task_id.to_string())
        .expect("seeded task in GetOverview");
    assert_eq!(found_task.revision, Some(7));

    // R2-V1-AUI-0927 : SearchAutomations expose `name: Some("Réconciliation factures ERP")`.
    let published_raw = client
        .query(&qry(
            0x3130_0602,
            Some(project_id),
            "SearchAutomations",
            json!({ "status": "published" }),
        ))
        .await?
        .result;
    let published: SearchAutomationsResponse = serde_json::from_value(published_raw)?;
    assert_eq!(published.items.len(), 1);
    let pub_item = published
        .items
        .first()
        .expect("published automation item expected");
    assert_eq!(pub_item.automation_id, "auto.erp.reconcile");
    assert_eq!(
        pub_item.name.as_deref(),
        Some("Réconciliation factures ERP")
    );

    // R2-V1-AUI-1149 : SearchAutomations { status: "draft" } liste les brouillons `automation_drafts`.
    let drafts_raw = client
        .query(&qry(
            0x3130_0603,
            Some(project_id),
            "SearchAutomations",
            json!({ "status": "draft", "query": "paie" }),
        ))
        .await?
        .result;
    let drafts: SearchAutomationsResponse = serde_json::from_value(drafts_raw)?;
    assert_eq!(drafts.items.len(), 1);
    let draft_item = drafts
        .items
        .first()
        .expect("draft automation item expected");
    assert_eq!(draft_item.draft_id.as_deref(), Some(draft_id.as_str()));
    assert_eq!(draft_item.automation_id, "auto.payroll.draft");
    assert_eq!(draft_item.name.as_deref(), Some("Brouillon paie mensuelle"));
    assert_eq!(draft_item.revision, Some(3));
    assert_eq!(draft_item.status, "validated");

    drop(client);
    daemon
        .shutdown_graceful("m313 dto support verified")
        .await?;
    Ok(())
}
