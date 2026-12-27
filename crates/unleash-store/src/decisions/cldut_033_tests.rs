// SPDX-License-Identifier: Apache-2.0
#![expect(
    clippy::unwrap_used,
    reason = "Assertions deterministes de tests unitaires CLDUT-033"
)]

use std::collections::BTreeSet;

use rusqlite::{Connection, params};
use tempfile::tempdir;
use unleash_domain::{
    ActionId, ActorId, AgentId, AgentLevel, AuthorityGeneration, CommandId, GoalId, InvocationId,
    MissionId, ModelPolicy, ProjectId, RequestId, Revision, Sha256Digest, TimestampMs,
};
use unleash_protocol::ReasonCode;
use uuid::Uuid;

use super::*;
use crate::config::StoreConfig;
use crate::conversations::CompletionPolicy;
use crate::policies_secrets::{CallerAuthority, CallerRole};

fn open_decisions_db() -> (
    Connection,
    tempfile::TempDir,
    StoreConfig,
    AuthorityGeneration,
) {
    let dir = tempdir().unwrap();
    let cfg = StoreConfig::new(dir.path());
    let conn = Connection::open_in_memory().unwrap();
    conn.execute_batch("PRAGMA foreign_keys = OFF;").unwrap();
    conn.execute_batch(include_str!("../schema.sql")).unwrap();
    let auth = AuthorityGeneration::from_u128(0x3300_0001);
    let stream_id = Uuid::from_u128(0x3300_0002);
    conn.execute(
        "INSERT INTO daemon_state
         (singleton, owner_uid, authority_generation, daemon_epoch, daemon_instance_id,
          boot_identity, stream_id, schema_version, mode, revision, started_at_ms)
         VALUES (1, 501, ?1, 1, '00000000-0000-0000-0000-000000003301', 'boot-1', ?2, 39, 'ready', 1, 1700000000000)",
        params![auth.to_string(), stream_id.to_string()],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO principals(principal_id, principal_kind, actor_id, state, created_at_ms)
         VALUES ('user:alice', 'user', 'uid:alice', 'active', 1700000000000),
                ('user:bob', 'user', 'uid:bob', 'active', 1700000000000),
                ('agent:a1', 'agent', 'agent:a1', 'active', 1700000000000),
                ('system:mech', 'system', 'system:mech', 'active', 1700000000000)",
        [],
    )
    .unwrap();
    (conn, dir, cfg, auth)
}

fn seed_goal(
    tx: &Transaction<'_>,
    project_id: ProjectId,
    goal_id: GoalId,
    state: &str,
    policy: &str,
    owner_epoch: i64,
    rev: i64,
) {
    tx.execute(
        "INSERT OR IGNORE INTO projects(project_id, name, weight, state, revision, created_at_ms, updated_at_ms)
         VALUES (?1, 'Proj Decisions', 1, 'active', 1, 1700000000000, 1700000000000)",
        [project_id.to_string()],
    )
    .unwrap();
    tx.execute(
        "INSERT INTO goals(goal_id, project_id, owner_kind, owner_user_id, owner_epoch,
                           completion_policy, state, definition_ref, revision, created_at_ms)
         VALUES (?1, ?2, 'user', 'user:alice', ?3, ?4, ?5, 'def:g', ?6, 1700000000000)",
        params![
            goal_id.to_string(),
            project_id.to_string(),
            owner_epoch,
            policy,
            state,
            rev
        ],
    )
    .unwrap();
}

fn seed_mission(
    tx: &Transaction<'_>,
    project_id: ProjectId,
    mission_id: MissionId,
    state: &str,
    policy: &str,
    rev: i64,
    assign_epoch: i64,
) {
    tx.execute(
        "INSERT OR IGNORE INTO projects(project_id, name, weight, state, revision, created_at_ms, updated_at_ms)
         VALUES (?1, 'Proj Missions', 1, 'active', 1, 1700000000000, 1700000000000)",
        [project_id.to_string()],
    )
    .unwrap();
    tx.execute(
        "INSERT INTO missions(mission_id, project_id, owner_kind, owner_user_id, completion_policy, state, revision)
         VALUES (?1, ?2, 'user', 'user:alice', ?3, ?4, ?5)",
        params![
            mission_id.to_string(),
            project_id.to_string(),
            policy,
            state,
            rev
        ],
    )
    .unwrap();
    if assign_epoch > 0 {
        tx.execute(
            "INSERT INTO mission_assignments(assignment_id, mission_id, agent_id, role_version_id,
                                             scope_id, scope_revision, assignment_epoch, state, revision)
             VALUES (?1, ?2, 'ag-1', 'rv-1', 'sc-1', 1, ?3, 'active', 1)",
            params![Uuid::from_u128(mission_id.as_uuid().as_u128() ^ 0x99).to_string(), mission_id.to_string(), assign_epoch],
        )
        .unwrap();
    }
}

fn seed_open_chain(tx: &Transaction<'_>, subject_kind: &str, subject_id: &str) {
    tx.execute(
        "INSERT INTO decision_chains(decision_chain_id, subject_kind, subject_id, category, policy_version,
                                     consecutive_turns, cumulative_turns, reserved_turns, state, revision)
         VALUES (?1, ?2, ?3, ?4, ?5, 1, 1, 0, 'open', 1)",
        params![
            Uuid::from_u128(Uuid::parse_str(subject_id).map(|u| u.as_u128() ^ 0xCC00_0000).unwrap_or(0x33CC_0001)).to_string(),
            subject_kind,
            subject_id,
            MANAGER_DECISION_CATEGORY,
            DECISION_CHAIN_POLICY_VERSION
        ],
    )
    .unwrap();
}

