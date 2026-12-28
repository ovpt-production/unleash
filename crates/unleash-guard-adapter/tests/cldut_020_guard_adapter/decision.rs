// SPDX-License-Identifier: Apache-2.0
//! Une décision est liée à la demande, signée de bout en bout, encore valable et bornée.

#![allow(clippy::semicolon_if_nothing_returned)]
use unleash_guard_adapter::{
    CONTRACT_VERSION_V1_1, DEFAULT_CONTRACT_VERSION, GuardAdapterError, GuardEvaluateResponse,
    GuardEvaluateResponseV1_1, WireGuardDecision,
};

use crate::support::{
    EVALUATION, FakeGuard, HttpAnswer, NOW_MS, Signed as _, adapter, approval_config,
    approval_constraint, assert_nothing_kept, bearer, config, evaluate_v1, evaluate_v1_1, hmac_key,
    malformed, reason, reply_v1, reply_v1_1, request_v1, request_v1_1,
};

type ChangeV1 = fn(&mut GuardEvaluateResponse);
type ChangeV1_1 = fn(&mut GuardEvaluateResponseV1_1);

/// Plus grand entier que JSON transporte sans perte.
const MAX_SAFE_INTEGER: u64 = (1 << 53) - 1;

// REQ-SEC-010 : une réponse authentique, mais émise pour une autre demande, n'autorise rien.
#[tokio::test]
async fn cldut_020_reponse_signee_pour_une_autre_demande_refusee() {
    let guard = FakeGuard::start().await;
    let adapter = adapter(approval_config(&guard));
    let cases: [(ChangeV1_1, &str); 2] = [
        (
            |reply| reply.request_id = String::from("requete-2"),
            "request_id de réponse v1.1 discordant",
        ),
        (
            |reply| reply.authorization_evaluation_id = String::from("evaluation-2"),
            "authorization_evaluation_id de réponse v1.1 discordant",
        ),
    ];
    for (change, detail) in cases {
        let mut reply = reply_v1_1(WireGuardDecision::RequireApproval);
        reply.constraints = vec![approval_constraint()];
        change(&mut reply);

        let refused = evaluate_v1_1(&guard, &adapter, reply).await;

        assert_eq!(refused, Err(malformed(detail)));
        assert_nothing_kept(&adapter, detail);
    }
}

// Chaque champ est couvert par la signature : le modifier après coup suffit à tout refuser.
#[tokio::test]
async fn cldut_020_champ_modifie_apres_signature_refuse() {
    let guard = FakeGuard::start().await;
    let adapter = adapter(approval_config(&guard));
    let changes: [(&str, ChangeV1_1); 14] = [
        ("schema_version", |reply| {
            reply.schema_version = String::from(DEFAULT_CONTRACT_VERSION);
        }),
        ("request_id", |reply| reply.request_id.push('2')),
        ("authorization_evaluation_id", |reply| {
            reply.authorization_evaluation_id.push('2');
        }),
        ("decision", |reply| {
            reply.decision = WireGuardDecision::Allow
        }),
        ("evaluation_id", |reply| reply.evaluation_id.push('2')),
        ("policy_version", |reply| reply.policy_version.push('2')),
        ("policy_revision", |reply| reply.policy_revision += 1),
        ("reason_code", |reply| reply.reason_code.push('2')),
        ("reason_message", |reply| reply.reason_message.push('2')),
        ("reasons", |reply| reply.reasons.clear()),
        ("expires_at_ms", |reply| {
            reply.expires_at_ms = Some(NOW_MS + 1)
        }),
        ("constraints", |reply| {
            reply.constraints.push(approval_constraint());
        }),
        ("audit_ref", |reply| reply.audit_ref.push('2')),
        ("request_hash", |reply| reply.request_hash.push('2')),
    ];
    for (field, change) in changes {
        let mut reply = reply_v1_1(WireGuardDecision::Deny);
        reply.sign(hmac_key().as_bytes());
        change(&mut reply);
        guard.answer(move |_| HttpAnswer::json(200, &reply));

        let refused = adapter.evaluate_v1_1_wire(&request_v1_1()).await;

        let reason = String::from("vérification HMAC-SHA256 échouée");
        let expected = Err(GuardAdapterError::Unauthorized { reason });
        assert_eq!(refused, expected, "{field}");
        assert_nothing_kept(&adapter, field);
    }
}

