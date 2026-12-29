// SPDX-License-Identifier: Apache-2.0
//! Statuts HTTP : seul un 200 signé porte une décision ; tout le reste est un refus typé.

use unleash_action_broker::{GuardHealthStatus, GuardPort as _};
use unleash_guard_adapter::{
    CONTRACT_VERSION_V1_1, DEFAULT_CONTRACT_VERSION, GuardAdapterError, GuardCapabilitiesBodyV1,
    GuardHealthResponseV1_1, WireGuardDecision, WireHealthStatus,
};

use crate::support::{
    FakeGuard, HttpAnswer, NOW_MS, adapter, approval_config, assert_nothing_kept, bearer,
    capabilities, config, hmac_key, refusal, reply_v1_1, request_v1, request_v1_1, signed,
};

fn conflict(status: u16, code: &str) -> GuardAdapterError {
    GuardAdapterError::Conflict {
        code: code.to_owned(),
        reason: format!("statut HTTP {status}"),
    }
}

// La signature ne suffit pas : une autorisation servie hors 200 (accusé, réponse partielle, page
// d'erreur d'un relais) n'est pas une décision.
#[tokio::test]
async fn cldut_020_autorisation_signee_hors_200_refusee() {
    let guard = FakeGuard::start().await;
    let adapter = adapter(approval_config(&guard));
    for status in [201, 202, 203, 206, 500, 503] {
        guard.answer(move |_| signed(reply_v1_1(WireGuardDecision::Allow)).with_status(status));

        let refused = adapter.evaluate_v1_1_wire(&request_v1_1()).await;

        let shown = refused.unwrap_err().to_string();
        assert!(
            shown.contains(&format!("statut HTTP inattendu {status}")),
            "{shown}"
        );
        assert_nothing_kept(&adapter, &shown);
    }
    assert_eq!(guard.call_count(), 6);
}

// Un conflit (décision déjà rendue, sujet révoqué) reste un conflit quel que soit le statut HTTP.
#[tokio::test]
async fn cldut_020_code_de_conflit_reconnu_sous_tout_statut() {
    let guard = FakeGuard::start().await;
    let adapter = adapter(config(&guard));
    for (status, code) in [
        (409, "REVISION_CONFLICT"),
        (409, "IDEMPOTENCY_CONFLICT"),
        (400, "SUBJECT_REVOKED"),
        (403, "SUBJECT_REVOKED"),
        (422, "APPROVAL_STATE_CONFLICT"),
        (503, "REVISION_CONFLICT"),
    ] {
        guard.answer(move |_| refusal(status, code));
        let refused = adapter.evaluate_wire(&request_v1()).await;
        assert_eq!(refused, Err(conflict(status, code)));
    }
}

