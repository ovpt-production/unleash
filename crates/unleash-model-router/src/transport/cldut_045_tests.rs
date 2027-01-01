// SPDX-License-Identifier: Apache-2.0
#![allow(clippy::too_many_lines, clippy::indexing_slicing)]
#![allow(clippy::unwrap_used)]

use std::sync::Arc;

use reqwest::header::{HeaderMap, HeaderValue, RETRY_AFTER};
use secrecy::SecretString;
use unleash_action_broker::{
    ActionIntent, ActionProvenance, ActionSubject, AuthorizationDecision, EffectsClass,
    ExecutorKind, GuardDecisionRef, IsolationMode, IsolationRequirements, NormalizedResourceRef,
    ResolvedSecret,
};
use unleash_domain::{
    ActionId, ActorId, AuthorityGeneration, AuthorizationEvaluationId, DaemonEpoch, DataLocality,
    Fence, LineageFence, ReconcileStrategy, Revision, SecretRef, Sha256Digest, TimestampMs,
};
use unleash_protocol::PlacementClass;
use unleash_testkit::ManualClock;

use super::*;
use crate::catalog::{
    EMBEDDED_CATALOG_ID, EMBEDDED_CATALOG_VERSION, build_embedded_catalog_snapshot,
    lookup_embedded_catalog_entry,
};

