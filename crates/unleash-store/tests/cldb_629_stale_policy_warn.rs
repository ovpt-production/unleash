// SPDX-License-Identifier: Apache-2.0
//! CLDB-629 : la politique `stale_policy = "warn"` doit permettre l'admission des conversations
//! et des sondes distantes lorsque le tarif est périmé (tout en marquant la réservation périmée),
//! alors que `stale_policy = "block"` continue de refuser avec `PricingStale`.

#![allow(clippy::indexing_slicing)]
#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::too_many_lines,
    reason = "Tests d'intégration CLDB-629 sur unleash-store"
)]

use std::collections::BTreeMap;
use std::sync::Arc;
use std::time::Duration;

use serde_json::json;
use unleash_domain::{
    AccountId, ActorId, CommandId, DataLocality, MicrosAmount, ProjectId, ProviderProbeId,
    RequestId, Revision, TimestampMs,
};
use unleash_protocol::{
    ConversationAssistantRequest, ProviderTestLimits, ProviderTestPhase, TestProviderProfilePayload,
};
use unleash_store::conversations::{
    ConversationSubjectKind, MessageAudience, SendHumanMessageRequest,
};
use unleash_store::{
    AdmissionDecision, AdmissionOutcome, AdmissionUnit, BudgetScopeType, CallerAuthority,
    CallerRole, ExecutionPoolParams, PricingCheckStatus, ProviderProbeMandateChange,
    ProviderProbeMandateIssue, StoreConfig, StoreError, UnleashStore, WriteCriticality,
};
use unleash_testkit::ManualClock;
use uuid::Uuid;

#[allow(dead_code, reason = "Fixture partagée d'admission")]
#[path = "common/admission_fixture.rs"]
mod pool;
use pool::probe_bench::generation as profile;

const PROJECT: ProjectId = ProjectId::from_uuid(pool::PROJECT);
const GLOBAL: AccountId = AccountId::from_u128(0x6290_0001);
const PROJECT_ACCOUNT: AccountId = AccountId::from_u128(0x6290_0002);

fn open_fixture_with_stale_policy(
    stale_policy: &str,
) -> (UnleashStore, tempfile::TempDir, Arc<ManualClock>) {
    let dir = tempfile::tempdir().expect("tempdir");
    let clock = Arc::new(ManualClock::new(10_000));
    let mut config = StoreConfig::new(dir.path());
    config.clock = clock.clone();
    let store = UnleashStore::open(config).expect("open store");
    store
        .configure_execution_pool(ExecutionPoolParams {
            pool_id: pool::POOL,
            ..ExecutionPoolParams::default()
        })
        .expect("pool");
    store
        .execute_in_writer_tx(WriteCriticality::Normal, |tx, now| {
            tx.execute(
                "INSERT INTO projects(project_id,name,weight,state,revision,created_at_ms,updated_at_ms)
                 VALUES(?1,'CLDB-629',1,'active',1,?2,?2)",
                rusqlite::params![PROJECT.to_string(), now.as_i64()],
            )?;
            Ok(())
        })
        .expect("seed project");
    store
        .register_principal("user:profile", "user", "user:profile")
        .expect("principal");
    let _ = store.register_principal("profile-user", "user", profile::actor().as_str());
    let _ = store.register_principal(
        "system:provider-generation-placement",
        "system",
        "system:provider-generation-placement",
    );

    let mut prepared = profile::prepare(&store, 1, Some(PROJECT), "stale-model");
    let mut payload = serde_json::to_value(&prepared.configuration.payload).expect("to_value");
    payload["limits"]["max_inflight"] = json!(50);
    payload["provider_kind"] = json!("openai_compatible");
    payload["endpoint"] = json!("https://fixture.invalid/v1");
    payload["locality"] = json!("approved_remote");
    payload["pricing"] = json!({
        "kind": "user_declared",
        "entry": {
            "currency": "USD",
            "input_micros_per_million": 1_000_000,
            "cached_input_micros_per_million": null,
            "cache_write_micros_per_million": null,
            "output_micros_per_million": 2_000_000,
            "observed_at_ms": 0,
            "valid_until_ms": 120_000,
            "source_url": null
        },
        "stale_policy": stale_policy
    });
    prepared.configuration.payload = serde_json::from_value(payload).expect("from_value");
    prepared.content_object_hash = profile::publish(&store, &prepared.configuration);
    store
        .commit_command(profile::request(&store, prepared, 0x6291_0001))
        .expect("commit profile");

    store
        .upsert_budget_account(
            GLOBAL,
            BudgetScopeType::Global,
            "global",
            "USD",
            MicrosAmount::new(10_000_000),
        )
        .expect("global budget");
    store
        .upsert_budget_account(
            PROJECT_ACCOUNT,
            BudgetScopeType::Project,
            &PROJECT.to_string(),
            "USD",
            MicrosAmount::new(10_000_000),
        )
        .expect("project budget");

    (store, dir, clock)
}

