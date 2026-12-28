// SPDX-License-Identifier: Apache-2.0
#![allow(clippy::too_many_lines)]
#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing
)]

use rusqlite::params;
use serde_json::json;
use unleash_domain::{
    ActionId, ActorId, AgentId, AttemptId, CommandId, GoalId, InvocationId, MissionId, ProjectId,
    RequestId, Revision, RunId, RunState, SessionId, Sha256Digest, StepId, StepState,
};
use unleash_protocol::{
    CommandEnvelope, EventCausationKind, ProtocolVersion, ReasonCode, ReceiptState, Sensitivity,
};
use unleash_store::decisions::{
    ClosureVerdict, RecordGoalDecisionRequest, RecordMissionDecisionRequest,
};
use unleash_store::security_recovery_ext::ResumeRecoveredInvocationRequest;
use unleash_store::workflow_simulations::{
    CancelRunRequest, PauseRunRequest, RequestCorrectionRequest, ResumeRunRequest,
};
use unleash_store::{
    ActionOutcomeDisposition, AggregateKind, CallerAuthority, CallerRole, CommandMutation,
    CommitCommandRequest, EventAppendSpec, StoreConfig, StoreError, UnleashStore, WriteCriticality,
};

fn resolve_outcome(
    store: &UnleashStore,
    actor: &ActorId,
    action_id: ActionId,
    disposition: ActionOutcomeDisposition,
    seed: u128,
) {
    let auth = store.active_authority_generation().unwrap();
    store
        .commit_command(CommitCommandRequest {
            actor_id: actor.clone(),
            envelope: CommandEnvelope {
                protocol_version: ProtocolVersion,
                request_id: RequestId::from_u128(seed),
                command_id: CommandId::from_u128(seed),
                authority_generation: auth,
                actor_ref: None,
                project_id: None,
                aggregate_id: action_id.as_uuid(),
                expected_revision: Revision::new(1),
                command_type: String::from("ResolveActionOutcome"),
                payload: serde_json::Map::new(),
            },
            target_aggregate: AggregateKind::Action,
            operation_id: None,
            receipt_state: ReceiptState::Completed,
            result_ref: Some(format!("action:{action_id}")),
            retention_days_override: None,
            fence_assertion: None,
            mutation: CommandMutation::ResolveActionOutcome {
                action_id,
                caller: CallerAuthority {
                    actor_id: actor.clone(),
                    role: CallerRole::HumanOperator,
                },
                disposition,
                reason: String::from("decision humaine cldb-402"),
                evidence_ref: Some(String::from("ev:cldb-402")),
            },
            events: Vec::new(),
            capacity_reservations: Vec::new(),
            budget_reservations: Vec::new(),
        })
        .unwrap();
}

