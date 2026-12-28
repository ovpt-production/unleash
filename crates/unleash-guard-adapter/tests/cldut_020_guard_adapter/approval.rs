// SPDX-License-Identifier: Apache-2.0
//! L'approbation humaine reste liée à l'évaluation, au digest et aux paramètres exacts.
//!
//! `.claude/specs/ai-guard.md` : décision humaine « sur l'`approval_scope` et le digest exacts ».

#![allow(clippy::similar_names, clippy::semicolon_if_nothing_returned)]
use std::collections::BTreeSet;

use serde_json::Value;
use unleash_action_broker::{
    ApprovalDecision, EffectsClass, GuardApprovalCorrelation, GuardApprovalResolution,
    GuardConstraint, GuardDecisionRef, GuardEvaluateRequest as BrokerRequest,
    GuardEvaluationResponse, GuardPort, IsolationRequirements,
};
use unleash_domain::{
    ActionId, ActorId, AuthorizationEvaluationId, ProjectId, Revision, Sha256Digest, TimestampMs,
};
use unleash_guard_adapter::{
    APPROVAL_V1_PROFILE_ID, CONTRACT_VERSION_V1_1, DEFAULT_CONTRACT_VERSION,
    GuardEvaluateRequestV1_1, HttpGuardAdapter, WireGuardDecision, WireGuardEvaluateRequest,
};

use crate::support::{
    EVALUATION, FakeGuard, NOW_MS, adapter, approval_config, approval_constraint, approval_profile,
    assert_nothing_kept, bearer, broker_request, config, evaluate_v1, evaluate_v1_1, hmac_key,
    malformed, reply_v1, reply_v1_1, request_v1_1, resolved_request, signed,
};

type Change = fn(&mut GuardConstraint);

fn set(constraint: &mut GuardConstraint, name: &str, value: impl Into<String>) {
    let parameters = &mut constraint.parameters;
    parameters.insert(name.to_owned(), value.into());
}

fn remove(constraint: &mut GuardConstraint, name: &str) {
    constraint.parameters.remove(name).unwrap();
}

#[tokio::test]
async fn cldut_020_correlation_d_approbation_reprend_les_valeurs_signees() {
    let guard = FakeGuard::start().await;
    let adapter = adapter(approval_config(&guard));
    let correlation = GuardApprovalCorrelation {
        approval_request_id: String::from("apr-1"),
        approval_digest: format!("sha256:{}", "b".repeat(64)).parse().unwrap(),
        expires_at_ms: TimestampMs::new(NOW_MS + 90_000),
    };
    let decision_ref = GuardDecisionRef::new(EVALUATION).unwrap();

    // L'échéance de la décision prime ; à défaut, celle de la demande d'approbation s'applique.
    for (expiry, kept) in [
        (Some(NOW_MS + 60_000), NOW_MS + 60_000),
        (None, NOW_MS + 90_000),
    ] {
        let mut reply = reply_v1_1(WireGuardDecision::RequireApproval);
        reply.constraints = vec![approval_constraint()];
        reply.expires_at_ms = expiry;
        evaluate_v1_1(&guard, &adapter, reply).await.unwrap();

        let port: &dyn GuardPort = &adapter;
        assert_eq!(
            port.lookup_approval_correlation(&decision_ref),
            Some(correlation.clone())
        );
        assert_eq!(
            port.lookup_approval_expires_at_ms(&decision_ref),
            Some(TimestampMs::new(kept))
        );
    }
    let other = GuardDecisionRef::new("aig-eval-2").unwrap();
    assert_eq!(
        GuardPort::lookup_approval_correlation(&adapter, &other),
        None
    );
    assert_eq!(adapter.lookup_approval_expires_at_ms(&other), None);
}

