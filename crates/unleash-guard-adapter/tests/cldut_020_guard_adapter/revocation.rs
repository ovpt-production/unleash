// SPDX-License-Identifier: Apache-2.0
//! Révocation : le reçu ne vaut que pour le sujet, la portée et la révision demandés.

use unleash_action_broker::{
    GuardPort as _, GuardPortError, GuardRevocationReceipt, GuardSubjectActionRequest,
};
use unleash_domain::{ProjectId, Revision, TimestampMs};
use unleash_guard_adapter::{
    CONTRACT_VERSION_V1_1, DEFAULT_CONTRACT_VERSION, GuardAdapterError, WireRevocationResponse,
};

use crate::support::{
    FakeGuard, HttpAnswer, NOW_MS, Received, Signed as _, adapter, bearer, config, hmac_key,
    malformed, signed,
};

type Change = fn(&mut WireRevocationResponse);

/// Révocation globale d'une version de rôle, sans identifiant imposé par l'appelant.
fn revocation() -> GuardSubjectActionRequest {
    GuardSubjectActionRequest {
        subject_key: String::from("role:reviewer@2"),
        project_id: None,
        reason: String::from("compte fermé"),
        revision: Revision::new(7),
        actor_id: None,
        revocation_id: None,
    }
}

/// Reçu exact d'AI-Guard pour la requête de révocation reçue.
fn receipt_for(request: &Received) -> WireRevocationResponse {
    WireRevocationResponse {
        schema_version: String::from(DEFAULT_CONTRACT_VERSION),
        request_id: request.text("request_id"),
        revocation_id: request.text("revocation_id"),
        remote_ref: String::from("aig-rev-1"),
        status: String::from("revoked"),
        subject_kind: request.text("subject_kind"),
        subject_key: request.text("subject_key"),
        scope: request.text("scope"),
        project_id: request.body["project_id"].as_str().map(str::to_owned),
        reason: request.text("reason"),
        revision: request.body["revision"].as_u64().unwrap(),
        revoked_at_ms: NOW_MS,
        audit_ref: String::from("audit:acme:seq:9"),
        audit: None,
        signature_sha256: None,
    }
}

// Valeurs calculées hors du produit : SHA-256 de
// `unleash.guard.revocation_id.v1\0<sujet>\0<projet|global>\0<révision, 8 octets>`, en UUID v4.
// Rejouer la même révocation garde le même identifiant ; toute autre demande en a un autre.
#[tokio::test]
async fn cldut_020_identifiant_de_revocation_derive_de_la_demande_exacte() {
    let guard = FakeGuard::start().await;
    let adapter = adapter(config(&guard));
    let cases: [(fn(&mut GuardSubjectActionRequest), &str); 6] = [
        (|_| {}, "a5e42919-35bb-4576-be66-d94653275af9"),
        (
            |request| request.reason = String::from("relance après coupure"),
            "a5e42919-35bb-4576-be66-d94653275af9",
        ),
        (
            |request| request.project_id = Some(ProjectId::from_u128(0x99)),
            "95009dfa-f8db-4277-b5a8-6abdb7142e04",
        ),
        (
            |request| request.revision = Revision::new(8),
            "5424c153-f957-4913-a5e9-6473524403cd",
        ),
        (
            |request| request.subject_key = String::from("skill:reviewer@2"),
            "c951c2ec-c91d-4a1c-bf5c-dcc5dbd8b054",
        ),
        (
            |request| request.revocation_id = Some(String::from("rev-imposee")),
            "rev-imposee",
        ),
    ];
    for (change, revocation_id) in cases {
        let mut request = revocation();
        change(&mut request);
        guard.answer(|request| signed(receipt_for(request)));

        let receipt = adapter.revoke_subject(&request).await;

        let expected = GuardRevocationReceipt {
            remote_ref: String::from("aig-rev-1"),
            revoked_at_ms: TimestampMs::new(NOW_MS),
            audit_deferred: false,
        };
        assert_eq!(receipt, Ok(expected));
        let sent = guard.calls().pop().unwrap();
        assert_eq!(
            (sent.method.as_str(), sent.path.as_str()),
            ("POST", "/v1/revocations")
        );
        assert_eq!(sent.text("revocation_id"), revocation_id);
        assert_eq!(sent.text("actor_id"), "unleash-action-broker");
    }
}