#[tokio::test]
async fn cldut_020_signature_absente_ou_mal_formee_refusee() {
    let guard = FakeGuard::start().await;
    let adapter = adapter(approval_config(&guard));
    let mut authentic = reply_v1_1(WireGuardDecision::Allow);
    authentic.sign(hmac_key().as_bytes());
    let signature = authentic.signature_sha256.clone().unwrap();
    let cases = [
        (
            None,
            "signature HMAC-SHA256 manquante dans la réponse AI-Guard",
        ),
        (
            Some(String::new()),
            "format de signature HMAC-SHA256 invalide",
        ),
        (
            Some(signature.to_uppercase()),
            "format de signature HMAC-SHA256 invalide",
        ),
        (
            Some(signature[..63].to_owned()),
            "format de signature HMAC-SHA256 invalide",
        ),
        (Some("0".repeat(64)), "vérification HMAC-SHA256 échouée"),
    ];
    for (forged, reason) in cases {
        let mut reply = authentic.clone();
        reply.signature_sha256 = forged;
        guard.answer(move |_| HttpAnswer::json(200, &reply));

        let refused = adapter.evaluate_v1_1_wire(&request_v1_1()).await;

        let reason = reason.to_owned();
        assert_eq!(refused, Err(GuardAdapterError::Unauthorized { reason }));
    }

    guard.answer(move |_| HttpAnswer::json(200, &authentic));
    let accepted = adapter.evaluate_v1_1_wire(&request_v1_1()).await.unwrap();
    assert_eq!(accepted.decision, WireGuardDecision::Allow);
}

// `.claude/specs/ai-guard.md` : « Aucun timeout ne devient un allow silencieux. »
#[tokio::test]
async fn cldut_020_autorisation_expiree_a_l_instant_exact_refusee() {
    let guard = FakeGuard::start().await;
    let (v1, v1_1) = (adapter(config(&guard)), adapter(approval_config(&guard)));
    let cases = [
        (
            NOW_MS,
            "décision Allow déjà expirée à réception",
            "décision Allow v1.1 déjà expirée à réception",
        ),
        (
            NOW_MS - 1,
            "décision Allow déjà expirée à réception",
            "décision Allow v1.1 déjà expirée à réception",
        ),
        (
            0,
            "expires_at_ms invalide (doit être > 0)",
            "expires_at_ms invalide en v1.1 (doit être > 0)",
        ),
        (
            -1,
            "expires_at_ms invalide (doit être > 0)",
            "expires_at_ms invalide en v1.1 (doit être > 0)",
        ),
    ];
    for (expiry, detail_v1, detail_v1_1) in cases {
        let mut reply = reply_v1(WireGuardDecision::Allow);
        reply.expires_at_ms = Some(expiry);
        let refused = evaluate_v1(&guard, &v1, reply).await;
        assert_eq!(refused, Err(malformed(detail_v1)), "{expiry}");

        let mut reply = reply_v1_1(WireGuardDecision::Allow);
        reply.expires_at_ms = Some(expiry);
        let refused = evaluate_v1_1(&guard, &v1_1, reply).await;
        assert_eq!(refused, Err(malformed(detail_v1_1)), "{expiry}");
        assert_nothing_kept(&v1_1, detail_v1_1);
    }

    let mut reply = reply_v1(WireGuardDecision::Allow);
    reply.expires_at_ms = Some(NOW_MS + 1);
    assert!(evaluate_v1(&guard, &v1, reply).await.is_ok());
    let mut reply = reply_v1_1(WireGuardDecision::Allow);
    reply.expires_at_ms = Some(NOW_MS + 1);
    assert!(evaluate_v1_1(&guard, &v1_1, reply).await.is_ok());
}

#[tokio::test]
async fn cldut_020_refus_sans_motif_ou_avec_contrainte_refuse() {
    let guard = FakeGuard::start().await;
    let (v1, v1_1) = (adapter(config(&guard)), adapter(approval_config(&guard)));
    for blank in ["", "   "] {
        let mut reply = reply_v1(WireGuardDecision::Deny);
        reply.reason_code = String::from(blank);
        let refused = evaluate_v1(&guard, &v1, reply).await;
        let detail = "reason_code obligatoire pour une décision Deny";
        assert_eq!(refused, Err(malformed(detail)));

        let mut reply = reply_v1_1(WireGuardDecision::Deny);
        reply.reason_code = String::from(blank);
        let refused = evaluate_v1_1(&guard, &v1_1, reply).await;
        let detail = "reason_code obligatoire pour une décision Deny v1.1";
        assert_eq!(refused, Err(malformed(detail)));
    }

    let detail = "constraints interdit sur décision Deny";
    let mut reply = reply_v1(WireGuardDecision::Deny);
    reply.constraints = vec![approval_constraint()];
    let refused = evaluate_v1(&guard, &v1, reply).await;
    assert_eq!(refused, Err(malformed(detail)));
    let mut reply = reply_v1_1(WireGuardDecision::Deny);
    reply.constraints = vec![approval_constraint()];
    let refused = evaluate_v1_1(&guard, &v1_1, reply).await;
    assert_eq!(refused, Err(malformed(detail)));
}

