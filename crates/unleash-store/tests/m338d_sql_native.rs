// SPDX-License-Identifier: Apache-2.0
//! M338-D native Rust regression tests porting `tests/m338d_sql_*.py` (D001..D007).
#![allow(clippy::unwrap_used, clippy::indexing_slicing)]

#[allow(dead_code)]
#[path = "support/workflow_run.rs"]
mod setup;

use rusqlite::params;
use serde_json::json;
use unleash_domain::{
    ActorId, AgentId, AgentLevel, CommandId, DaemonInstanceId, InvocationId, ProjectId, RequestId,
    Revision, RunState, Sha256Digest,
};
use unleash_protocol::ReasonCode;
use unleash_store::{
    StoreConfig, StoreError, UnleashStore as Store, WriteCriticality,
    automations::{AutomationModePublicationSpec, PublishAutomationVersionRequest},
    conversations::{
        ConversationSubjectKind, MessageAudience, SearchConversationsQuery, SendHumanMessageRequest,
    },
    workflow_simulations::PauseRunRequest,
};
use uuid::Uuid;

fn is_check_constraint(err: &StoreError) -> bool {
    matches!(err, StoreError::InvariantViolation(msg) if msg.contains("CHECK constraint failed"))
}

fn insert_execution_pool(
    store: &Store,
    slots: i64,
    mode: &str,
    reserve: Option<i64>,
    burst: Option<i64>,
    escalation: Option<i64>,
) -> Result<(), StoreError> {
    let mode = mode.to_owned();
    store.execute_in_writer_tx(WriteCriticality::Normal, move |tx, _| {
        tx.execute(
            "INSERT INTO capacity_pools(
                pool_id, pool_kind, scope_key, unit, requested_limit, effective_limit,
                admissions_frozen, hard_limit, control_reserve_mode, control_reserved_units,
                control_burst_limit, checkpoint_escalation_s, revision
             ) VALUES('pool', 'execution', 'global', 'slot', ?1, ?1, 0, 50, ?2, ?3, ?4, ?5, 1)",
            params![slots, mode, reserve, burst, escalation],
        )?;
        Ok(())
    })
}

#[test]
fn m338d_sql_d001_capacity_pool_rejects_null_burst_and_escalation() {
    for (burst, escalation) in [(None, Some(60)), (Some(2), None)] {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open(StoreConfig::new(dir.path())).unwrap();
        let err = insert_execution_pool(&store, 4, "soft", Some(1), burst, escalation).unwrap_err();
        assert!(
            is_check_constraint(&err),
            "expected CHECK violation, got {err:?}"
        );
        store.shutdown().unwrap();
    }
    let dir = tempfile::tempdir().unwrap();
    let store = Store::open(StoreConfig::new(dir.path())).unwrap();
    insert_execution_pool(&store, 1, "soft", Some(1), Some(1), Some(10)).unwrap();
    store.shutdown().unwrap();
}

#[test]
fn m338d_sql_d002_capacity_pool_enforces_control_reservation_invariants() {
    for (slots, mode, reserve) in [
        (1, "hard", Some(1)),
        (4, "soft", Some(0)),
        (4, "soft", Some(3)),
    ] {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open(StoreConfig::new(dir.path())).unwrap();
        let err =
            insert_execution_pool(&store, slots, mode, reserve, Some(2), Some(60)).unwrap_err();
        assert!(
            is_check_constraint(&err),
            "expected CHECK violation for ({slots},{mode},{reserve:?}), got {err:?}"
        );
        store.shutdown().unwrap();
    }
    let dir = tempfile::tempdir().unwrap();
    let store = Store::open(StoreConfig::new(dir.path())).unwrap();
    insert_execution_pool(&store, 50, "hard", Some(25), Some(2), Some(600)).unwrap();
    store.shutdown().unwrap();
}

