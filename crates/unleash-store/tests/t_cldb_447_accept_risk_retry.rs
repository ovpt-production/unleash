// SPDX-License-Identifier: Apache-2.0
//! CLDB-447 : ResolveActionOutcome accept_risk_retry sur un tour de conversation en issue inconnue.
#![allow(clippy::doc_markdown)]
#![allow(
    clippy::unwrap_used,
    clippy::panic,
    clippy::indexing_slicing,
    clippy::too_many_lines,
    reason = "Harnais de preuve isolé CLDB-447 sur unleash-store"
)]

use serde_json::json;
use std::{collections::BTreeMap, sync::Arc};
#[allow(dead_code, reason = "Fixture partagée d'admission")]
#[path = "common/admission_fixture.rs"]
mod pool;
use pool::probe_bench::generation as profile;

use unleash_domain::{
    AccountId, ActionId, ActionOrigin, AuthorizationEvaluationId, CommandId, DispatchId,
    LineageFence, MicrosAmount, ProjectId, ReconcileStrategy, RequestId, Revision, Sha256Digest,
    TimestampMs,
};
use unleash_protocol::{
    CommandEnvelope, ConversationAssistantRequest, ProtocolVersion, ReceiptState, canonical_sha256,
    canonicalize_to_vec,
};
use unleash_store::conversation_turns::AdmittedConversationTurn;
use unleash_store::conversations::{
    ConversationSubjectKind, MessageAudience, SendHumanMessageRequest,
};
use unleash_store::{
    ActionOutcomeDisposition, AdmissionDecision, AdmissionUnit, AggregateKind,
    BrokerAuthorizationCause, BrokerAuthorizationDecision, BrokerAuthorizationOutcome, BrokerCause,
    BrokerEvaluation, BrokerExecutor, BrokerIntent, BrokerPhase, BrokerPhaseRequest,
    BudgetScopeType, CallerAuthority, CallerRole, CommandMutation, CommitCommandRequest,
    ExecutionPoolParams, ProviderServiceProcessIdentity, StoreConfig, StoreError, UnleashStore,
    UserManagedLocalPeerObservation, UserManagedLocalShowEvidence, WriteCriticality,
};
use unleash_testkit::ManualClock;
use uuid::Uuid;

const PROJECT: ProjectId = ProjectId::from_uuid(pool::PROJECT);
const GLOBAL: AccountId = AccountId::from_u128(0x4470_ca01);
const PROJECT_ACCOUNT: AccountId = AccountId::from_u128(0x4470_ca02);
const PROVIDER: AccountId = AccountId::from_u128(0x4470_ca03);

fn setup_store(tag: &str, remote: bool) -> (UnleashStore, tempfile::TempDir) {
    let _ = tag;
    let dir = tempfile::Builder::new()
        .prefix("c447")
        .rand_bytes(3)
        .tempdir()
        .unwrap();
    let clock = Arc::new(ManualClock::new(10_000));
    let mut config = StoreConfig::new(dir.path());
    config.clock = clock;
    let store = UnleashStore::open(config).unwrap();
    store
        .configure_execution_pool(ExecutionPoolParams::default())
        .unwrap();
    store
        .execute_in_writer_tx(WriteCriticality::Normal, |tx, now| {
            tx.execute(
                "INSERT INTO projects(project_id,name,weight,state,revision,created_at_ms,updated_at_ms) VALUES(?1,'CLDB-447',1,'active',1,?2,?2)",
                rusqlite::params![PROJECT.to_string(), now.as_i64()],
            )?;
            Ok(())
        })
        .unwrap();
    store
        .register_principal("user:profile", "user", "user:profile")
        .unwrap();
    let mut prepared = profile::prepare(&store, 1, Some(PROJECT), "cldb-447-chat");
    let mut payload = serde_json::to_value(&prepared.configuration.payload).unwrap();
    payload["limits"]["max_inflight"] = json!(50);
    if remote {
        payload["provider_kind"] = json!("openai_compatible");
        payload["endpoint"] = json!("https://fixture.invalid/v1");
        payload["locality"] = json!("approved_remote");
        payload["pricing"] = json!({"kind":"user_declared","entry":{
            "currency":"USD","input_micros_per_million":1_000_000,
            "cached_input_micros_per_million":3_000_000,"cache_write_micros_per_million":2_000_000,
            "output_micros_per_million":2_000_000,"observed_at_ms":0,"valid_until_ms":120_000,"source_url":null
        },"stale_policy":"block"});
    } else {
        payload["provider_kind"] = json!("ollama");
        payload["dialect"] = json!({"kind": "ollama_chat", "version": 1});
        payload["endpoint"] = json!("http://127.0.0.1:1234/");
    }
    prepared.configuration.payload = serde_json::from_value(payload).unwrap();
    prepared.content_object_hash = profile::publish(&store, &prepared.configuration);
    store
        .commit_command(profile::request(&store, prepared, 0x4470_0001))
        .unwrap();
    (store, dir)
}

