// SPDX-License-Identifier: Apache-2.0
#![allow(clippy::too_many_lines)]
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use rusqlite::params;
use serde_json::json;
use unleash_domain::{
    ActionId, ActorId, CommandId, GoalId, MissionId, ProjectId, RequestId, Revision, Sha256Digest,
};
use uuid::Uuid;

use crate::decisions::{ClosureVerdict, RecordGoalDecisionRequest, RecordMissionDecisionRequest};
use crate::{StoreConfig, StoreError, UnleashStore, WriteCriticality};

#[test]
fn cldb_433_unknown_git_publish_action_without_run_id_blocks_mission_and_goal_closure() {
    let dir = tempfile::Builder::new()
        .prefix("c433")
        .rand_bytes(3)
        .tempdir()
        .unwrap();
    let store = UnleashStore::open(StoreConfig::new(dir.path())).unwrap();
    let auth = store.daemon_state().unwrap().authority_generation;
    let actor = ActorId::new("user:cldb433").unwrap();
    store
        .register_principal("user:cldb433", "user", "user:cldb433")
        .unwrap();

    let proj = ProjectId::from_u128(0x4330_0001);
    let goal1 = GoalId::from_u128(0x4330_0002);
    let mission1 = MissionId::from_u128(0x4330_0003);
    let goal2 = GoalId::from_u128(0x4330_0004);
    let mission2 = MissionId::from_u128(0x4330_0005);
    let cand1 = Uuid::from_u128(0x4330_0010);
    let cand2 = Uuid::from_u128(0x4330_0011);
    let pub_act1 = ActionId::from_u128(0x4330_0020);
    let pub_act2 = ActionId::from_u128(0x4330_0021);
    let auth_s = auth.to_string();
    let digest = Sha256Digest::from_bytes(b"cldb-433").as_prefixed_str();

    store
        .execute_in_writer_tx(WriteCriticality::Normal, move |tx, now| {
            let t = now.as_i64();
            tx.execute(
                "INSERT INTO projects(project_id, name, weight, state, revision, created_at_ms)
                 VALUES(?1, 'p433', 1, 'active', 1, ?2)",
                params![proj.to_string(), t],
            )?;
            for (gid, mid, mstate, cid, aid, wt_id, attempt_id, prep_act, cmd_id) in [
                (
                    goal1,
                    mission1,
                    "active",
                    cand1,
                    pub_act1,
                    Uuid::from_u128(0x4330_0101),
                    Uuid::from_u128(0x4330_0201),
                    ActionId::from_u128(0x4330_0301),
                    CommandId::from_u128(0x4330_0401),
                ),
                (
                    goal2,
                    mission2,
                    "succeeded",
                    cand2,
                    pub_act2,
                    Uuid::from_u128(0x4330_0102),
                    Uuid::from_u128(0x4330_0202),
                    ActionId::from_u128(0x4330_0302),
                    CommandId::from_u128(0x4330_0402),
                ),
            ] {
                tx.execute(
                    "INSERT INTO goals(goal_id, project_id, owner_kind, owner_user_id, owner_agent_id, owner_epoch, completion_policy, state, definition_ref, revision, created_at_ms)
                     VALUES(?1, ?2, 'user', 'user:cldb433', NULL, 0, 'human', 'active', 'goal:433', 1, ?3)",
                    params![gid.to_string(), proj.to_string(), t],
                )?;
                tx.execute(
                    "INSERT INTO missions(mission_id, goal_id, project_id, owner_kind, owner_user_id, owner_agent_id, completion_policy, leader_agent_id, worktree_id, state, revision)
                     VALUES(?1, ?2, ?3, 'user', 'user:cldb433', NULL, 'human', NULL, NULL, ?4, 1)",
                    params![mid.to_string(), gid.to_string(), proj.to_string(), mstate],
                )?;
                tx.execute(
                    "INSERT INTO worktrees(worktree_id, project_id, repo_id, canonical_path, state, revision, created_at_ms)
                     VALUES(?1, ?2, 'repo-1', ?3, 'active', 1, ?4)",
                    params![wt_id.to_string(), proj.to_string(), format!("/tmp/wt-{wt_id}"), t],
                )?;
                let res_json = json!({
                    "payload": { "mission_id": mid },
                    "candidate": cid,
                })
                .to_string();
                tx.execute(
                    "INSERT INTO integration_preparations(attempt_id, actor_id, command_id, action_id, worktree_id, reservation_json)
                     VALUES(?1, 'user:cldb433', ?2, ?3, ?4, ?5)",
                    params![
                        attempt_id.to_string(),
                        cmd_id.to_string(),
                        prep_act.to_string(),
                        wt_id.to_string(),
                        res_json,
                    ],
                )?;
                tx.execute(
                    "INSERT INTO actions(
                        action_id, origin_kind, control_principal_id, run_id, step_id,
                        invocation_id, attempt_id, replay_worker_id, action_type, payload_hash,
                        authorization_ref, policy_revision, resource_lease_id, authority_generation,
                        daemon_epoch, fence, state, reconcile_strategy, provider_idempotency_key,
                        revision, created_at_ms, project_id, scope_key, subject_kind, subject_id,
                        updated_at_ms
                     ) VALUES(
                        ?1, 'control_plane', 'user:cldb433', NULL, NULL,
                        NULL, NULL, NULL, 'PublishIntegration', ?2,
                        'auth:433', 1, NULL, ?3,
                        1, 0, 'outcome_unknown', 'local_compare_and_set', NULL,
                        1, ?4, ?5, 'repo:repo-1', 'integration_candidate', ?6,
                        ?4
                     )",
                    params![
                        aid.to_string(),
                        digest,
                        auth_s,
                        t,
                        proj.to_string(),
                        cid.to_string(),
                    ],
                )?;
            }
            Ok(())
        })
        .unwrap();

    let m_err = store.record_mission_decision_with(
        RecordMissionDecisionRequest {
            actor_id: actor.clone(),
            command_id: CommandId::from_u128(0x4330_9001),
            request_id: RequestId::from_u128(0x4330_9001),
            authority_generation: auth,
            mission_id: mission1,
            expected_revision: Revision::new(1),
            criteria_revision: Revision::new(1),
            reviewed_revision: Revision::new(1),
            owner_epoch: 0,
            verdict: ClosureVerdict::Accept,
            criteria_satisfied: true,
            evidence_bundle_id: None,
            decided_by_principal_id: "user:cldb433".to_owned(),
            human_override: true,
            reason: "accept mission".to_owned(),
        },
        |_| Ok(()),
    );
    assert!(
        matches!(m_err, Err(StoreError::ActionOutcomeUnknown { action_id, .. }) if action_id == pub_act1),
        "CLDB-433: une publication Git outcome_unknown sans run_id doit bloquer la cloture de la mission, recu {m_err:?}"
    );

    let g_err = store.record_goal_decision_with(
        RecordGoalDecisionRequest {
            actor_id: actor.clone(),
            command_id: CommandId::from_u128(0x4330_9002),
            request_id: RequestId::from_u128(0x4330_9002),
            authority_generation: auth,
            goal_id: goal2,
            expected_revision: Revision::new(1),
            criteria_revision: Revision::new(1),
            reviewed_revision: Revision::new(1),
            owner_epoch: 0,
            verdict: ClosureVerdict::Accept,
            criteria_satisfied: true,
            evidence_bundle_id: None,
            decided_by_principal_id: "user:cldb433".to_owned(),
            human_override: true,
            reason: "accept goal".to_owned(),
        },
        |_| Ok(()),
    );
    assert!(
        matches!(g_err, Err(StoreError::ActionOutcomeUnknown { action_id, .. }) if action_id == pub_act2),
        "CLDB-433: une publication Git outcome_unknown sans run_id doit bloquer la cloture du goal, recu {g_err:?}"
    );

    store
        .execute_in_writer_tx(WriteCriticality::Normal, move |tx, _| {
            tx.execute(
                "UPDATE actions SET state = 'observed_success' WHERE action_id = ?1",
                [pub_act1.to_string()],
            )?;
            Ok(())
        })
        .unwrap();
    let m_ok = store
        .record_mission_decision_with(
            RecordMissionDecisionRequest {
                actor_id: actor,
                command_id: CommandId::from_u128(0x4330_9003),
                request_id: RequestId::from_u128(0x4330_9003),
                authority_generation: auth,
                mission_id: mission1,
                expected_revision: Revision::new(1),
                criteria_revision: Revision::new(1),
                reviewed_revision: Revision::new(1),
                owner_epoch: 0,
                verdict: ClosureVerdict::Accept,
                criteria_satisfied: true,
                evidence_bundle_id: None,
                decided_by_principal_id: "user:cldb433".to_owned(),
                human_override: true,
                reason: "accept after reconcile".to_owned(),
            },
            |_| Ok(()),
        )
        .unwrap();
    assert_eq!(m_ok.resulting_subject_state.as_deref(), Some("succeeded"));
    store.shutdown().unwrap();
}