#[test]
fn cldb_629_conversation_stale_policy_warn_admet_et_block_refuse() {
    // 1. Sous stale_policy="warn", un tarif périmé doit être admis avec pricing_status Stale(warn=true).
    let (store_warn, _dir_w, clock_w) = open_fixture_with_stale_policy("warn");
    clock_w.advance(Duration::from_secs(200));

    let msg_res = store_warn
        .send_human_message_with_assistant(
            SendHumanMessageRequest {
                actor_id: profile::actor(),
                command_id: CommandId::from_u128(0x6292_0001),
                request_id: RequestId::from_u128(0x6292_0001),
                authority_generation: store_warn.daemon_state().unwrap().authority_generation,
                conversation_id: Some(Uuid::from_u128(0x6292_1001)),
                project_id: Some(PROJECT),
                mission_id: None,
                subject_kind: ConversationSubjectKind::Project,
                subject_id: PROJECT.to_string(),
                title: None,
                sender_principal_id: "user:profile".into(),
                recipient_agent_id: None,
                audience: MessageAudience::Project,
                body_text: "Test tarif périmé warn".into(),
                attachments: vec![],
                visible_to_n2: true,
                needs_processing: false,
                scheduled_invocation_id: None,
            },
            serde_json::from_value::<ConversationAssistantRequest>(json!({
                "profile_id": profile::PROFILE,
                "profile_version": 1,
                "model_policy": "allowed_bounded",
                "max_output_tokens": 64,
                "timeout_ms": 30_000
            }))
            .unwrap(),
            unleash_store::decisions::active_progress_policy(),
        )
        .expect("queue warn turn");
    let turn_w: Uuid = store_warn
        .read_snapshot(move |db, _| {
            let id: String = db.query_row(
                "SELECT turn_id FROM conversation_turns WHERE message_id=?1",
                [msg_res.message.message_id.to_string()],
                |r| r.get(0),
            )?;
            Ok(id.parse().unwrap())
        })
        .unwrap();

    let observed_status = std::sync::Arc::new(std::sync::Mutex::new(None));
    let obs_c = std::sync::Arc::clone(&observed_status);
    let warn_res = store_warn.admit_conversation_turn(turn_w, move |_snap, unit, budgets| {
        *obs_c.lock().unwrap() = budgets.first().map(|b| b.pricing_status);
        Ok((
            AdmissionDecision::Admit {
                unit,
                deficit_deltas: BTreeMap::from([(Some(PROJECT), 0)]),
                consecutive_controls: 0,
                budgets,
            },
            (),
        ))
    });
    assert!(
        matches!(warn_res, Ok((Some(_), ()))),
        "CLDB-629 : une conversation sous stale_policy=warn avec tarif périmé doit être admise (err: {:?})",
        warn_res.err()
    );
    assert_eq!(
        *observed_status.lock().unwrap(),
        Some(PricingCheckStatus::Stale {
            stale_policy_warn: true
        }),
        "CLDB-629 : la réservation de conversation doit transmettre PricingCheckStatus::Stale {{ stale_policy_warn: true }}"
    );

    // 2. Témoin : sous stale_policy="block", le même tarif périmé reste refusé avec PricingStale.
    let (store_block, _dir_b, clock_b) = open_fixture_with_stale_policy("block");
    clock_b.advance(Duration::from_secs(200));

    let msg_b = store_block
        .send_human_message_with_assistant(
            SendHumanMessageRequest {
                actor_id: profile::actor(),
                command_id: CommandId::from_u128(0x6292_0002),
                request_id: RequestId::from_u128(0x6292_0002),
                authority_generation: store_block.daemon_state().unwrap().authority_generation,
                conversation_id: Some(Uuid::from_u128(0x6292_1002)),
                project_id: Some(PROJECT),
                mission_id: None,
                subject_kind: ConversationSubjectKind::Project,
                subject_id: PROJECT.to_string(),
                title: None,
                sender_principal_id: "user:profile".into(),
                recipient_agent_id: None,
                audience: MessageAudience::Project,
                body_text: "Test tarif périmé block".into(),
                attachments: vec![],
                visible_to_n2: true,
                needs_processing: false,
                scheduled_invocation_id: None,
            },
            serde_json::from_value::<ConversationAssistantRequest>(json!({
                "profile_id": profile::PROFILE,
                "profile_version": 1,
                "model_policy": "allowed_bounded",
                "max_output_tokens": 64,
                "timeout_ms": 30_000
            }))
            .unwrap(),
            unleash_store::decisions::active_progress_policy(),
        )
        .expect("queue block turn");
    let turn_b: Uuid = store_block
        .read_snapshot(move |db, _| {
            let id: String = db.query_row(
                "SELECT turn_id FROM conversation_turns WHERE message_id=?1",
                [msg_b.message.message_id.to_string()],
                |r| r.get(0),
            )?;
            Ok(id.parse().unwrap())
        })
        .unwrap();

    let block_res = store_block.admit_conversation_turn(turn_b, |_snap, unit, budgets| {
        Ok((
            AdmissionDecision::Admit {
                unit,
                deficit_deltas: BTreeMap::from([(Some(PROJECT), 0)]),
                consecutive_controls: 0,
                budgets,
            },
            (),
        ))
    });
    assert!(
        matches!(block_res, Err(StoreError::PricingStale { .. })),
        "témoin : sous stale_policy=block, un tarif périmé doit rester refusé en PricingStale (err: {:?})",
        block_res.err()
    );
}