#[test]
fn m338d_sql_d003_conversation_title_search_never_promotes_unrelated_messages() {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::open(StoreConfig::new(dir.path())).unwrap();
    let project = ProjectId::from_u128(301);
    let conv_id = Uuid::from_u128(302);
    store
        .register_principal("user:chat", "user", "user:chat")
        .unwrap();
    store
        .execute_in_writer_tx(WriteCriticality::Normal, move |tx, now| {
            tx.execute(
                "INSERT INTO projects(project_id,name,created_at_ms) VALUES(?1,'Budget',?2)",
                params![project.to_string(), now.as_i64()],
            )?;
            Ok(())
        })
        .unwrap();
    let send = |n: u128, body: &str| {
        store
            .send_human_message(SendHumanMessageRequest {
                actor_id: ActorId::new("user:chat").unwrap(),
                command_id: CommandId::from_u128(n),
                request_id: RequestId::from_u128(n + 100),
                authority_generation: store.active_authority_generation().unwrap(),
                conversation_id: Some(conv_id),
                project_id: Some(project),
                mission_id: None,
                subject_kind: ConversationSubjectKind::Project,
                subject_id: project.to_string(),
                title: Some("Bilan trimestriel".into()),
                sender_principal_id: "user:chat".into(),
                recipient_agent_id: None,
                audience: MessageAudience::Project,
                body_text: body.into(),
                attachments: vec![],
                visible_to_n2: false,
                needs_processing: false,
                scheduled_invocation_id: None,
            })
            .unwrap();
    };
    send(1, "Avril");
    send(2, "Mai");
    send(3, "Juin");
    let title_only = store
        .search_conversations(SearchConversationsQuery {
            term: "Bilan".into(),
            project_id: Some(project),
            limit: Some(1),
            offset: Some(0),
            ..Default::default()
        })
        .unwrap()
        .value;
    assert_eq!(title_only.total, 1);
    assert_eq!(title_only.next_offset, None);
    assert_eq!(title_only.hits.len(), 1);
    assert!(title_only.hits[0].matched_message.is_none());

    send(4, "Bilan de mai");
    let matched = store
        .search_conversations(SearchConversationsQuery {
            term: "Bilan".into(),
            project_id: Some(project),
            ..Default::default()
        })
        .unwrap()
        .value;
    assert_eq!(matched.total, 1);
    assert_eq!(
        matched.hits[0]
            .matched_message
            .as_ref()
            .map(|m| m.body_text.as_str()),
        Some("Bilan de mai")
    );
    store.shutdown().unwrap();
}

#[test]
fn m338d_sql_d004_queued_replay_worker_requires_work_admission_class() {
    let dir = tempfile::tempdir().unwrap();
    let (f, cmd, caller) = setup::prepare(
        StoreConfig::new(dir.path()),
        ActorId::new("user:replay").unwrap(),
        AgentLevel::N,
        |_, _, _| {},
    );
    f.store.create_prepared_workflow_run(cmd, caller).unwrap();
    let run_id = f.run.to_string();
    let step_id = Uuid::from_u128(401).to_string();
    let gen_str = f.store.active_authority_generation().unwrap().to_string();
    let err = f
        .store
        .execute_in_writer_tx(WriteCriticality::Normal, {
            let run_id = run_id.clone();
            let step_id = step_id.clone();
            let gen_str = gen_str.clone();
            move |tx, _| {
                tx.execute(
                    "INSERT INTO step_instances(step_id,run_id,definition_node_id,iteration_vector,step_attempt,state,revision)
                     VALUES(?1,?2,'node','[]',1,'ready',1)",
                    params![step_id, run_id],
                )?;
                tx.execute(
                    "INSERT INTO replay_workers(replay_worker_id,run_id,step_id,attempt_ordinal,authority_generation,daemon_epoch,fence,state,admission_class,revision)
                     VALUES('rw-null',?1,?2,1,?3,1,1,'queued',NULL,1)",
                    params![run_id, step_id, gen_str],
                )?;
                Ok(())
            }
        })
        .unwrap_err();
    assert!(
        is_check_constraint(&err),
        "expected CHECK violation for queued replay without admission_class, got {err:?}"
    );
    f.store.shutdown().unwrap();
}

fn run_recovery_and_read_run_state(
    dir: &std::path::Path,
    boot_id: &str,
    instance_num: u128,
    run_id: &str,
) -> (Store, String) {
    let store = Store::open(StoreConfig::new(dir)).unwrap();
    let (_, prev_mode, started_ev) = store
        .enter_daemon_recovery(boot_id, DaemonInstanceId::from_u128(instance_num))
        .unwrap();
    store
        .finish_daemon_recovery(prev_mode, started_ev.event_id, vec![])
        .unwrap();
    let run_id_owned = run_id.to_owned();
    let state: String = store
        .read_snapshot(move |db, _| {
            Ok(db.query_row(
                "SELECT state FROM workflow_runs WHERE run_id = ?1",
                [run_id_owned],
                |r| r.get(0),
            )?)
        })
        .unwrap();
    (store, state)
}