#[tokio::test]
async fn cldut_020_contrainte_d_approbation_alteree_refusee() {
    let guard = FakeGuard::start().await;
    let adapter = adapter(approval_config(&guard));
    let not_allowed =
        "contrainte RequireApproval non autorisée (attendu unleash.approval_v1.request)";
    let wrong_request = "approval_request_id absent ou discordant avec constraint_id dans unleash.approval_v1.request";
    let no_digest = "approval_digest sha256:... absent dans unleash.approval_v1.request";
    let bad_digest = "approval_digest malformé dans unleash.approval_v1.request";
    let bad_expiry = "expires_at_ms invalide dans unleash.approval_v1.request";
    let cases: [(Change, &str); 22] = [
        (|c| c.kind = String::from("unleash.other"), not_allowed),
        (|c| c.continuous = true, not_allowed),
        (
            |c| c.contradiction_group = Some(String::from("groupe")),
            not_allowed,
        ),
        (
            |c| set(c, "resource_ref", "autre"),
            "paramètre inconnu dans unleash.approval_v1.request",
        ),
        (
            |c| remove(c, "profile"),
            "profile invalide dans unleash.approval_v1.request",
        ),
        (
            |c| set(c, "profile", "unleash.approval_v2"),
            "profile invalide dans unleash.approval_v1.request",
        ),
        (|c| remove(c, "approval_request_id"), wrong_request),
        (|c| set(c, "approval_request_id", "apr-2"), wrong_request),
        (|c| c.constraint_id = String::from("apr-2"), wrong_request),
        (|c| remove(c, "approval_digest"), no_digest),
        (|c| set(c, "approval_digest", "b".repeat(64)), no_digest),
        (
            |c| set(c, "approval_digest", format!("sha256:{}", "b".repeat(63))),
            bad_digest,
        ),
        (
            |c| set(c, "approval_digest", format!("sha256:{}", "g".repeat(64))),
            bad_digest,
        ),
        (
            |c| remove(c, "evaluation_id"),
            "evaluation_id absent dans unleash.approval_v1.request",
        ),
        (
            |c| set(c, "evaluation_id", "aig-eval-2"),
            "evaluation_id discordant dans unleash.approval_v1.request",
        ),
        (
            |c| remove(c, "tenant_id"),
            "tenant_id absent dans unleash.approval_v1.request",
        ),
        (
            |c| set(c, "tenant_id", " "),
            "tenant_id absent dans unleash.approval_v1.request",
        ),
        (
            |c| remove(c, "subject_key"),
            "subject_key absent dans unleash.approval_v1.request",
        ),
        (|c| remove(c, "expires_at_ms"), bad_expiry),
        (|c| set(c, "expires_at_ms", "demain"), bad_expiry),
        (|c| set(c, "expires_at_ms", "0"), bad_expiry),
        (|c| set(c, "expires_at_ms", "-1"), bad_expiry),
    ];
    for (index, (change, detail)) in cases.into_iter().enumerate() {
        let mut constraint = approval_constraint();
        change(&mut constraint);
        let mut reply = reply_v1_1(WireGuardDecision::RequireApproval);
        reply.constraints = vec![constraint];

        let refused = evaluate_v1_1(&guard, &adapter, reply).await;

        assert_eq!(refused, Err(malformed(detail)), "cas {index}");
        assert_nothing_kept(&adapter, detail);
    }
}

#[tokio::test]
async fn cldut_020_secret_dans_la_contrainte_d_approbation_refuse_sans_fuite() {
    let guard = FakeGuard::start().await;
    let adapter = adapter(approval_config(&guard));
    for secret in [bearer(), hmac_key()] {
        let mut constraint = approval_constraint();
        set(&mut constraint, "tenant_id", secret.as_str());
        let mut reply = reply_v1_1(WireGuardDecision::RequireApproval);
        reply.constraints = vec![constraint];

        let refused = evaluate_v1_1(&guard, &adapter, reply).await.unwrap_err();

        let detail = "secret d'authentification inattendu dans 'approval_v1.parameters'";
        assert_eq!(refused, malformed(detail));
        assert!(!format!("{refused} {refused:?}").contains(&secret));
        assert_nothing_kept(&adapter, detail);
    }
}