#[tokio::test]
async fn cldut_020_revision_de_politique_v1_1_bornee() {
    let guard = FakeGuard::start().await;
    let adapter = adapter(approval_config(&guard));
    for revision in [0, MAX_SAFE_INTEGER + 1] {
        let mut reply = reply_v1_1(WireGuardDecision::Allow);
        reply.policy_revision = revision;
        let refused = evaluate_v1_1(&guard, &adapter, reply).await;
        let detail = "policy_revision invalide en v1.1";
        assert_eq!(refused, Err(malformed(detail)), "{revision}");
    }
    for revision in [1, MAX_SAFE_INTEGER] {
        let mut reply = reply_v1_1(WireGuardDecision::Allow);
        reply.policy_revision = revision;
        let accepted = evaluate_v1_1(&guard, &adapter, reply).await.unwrap();
        assert_eq!(accepted.policy_revision, revision);
    }
}

#[tokio::test]
async fn cldut_020_champs_de_reponse_v1_1_bornes() {
    let guard = FakeGuard::start().await;
    let adapter = adapter(approval_config(&guard));
    let refused: [(ChangeV1_1, &str); 13] = [
        (
            |r| r.evaluation_id = String::from(" "),
            "champ 'evaluation_id' vide",
        ),
        (|r| r.policy_version.clear(), "champ 'policy_version' vide"),
        (|r| r.audit_ref.clear(), "champ 'audit_ref' vide"),
        (|r| r.request_hash.clear(), "champ 'request_hash' vide"),
        (|r| r.reasons[0].code.clear(), "champ 'reasons[].code' vide"),
        (
            |r| r.reasons[0].source.clear(),
            "champ 'reasons[].source' vide",
        ),
        (
            |r| r.reason_code = "a".repeat(513),
            "champ 'reason_code' dépasse 512 octets",
        ),
        (
            |r| r.reasons[0].message = "a".repeat(513),
            "champ 'reasons[].message' dépasse 512 octets",
        ),
        (
            |r| r.audit_ref = "a".repeat(518),
            "champ 'audit_ref' dépasse 517 octets",
        ),
        (
            |r| r.reason_message = String::from("ligne 1\nligne 2"),
            "caractère de contrôle interdit dans 'reason_message'",
        ),
        (
            |r| r.audit_ref = String::from("audit:\u{0}"),
            "caractère de contrôle interdit dans 'audit_ref'",
        ),
        (
            |r| r.reasons = vec![reason("REGLE"); 65],
            "nombre excessif d'entrées reasons en v1.1",
        ),
        (
            |r| r.constraints = vec![approval_constraint(); 65],
            "nombre excessif de contraintes dans la réponse AI-Guard",
        ),
    ];
    for (change, detail) in refused {
        let mut reply = reply_v1_1(WireGuardDecision::Allow);
        change(&mut reply);
        let outcome = evaluate_v1_1(&guard, &adapter, reply).await;
        assert_eq!(outcome, Err(malformed(detail)));
        assert_nothing_kept(&adapter, detail);
    }

    let accepted: [ChangeV1_1; 4] = [
        |r| r.reason_code = "a".repeat(512),
        |r| r.audit_ref = "a".repeat(517),
        |r| r.reasons = vec![reason("REGLE"); 64],
        |r| r.constraints = vec![approval_constraint(); 64],
    ];
    for change in accepted {
        let mut reply = reply_v1_1(WireGuardDecision::Allow);
        change(&mut reply);
        let audit_ref = reply.audit_ref.clone();
        let outcome = evaluate_v1_1(&guard, &adapter, reply).await;
        assert_eq!(outcome.map(|kept| kept.audit_ref), Ok(audit_ref));
    }
}

#[tokio::test]
async fn cldut_020_contraintes_illisibles_ou_sensibles_refusees() {
    let guard = FakeGuard::start().await;
    let adapter = adapter(config(&guard));
    let cases: [(ChangeV1, &str); 5] = [
        (
            |r| r.constraints[0].constraint_id.clear(),
            "champ 'constraint_id' vide",
        ),
        (
            |r| r.constraints[0].kind = String::from(" "),
            "champ 'constraint.kind' vide",
        ),
        (
            |r| r.constraints[0].contradiction_group = Some(String::new()),
            "champ 'contradiction_group' vide",
        ),
        (
            |r| set_parameter(r, "password", "valeur"),
            "paramètres de contrainte invalides ou sensibles",
        ),
        (
            |r| set_parameter(r, "tenant_id", &"a".repeat(513)),
            "champ 'constraint.param_value' dépasse 512 octets",
        ),
    ];
    for (change, detail) in cases {
        let mut reply = reply_v1(WireGuardDecision::Allow);
        reply.constraints = vec![approval_constraint()];
        change(&mut reply);
        let outcome = evaluate_v1(&guard, &adapter, reply).await;
        assert_eq!(outcome, Err(malformed(detail)));
    }
}