#[test]
fn m338d_sql_d005_pause_reconciliation_handles_legacy_and_sequence_blocked_events() {
    let dir = tempfile::tempdir().unwrap();
    let (f, cmd, caller) = setup::prepare(
        StoreConfig::new(dir.path()),
        ActorId::new("user:pause").unwrap(),
        AgentLevel::N,
        |_, _, _| {},
    );
    f.store.create_prepared_workflow_run(cmd, caller).unwrap();
    let commit = f
        .store
        .pause_run(PauseRunRequest {
            run_id: f.run,
            command_id: CommandId::from_u128(501),
            request_id: RequestId::from_u128(502),
            actor_id: ActorId::new("user:pause").unwrap(),
            authority_generation: f.store.active_authority_generation().unwrap(),
            expected_revision: Revision::new(2),
            activities_reconciled: false,
            reason: "waiting".into(),
        })
        .unwrap();
    assert_eq!(commit.state, RunState::Blocked);
    let payload: serde_json::Value = f
        .store
        .read_snapshot(|db, _| {
            let raw: String = db.query_row(
                "SELECT payload_json FROM events WHERE causation_receipt_id = ?1",
                [commit.receipt.receipt_id.to_string()],
                |r| r.get(0),
            )?;
            Ok(serde_json::from_str(&raw)?)
        })
        .unwrap();
    assert_eq!(payload["pause_requested"], json!(true));
    f.store.shutdown().unwrap();

    let run_str = f.run.to_string();
    let (reopened, settled_state) =
        run_recovery_and_read_run_state(dir.path(), "boot-d005-1", 505, &run_str);
    assert_eq!(settled_state, "paused");

    let run_for_tx = run_str.clone();
    reopened
        .execute_in_writer_tx(WriteCriticality::Normal, move |tx, now| {
            let project_id: String = tx.query_row(
                "SELECT m.project_id FROM workflow_runs r JOIN missions m ON m.mission_id=r.mission_id WHERE r.run_id=?1",
                [&run_for_tx],
                |r| r.get(0),
            )?;
            let next_seq: i64 =
                tx.query_row("SELECT COALESCE(MAX(sequence),0)+1 FROM events", [], |r| {
                    r.get(0)
                })?;
            tx.execute(
                "UPDATE workflow_runs SET state='blocked', revision=revision+1 WHERE run_id=?1",
                [&run_for_tx],
            )?;
            tx.execute(
                "INSERT INTO events(event_id,stream_id,aggregate_type,aggregate_id,aggregate_revision,event_ordinal,event_type,schema_version,project_id,actor_ref,actor_id,occurred_at_ms,recorded_at_ms,payload_json,payload_state,payload_hash,sensitivity,causation_kind,causation_id,correlation_id,sequence)
                 VALUES('seq-block','s','workflow_run',?1,99,0,'RunBlocked',1,?2,'sys','sys',?3,?3,?4,'full','h','project','timer','t','c',?5)",
                params![
                    run_for_tx,
                    project_id,
                    now.as_i64(),
                    json!({"run_id": run_for_tx, "state": "blocked", "reason": "sequence_wait"}).to_string(),
                    next_seq
                ],
            )?;
            Ok(())
        })
        .unwrap();
    reopened.shutdown().unwrap();

    let (after_seq, seq_state) =
        run_recovery_and_read_run_state(dir.path(), "boot-d005-2", 506, &run_str);
    assert_eq!(seq_state, "blocked");
    after_seq.shutdown().unwrap();
}

