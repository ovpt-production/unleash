// SPDX-License-Identifier: Apache-2.0
#![allow(clippy::too_many_lines)]
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use std::collections::HashSet;

use rusqlite::params;
use serde_json::json;
use unleash_domain::{
    ActorId, CommandId, GoalId, MissionId, ProjectId, RequestId, Revision, RunId, Sha256Digest,
};
use unleash_platform::PeerCredentials;
use unleash_protocol::dto::{RecordGoalDecisionPayload, RecordMissionDecisionPayload};
use unleash_protocol::{ClientKind, CommandEnvelope, ProtocolVersion};
use unleash_store::{StoreConfig, UnleashStore, WriteCriticality};

use super::{
    decode_command_payload, execute_record_goal_decision, execute_record_mission_decision,
};
use crate::auth::{AuthenticatedSession, Capability};

fn make_session(uid: u32) -> AuthenticatedSession {
    AuthenticatedSession {
        peer_creds: PeerCredentials {
            uid,
            gid: 0,
            pid: Some(42),
        },
        client_kind: ClientKind::Gui,
        actor_ref: "user:cldb436".to_owned(),
        actor_id: ActorId::new("user:cldb436").unwrap(),
        capabilities: HashSet::from([Capability::Administer, Capability::ManageMissions]),
        allowed_projects: None,
    }
}

fn mission_decision_cmd(
    auth: unleash_domain::AuthorityGeneration,
    proj: ProjectId,
    mid: MissionId,
    rev: u64,
    nonce: u128,
) -> (CommandEnvelope, RecordMissionDecisionPayload) {
    let cmd = CommandEnvelope {
        protocol_version: ProtocolVersion,
        request_id: RequestId::from_u128(0x4360_1000 + nonce),
        command_id: CommandId::from_u128(0x4360_2000 + nonce),
        authority_generation: auth,
        actor_ref: None,
        project_id: Some(proj),
        aggregate_id: mid.as_uuid(),
        expected_revision: Revision::new(rev),
        command_type: "RecordMissionDecision".to_owned(),
        payload: json!({
            "subject_id": mid.to_string(),
            "verdict": "accept",
            "confirmed_explicitly": true,
            "reason": "cldb436 check"
        })
        .as_object()
        .cloned()
        .unwrap(),
    };
    let p: RecordMissionDecisionPayload = decode_command_payload(&cmd, "mdec").unwrap();
    (cmd, p)
}

fn goal_decision_cmd(
    auth: unleash_domain::AuthorityGeneration,
    proj: ProjectId,
    gid: GoalId,
    rev: u64,
    nonce: u128,
) -> (CommandEnvelope, RecordGoalDecisionPayload) {
    let cmd = CommandEnvelope {
        protocol_version: ProtocolVersion,
        request_id: RequestId::from_u128(0x4360_3000 + nonce),
        command_id: CommandId::from_u128(0x4360_4000 + nonce),
        authority_generation: auth,
        actor_ref: None,
        project_id: Some(proj),
        aggregate_id: gid.as_uuid(),
        expected_revision: Revision::new(rev),
        command_type: "RecordGoalDecision".to_owned(),
        payload: json!({
            "subject_id": gid.to_string(),
            "verdict": "accept",
            "confirmed_explicitly": true,
            "reason": "cldb436 goal check"
        })
        .as_object()
        .cloned()
        .unwrap(),
    };
    let p: RecordGoalDecisionPayload = decode_command_payload(&cmd, "gdec").unwrap();
    (cmd, p)
}

