// SPDX-License-Identifier: Apache-2.0
#![allow(clippy::indexing_slicing)]
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use std::sync::Arc;

use rusqlite::params;
use serde_json::json;
use unleash_domain::{
    AccountId, CommandId, DataLocality, DispatchId, MicrosAmount, ProjectId, RequestId,
    Sha256Digest, TimestampMs,
};
use unleash_protocol::ConversationAssistantRequest;
use unleash_testkit::ManualClock;
use uuid::Uuid;

use crate::conversation_turns::ConversationResponseObservation;
use crate::conversations::{ConversationSubjectKind, MessageAudience, SendHumanMessageRequest};
use crate::provider_probes::generation_fixture;
use crate::{
    BudgetScopeType, CallerAuthority, CallerRole, ExecutionPoolParams, StoreConfig, UnleashStore,
    WriteCriticality,
};

fn setup_store() -> (
    UnleashStore,
    tempfile::TempDir,
    ProjectId,
    AccountId,
    AccountId,
) {
    let dir = tempfile::Builder::new()
        .prefix("c442")
        .rand_bytes(3)
        .tempdir()
        .unwrap();
    let mut cfg = StoreConfig::new(dir.path());
    cfg.clock = Arc::new(ManualClock::new(10_000));
    let store = UnleashStore::open(cfg).unwrap();
    let caller = CallerAuthority {
        actor_id: generation_fixture::actor(),
        role: CallerRole::HumanOperator,
    };
    store
        .register_principal("profile-user", "user", caller.actor_id.as_str())
        .unwrap();
    store
        .configure_execution_pool(ExecutionPoolParams::default())
        .unwrap();
    let project = ProjectId::from_u128(0x4420_0001);
    let global_acc = AccountId::from_u128(0x4420_0002);
    let proj_acc = AccountId::from_u128(0x4420_0003);
    store
        .execute_in_writer_tx(WriteCriticality::Normal, move |tx, now| {
            tx.execute(
                "INSERT INTO projects(project_id, name, weight, state, revision, created_at_ms, updated_at_ms)
                 VALUES(?1, 'p442', 1, 'active', 1, ?2, ?2)",
                params![project.to_string(), now.as_i64()],
            )?;
            crate::budgets::tx_upsert_budget_account(
                tx,
                global_acc,
                BudgetScopeType::Global,
                "global",
                "USD",
                MicrosAmount::new(1_000_000),
            )?;
            crate::budgets::tx_upsert_budget_account(
                tx,
                proj_acc,
                BudgetScopeType::Project,
                &project.to_string(),
                "USD",
                MicrosAmount::new(1_000_000),
            )?;
            Ok(())
        })
        .unwrap();
    let mut prep = generation_fixture::prepare(&store, 1, Some(project), "gpt-442");
    let mut payload = serde_json::to_value(&prep.configuration.payload).unwrap();
    payload["provider_kind"] = json!("openai_compatible");
    payload["endpoint"] = json!("https://fixture.invalid/v1");
    payload["locality"] = json!("approved_remote");
    payload["pricing"] = json!({
        "kind": "user_declared",
        "entry": {
            "currency": "USD",
            "input_micros_per_million": 1_000_000,
            "cached_input_micros_per_million": 1_000_000,
            "cache_write_micros_per_million": 1_000_000,
            "output_micros_per_million": 2_000_000,
            "observed_at_ms": 0,
            "valid_until_ms": 120_000,
            "source_url": null
        },
        "stale_policy": "block"
    });
    prep.configuration.payload = serde_json::from_value(payload).unwrap();
    prep.content_object_hash = generation_fixture::publish(&store, &prep.configuration);
    store
        .commit_command(generation_fixture::profile_request(
            &store,
            prep,
            caller,
            0x4420_0010,
        ))
        .unwrap();
    (store, dir, project, global_acc, proj_acc)
}

