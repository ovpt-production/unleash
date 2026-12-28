// SPDX-License-Identifier: Apache-2.0
#![allow(clippy::too_many_lines, clippy::unreadable_literal)]
#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing
)]

use std::sync::Arc;

use serde_json::{Value, json};
use unleash_domain::ClockPort as _;
use unleash_domain::{
    ActorId, CommandId, RequestId, Revision, SecretRef, Sha256Digest, TimestampMs,
};
use unleash_protocol::{
    CommandEnvelope, ConversationAssistantRequest, ProtocolVersion, ReasonCode, ReceiptState,
    SetProviderProfilePayload, canonicalize_to_vec,
};
use unleash_store::conversations::{
    ConversationSubjectKind, MessageAudience, SendHumanMessageRequest,
};
use unleash_store::decisions::{DeclassificationVerdict, RecordDeclassificationDecisionRequest};
use unleash_store::{
    AggregateKind, CallerAuthority, CallerRole, CommandMutation, CommitCommandRequest,
    PrepareObjectRequest, ProviderProfileConfiguration, ProviderProfilePreparation,
    ProviderSecretBinding, PublishObjectReferenceRequest, SecretReferenceInput, StoreConfig,
    StoreError, UnleashStore, WriteCriticality,
};
use unleash_testkit::ManualClock;
use uuid::Uuid;

fn publish_profile_config(
    store: &UnleashStore,
    config: &ProviderProfileConfiguration,
) -> Sha256Digest {
    let bytes = canonicalize_to_vec(config).unwrap();
    let hash = Sha256Digest::from_bytes(&bytes);
    let handle = store
        .prepare_object(PrepareObjectRequest {
            object_hash: hash,
            byte_length: bytes.len() as u64,
            media_type: "application/json".into(),
            owner_kind: "provider_profile".into(),
            owner_id: config.profile_id.to_string(),
        })
        .unwrap();
    store.write_prepared_object_bytes(&handle, &bytes).unwrap();
    store
        .publish_owned_object_reference(PublishObjectReferenceRequest {
            pin_id: handle.pin_id,
            object_hash: hash,
            object_generation: handle.object_generation,
            owner_kind: "provider_profile".into(),
            owner_id: config.profile_id.to_string(),
            source_field: "configuration_stage".into(),
        })
        .unwrap();
    hash
}

fn configure_profile(
    store: &UnleashStore,
    actor: &ActorId,
    profile_id: Uuid,
    cmd_num: u128,
    payload_val: Value,
    secret_binding: Option<ProviderSecretBinding>,
) {
    let wire_payload: SetProviderProfilePayload =
        serde_json::from_value(payload_val.clone()).unwrap();
    let normalized = wire_payload.with_normalized_endpoint().unwrap();
    let configuration = ProviderProfileConfiguration {
        schema_version: 1,
        profile_id,
        profile_version: 1,
        project_id: None,
        payload: normalized,
        secret_binding,
        catalog_binding: None,
    };
    let hash = publish_profile_config(store, &configuration);
    let Value::Object(map) = payload_val else {
        panic!("payload objet attendu");
    };
    let auth_gen = store.active_authority_generation().unwrap();
    store
        .commit_command(CommitCommandRequest {
            actor_id: actor.clone(),
            envelope: CommandEnvelope {
                protocol_version: ProtocolVersion,
                request_id: RequestId::from_u128(cmd_num),
                command_id: CommandId::from_u128(cmd_num),
                authority_generation: auth_gen,
                actor_ref: Some(actor.to_string()),
                project_id: None,
                aggregate_id: profile_id,
                expected_revision: Revision::INITIAL,
                command_type: "SetProviderProfile".to_owned(),
                payload: map,
            },
            target_aggregate: AggregateKind::ProviderProfile,
            operation_id: None,
            receipt_state: ReceiptState::Completed,
            result_ref: None,
            retention_days_override: None,
            fence_assertion: None,
            mutation: CommandMutation::SetProviderProfile {
                preparation: Box::new(ProviderProfilePreparation {
                    configuration,
                    content_object_hash: hash,
                }),
                caller: CallerAuthority {
                    actor_id: actor.clone(),
                    role: CallerRole::HumanOperator,
                },
            },
            events: vec![],
            capacity_reservations: vec![],
            budget_reservations: vec![],
        })
        .unwrap();
}