#[tokio::test]
async fn cldut_020_code_d_erreur_hors_format_jamais_recopie() {
    let guard = FakeGuard::start().await;
    let adapter = adapter(config(&guard));
    let (longest, too_long) = ("C".repeat(64), "C".repeat(65));
    for (answer, code) in [
        (refusal(409, &longest), longest.as_str()),
        (refusal(409, &too_long), "CONFLICT"),
        (refusal(409, ""), "CONFLICT"),
        (refusal(409, "code avec espaces"), "CONFLICT"),
        (refusal(409, "CODE\u{202e}"), "CONFLICT"),
        (HttpAnswer::raw(409, ""), "CONFLICT"),
        (HttpAnswer::raw(409, "<html>conflit</html>"), "CONFLICT"),
        (
            HttpAnswer::raw(409, r#"{"error":{"code":"REVISION_CONFLICT"}}"#),
            "CONFLICT",
        ),
    ] {
        guard.answer(move |_| answer);
        let refused = adapter.evaluate_wire(&request_v1()).await;
        assert_eq!(refused, Err(conflict(409, code)));
    }
}

#[tokio::test]
async fn cldut_020_refus_d_authentification_reste_non_autorise() {
    let guard = FakeGuard::start().await;
    let adapter = adapter(config(&guard));
    for (answer, reason) in [
        (
            refusal(401, "HMAC_INVALID"),
            "statut HTTP 401 (HMAC_INVALID)",
        ),
        (refusal(403, "FORBIDDEN"), "statut HTTP 403 (FORBIDDEN)"),
        (refusal(403, "code avec espaces"), "statut HTTP 403"),
        (HttpAnswer::raw(401, ""), "statut HTTP 401"),
    ] {
        guard.answer(move |_| answer);
        let refused = adapter.evaluate_wire(&request_v1()).await;
        let reason = String::from(reason);
        assert_eq!(refused, Err(GuardAdapterError::Unauthorized { reason }));
    }
}

#[tokio::test]
async fn cldut_020_contrat_refuse_par_guard_signale_comme_incompatible() {
    let guard = FakeGuard::start().await;
    let incompatible = |expected: &str| GuardAdapterError::IncompatibleProtocol {
        expected: String::from(expected),
        observed: String::from("unsupported_contract_version"),
    };

    guard.answer(|_| refusal(400, "UNSUPPORTED_CONTRACT_VERSION"));
    let refused = adapter(config(&guard)).evaluate_wire(&request_v1()).await;
    assert_eq!(refused, Err(incompatible(DEFAULT_CONTRACT_VERSION)));

    guard.answer(|_| refusal(400, "UNSUPPORTED_CONTRACT_VERSION"));
    let v1_1 = adapter(approval_config(&guard));
    let refused = v1_1.evaluate_v1_1_wire(&request_v1_1()).await;
    assert_eq!(refused, Err(incompatible(CONTRACT_VERSION_V1_1)));
}

fn health_v1_1() -> GuardHealthResponseV1_1 {
    let caps = capabilities();
    GuardHealthResponseV1_1 {
        schema_version: String::from(CONTRACT_VERSION_V1_1),
        status: WireHealthStatus::Healthy,
        contract_version: String::from(CONTRACT_VERSION_V1_1),
        policy_version: String::from("12"),
        policy_revision: 12,
        policy_digest: format!("sha256:{}", "c".repeat(64)),
        capabilities: GuardCapabilitiesBodyV1 {
            protocol_version: caps.protocol_version,
            contract_versions: caps.contract_versions,
            mapping_profiles: caps.mapping_profiles,
            default_mapping_profile: caps.default_mapping_profile,
            supports_revocation: caps.supports_revocation,
            supports_suspend_resume: caps.supports_suspend_resume,
            supports_execute_authorized_action: caps.supports_execute_authorized_action,
            supports_remote_approval: caps.supports_remote_approval,
            supports_remote_policy_write: caps.supports_remote_policy_write,
            supports_policy_summary: caps.supports_policy_summary,
            supports_audit_reference: caps.supports_audit_reference,
            supported_obligations: caps.supported_obligations,
            supported_effect_classes: caps.supported_effect_classes,
            max_timeout_ms: caps.max_timeout_ms,
            recommended_timeout_ms: caps.recommended_timeout_ms,
        },
        checked_at_ms: NOW_MS,
        signature_sha256: None,
    }
}

#[tokio::test]
async fn cldut_020_sante_v1_1_incoherente_jamais_saine() {
    let guard = FakeGuard::start().await;
    let adapter = adapter(approval_config(&guard));
    let bounds = "révision ou horodatage de santé v1.1 invalide";
    let refused: [(fn(&mut GuardHealthResponseV1_1), &str); 7] = [
        (
            |health| health.schema_version = String::from(DEFAULT_CONTRACT_VERSION),
            "observé 'unleash.guard.v1'",
        ),
        (
            |health| health.contract_version = String::from(DEFAULT_CONTRACT_VERSION),
            "observé 'unleash.guard.v1'",
        ),
        (|health| health.policy_revision = 0, bounds),
        (|health| health.policy_revision = 1 << 53, bounds),
        (|health| health.checked_at_ms = 0, bounds),
        (
            |health| health.policy_version.clear(),
            "champ 'policy_version' vide",
        ),
        (
            |health| health.policy_digest.clear(),
            "champ 'policy_digest' vide",
        ),
    ];
    for (change, detail) in refused {
        let mut health = health_v1_1();
        change(&mut health);
        guard.answer(move |_| signed(health));
        let report = adapter.check_health().await.unwrap();
        assert_eq!(report.status, GuardHealthStatus::Unavailable, "{detail}");
        assert_eq!(report.policy_revision, None, "{detail}");
        assert!(report.detail.unwrap().contains(detail), "{detail}");
    }

    // Non signée, elle n'est jamais saine ; un secret renvoyé n'est jamais recopié.
    guard.answer(|_| HttpAnswer::json(200, &health_v1_1()));
    let report = adapter.check_health().await.unwrap();
    assert_eq!(report.status, GuardHealthStatus::Unavailable);
    for secret in [bearer(), hmac_key()] {
        let mut health = health_v1_1();
        health.policy_version.clone_from(&secret);
        guard.answer(move |_| signed(health));
        let report = adapter.check_health().await.unwrap();
        assert!(!format!("{report:?}").contains(&secret));
    }

    guard.answer(|_| signed(health_v1_1()));
    let report = adapter.check_health().await.unwrap();
    assert_eq!(report.status, GuardHealthStatus::Healthy);
}