// En v1.1, AI-Guard peut désigner l'évaluation par sa propre référence ou par celle d'Unleash ;
// en v1, seule la référence de la décision reçue existe.
#[tokio::test]
async fn cldut_020_correlation_liee_a_l_evaluation_demandee() {
    let guard = FakeGuard::start().await;
    let ours = request_v1_1().authorization_evaluation_id;

    let v1_1 = adapter(approval_config(&guard));
    let mut constraint = approval_constraint();
    set(&mut constraint, "evaluation_id", ours.as_str());
    let mut reply = reply_v1_1(WireGuardDecision::RequireApproval);
    reply.constraints = vec![constraint.clone()];
    evaluate_v1_1(&guard, &v1_1, reply).await.unwrap();
    assert!(v1_1.lookup_approval_correlation(EVALUATION).is_some());

    let v1 = adapter(config(&guard).mapping_profile(approval_profile()));
    let mut reply = reply_v1(WireGuardDecision::RequireApproval);
    reply.constraints = vec![constraint];
    let refused = evaluate_v1(&guard, &v1, reply).await;
    let detail = "evaluation_id discordant dans unleash.approval_v1.request";
    assert_eq!(refused, Err(malformed(detail)));
    assert_nothing_kept(&v1, detail);

    let mut reply = reply_v1(WireGuardDecision::RequireApproval);
    reply.constraints = vec![approval_constraint()];
    evaluate_v1(&guard, &v1, reply).await.unwrap();
    assert!(v1.lookup_approval_correlation(EVALUATION).is_some());
}

#[tokio::test]
async fn cldut_020_contraintes_d_approbation_hors_contrat_refusees() {
    let guard = FakeGuard::start().await;

    let v1 = adapter(config(&guard));
    let mut reply = reply_v1(WireGuardDecision::RequireApproval);
    reply.constraints = vec![approval_constraint()];
    let refused = evaluate_v1(&guard, &v1, reply).await;
    let detail = "constraints sur RequireApproval interdit hors profil approval_v1";
    assert_eq!(refused, Err(malformed(detail)));
    assert_nothing_kept(&v1, detail);

    let v1_1 = adapter(approval_config(&guard));
    let mut reply = reply_v1_1(WireGuardDecision::RequireApproval);
    reply.constraints = vec![approval_constraint(), approval_constraint()];
    let refused = evaluate_v1_1(&guard, &v1_1, reply).await;
    let detail = "une seule contrainte unleash.approval_v1.request attendue sur RequireApproval";
    assert_eq!(refused, Err(malformed(detail)));
    assert_nothing_kept(&v1_1, detail);
}

/// Adaptateurs v1 et v1.1 branchés sur le même faux AI-Guard.
fn both_contracts(guard: &FakeGuard) -> [HttpGuardAdapter; 2] {
    [adapter(config(guard)), adapter(approval_config(guard))]
}

fn resolution(request: &mut BrokerRequest) -> &mut GuardApprovalResolution {
    request.approval_resolution.as_mut().unwrap()
}

// REQ-SEC-010 : la décision humaine transmise en Phase 2 vise l'évaluation vue par l'humain.
#[tokio::test]
async fn cldut_020_decision_humaine_incoherente_jamais_envoyee() {
    let guard = FakeGuard::start().await;
    let cases: [(fn(&mut BrokerRequest), &str); 3] = [
        (
            |request| request.previous_evaluation_id = Some(String::from("aig-eval-2")),
            "previous_evaluation_id discordant entre GuardEvaluateRequest et approval_resolution",
        ),
        (
            |request| resolution(request).decided_at_ms = TimestampMs::new(0),
            "decided_at_ms doit être > 0",
        ),
        (
            |request| resolution(request).decided_at_ms = TimestampMs::new(-1),
            "decided_at_ms doit être > 0",
        ),
    ];
    for adapter in both_contracts(&guard) {
        for (change, reason) in cases {
            let mut request = resolved_request(ApprovalDecision::Approve);
            change(&mut request);

            let refused = adapter.evaluate_action(&request).await.unwrap_err();

            assert!(refused.to_string().contains(reason), "{refused}");
        }
    }
    assert_eq!(guard.call_count(), 0);
}

