// SPDX-License-Identifier: Apache-2.0
//! Négociation : une capacité n'existe que si AI-Guard l'annonce, signée et dans les bornes.

use std::collections::BTreeSet;

use unleash_action_broker::{
    ExecutorKind, GUARD_PORT_PROTOCOL_VERSION, GuardDecisionRef, GuardMappingProfile, GuardPort,
    GuardPortError, GuardSubjectActionRequest, NONE_ACCEPTED_PROFILE_ID,
};
use unleash_domain::{ActionId, Revision};
use unleash_guard_adapter::{
    APPROVAL_V1_PROFILE_ID, CONTRACT_VERSION_V1_1, DEFAULT_CONTRACT_VERSION, HttpGuardAdapter,
    WireCapabilitiesResponse,
};

use crate::support::{
    EVALUATION, FakeGuard, adapter, approval_config, approval_profile, bearer, capabilities,
    config, hmac_key, negotiation, refusal, signed,
};

type Change = fn(&mut WireCapabilitiesResponse);

fn unsupported(capability: &str) -> GuardPortError {
    GuardPortError::UnsupportedCapability {
        capability: capability.to_owned(),
        protocol_version: Some(String::from(GUARD_PORT_PROTOCOL_VERSION)),
    }
}

/// Profil d'approbation qui exige en plus une obligation côté AI-Guard.
fn profile_with_obligation() -> GuardMappingProfile {
    GuardMappingProfile::Qualified {
        profile_id: String::from(APPROVAL_V1_PROFILE_ID),
        version: 1,
        supported_obligations: BTreeSet::from([String::from("journal.durable")]),
        supports_remote_approval: true,
    }
}

#[tokio::test]
async fn cldut_020_profil_ou_protocole_inattendu_refuse_sans_appel() {
    let guard = FakeGuard::start().await;
    let plain = adapter(config(&guard));
    let approval = adapter(approval_config(&guard));

    let refused = plain.negotiate_capabilities(negotiation(approval_profile()));
    let capability = format!("mapping_profile:{APPROVAL_V1_PROFILE_ID}");
    assert_eq!(refused.await, Err(unsupported(&capability)));

    let refused = approval.negotiate_capabilities(negotiation(GuardMappingProfile::NoneAccepted));
    let capability = format!("mapping_profile:{NONE_ACCEPTED_PROFILE_ID}");
    assert_eq!(refused.await, Err(unsupported(&capability)));

    for (versions, observed) in [
        (vec![], ""),
        (
            vec![String::from("unleash.guard_port.v2")],
            "unleash.guard_port.v2",
        ),
    ] {
        let mut request = negotiation(GuardMappingProfile::NoneAccepted);
        request.supported_protocol_versions = versions;
        let refused = plain.negotiate_capabilities(request).await;
        let expected = GuardPortError::IncompatibleProtocol {
            expected: String::from(GUARD_PORT_PROTOCOL_VERSION),
            observed: String::from(observed),
        };
        assert_eq!(refused, Err(expected));
    }
    assert_eq!(guard.call_count(), 0);
}

#[tokio::test]
async fn cldut_020_capacites_d_un_autre_contrat_refusees() {
    let guard = FakeGuard::start().await;
    let adapter = adapter(config(&guard));
    let cases: [(Change, &str, &str); 3] = [
        (
            |caps| caps.schema_version = String::from("unleash.guard.v9"),
            DEFAULT_CONTRACT_VERSION,
            "unleash.guard.v9",
        ),
        (
            |caps| caps.protocol_version = String::from("unleash.guard_port.v9"),
            GUARD_PORT_PROTOCOL_VERSION,
            "unleash.guard_port.v9",
        ),
        (
            |caps| caps.contract_versions = vec![String::from(CONTRACT_VERSION_V1_1)],
            DEFAULT_CONTRACT_VERSION,
            CONTRACT_VERSION_V1_1,
        ),
    ];
    for (change, expected, observed) in cases {
        let mut caps = capabilities();
        change(&mut caps);
        guard.answer(move |_| signed(caps));

        let request = negotiation(GuardMappingProfile::NoneAccepted);
        let refused = adapter.negotiate_capabilities(request).await;

        let expected = GuardPortError::IncompatibleProtocol {
            expected: String::from(expected),
            observed: String::from(observed),
        };
        assert_eq!(refused, Err(expected));
        assert_eq!(adapter.cached_capabilities(), None);
    }
}