fn sample_closure_snap() -> ClosureCheckSnapshot {
    ClosureCheckSnapshot {
        subject_kind: "goal".to_owned(),
        policy: CompletionPolicy::Human,
        subject_state: "active".to_owned(),
        expected_revision: Revision::new(1),
        reviewed_revision: Revision::new(1),
        current_revision: Revision::new(1),
        expected_owner_epoch: 0,
        current_owner_epoch: 0,
        subject_owner_user_id: Some("user:alice".to_owned()),
        subject_owner_agent_id: None,
        model_policy: ModelPolicy::AllowedBounded,
        verdict: ClosureVerdict::Accept,
        criteria_satisfied: true,
        unresolved_action_id: None,
        is_quiescent: true,
        decider_principal_id: "user:alice".to_owned(),
        decider_principal_kind: "user".to_owned(),
        human_override: false,
        reason: "criteres verifies".to_owned(),
    }
}

#[test]
fn cldut_033_goal_decision_approbation_rejeu_divergence_et_terminal_immuable() {
    let (mut conn, _dir, cfg, auth) = open_decisions_db();
    let project = ProjectId::from_u128(0x3310);
    let goal_accept = GoalId::from_u128(0x3311);
    let goal_rework = GoalId::from_u128(0x3312);
    let goal_blocked = GoalId::from_u128(0x3313);
    let now = TimestampMs::new(1_700_000_001_000);

    let tx = conn.transaction().unwrap();
    seed_goal(&tx, project, goal_accept, "active", "human", 2, 1);
    seed_open_chain(&tx, "goal", &goal_accept.to_string());
    seed_goal(&tx, project, goal_rework, "active", "mechanical", 0, 1);
    seed_open_chain(&tx, "goal", &goal_rework.to_string());
    seed_goal(&tx, project, goal_blocked, "blocked", "human", 0, 1);
    seed_open_chain(&tx, "goal", &goal_blocked.to_string());

    let req = RecordGoalDecisionRequest {
        actor_id: ActorId::new("uid:alice").unwrap(),
        command_id: CommandId::from_u128(0x33A1),
        request_id: RequestId::from_u128(0x33B1),
        authority_generation: auth,
        goal_id: goal_accept,
        expected_revision: Revision::new(1),
        criteria_revision: Revision::new(1),
        reviewed_revision: Revision::new(1),
        owner_epoch: 2,
        verdict: ClosureVerdict::Accept,
        criteria_satisfied: true,
        evidence_bundle_id: Some("ev-bundle-1".to_owned()),
        decided_by_principal_id: "user:alice".to_owned(),
        human_override: false,
        reason: "objectif atteint".to_owned(),
    };
    let digest = compute_request_command_digest("RecordGoalDecision", &req).unwrap();

    // Approbation initiale -> goal passe a achieved.
    let res1 = tx_record_goal_decision(
        &tx,
        &cfg,
        now,
        &req,
        digest,
        baseline_closure_check,
        &STORE_FALLBACK_PROGRESS_POLICY,
    )
    .unwrap();
    assert!(!res1.replayed);
    assert_eq!(res1.resulting_subject_state.as_deref(), Some("achieved"));

    // Lecture par ID et pagination filtree.
    let fetched = read_decision_conn(&tx, res1.decision.decision_id).unwrap();
    assert_eq!(fetched.decision_kind, DomainDecisionKind::GoalDecision);
    assert!(matches!(
        read_decision_conn(&tx, Uuid::from_u128(0xDEAD)),
        Err(StoreError::NotFound(_))
    ));

    // Rejeu exact du meme command_id -> replayed=true, meme decision.
    let replay = tx_record_goal_decision(
        &tx,
        &cfg,
        now,
        &req,
        digest,
        baseline_closure_check,
        &STORE_FALLBACK_PROGRESS_POLICY,
    )
    .unwrap();
    assert!(replay.replayed);
    assert_eq!(replay.decision.decision_id, res1.decision.decision_id);

    // Reutilisation du meme command_id avec charge MODIFIEE -> IdempotencyConflict.
    let mut modified_req = req.clone();
    modified_req.reason = "motif altere apres coup".to_owned();
    let modified_digest =
        compute_request_command_digest("RecordGoalDecision", &modified_req).unwrap();
    assert!(matches!(
        tx_record_goal_decision(
            &tx,
            &cfg,
            now,
            &modified_req,
            modified_digest,
            baseline_closure_check,
            &STORE_FALLBACK_PROGRESS_POLICY,
        ),
        Err(StoreError::IdempotencyConflict { .. })
    ));

    // Nouvelle commande sur un goal deja terminal -> TerminalImmutable.
    let mut second_cmd = req.clone();
    second_cmd.command_id = CommandId::from_u128(0x33A2);
    second_cmd.expected_revision = Revision::new(2);
    second_cmd.reviewed_revision = Revision::new(2);
    let d2 = compute_request_command_digest("RecordGoalDecision", &second_cmd).unwrap();
    assert!(matches!(
        tx_record_goal_decision(
            &tx,
            &cfg,
            now,
            &second_cmd,
            d2,
            baseline_closure_check,
            &STORE_FALLBACK_PROGRESS_POLICY,
        ),
        Err(StoreError::ContractViolation {
            reason: Some(ReasonCode::TerminalImmutable),
            ..
        })
    ));

    // Rework non-humain (system:mech) sur goal active + Rework humain sur goal blocked + Escalate.
    let req_rework = RecordGoalDecisionRequest {
        actor_id: ActorId::new("system:mech").unwrap(),
        command_id: CommandId::from_u128(0x33A3),
        request_id: RequestId::from_u128(0x33B3),
        authority_generation: auth,
        goal_id: goal_rework,
        expected_revision: Revision::new(1),
        criteria_revision: Revision::new(1),
        reviewed_revision: Revision::new(1),
        owner_epoch: 0,
        verdict: ClosureVerdict::Rework,
        criteria_satisfied: false,
        evidence_bundle_id: None,
        decided_by_principal_id: "system:mech".to_owned(),
        human_override: false,
        reason: "reprise demandee".to_owned(),
    };
    let rw_res = tx_record_goal_decision(
        &tx,
        &cfg,
        now,
        &req_rework,
        compute_request_command_digest("RecordGoalDecision", &req_rework).unwrap(),
        baseline_closure_check,
        &STORE_FALLBACK_PROGRESS_POLICY,
    )
    .unwrap();
    assert_eq!(rw_res.resulting_subject_state.as_deref(), Some("active"));

    let req_blk_rework = RecordGoalDecisionRequest {
        actor_id: ActorId::new("uid:alice").unwrap(),
        command_id: CommandId::from_u128(0x33A4),
        request_id: RequestId::from_u128(0x33B4),
        authority_generation: auth,
        goal_id: goal_blocked,
        expected_revision: Revision::new(1),
        criteria_revision: Revision::new(1),
        reviewed_revision: Revision::new(1),
        owner_epoch: 0,
        verdict: ClosureVerdict::Rework,
        criteria_satisfied: false,
        evidence_bundle_id: None,
        decided_by_principal_id: "user:alice".to_owned(),
        human_override: false,
        reason: "reprise sous blocage".to_owned(),
    };
    let blk_res = tx_record_goal_decision(
        &tx,
        &cfg,
        now,
        &req_blk_rework,
        compute_request_command_digest("RecordGoalDecision", &req_blk_rework).unwrap(),
        baseline_closure_check,
        &STORE_FALLBACK_PROGRESS_POLICY,
    )
    .unwrap();
    assert_eq!(blk_res.resulting_subject_state.as_deref(), Some("blocked"));

    // Escalate sur goal_rework (rev 2) -> blocked.
    let req_esc = RecordGoalDecisionRequest {
        command_id: CommandId::from_u128(0x33A5),
        expected_revision: Revision::new(2),
        reviewed_revision: Revision::new(2),
        verdict: ClosureVerdict::Escalate,
        reason: "escalade".to_owned(),
        ..req_rework
    };
    let esc_res = tx_record_goal_decision(
        &tx,
        &cfg,
        now,
        &req_esc,
        compute_request_command_digest("RecordGoalDecision", &req_esc).unwrap(),
        baseline_closure_check,
        &STORE_FALLBACK_PROGRESS_POLICY,
    )
    .unwrap();
    assert_eq!(esc_res.resulting_subject_state.as_deref(), Some("blocked"));

    let page = list_decisions_conn(
        &tx,
        &ListDecisionsQuery {
            project_id: Some(project),
            decision_kind: Some(DomainDecisionKind::GoalDecision),
            subject_kind: Some("goal".to_owned()),
            subject_id: None,
            verdict: None,
            limit: Some(2),
            offset: Some(0),
        },
    )
    .unwrap();
    assert_eq!(page.total, 4);
    assert_eq!(page.items.len(), 2);
    assert_eq!(page.next_offset, Some(2));
}