fn queue_and_admit(
    store: &UnleashStore,
    project: ProjectId,
    nonce: u128,
) -> (Uuid, unleash_domain::ActionId) {
    let auth = store.daemon_state().unwrap().authority_generation;
    let asst: ConversationAssistantRequest = serde_json::from_value(json!({
        "profile_id": generation_fixture::PROFILE,
        "profile_version": 1,
        "model_policy": "allowed_bounded",
        "max_output_tokens": 100,
        "timeout_ms": 5000
    }))
    .unwrap();
    let res = store
        .send_human_message_with_assistant(
            SendHumanMessageRequest {
                actor_id: generation_fixture::actor(),
                command_id: CommandId::from_u128(0x4420_1000 + nonce),
                request_id: RequestId::from_u128(0x4420_2000 + nonce),
                authority_generation: auth,
                conversation_id: Some(Uuid::from_u128(0x4420_3000 + nonce)),
                project_id: Some(project),
                mission_id: None,
                subject_kind: ConversationSubjectKind::Project,
                subject_id: project.to_string(),
                title: None,
                sender_principal_id: "profile-user".to_owned(),
                recipient_agent_id: None,
                audience: MessageAudience::Project,
                body_text: "Bonjour modele cloud pour test cout".to_owned(),
                attachments: vec![],
                visible_to_n2: true,
                needs_processing: false,
                scheduled_invocation_id: None,
            },
            asst,
            crate::decisions::active_progress_policy(),
        )
        .unwrap();
    let turn_id: Uuid = store
        .read_snapshot(|conn, _| {
            let s: String = conn.query_row(
                "SELECT turn_id FROM conversation_turns WHERE message_id = ?1",
                [res.message.message_id.to_string()],
                |r| r.get(0),
            )?;
            Ok(s.parse().unwrap())
        })
        .unwrap();
    let admitted = store
        .admit_conversation_turn(turn_id, move |_, unit, budgets| {
            Ok((
                crate::AdmissionDecision::Admit {
                    unit,
                    deficit_deltas: std::collections::BTreeMap::from([(Some(project), 0)]),
                    consecutive_controls: 0,
                    budgets,
                },
                (),
            ))
        })
        .unwrap()
        .0
        .unwrap();
    (turn_id, admitted.context.action_id)
}

fn simulate_dispatched(
    store: &UnleashStore,
    turn_id: Uuid,
    action_id: unleash_domain::ActionId,
    action_state: &str,
    obs: Option<&ConversationResponseObservation>,
    nonce: u128,
) {
    let disp = DispatchId::from_u128(0x4420_4000 + nonce);
    let eval_id = Uuid::from_u128(0x4420_5000 + nonce).to_string();
    let ev_id = Uuid::from_u128(0x4420_6000 + nonce).to_string();
    let st = action_state.to_owned();
    let obs_json = obs.map(|o| serde_json::to_string(o).unwrap());
    let phase_json = obs.map(|o| {
        json!({
            "phase": {
                "receipt": {
                    "state": "observed_success",
                    "dispatch_id": o.dispatch_id.to_string(),
                    "output_digest": o.outcome_digest.to_string()
                }
            }
        })
        .to_string()
    });
    let daemon = store.daemon_state().unwrap();
    let h = Sha256Digest::from_bytes(b"cldb-442-disp");
    store
        .execute_in_writer_tx(WriteCriticality::Normal, move |tx, now| {
            let now_i = now.as_i64();
            let act_s = action_id.to_string();
            let disp_s = disp.to_string();
            let hs = h.as_prefixed_str();
            tx.execute(
                "INSERT INTO action_dispatches(dispatch_id, action_id, ordinal, adapter_id, request_hash, started_at_ms, ended_at_ms, transport_state)
                 VALUES(?1, ?2, 1, 'remote-conv', ?3, ?4, ?4, ?5)",
                params![disp_s, act_s, hs, now_i, st],
            )?;
            tx.execute(
                "INSERT INTO broker_intents(action_id, intent_digest, intent_json, created_at_ms)
                 VALUES(?1, ?2, '{}', ?3)",
                params![act_s, hs, now_i],
            )?;
            tx.execute(
                "INSERT INTO broker_evaluations(evaluation_id, action_id, ordinal, policy_snapshot_json, policy_snapshot_hash, state)
                 VALUES(?1, ?2, 1, '{}', ?3, 'authorized')",
                params![eval_id, act_s, hs],
            )?;
            tx.execute(
                "INSERT INTO broker_dispatches(dispatch_id, action_id, evaluation_id, decision_json, authority_generation, daemon_epoch, fence)
                 VALUES(?1, ?2, ?3, '{}', ?4, ?5, 1)",
                params![disp_s, act_s, eval_id, daemon.authority_generation.to_string(), i64::try_from(daemon.daemon_epoch.as_u64()).unwrap()],
            )?;
            tx.execute(
                "UPDATE actions SET state = ?1, revision = revision + 1 WHERE action_id = ?2",
                params![st, act_s],
            )?;
            if let (Some(oj), Some(pj)) = (obs_json, phase_json) {
                tx.execute(
                    "UPDATE conversation_turns SET output_json = ?1 WHERE turn_id = ?2",
                    params![oj, turn_id.to_string()],
                )?;
                tx.execute(
                    "INSERT INTO events(event_id, stream_id, aggregate_type, aggregate_id, aggregate_revision, event_ordinal, event_type, schema_version, actor_ref, actor_id, occurred_at_ms, recorded_at_ms, payload_json, payload_state, payload_hash, sensitivity, causation_kind, causation_id, correlation_id)
                     VALUES(?1, ?2, 'action', ?3, 1, 0, 'ActionReceiptRecorded', 1, 'system:broker', 'system:broker', ?4, ?4, '{}', 'full', ?5, 'project', 'external', ?1, ?1)",
                    params![ev_id, daemon.stream_id.to_string(), act_s, now_i, hs],
                )?;
                let ev_seq = tx.last_insert_rowid();
                tx.execute(
                    "INSERT INTO broker_phase_records(action_id, evaluation_id, phase_key, phase_json, phase_digest, action_revision, event_id, event_sequence)
                     VALUES(?1, ?2, 'receipt', ?3, ?4, 2, ?5, ?6)",
                    params![act_s, eval_id, pj, hs, ev_id, ev_seq],
                )?;
            }
            Ok(())
        })
        .unwrap();
}