fn setup_budgets(store: &UnleashStore) {
    store
        .upsert_budget_account(
            GLOBAL,
            BudgetScopeType::Global,
            "global",
            "USD",
            MicrosAmount::new(1_000_000),
        )
        .unwrap();
    store
        .upsert_budget_account(
            PROJECT_ACCOUNT,
            BudgetScopeType::Project,
            &PROJECT.to_string(),
            "USD",
            MicrosAmount::new(1_000_000),
        )
        .unwrap();
    store
        .upsert_budget_account(
            PROVIDER,
            BudgetScopeType::Provider,
            "openai_compatible",
            "USD",
            MicrosAmount::new(1_000_000),
        )
        .unwrap();
}

fn send_conv(store: &UnleashStore, conv_id: Uuid, cmd_seed: u128) -> Result<Uuid, StoreError> {
    let req = SendHumanMessageRequest {
        actor_id: profile::actor(),
        command_id: CommandId::from_u128(cmd_seed),
        request_id: RequestId::from_u128(cmd_seed),
        authority_generation: store.daemon_state().unwrap().authority_generation,
        conversation_id: Some(conv_id),
        project_id: Some(PROJECT),
        mission_id: None,
        subject_kind: ConversationSubjectKind::Project,
        subject_id: PROJECT.to_string(),
        title: None,
        sender_principal_id: "user:profile".into(),
        recipient_agent_id: None,
        audience: MessageAudience::Project,
        body_text: "Question utilisateur CLDB-447".into(),
        attachments: vec![],
        visible_to_n2: true,
        needs_processing: false,
        scheduled_invocation_id: None,
    };
    let assistant: ConversationAssistantRequest = serde_json::from_value(json!({
        "profile_id": profile::PROFILE,
        "profile_version": 1,
        "model_policy": "allowed_bounded",
        "max_output_tokens": 64,
        "timeout_ms": 60_000
    }))
    .unwrap();
    let result = store.send_human_message_with_assistant(
        req,
        assistant,
        unleash_store::decisions::active_progress_policy(),
    )?;
    store.read_snapshot(move |db, _| {
        Ok(db
            .query_row(
                "SELECT turn_id FROM conversation_turns WHERE message_id=?1",
                [result.message.message_id.to_string()],
                |r| r.get::<_, String>(0),
            )?
            .parse()
            .unwrap())
    })
}

fn admit(store: &UnleashStore, turn: Uuid) -> Result<Option<AdmittedConversationTurn>, StoreError> {
    let (context, _) = store.conversation_turn_context(turn)?;
    store
        .admit_conversation_turn(turn, move |_, unit, budgets| {
            assert_eq!(unit, AdmissionUnit::Invocation(context.invocation_id));
            Ok((
                AdmissionDecision::Admit {
                    unit,
                    deficit_deltas: BTreeMap::from([(Some(PROJECT), 0)]),
                    consecutive_controls: 0,
                    budgets,
                },
                (),
            ))
        })
        .map(|(admitted, ())| admitted)
}