#[test]
fn cldut_033_mission_decision_approbation_rejeu_epoch_et_transitions() {
    let (mut conn, _dir, cfg, auth) = open_decisions_db();
    let project = ProjectId::from_u128(0x3320);
    let m_ok = MissionId::from_u128(0x3321);
    let m_rw = MissionId::from_u128(0x3322);
    let m_blk = MissionId::from_u128(0x3323);
    let now = TimestampMs::new(1_700_000_002_000);

    let tx = conn.transaction().unwrap();
    seed_mission(&tx, project, m_ok, "active", "human", 1, 3);
    seed_open_chain(&tx, "mission", &m_ok.to_string());
    seed_mission(&tx, project, m_rw, "active", "mechanical", 1, 0);
    seed_open_chain(&tx, "mission", &m_rw.to_string());
    seed_mission(&tx, project, m_blk, "blocked", "human", 1, 0);
    seed_open_chain(&tx, "mission", &m_blk.to_string());

    let req = RecordMissionDecisionRequest {
        actor_id: ActorId::new("uid:alice").unwrap(),
        command_id: CommandId::from_u128(0x33C1),
        request_id: RequestId::from_u128(0x33D1),
        authority_generation: auth,
        mission_id: m_ok,
        expected_revision: Revision::new(1),
        criteria_revision: Revision::new(1),
        reviewed_revision: Revision::new(1),
        owner_epoch: 2, // perime (attendu 3)
        verdict: ClosureVerdict::Accept,
        criteria_satisfied: true,
        evidence_bundle_id: None,
        decided_by_principal_id: "user:alice".to_owned(),
        human_override: false,
        reason: "cloture".to_owned(),
    };

    // owner_epoch perime -> OwnerEpochChanged.
    assert!(matches!(
        tx_record_mission_decision(
            &tx,
            &cfg,
            now,
            &req,
            compute_request_command_digest("RecordMissionDecision", &req).unwrap(),
            baseline_closure_check,
            &STORE_FALLBACK_PROGRESS_POLICY,
        ),
        Err(StoreError::ContractViolation {
            reason: Some(ReasonCode::OwnerEpochChanged),
            ..
        })
    ));

    // Avec le bon owner_epoch -> succeeded + rejeu idempotent.
    let mut valid = req;
    valid.owner_epoch = 3;
    let digest = compute_request_command_digest("RecordMissionDecision", &valid).unwrap();
    let res1 = tx_record_mission_decision(
        &tx,
        &cfg,
        now,
        &valid,
        digest,
        baseline_closure_check,
        &STORE_FALLBACK_PROGRESS_POLICY,
    )
    .unwrap();
    assert_eq!(res1.resulting_subject_state.as_deref(), Some("succeeded"));
    let replay = tx_record_mission_decision(
        &tx,
        &cfg,
        now,
        &valid,
        digest,
        baseline_closure_check,
        &STORE_FALLBACK_PROGRESS_POLICY,
    )
    .unwrap();
    assert!(replay.replayed);

    // Rework (system:mech) -> active, puis Escalate -> blocked, puis Fail -> failed.
    let mut rw_req = RecordMissionDecisionRequest {
        actor_id: ActorId::new("system:mech").unwrap(),
        command_id: CommandId::from_u128(0x33C2),
        request_id: RequestId::from_u128(0x33D2),
        authority_generation: auth,
        mission_id: m_rw,
        expected_revision: Revision::new(1),
        criteria_revision: Revision::new(1),
        reviewed_revision: Revision::new(1),
        owner_epoch: 0,
        verdict: ClosureVerdict::Rework,
        criteria_satisfied: false,
        evidence_bundle_id: None,
        decided_by_principal_id: "system:mech".to_owned(),
        human_override: false,
        reason: "reprise".to_owned(),
    };
    let r_rw = tx_record_mission_decision(
        &tx,
        &cfg,
        now,
        &rw_req,
        compute_request_command_digest("RecordMissionDecision", &rw_req).unwrap(),
        baseline_closure_check,
        &STORE_FALLBACK_PROGRESS_POLICY,
    )
    .unwrap();
    assert_eq!(r_rw.resulting_subject_state.as_deref(), Some("active"));

    rw_req.command_id = CommandId::from_u128(0x33C3);
    rw_req.expected_revision = Revision::new(2);
    rw_req.reviewed_revision = Revision::new(2);
    rw_req.verdict = ClosureVerdict::Fail;
    let r_fail = tx_record_mission_decision(
        &tx,
        &cfg,
        now,
        &rw_req,
        compute_request_command_digest("RecordMissionDecision", &rw_req).unwrap(),
        baseline_closure_check,
        &STORE_FALLBACK_PROGRESS_POLICY,
    )
    .unwrap();
    assert_eq!(r_fail.resulting_subject_state.as_deref(), Some("failed"));

    // Rework humain sur mission bloquee conserve blocked et enregistre progression humaine.
    let blk_req = RecordMissionDecisionRequest {
        actor_id: ActorId::new("uid:alice").unwrap(),
        command_id: CommandId::from_u128(0x33C4),
        request_id: RequestId::from_u128(0x33D4),
        authority_generation: auth,
        mission_id: m_blk,
        expected_revision: Revision::new(1),
        criteria_revision: Revision::new(1),
        reviewed_revision: Revision::new(1),
        owner_epoch: 0,
        verdict: ClosureVerdict::Rework,
        criteria_satisfied: false,
        evidence_bundle_id: None,
        decided_by_principal_id: "user:alice".to_owned(),
        human_override: false,
        reason: "reorientation".to_owned(),
    };
    let r_blk = tx_record_mission_decision(
        &tx,
        &cfg,
        now,
        &blk_req,
        compute_request_command_digest("RecordMissionDecision", &blk_req).unwrap(),
        baseline_closure_check,
        &STORE_FALLBACK_PROGRESS_POLICY,
    )
    .unwrap();
    assert_eq!(r_blk.resulting_subject_state.as_deref(), Some("blocked"));
}