#[tokio::test]
async fn cldut_020_capacites_hors_bornes_refusees() {
    let guard = FakeGuard::start().await;
    let adapter = adapter(config(&guard));
    let bounds = "métadonnées ou bornes de timeout invalides dans /v1/capabilities";
    let refused: [(Change, &str); 11] = [
        (|caps| caps.mapping_profiles.clear(), bounds),
        (|caps| caps.checked_at_ms = 0, bounds),
        (|caps| caps.max_timeout_ms = 60_001, bounds),
        (
            |caps| (caps.max_timeout_ms, caps.recommended_timeout_ms) = (99, 99),
            bounds,
        ),
        (|caps| caps.recommended_timeout_ms = 99, bounds),
        (|caps| caps.recommended_timeout_ms = 60_001, bounds),
        (
            |caps| caps.default_mapping_profile.clear(),
            "champ 'default_mapping_profile' vide",
        ),
        (
            |caps| caps.supported_effect_classes.push(String::new()),
            "champ 'supported_effect_classes' vide",
        ),
        (
            |caps| caps.supported_obligations.push("a".repeat(513)),
            "champ 'supported_obligations' dépasse 512 octets",
        ),
        (
            |caps| caps.default_mapping_profile = bearer(),
            "secret d'authentification inattendu dans 'default_mapping_profile'",
        ),
        (
            |caps| caps.mapping_profiles.push(hmac_key()),
            "secret d'authentification inattendu dans 'mapping_profiles'",
        ),
    ];
    for (index, (change, detail)) in refused.into_iter().enumerate() {
        let mut caps = capabilities();
        change(&mut caps);
        guard.answer(move |_| signed(caps));

        let request = negotiation(GuardMappingProfile::NoneAccepted);
        let outcome = adapter.negotiate_capabilities(request).await;

        let detail = String::from(detail);
        let expected = Err(GuardPortError::MalformedResponse { detail });
        assert_eq!(outcome, expected, "cas {index}");
        assert_eq!(adapter.cached_capabilities(), None, "cas {index}");
    }

    for bound in [100, 60_000] {
        let mut caps = capabilities();
        (caps.max_timeout_ms, caps.recommended_timeout_ms) = (bound, bound);
        guard.answer(move |_| signed(caps));
        let request = negotiation(GuardMappingProfile::NoneAccepted);
        let accepted = adapter.negotiate_capabilities(request).await.unwrap();
        assert_eq!(adapter.cached_capabilities(), Some(accepted));
    }
}

#[tokio::test]
async fn cldut_020_capacite_exigee_mais_non_annoncee_refusee() {
    let guard = FakeGuard::start().await;
    let approval_missing = format!("mapping_profile:{APPROVAL_V1_PROFILE_ID}");
    let cases: [(GuardMappingProfile, ExecutorKind, Change, &str); 4] = [
        (
            approval_profile(),
            ExecutorKind::Unleash,
            |caps| caps.mapping_profiles = vec![String::from(NONE_ACCEPTED_PROFILE_ID)],
            &approval_missing,
        ),
        (
            approval_profile(),
            ExecutorKind::Unleash,
            |caps| caps.supports_remote_approval = false,
            "remote_approval",
        ),
        (
            profile_with_obligation(),
            ExecutorKind::Unleash,
            |caps| caps.supported_obligations = vec![String::from("journal")],
            "obligation:journal.durable",
        ),
        (
            approval_profile(),
            ExecutorKind::Guard,
            |caps| caps.supports_execute_authorized_action = false,
            "ExecuteAuthorizedAction",
        ),
    ];
    for (profile, executor, change, capability) in cases {
        let adapter = adapter(
            config(&guard)
                .mapping_profile(profile.clone())
                .allow_approval_v1(true),
        );
        let mut request = negotiation(profile);
        request.requested_executor = executor;
        let mut caps = capabilities();
        change(&mut caps);
        guard.answer(move |_| signed(caps));

        let refused = adapter.negotiate_capabilities(request.clone()).await;

        assert_eq!(refused, Err(unsupported(capability)));
        assert_eq!(adapter.cached_capabilities(), None, "{capability}");
        let active = adapter.active_eval_contract_version();
        assert_eq!(active, DEFAULT_CONTRACT_VERSION, "{capability}");

        // Le même AI-Guard, avec la capacité annoncée, est accepté.
        guard.answer(|_| {
            let mut caps = capabilities();
            caps.supports_execute_authorized_action = true;
            caps.supported_obligations = vec![String::from("journal.durable")];
            signed(caps)
        });
        let accepted = adapter.negotiate_capabilities(request).await;
        assert!(accepted.is_ok(), "{capability}");
    }
}

