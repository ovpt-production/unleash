// SPDX-License-Identifier: Apache-2.0
//! F012. Rebuild and replay portable, synthetic conversation histories only.
//! No connector, remote model or transport is constructed.
#![allow(
    clippy::collapsible_if,
    clippy::default_trait_access,
    clippy::indexing_slicing,
    clippy::unwrap_used
)]
use serde_json::{Value, json};
use unleash_domain::{
    ActionId, AgentId, DataLocality, InvocationId, ManifestId, ModelCallId, SessionId,
    Sha256Digest, TimestampMs,
};
use unleash_model_router::context_v2::*;
const OAI: &str = "gpt-6-luna";
const ANT: &str = "claude-haiku-5-5";
fn target(model: &str) -> ContextValidationTarget {
    ContextValidationTarget {
        provider_profile_ref: "sample.model".into(),
        dialect_ref: if model == ANT {
            "anthropic_messages/1".into()
        } else {
            "openai_responses/1".into()
        },
        model_id: model.into(),
        destination_id: "sample.model".into(),
        target_locality: DataLocality::LocalOnly,
        principal_id: None,
        provider_retention_ms: Some(0),
        now_ms: TimestampMs::new(1_750_000_000_000),
    }
}
fn policy() -> PolicyRef {
    PolicyRef {
        id: "sample.local".into(),
        version: 1,
        digest: Sha256Digest::from_bytes(b"sample"),
    }
}
fn env() -> ContextResolutionEnv {
    let mut e = ContextResolutionEnv::strict();
    e.register_policy(ContextDataPolicy::local_only(policy()));
    e
}
fn item(
    id: &str,
    n: u64,
    text: &str,
    kind: SegmentKind,
    trust: SegmentTrust,
) -> DurableHistoryItem {
    DurableHistoryItem {
        turn_index: n,
        id: id.into(),
        kind,
        source_ref: format!("entry-{id}"),
        source_revision: Some("1".into()),
        trust,
        availability: SegmentAvailability::Retained,
        effective_data_policy_ref: Some(policy()),
        lineage: SegmentLineage {
            kind: LineageKind::Source,
            status: ContextLineageStatus::Complete,
            source_refs: vec![],
            producer_action_ref: None,
        },
        content_bytes: Some(text.as_bytes().to_vec()),
        expected_content_hash: Some(Sha256Digest::from_bytes(text.as_bytes())),
        declassification_ref: None,
        opaque_metadata: None,
        essential: true,
        invalidated_by_compaction_reserialization: false,
        pre_excluded_reason: None,
    }
}
fn history() -> Vec<DurableHistoryItem> {
    vec![
        item(
            "answer",
            3,
            "Réponse 1",
            SegmentKind::Message,
            SegmentTrust::Provider,
        ),
        item(
            "purpose",
            0,
            "Résumer",
            SegmentKind::Instruction,
            SegmentTrust::Control,
        ),
        item(
            "first",
            1,
            "Demande 1",
            SegmentKind::Message,
            SegmentTrust::User,
        ),
        item(
            "invoice",
            2,
            "Montant 42",
            SegmentKind::Document,
            SegmentTrust::Document,
        ),
        item(
            "again",
            4,
            "Et ensuite ?",
            SegmentKind::Message,
            SegmentTrust::User,
        ),
    ]
}
fn build(
    items: &[DurableHistoryItem],
    t: &ContextValidationTarget,
    triggers: &[String],
) -> Result<ValidatedExplicitContext, ContextV2Error> {
    let opts = ProviderRequestOptions::default();
    let input = ExplicitContextBuildInput {
        manifest_id: ManifestId::from_u128(101),
        invocation_id: InvocationId::from_u128(102),
        session_id: SessionId::from_u128(103),
        agent_id: AgentId::from_u128(104),
        role_binding_ref: "orders",
        workflow_run_ref: Some("run.1"),
        model_profile_ref: "sample.model",
        scope_revision: 1,
        trigger_refs: triggers,
        retention_policy_ref: "orders.default",
        model_call_id: ModelCallId::from_u128(105),
        action_id: ActionId::from_u128(106),
        invocation_bundle_digest: Sha256Digest::from_bytes(b"orders"),
        parent_manifest_id: None,
        capability_snapshot_ref: "profile1",
        history_items: items,
        local_correlation: None,
        target: t,
        options: &opts,
        compacted_at_or_before_turn: None,
    };
    reconstruct_explicit_context(&input, &env())
}
fn make(
    items: &[DurableHistoryItem],
    t: &ContextValidationTarget,
) -> Result<ValidatedExplicitContext, ContextV2Error> {
    build(items, t, &["continue".into()])
}
fn rehydrate(
    h: &[DurableHistoryItem],
    x: &ValidatedExplicitContext,
    t: &ContextValidationTarget,
) -> Result<ValidatedExplicitContext, ContextV2Error> {
    let serialized = serde_json::to_string(&x.manifest).unwrap();
    let restored = ContextManifest::from_json_str(&serialized)?;
    assert_eq!(restored, x.manifest);
    let mut e = env();
    for entry in h {
        if let (Some(rev), Some(bytes)) = (&entry.source_revision, &entry.content_bytes) {
            e.register_segment_bytes(&entry.source_ref, rev, bytes.clone());
        }
    }
    validate_and_serialize_context_v2(&restored, t, &Default::default(), &e, None)
}
#[test]
fn m338d_reconstruction_orders_the_turns_and_preserves_every_portable_item_for_both_dialects() {
    let h = history();
    for model in [OAI, ANT] {
        let t = target(model);
        let original = make(&h, &t).unwrap();
        let loaded = rehydrate(&h, &original, &t).unwrap();
        assert_eq!(loaded, original);
        assert_eq!(
            loaded
                .items
                .iter()
                .map(|x| x.id.as_str())
                .collect::<Vec<_>>(),
            ["purpose", "first", "invoice", "answer", "again"]
        );
        let options = ProviderRequestOptions::from_json_value(
            &json!({"stream":false,"max_output_tokens":37}),
        )
        .unwrap();
        let (body, instructions, field, limit) = if model == ANT {
            (
                loaded.to_anthropic_messages_body(model, &options).unwrap(),
                "system",
                "messages",
                "max_tokens",
            )
        } else {
            (
                loaded.to_openai_responses_body(model, &options).unwrap(),
                "instructions",
                "input",
                "max_output_tokens",
            )
        };
        assert_eq!(body["model"], model);
        assert_eq!(body[instructions], "Résumer");
        assert_eq!(body[limit], 37);
        assert_eq!(body["stream"], false);
        let list = body[field].as_array().unwrap();
        assert_eq!(list.len(), 4);
        for (x, (r, txt)) in list.iter().zip([
            ("user", "Demande 1"),
            ("user", "Montant 42"),
            ("assistant", "Réponse 1"),
            ("user", "Et ensuite ?"),
        ]) {
            assert_eq!(x["role"], r);
            assert_eq!(x["content"][0]["text"], txt);
        }
        assert!(
            loaded
                .to_anthropic_messages_body("other", &options)
                .is_err()
        );
        assert!(loaded.to_openai_responses_body("other", &options).is_err());
    }
}
#[test]
fn m338d_duplicate_or_missing_history_does_not_create_a_phantom_turn() {
    let t = target(OAI);
    let mut h = history();
    assert!(make(&[], &t).is_err());
    h.push(h[0].clone());
    assert!(make(&h, &t).is_err());
    h.pop();
    for i in 0..4 {
        let mut lost = h.clone();
        match i {
            0 => lost[2].content_bytes = None,
            1 => lost[2].availability = SegmentAvailability::Missing,
            2 => lost[2].pre_excluded_reason = Some("not retained".into()),
            _ => lost[2].lineage.status = ContextLineageStatus::Unknown,
        }
        assert!(make(&lost, &t).is_err());
        lost[2].essential = false;
        let loaded = make(&lost, &t).unwrap();
        assert_eq!(loaded.items.len(), 4);
        assert_eq!(loaded.exclusions.len(), 1);
        assert_eq!(loaded.exclusions[0].id, "first");
        assert!(!loaded.exclusions[0].reason.is_empty());
        assert!(
            !loaded
                .to_openai_responses_body(OAI, &Default::default())
                .unwrap()
                .to_string()
                .contains("Demande 1")
        );
    }
}
#[test]
fn m338d_replay_verifies_the_requested_model_before_returning_a_validated_history() {
    let h = history();
    let t = target(OAI);
    let original = make(&h, &t).unwrap();
    let mut different = t.clone();
    different.model_id = "alternative-model".into();
    let replayed = rehydrate(&h, &original, &different);
    if let Ok(accepted) = replayed {
        let still_usable = accepted
            .to_openai_responses_body(&different.model_id, &Default::default())
            .is_ok();
        assert!(
            still_usable,
            "history accepted under changed model but unusable with requested model"
        );
    }
}
#[test]
fn m338d_empty_messages_do_not_become_a_successful_conversation_body() {
    let t = target(ANT);
    let one = [item(
        "prompt",
        1,
        "   ",
        SegmentKind::Message,
        SegmentTrust::User,
    )];
    let body =
        make(&one, &t).and_then(|ctx| ctx.to_anthropic_messages_body(ANT, &Default::default()));
    if let Ok(body) = body {
        assert!(
            !body["messages"][0]["content"][0]["text"]
                .as_str()
                .unwrap()
                .trim()
                .is_empty(),
            "body accepted only a blank prompt"
        );
    }
}
#[test]
fn m338d_instructions_alone_do_not_make_a_message_history() {
    let only = [item(
        "system",
        0,
        "Résumé",
        SegmentKind::Instruction,
        SegmentTrust::Control,
    )];
    let mut empty = vec![];
    for model in [OAI, ANT] {
        if let Ok(context) = make(&only, &target(model)) {
            let (body, k) = if model == OAI {
                (
                    context.to_openai_responses_body(model, &Default::default()),
                    "input",
                )
            } else {
                (
                    context.to_anthropic_messages_body(model, &Default::default()),
                    "messages",
                )
            };
            if let Ok(v) = body {
                if v[k].as_array().unwrap().is_empty() {
                    empty.push(model);
                }
            }
        }
    }
    assert!(
        empty.is_empty(),
        "requests with no conversational input for {empty:?}"
    );
}
#[test]
fn m338d_maximum_count_for_trigger_refs_applies_at_write_before_rehydration() {
    let h = history();
    let t = target(OAI);
    for count in [1, MAX_MANIFEST_SEGMENTS, MAX_MANIFEST_SEGMENTS + 1] {
        let triggers = (0..count)
            .map(|i| format!("trigger-{i}"))
            .collect::<Vec<_>>();
        let built = build(&h, &t, &triggers);
        if count <= MAX_MANIFEST_SEGMENTS {
            assert!(built.is_ok());
        }
        if let Ok(x) = built {
            let retained = serde_json::to_string(&x.manifest).unwrap();
            assert!(
                ContextManifest::from_json_str(&retained).is_ok(),
                "writer accepted {count} triggers but reader rejected the saved manifest"
            );
        }
    }
}
#[test]
fn m338d_stale_and_partial_manifests_are_reported_with_structured_errors() {
    let h = history();
    let t = target(OAI);
    let base = make(&h, &t).unwrap();
    let manifest = serde_json::to_value(&base.manifest).unwrap();
    for key in [
        "schema_version",
        "context_mode",
        "manifest_id",
        "invocation_id",
        "session_id",
        "agent_id",
        "action_id",
        "model_call_id",
    ] {
        for bad in [Value::Null, json!(""), json!(1), json!("2027.1")] {
            let mut v = manifest.clone();
            v[key] = bad;
            assert!(ContextManifest::from_json_value(&v).is_err(), "{key}");
        }
        let mut missing = manifest.clone();
        missing.as_object_mut().unwrap().remove(key);
        assert!(ContextManifest::from_json_value(&missing).is_err());
    }
    for pointer in [
        "/role_binding_ref",
        "/model_profile_ref",
        "/model_id",
        "/workflow_run_ref",
        "/trigger_refs/0",
        "/segments/0/source_ref",
        "/segments/0/id",
    ] {
        for bad in [json!(" "), json!("a".repeat(4097))] {
            let mut v = manifest.clone();
            *v.pointer_mut(pointer).unwrap() = bad;
            assert!(ContextManifest::from_json_value(&v).is_err(), "{pointer}");
        }
    }
    for key in ["content_hash", "source_revision", "size_bytes"] {
        let mut v = manifest.clone();
        v["segments"][0][key] = Value::Null;
        assert!(ContextManifest::from_json_value(&v).is_err(), "{key}");
    }
    let mut repeated = manifest.clone();
    repeated["segments"][1]["id"] = manifest["segments"][0]["id"].clone();
    assert!(ContextManifest::from_json_value(&repeated).is_err());
    let mut own_parent = manifest.clone();
    own_parent["parent_manifest_id"] = manifest["manifest_id"].clone();
    assert!(ContextManifest::from_json_value(&own_parent).is_err());
    let mut blank = manifest.clone();
    blank["trigger_refs"] = json!([]);
    assert!(ContextManifest::from_json_value(&blank).is_err());
    assert!(ContextManifest::from_json_value(&json!([])).is_err());
}