#[test]
fn m338d_sql_d006_deprecated_workflow_version_rejected_for_new_automation_publication() {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::open(StoreConfig::new(dir.path())).unwrap();
    let project = ProjectId::from_u128(601);
    let def_hash = Sha256Digest::from_bytes(b"definition-d006");
    let drv_hash = Sha256Digest::from_bytes(b"driver-d006");
    let ctr_hash = Sha256Digest::from_bytes(b"contract-d006");
    let sch_hash = Sha256Digest::from_bytes(b"schema-d006");
    let wf_hash = Sha256Digest::from_bytes(b"workflow-d006");
    store
        .register_principal("author", "user", "user:author")
        .unwrap();
    let gen_str = store.active_authority_generation().unwrap().to_string();
    store
        .execute_in_writer_tx(WriteCriticality::Normal, move |tx, now| {
            let t = now.as_i64();
            tx.execute(
                "INSERT INTO projects(project_id,name,created_at_ms) VALUES(?1,'Sales',?2)",
                params![project.to_string(), t],
            )?;
            for (idx, h) in [def_hash, drv_hash, ctr_hash, sch_hash, wf_hash]
                .into_iter()
                .enumerate()
            {
                tx.execute(
                    "INSERT INTO object_records(object_hash,object_generation,relative_path,byte_length,media_type,state,created_at_ms)
                     VALUES(?1,1,?2,16,'application/json','live',?3)",
                    params![h.to_string(), format!("docs/obj-{idx}"), t],
                )?;
            }
            tx.execute(
                "INSERT INTO discovery_receipts(discovery_receipt_id,authority_generation,decision,content_hash,created_at_ms)
                 VALUES('disc-1',?1,'valid',?2,?3)",
                params![gen_str, def_hash.to_string(), t],
            )?;
            tx.execute(
                "INSERT INTO workflow_versions(workflow_version_id,schema_version,visibility,content_hash,publication_project_id,created_at_ms)
                 VALUES('wf-dep',1,'deprecated',?1,?2,?3)",
                params![wf_hash.to_string(), project.to_string(), t],
            )?;
            tx.execute(
                "INSERT INTO evaluation_reports(evaluation_report_id,subject_kind,subject_id,required_checks,judge_policy,result,content_hash,created_at_ms)
                 VALUES('eval-1','automation_draft','draft-1','{}','local','passed',?1,?2)",
                params![def_hash.to_string(), t],
            )?;
            tx.execute(
                "INSERT INTO automation_drafts(draft_id,project_id,entry_id,origin_kind,content_hash,supported_modes_json,validation_report_id,state,revision,created_by_principal_id,created_at_ms,updated_at_ms)
                 VALUES('draft-1',?1,'entry_auto','manual',?2,'[\"replay\"]','eval-1','validated',2,'author',?3,?3)",
                params![project.to_string(), def_hash.to_string(), t],
            )?;
            Ok(())
        })
        .unwrap();
    let err = store
        .publish_automation_version(PublishAutomationVersionRequest {
            command_id: CommandId::from_u128(610),
            request_id: RequestId::from_u128(611),
            authority_generation: store.active_authority_generation().unwrap(),
            actor_id: ActorId::new("user:author").unwrap(),
            draft_id: "draft-1".into(),
            expected_draft_revision: Revision::new(2),
            automation_version_id: "auto-1".into(),
            registry_version_id: "reg-1".into(),
            scope_kind: "project".into(),
            scope_owner_key: project.to_string(),
            expected_previous_version: 0,
            parameter_schema_hash: sch_hash,
            author_principal_id: "author".into(),
            discovery_receipt_id: "disc-1".into(),
            modes: vec![AutomationModePublicationSpec {
                automation_mode: "replay".into(),
                workflow_version_id: "wf-dep".into(),
                model_policy: "forbidden".into(),
                driver_manifest_hash: drv_hash,
                contract_manifest_hash: ctr_hash,
            }],
        })
        .unwrap_err();
    assert_eq!(err.reason_code(), Some(ReasonCode::ContractRejected));
    store.shutdown().unwrap();
}