#[test]
fn cldb_436_mechanical_closure_requires_succeeded_run_and_allows_replaced_failure() {
    let dir = tempfile::Builder::new()
        .prefix("c436")
        .rand_bytes(3)
        .tempdir()
        .unwrap();
    let store = UnleashStore::open(StoreConfig::new(dir.path())).unwrap();
    let daemon = store.daemon_state().unwrap();
    let auth = daemon.authority_generation;
    let session = make_session(daemon.owner_uid);
    let proj = ProjectId::from_u128(0x4360_0001);
    let g_empty = GoalId::from_u128(0x4360_0010);
    let g_ok = GoalId::from_u128(0x4360_0011);
    let m_empty = MissionId::from_u128(0x4360_0020);
    let m_cancelled = MissionId::from_u128(0x4360_0021);
    let m_replaced = MissionId::from_u128(0x4360_0022);
    let m_unreplaced = MissionId::from_u128(0x4360_0023);
    let h = Sha256Digest::from_bytes(b"cldb-436");

    store
        .register_principal("user:cldb436", "user", "user:cldb436")
        .unwrap();
    store
        .execute_in_writer_tx(WriteCriticality::Critical, move |tx, now| {
            let now_i = now.as_i64();
            let hs = h.as_prefixed_str();
            tx.execute(
                "INSERT INTO object_records(object_hash, object_generation, relative_path, byte_length, media_type, state, created_at_ms)
                 VALUES(?1, 1, 'cldb436.bin', 8, 'application/json', 'live', ?2)",
                params![hs, now_i],
            )?;
            tx.execute(
                "INSERT INTO projects(project_id, name, weight, state, revision, created_at_ms)
                 VALUES(?1, 'p436', 1, 'active', 1, ?2)",
                params![proj.to_string(), now_i],
            )?;
            tx.execute(
                "INSERT INTO workflow_versions(workflow_version_id, schema_version, visibility, content_hash, created_at_ms)
                 VALUES('wf-436', 1, 'published', ?1, ?2)",
                params![hs, now_i],
            )?;
            for gid in [g_empty, g_ok] {
                tx.execute(
                    "INSERT INTO goals(goal_id, project_id, owner_kind, owner_user_id, owner_epoch, completion_policy, state, definition_ref, revision, created_at_ms)
                     VALUES(?1, ?2, 'user', 'user:cldb436', 0, 'mechanical', 'active', ?3, 1, ?4)",
                    params![gid.to_string(), proj.to_string(), hs, now_i],
                )?;
            }
            for (mid, gid) in [
                (m_empty, None),
                (m_cancelled, None),
                (m_replaced, Some(g_ok)),
                (m_unreplaced, None),
            ] {
                tx.execute(
                    "INSERT INTO missions(mission_id, goal_id, project_id, owner_kind, owner_user_id, completion_policy, state, revision)
                     VALUES(?1, ?2, ?3, 'user', 'user:cldb436', 'mechanical', 'active', 1)",
                    params![mid.to_string(), gid.map(|g| g.to_string()), proj.to_string()],
                )?;
            }
            let r_cancel = RunId::from_u128(0x4360_0100);
            tx.execute(
                "INSERT INTO workflow_runs(run_id, mission_id, workflow_version_id, purpose, selection_reason, effective_bundle_hash, state, revision, started_at_ms, ended_at_ms)
                 VALUES(?1, ?2, 'wf-436', 'operational', 'cldb436', ?3, 'cancelled', 2, ?4, ?4)",
                params![r_cancel.to_string(), m_cancelled.to_string(), hs, now_i],
            )?;
            let r_fail = RunId::from_u128(0x4360_0101);
            let r_succ = RunId::from_u128(0x4360_0102);
            tx.execute(
                "INSERT INTO workflow_runs(run_id, mission_id, workflow_version_id, purpose, selection_reason, effective_bundle_hash, state, revision, started_at_ms, ended_at_ms)
                 VALUES(?1, ?2, 'wf-436', 'operational', 'cldb436', ?3, 'failed', 2, ?4, ?4)",
                params![r_fail.to_string(), m_replaced.to_string(), hs, now_i],
            )?;
            tx.execute(
                "INSERT INTO workflow_runs(run_id, mission_id, workflow_version_id, purpose, predecessor_run_id, selection_reason, effective_bundle_hash, state, revision, started_at_ms, ended_at_ms)
                 VALUES(?1, ?2, 'wf-436', 'operational', ?3, 'retry', ?4, 'succeeded', 2, ?5, ?5)",
                params![r_succ.to_string(), m_replaced.to_string(), r_fail.to_string(), hs, now_i],
            )?;
            let r_fail_unrep = RunId::from_u128(0x4360_0103);
            let r_succ_indep = RunId::from_u128(0x4360_0104);
            tx.execute(
                "INSERT INTO workflow_runs(run_id, mission_id, workflow_version_id, purpose, selection_reason, effective_bundle_hash, state, revision, started_at_ms, ended_at_ms)
                 VALUES(?1, ?2, 'wf-436', 'operational', 'cldb436', ?3, 'failed', 2, ?4, ?4)",
                params![r_fail_unrep.to_string(), m_unreplaced.to_string(), hs, now_i],
            )?;
            tx.execute(
                "INSERT INTO workflow_runs(run_id, mission_id, workflow_version_id, purpose, selection_reason, effective_bundle_hash, state, revision, started_at_ms, ended_at_ms)
                 VALUES(?1, ?2, 'wf-436', 'operational', 'cldb436', ?3, 'succeeded', 2, ?4, ?4)",
                params![r_succ_indep.to_string(), m_unreplaced.to_string(), hs, now_i],
            )?;
            Ok(())
        })
        .unwrap();

    // 1. Mission sans aucune execution -> refusee
    let (cmd, p) = mission_decision_cmd(auth, proj, m_empty, 1, 1);
    let r1 = execute_record_mission_decision(&store, &session, &cmd, None, p);
    assert!(
        r1.is_err(),
        "CLDB-436: une mission mechanical sans execution ne doit pas etre acceptee, recu {r1:?}"
    );

    // 2. Mission avec seule execution annulee -> refusee
    let (cmd, p) = mission_decision_cmd(auth, proj, m_cancelled, 1, 2);
    let r2 = execute_record_mission_decision(&store, &session, &cmd, None, p);
    assert!(
        r2.is_err(),
        "CLDB-436: une mission mechanical uniquement annulee ne doit pas etre acceptee, recu {r2:?}"
    );

    // 3. Goal sans aucune mission -> refuse
    let (cmd, p) = goal_decision_cmd(auth, proj, g_empty, 1, 3);
    let r3 = execute_record_goal_decision(&store, &session, &cmd, None, p);
    assert!(
        r3.is_err(),
        "CLDB-436: un goal mechanical sans mission reussie ne doit pas etre accepte, recu {r3:?}"
    );

    // 4. Mission avec echec remplace par reussite (predecessor_run_id) -> acceptee
    let (cmd, p) = mission_decision_cmd(auth, proj, m_replaced, 1, 4);
    let r4 = execute_record_mission_decision(&store, &session, &cmd, None, p);
    assert!(
        r4.is_ok(),
        "CLDB-436: une mission dont l'echec a ete remplace par une reussite doit etre acceptee, recu {r4:?}"
    );

    // 5. Goal avec mission reussie -> accepte
    let (cmd, p) = goal_decision_cmd(auth, proj, g_ok, 1, 5);
    let r5 = execute_record_goal_decision(&store, &session, &cmd, None, p);
    assert!(
        r5.is_ok(),
        "CLDB-436: un goal mechanical avec mission reussie doit etre accepte, recu {r5:?}"
    );

    // 6. Temoin : mission avec echec NON remplace -> toujours refusee
    let (cmd, p) = mission_decision_cmd(auth, proj, m_unreplaced, 1, 6);
    let r6 = execute_record_mission_decision(&store, &session, &cmd, None, p);
    assert!(
        r6.is_err(),
        "CLDB-436: un echec sans remplacant doit continuer de bloquer la cloture, recu {r6:?}"
    );

    store.shutdown().unwrap();
}