#[test]
fn cldut_033_cloture_autorite_revisions_quiescence_et_action_inconnue() {
    let base = sample_closure_snap();
    assert!(baseline_closure_check(&base).is_ok());

    // Motif vide -> InvalidArgument.
    let mut empty_reason = base.clone();
    empty_reason.reason = "   ".to_owned();
    assert!(matches!(
        baseline_closure_check(&empty_reason),
        Err(StoreError::InvalidArgument { .. })
    ));

    // Etats terminaux goal et mission -> TerminalImmutable.
    for (kind, st) in [
        ("goal", "achieved"),
        ("goal", "cancelled"),
        ("mission", "failed"),
    ] {
        let mut s = base.clone();
        s.subject_kind = kind.to_owned();
        s.subject_state = st.to_owned();
        assert!(matches!(
            baseline_closure_check(&s),
            Err(StoreError::ContractViolation {
                reason: Some(ReasonCode::TerminalImmutable),
                ..
            })
        ));
    }

    // Revision attendue ou examinee divergente -> RevisionConflict.
    let mut stale_exp = base.clone();
    stale_exp.expected_revision = Revision::new(2);
    assert!(matches!(
        baseline_closure_check(&stale_exp),
        Err(StoreError::RevisionConflict { .. })
    ));
    let mut stale_rev = base.clone();
    stale_rev.reviewed_revision = Revision::new(0);
    assert!(matches!(
        baseline_closure_check(&stale_rev),
        Err(StoreError::RevisionConflict { .. })
    ));

    // Action outcome_unknown bloque cloture finale mais pas Rework.
    let mut unresolved = base.clone();
    unresolved.unresolved_action_id = Some(ActionId::from_u128(0xAA));
    assert!(matches!(
        baseline_closure_check(&unresolved),
        Err(StoreError::ActionOutcomeUnknown { .. })
    ));
    unresolved.verdict = ClosureVerdict::Rework;
    assert!(baseline_closure_check(&unresolved).is_ok());

    // Non quiescent ou criteres non satisfaits bloquent Accept.
    let mut non_q = base.clone();
    non_q.is_quiescent = false;
    assert!(matches!(
        baseline_closure_check(&non_q),
        Err(StoreError::ContractViolation {
            reason: Some(ReasonCode::DoneNotMet),
            ..
        })
    ));
    let mut done_not_met = base.clone();
    done_not_met.criteria_satisfied = false;
    assert!(matches!(
        baseline_closure_check(&done_not_met),
        Err(StoreError::ContractViolation {
            reason: Some(ReasonCode::DoneNotMet),
            ..
        })
    ));

    // Autorite : Human (autre utilisateur refuse), Mechanical (system OK, user sans override KO, user+override OK).
    let mut wrong_human = base.clone();
    wrong_human.decider_principal_id = "user:bob".to_owned();
    assert!(matches!(
        check_closure_authority(&wrong_human),
        Err(StoreError::CapabilityDenied {
            reason: ReasonCode::DecisionAuthorityRequired,
            ..
        })
    ));

    let mut mech = base.clone();
    mech.policy = CompletionPolicy::Mechanical;
    mech.decider_principal_kind = "user".to_owned();
    mech.human_override = false;
    assert!(check_closure_authority(&mech).is_err());
    mech.human_override = true;
    assert!(check_closure_authority(&mech).is_ok());
    mech.decider_principal_kind = "service".to_owned();
    mech.human_override = false;
    assert!(check_closure_authority(&mech).is_ok());

    // OwnerAgent : interdit sous ModelPolicy::Forbidden sauf override humain.
    let owner_id = AgentId::from_u128(0x5555);
    let mut oa = base.clone();
    oa.policy = CompletionPolicy::OwnerAgent;
    oa.subject_owner_agent_id = Some(owner_id);
    oa.decider_principal_kind = "agent".to_owned();
    oa.decider_principal_id = owner_id.to_string();
    assert!(check_closure_authority(&oa).is_ok());
    oa.decider_principal_id = format!("agent:{owner_id}");
    assert!(check_closure_authority(&oa).is_ok());
    oa.decider_principal_id = "agent:intrus".to_owned();
    assert!(check_closure_authority(&oa).is_err());
    oa.decider_principal_kind = "system".to_owned();
    assert!(check_closure_authority(&oa).is_err());

    oa.model_policy = ModelPolicy::Forbidden;
    oa.decider_principal_kind = "agent".to_owned();
    oa.decider_principal_id = owner_id.to_string();
    assert!(matches!(
        check_closure_authority(&oa),
        Err(StoreError::ContractViolation {
            reason: Some(ReasonCode::AutomationModePolicyMismatch),
            ..
        })
    ));
    oa.decider_principal_kind = "user".to_owned();
    oa.decider_principal_id = "user:alice".to_owned();
    oa.human_override = true;
    assert!(check_closure_authority(&oa).is_ok());
}