#[tokio::test]
async fn cldut_020_recu_de_revocation_discordant_refuse() {
    let guard = FakeGuard::start().await;
    let adapter = adapter(config(&guard));
    let discordant = "réponse de révocation discordante avec la requête";
    let incoherent = "réponse de révocation incohérente ou horodatage invalide";
    let cases: [(Change, &str); 14] = [
        (|receipt| receipt.request_id.push('2'), discordant),
        (
            |receipt| receipt.subject_kind = String::from("agent"),
            discordant,
        ),
        (
            |receipt| receipt.subject_key = String::from("role:reviewer@3"),
            discordant,
        ),
        (
            |receipt| receipt.scope = String::from("project"),
            discordant,
        ),
        (
            |receipt| receipt.project_id = Some(ProjectId::from_u128(1).to_string()),
            discordant,
        ),
        (|receipt| receipt.revision += 1, discordant),
        (
            |receipt| receipt.status = String::from("pending"),
            incoherent,
        ),
        (|receipt| receipt.revoked_at_ms = 0, incoherent),
        (|receipt| receipt.revision = 0, incoherent),
        (|receipt| receipt.revision = 1 << 53, incoherent),
        (|receipt| receipt.revocation_id.push('2'), incoherent),
        (
            |receipt| receipt.remote_ref.clear(),
            "champ 'remote_ref' vide",
        ),
        (
            |receipt| receipt.audit_ref = "a".repeat(513),
            "champ 'audit_ref' dépasse 512 octets",
        ),
        (
            |receipt| receipt.reason = hmac_key(),
            "secret d'authentification inattendu dans 'reason'",
        ),
    ];
    for (index, (change, detail)) in cases.into_iter().enumerate() {
        guard.answer(move |request| {
            let mut receipt = receipt_for(request);
            change(&mut receipt);
            signed(receipt)
        });
        let refused = adapter.revoke_subject(&revocation()).await;
        let detail = String::from(detail);
        let expected = Err(GuardPortError::MalformedResponse { detail });
        assert_eq!(refused, expected, "cas {index}");
    }
}

#[tokio::test]
async fn cldut_020_recu_de_revocation_falsifie_ou_d_un_autre_contrat_refuse() {
    let guard = FakeGuard::start().await;
    let adapter = adapter(config(&guard));

    // Le sujet réellement révoqué est remplacé après signature.
    guard.answer(|request| {
        let mut receipt = receipt_for(request);
        receipt.subject_key = String::from("role:autre@1");
        receipt.sign(hmac_key().as_bytes());
        receipt.subject_key = request.text("subject_key");
        HttpAnswer::json(200, &receipt)
    });
    let refused = adapter.revoke_subject(&revocation()).await;
    let reason = String::from("vérification HMAC-SHA256 échouée");
    assert_eq!(refused, Err(GuardPortError::Unauthorized { reason }));

    guard.answer(|request| {
        let mut receipt = receipt_for(request);
        receipt.schema_version = String::from(CONTRACT_VERSION_V1_1);
        signed(receipt)
    });
    let refused = adapter.revoke_subject(&revocation()).await;
    let expected = GuardPortError::IncompatibleProtocol {
        expected: String::from(DEFAULT_CONTRACT_VERSION),
        observed: String::from(CONTRACT_VERSION_V1_1),
    };
    assert_eq!(refused, Err(expected));
}

