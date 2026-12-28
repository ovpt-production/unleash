// SPDX-License-Identifier: Apache-2.0
#![allow(clippy::too_many_lines)]
#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing
)]

use std::sync::Arc;

use rusqlite::params;
use serde_json::Map;
use unleash_domain::{
    ActorId, AgentId, CommandId, GoalId, MissionId, ProjectId, RequestId, Revision,
};
use unleash_protocol::{CommandEnvelope, ProtocolVersion, ReceiptState};
use unleash_store::{
    AdmissionOutcome, AdmissionUnit, AggregateKind, CallerAuthority, CallerRole, CommandMutation,
    CommitCommandRequest, StoreConfig, SubjectKind, UnleashStore, WriteCriticality,
    conversations::{ConversationSubjectKind, MessageAudience, SendHumanMessageRequest},
};
use uuid::Uuid;

use crate::admission_fixture::POOL;
use crate::execution_scheduler::{ExecutionSchedulingInputs, schedule_prepared_invocations};

#[test]
fn cldb_399_responsable_suspendu_ne_bloque_pas_admissions_autres_responsables() {
    let dir = tempfile::tempdir().expect("tempdir");
    let clock = Arc::new(unleash_testkit::ManualClock::new(1_767_225_600_000));
    let mut cfg = StoreConfig::new(dir.path());
    cfg.clock = clock;
    let store = UnleashStore::open(cfg).expect("open store");
    let auth = store
        .daemon_state()
        .expect("daemon state")
        .authority_generation;

    let actor = ActorId::new("user:cldb399").expect("actor");
    let user_principal = "p-cldb399".to_owned();
    let proj_a = ProjectId::from_uuid(Uuid::from_u128(0x3990_0001));
    let proj_b = ProjectId::from_uuid(Uuid::from_u128(0x3990_0002));
    let goal_a = GoalId::from_uuid(Uuid::from_u128(0x3990_0003));
    let goal_b = GoalId::from_uuid(Uuid::from_u128(0x3990_0004));
    let mgr_a = AgentId::from_uuid(Uuid::from_u128(0x3990_0005));
    let mgr_b = AgentId::from_uuid(Uuid::from_u128(0x3990_0006));
    let miss_a = MissionId::from_uuid(Uuid::from_u128(0x3990_0007));
    let miss_b = MissionId::from_uuid(Uuid::from_u128(0x3990_0008));

    store
        .execute_in_writer_tx(WriteCriticality::Critical, {
            let up = user_principal.clone();
            move |tx, now| {
                let ts = now.as_i64();
                tx.execute(
                    "INSERT INTO principals(principal_id, principal_kind, actor_id, state, created_at_ms)
                     VALUES(?1, 'user', 'user:cldb399', 'active', ?2)",
                    params![up, ts],
                )?;
                tx.execute(
                    "INSERT INTO capacity_pools(pool_id, pool_kind, scope_key, unit, requested_limit, effective_limit, admissions_frozen, hard_limit, control_reserve_mode, control_reserved_units, control_burst_limit, checkpoint_escalation_s, revision)
                     VALUES(?1, 'execution', 'global', 'slot', 5, 5, 0, 50, 'soft', 1, 2, 60, 1)
                     ON CONFLICT(pool_id) DO NOTHING",
                    params![POOL.to_string()],
                )?;
                for (pid, name, gid, mgr, mid) in [
                    (proj_a, "Proj A", goal_a, mgr_a, miss_a),
                    (proj_b, "Proj B", goal_b, mgr_b, miss_b),
                ] {
                    tx.execute(
                        "INSERT INTO projects(project_id, name, weight, state, revision, created_at_ms, updated_at_ms)
                         VALUES(?1, ?2, 1, 'active', 1, ?3, ?3)",
                        params![pid.to_string(), name, ts],
                    )?;
                    tx.execute(
                        "INSERT INTO goals(goal_id, project_id, owner_kind, owner_user_id, owner_agent_id, owner_epoch, completion_policy, state, definition_ref, revision, created_at_ms)
                         VALUES(?1, ?2, 'user', ?3, NULL, 0, 'human', 'active', 'goal:399', 1, ?4)",
                        params![gid.to_string(), pid.to_string(), up, ts],
                    )?;
                    tx.execute(
                        "INSERT INTO agents(agent_id, level, organization_parent_id, created_by_agent_id, project_id, state, revision)
                         VALUES(?1, 'N+2', NULL, NULL, ?2, 'active', 1)",
                        params![mgr.to_string(), pid.to_string()],
                    )?;
                    tx.execute(
                        "INSERT INTO missions(mission_id, goal_id, project_id, owner_kind, owner_user_id, owner_agent_id, completion_policy, leader_agent_id, worktree_id, state, revision)
                         VALUES(?1, ?2, ?3, 'user', ?4, NULL, 'human', ?5, NULL, 'active', 1)",
                        params![mid.to_string(), gid.to_string(), pid.to_string(), up, mgr.to_string()],
                    )?;
                }
                Ok(())
            }
        })
        .expect("seed 2 projects and 2 managers");

    // 1) Envoie un message à mgr_a puis un message à mgr_b, et met en file leurs deux réveils.
    let msg_a = store
        .send_human_message(SendHumanMessageRequest {
            actor_id: actor.clone(),
            command_id: CommandId::from_u128(0x3991),
            request_id: RequestId::from_u128(0x3992),
            authority_generation: auth,
            conversation_id: None,
            project_id: Some(proj_a),
            mission_id: Some(miss_a),
            subject_kind: ConversationSubjectKind::Mission,
            subject_id: miss_a.to_string(),
            title: Some("Conv A".to_owned()),
            sender_principal_id: user_principal.clone(),
            recipient_agent_id: Some(mgr_a),
            audience: MessageAudience::N2Visible,
            body_text: "Reveil manager A".to_owned(),
            attachments: Vec::new(),
            visible_to_n2: true,
            needs_processing: true,
            scheduled_invocation_id: None,
        })
        .expect("send msg A");
    let msg_b = store
        .send_human_message(SendHumanMessageRequest {
            actor_id: actor.clone(),
            command_id: CommandId::from_u128(0x3993),
            request_id: RequestId::from_u128(0x3994),
            authority_generation: auth,
            conversation_id: None,
            project_id: Some(proj_b),
            mission_id: Some(miss_b),
            subject_kind: ConversationSubjectKind::Mission,
            subject_id: miss_b.to_string(),
            title: Some("Conv B".to_owned()),
            sender_principal_id: user_principal.clone(),
            recipient_agent_id: Some(mgr_b),
            audience: MessageAudience::N2Visible,
            body_text: "Reveil manager B".to_owned(),
            attachments: Vec::new(),
            visible_to_n2: true,
            needs_processing: true,
            scheduled_invocation_id: None,
        })
        .expect("send msg B");
    store
        .execute_in_writer_tx(WriteCriticality::Normal, move |tx, _| {
            tx.execute(
                "INSERT INTO mailbox_items(mailbox_item_id, recipient_agent_id, event_id, visibility, wake_rule, state, revision)
                 VALUES('mb-399-a', ?1, ?2, 'direct', 'wake_eligible', 'pending', 0) ON CONFLICT DO NOTHING",
                params![mgr_a.to_string(), msg_a.message.causation_event_id.expect("ev a").to_string()],
            )?;
            tx.execute(
                "INSERT INTO mailbox_items(mailbox_item_id, recipient_agent_id, event_id, visibility, wake_rule, state, revision)
                 VALUES('mb-399-b', ?1, ?2, 'direct', 'wake_eligible', 'pending', 0) ON CONFLICT DO NOTHING",
                params![mgr_b.to_string(), msg_b.message.causation_event_id.expect("ev b").to_string()],
            )?;
            Ok(())
        })
        .expect("insert mailbox items");

    let batch = store
        .consume_pending_manager_wakeups()
        .expect("consume wakeups");
    assert_eq!(batch.queued_invocations.len(), 2);
    let inv_a = batch.queued_invocations[0];
    let inv_b = batch.queued_invocations[1];

    // 2) Suspend mgr_a dans son projet.
    let _ = store
        .commit_command(CommitCommandRequest {
            actor_id: actor.clone(),
            envelope: CommandEnvelope {
                protocol_version: ProtocolVersion,
                request_id: RequestId::from_u128(0x3995),
                command_id: CommandId::from_u128(0x3996),
                authority_generation: auth,
                actor_ref: Some(actor.as_str().to_owned()),
                project_id: Some(proj_a),
                aggregate_id: mgr_a.as_uuid(),
                expected_revision: Revision::INITIAL,
                command_type: "SuspendSubject".to_owned(),
                payload: Map::new(),
            },
            target_aggregate: AggregateKind::SubjectSuspension,
            operation_id: None,
            receipt_state: ReceiptState::Completed,
            result_ref: None,
            retention_days_override: None,
            fence_assertion: None,
            mutation: CommandMutation::SuspendSubject {
                subject_kind: SubjectKind::Agent,
                subject_id: mgr_a.to_string(),
                scope_kind: "project".to_owned(),
                scope_id: proj_a.to_string(),
                reason: "incident manager A cldb-399".to_owned(),
                caller: CallerAuthority {
                    actor_id: actor.clone(),
                    role: CallerRole::HumanOperator,
                },
                guard_propagated: false,
            },
            events: vec![],
            capacity_reservations: vec![],
            budget_reservations: vec![],
        })
        .expect("suspend mgr_a");

    // 3a) observe_manager_wakeup_eligibility ne doit PAS attester inv_a (responsable suspendu).
    let obs_a = store
        .observe_manager_wakeup_eligibility(inv_a)
        .expect("observe inv_a");
    assert!(
        obs_a.is_none(),
        "observe_manager_wakeup_eligibility ne doit pas attester un responsable suspendu: {obs_a:?}"
    );

    // 3b) Un tour de planification doit admettre inv_b sans échouer sur inv_a.
    let snap = store.execution_admission_snapshot(POOL).expect("snapshot");
    let mut inputs = ExecutionSchedulingInputs::default();
    inputs
        .budgets
        .insert(AdmissionUnit::Invocation(inv_a), Vec::new());
    inputs
        .budgets
        .insert(AdmissionUnit::Invocation(inv_b), Vec::new());
    let turn1 = schedule_prepared_invocations(&store, POOL, snap.token, inputs);
    let (AdmissionOutcome::Admitted(admitted_b), _) =
        turn1.expect("le tour d'admission ne doit pas echouer sur un responsable suspendu")
    else {
        panic!("inv_b doit etre admis malgre la suspension de mgr_a");
    };
    assert_eq!(
        admitted_b.unit,
        AdmissionUnit::Invocation(inv_b),
        "le responsable sain mgr_b doit etre admis"
    );

    // inv_a doit rester en file ('queued').
    let inv_a_state: String = store
        .read_snapshot(|conn, _| {
            Ok(conn.query_row(
                "SELECT state FROM invocations WHERE invocation_id = ?1",
                [inv_a.to_string()],
                |r| r.get(0),
            )?)
        })
        .expect("inv_a state");
    assert_eq!(inv_a_state, "queued");

    // 4) Message envoyé APRÈS suspension : consume_pending_manager_wakeups ne doit pas l'attester.
    let msg_a2 = store
        .send_human_message(SendHumanMessageRequest {
            actor_id: actor,
            command_id: CommandId::from_u128(0x3997),
            request_id: RequestId::from_u128(0x3998),
            authority_generation: auth,
            conversation_id: Some(msg_a.conversation.conversation_id),
            project_id: Some(proj_a),
            mission_id: Some(miss_a),
            subject_kind: ConversationSubjectKind::Mission,
            subject_id: miss_a.to_string(),
            title: None,
            sender_principal_id: user_principal,
            recipient_agent_id: Some(mgr_a),
            audience: MessageAudience::N2Visible,
            body_text: "Second message apres suspension".to_owned(),
            attachments: Vec::new(),
            visible_to_n2: true,
            needs_processing: true,
            scheduled_invocation_id: None,
        })
        .expect("send msg A2");
    store
        .execute_in_writer_tx(WriteCriticality::Normal, move |tx, _| {
            tx.execute(
                "INSERT INTO mailbox_items(mailbox_item_id, recipient_agent_id, event_id, visibility, wake_rule, state, revision)
                 VALUES('mb-399-a2', ?1, ?2, 'direct', 'wake_eligible', 'pending', 0) ON CONFLICT DO NOTHING",
                params![mgr_a.to_string(), msg_a2.message.causation_event_id.expect("ev a2").to_string()],
            )?;
            Ok(())
        })
        .expect("insert mb a2");
    let _ = store
        .consume_pending_manager_wakeups()
        .expect("consume after suspension");
    let snap2 = store.execution_admission_snapshot(POOL).expect("snapshot2");
    let attested_a = snap2
        .queued
        .iter()
        .any(|c| c.unit == AdmissionUnit::Invocation(inv_a) && c.eligibility_evidence.is_some());
    assert!(
        !attested_a,
        "un reveil de responsable suspendu ne doit pas porter d'attestation d'eligibilite"
    );

    // 4b) Un nouveau responsable déjà suspendu AVANT consume_pending_manager_wakeups ne doit pas recevoir d'attestation.
    let mgr_c = AgentId::from_uuid(Uuid::from_u128(0x3990_0009));
    let miss_c = MissionId::from_uuid(Uuid::from_u128(0x3990_000a));
    store
        .execute_in_writer_tx(WriteCriticality::Critical, move |tx, now| {
            let ts = now.as_i64();
            tx.execute(
                "INSERT INTO agents(agent_id, level, organization_parent_id, created_by_agent_id, project_id, state, revision)
                 VALUES(?1, 'N+2', NULL, NULL, ?2, 'active', 1)",
                params![mgr_c.to_string(), proj_a.to_string()],
            )?;
            tx.execute(
                "INSERT INTO missions(mission_id, goal_id, project_id, owner_kind, owner_user_id, owner_agent_id, completion_policy, leader_agent_id, worktree_id, state, revision)
                 VALUES(?1, ?2, ?3, 'user', 'p-cldb399', NULL, 'human', ?4, NULL, 'active', 1)",
                params![miss_c.to_string(), goal_a.to_string(), proj_a.to_string(), mgr_c.to_string()],
            )?;
            tx.execute(
                "INSERT INTO subject_suspensions(suspension_id, subject_kind, subject_id, scope_kind, scope_id, status, reason, guard_propagation_state, acted_by_actor, revision, created_at_ms, updated_at_ms)
                 VALUES('susp-399-c', 'agent', ?1, 'global', 'global', 'suspended', 'pre-suspended', 'local_only', 'user:cldb399', 1, ?2, ?2)",
                params![mgr_c.to_string(), ts],
            )?;
            Ok(())
        })
        .expect("seed suspended mgr_c");
    let msg_c = store
        .send_human_message(SendHumanMessageRequest {
            actor_id: ActorId::new("user:cldb399").expect("actor"),
            command_id: CommandId::from_u128(0x3999),
            request_id: RequestId::from_u128(0x399a),
            authority_generation: auth,
            conversation_id: None,
            project_id: Some(proj_a),
            mission_id: Some(miss_c),
            subject_kind: ConversationSubjectKind::Mission,
            subject_id: miss_c.to_string(),
            title: Some("Conv C".to_owned()),
            sender_principal_id: "p-cldb399".to_owned(),
            recipient_agent_id: Some(mgr_c),
            audience: MessageAudience::N2Visible,
            body_text: "Message vers responsable deja suspendu".to_owned(),
            attachments: Vec::new(),
            visible_to_n2: true,
            needs_processing: true,
            scheduled_invocation_id: None,
        })
        .expect("send msg C");
    store
        .execute_in_writer_tx(WriteCriticality::Normal, move |tx, _| {
            tx.execute(
                "INSERT INTO mailbox_items(mailbox_item_id, recipient_agent_id, event_id, visibility, wake_rule, state, revision)
                 VALUES('mb-399-c', ?1, ?2, 'direct', 'wake_eligible', 'pending', 0) ON CONFLICT DO NOTHING",
                params![mgr_c.to_string(), msg_c.message.causation_event_id.expect("ev c").to_string()],
            )?;
            Ok(())
        })
        .expect("insert mb c");
    let batch_c = store
        .consume_pending_manager_wakeups()
        .expect("consume mgr_c");
    let inv_c = batch_c.queued_invocations[0];
    let snap_c = store.execution_admission_snapshot(POOL).expect("snap_c");
    assert!(
        !snap_c.queued.iter().any(|c| c.unit == AdmissionUnit::Invocation(inv_c) && c.eligibility_evidence.is_some()),
        "consume_pending_manager_wakeups ne doit pas attester un responsable deja suspendu"
    );

    // 5) Témoin : à la levée de la suspension de mgr_a, inv_a est admis normalement.
    store
        .execute_in_writer_tx(WriteCriticality::Normal, move |tx, _| {
            tx.execute(
                "UPDATE subject_suspensions SET status = 'active', revision = revision + 1
                 WHERE subject_kind = 'agent' AND subject_id = ?1",
                [mgr_a.to_string()],
            )?;
            Ok(())
        })
        .expect("unsuspend mgr_a");
    let snap3 = store.execution_admission_snapshot(POOL).expect("snapshot3");
    let mut inputs3 = ExecutionSchedulingInputs::default();
    inputs3
        .budgets
        .insert(AdmissionUnit::Invocation(inv_a), Vec::new());
    let (AdmissionOutcome::Admitted(admitted_a), _) =
        schedule_prepared_invocations(&store, POOL, snap3.token, inputs3)
            .expect("temoin: apres levee de suspension, inv_a doit etre admis")
    else {
        panic!("temoin: inv_a doit etre admis apres levee de suspension");
    };
    assert_eq!(admitted_a.unit, AdmissionUnit::Invocation(inv_a));
}
