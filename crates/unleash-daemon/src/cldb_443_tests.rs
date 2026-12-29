// SPDX-License-Identifier: Apache-2.0
#![allow(clippy::too_many_lines, clippy::similar_names)]
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use std::sync::{Arc, Mutex, RwLock};
use std::time::Duration;

use rusqlite::params;
use serde_json::json;
use tokio::sync::{Mutex as AsyncMutex, Semaphore, mpsc, watch};
use unleash_domain::{ActorId, CommandId, DaemonMode, ProjectId, RequestId, Sha256Digest};
use unleash_model_router::conversation_transport::{
    ConversationHistory, ConversationMessage, ConversationRole, MAX_CONVERSATION_BYTES,
};
use unleash_protocol::{
    CommandEnvelope, ConversationAssistantRequest, ProtocolVersion, ReceiptState,
};
use unleash_store::conversations::{
    ConversationSubjectKind, MessageAudience, SendHumanMessageRequest,
};
use unleash_store::{
    AggregateKind, CallerAuthority, CallerRole, CommandMutation, CommitCommandRequest,
    ExecutionPoolParams, PrepareObjectRequest, ProviderProfileConfiguration,
    ProviderProfilePreparation, PublishObjectReferenceRequest, StoreConfig, UnleashStore,
    WriteCriticality,
};
use uuid::Uuid;

use super::start_for_receipt;
use crate::config::DaemonConfig;
use crate::ipc::{DaemonRuntimeState, SocketAccess};
use crate::subscriptions::SubscriptionHub;
use unleash_browser::LocalInventorySearchPaths;