#[test]
fn m338d_sql_d007_decision_turn_cost_counts_action_once_across_multiple_budget_scopes() {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::open(StoreConfig::new(dir.path())).unwrap();
    let project = ProjectId::from_u128(701);
    let agent = AgentId::from_u128(702);
    let invocation = InvocationId::from_u128(703);
    store
        .execute_in_writer_tx(WriteCriticality::Normal, move |tx, now| {
            let t = now.as_i64();
            tx.execute(
                "INSERT INTO projects(project_id,name,created_at_ms) VALUES(?1,'Intake',?2)",
                params![project.to_string(), t],
            )?;
            tx.execute(
                "INSERT INTO agents(agent_id,project_id,state,level,revision) VALUES(?1,?2,'active','N+1',1)",
                params![agent.to_string(), project.to_string()],
            )?;
            tx.execute(
                "INSERT INTO object_records(object_hash,object_generation,relative_path,byte_length,media_type,state,created_at_ms)
                 VALUES('obj-7',1,'docs/d',2,'application/json','live',?1)",
                params![t],
            )?;
            tx.execute(
                "INSERT INTO sessions(session_id,agent_id,revision,state,created_at_ms) VALUES('sess-7',?1,1,'open',?2)",
                params![agent.to_string(), t],
            )?;
            tx.execute(
                "INSERT INTO context_manifests(manifest_id,session_id,base_session_revision,content_hash,schema_version,created_at_ms)
                 VALUES('man-7','sess-7',1,'obj-7',1,?1)",
                params![t],
            )?;
            tx.execute(
                "INSERT INTO effective_bundles(bundle_hash,schema_version,role_version_id,requested_model_profile_version_id,allowed_model_policy_hash,initial_context_manifest_id,scope_id,scope_revision,content_object_hash)
                 VALUES('bun-7',1,'lead','local','plan','man-7',?1,1,'obj-7')",
                params![project.to_string()],
            )?;
            tx.execute(
                "INSERT INTO events(event_id,stream_id,aggregate_type,aggregate_id,aggregate_revision,event_ordinal,event_type,schema_version,project_id,actor_ref,actor_id,occurred_at_ms,recorded_at_ms,payload_json,payload_state,payload_hash,sensitivity,causation_kind,causation_id,correlation_id,sequence)
                 VALUES('wake-7','s7','agent',?1,1,0,'ManagerWakeupQueued',1,?2,'w','w',?3,?3,?4,'full','h','project','timer','t','c',1)",
                params![
                    agent.to_string(),
                    project.to_string(),
                    t,
                    json!({"subject_kind": "project", "subject_id": project.to_string()}).to_string()
                ],
            )?;
            tx.execute(
                "INSERT INTO invocations(invocation_id,agent_id,session_id,trigger_event_id,effective_bundle_hash,context_manifest_id,state,admission_class,revision,created_at_ms)
                 VALUES(?1,?2,'sess-7','wake-7','bun-7','man-7','running','control',1,?3)",
                params![invocation.to_string(), agent.to_string(), t],
            )?;
            tx.execute(
                "INSERT INTO invocation_attempts(attempt_id,invocation_id,ordinal,authority_generation,daemon_epoch,fence,state,started_at_ms)
                 VALUES('att-7',?1,1,'g',1,1,'running',?2)",
                params![invocation.to_string(), t],
            )?;
            for scope in ["global", "project", "provider"] {
                tx.execute(
                    "INSERT INTO budget_accounts(account_id,scope_type,scope_id,currency,limit_micros,spent_micros,reserved_micros,revision)
                     VALUES(?1,?1,?1,'USD',1000,73,0,2)",
                    params![scope],
                )?;
            }
            for action in ["act-1", "act-2"] {
                tx.execute(
                    "INSERT INTO actions(action_id,origin_kind,invocation_id,attempt_id,action_type,payload_hash,policy_revision,authority_generation,daemon_epoch,fence,state,reconcile_strategy,revision,created_at_ms)
                     VALUES(?1,'invocation',?2,'att-7','estimate','h',0,'g',1,1,'prepared','observe_then_decide',0,?3)",
                    params![action, invocation.to_string(), t],
                )?;
                for scope in ["global", "project", "provider"] {
                    tx.execute(
                        "INSERT INTO budget_reservations(reservation_id,account_id,action_id,reserved_micros,settled_micros,state,pricing_version,max_request_hash)
                         VALUES(?1,?2,?3,100,73,'settled','rate','p')",
                        params![format!("r-{action}-{scope}"), scope, action],
                    )?;
                }
            }
            Ok(())
        })
        .unwrap();
    let ctx = store
        .manager_wakeup_chain_context_for_invocation(invocation)
        .unwrap()
        .expect("wakeup chain context");
    // Two distinct actions x 73 micros each across 3 budget scopes = 146 (never 438).
    assert_eq!(ctx.cost_micros, 146);
    store.shutdown().unwrap();
}