fn dispatch_to_unknown(
    store: &UnleashStore,
    admitted: &AdmittedConversationTurn,
    local_peer: Option<&UserManagedLocalPeerObservation>,
    seed: u128,
) {
    let context = &admitted.context;
    let payload_digest = Sha256Digest::from_bytes(format!("cldb-447-{seed}").as_bytes());
    store
        .bind_conversation_request(admitted.turn_id, payload_digest)
        .unwrap();
    if let Some(peer) = local_peer {
        store
            .adopt_conversation_local_attestation(
                admitted.turn_id,
                peer.clone(),
                UserManagedLocalShowEvidence {
                    show_endpoint: "http://127.0.0.1:1234/api/show".into(),
                    response_digest: Sha256Digest::from_bytes(b"local-show-447"),
                },
            )
            .unwrap();
    }
    let destination = context.profile.payload.endpoint_destination().unwrap();
    let local = context.profile.payload.locality() == unleash_domain::DataLocality::LocalOnly;
    let attempt_id = admitted.admission.attempt_id.unwrap();
    let fence = LineageFence::new(
        context.authority_generation,
        context.daemon_epoch,
        admitted.admission.lease.fence,
    );
    let manifest = json!({
        "action_id": context.action_id,
        "subject": {
            "kind": "invocation",
            "principal_id": context.principal_id,
            "cause_ref": format!("receipt:{}", admitted.receipt_id),
            "invocation_id": context.invocation_id,
            "attempt_id": attempt_id,
            "replay_worker_id": null,
            "agent_id": context.agent_id,
            "mission_id": null,
            "role_version": null,
        },
        "project_id": context.project_id,
        "verb": if local { "model.ollama.chat" } else { "model.conversation.remote" },
        "resource_refs": [
            {
                "kind": "model_target",
                "value": {
                    "provider": if local { "ollama" } else { "openai-compatible" },
                    "model_id": context.profile.payload.model(),
                    "locality": context.profile.payload.locality(),
                }
            },
            {
                "kind": "network_endpoint",
                "value": {
                    "host": destination.host(),
                    "port": destination.port(),
                    "is_private_or_loopback": local,
                }
            }
        ],
        "payload_digest": payload_digest,
        "reconcile_strategy": "observe_then_decide",
        "effects_class": "model_dispatch",
        "scope_revision": context.scope_revision,
        "policy_revision": context.policy_revision,
        "lineage_fence": fence,
        "action_deadline": context.deadline_ms.as_i64(),
        "isolation_requirements": {
            "mode": "standard",
            "require_process_confinement": false,
            "required_capabilities": []
        },
        "secret_refs": [],
        "provenance": { "origin": "engine_internal" }
    })
    .as_object()
    .unwrap()
    .clone();
    let intent = BrokerIntent {
        action_id: context.action_id,
        origin: ActionOrigin::Invocation {
            invocation_id: context.invocation_id,
            attempt_id,
        },
        principal_id: context.principal_id.clone(),
        cause: BrokerCause::CommandReceipt {
            receipt_id: admitted.receipt_id,
        },
        project_id: context.project_id,
        payload_digest,
        scope_revision: Revision::new(context.scope_revision),
        policy_revision: Revision::new(context.policy_revision),
        lineage_fence: fence,
        action_deadline: context.deadline_ms,
        reconcile_strategy: ReconcileStrategy::ObserveThenDecide,
        intent_digest: canonical_sha256(&manifest).unwrap(),
        manifest,
    };
    let evaluation = BrokerEvaluation {
        evaluation_id: AuthorizationEvaluationId::from_u128(seed),
        previous_evaluation_id: None,
    };
    store
        .commit_broker_phase(BrokerPhaseRequest {
            authority_generation: context.authority_generation,
            expected_revision: Revision::INITIAL,
            evaluation,
            phase: BrokerPhase::Authorizing {
                intent: intent.clone(),
            },
        })
        .unwrap();
    let decision = BrokerAuthorizationDecision {
        action_id: intent.action_id,
        evaluation_id: evaluation.evaluation_id,
        source_evaluation_id: None,
        decision_ref: format!("decision:cldb447:{seed}"),
        policy_revision: intent.policy_revision,
        scope_revision: intent.scope_revision,
        payload_digest: intent.payload_digest,
        expiry: None,
        applied_obligations: vec![],
        fallback_policy_ref: None,
        from_cache: false,
        executor: BrokerExecutor::Unleash,
    };
    store
        .commit_broker_phase(BrokerPhaseRequest {
            authority_generation: context.authority_generation,
            expected_revision: Revision::new(1),
            evaluation,
            phase: BrokerPhase::Authorization {
                action_id: intent.action_id,
                intent_digest: intent.intent_digest,
                outcome: BrokerAuthorizationOutcome::Authorized {
                    decision: decision.clone(),
                },
                cause: BrokerAuthorizationCause::Evaluation,
            },
        })
        .unwrap();
    store
        .commit_broker_phase(BrokerPhaseRequest {
            authority_generation: context.authority_generation,
            expected_revision: Revision::new(2),
            evaluation,
            phase: BrokerPhase::Dispatch {
                action_id: intent.action_id,
                intent_digest: intent.intent_digest,
                decision,
                dispatch_id: DispatchId::from_u128(seed + 1),
                fence,
            },
        })
        .unwrap();
    store
        .finish_conversation_turn(admitted.turn_id, "network_cut".into())
        .unwrap();
}

