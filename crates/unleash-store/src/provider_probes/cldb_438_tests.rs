// SPDX-License-Identifier: Apache-2.0
#![allow(clippy::too_many_lines, clippy::indexing_slicing)]
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use std::sync::Arc;

use rusqlite::params;
use serde_json::json;
use unleash_domain::{
    AccountId, ActorId, CommandId, DataLocality, MicrosAmount, ProjectId, ProviderProbeId,
    RequestId, Revision, TimestampMs,
};
use unleash_protocol::{
    ConversationAssistantRequest, PlacementClass, ProviderPricing, ProviderTestLimits,
    ProviderTestPhase, TestProviderProfilePayload,
};
use unleash_testkit::ManualClock;
use uuid::Uuid;

use crate::conversations::{ConversationSubjectKind, MessageAudience, SendHumanMessageRequest};
use crate::provider_probes::{generation_fixture, validate_admission_budgets};
use crate::{
    BudgetScopeType, CallerAuthority, CallerRole, ExecutionPoolParams, ProviderProbeMandateChange,
    ProviderProbeMandateIssue, StoreConfig, StoreError, UnleashStore, WriteCriticality,
};

fn admit_turn(
    store: &UnleashStore,
    project: ProjectId,
    turn: Uuid,
) -> Result<Option<crate::conversation_turns::AdmittedConversationTurn>, StoreError> {
    store
        .admit_conversation_turn(turn, move |_, unit, budgets| {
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
        .map(|(admitted, ())| admitted)
}

#[test]
fn cldb_438_self_hosted_private_none_local_pricing_admits_chat_and_probe() {
    let dir = tempfile::Builder::new()
        .prefix("c438")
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
    let _pool = generation_fixture::initialize_pool(&store, &caller);
    let _ = store.configure_execution_pool(ExecutionPoolParams::default());
    let project = ProjectId::from_u128(0x4380_0001);
    store
        .execute_in_writer_tx(WriteCriticality::Normal, move |tx, now| {
            tx.execute(
                "INSERT INTO projects(project_id, name, weight, state, revision, created_at_ms, updated_at_ms)
                 VALUES(?1, 'p438', 1, 'active', 1, ?2, ?2)",
                params![project.to_string(), now.as_i64()],
            )?;
            Ok(())
        })
        .unwrap();

    // Profil serveur IA prive (self_hosted_private) en approved_remote avec tarif NoneLocal.
    let mut prep = generation_fixture::prepare(&store, 1, Some(project), "vllm-private");
    let mut payload = serde_json::to_value(&prep.configuration.payload).unwrap();
    payload["provider_kind"] = json!("openai_compatible");
    payload["endpoint"] = json!("https://llm.internal.example/v1");
    payload["locality"] = json!("approved_remote");
    payload["placement_class"] = serde_json::to_value(PlacementClass::SelfHostedPrivate).unwrap();
    payload["pricing"] = serde_json::to_value(ProviderPricing::NoneLocal).unwrap();
    prep.configuration.payload = serde_json::from_value(payload).unwrap();
    prep.content_object_hash = generation_fixture::publish(&store, &prep.configuration);
    store
        .commit_command(generation_fixture::profile_request(
            &store,
            prep,
            caller.clone(),
            0x4380_0010,
        ))
        .unwrap();

    // 1. Conversation sans aucun compte budget -> doit etre admise sans PricingUnknown.
    let auth = store.daemon_state().unwrap().authority_generation;
    let assistant_req: ConversationAssistantRequest = serde_json::from_value(json!({
        "profile_id": generation_fixture::PROFILE,
        "profile_version": 1,
        "model_policy": "allowed_bounded",
        "max_output_tokens": 32,
        "timeout_ms": 5000
    }))
    .unwrap();
    let msg_res = store
        .send_human_message_with_assistant(
            SendHumanMessageRequest {
                actor_id: generation_fixture::actor(),
                command_id: CommandId::from_u128(0x4380_0020),
                request_id: RequestId::from_u128(0x4380_0021),
                authority_generation: auth,
                conversation_id: Some(Uuid::from_u128(0x4380_0022)),
                project_id: Some(project),
                mission_id: None,
                subject_kind: ConversationSubjectKind::Project,
                subject_id: project.to_string(),
                title: None,
                sender_principal_id: "profile-user".to_owned(),
                recipient_agent_id: None,
                audience: MessageAudience::Project,
                body_text: "Bonjour serveur prive".to_owned(),
                attachments: vec![],
                visible_to_n2: true,
                needs_processing: false,
                scheduled_invocation_id: None,
            },
            assistant_req,
            crate::decisions::active_progress_policy(),
        )
        .unwrap();
    let turn_id: Uuid = store
        .read_snapshot(|conn, _| {
            let s: String = conn.query_row(
                "SELECT turn_id FROM conversation_turns WHERE message_id = ?1",
                [msg_res.message.message_id.to_string()],
                |r| r.get(0),
            )?;
            Ok(s.parse().unwrap())
        })
        .unwrap();
    let turn_admitted = admit_turn(&store, project, turn_id);
    if let Err(err) = turn_admitted {
        panic!(
            "CLDB-438: un serveur IA prive sans tarif (NoneLocal) doit etre admis en conversation sans PricingUnknown, recu {err:?}"
        );
    } else if turn_admitted.ok().flatten().is_none() {
        panic!("CLDB-438: tour non admis alors que le pool est disponible");
    }
    store
        .finish_conversation_turn(turn_id, "cldb438_done".to_owned())
        .unwrap();

    // 2. Sonde de generation sur le meme profil NoneLocal sans compte budget -> Ok(None) & validate Ok(()).
    let limits = ProviderTestLimits::new(1_000, 1, 32, MicrosAmount::new(100_000));
    let caps = vec!["text".to_owned()];
    let mandate = generation_fixture::scoped_generation_policy(
        &store,
        &caller,
        Some(project),
        ProviderProbeMandateChange::Issue(ProviderProbeMandateIssue {
            principal_id: ActorId::new("profile-user").unwrap(),
            profile_id: generation_fixture::PROFILE,
            profile_version: 1,
            phase: ProviderTestPhase::GenerationProbe,
            locality: DataLocality::ApprovedRemote,
            capability_set: caps.clone(),
            limits: limits.clone(),
            expires_at_ms: TimestampMs::new(30_000),
        }),
        0x4380_0030,
        Revision::INITIAL,
    );
    let probe_req = TestProviderProfilePayload::try_new(
        generation_fixture::PROFILE.to_string(),
        1,
        ProviderTestPhase::GenerationProbe,
        caps,
        limits,
        DataLocality::ApprovedRemote,
        mandate.to_string(),
    )
    .unwrap();
    let probe_id = ProviderProbeId::from_u128(0x4380_0031);
    let probe_env = generation_fixture::generation_envelope(
        &store,
        &caller,
        probe_id,
        Some(project),
        &probe_req,
    );
    store
        .commit_provider_generation_preparation(&probe_env, &caller)
        .expect("CLDB-438: la preparation d'une sonde sur serveur prive NoneLocal doit reussir");
    store
        .commit_provider_generation_authorizing(
            &probe_env,
            &caller,
            generation_fixture::first_phase,
        )
        .unwrap()
        .unwrap();
    let proposal = store.provider_probe_budget_proposal(probe_id).expect(
        "CLDB-438: provider_probe_budget_proposal sur serveur prive NoneLocal ne doit pas renvoyer PricingUnknown",
    );
    assert!(proposal.is_none());
    let cfg_clone = store.config().clone();
    store
        .execute_in_writer_tx(WriteCriticality::Normal, move |tx, _| {
            validate_admission_budgets(tx, &cfg_clone, probe_id, &[])
        })
        .expect("CLDB-438: validate_admission_budgets doit accepter une sonde NoneLocal sans reservation");

    // 3. Temoin : un compte global depasse doit continuer de bloquer conversation ET sonde.
    let global_acc = AccountId::from_u128(0x4380_0099);
    store
        .execute_in_writer_tx(WriteCriticality::Normal, move |tx, _| {
            tx.execute(
                "INSERT INTO budget_accounts(account_id, scope_type, scope_id, currency, limit_micros, reserved_micros, spent_micros, revision)
                 VALUES(?1, ?2, 'global', 'USD', 100, 0, 200, 1)",
                params![global_acc.to_string(), BudgetScopeType::Global.as_str()],
            )?;
            Ok(())
        })
        .unwrap();
    let assistant_req2: ConversationAssistantRequest = serde_json::from_value(json!({
        "profile_id": generation_fixture::PROFILE,
        "profile_version": 1,
        "model_policy": "allowed_bounded",
        "max_output_tokens": 32,
        "timeout_ms": 5000
    }))
    .unwrap();
    let msg_res2 = store
        .send_human_message_with_assistant(
            SendHumanMessageRequest {
                actor_id: generation_fixture::actor(),
                command_id: CommandId::from_u128(0x4380_0040),
                request_id: RequestId::from_u128(0x4380_0041),
                authority_generation: auth,
                conversation_id: Some(Uuid::from_u128(0x4380_0042)),
                project_id: Some(project),
                mission_id: None,
                subject_kind: ConversationSubjectKind::Project,
                subject_id: project.to_string(),
                title: None,
                sender_principal_id: "profile-user".to_owned(),
                recipient_agent_id: None,
                audience: MessageAudience::Project,
                body_text: "Message sur budget epuise".to_owned(),
                attachments: vec![],
                visible_to_n2: true,
                needs_processing: false,
                scheduled_invocation_id: None,
            },
            assistant_req2,
            crate::decisions::active_progress_policy(),
        )
        .unwrap();
    let turn_id2: Uuid = store
        .read_snapshot(|conn, _| {
            let s: String = conn.query_row(
                "SELECT turn_id FROM conversation_turns WHERE message_id = ?1",
                [msg_res2.message.message_id.to_string()],
                |r| r.get(0),
            )?;
            Ok(s.parse().unwrap())
        })
        .unwrap();
    assert!(
        matches!(
            admit_turn(&store, project, turn_id2),
            Err(StoreError::BudgetExhausted { .. })
        ),
        "temoin: un compte epuise doit toujours bloquer une conversation NoneLocal"
    );
    let cfg_clone2 = store.config().clone();
    let probe_over = store.execute_in_writer_tx(WriteCriticality::Normal, move |tx, _| {
        validate_admission_budgets(tx, &cfg_clone2, probe_id, &[])
    });
    assert!(
        matches!(probe_over, Err(StoreError::BudgetExhausted { .. })),
        "temoin: un compte epuise doit toujours bloquer une sonde NoneLocal"
    );
    store.shutdown().unwrap();
}