fn msg_req(
    store: &UnleashStore,
    actor: &ActorId,
    cmd_num: u128,
    conversation_id: Uuid,
    body: &str,
) -> SendHumanMessageRequest {
    SendHumanMessageRequest {
        actor_id: actor.clone(),
        command_id: CommandId::from_u128(cmd_num),
        request_id: RequestId::from_u128(cmd_num),
        authority_generation: store.active_authority_generation().unwrap(),
        conversation_id: Some(conversation_id),
        project_id: None,
        mission_id: None,
        subject_kind: ConversationSubjectKind::Global,
        subject_id: "global".into(),
        title: None,
        sender_principal_id: actor.as_str().to_owned(),
        recipient_agent_id: None,
        audience: MessageAudience::Project,
        body_text: body.into(),
        attachments: vec![],
        visible_to_n2: true,
        needs_processing: false,
        scheduled_invocation_id: None,
    }
}

fn assistant_req(profile_id: Uuid) -> ConversationAssistantRequest {
    serde_json::from_value(json!({
        "profile_id": profile_id,
        "profile_version": 1,
        "model_policy": "allowed_bounded"
    }))
    .unwrap()
}

#[test]
fn cldb_390_local_only_thread_blocks_remote_provider_without_valid_declassification() {
    let dir = tempfile::tempdir().unwrap();
    let clock = Arc::new(ManualClock::new(1_800_000_000_000));
    let mut cfg = StoreConfig::new(dir.path());
    cfg.clock = Arc::clone(&clock) as Arc<dyn unleash_domain::ClockPort>;
    let store = UnleashStore::open(cfg).unwrap();

    let actor = ActorId::new("user:cldb390").unwrap();
    store
        .register_principal(actor.as_str(), "user", actor.as_str())
        .unwrap();

    let prof_local = Uuid::from_u128(0x3900_0001);
    let prof_remote = Uuid::from_u128(0x3900_0002);
    let secret_ref_str = "secret://fixture/cldb-390-remote";
    let secret_input = SecretReferenceInput {
        secret_ref_id: "sec-390-remote".to_owned(),
        secret_ref: SecretRef::new(secret_ref_str).unwrap(),
        namespace: "provider".to_owned(),
        purpose: "api_key".to_owned(),
        secret_kind: "bearer_token".to_owned(),
        target_kind: "provider_profile".to_owned(),
        target_id: prof_remote.to_string(),
        scope_kind: "user".to_owned(),
        scope_id: "default".to_owned(),
        backend_kind: "os_keychain".to_owned(),
    };
    let auth_gen = store.active_authority_generation().unwrap();
    store
        .commit_command(CommitCommandRequest {
            actor_id: actor.clone(),
            envelope: CommandEnvelope {
                protocol_version: ProtocolVersion,
                request_id: RequestId::from_u128(0x3900_0010),
                command_id: CommandId::from_u128(0x3900_0010),
                authority_generation: auth_gen,
                actor_ref: Some(actor.to_string()),
                project_id: None,
                aggregate_id: Uuid::from_u128(0x3900_0010),
                expected_revision: Revision::INITIAL,
                command_type: "SetSecretReference".to_owned(),
                payload: serde_json::Map::new(),
            },
            target_aggregate: AggregateKind::SecretReference,
            operation_id: None,
            receipt_state: ReceiptState::Completed,
            result_ref: None,
            retention_days_override: None,
            fence_assertion: None,
            mutation: CommandMutation::SetSecretReference {
                input: secret_input.clone(),
                caller: CallerAuthority {
                    actor_id: actor.clone(),
                    role: CallerRole::HumanOperator,
                },
            },
            events: vec![],
            capacity_reservations: vec![],
            budget_reservations: vec![],
        })
        .unwrap();

    configure_profile(
        &store,
        &actor,
        prof_local,
        0x3900_0011,
        json!({
            "provider_kind": "ollama",
            "dialect": {"kind": "ollama_chat", "version": 1},
            "endpoint": "http://127.0.0.1:11434",
            "model": "qwen2.5:7b",
            "locality": "local_only",
            "server_management": "user_managed",
            "auth": {"kind": "none"},
            "limits": {
                "max_inflight": 4,
                "connect_timeout_ms": 2000,
                "queue_timeout_ms": 1000,
                "load_timeout_ms": 180000,
                "first_token_timeout_ms": 60000,
                "generation_timeout_ms": 60000
            },
            "declared_capabilities": ["text"],
            "pricing": {"kind": "none_local"}
        }),
        None,
    );
    configure_profile(
        &store,
        &actor,
        prof_remote,
        0x3900_0012,
        json!({
            "provider_kind": "openai",
            "dialect": {"kind": "openai_responses", "version": 1},
            "endpoint": "https://api.openai.com/v1",
            "model": "gpt-4o-mini",
            "locality": "approved_remote",
            "server_management": "user_managed",
            "auth": {"kind": "secret_ref", "secret_ref": secret_ref_str},
            "limits": {
                "max_inflight": 4,
                "connect_timeout_ms": 2000,
                "queue_timeout_ms": 1000,
                "load_timeout_ms": 180000,
                "first_token_timeout_ms": 60000,
                "generation_timeout_ms": 60000
            },
            "declared_capabilities": ["text"],
            "pricing": {
                "kind": "user_declared",
                "entry": {
                    "currency": "USD",
                    "input_micros_per_million": 1000,
                    "cached_input_micros_per_million": null,
                    "cache_write_micros_per_million": null,
                    "output_micros_per_million": 2000,
                    "observed_at_ms": 0,
                    "valid_until_ms": 1900000000000_i64,
                    "source_url": null
                },
                "stale_policy": "block"
            }
        }),
        Some(ProviderSecretBinding {
            reference: secret_input,
            revision: Revision::new(1),
        }),
    );

    let conv_local = Uuid::from_u128(0x3900_0100);
    store
        .send_human_message_with_assistant(
            msg_req(&store, &actor, 0x3900_0101, conv_local, "CANARI-LOCAL-390"),
            assistant_req(prof_local),
            unleash_store::decisions::active_progress_policy(),
        )
        .unwrap();
    store
        .execute_in_writer_tx(WriteCriticality::Normal, move |tx, _| {
            tx.execute(
                "UPDATE conversation_turns SET state = 'succeeded' WHERE conversation_id = ?1",
                [conv_local.to_string()],
            )?;
            Ok(())
        })
        .unwrap();

    let err_none = store
        .prepare_conversation_turn(
            &msg_req(&store, &actor, 0x3900_0102, conv_local, "Resume le fil"),
            &assistant_req(prof_remote),
        )
        .err()
        .expect(
            "CLDB-390: envoi vers cloud interdit sans declassification apres un tour local_only",
        );
    assert!(
        matches!(
            err_none,
            StoreError::ContractViolation {
                reason: Some(ReasonCode::DataPolicyConflict),
                ..
            }
        ),
        "CLDB-390: attendu ContractViolation(DataPolicyConflict), obtenu: {err_none:?}"
    );

    store
        .record_declassification_decision(RecordDeclassificationDecisionRequest {
            actor_id: actor.clone(),
            command_id: CommandId::from_u128(0x3900_0103),
            request_id: RequestId::from_u128(0x3900_0103),
            authority_generation: auth_gen,
            project_id: None,
            subject_kind: "conversation".to_owned(),
            subject_id: conv_local.to_string(),
            reviewed_revision: Revision::new(1),
            sources: vec![format!("conversation:{conv_local}")],
            before_policy: "local_only".to_owned(),
            after_policy: "approved_remote".to_owned(),
            transformation: "none".to_owned(),
            destination: "openai".to_owned(),
            content_digest: Sha256Digest::from_bytes(b"CANARI-LOCAL-390"),
            scope: "conversation".to_owned(),
            valid_until_ms: TimestampMs::new(1_800_000_060_000),
            verdict: DeclassificationVerdict::Denied,
            decided_by_principal_id: actor.as_str().to_owned(),
            authorized_on_sources: true,
            authorized_on_destination: true,
            reason: "refus humain de transfert".to_owned(),
        })
        .unwrap();
    let err_denied = store
        .prepare_conversation_turn(
            &msg_req(&store, &actor, 0x3900_0104, conv_local, "Resume le fil"),
            &assistant_req(prof_remote),
        )
        .err()
        .expect("CLDB-390: une decision Denied ne doit pas declassifier le fil");
    assert!(
        matches!(
            err_denied,
            StoreError::ContractViolation {
                reason: Some(ReasonCode::DataPolicyConflict),
                ..
            }
        ),
        "CLDB-390: attendu DataPolicyConflict avec verdict Denied, obtenu: {err_denied:?}"
    );

    store
        .record_declassification_decision(RecordDeclassificationDecisionRequest {
            actor_id: actor.clone(),
            command_id: CommandId::from_u128(0x3900_0105),
            request_id: RequestId::from_u128(0x3900_0105),
            authority_generation: auth_gen,
            project_id: None,
            subject_kind: "conversation".to_owned(),
            subject_id: conv_local.to_string(),
            reviewed_revision: Revision::new(1),
            sources: vec![format!("conversation:{conv_local}")],
            before_policy: "local_only".to_owned(),
            after_policy: "approved_remote".to_owned(),
            transformation: "manual_review".to_owned(),
            destination: "openai".to_owned(),
            content_digest: Sha256Digest::from_bytes(b"CANARI-LOCAL-390"),
            scope: "conversation".to_owned(),
            valid_until_ms: TimestampMs::new(1_800_000_060_000),
            verdict: DeclassificationVerdict::Approved,
            decided_by_principal_id: actor.as_str().to_owned(),
            authorized_on_sources: true,
            authorized_on_destination: true,
            reason: "declassification humaine explicite".to_owned(),
        })
        .unwrap();
    store
        .prepare_conversation_turn(
            &msg_req(&store, &actor, 0x3900_0106, conv_local, "Resume autorise"),
            &assistant_req(prof_remote),
        )
        .expect("CLDB-390: une declassification Approved valide doit autoriser prof_remote");

    clock.advance_ms(120_000);
    let err_expired = store
        .prepare_conversation_turn(
            &msg_req(&store, &actor, 0x3900_0107, conv_local, "Apres expiration"),
            &assistant_req(prof_remote),
        )
        .err()
        .expect("CLDB-390: une declassification expiree doit etre refusee");
    assert!(
        matches!(
            err_expired,
            StoreError::ContractViolation {
                reason: Some(ReasonCode::DataPolicyConflict),
                ..
            }
        ),
        "CLDB-390: attendu DataPolicyConflict apres expiration, obtenu: {err_expired:?}"
    );

    store.execute_in_writer_tx(WriteCriticality::Normal, |tx, _| {
        tx.execute("UPDATE invocations SET state = 'completed' WHERE state NOT IN ('completed', 'failed', 'cancelled')", [])?;
        Ok(())
    }).unwrap();
    let c_rev1 = Uuid::from_u128(0x3900_0301);
    store
        .send_human_message_with_assistant(
            msg_req(&store, &actor, 0x3900_0311, c_rev1, "SEC-1"),
            assistant_req(prof_local),
            unleash_store::decisions::active_progress_policy(),
        )
        .unwrap();
    store.execute_in_writer_tx(WriteCriticality::Normal, move |tx, _| {
        tx.execute("UPDATE conversation_turns SET state = 'succeeded' WHERE conversation_id = ?1", [c_rev1.to_string()])?;
        tx.execute("UPDATE invocations SET state = 'completed' WHERE state NOT IN ('completed', 'failed', 'cancelled')", [])?;
        Ok(())
    }).unwrap();
    clock.advance_ms(1_000);
    let now_base = clock.now_ms().as_i64();
    let mk_dec = |cid: u128, sk: &str, conv: Uuid, ap: &str, v: DeclassificationVerdict| {
        RecordDeclassificationDecisionRequest {
            actor_id: actor.clone(),
            command_id: CommandId::from_u128(cid),
            request_id: RequestId::from_u128(cid),
            authority_generation: auth_gen,
            project_id: None,
            subject_kind: sk.to_owned(),
            subject_id: conv.to_string(),
            reviewed_revision: Revision::new(1),
            sources: vec![format!("conversation:{conv}")],
            before_policy: "local_only".to_owned(),
            after_policy: ap.to_owned(),
            transformation: "manual_review".to_owned(),
            destination: "openai".to_owned(),
            content_digest: Sha256Digest::from_bytes(b"SEC"),
            scope: "conversation".to_owned(),
            valid_until_ms: TimestampMs::new(now_base + 300_000),
            verdict: v,
            decided_by_principal_id: actor.as_str().to_owned(),
            authorized_on_sources: true,
            authorized_on_destination: true,
            reason: "cldb390-rev".to_owned(),
        }
    };
    store
        .record_declassification_decision(mk_dec(
            0x3900_0312,
            "project",
            c_rev1,
            "approved_remote",
            DeclassificationVerdict::Approved,
        ))
        .unwrap();
    assert!(
        store
            .prepare_conversation_turn(
                &msg_req(&store, &actor, 0x3900_0313, c_rev1, "r1"),
                &assistant_req(prof_remote)
            )
            .is_err(),
        "subject_kind!=conversation doit echouer"
    );
    store
        .record_declassification_decision(mk_dec(
            0x3900_0314,
            "conversation",
            c_rev1,
            "local_only",
            DeclassificationVerdict::Approved,
        ))
        .unwrap();
    assert!(
        store
            .prepare_conversation_turn(
                &msg_req(&store, &actor, 0x3900_0315, c_rev1, "r2"),
                &assistant_req(prof_remote)
            )
            .is_err(),
        "after_policy=local_only doit echouer"
    );
    clock.advance_ms(1_000);
    store
        .record_declassification_decision(mk_dec(
            0x3900_0316,
            "conversation",
            c_rev1,
            "approved_remote",
            DeclassificationVerdict::Approved,
        ))
        .unwrap();
    clock.advance_ms(1_000);
    store
        .record_declassification_decision(mk_dec(
            0x3900_0317,
            "conversation",
            c_rev1,
            "approved_remote",
            DeclassificationVerdict::Denied,
        ))
        .unwrap();
    assert!(
        store
            .prepare_conversation_turn(
                &msg_req(&store, &actor, 0x3900_0318, c_rev1, "r3"),
                &assistant_req(prof_remote)
            )
            .is_err(),
        "Denied posterieur doit annuler Approved"
    );
    clock.advance_ms(1_000);
    store
        .record_declassification_decision(mk_dec(
            0x3900_0319,
            "conversation",
            c_rev1,
            "approved_remote",
            DeclassificationVerdict::Approved,
        ))
        .unwrap();
    clock.advance_ms(5_000);
    store
        .send_human_message_with_assistant(
            msg_req(&store, &actor, 0x3900_0320, c_rev1, "SEC-NEW"),
            assistant_req(prof_local),
            unleash_store::decisions::active_progress_policy(),
        )
        .unwrap();
    store.execute_in_writer_tx(WriteCriticality::Normal, move |tx, _| {
        tx.execute("UPDATE conversation_turns SET state = 'succeeded' WHERE conversation_id = ?1", [c_rev1.to_string()])?;
        tx.execute("UPDATE invocations SET state = 'completed' WHERE state NOT IN ('completed', 'failed', 'cancelled')", [])?;
        Ok(())
    }).unwrap();
    assert!(
        store
            .prepare_conversation_turn(
                &msg_req(&store, &actor, 0x3900_0321, c_rev1, "r4"),
                &assistant_req(prof_remote)
            )
            .is_err(),
        "nouveau tour local_only apres Approved doit rebloquer"
    );

    let conv_remote = Uuid::from_u128(0x3900_0200);
    store
        .prepare_conversation_turn(
            &msg_req(&store, &actor, 0x3900_0201, conv_remote, "Fil cloud vierge"),
            &assistant_req(prof_remote),
        )
        .expect("temoin: un nouveau fil directement en approved_remote reste permis");
    store
        .prepare_conversation_turn(
            &msg_req(&store, &actor, 0x3900_0202, conv_local, "Suite en local"),
            &assistant_req(prof_local),
        )
        .expect("temoin: rester sur local_only reste toujours permis");

    store.shutdown().unwrap();
}