#[tokio::test]
async fn cldut_020_phase_2_v1_1_transmet_la_decision_exacte() {
    let guard = FakeGuard::start().await;
    let adapter = adapter(approval_config(&guard));
    for (decision, on_the_wire) in [
        (ApprovalDecision::Approve, "approved"),
        (ApprovalDecision::Deny, "denied"),
    ] {
        guard.answer(|request| {
            let mut reply = reply_v1_1(WireGuardDecision::Deny);
            reply.request_id = request.text("request_id");
            reply.authorization_evaluation_id = request.text("authorization_evaluation_id");
            signed(reply)
        });
        let request = resolved_request(decision);
        let answer = adapter.evaluate_action(&request).await.unwrap();
        assert!(matches!(answer, GuardEvaluationResponse::Deny { .. }));

        let sent = guard.calls().pop().unwrap();
        assert_eq!(
            (sent.method.as_str(), sent.path.as_str()),
            ("POST", "/v1/evaluate")
        );
        assert_eq!(
            sent.headers["x-unleash-guard-contract"],
            CONTRACT_VERSION_V1_1
        );
        assert_eq!(
            sent.text("authorization_evaluation_id"),
            request.evaluation_id.to_string()
        );
        assert_eq!(sent.text("action_id"), request.action_id.to_string());
        assert_eq!(sent.text("verb"), request.verb);
        assert_eq!(
            sent.body["resources"],
            serde_json::json!(request.resource_refs)
        );
        assert_eq!(
            sent.body["approval_resolution"],
            serde_json::json!({
                "approval_id": "apr-1",
                "previous_evaluation_id": EVALUATION,
                "decision": on_the_wire,
                "actor_id": "bob",
                "decided_at_ms": NOW_MS - 1_000,
                "note": "relu avec le demandeur",
                "approval_digest": Sha256Digest::from_bytes(b"approbation canonique").to_string(),
            })
        );
    }
}

/// Corps JSON que l'adaptateur enverrait en v1.1 pour `request`.
fn sent_v1_1(request: &BrokerRequest) -> Value {
    let wire = GuardEvaluateRequestV1_1::from_broker_request(
        request,
        CONTRACT_VERSION_V1_1,
        String::from("requete-1"),
        APPROVAL_V1_PROFILE_ID,
    );
    serde_json::to_value(wire.unwrap()).unwrap()
}

/// Corps JSON que l'adaptateur enverrait en v1 pour `request`.
fn sent_v1(request: &BrokerRequest) -> Value {
    let wire = WireGuardEvaluateRequest::from_broker_request(
        request,
        DEFAULT_CONTRACT_VERSION,
        String::from("requete-1"),
        APPROVAL_V1_PROFILE_ID,
    );
    serde_json::to_value(wire.unwrap()).unwrap()
}