#[test]
fn cldut_045_routes_https_gemini_retry_after_et_catalogue_tarifs() {
    // is_safe_prefixed_route : debut '/', '..', '//', '\', controles/espaces, suffixe exact/prefixe.
    assert!(is_safe_prefixed_route("/v1/responses", "/v1/responses"));
    assert!(is_safe_prefixed_route("/api/v1/responses", "/v1/responses"));
    for bad in [
        "v1/responses",
        "/api/../v1/responses",
        "//v1/responses",
        "/v1\\responses",
        "/v1/responses ",
        "/v1/responses\n",
        "/v1/other",
    ] {
        assert!(
            !is_safe_prefixed_route(bad, "/v1/responses"),
            "route acceptee: {bad}"
        );
    }

    // is_allowed_gemini_query : absent ou ?alt=sse uniquement ; cle ou query vide interdits.
    assert!(is_allowed_gemini_query(
        &reqwest::Url::parse("https://g.example/v1beta/models").unwrap()
    ));
    assert!(is_allowed_gemini_query(
        &reqwest::Url::parse("https://g.example/v1beta/models?alt=sse").unwrap()
    ));
    for bad_q in [
        "https://g.example/v1beta/models?",
        "https://g.example/v1beta/models?alt=json",
        "https://g.example/v1beta/models?alt=sse&key=x",
        "https://g.example/v1beta/models?key=x",
    ] {
        assert!(
            !is_allowed_gemini_query(&reqwest::Url::parse(bad_q).unwrap()),
            "query acceptee: {bad_q}"
        );
    }

    // is_safe_gemini_stream_path : /v1beta/models, /models/...:streamGenerateContent, /endpoints/...:streamGenerateContent.
    assert!(is_safe_gemini_stream_path("/v1beta/models"));
    assert!(is_safe_gemini_stream_path(
        "/v1beta/models/gemini-3.5-flash-lite:streamGenerateContent"
    ));
    assert!(is_safe_gemini_stream_path(
        "/v1/endpoints/ep-1:streamGenerateContent"
    ));
    for bad_p in [
        "v1beta/models",
        "/v1beta/../models",
        "//v1beta/models",
        "/v1beta\\models",
        "/v1beta/models ",
        "/v1beta/models/gemini-3.5-flash-lite:generateContent",
        "/v1beta/other:streamGenerateContent",
    ] {
        assert!(
            !is_safe_gemini_stream_path(bad_p),
            "chemin gemini accepte: {bad_p}"
        );
    }

    // parse_https_route & parse_https_gemini_route.
    assert!(
        parse_https_route(
            "https://api.openai.com/v1/responses",
            "/v1/responses",
            "gpt-6"
        )
        .is_ok()
    );
    for bad_ep in [
        "http://api.openai.com/v1/responses",
        "https://user@api.openai.com/v1/responses",
        "https://:pw@api.openai.com/v1/responses",
        "https://api.openai.com/v1/wrong",
        "https://api.openai.com/v1/responses?k=1",
        "https://api.openai.com/v1/responses#f",
        "https://127.0.0.1/v1/responses",
        "https://169.254.169.254/v1/responses",
    ] {
        assert!(
            parse_https_route(bad_ep, "/v1/responses", "gpt-6").is_err(),
            "endpoint accepte: {bad_ep}"
        );
    }
    assert!(
        parse_https_route("https://api.openai.com/v1/responses", "/v1/responses", "  ").is_err()
    );
    assert!(
        parse_https_route(
            "https://api.openai.com/v1/responses",
            "/v1/responses",
            &"m".repeat(MAX_MODEL_NAME + 1)
        )
        .is_err()
    );

    assert!(
        parse_https_gemini_route(
            "https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:streamGenerateContent?alt=sse",
            "gemini-3.5-flash-lite",
        )
        .is_ok()
    );
    for bad_gem in [
        "http://generativelanguage.googleapis.com/v1beta/models",
        "https://u@generativelanguage.googleapis.com/v1beta/models",
        "https://:p@generativelanguage.googleapis.com/v1beta/models",
        "https://generativelanguage.googleapis.com/v1beta/bad",
        "https://generativelanguage.googleapis.com/v1beta/models?key=abc",
        "https://generativelanguage.googleapis.com/v1beta/models#frag",
        "https://127.0.0.1/v1beta/models",
    ] {
        assert!(parse_https_gemini_route(bad_gem, "gemini-3.5-flash-lite").is_err());
    }
    assert!(
        parse_https_gemini_route(
            "https://generativelanguage.googleapis.com/v1beta/models",
            "../bad"
        )
        .is_err()
    );

    // parse_retry_after : <= 300, > 300, absent/invalide.
    let mut h = HeaderMap::new();
    assert_eq!(parse_retry_after(&h), RetryAfter::Unavailable);
    h.insert(RETRY_AFTER, HeaderValue::from_static("120"));
    assert_eq!(parse_retry_after(&h), RetryAfter::Seconds(120));
    h.insert(RETRY_AFTER, HeaderValue::from_static("301"));
    assert_eq!(parse_retry_after(&h), RetryAfter::BeyondLimit);
    h.insert(
        RETRY_AFTER,
        HeaderValue::from_static("Wed, 21 Oct 2026 07:28:00 GMT"),
    );
    assert_eq!(parse_retry_after(&h), RetryAfter::Unavailable);

    // Catalogue embarque & tarification : recherche stricte par id, version et empreintes.
    let snap = build_embedded_catalog_snapshot().unwrap();
    let (_, _, entry_digest) = snap.entries.first().unwrap();
    assert!(
        lookup_embedded_catalog_entry(
            "autre.catalog",
            EMBEDDED_CATALOG_VERSION,
            &snap.catalog_digest,
            entry_digest
        )
        .is_none()
    );
    assert!(
        lookup_embedded_catalog_entry(
            EMBEDDED_CATALOG_ID,
            "2020.01.v0",
            &snap.catalog_digest,
            entry_digest
        )
        .is_none()
    );
    let wrong_digest = Sha256Digest::from_bytes(b"tampered-catalog");
    assert!(
        lookup_embedded_catalog_entry(
            EMBEDDED_CATALOG_ID,
            EMBEDDED_CATALOG_VERSION,
            &wrong_digest,
            entry_digest
        )
        .is_none()
    );
    assert!(
        lookup_embedded_catalog_entry(
            EMBEDDED_CATALOG_ID,
            EMBEDDED_CATALOG_VERSION,
            &snap.catalog_digest,
            &wrong_digest
        )
        .is_none()
    );
    // Invariants de cout : les entrees locales/self-hosted n'inventent aucun tarif cloud, les entrees cloud ont des taux USD strictement positifs.
    for (_, entry, _) in &snap.entries {
        if entry.placement == PlacementClass::ExternalCloud {
            let price = entry.price.as_ref().unwrap();
            assert_eq!(price.currency, "USD");
            assert!(price.input_micros_per_million.unwrap() > 0);
            assert!(price.output_micros_per_million.unwrap() > 0);
        } else {
            assert!(entry.price.is_none());
        }
    }
}

