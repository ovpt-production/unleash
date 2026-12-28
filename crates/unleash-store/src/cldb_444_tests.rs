// SPDX-License-Identifier: Apache-2.0
#![allow(clippy::too_many_lines)]
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use rusqlite::params;
use unleash_domain::{ActorId, AgentId, CommandId, MissionId, ProjectId, RequestId, Sha256Digest};
use uuid::Uuid;

use super::{ConversationSubjectKind, MessageAudience, SendHumanMessageRequest};
use crate::{StoreConfig, UnleashStore, WriteCriticality};

#[test]
fn cldb_444_mission_broadcast_excludes_chat_assistant_agents_from_n2_mailbox() {
    let dir = tempfile::Builder::new()
        .prefix("c444")
        .rand_bytes(3)
        .tempdir()
        .unwrap();
    let store = UnleashStore::open(StoreConfig::new(dir.path())).unwrap();
    let daemon = store.daemon_state().unwrap();
    let proj = ProjectId::from_u128(0x4440_0001);
    let mission_id = MissionId::from_u128(0x4440_0002);
    let real_n2 = AgentId::from_u128(0x4440_0010);
    let chat_asst_1 = AgentId::from_u128(0x4440_0011);
    let chat_asst_2 = AgentId::from_u128(0x4440_0012);
    let h = Sha256Digest::from_bytes(b"cldb-444");

    store
        .register_principal("user:cldb444", "user", "user:cldb444")
        .unwrap();
    store
        .execute_in_writer_tx(WriteCriticality::Critical, move |tx, now| {
            let now_i = now.as_i64();
            let hs = h.as_prefixed_str();
            let ag = daemon.authority_generation.to_string();
            let ep = i64::try_from(daemon.daemon_epoch.as_u64()).unwrap();
            tx.execute(
                "INSERT INTO object_records(object_hash, object_generation, relative_path, byte_length, media_type, state, created_at_ms)
                 VALUES(?1, 1, 'cldb444.bin', 8, 'application/json', 'live', ?2)",
                params![hs, now_i],
            )?;
            tx.execute(
                "INSERT INTO projects(project_id, name, weight, state, revision, created_at_ms)
                 VALUES(?1, 'p444', 1, 'active', 1, ?2)",
                params![proj.to_string(), now_i],
            )?;
            tx.execute(
                "INSERT INTO missions(mission_id, project_id, owner_kind, owner_user_id, completion_policy, state, revision)
                 VALUES(?1, ?2, 'user', 'user:cldb444', 'human', 'active', 1)",
                params![mission_id.to_string(), proj.to_string()],
            )?;
            for aid in [real_n2, chat_asst_1, chat_asst_2] {
                tx.execute(
                    "INSERT INTO agents(agent_id, level, project_id, state, revision)
                     VALUES(?1, 'N+2', ?2, 'dormant', 1)",
                    params![aid.to_string(), proj.to_string()],
                )?;
            }
            // Les deux assistants de chat ont chacun une ligne conversation_turns.
            for (idx, aid) in [chat_asst_1, chat_asst_2].into_iter().enumerate() {
                let n = idx as u128 + 1;
                let conv = Uuid::from_u128(0x4440_1000 + n).to_string();
                let msg = Uuid::from_u128(0x4440_2000 + n).to_string();
                let sess = Uuid::from_u128(0x4440_3000 + n).to_string();
                let man = Uuid::from_u128(0x4440_4000 + n).to_string();
                let inv = Uuid::from_u128(0x4440_5000 + n).to_string();
                let act = Uuid::from_u128(0x4440_6000 + n).to_string();
                let ev = Uuid::from_u128(0x4440_7000 + n).to_string();
                let turn = Uuid::from_u128(0x4440_8000 + n).to_string();
                let rcpt = Uuid::from_u128(0x4440_9000 + n).to_string();
                let cmd = Uuid::from_u128(0x4440_a000 + n).to_string();
                tx.execute(
                    "INSERT INTO command_receipts(actor_id, command_id, authority_generation, receipt_id, request_id, command_type, command_digest, aggregate_id, state, response_state, response_json, response_retained_until_ms, committed_at_ms)
                     VALUES('user:cldb444', ?1, ?2, ?3, ?1, 'SendHumanMessage', ?4, ?5, 'completed', 'full', '{}', ?6, ?7)",
                    params![cmd, ag, rcpt, hs, conv, now_i + 60_000, now_i],
                )?;
                tx.execute(
                    "INSERT INTO conversations(conversation_id, subject_kind, subject_id, project_id, title, state, revision, created_at_ms, updated_at_ms)
                     VALUES(?1, 'project', ?2, ?2, 'chat', 'open', 1, ?3, ?3)",
                    params![conv, proj.to_string(), now_i],
                )?;
                tx.execute(
                    "INSERT INTO conversation_messages(message_id, conversation_id, sender_principal_id, audience, body_text, visible_to_n2, needs_processing, created_at_ms)
                     VALUES(?1, ?2, 'user:cldb444', 'project', 'hi', 1, 0, ?3)",
                    params![msg, conv, now_i],
                )?;
                tx.execute(
                    "INSERT INTO sessions(session_id, agent_id, revision, state, created_at_ms)
                     VALUES(?1, ?2, 1, 'open', ?3)",
                    params![sess, aid.to_string(), now_i],
                )?;
                tx.execute(
                    "INSERT INTO context_manifests(manifest_id, session_id, base_session_revision, content_hash, schema_version, created_at_ms)
                     VALUES(?1, ?2, 0, ?3, 1, ?4)",
                    params![man, sess, hs, now_i],
                )?;
                tx.execute(
                    "INSERT INTO effective_bundles(bundle_hash, schema_version, role_version_id, requested_model_profile_version_id, allowed_model_policy_hash, initial_context_manifest_id, scope_id, scope_revision, content_object_hash)
                     VALUES(?1, 1, 'role', 'model', ?2, ?3, 'fixture', 0, ?2)",
                    params![inv, hs, man],
                )?;
                tx.execute(
                    "INSERT INTO events(event_id, stream_id, aggregate_type, aggregate_id, aggregate_revision, event_ordinal, event_type, schema_version, project_id, actor_ref, actor_id, occurred_at_ms, recorded_at_ms, payload_json, payload_state, payload_hash, sensitivity, causation_kind, causation_id, correlation_id)
                     VALUES(?1, ?2, 'invocation', ?3, 1, 0, 'InvocationQueued', 1, ?4, 'user:cldb444', 'user:cldb444', ?5, ?5, '{}', 'full', ?6, 'project', 'external', ?1, ?1)",
                    params![ev, daemon.stream_id.to_string(), inv, proj.to_string(), now_i, hs],
                )?;
                tx.execute(
                    "INSERT INTO invocations(invocation_id, agent_id, session_id, trigger_event_id, effective_bundle_hash, context_manifest_id, state, admission_class, revision, created_at_ms)
                     VALUES(?1, ?2, ?3, ?4, ?1, ?5, 'completed', 'work', 1, ?6)",
                    params![inv, aid.to_string(), sess, ev, man, now_i],
                )?;
                tx.execute(
                    "INSERT INTO actions(action_id, origin_kind, control_principal_id, action_type, payload_hash, policy_revision, authority_generation, daemon_epoch, fence, state, reconcile_strategy, revision, created_at_ms, project_id, updated_at_ms)
                     VALUES(?1, 'control_plane', 'user:cldb444', 'model.ollama.chat', ?2, 1, ?3, ?4, 1, 'observed_success', 'manual_reconciliation', 1, ?5, ?6, ?5)",
                    params![act, hs, ag, ep, now_i, proj.to_string()],
                )?;
                tx.execute(
                    "INSERT INTO conversation_turns(turn_id, conversation_id, message_id, agent_id, session_id, invocation_id, action_id, principal_id, command_receipt_id, authority_generation, daemon_epoch, context_hash, context_json, state, created_at_ms, finished_at_ms)
                     VALUES(?1, ?2, ?3, ?4, ?5, ?6, ?7, 'user:cldb444', ?8, ?9, ?10, ?11, '{}', 'succeeded', ?12, ?12)",
                    params![turn, conv, msg, aid.to_string(), sess, inv, act, rcpt, ag, ep, hs, now_i],
                )?;
            }
            Ok(())
        })
        .unwrap();

    store
        .send_human_message(SendHumanMessageRequest {
            actor_id: ActorId::new("user:cldb444").unwrap(),
            command_id: CommandId::from_u128(0x4440_b001),
            request_id: RequestId::from_u128(0x4440_b002),
            authority_generation: daemon.authority_generation,
            conversation_id: Some(Uuid::from_u128(0x4440_b003)),
            project_id: Some(proj),
            mission_id: Some(mission_id),
            subject_kind: ConversationSubjectKind::Mission,
            subject_id: mission_id.to_string(),
            title: Some("Mission broadcast".to_owned()),
            sender_principal_id: "user:cldb444".to_owned(),
            recipient_agent_id: None,
            audience: MessageAudience::Project,
            body_text: "Point de situation sur la mission".to_owned(),
            attachments: vec![],
            visible_to_n2: true,
            needs_processing: true,
            scheduled_invocation_id: None,
        })
        .unwrap();

    let recipients: Vec<String> = store
        .read_snapshot(|conn, _| {
            let mut st = conn.prepare(
                "SELECT recipient_agent_id FROM mailbox_items ORDER BY recipient_agent_id ASC",
            )?;
            let rows = st.query_map([], |r| r.get(0))?;
            Ok(rows.collect::<Result<Vec<_>, _>>()?)
        })
        .unwrap();
    assert_eq!(
        recipients,
        vec![real_n2.to_string()],
        "CLDB-444: seuls les vrais responsables N+2 (et jamais les assistants de chat) doivent recevoir un avis mailbox, recu {recipients:?}"
    );
    store.shutdown().unwrap();
}