#[test]
fn cldut_033_declassification_expiration_portee_autorite_et_rejeu() {
    let (mut conn, _dir, cfg, auth) = open_decisions_db();
    let project = ProjectId::from_u128(0x3330);
    let now = TimestampMs::new(1_700_000_010_000);
    let tx = conn.transaction().unwrap();

    let base_req = RecordDeclassificationDecisionRequest {
        actor_id: ActorId::new("uid:alice").unwrap(),
        command_id: CommandId::from_u128(0x33E1),
        request_id: RequestId::from_u128(0x33F1),
        authority_generation: auth,
        project_id: Some(project),
        subject_kind: "artifact".to_owned(),
        subject_id: "art-42".to_owned(),
        reviewed_revision: Revision::new(3),
        sources: vec!["src:secret-a".to_owned()],
        before_policy: "restricted".to_owned(),
        after_policy: "project".to_owned(),
        transformation: "redaction".to_owned(),
        destination: "dest:report".to_owned(),
        content_digest: Sha256Digest::from_bytes(b"redacted-payload"),
        scope: "project:export-once".to_owned(),
        valid_until_ms: TimestampMs::new(now.as_i64() + 60_000),
        verdict: DeclassificationVerdict::Approved,
        decided_by_principal_id: "user:alice".to_owned(),
        authorized_on_sources: true,
        authorized_on_destination: true,
        reason: "export valide".to_owned(),
    };

    // Principal non humain, ou autorisation source/destination absente -> DeclassificationAuthorityRequired.
    let mut by_agent = base_req.clone();
    by_agent.decided_by_principal_id = "agent:a1".to_owned();
    assert!(matches!(
        tx_record_declassification_decision(
            &tx,
            &cfg,
            now,
            &by_agent,
            compute_request_command_digest("RecordDeclassificationDecision", &by_agent).unwrap(),
        ),
        Err(StoreError::CapabilityDenied {
            reason: ReasonCode::DeclassificationAuthorityRequired,
            ..
        })
    ));
    let mut no_src = base_req.clone();
    no_src.authorized_on_sources = false;
    assert!(matches!(
        tx_record_declassification_decision(
            &tx,
            &cfg,
            now,
            &no_src,
            compute_request_command_digest("RecordDeclassificationDecision", &no_src).unwrap(),
        ),
        Err(StoreError::CapabilityDenied {
            reason: ReasonCode::DeclassificationAuthorityRequired,
            ..
        })
    ));
    let mut no_dst = base_req.clone();
    no_dst.authorized_on_destination = false;
    assert!(matches!(
        tx_record_declassification_decision(
            &tx,
            &cfg,
            now,
            &no_dst,
            compute_request_command_digest("RecordDeclassificationDecision", &no_dst).unwrap(),
        ),
        Err(StoreError::CapabilityDenied {
            reason: ReasonCode::DeclassificationAuthorityRequired,
            ..
        })
    ));

    // Expiration exacte (valid_until_ms == now) ou politiques vides -> DataPolicyConflict.
    for mut bad in [
        {
            let mut r = base_req.clone();
            r.valid_until_ms = now;
            r
        },
        {
            let mut r = base_req.clone();
            r.before_policy = " ".to_owned();
            r
        },
        {
            let mut r = base_req.clone();
            r.after_policy = String::new();
            r
        },
    ] {
        bad.command_id = CommandId::from_u128(0x33E9);
        assert!(matches!(
            tx_record_declassification_decision(
                &tx,
                &cfg,
                now,
                &bad,
                compute_request_command_digest("RecordDeclassificationDecision", &bad).unwrap(),
            ),
            Err(StoreError::ContractViolation {
                reason: Some(ReasonCode::DataPolicyConflict),
                ..
            })
        ));
    }

    // Nominal + rejeu idempotent + rejet si portee/digest modifie sur meme command_id.
    let d1 = compute_request_command_digest("RecordDeclassificationDecision", &base_req).unwrap();
    let ok1 = tx_record_declassification_decision(&tx, &cfg, now, &base_req, d1).unwrap();
    assert!(!ok1.replayed);
    assert_eq!(
        ok1.decision.decision_kind,
        DomainDecisionKind::Declassification
    );
    assert_eq!(ok1.decision.payload_json["scope"], "project:export-once");

    let rep = tx_record_declassification_decision(&tx, &cfg, now, &base_req, d1).unwrap();
    assert!(rep.replayed);
    assert_eq!(rep.decision.decision_id, ok1.decision.decision_id);

    let mut tampered = base_req;
    tampered.scope = "global:all".to_owned();
    let d_tampered =
        compute_request_command_digest("RecordDeclassificationDecision", &tampered).unwrap();
    assert!(matches!(
        tx_record_declassification_decision(&tx, &cfg, now, &tampered, d_tampered),
        Err(StoreError::IdempotencyConflict { .. })
    ));
}