#[test]
fn cldb_443_long_short_thread_accepted_and_context_bounds_reason_preserved() {
    // 1. Un fil court de 36 questions + 35 reponses (71 messages < 64 KiB) doit etre accepte.
    let mut msgs = Vec::new();
    for i in 0..36 {
        msgs.push(ConversationMessage {
            role: ConversationRole::User,
            content: format!("q{i}"),
        });
        if i < 35 {
            msgs.push(ConversationMessage {
                role: ConversationRole::Assistant,
                content: format!("a{i}"),
            });
        }
    }
    assert_eq!(msgs.len(), 71);
    let hist = ConversationHistory::new(msgs);
    assert!(
        hist.is_ok(),
        "CLDB-443: un fil de 36 questions courtes (< 64 KiB) doit etre accepte sans borne arbitraire a 64 messages, recu {hist:?}"
    );
    assert_eq!(hist.unwrap().messages().len(), 71);

    // Temoin : > 64 KiB reste refuse.
    let oversized = ConversationHistory::new(vec![ConversationMessage {
        role: ConversationRole::User,
        content: "x".repeat(MAX_CONVERSATION_BYTES + 1),
    }]);
    assert!(oversized.is_err(), "temoin: > 64 KiB doit rester refuse");

    // 2. Quand un tour depasse les bornes de contexte (conversation_context_bounds), start_for_receipt
    // doit conserver ce motif exact (pas conversation_execution_stopped).
    let dir = tempfile::Builder::new()
        .prefix("c443")
        .rand_bytes(3)
        .tempdir()
        .unwrap();
    let store = Arc::new(UnleashStore::open(StoreConfig::new(dir.path())).unwrap());
    let daemon = store.daemon_state().unwrap();
    let proj = ProjectId::from_u128(0x4430_0001);
    let prof_id = Uuid::from_u128(0x4430_0002);
    store
        .register_principal("user:cldb443", "user", "user:cldb443")
        .unwrap();
    store
        .configure_execution_pool(ExecutionPoolParams::default())
        .unwrap();
    store
        .execute_in_writer_tx(WriteCriticality::Normal, move |tx, now| {
            tx.execute(
                "INSERT INTO projects(project_id, name, weight, state, revision, created_at_ms, updated_at_ms)
                 VALUES(?1, 'p443', 1, 'active', 1, ?2, ?2)",
                params![proj.to_string(), now.as_i64()],
            )?;
            tx.execute(
                "INSERT INTO budget_accounts(account_id, scope_type, scope_id, currency, limit_micros, reserved_micros, spent_micros, revision)
                 VALUES(?1, 'global', 'global', 'USD', 1000000, 0, 0, 1)",
                params![unleash_domain::AccountId::from_u128(0x4430_0099).to_string()],
            )?;
            Ok(())
        })
        .unwrap();

    // Enregistrer un profil distant gratuit (tarif 0 USD) pour atteindre prepare_request sans observe_local_server.
    let profile_payload: unleash_protocol::SetProviderProfilePayload =
        serde_json::from_value(json!({
            "provider_kind": "openai_compatible",
            "dialect": {"kind": "openai_chat_completions", "version": 1},
            "endpoint": "https://fixture.invalid/v1",
            "model": "gpt-443",
            "locality": "approved_remote",
            "server_management": "user_managed",
            "auth": {"kind": "none"},
            "limits": {
                "max_inflight": 4,
                "connect_timeout_ms": 1000,
                "queue_timeout_ms": 1000,
                "load_timeout_ms": 5000,
                "first_token_timeout_ms": 5000,
                "generation_timeout_ms": 5000
            },
            "declared_capabilities": ["text"],
            "pricing": {
                "kind": "user_declared",
                "entry": {
                    "currency": "USD",
                    "input_micros_per_million": 0,
                    "cached_input_micros_per_million": 0,
                    "cache_write_micros_per_million": 0,
                    "output_micros_per_million": 0,
                    "observed_at_ms": 0,
                    "valid_until_ms": 4_102_444_800_000_u64,
                    "source_url": null
                },
                "stale_policy": "block"
            }
        }))
        .unwrap();
    let profile_cfg = ProviderProfileConfiguration {
        schema_version: 1,
        profile_id: prof_id,
        profile_version: 1,
        project_id: Some(proj),
        payload: profile_payload,
        secret_binding: None,
        catalog_binding: None,
    };
    let cfg_bytes = unleash_protocol::canonicalize_to_vec(&profile_cfg).unwrap();
    let cfg_hash = Sha256Digest::from_bytes(&cfg_bytes);
    let prep_obj = store
        .prepare_object(PrepareObjectRequest {
            object_hash: cfg_hash,
            byte_length: cfg_bytes.len() as u64,
            media_type: "application/json".to_owned(),
            owner_kind: "provider_profile".to_owned(),
            owner_id: format!("profile:{prof_id}@1"),
        })
        .unwrap();
    store
        .write_prepared_object_bytes(&prep_obj, &cfg_bytes)
        .unwrap();
    store
        .publish_object_reference(PublishObjectReferenceRequest {
            pin_id: prep_obj.pin_id,
            object_hash: cfg_hash,
            object_generation: prep_obj.object_generation,
            owner_kind: "provider_profile".to_owned(),
            owner_id: format!("profile:{prof_id}@1"),
            source_field: "config_object_hash".to_owned(),
        })
        .unwrap();
    let set_env = CommandEnvelope {
        protocol_version: ProtocolVersion,
        request_id: RequestId::from_u128(0x4430_0010),
        command_id: CommandId::from_u128(0x4430_0011),
        authority_generation: daemon.authority_generation,
        actor_ref: Some("user:cldb443".to_owned()),
        project_id: Some(proj),
        aggregate_id: prof_id,
        expected_revision: unleash_domain::Revision::INITIAL,
        command_type: "SetProviderProfile".to_owned(),
        payload: serde_json::to_value(&profile_cfg.payload)
            .unwrap()
            .as_object()
            .cloned()
            .unwrap(),
    };
    store
        .commit_command(CommitCommandRequest {
            actor_id: ActorId::new("user:cldb443").unwrap(),
            envelope: set_env,
            target_aggregate: AggregateKind::ProviderProfile,
            operation_id: None,
            receipt_state: ReceiptState::Completed,
            result_ref: None,
            retention_days_override: None,
            fence_assertion: None,
            mutation: CommandMutation::SetProviderProfile {
                caller: CallerAuthority {
                    actor_id: ActorId::new("user:cldb443").unwrap(),
                    role: CallerRole::HumanOperator,
                },
                preparation: Box::new(ProviderProfilePreparation {
                    configuration: profile_cfg,
                    content_object_hash: cfg_hash,
                }),
            },
            events: vec![],
            capacity_reservations: vec![],
            budget_reservations: vec![],
        })
        .unwrap();

    let asst: ConversationAssistantRequest = serde_json::from_value(json!({
        "profile_id": prof_id.to_string(),
        "profile_version": 1,
        "model_policy": "allowed_bounded",
        "max_output_tokens": 64,
        "timeout_ms": 5000
    }))
    .unwrap();
    let conv_id = Uuid::from_u128(0x4430_0022);
    let msg1 = store
        .send_human_message_with_assistant(
            SendHumanMessageRequest {
                actor_id: ActorId::new("user:cldb443").unwrap(),
                command_id: CommandId::from_u128(0x4430_0018),
                request_id: RequestId::from_u128(0x4430_0019),
                authority_generation: daemon.authority_generation,
                conversation_id: Some(conv_id),
                project_id: Some(proj),
                mission_id: None,
                subject_kind: ConversationSubjectKind::Project,
                subject_id: proj.to_string(),
                title: None,
                sender_principal_id: "user:cldb443".to_owned(),
                recipient_agent_id: None,
                audience: MessageAudience::Project,
                body_text: "Premier message".to_owned(),
                attachments: vec![],
                visible_to_n2: true,
                needs_processing: false,
                scheduled_invocation_id: None,
            },
            asst.clone(),
            unleash_store::decisions::active_progress_policy(),
        )
        .unwrap();
    let t1_id: Uuid = store
        .read_snapshot(|conn, _| {
            let t: String = conn.query_row(
                "SELECT turn_id FROM conversation_turns WHERE message_id = ?1",
                [msg1.message.message_id.to_string()],
                |r| r.get(0),
            )?;
            Ok(t.parse().unwrap())
        })
        .unwrap();
    store
        .finish_conversation_turn(t1_id, "setup_done".to_owned())
        .unwrap();
    // Attacher une reponse assistant anterieure (created_at_ms=0) pour que prepare_request
    // echoue dans ConversationHistory::new avec conversation_context_bounds.
    let m_prior = Uuid::from_u128(0x4430_0098).to_string();
    store
        .execute_in_writer_tx(WriteCriticality::Normal, move |tx, _| {
            tx.execute(
                "INSERT INTO conversation_messages(message_id, conversation_id, sender_principal_id, audience, body_text, visible_to_n2, needs_processing, created_at_ms)
                 VALUES(?1, ?2, 'user:cldb443', 'project', 'reponse initiale', 1, 0, 0)",
                params![m_prior, conv_id.to_string()],
            )?;
            tx.execute(
                "UPDATE conversation_turns SET response_message_id = ?1 WHERE turn_id = ?2",
                params![m_prior, t1_id.to_string()],
            )?;
            Ok(())
        })
        .unwrap();
    let msg_res = store
        .send_human_message_with_assistant(
            SendHumanMessageRequest {
                actor_id: ActorId::new("user:cldb443").unwrap(),
                command_id: CommandId::from_u128(0x4430_0020),
                request_id: RequestId::from_u128(0x4430_0021),
                authority_generation: daemon.authority_generation,
                conversation_id: Some(conv_id),
                project_id: Some(proj),
                mission_id: None,
                subject_kind: ConversationSubjectKind::Project,
                subject_id: proj.to_string(),
                title: None,
                sender_principal_id: "user:cldb443".to_owned(),
                recipient_agent_id: None,
                audience: MessageAudience::Project,
                body_text: "Question normale".to_owned(),
                attachments: vec![],
                visible_to_n2: true,
                needs_processing: false,
                scheduled_invocation_id: None,
            },
            asst,
            unleash_store::decisions::active_progress_policy(),
        )
        .unwrap();
    let (turn_id_s, receipt_id): (String, unleash_domain::ReceiptId) = store
        .read_snapshot(|conn, _| {
            let (t, r): (String, String) = conn.query_row(
                "SELECT turn_id, command_receipt_id FROM conversation_turns WHERE message_id = ?1",
                [msg_res.message.message_id.to_string()],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )?;
            Ok((t, r.parse()?))
        })
        .unwrap();

    let cfg = DaemonConfig::default();
    let provider_transport =
        crate::provider_probe_generation_service::RemoteProbeEnvironment::from_config(
            &cfg.provider_fixture_tls_roots,
            Arc::clone(&cfg.provider_keyring),
        )
        .unwrap();
    let (drain_started_tx, _draining) = watch::channel(false);
    let (stop_tx, _stop_rx) = mpsc::channel(4);
    let state = Arc::new(DaemonRuntimeState {
        rendezvous_dir: dir.path().to_path_buf(),
        terminal_children: Mutex::new(Vec::new()),
        terminal_host_launcher: Arc::clone(&cfg.terminal_host_launcher),
        broker_activity: crate::broker_activity::BrokerActivity::new(),
        invocation_workers: crate::managed_workers::ManagedWorkers::default(),
        provider_service_hosts:
            crate::provider_service_evaluation::ManagedProviderServiceHosts::new(
                dir.path().to_path_buf(),
            ),
        provider_transport,
        store: Arc::clone(&store),
        worktree_inventories: crate::worktree_inventory::RetainedWorktreeInventories::default(),
        authority_generation: daemon.authority_generation,
        daemon_epoch: daemon.daemon_epoch,
        daemon_instance_id: daemon.daemon_instance_id,
        stream_id: daemon.stream_id,
        mode: Arc::new(RwLock::new(DaemonMode::Ready)),
        browser_search_paths: LocalInventorySearchPaths::default(),
        access: SocketAccess::new(Arc::clone(&cfg.auth_verifier), 16),
        post_commit_hook: None,
        subscriptions: SubscriptionHub::new(16),
        last_published_seq: Arc::new(AsyncMutex::new(None)),
        subscriber_write_timeout: Duration::from_secs(2),
        in_flight_mutations: Arc::new(Semaphore::new(8)),
        drain_started_tx,
        stop_tx,
        supported_execution_versions: cfg.supported_execution_versions,
        restore_activation_supported: cfg.restore_activation_supported,
    });

    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    let final_reason = rt.block_on(async {
        start_for_receipt(&state, receipt_id);
        let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        loop {
            let (st, rsn): (String, Option<String>) = store
                .read_snapshot(|conn, _| {
                    Ok(conn.query_row(
                        "SELECT state, reason FROM conversation_turns WHERE turn_id = ?1",
                        [&turn_id_s],
                        |r| Ok((r.get(0)?, r.get(1)?)),
                    )?)
                })
                .unwrap();
            if st == "failed" {
                return rsn.unwrap_or_default();
            }
            assert!(
                tokio::time::Instant::now() < deadline,
                "timeout turn state={st}"
            );
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    });
    assert_eq!(
        final_reason, "conversation_context_bounds",
        "CLDB-443: conversation_context_bounds doit etre transmis tel quel au lieu d'etre masque en conversation_execution_stopped"
    );
    drop(rt);
    drop(state);
    Arc::into_inner(store).unwrap().shutdown().unwrap();
}