#[test]
fn cldb_402_human_action_outcome_disposition_honored_by_all_seven_guards() {
    let tmp = tempfile::Builder::new()
        .prefix("c")
        .rand_bytes(3)
        .tempdir()
        .unwrap();
    let store = UnleashStore::open(StoreConfig::new(tmp.path())).unwrap();
    let actor = ActorId::new("u-402").unwrap();
    store.register_principal("u-402", "user", "u-402").unwrap();
    let auth = store.active_authority_generation().unwrap();

    // Seed project + trigger event via CreateProject
    let proj = ProjectId::from_u128(0x4020_0001);
    store
        .commit_command(CommitCommandRequest {
            actor_id: actor.clone(),
            envelope: CommandEnvelope {
                protocol_version: ProtocolVersion,
                request_id: RequestId::from_u128(0x4020_0001),
                command_id: CommandId::from_u128(0x4020_0001),
                authority_generation: auth,
                actor_ref: None,
                project_id: Some(proj),
                aggregate_id: proj.as_uuid(),
                expected_revision: Revision::INITIAL,
                command_type: String::from("CreateProject"),
                payload: serde_json::Map::new(),
            },
            target_aggregate: AggregateKind::Project,
            operation_id: None,
            receipt_state: ReceiptState::Completed,
            result_ref: None,
            retention_days_override: None,
            fence_assertion: None,
            mutation: CommandMutation::CreateProject {
                project_id: proj,
                name: String::from("p-402"),
                weight: 5,
            },
            events: vec![EventAppendSpec {
                event_type: String::from("ProjectCreated"),
                aggregate_type: AggregateKind::Project,
                aggregate_id: proj.as_uuid(),
                aggregate_revision: Revision::new(1),
                project_id: Some(proj),
                correlation_id: proj.as_uuid(),
                causation_kind: EventCausationKind::Command,
                causation_id: None,
                payload: serde_json::Map::new(),
                sensitivity: Sensitivity::Project,
                outbox_destinations: Vec::new(),
            }],
            capacity_reservations: Vec::new(),
            budget_reservations: Vec::new(),
        })
        .unwrap();

    let g1 = GoalId::from_u128(0x4020_0010);
    let m1 = MissionId::from_u128(0x4020_0011);
    let r1 = RunId::from_u128(0x4020_0012);
    let a1 = ActionId::from_u128(0x4020_0013);

    let m_risk = MissionId::from_u128(0x4020_0021);
    let r_risk = RunId::from_u128(0x4020_0022);
    let a_risk = ActionId::from_u128(0x4020_0023);

    let m2 = MissionId::from_u128(0x4020_0031);
    let r2 = RunId::from_u128(0x4020_0032);
    let s2 = StepId::from_u128(0x4020_0033);
    let a2 = ActionId::from_u128(0x4020_0034);

    let r2_wit = RunId::from_u128(0x4020_0042);
    let a2_wit = ActionId::from_u128(0x4020_0044);

    let ag1 = AgentId::from_u128(0x4020_0050);
    let sess1 = SessionId::from_u128(0x4020_0051);
    let inv1 = InvocationId::from_u128(0x4020_0052);
    let att1 = AttemptId::from_u128(0x4020_0053);
    let a3 = ActionId::from_u128(0x4020_0054);

    let obj_hash = Sha256Digest::from_bytes(b"obj-402").as_prefixed_str();
    let bun_hash = Sha256Digest::from_bytes(b"bun-402").as_prefixed_str();
    let auth_s = auth.to_string();

    store
        .execute_in_writer_tx(WriteCriticality::Normal, move |tx, now| {
            let t = now.as_i64();
            let ev_id: String =
                tx.query_row("SELECT event_id FROM events LIMIT 1", [], |r| r.get(0))?;
            tx.execute(
                "INSERT INTO object_records(object_hash, object_generation, relative_path, byte_length, media_type, state, created_at_ms)
                 VALUES (?1, 1, 'obj/402.json', 2, 'application/json', 'live', ?2)",
                params![obj_hash, t],
            )?;
            tx.execute(
                "INSERT INTO workflow_versions(workflow_version_id, schema_version, visibility, content_hash, created_at_ms, publication_project_id)
                 VALUES ('wv-402', 1, 'published', ?1, ?2, ?3)",
                params![obj_hash, t, proj.to_string()],
            )?;
            tx.execute(
                "INSERT INTO goals(goal_id, project_id, owner_kind, owner_user_id, owner_epoch, completion_policy, state, definition_ref, revision, created_at_ms)
                 VALUES (?1, ?2, 'user', 'u-402', 0, 'human', 'active', 'def-1', 1, ?3)",
                params![g1.to_string(), proj.to_string(), t],
            )?;
            for (mid, gid) in [(m1, Some(g1)), (m_risk, None), (m2, None)] {
                tx.execute(
                    "INSERT INTO missions(mission_id, goal_id, project_id, owner_kind, owner_user_id, completion_policy, state, revision)
                     VALUES (?1, ?2, ?3, 'user', 'u-402', 'human', 'active', 1)",
                    params![mid.to_string(), gid.map(|g| g.to_string()), proj.to_string()],
                )?;
            }
            for (rid, mid, st) in [
                (r1, m1, "succeeded"),
                (r_risk, m_risk, "succeeded"),
                (r2, m2, "running"),
                (r2_wit, m2, "paused"),
            ] {
                tx.execute(
                    "INSERT INTO workflow_runs(run_id, mission_id, workflow_version_id, purpose, selection_reason, effective_bundle_hash, state, revision, started_at_ms)
                     VALUES (?1, ?2, 'wv-402', 'operational', 'test', ?3, ?4, 1, ?5)",
                    params![rid.to_string(), mid.to_string(), bun_hash, st, t],
                )?;
            }
            tx.execute(
                "INSERT INTO step_instances(step_id, run_id, definition_node_id, iteration_vector, step_attempt, state, revision)
                 VALUES (?1, ?2, 'n1', '[]', 1, 'awaiting_decision', 1)",
                params![s2.to_string(), r2.to_string()],
            )?;
            for (aid, rid, sid) in [
                (a1, r1, None),
                (a_risk, r_risk, None),
                (a2, r2, Some(s2)),
                (a2_wit, r2_wit, None),
            ] {
                tx.execute(
                    "INSERT INTO actions(
                        action_id, origin_kind, control_principal_id, run_id, step_id, action_type,
                        payload_hash, policy_revision, authority_generation, daemon_epoch, fence,
                        state, reconcile_strategy, revision, created_at_ms, updated_at_ms
                     ) VALUES (?1, 'control_plane', 'u-402', ?2, ?3, 'Act402', ?4, 0, ?5, 0, 0, 'outcome_unknown', 'manual_reconciliation', 1, ?6, ?6)",
                    params![
                        aid.to_string(),
                        rid.to_string(),
                        sid.map(|s| s.to_string()),
                        obj_hash,
                        auth_s,
                        t
                    ],
                )?;
            }
            // Invocation + attempt + invocation-owned outcome_unknown action (guard 6)
            tx.execute(
                "INSERT INTO agents(agent_id, level, project_id, state, revision)
                 VALUES (?1, 'N', ?2, 'active', 1)",
                params![ag1.to_string(), proj.to_string()],
            )?;
            tx.execute(
                "INSERT INTO sessions(session_id, agent_id, revision, state, created_at_ms)
                 VALUES (?1, ?2, 1, 'open', ?3)",
                params![sess1.to_string(), ag1.to_string(), t],
            )?;
            tx.execute(
                "INSERT INTO context_manifests(manifest_id, session_id, base_session_revision, content_hash, schema_version, created_at_ms)
                 VALUES ('cm-402', ?1, 1, ?2, 1, ?3)",
                params![sess1.to_string(), obj_hash, t],
            )?;
            tx.execute(
                "INSERT INTO effective_bundles(bundle_hash, schema_version, role_version_id, workflow_version_id, requested_model_profile_version_id, allowed_model_policy_hash, initial_context_manifest_id, scope_id, scope_revision, content_object_hash)
                 VALUES (?1, 1, 'rv-1', 'wv-402', 'mp-1', ?2, 'cm-402', 'sc-1', 1, ?2)",
                params![bun_hash, obj_hash],
            )?;
            tx.execute(
                "INSERT INTO invocations(invocation_id, agent_id, session_id, trigger_event_id, effective_bundle_hash, context_manifest_id, state, wait_reason, revision, created_at_ms)
                 VALUES (?1, ?2, ?3, ?4, ?5, 'cm-402', 'waiting_durable', 'timer', 1, ?6)",
                params![
                    inv1.to_string(),
                    ag1.to_string(),
                    sess1.to_string(),
                    ev_id,
                    bun_hash,
                    t
                ],
            )?;
            tx.execute(
                "INSERT INTO invocation_attempts(attempt_id, invocation_id, ordinal, authority_generation, daemon_epoch, fence, state, started_at_ms, ended_at_ms)
                 VALUES (?1, ?2, 1, ?3, 0, 0, 'ended', ?4, ?4)",
                params![att1.to_string(), inv1.to_string(), auth_s, t],
            )?;
            tx.execute(
                "INSERT INTO actions(
                    action_id, origin_kind, invocation_id, attempt_id, action_type,
                    payload_hash, policy_revision, authority_generation, daemon_epoch, fence,
                    state, reconcile_strategy, revision, created_at_ms, updated_at_ms
                 ) VALUES (?1, 'invocation', ?2, ?3, 'InvAct402', ?4, 0, ?5, 0, 0, 'outcome_unknown', 'manual_reconciliation', 1, ?6, ?6)",
                params![a3.to_string(), inv1.to_string(), att1.to_string(), obj_hash, auth_s, t],
            )?;
            Ok(())
        })
        .unwrap();

    // --- Temoins SANS disposition : tout doit rester bloque ---
    assert!(matches!(
        store.record_mission_decision(RecordMissionDecisionRequest {
            actor_id: actor.clone(),
            command_id: CommandId::from_u128(0x4020_1001),
            request_id: RequestId::from_u128(0x4020_1001),
            authority_generation: auth,
            mission_id: m1,
            expected_revision: Revision::new(1),
            criteria_revision: Revision::new(1),
            reviewed_revision: Revision::new(1),
            owner_epoch: 0,
            verdict: ClosureVerdict::Accept,
            criteria_satisfied: true,
            evidence_bundle_id: None,
            decided_by_principal_id: String::from("u-402"),
            human_override: false,
            reason: String::from("temoin sans disposition"),
        }),
        Err(StoreError::ActionOutcomeUnknown { .. })
    ));
    let r1_s = r1.to_string();
    let safety_before = store
        .read_snapshot(move |conn, _| super::check_run_safety_before_accept(conn, &r1_s, false));
    assert!(matches!(
        safety_before,
        Err(StoreError::ContractViolation {
            reason: Some(ReasonCode::UnresolvedEffect),
            ..
        })
    ));
    assert!(matches!(
        store.request_correction(RequestCorrectionRequest {
            command_id: CommandId::from_u128(0x4020_1002),
            request_id: RequestId::from_u128(0x4020_1002),
            actor_id: actor.clone(),
            authority_generation: auth,
            decision_id: String::from("dec-wit-step"),
            step_id: s2,
            expected_step_revision: Revision::new(1),
            decided_by_principal_id: String::from("u-402"),
            owner_epoch: None,
            evidence_bundle_id: None,
            reason: String::from("temoin etape"),
            payload: json!({}),
        }),
        Err(StoreError::ActionOutcomeUnknown { .. })
    ));
    assert!(matches!(
        store.resume_run(ResumeRunRequest {
            command_id: CommandId::from_u128(0x4020_1003),
            request_id: RequestId::from_u128(0x4020_1003),
            actor_id: actor.clone(),
            authority_generation: auth,
            run_id: r2_wit,
            expected_revision: Revision::new(1),
            reason: String::from("temoin reprise"),
        }),
        Err(StoreError::ActionOutcomeUnknown { .. })
    ));
    assert!(matches!(
        store.resume_recovered_invocation(ResumeRecoveredInvocationRequest {
            command_id: CommandId::from_u128(0x4020_1004),
            request_id: RequestId::from_u128(0x4020_1004),
            actor_id: actor.clone(),
            authority_generation: auth,
            invocation_id: inv1,
            expected_revision: Revision::new(1),
            reason: String::from("temoin invocation"),
        }),
        Err(StoreError::ActionOutcomeUnknown { .. })
    ));

    // --- Nuance contrat : accept_risk_retry NE doit PAS autoriser Accept mais autorise Fail ---
    resolve_outcome(
        &store,
        &actor,
        a_risk,
        ActionOutcomeDisposition::AcceptRiskRetry,
        0x4020_2001,
    );
    assert!(
        matches!(
            store.record_mission_decision(RecordMissionDecisionRequest {
                actor_id: actor.clone(),
                command_id: CommandId::from_u128(0x4020_2002),
                request_id: RequestId::from_u128(0x4020_2002),
                authority_generation: auth,
                mission_id: m_risk,
                expected_revision: Revision::new(1),
                criteria_revision: Revision::new(1),
                reviewed_revision: Revision::new(1),
                owner_epoch: 0,
                verdict: ClosureVerdict::Accept,
                criteria_satisfied: true,
                evidence_bundle_id: None,
                decided_by_principal_id: String::from("u-402"),
                human_override: false,
                reason: String::from("accept apres accept_risk_retry doit rester refuse"),
            }),
            Err(StoreError::ActionOutcomeUnknown { .. })
        ),
        "CLDB-402: accept_risk_retry ne doit pas autoriser la cloture Accept"
    );
    let r_risk_s = r_risk.to_string();
    assert!(
        matches!(
            store.read_snapshot(move |conn, _| super::check_run_safety_before_accept(
                conn, &r_risk_s, false
            )),
            Err(StoreError::ContractViolation {
                reason: Some(ReasonCode::UnresolvedEffect),
                ..
            })
        ),
        "CLDB-402: check_run_safety_before_accept doit refuser accept_risk_retry"
    );
    let fail_res = store
        .record_mission_decision(RecordMissionDecisionRequest {
            actor_id: actor.clone(),
            command_id: CommandId::from_u128(0x4020_2003),
            request_id: RequestId::from_u128(0x4020_2003),
            authority_generation: auth,
            mission_id: m_risk,
            expected_revision: Revision::new(1),
            criteria_revision: Revision::new(1),
            reviewed_revision: Revision::new(1),
            owner_epoch: 0,
            verdict: ClosureVerdict::Fail,
            criteria_satisfied: false,
            evidence_bundle_id: None,
            decided_by_principal_id: String::from("u-402"),
            human_override: false,
            reason: String::from("echec explicite apres disposition"),
        })
        .expect("CLDB-402: Fail doit passer apres ResolveActionOutcome");
    assert_eq!(fail_res.resulting_subject_state.as_deref(), Some("failed"));

    // --- Effet confirme par preuve : debloque check_run_safety_before_accept, mission Accept et goal Accept ---
    resolve_outcome(
        &store,
        &actor,
        a1,
        ActionOutcomeDisposition::ExternalEffectConfirmedByEvidence,
        0x4020_3001,
    );
    let r1_s2 = r1.to_string();
    store
        .read_snapshot(move |conn, _| super::check_run_safety_before_accept(conn, &r1_s2, false))
        .expect("CLDB-402: check_run_safety_before_accept doit passer apres external_effect_confirmed_by_evidence");

    let m1_ok = store
        .record_mission_decision(RecordMissionDecisionRequest {
            actor_id: actor.clone(),
            command_id: CommandId::from_u128(0x4020_3002),
            request_id: RequestId::from_u128(0x4020_3002),
            authority_generation: auth,
            mission_id: m1,
            expected_revision: Revision::new(1),
            criteria_revision: Revision::new(1),
            reviewed_revision: Revision::new(1),
            owner_epoch: 0,
            verdict: ClosureVerdict::Accept,
            criteria_satisfied: true,
            evidence_bundle_id: None,
            decided_by_principal_id: String::from("u-402"),
            human_override: false,
            reason: String::from("cloture mission apres preuve"),
        })
        .expect("CLDB-402: RecordMissionDecision(Accept) doit passer apres external_effect_confirmed_by_evidence");
    assert_eq!(m1_ok.resulting_subject_state.as_deref(), Some("succeeded"));

    let g1_ok = store
        .record_goal_decision(RecordGoalDecisionRequest {
            actor_id: actor.clone(),
            command_id: CommandId::from_u128(0x4020_3003),
            request_id: RequestId::from_u128(0x4020_3003),
            authority_generation: auth,
            goal_id: g1,
            expected_revision: Revision::new(1),
            criteria_revision: Revision::new(1),
            reviewed_revision: Revision::new(1),
            owner_epoch: 0,
            verdict: ClosureVerdict::Accept,
            criteria_satisfied: true,
            evidence_bundle_id: None,
            decided_by_principal_id: String::from("u-402"),
            human_override: false,
            reason: String::from("cloture objectif apres preuve"),
        })
        .expect("CLDB-402: RecordGoalDecision(Accept) doit passer apres external_effect_confirmed_by_evidence");
    assert_eq!(g1_ok.resulting_subject_state.as_deref(), Some("achieved"));

    // --- Effet abandonne sur run actif : debloque decision etape, pause->Paused, resume->Running, cancel->Cancelled ---
    resolve_outcome(
        &store,
        &actor,
        a2,
        ActionOutcomeDisposition::AbandonEffect,
        0x4020_4001,
    );
    let step_ok = store
        .request_correction(RequestCorrectionRequest {
            command_id: CommandId::from_u128(0x4020_4002),
            request_id: RequestId::from_u128(0x4020_4002),
            actor_id: actor.clone(),
            authority_generation: auth,
            decision_id: String::from("dec-ok-step"),
            step_id: s2,
            expected_step_revision: Revision::new(1),
            decided_by_principal_id: String::from("u-402"),
            owner_epoch: None,
            evidence_bundle_id: None,
            reason: String::from("correction apres abandon"),
            payload: json!({}),
        })
        .expect("CLDB-402: RequestCorrection doit passer apres AbandonEffect");
    assert_eq!(step_ok.step_state, StepState::Blocked);

    let paused = store
        .pause_run(PauseRunRequest {
            command_id: CommandId::from_u128(0x4020_4003),
            request_id: RequestId::from_u128(0x4020_4003),
            actor_id: actor.clone(),
            authority_generation: auth,
            run_id: r2,
            expected_revision: Revision::new(2),
            activities_reconciled: true,
            reason: String::from("pause apres abandon"),
        })
        .expect("CLDB-402: PauseRun doit reussir");
    assert_eq!(
        paused.state,
        RunState::Paused,
        "CLDB-402: PauseRun doit atteindre Paused (pas Blocked) apres AbandonEffect"
    );
    assert!(paused.pending_reconciliation_action_ids.is_empty());

    let resumed = store
        .resume_run(ResumeRunRequest {
            command_id: CommandId::from_u128(0x4020_4004),
            request_id: RequestId::from_u128(0x4020_4004),
            actor_id: actor.clone(),
            authority_generation: auth,
            run_id: r2,
            expected_revision: paused.revision,
            reason: String::from("reprise apres abandon"),
        })
        .expect("CLDB-402: ResumeRun doit passer apres AbandonEffect");
    assert_eq!(resumed.state, RunState::Running);

    let cancelled = store
        .cancel_run(CancelRunRequest {
            command_id: CommandId::from_u128(0x4020_4005),
            request_id: RequestId::from_u128(0x4020_4005),
            actor_id: actor.clone(),
            authority_generation: auth,
            run_id: r2,
            expected_revision: resumed.revision,
            reconcile_immediately: true,
            reason: String::from("annulation apres abandon"),
        })
        .expect("CLDB-402: CancelRun doit reussir");
    assert_eq!(
        cancelled.state,
        RunState::Cancelled,
        "CLDB-402: CancelRun doit atteindre Cancelled (pas Cancelling) apres AbandonEffect"
    );

    // --- Effet abandonne sur invocation : debloque ResumeRecoveredInvocation ---
    resolve_outcome(
        &store,
        &actor,
        a3,
        ActionOutcomeDisposition::AbandonEffect,
        0x4020_5001,
    );
    let inv_ok = store
        .resume_recovered_invocation(ResumeRecoveredInvocationRequest {
            command_id: CommandId::from_u128(0x4020_5002),
            request_id: RequestId::from_u128(0x4020_5002),
            actor_id: actor.clone(),
            authority_generation: auth,
            invocation_id: inv1,
            expected_revision: Revision::new(1),
            reason: String::from("reprise invocation apres abandon"),
        })
        .expect("CLDB-402: ResumeRecoveredInvocation doit passer apres AbandonEffect");
    assert_eq!(inv_ok.state, "queued");
}
