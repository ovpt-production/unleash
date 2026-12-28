// SPDX-License-Identifier: Apache-2.0
#![allow(clippy::too_many_lines)]
#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing
)]

use std::sync::Arc;

use serde_json::Map;
use unleash_domain::{
    ActionId, ActionState, ActorId, CommandId, CompletionPolicy, IdGeneratorPort as _, MissionId,
    MissionState, ProjectId, ReconcileOutcome, RequestId, Revision, RunId, RunState, Sha256Digest,
};
use unleash_protocol::{CommandEnvelope, ProtocolVersion, ReceiptState};

use crate::workflow_simulations::{PauseRunRequest, ResumeRunRequest};
use crate::{
    ActionOutcomeDisposition, AggregateKind, CallerAuthority, CallerRole, CommandMutation,
    CommitCommandRequest, CommitOutcome, StoreConfig, UnleashStore, WriteCriticality,
};

fn make_envelope(
    ids: &unleash_testkit::DeterministicIdGenerator,
    auth: unleash_domain::AuthorityGeneration,
    command_id: CommandId,
    project_id: Option<ProjectId>,
    aggregate_id: uuid::Uuid,
    expected_revision: Revision,
    command_type: &str,
) -> CommandEnvelope {
    CommandEnvelope {
        protocol_version: ProtocolVersion,
        request_id: RequestId::from_uuid(ids.new_uuid()),
        command_id,
        authority_generation: auth,
        actor_ref: Some("user:louis".to_owned()),
        project_id,
        aggregate_id,
        expected_revision,
        command_type: command_type.to_owned(),
        payload: Map::new(),
    }
}

fn commit_ok(store: &UnleashStore, req: CommitCommandRequest) {
    match store.commit_command(req).expect("commit_command") {
        CommitOutcome::Committed(_) | CommitOutcome::IdempotentReplay(_) => {}
    }
}

fn seed_running_run_with_unknown_action(
    store: &UnleashStore,
    ids: &unleash_testkit::DeterministicIdGenerator,
    auth: unleash_domain::AuthorityGeneration,
    admin: &ActorId,
    project_id: ProjectId,
    mission_id: MissionId,
    wf_ver: &str,
) -> (RunId, ActionId) {
    let run_id = RunId::from_uuid(ids.new_uuid());
    let bundle_hash = Sha256Digest::from_bytes(b"bundle-403");
    commit_ok(
        store,
        CommitCommandRequest {
            actor_id: admin.clone(),
            envelope: make_envelope(
                ids,
                auth,
                ids.new_command_id(),
                Some(project_id),
                run_id.as_uuid(),
                Revision::INITIAL,
                "CreateWorkflowRun",
            ),
            target_aggregate: AggregateKind::WorkflowRun,
            operation_id: None,
            receipt_state: ReceiptState::Completed,
            result_ref: None,
            retention_days_override: None,
            fence_assertion: None,
            mutation: CommandMutation::CreateWorkflowRun {
                run_id,
                mission_id,
                workflow_version_id: wf_ver.to_owned(),
                purpose: "operational".to_owned(),
                candidate_ref: None,
                predecessor_run_id: None,
                selection_reason: "primary".to_owned(),
                effective_bundle_hash: bundle_hash,
            },
            events: vec![],
            capacity_reservations: vec![],
            budget_reservations: vec![],
        },
    );
    commit_ok(
        store,
        CommitCommandRequest {
            actor_id: admin.clone(),
            envelope: make_envelope(
                ids,
                auth,
                ids.new_command_id(),
                Some(project_id),
                run_id.as_uuid(),
                Revision::new(1),
                "StartRunFixture",
            ),
            target_aggregate: AggregateKind::WorkflowRun,
            operation_id: None,
            receipt_state: ReceiptState::Completed,
            result_ref: None,
            retention_days_override: None,
            fence_assertion: None,
            mutation: CommandMutation::TransitionWorkflowRun {
                run_id,
                target_state: RunState::Running,
                ended_at_ms: None,
            },
            events: vec![],
            capacity_reservations: vec![],
            budget_reservations: vec![],
        },
    );
    let act_id = ActionId::from_uuid(ids.new_uuid());
    commit_ok(
        store,
        CommitCommandRequest {
            actor_id: admin.clone(),
            envelope: make_envelope(
                ids,
                auth,
                ids.new_command_id(),
                Some(project_id),
                act_id.as_uuid(),
                Revision::INITIAL,
                "CreateAction",
            ),
            target_aggregate: AggregateKind::Action,
            operation_id: None,
            receipt_state: ReceiptState::Completed,
            result_ref: None,
            retention_days_override: None,
            fence_assertion: None,
            mutation: CommandMutation::CreateGovernedAction {
                action_id: act_id,
                origin_kind: "control_plane".to_owned(),
                control_principal_id: Some("p-louis".to_owned()),
                project_id: Some(project_id),
                scope_key: Some(format!("run:{run_id}")),
                run_id: Some(run_id),
                step_id: None,
                invocation_id: None,
                attempt_id: None,
                replay_worker_id: None,
                action_type: "git_publish".to_owned(),
                payload_hash: Sha256Digest::from_bytes(b"cldb-403-action"),
                reconcile_strategy: "observe_then_decide".to_owned(),
                policy_revision: 1,
                resource_lease_id: None,
                approval_scope: None,
                initial_state: ActionState::OutcomeUnknown,
                subject: None,
            },
            events: vec![],
            capacity_reservations: vec![],
            budget_reservations: vec![],
        },
    );
    (run_id, act_id)
}