fn resolve_outcome(
    store: &UnleashStore,
    cmd_seed: u128,
    action_id: ActionId,
    disposition: ActionOutcomeDisposition,
) {
    let authority = store.active_authority_generation().unwrap();
    let rev: i64 = store
        .read_snapshot(move |db, _| {
            Ok(db.query_row(
                "SELECT revision FROM actions WHERE action_id=?1",
                [action_id.to_string()],
                |r| r.get(0),
            )?)
        })
        .unwrap();
    store
        .commit_command(CommitCommandRequest {
            actor_id: profile::actor(),
            envelope: CommandEnvelope {
                protocol_version: ProtocolVersion,
                request_id: RequestId::from_u128(cmd_seed),
                command_id: CommandId::from_u128(cmd_seed),
                authority_generation: authority,
                actor_ref: None,
                project_id: Some(PROJECT),
                aggregate_id: action_id.as_uuid(),
                expected_revision: Revision::new(u64::try_from(rev).unwrap()),
                command_type: "ResolveActionOutcome".into(),
                payload: json!({
                    "action_id": action_id,
                    "disposition": disposition.as_str(),
                    "reason": "autorisation humaine CLDB-447",
                })
                .as_object()
                .unwrap()
                .clone(),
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
                    actor_id: profile::actor(),
                    role: CallerRole::HumanOperator,
                },
                disposition,
                reason: "autorisation humaine CLDB-447".into(),
                evidence_ref: None,
            },
            events: vec![],
            capacity_reservations: vec![],
            budget_reservations: vec![],
        })
        .unwrap();
}