#[test]
fn cldb_629_sonde_distante_stale_policy_warn_admet_et_block_refuse() {
    let caller = CallerAuthority {
        actor_id: profile::actor(),
        role: CallerRole::HumanOperator,
    };

    // 1. Sonde distante sous stale_policy="warn" après expiration du tarif -> préparation, proposition budget et admission acceptées.
    let (store_w, _dir_w, clock_w) = open_fixture_with_stale_policy("warn");
    clock_w.advance(Duration::from_secs(200));

    let limits = ProviderTestLimits::new(1_000, 1, 32, MicrosAmount::new(100_000));
    let capabilities = vec!["text".to_owned()];
    let mandate_w = profile::scoped_generation_policy(
        &store_w,
        &caller,
        Some(PROJECT),
        ProviderProbeMandateChange::Issue(ProviderProbeMandateIssue {
            principal_id: ActorId::new(
                store_w
                    .read_snapshot(|db, _| {
                        db.query_row(
                            "SELECT principal_id FROM principals WHERE actor_id=?1",
                            [profile::actor().as_str()],
                            |r| r.get::<_, String>(0),
                        )
                        .map_err(StoreError::from_rusqlite)
                    })
                    .unwrap(),
            )
            .unwrap(),
            profile_id: profile::PROFILE,
            profile_version: 1,
            phase: ProviderTestPhase::GenerationProbe,
            locality: DataLocality::ApprovedRemote,
            capability_set: capabilities.clone(),
            limits: limits.clone(),
            expires_at_ms: TimestampMs::new(store_w.config().clock.now_ms().as_i64() + 600_000),
        }),
        0x6293_0001,
        Revision::INITIAL,
    );
    let req_w = TestProviderProfilePayload::try_new(
        profile::PROFILE.to_string(),
        1,
        ProviderTestPhase::GenerationProbe,
        capabilities.clone(),
        limits.clone(),
        DataLocality::ApprovedRemote,
        mandate_w.to_string(),
    )
    .unwrap();
    let probe_w = ProviderProbeId::from_u128(0x6293_1001);
    let env_w = profile::generation_envelope(&store_w, &caller, probe_w, Some(PROJECT), &req_w);

    let prep_w = store_w.commit_provider_generation_preparation(&env_w, &caller);
    assert!(
        prep_w.is_ok(),
        "CLDB-629 : la préparation de sonde distante sous stale_policy=warn doit accepter un tarif périmé (obtenu: {prep_w:?})"
    );
    store_w
        .commit_provider_generation_authorizing(&env_w, &caller, profile::first_phase)
        .expect("authorizing")
        .expect("authorizing some");

    let placement_w = store_w
        .decide_remote_provider_generation_placement(&env_w, &caller)
        .expect(
            "CLDB-629 : placement distant sous stale_policy=warn doit accepter un tarif périmé",
        );
    assert!(
        placement_w.is_some(),
        "CLDB-629 : décision de placement distant attendue sous stale_policy=warn"
    );
    let proposal_res = store_w.provider_probe_budget_proposal(probe_w);
    let proposal = proposal_res
        .expect("CLDB-629 : provider_probe_budget_proposal doit réussir sous stale_policy=warn")
        .expect("proposition attendue");
    assert_eq!(
        proposal.pricing_status,
        PricingCheckStatus::Stale {
            stale_policy_warn: true
        },
        "CLDB-629 : la proposition de sonde doit conserver PricingCheckStatus::Stale {{ stale_policy_warn: true }}"
    );

    let snap = store_w.execution_admission_snapshot(pool::POOL).unwrap();
    let admit_res = store_w.commit_execution_admission(pool::POOL, snap.token, move |_| {
        Ok(AdmissionDecision::Admit {
            unit: AdmissionUnit::Probe(probe_w),
            deficit_deltas: BTreeMap::from([(Some(PROJECT), 0)]),
            consecutive_controls: 0,
            budgets: vec![proposal.clone()],
        })
    });
    assert!(
        matches!(admit_res, Ok(AdmissionOutcome::Admitted(_))),
        "CLDB-629 : l'admission de la sonde distante sous stale_policy=warn doit réussir (obtenu: {admit_res:?})"
    );

    // 2. Témoin : sonde distante sous stale_policy="block" reste refusée.
    let (store_b, _dir_b, clock_b) = open_fixture_with_stale_policy("block");
    clock_b.advance(Duration::from_secs(200));
    let mandate_b = profile::scoped_generation_policy(
        &store_b,
        &caller,
        Some(PROJECT),
        ProviderProbeMandateChange::Issue(ProviderProbeMandateIssue {
            principal_id: ActorId::new(
                store_b
                    .read_snapshot(|db, _| {
                        db.query_row(
                            "SELECT principal_id FROM principals WHERE actor_id=?1",
                            [profile::actor().as_str()],
                            |r| r.get::<_, String>(0),
                        )
                        .map_err(StoreError::from_rusqlite)
                    })
                    .unwrap(),
            )
            .unwrap(),
            profile_id: profile::PROFILE,
            profile_version: 1,
            phase: ProviderTestPhase::GenerationProbe,
            locality: DataLocality::ApprovedRemote,
            capability_set: capabilities.clone(),
            limits: limits.clone(),
            expires_at_ms: TimestampMs::new(store_b.config().clock.now_ms().as_i64() + 600_000),
        }),
        0x6293_0002,
        Revision::INITIAL,
    );
    let req_b = TestProviderProfilePayload::try_new(
        profile::PROFILE.to_string(),
        1,
        ProviderTestPhase::GenerationProbe,
        capabilities,
        limits,
        DataLocality::ApprovedRemote,
        mandate_b.to_string(),
    )
    .unwrap();
    let probe_b = ProviderProbeId::from_u128(0x6293_1002);
    let env_b = profile::generation_envelope(&store_b, &caller, probe_b, Some(PROJECT), &req_b);
    let prep_b = store_b.commit_provider_generation_preparation(&env_b, &caller);
    assert!(
        prep_b.is_err(),
        "témoin : la préparation de sonde distante sous stale_policy=block doit rester refusée (obtenu: {prep_b:?})"
    );
}