fn read_run_state_and_paused_events(store: &UnleashStore, run_id: RunId) -> (String, i64, i64) {
    store
        .read_snapshot(|conn, _| {
            let (state, rev): (String, i64) = conn.query_row(
                "SELECT state, revision FROM workflow_runs WHERE run_id = ?1",
                [run_id.to_string()],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )?;
            let paused_events: i64 = conn.query_row(
                "SELECT COUNT(*) FROM events
                 WHERE aggregate_type = 'workflow_run'
                   AND aggregate_id = ?1
                   AND event_type = 'RunPaused'",
                [run_id.to_string()],
                |r| r.get(0),
            )?;
            Ok((state, rev, paused_events))
        })
        .expect("read run state")
}

#[test]
fn cldb_403_pause_demandee_conservee_apres_resolution_ou_reconciliation_action() {
    let dir = tempfile::tempdir().expect("tempdir");
    let ids = Arc::new(unleash_testkit::DeterministicIdGenerator::new(0xC1D8_0403));
    let mut cfg = StoreConfig::new(dir.path());
    cfg.id_generator = ids.clone();
    let store = UnleashStore::open(cfg).expect("open store");
    store
        .register_principal("p-louis", "user", "user:louis")
        .expect("register principal");
    let auth = store.active_authority_generation().expect("auth");
    let admin = ActorId::new("user:louis").expect("actor");
    let human = CallerAuthority {
        actor_id: admin.clone(),
        role: CallerRole::HumanOperator,
    };

    let project_id = ProjectId::from_uuid(ids.new_uuid());
    commit_ok(
        &store,
        CommitCommandRequest {
            actor_id: admin.clone(),
            envelope: make_envelope(
                &ids,
                auth,
                ids.new_command_id(),
                Some(project_id),
                project_id.as_uuid(),
                Revision::INITIAL,
                "CreateProject",
            ),
            target_aggregate: AggregateKind::Project,
            operation_id: None,
            receipt_state: ReceiptState::Completed,
            result_ref: None,
            retention_days_override: None,
            fence_assertion: None,
            mutation: CommandMutation::CreateProject {
                project_id,
                name: "proj-403".to_owned(),
                weight: 1,
            },
            events: vec![],
            capacity_reservations: vec![],
            budget_reservations: vec![],
        },
    );

    let mission_id = MissionId::from_uuid(ids.new_uuid());
    commit_ok(
        &store,
        CommitCommandRequest {
            actor_id: admin.clone(),
            envelope: make_envelope(
                &ids,
                auth,
                ids.new_command_id(),
                Some(project_id),
                mission_id.as_uuid(),
                Revision::INITIAL,
                "CreateMission",
            ),
            target_aggregate: AggregateKind::Mission,
            operation_id: None,
            receipt_state: ReceiptState::Completed,
            result_ref: None,
            retention_days_override: None,
            fence_assertion: None,
            mutation: CommandMutation::CreateMission {
                mission_id,
                goal_id: None,
                project_id,
                owner_principal_id: Some("p-louis".to_owned()),
                owner_agent_id: None,
                completion_policy: CompletionPolicy::Mechanical,
                state: MissionState::Ready,
            },
            events: vec![],
            capacity_reservations: vec![],
            budget_reservations: vec![],
        },
    );

    let wf_ver = "wf-403-v1".to_owned();
    let bh = Sha256Digest::from_bytes(b"bundle-403").as_prefixed_str();
    store
        .execute_in_writer_tx(WriteCriticality::Critical, {
            let wf_ver = wf_ver.clone();
            move |tx, now| {
                tx.execute(
                    "INSERT INTO workflow_versions(workflow_version_id, schema_version, visibility, content_hash, created_at_ms)
                     VALUES (?1, 1, 'published', ?2, ?3)",
                    rusqlite::params![wf_ver, bh, now.as_i64()],
                )?;
                Ok(())
            }
        })
        .expect("insert workflow version");

    // 1) Run A : PauseRun sur action outcome_unknown -> blocked, puis ResolveActionOutcome -> doit devenir paused + RunPaused, puis ResumeRun -> running.
    let (run_a, act_a) = seed_running_run_with_unknown_action(
        &store, &ids, auth, &admin, project_id, mission_id, &wf_ver,
    );
    let pause_a = store
        .pause_run(PauseRunRequest {
            command_id: ids.new_command_id(),
            request_id: RequestId::from_uuid(ids.new_uuid()),
            actor_id: admin.clone(),
            authority_generation: auth,
            run_id: run_a,
            expected_revision: Revision::new(2),
            activities_reconciled: true,
            reason: "pause opérateur cldb-403".to_owned(),
        })
        .expect("pause run A");
    assert_eq!(pause_a.state, RunState::Blocked);

    commit_ok(
        &store,
        CommitCommandRequest {
            actor_id: admin.clone(),
            envelope: make_envelope(
                &ids,
                auth,
                ids.new_command_id(),
                Some(project_id),
                act_a.as_uuid(),
                Revision::new(1),
                "ResolveActionOutcome",
            ),
            target_aggregate: AggregateKind::Action,
            operation_id: None,
            receipt_state: ReceiptState::Completed,
            result_ref: None,
            retention_days_override: None,
            fence_assertion: None,
            mutation: CommandMutation::ResolveActionOutcome {
                action_id: act_a,
                caller: human.clone(),
                disposition: ActionOutcomeDisposition::AbandonEffect,
                reason: "action abandonnée après vérification".to_owned(),
                evidence_ref: Some("manual:403".to_owned()),
            },
            events: vec![],
            capacity_reservations: vec![],
            budget_reservations: vec![],
        },
    );

    let (state_a, _, paused_ev_a) = read_run_state_and_paused_events(&store, run_a);
    assert_eq!(
        state_a, "paused",
        "après PauseRun puis ResolveActionOutcome, le run doit passer à paused (et non running)"
    );
    assert_eq!(
        paused_ev_a, 1,
        "un événement RunPaused doit être émis lors du passage en pause"
    );

    // 2) Run B : PauseRun sur action outcome_unknown -> blocked, puis ReconcileAction -> doit devenir paused + RunPaused, puis ResumeRun -> running.
    let (run_b, act_b) = seed_running_run_with_unknown_action(
        &store, &ids, auth, &admin, project_id, mission_id, &wf_ver,
    );
    let pause_b = store
        .pause_run(PauseRunRequest {
            command_id: ids.new_command_id(),
            request_id: RequestId::from_uuid(ids.new_uuid()),
            actor_id: admin.clone(),
            authority_generation: auth,
            run_id: run_b,
            expected_revision: Revision::new(2),
            activities_reconciled: true,
            reason: "pause opérateur reconcile cldb-403".to_owned(),
        })
        .expect("pause run B");
    assert_eq!(pause_b.state, RunState::Blocked);

    commit_ok(
        &store,
        CommitCommandRequest {
            actor_id: admin.clone(),
            envelope: make_envelope(
                &ids,
                auth,
                ids.new_command_id(),
                Some(project_id),
                act_b.as_uuid(),
                Revision::new(1),
                "ReconcileAction",
            ),
            target_aggregate: AggregateKind::Action,
            operation_id: None,
            receipt_state: ReceiptState::Completed,
            result_ref: None,
            retention_days_override: None,
            fence_assertion: None,
            mutation: CommandMutation::ReconcileAction {
                action_id: act_b,
                caller: human.clone(),
                outcome: ReconcileOutcome::ConfirmedFailureNoEffect,
                evidence_digest: Some(Sha256Digest::from_bytes(b"ev-403")),
                receipt_hash: None,
                reason: "échec confirmé sans effet".to_owned(),
                expected_source_epoch: None,
                expected_source_fence: None,
            },
            events: vec![],
            capacity_reservations: vec![],
            budget_reservations: vec![],
        },
    );
    let (state_b, rev_b, paused_ev_b) = read_run_state_and_paused_events(&store, run_b);
    assert_eq!(
        state_b, "paused",
        "après PauseRun puis ReconcileAction, le run doit passer à paused"
    );
    assert_eq!(paused_ev_b, 1);

    let resumed_b = store
        .resume_run(ResumeRunRequest {
            command_id: ids.new_command_id(),
            request_id: RequestId::from_uuid(ids.new_uuid()),
            actor_id: admin.clone(),
            authority_generation: auth,
            run_id: run_b,
            expected_revision: Revision::new(u64::try_from(rev_b).expect("rev")),
            reason: "reprise explicite".to_owned(),
        })
        .expect("resume run B");
    assert_eq!(resumed_b.state, RunState::Running);

    // 3) Témoin C : run bloqué SANS intention de pause -> doit continuer à repasser à running.
    let (run_c, act_c) = seed_running_run_with_unknown_action(
        &store, &ids, auth, &admin, project_id, mission_id, &wf_ver,
    );
    commit_ok(
        &store,
        CommitCommandRequest {
            actor_id: admin.clone(),
            envelope: make_envelope(
                &ids,
                auth,
                ids.new_command_id(),
                Some(project_id),
                run_c.as_uuid(),
                Revision::new(2),
                "BlockRunWithoutPause",
            ),
            target_aggregate: AggregateKind::WorkflowRun,
            operation_id: None,
            receipt_state: ReceiptState::Completed,
            result_ref: None,
            retention_days_override: None,
            fence_assertion: None,
            mutation: CommandMutation::TransitionWorkflowRun {
                run_id: run_c,
                target_state: RunState::Blocked,
                ended_at_ms: None,
            },
            events: vec![],
            capacity_reservations: vec![],
            budget_reservations: vec![],
        },
    );
    commit_ok(
        &store,
        CommitCommandRequest {
            actor_id: admin.clone(),
            envelope: make_envelope(
                &ids,
                auth,
                ids.new_command_id(),
                Some(project_id),
                act_c.as_uuid(),
                Revision::new(1),
                "ResolveActionOutcome",
            ),
            target_aggregate: AggregateKind::Action,
            operation_id: None,
            receipt_state: ReceiptState::Completed,
            result_ref: None,
            retention_days_override: None,
            fence_assertion: None,
            mutation: CommandMutation::ResolveActionOutcome {
                action_id: act_c,
                caller: human,
                disposition: ActionOutcomeDisposition::AbandonEffect,
                reason: "résolution sans pause".to_owned(),
                evidence_ref: None,
            },
            events: vec![],
            capacity_reservations: vec![],
            budget_reservations: vec![],
        },
    );
    let (state_c, _, paused_ev_c) = read_run_state_and_paused_events(&store, run_c);
    assert_eq!(
        state_c, "running",
        "témoin : un run bloqué sans intention de pause doit repasser à running"
    );
    assert_eq!(paused_ev_c, 0);
}