#[test]
fn cldut_033_delegation_directe_provenance_portee_projet_et_hierarchie() {
    let project = ProjectId::from_u128(0x3340);
    let other_project = ProjectId::from_u128(0x3341);
    let mission = MissionId::from_u128(0x3342);
    let n2 = AgentId::from_u128(0x3343);
    let n1 = AgentId::from_u128(0x3344);
    let n0 = AgentId::from_u128(0x3345);
    let hash = Sha256Digest::from_bytes(b"deleg-ev");

    let node = |id: AgentId, lvl: &str, state: &str, p: Option<ProjectId>| HierarchyAgentSnapshot {
        agent_id: id,
        level: lvl.to_owned(),
        state: state.to_owned(),
        revision: Revision::new(1),
        project_id: p,
        organization_parent_id: None,
    };

    let base = DirectDelegationSnapshot {
        operator_decision: false,
        caller: CallerAuthority {
            actor_id: ActorId::new("uid:alice").unwrap(),
            role: CallerRole::HumanOperator,
        },
        caller_agent: Some(node(n2, "N+2", "active", Some(project))),
        target_agent_id: n0,
        target_project_id: project,
        requested_level: "N".to_owned(),
        mission_id: mission,
        mission_state: "active".to_owned(),
        mission_project_id: project,
        mission_owner_kind: "user".to_owned(),
        mission_owner_user_id: Some("uid:alice".to_owned()),
        mission_owner_agent_id: Some(n1),
        mission_leader_agent_id: None,
        prior_delegated_owner_agent_id: None,
        mission_owner_epoch: 0,
        mission_revision: Revision::new(1),
        requested_mission_revision: Revision::new(1),
        role_binding_ref: "role:n0".to_owned(),
        scope_ref: "scope:1".to_owned(),
        ancestor_chain: vec![node(n1, "N+1", "active", Some(project))],
        proposed_owner: Some(node(n1, "N+1", "active", Some(project))),
        evidence: Some(DirectDelegationEvidenceSnapshot {
            evidence_id: "ev-1".to_owned(),
            kind: "observation".to_owned(),
            available: true,
            project_id: Some(project),
            mission_id: Some(mission),
            expected_digest: Some(hash),
            observed_digest: Some(hash),
        }),
        model_calls_forbidden: false,
        chain_stalled: false,
        chain_consecutive_turns: 0,
        chain_max_no_progress_turns: 8,
        objective: "delegation nominale".to_owned(),
        envelope_expected_revision: Revision::INITIAL,
    };
    assert!(enforce_direct_delegation_baseline(&base).is_ok());

    // Provenance : operator_decision par un agent refuse ; sans preuve refuse hors operator_decision.
    let mut forged_op = base.clone();
    forged_op.operator_decision = true;
    forged_op.caller.role = CallerRole::Agent;
    assert!(matches!(
        enforce_direct_delegation_provenance(&forged_op),
        Err(StoreError::CapabilityDenied {
            reason: ReasonCode::OperationNotAuthorized,
            ..
        })
    ));

    let mut no_ev = base.clone();
    no_ev.evidence = None;
    assert!(matches!(
        enforce_direct_delegation_provenance(&no_ev),
        Err(StoreError::EvidenceUnavailable(_))
    ));
    no_ev.operator_decision = true;
    assert!(enforce_direct_delegation_provenance(&no_ev).is_ok());

    // Evidence claim, autre projet, ou digest modifie -> refuses.
    let mut claim_ev = base.clone();
    claim_ev.evidence.as_mut().unwrap().kind = "claim".to_owned();
    assert!(enforce_direct_delegation_provenance(&claim_ev).is_err());

    let mut foreign_ev = base.clone();
    foreign_ev.evidence.as_mut().unwrap().project_id = Some(other_project);
    assert!(matches!(
        enforce_direct_delegation_provenance(&foreign_ev),
        Err(StoreError::NotFound(_))
    ));

    let mut corrupt_ev = base.clone();
    corrupt_ev.evidence.as_mut().unwrap().observed_digest = Some(Sha256Digest::from_bytes(b"bad"));
    assert!(matches!(
        enforce_direct_delegation_provenance(&corrupt_ev),
        Err(StoreError::EvidenceUnavailable(_))
    ));

    // Caller N+1 ou retired, ancestor vide, parent N, 4e niveau, owner absent/N/retired/double owner.
    let mut bad_caller = base.clone();
    bad_caller.caller_agent = Some(node(n1, "N+1", "active", Some(project)));
    assert!(enforce_direct_delegation_baseline(&bad_caller).is_err());
    bad_caller.caller_agent = Some(node(n2, "N+2", "retired", Some(project)));
    assert!(enforce_direct_delegation_baseline(&bad_caller).is_err());

    let mut no_parent = base.clone();
    no_parent.ancestor_chain.clear();
    assert!(enforce_direct_delegation_baseline(&no_parent).is_err());

    let mut parent_n = base.clone();
    parent_n.ancestor_chain = vec![node(n0, "N", "active", Some(project))];
    assert!(enforce_direct_delegation_baseline(&parent_n).is_err());

    let mut too_deep = base.clone();
    too_deep.ancestor_chain = vec![
        node(n1, "N+1", "active", Some(project)),
        node(n2, "N+2", "active", Some(project)),
        node(AgentId::from_u128(0x999), "N+2", "active", Some(project)),
    ];
    assert!(enforce_direct_delegation_baseline(&too_deep).is_err());

    let mut no_owner = base.clone();
    no_owner.proposed_owner = None;
    assert!(enforce_direct_delegation_baseline(&no_owner).is_err());

    let mut retired_owner = base.clone();
    retired_owner.proposed_owner = Some(node(n1, "N+1", "retired", Some(project)));
    assert!(enforce_direct_delegation_baseline(&retired_owner).is_err());

    let mut double_owner = base;
    double_owner.proposed_owner = Some(node(n2, "N+2", "active", Some(project)));
    assert!(enforce_direct_delegation_baseline(&double_owner).is_err());
}