#[tokio::test]
async fn cldut_020_revocation_invalide_jamais_envoyee() {
    let guard = FakeGuard::start().await;
    let adapter = adapter(config(&guard));
    let version = "version de subject_key invalide (entier >= 1 requis)";
    let revision = "revision de révocation doit appartenir à 1..=2^53-1";
    let secret = "attribut sensible refusé avant émission (revocation_request)";
    let cases: [(fn(&mut GuardSubjectActionRequest), &str); 13] = [
        (
            |request| request.subject_key = String::from("workflow:1"),
            "préfixe subject_key non reconnu pour /v1/revocations",
        ),
        (
            |request| request.subject_key = String::from("agent: "),
            "identifiant suffixe de subject_key vide",
        ),
        (
            |request| request.subject_key = String::from("role:reviewer"),
            "subject_key versionné doit respecter '<id>@<version>'",
        ),
        (
            |request| request.subject_key = String::from("role:reviewer@0"),
            version,
        ),
        (
            |request| request.subject_key = String::from("role:reviewer@02"),
            version,
        ),
        (|request| request.revision = Revision::new(0), revision),
        (
            |request| request.revision = Revision::new(1 << 53),
            revision,
        ),
        (
            |request| request.reason = String::from(" "),
            "champ 'reason' vide",
        ),
        (
            |request| request.revocation_id = Some(String::new()),
            "champ 'revocation_id' vide",
        ),
        (
            |request| request.subject_key = format!("agent:{}", bearer()),
            secret,
        ),
        (
            |request| request.reason = format!("clé {}", hmac_key()),
            secret,
        ),
        (|request| request.actor_id = Some(bearer()), secret),
        (|request| request.revocation_id = Some(hmac_key()), secret),
    ];
    for (change, reason) in cases {
        let mut request = revocation();
        change(&mut request);
        let refused = adapter.revoke_subject(&request).await.unwrap_err();
        let shown = format!("{refused} {refused:?}");
        assert!(shown.contains(reason), "{shown}");
        assert!(!shown.contains(&bearer()) && !shown.contains(&hmac_key()));
    }
    assert_eq!(guard.call_count(), 0);
}

/// Reçu relu par identifiant : la requête GET ne porte aucun corps à recopier.
fn stored_receipt(revocation_id: &str) -> WireRevocationResponse {
    WireRevocationResponse {
        schema_version: String::from(DEFAULT_CONTRACT_VERSION),
        request_id: String::from("requete-d-origine"),
        revocation_id: String::from(revocation_id),
        remote_ref: String::from("aig-rev-1"),
        status: String::from("revoked"),
        subject_kind: String::from("role_version"),
        subject_key: String::from("role:reviewer@2"),
        scope: String::from("global"),
        project_id: None,
        reason: String::from("compte fermé"),
        revision: 7,
        revoked_at_ms: NOW_MS,
        audit_ref: String::from("audit:acme:seq:9"),
        audit: None,
        signature_sha256: None,
    }
}

#[tokio::test]
async fn cldut_020_lecture_de_revocation_liee_a_l_identifiant_demande() {
    let guard = FakeGuard::start().await;
    let adapter = adapter(config(&guard));

    guard.answer(|_| signed(stored_receipt("rev-2")));
    let refused = adapter.read_revocation("rev-1").await;
    let detail = "réponse de révocation incohérente ou horodatage invalide";
    assert_eq!(refused, Err(malformed(detail)));

    // Un identifiant ne peut pas désigner une autre route de l'API.
    guard.answer(|_| signed(stored_receipt("rev/../policy?x=1")));
    let receipt = adapter.read_revocation("rev/../policy?x=1").await.unwrap();
    assert_eq!(receipt.remote_ref, "aig-rev-1");
    let sent = guard.calls().pop().unwrap();
    assert_eq!(sent.path, "/v1/revocations/rev%2F..%2Fpolicy%3Fx=1");

    let longest = "r".repeat(512);
    let same = longest.clone();
    guard.answer(move |_| signed(stored_receipt(&same)));
    assert!(adapter.read_revocation(&longest).await.is_ok());

    let calls = guard.call_count();
    let too_long = "r".repeat(513);
    for invalid in ["", "  ", "rev\n1", too_long.as_str()] {
        let refused = adapter.read_revocation(invalid).await;
        let reason = String::from("revocation_id invalide");
        assert_eq!(refused, Err(GuardAdapterError::InvalidRequest { reason }));
    }
    let refused = adapter.read_revocation(&bearer()).await.unwrap_err();
    assert!(matches!(
        refused,
        GuardAdapterError::SensitiveAttributeRejected { .. }
    ));
    assert!(!format!("{refused:?}").contains(&bearer()));
    assert_eq!(guard.call_count(), calls);
}