/// Négocie avec un AI-Guard complet modifié par `change`, puis rend le contrat d'évaluation actif.
async fn contract_after(guard: &FakeGuard, adapter: &HttpGuardAdapter, change: Change) -> String {
    let mut caps = capabilities();
    change(&mut caps);
    guard.answer(move |_| signed(caps));
    let request = negotiation(GuardMappingProfile::NoneAccepted);
    adapter.negotiate_capabilities(request).await.unwrap();
    adapter.active_eval_contract_version()
}

// L'approbation distante n'est active que si Unleash l'accepte et si AI-Guard l'annonce en entier ;
// une capacité retirée ramène au contrat v1, qui refuse toute approbation.
#[tokio::test]
async fn cldut_020_contrat_v1_1_actif_seulement_si_les_deux_parties_l_acceptent() {
    let guard = FakeGuard::start().await;

    let plain = adapter(config(&guard));
    let active = contract_after(&guard, &plain, |_| {}).await;
    assert_eq!(active, DEFAULT_CONTRACT_VERSION);

    for opted_in in [
        config(&guard).allow_approval_v1(true),
        config(&guard).preferred_contract_version(CONTRACT_VERSION_V1_1),
    ] {
        let adapter = adapter(opted_in);
        assert_eq!(
            adapter.active_eval_contract_version(),
            DEFAULT_CONTRACT_VERSION
        );
        let withdrawn: [Change; 3] = [
            |caps| caps.contract_versions = vec![String::from(DEFAULT_CONTRACT_VERSION)],
            |caps| caps.mapping_profiles = vec![String::from(NONE_ACCEPTED_PROFILE_ID)],
            |caps| caps.supports_remote_approval = false,
        ];
        for change in withdrawn {
            let active = contract_after(&guard, &adapter, |_| {}).await;
            assert_eq!(active, CONTRACT_VERSION_V1_1);
            let active = contract_after(&guard, &adapter, change).await;
            assert_eq!(active, DEFAULT_CONTRACT_VERSION);
        }
    }
}

#[tokio::test]
async fn cldut_020_ancien_guard_sans_capacites_n_ouvre_rien() {
    let guard = FakeGuard::start().await;
    let adapter = adapter(config(&guard).allow_approval_v1(true));
    let active = contract_after(&guard, &adapter, |_| {}).await;
    assert_eq!(active, CONTRACT_VERSION_V1_1);

    // Un exécuteur distant n'a pas de repli.
    guard.answer(|_| refusal(404, "NOT_FOUND"));
    let mut request = negotiation(GuardMappingProfile::NoneAccepted);
    request.requested_executor = ExecutorKind::Guard;
    let refused = adapter.negotiate_capabilities(request).await;
    assert_eq!(refused, Err(unsupported("capabilities")));

    guard.answer(|_| refusal(404, "NOT_FOUND"));
    let request = negotiation(GuardMappingProfile::NoneAccepted);
    adapter.negotiate_capabilities(request).await.unwrap();
    let active = adapter.active_eval_contract_version();
    assert_eq!(active, DEFAULT_CONTRACT_VERSION);

    let calls = guard.call_count();
    let revocation = GuardSubjectActionRequest {
        subject_key: String::from("role:reviewer@2"),
        project_id: None,
        reason: String::from("compte fermé"),
        revision: Revision::new(7),
        actor_id: None,
        revocation_id: None,
    };
    let refused = adapter.revoke_subject(&revocation).await;
    assert_eq!(refused, Err(unsupported("RevokeSubject")));
    let refused = adapter.read_policy_summary(None).await;
    assert_eq!(refused, Err(unsupported("ReadPolicySummary")));
    let decision_ref = GuardDecisionRef::new(EVALUATION).unwrap();
    let action_id = ActionId::from_u128(1);
    let refused = adapter.read_audit_reference(action_id, Some(&decision_ref));
    assert_eq!(refused.await, Err(unsupported("ReadAuditReference")));
    assert_eq!(guard.call_count(), calls);
}