fn set_parameter(reply: &mut GuardEvaluateResponse, name: &str, value: &str) {
    let parameters = &mut reply.constraints[0].parameters;
    parameters.insert(name.to_owned(), value.to_owned());
}

// Un AI-Guard compromis ne doit pas pouvoir faire recopier nos secrets dans l'historique local.
#[tokio::test]
async fn cldut_020_secret_renvoye_dans_la_reponse_refuse_sans_fuite() {
    let guard = FakeGuard::start().await;
    let adapter = adapter(approval_config(&guard));
    let fields: [(&str, fn(&mut GuardEvaluateResponseV1_1, String)); 7] = [
        ("reason_code", |reply, secret| reply.reason_code = secret),
        ("reason_message", |reply, secret| {
            reply.reason_message = secret
        }),
        ("audit_ref", |reply, secret| reply.audit_ref = secret),
        ("request_hash", |reply, secret| reply.request_hash = secret),
        ("reasons[].code", |reply, secret| {
            reply.reasons[0].code = secret
        }),
        ("reasons[].message", |reply, secret| {
            reply.reasons[0].message = secret;
        }),
        ("reasons[].source", |reply, secret| {
            reply.reasons[0].source = secret;
        }),
    ];
    for (field, reflect) in fields {
        for secret in [bearer(), hmac_key(), hex::encode(hmac_key())] {
            let mut reply = reply_v1_1(WireGuardDecision::Deny);
            reflect(&mut reply, format!("vu {secret} ici"));

            let refused = evaluate_v1_1(&guard, &adapter, reply).await.unwrap_err();

            let detail = format!("secret d'authentification inattendu dans '{field}'");
            assert_eq!(refused, malformed(&detail));
            assert!(!format!("{refused} {refused:?}").contains(&secret));
            assert_nothing_kept(&adapter, field);
        }
    }
}

#[tokio::test]
async fn cldut_020_demande_d_un_autre_contrat_jamais_envoyee() {
    let guard = FakeGuard::start().await;
    let (v1, v1_1) = (adapter(config(&guard)), adapter(approval_config(&guard)));

    let mut request = request_v1();
    request.schema_version = String::from(CONTRACT_VERSION_V1_1);
    let refused = v1.evaluate_wire(&request).await;
    let reason = String::from("schema_version de requête différent du contrat configuré");
    assert_eq!(refused, Err(GuardAdapterError::InvalidRequest { reason }));

    let mut request = request_v1_1();
    request.schema_version = String::from(DEFAULT_CONTRACT_VERSION);
    let refused = v1_1.evaluate_v1_1_wire(&request).await;
    let reason = String::from("schema_version de requête différent de unleash.guard.v1.1");
    assert_eq!(refused, Err(GuardAdapterError::InvalidRequest { reason }));

    assert_eq!(guard.call_count(), 0);
}

// L'audit retrouvé plus tard doit être celui de la dernière réponse reçue pour cette évaluation.
#[tokio::test]
async fn cldut_020_reference_d_audit_conservee_par_evaluation() {
    let guard = FakeGuard::start().await;
    let adapter = adapter(approval_config(&guard));
    for (evaluation, audit_ref) in [
        (EVALUATION, "audit:acme:seq:7"),
        ("aig-eval-2", "audit:acme:seq:8"),
        (EVALUATION, "audit:acme:seq:9"),
    ] {
        let mut reply = reply_v1_1(WireGuardDecision::Allow);
        reply.evaluation_id = String::from(evaluation);
        reply.audit_ref = String::from(audit_ref);
        evaluate_v1_1(&guard, &adapter, reply).await.unwrap();
    }

    let audit_ref = |evaluation| adapter.latest_audit_ref_for_evaluation(evaluation);
    assert_eq!(audit_ref(EVALUATION).as_deref(), Some("audit:acme:seq:9"));
    assert_eq!(audit_ref("aig-eval-2").as_deref(), Some("audit:acme:seq:8"));
    assert_eq!(audit_ref("aig-eval-3"), None);
}