#[test]
fn cldut_045_liaison_intention_hote_port_secret_et_echeance() {
    let now_ms = 1_767_225_600_000_i64;
    let clock = Arc::new(ManualClock::new(now_ms));
    let action_id = ActionId::from_u128(0x45A0);
    let profile_digest = Sha256Digest::from_bytes(b"prof-45");
    let secret_ref = SecretRef::new("sec-ref-openai-45").unwrap();
    let req = FrozenRequest::new(
        "https://api.openai.com/v1/responses",
        "gpt-6-luna",
        "bonjour",
        ProfileRef::new("prof-openai", 1, profile_digest).unwrap(),
        secret_ref.clone(),
    )
    .unwrap();
    let payload_digest = req.payload_digest().unwrap();
    let (exec, _handle) = build_executor(req, action_id, clock, None).unwrap();

    let fence = LineageFence::new(
        AuthorityGeneration::from_u128(0x45F1),
        DaemonEpoch::new(1),
        Fence::new(1),
    );
    let base_intent = ActionIntent {
        action_id,
        subject: ActionSubject::new_control_plane(ActorId::new("op-45").unwrap(), "rcpt-45".into())
            .unwrap(),
        project_id: None,
        verb: VERB.to_owned(),
        resource_refs: vec![
            NormalizedResourceRef::ModelTarget {
                provider: "openai".into(),
                model_id: "gpt-6-luna".into(),
                locality: DataLocality::ApprovedRemote,
            },
            NormalizedResourceRef::NetworkEndpoint {
                host: "api.openai.com".into(),
                port: Some(443),
                is_private_or_loopback: false,
            },
        ],
        payload_digest,
        reconcile_strategy: ReconcileStrategy::ObserveThenDecide,
        effects_class: EffectsClass::ModelDispatch,
        scope_revision: Revision::new(2),
        policy_revision: Revision::new(3),
        lineage_fence: fence,
        action_deadline: TimestampMs::new(now_ms + 30_000),
        isolation_requirements: IsolationRequirements {
            mode: IsolationMode::Standard,
            require_process_confinement: false,
            required_capabilities: std::collections::BTreeSet::new(),
        },
        secret_refs: vec![secret_ref],
        provenance: ActionProvenance::EngineInternal,
    };
    let base_decision = AuthorizationDecision {
        evaluation_id: AuthorizationEvaluationId::from_u128(0x45E1),
        source_evaluation_id: None,
        action_id,
        decision_ref: GuardDecisionRef::new("dec-45").unwrap(),
        policy_revision: Revision::new(3),
        scope_revision: Revision::new(2),
        payload_digest,
        expiry: Some(TimestampMs::new(now_ms + 20_000)),
        applied_obligations: Vec::new(),
        fallback_policy_ref: None,
        from_cache: false,
        executor: ExecutorKind::Unleash,
    };
    let secret = ResolvedSecret::new(SecretString::from(format!("{}_{}", "cldut045-key", "fake")));
    let secrets = [secret];

    // Liaison nominale exacte -> true.
    assert!(exec.matches_intent(&base_intent, &base_decision, &secrets));

    // Hote divergent -> false (cle jamais envoyee au mauvais hote).
    let mut wrong_host = base_intent.clone();
    wrong_host.resource_refs[1] = NormalizedResourceRef::NetworkEndpoint {
        host: "evil.example".into(),
        port: Some(443),
        is_private_or_loopback: false,
    };
    assert!(!exec.matches_intent(&wrong_host, &base_decision, &secrets));

    // Port divergent -> false.
    let mut wrong_port = base_intent.clone();
    wrong_port.resource_refs[1] = NormalizedResourceRef::NetworkEndpoint {
        host: "api.openai.com".into(),
        port: Some(8443),
        is_private_or_loopback: false,
    };
    assert!(!exec.matches_intent(&wrong_port, &base_decision, &secrets));

    // Modele ou localite divergente -> false.
    let mut wrong_model = base_intent.clone();
    wrong_model.resource_refs[0] = NormalizedResourceRef::ModelTarget {
        provider: "openai".into(),
        model_id: "autre-modele".into(),
        locality: DataLocality::ApprovedRemote,
    };
    assert!(!exec.matches_intent(&wrong_model, &base_decision, &secrets));
    let mut wrong_loc = base_intent.clone();
    wrong_loc.resource_refs[0] = NormalizedResourceRef::ModelTarget {
        provider: "openai".into(),
        model_id: "gpt-6-luna".into(),
        locality: DataLocality::LocalOnly,
    };
    assert!(!exec.matches_intent(&wrong_loc, &base_decision, &secrets));

    // Secret ref divergent, nombre de secrets != 1, ou resource_refs supplementaire -> false.
    let mut wrong_sref = base_intent.clone();
    wrong_sref.secret_refs = vec![SecretRef::new("autre-secret-ref").unwrap()];
    assert!(!exec.matches_intent(&wrong_sref, &base_decision, &secrets));
    assert!(!exec.matches_intent(&base_intent, &base_decision, &[]));
    let mut extra_ref = base_intent.clone();
    extra_ref
        .resource_refs
        .push(extra_ref.resource_refs[1].clone());
    assert!(!exec.matches_intent(&extra_ref, &base_decision, &secrets));

    // Revisions, payload_digest, action_id, effects_class, verb, executor, echeance/expiration -> false.
    let mut bad_act = base_intent.clone();
    bad_act.action_id = ActionId::from_u128(0x9999);
    assert!(!exec.matches_intent(&bad_act, &base_decision, &secrets));
    let mut bad_dec_act = base_decision.clone();
    bad_dec_act.action_id = ActionId::from_u128(0x9999);
    assert!(!exec.matches_intent(&base_intent, &bad_dec_act, &secrets));
    let mut bad_dig = base_intent.clone();
    bad_dig.payload_digest = Sha256Digest::from_bytes(b"altere");
    assert!(!exec.matches_intent(&bad_dig, &base_decision, &secrets));
    let mut bad_dec_dig = base_decision.clone();
    bad_dec_dig.payload_digest = Sha256Digest::from_bytes(b"altere");
    assert!(!exec.matches_intent(&base_intent, &bad_dec_dig, &secrets));
    let mut bad_scope = base_intent.clone();
    bad_scope.scope_revision = Revision::new(99);
    assert!(!exec.matches_intent(&bad_scope, &base_decision, &secrets));
    let mut bad_pol = base_intent.clone();
    bad_pol.policy_revision = Revision::new(99);
    assert!(!exec.matches_intent(&bad_pol, &base_decision, &secrets));
    let mut bad_cls = base_intent.clone();
    bad_cls.effects_class = EffectsClass::NetworkEgress;
    assert!(!exec.matches_intent(&bad_cls, &base_decision, &secrets));
    let mut bad_verb = base_intent.clone();
    bad_verb.verb = "other.verb".into();
    assert!(!exec.matches_intent(&bad_verb, &base_decision, &secrets));
    let mut bad_exec = base_decision.clone();
    bad_exec.executor = ExecutorKind::Guard;
    assert!(!exec.matches_intent(&base_intent, &bad_exec, &secrets));
    let mut exp_intent = base_intent.clone();
    exp_intent.action_deadline = TimestampMs::new(now_ms);
    assert!(!exec.matches_intent(&exp_intent, &base_decision, &secrets));
    let mut exp_dec = base_decision;
    exp_dec.expiry = Some(TimestampMs::new(now_ms));
    assert!(!exec.matches_intent(&base_intent, &exp_dec, &secrets));
}