#[test]
fn cldut_033_chaine_decision_fallback_seuils_reutilisation_et_rearmement() {
    let pol = &STORE_FALLBACK_PROGRESS_POLICY;
    let inv1 = InvocationId::from_u128(0x3351);
    let inv2 = InvocationId::from_u128(0x3352);
    let ev1 = Uuid::from_u128(0x3361);
    let ev2 = Uuid::from_u128(0x3362);

    assert!(validate_fallback_threshold(0).is_err());
    assert!(validate_fallback_threshold(MAX_DECISION_CHAIN_NO_PROGRESS_TURNS + 1).is_err());
    assert!(validate_fallback_threshold(3).is_ok());

    let mut st = DecisionChainPolicyState {
        decision_chain_id: Uuid::from_u128(0x3350),
        policy_version: DECISION_CHAIN_POLICY_VERSION.to_owned(),
        consecutive_turns: 1,
        cumulative_turns: 1,
        reserved_turns: 1,
        cumulative_cost_micros: 100,
        last_progress_event_id: Some(ev1),
        state: DecisionChainStateKind::Open,
        revision: Revision::new(2),
        max_no_progress_turns: 3,
        reserved_invocation_ids: BTreeSet::from([inv1]),
    };

    // Open sous le seuil (1 + 1 < 3).
    assert_eq!(pol.check_stall(&st).unwrap(), PolicyStallDecision::Open);

    // Reutilisation d'une invocation deja reservee -> AlreadyReserved (aucun double debit).
    assert_eq!(
        pol.try_reserve_turn(&st, inv1, AgentLevel::NPlus1).unwrap(),
        PolicyReserveDecision::AlreadyReserved
    );
    // Nouvelle invocation -> Reserved (reserved_turns: 1 -> 2).
    assert_eq!(
        pol.try_reserve_turn(&st, inv2, AgentLevel::NPlus1).unwrap(),
        PolicyReserveDecision::Reserved {
            next_reserved_turns: 2,
            next_revision: Revision::new(3),
        }
    );

    // Au seuil (1 + 2 >= 3) : nouvellement stalled.
    st.reserved_turns = 2;
    assert_eq!(
        pol.check_stall(&st).unwrap(),
        PolicyStallDecision::Stalled {
            newly_stalled: true,
            next_revision: Revision::new(3),
        }
    );
    assert!(matches!(
        pol.try_reserve_turn(&st, inv2, AgentLevel::NPlus1).unwrap(),
        PolicyReserveDecision::Stalled {
            newly_stalled: true,
            ..
        }
    ));

    // Deja stalled : newly_stalled=false, revision conservee.
    st.state = DecisionChainStateKind::Stalled;
    assert_eq!(
        pol.check_stall(&st).unwrap(),
        PolicyStallDecision::Stalled {
            newly_stalled: false,
            next_revision: Revision::new(2),
        }
    );

    // Progression deja appliquee -> AlreadyApplied ; non admissible -> IgnoredNonAdmissible ;
    // nouvelle progression admissible -> Applied + rearmed=true.
    assert_eq!(
        pol.apply_admissible_progress(&st, ev1, DecisionChainProgressKind::HumanMandateRevision)
            .unwrap(),
        PolicyProgressDecision::AlreadyApplied
    );
    assert_eq!(
        pol.apply_admissible_progress(&st, ev2, DecisionChainProgressKind::NonAdmissible)
            .unwrap(),
        PolicyProgressDecision::IgnoredNonAdmissible
    );
    let fin_prog = pol
        .finish_turn(
            &st,
            &PolicyFinishRequest {
                invocation_id: inv1,
                release_reservation: false,
                cost_micros: 50,
                progress_event_id: Some(ev2),
                progress_kind: Some(DecisionChainProgressKind::RequiredObservableResult),
            },
        )
        .unwrap();
    assert!(fin_prog.progressed);
    assert!(fin_prog.rearmed);
    assert_eq!(fin_prog.next_consecutive_turns, 0);
    assert_eq!(fin_prog.next_reserved_turns, 1);

    // Fin de tour sans progression sur invocation non reservee : incremente consecutive_turns.
    let fin_noprog = pol
        .finish_turn(
            &st,
            &PolicyFinishRequest {
                invocation_id: inv2,
                release_reservation: false,
                cost_micros: 25,
                progress_event_id: None,
                progress_kind: None,
            },
        )
        .unwrap();
    assert!(!fin_noprog.progressed);
    assert!(fin_noprog.threshold_reached);
    assert_eq!(fin_noprog.next_reserved_turns, 2);

    // Chaine close : immuable sur toutes les operations.
    st.state = DecisionChainStateKind::Closed;
    assert!(pol.check_stall(&st).is_err());
    assert!(pol.try_reserve_turn(&st, inv2, AgentLevel::NPlus1).is_err());
    assert!(
        pol.apply_admissible_progress(&st, ev2, DecisionChainProgressKind::HumanMandateRevision)
            .is_err()
    );
    assert!(
        pol.finish_turn(
            &st,
            &PolicyFinishRequest {
                invocation_id: inv1,
                release_reservation: true,
                cost_micros: 0,
                progress_event_id: None,
                progress_kind: None,
            }
        )
        .is_err()
    );

    // Coalescence de reveils : deduplique logs et urgents.
    let coal = pol
        .coalesce_wakeups(&[
            WakeupCoalesceInput {
                event_id: ev1,
                kind: WakeupCoalesceKind::OrdinaryLog,
                coalescing_key: None,
            },
            WakeupCoalesceInput {
                event_id: ev1,
                kind: WakeupCoalesceKind::OrdinaryLog,
                coalescing_key: None,
            },
            WakeupCoalesceInput {
                event_id: ev2,
                kind: WakeupCoalesceKind::HumanMessage,
                coalescing_key: None,
            },
            WakeupCoalesceInput {
                event_id: ev2,
                kind: WakeupCoalesceKind::BlockingIncident,
                coalescing_key: None,
            },
        ])
        .unwrap();
    assert_eq!(coal.coalesced_log_event_ids, vec![ev1]);
    assert_eq!(coal.urgent_event_ids, vec![ev2]);
    assert!(coal.requires_immediate_wake);
}