// REQ-SEC-010 : aucun paramètre de l'action ne peut changer après l'approbation sans que la
// demande envoyée à AI-Guard change aussi.
#[test]
fn cldut_020_chaque_parametre_de_l_action_figure_dans_la_demande() {
    let changes: [(&[&str], fn(&mut BrokerRequest)); 13] = [
        (&["authorization_evaluation_id"], |request| {
            request.evaluation_id = AuthorizationEvaluationId::from_u128(0x201);
        }),
        (&["action_id"], |request| {
            request.action_id = ActionId::from_u128(0x202);
        }),
        (&["action_kind"], |request| {
            request.effects_class = EffectsClass::LocalWrite;
        }),
        (&["verb"], |request| {
            request.verb = String::from("network.listen")
        }),
        (&["subject"], |request| {
            request.subject.principal_id = ActorId::new("mallory").unwrap();
        }),
        (&["target_scope"], |request| {
            request.project_id = Some(ProjectId::from_u128(0x203));
        }),
        (&["policy_digest", "target_scope"], |request| {
            request.scope_revision = Revision::new(4);
        }),
        (&["policy_digest", "target_scope"], |request| {
            request.policy_revision = Revision::new(13);
        }),
        (&["resources"], |request| {
            request.resource_refs = vec![String::from("net:autre.exemple.test:443")];
        }),
        (&["resource_count", "resources"], |request| {
            let added = String::from("net:autre.exemple.test:443");
            request.resource_refs.push(added);
        }),
        (&["intent_digest"], |request| {
            request.payload_digest = Sha256Digest::from_bytes(b"autre demande");
        }),
        (&["action_deadline_ms"], |request| {
            request.action_deadline = TimestampMs::new(NOW_MS);
        }),
        (&["isolation_requirements", "policy_digest"], |request| {
            request.isolation_requirements = IsolationRequirements::strict_default();
        }),
    ];
    let (before_v1, before_v1_1) = (sent_v1(&broker_request()), sent_v1_1(&broker_request()));
    for (fields, change) in changes {
        let mut request = broker_request();
        change(&mut request);

        let after = sent_v1_1(&request);
        let changed: BTreeSet<&str> = before_v1_1
            .as_object()
            .unwrap()
            .iter()
            .filter(|(field, value)| after[field.as_str()] != **value)
            .map(|(field, _)| field.as_str())
            .collect();
        let expected: BTreeSet<&str> = fields.iter().copied().collect();
        assert_eq!(changed, expected);
        assert_ne!(sent_v1(&request), before_v1, "{fields:?}");
    }
}

// Au-delà de 64 ressources la liste est coupée, mais AI-Guard reçoit toujours le vrai total.
#[test]
fn cldut_020_total_des_ressources_exact_meme_si_la_liste_est_coupee() {
    for (total, listed) in [(64, 64), (65, 64)] {
        let mut request = broker_request();
        request.resource_refs = (0..total).map(|n| format!("net:h{n}.test:443")).collect();
        let sent = sent_v1_1(&request);
        assert_eq!(sent["resource_count"], total);
        assert_eq!(sent["resources"].as_array().unwrap().len(), listed);
    }
}

#[tokio::test]
async fn cldut_020_secret_dans_la_decision_humaine_refuse_sans_appel() {
    let guard = FakeGuard::start().await;
    let changes: [(&str, fn(&mut BrokerRequest, &str)); 6] = [
        ("subject_or_verb", |request, secret| {
            request.subject.cause_ref = format!("invocation:{secret}");
        }),
        ("subject_or_verb", |request, secret| {
            request.subject.principal_id = ActorId::new(secret).unwrap();
        }),
        ("previous_evaluation_id", |request, secret| {
            request.previous_evaluation_id = Some(secret.to_owned());
        }),
        ("previous_evaluation_id", |request, secret| {
            resolution(request).previous_evaluation_id = secret.to_owned();
        }),
        ("approval_id", |request, secret| {
            resolution(request).approval_id = secret.to_owned();
        }),
        ("approval_actor_id", |request, secret| {
            resolution(request).actor_id = ActorId::new(secret).unwrap();
        }),
    ];
    for adapter in both_contracts(&guard) {
        for (field, change) in changes {
            let mut request = resolved_request(ApprovalDecision::Approve);
            change(&mut request, &bearer());

            let answer = adapter.evaluate_action(&request).await.unwrap();

            let shown = format!("{answer:?}");
            assert!(!shown.contains(&bearer()), "{field}");
            let GuardEvaluationResponse::Deny {
                reason_code,
                reason_detail,
                decision_ref,
            } = answer
            else {
                panic!("{field} : {shown}");
            };
            assert_eq!(reason_code, "SENSITIVE_GUARD_REQUEST");
            assert!(reason_detail.contains(&format!("({field})")), "{shown}");
            let local = format!("local-sensitive-deny:{}", request.action_id);
            assert_eq!(decision_ref.as_str(), local);
        }
    }
    assert_eq!(guard.call_count(), 0);
}