#[test]
fn cldb_447_accept_risk_retry_libere_le_fil_le_budget_et_la_place_locale() {
    // 1. Fil distant : ResolveActionOutcome(AcceptRiskRetry) règle le coût maximal,
    //    débloque l'assistant et permet une nouvelle question (ainsi qu'une seconde réconciliation).
    let (store, _dir) = setup_store("cldb-447-remote", true);
    setup_budgets(&store);
    let conv_id = Uuid::from_u128(0x4471_0001);
    let turn1 = send_conv(&store, conv_id, 0x4471_1001).unwrap();
    let admitted1 = admit(&store, turn1).unwrap().unwrap();
    let expected_micros = u64::try_from(
        canonicalize_to_vec(&admitted1.context.messages)
            .unwrap()
            .len(),
    )
    .unwrap()
        * 3
        + 64 * 2;
    dispatch_to_unknown(&store, &admitted1, None, 0x4471_2001);
    assert!(send_conv(&store, conv_id, 0x4471_1002).is_err());

    resolve_outcome(
        &store,
        0x4471_1003,
        admitted1.context.action_id,
        ActionOutcomeDisposition::AcceptRiskRetry,
    );

    for acc_id in [GLOBAL, PROJECT_ACCOUNT, PROVIDER] {
        let acc = store.budget_account(acc_id).unwrap();
        assert_eq!(
            (acc.reserved_micros, acc.spent_micros),
            (MicrosAmount::ZERO, MicrosAmount::new(expected_micros)),
            "CLDB-447: accept_risk_retry doit libérer la réserve et imputer le coût maximal"
        );
    }

    let turn2 = send_conv(&store, conv_id, 0x4471_1004)
        .expect("CLDB-447: après accept_risk_retry le fil doit accepter une nouvelle question");
    let admitted2 = admit(&store, turn2).unwrap().unwrap();
    dispatch_to_unknown(&store, &admitted2, None, 0x4471_2010);

    // Une seconde réconciliation sur le même agent doit encore débloquer l'agent
    // (l'ancienne action accept_risk_retry ne doit plus bloquer release_turn_agent_if_clear_tx).
    resolve_outcome(
        &store,
        0x4471_1005,
        admitted2.context.action_id,
        ActionOutcomeDisposition::AbandonEffect,
    );
    let turn3 = send_conv(&store, conv_id, 0x4471_1006).expect(
        "CLDB-447: une action antérieure accept_risk_retry ne doit pas bloquer la libération ultérieure de l'agent",
    );
    let admitted3 = admit(&store, turn3).unwrap().unwrap();
    store
        .finish_conversation_turn(admitted3.turn_id, "clean_finish".into())
        .unwrap();
    store.shutdown().unwrap();

    // 2. Fil local (Ollama) : accept_risk_retry libère aussi la place d'exécution locale.
    let (lstore, _ldir) = setup_store("cldb-447-local", false);
    let lconv = Uuid::from_u128(0x4472_0001);
    let lturn1 = send_conv(&lstore, lconv, 0x4472_1001).unwrap();
    let peer = UserManagedLocalPeerObservation {
        endpoint: "127.0.0.1:1234".parse().unwrap(),
        process: ProviderServiceProcessIdentity {
            pid: 4242,
            pgid: 4242,
            owner_uid: 501,
            boot_identity: "boot-447".into(),
            start_identity: "start-447".into(),
        },
        identity_backend: "macos_proc_pidinfo".into(),
        executable_basename: "ollama".into(),
        executable_digest: None,
        observed_at_ms: TimestampMs::new(10_000),
    };
    lstore
        .bind_conversation_local_server(lturn1, peer.clone())
        .unwrap();
    let ladmitted1 = admit(&lstore, lturn1).unwrap().unwrap();
    dispatch_to_unknown(&lstore, &ladmitted1, Some(&peer), 0x4472_2001);
    assert_eq!(
        lstore
            .execution_pool_state(pool::POOL)
            .unwrap()
            .current_occupation,
        1
    );

    resolve_outcome(
        &lstore,
        0x4472_1002,
        ladmitted1.context.action_id,
        ActionOutcomeDisposition::AcceptRiskRetry,
    );
    assert_eq!(
        lstore
            .execution_pool_state(pool::POOL)
            .unwrap()
            .current_occupation,
        0,
        "CLDB-447: accept_risk_retry doit libérer la place d'exécution du serveur local"
    );
    let lturn2 = send_conv(&lstore, lconv, 0x4472_1003).expect(
        "CLDB-447: le fil local doit accepter une nouvelle question après accept_risk_retry",
    );
    lstore.bind_conversation_local_server(lturn2, peer).unwrap();
    assert!(admit(&lstore, lturn2).unwrap().is_some());
    lstore.shutdown().unwrap();
}