#[test]
fn cldb_442_conversation_settles_actual_usage_and_releases_observed_failure() {
    let (store, _dir, project, global_acc, proj_acc) = setup_store();

    // 1. Reponse avec usage reel (10 input * 1 + 5 output * 2 = 20 micros) vs reserve > 200.
    let (t1, a1) = queue_and_admit(&store, project, 1);
    let reserved1 = store
        .budget_account(global_acc)
        .unwrap()
        .reserved_micros
        .as_u64();
    assert!(reserved1 > 200);
    let obs1 = ConversationResponseObservation {
        text: "Reponse courte".to_owned(),
        terminal: "complete".to_owned(),
        reported_model: Some("gpt-442".to_owned()),
        observed_locality: DataLocality::ApprovedRemote,
        input_tokens: Some(10),
        output_tokens: Some(5),
        outcome_digest: Sha256Digest::from_bytes(b"cldb-442-out1"),
        dispatch_id: DispatchId::from_u128(0x4420_4001),
        observed_at_ms: TimestampMs::new(10_500),
    };
    simulate_dispatched(&store, t1, a1, "observed_success", Some(&obs1), 1);
    store
        .finish_conversation_turn(t1, "conversation_finished".to_owned())
        .unwrap();
    for acc in [global_acc, proj_acc] {
        let b = store.budget_account(acc).unwrap();
        assert_eq!(
            b.spent_micros.as_u64(),
            20,
            "CLDB-442: le reglement doit debiter l'usage reel (20 micros) et non le plafond reserve ({reserved1})"
        );
        assert_eq!(b.reserved_micros, MicrosAmount::ZERO);
    }

    // 2. Refus certain du fournisseur (401/404 -> observed_failure) -> 0 debit, reserve liberee.
    let (t2, a2) = queue_and_admit(&store, project, 2);
    simulate_dispatched(&store, t2, a2, "observed_failure", None, 2);
    store
        .finish_conversation_turn(t2, "provider_authentication_refused".to_owned())
        .unwrap();
    for acc in [global_acc, proj_acc] {
        let b = store.budget_account(acc).unwrap();
        assert_eq!(
            b.spent_micros.as_u64(),
            20,
            "CLDB-442: un refus certain observed_failure doit liberer la reserve sans debiter"
        );
        assert_eq!(b.reserved_micros, MicrosAmount::ZERO);
    }

    // 3. Temoin : succes sans usage rapporte -> conserve le debit maximal conservateur.
    let (t3, a3) = queue_and_admit(&store, project, 3);
    let reserved3 = store
        .budget_account(global_acc)
        .unwrap()
        .reserved_micros
        .as_u64();
    let obs3 = ConversationResponseObservation {
        text: "Reponse sans usage".to_owned(),
        terminal: "complete".to_owned(),
        reported_model: Some("gpt-442".to_owned()),
        observed_locality: DataLocality::ApprovedRemote,
        input_tokens: None,
        output_tokens: None,
        outcome_digest: Sha256Digest::from_bytes(b"cldb-442-out3"),
        dispatch_id: DispatchId::from_u128(0x4420_4003),
        observed_at_ms: TimestampMs::new(11_000),
    };
    simulate_dispatched(&store, t3, a3, "observed_success", Some(&obs3), 3);
    store
        .finish_conversation_turn(t3, "conversation_finished".to_owned())
        .unwrap();
    let b3 = store.budget_account(global_acc).unwrap();
    assert_eq!(
        b3.spent_micros.as_u64(),
        20 + reserved3,
        "temoin: sans usage rapporte, le plafond conservateur reste debite"
    );
    assert_eq!(b3.reserved_micros, MicrosAmount::ZERO);
    store.shutdown().unwrap();
}
