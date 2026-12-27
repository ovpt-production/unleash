// SPDX-License-Identifier: Apache-2.0
//! CLDB-620 : `sign_session_payload` doit appliquer la borne `MAX_SIGNED_COOKIE_BYTES` (3072 octets)
//! dès l'émission afin que tout cookie de session signé émis soit vérifiable par tous les réplicas.

#![expect(
    clippy::expect_used,
    reason = "Tests d'intégration CLDB-620 sur unleash-web::SessionStore"
)]

use std::time::Duration;
use unleash_web::SessionStore;
use zeroize::Zeroizing;

fn make_replica(key_byte: u8) -> SessionStore {
    SessionStore::with_capacity_and_signing_key(
        Duration::from_secs(3_600),
        Duration::from_secs(900),
        64,
        Some(Zeroizing::new(vec![key_byte; 32])),
    )
}

fn workspaces(count: usize) -> Vec<String> {
    (0..count)
        .map(|i| format!("ws-programme-audit-europe-ouest-{i:03}"))
        .collect()
}

#[test]
fn cldb_620_session_signee_refuse_depassement_borne_3072_et_reste_coherent_multi_replicas() {
    let replica_a = make_replica(0x5A);
    let replica_b = make_replica(0x5A);

    // Cas nominal sous la borne : 30 espaces -> émis et accepté par les deux réplicas.
    let small = replica_a
        .create_or_rotate_with_access_and_workspaces(
            None,
            String::from("oidc:op-nominal"),
            Some(String::from("Opérateur Nominal")),
            false,
            None,
            workspaces(30),
        )
        .expect("session sous 3072 octets doit être émise");
    assert!(
        small.created.cookie_token.len() <= 3_072,
        "cookie nominal doit respecter MAX_SIGNED_COOKIE_BYTES"
    );
    assert!(
        replica_a
            .get_and_touch(&small.created.cookie_token)
            .is_some(),
        "signataire doit accepter sa session nominale"
    );
    let peer_snap = replica_b
        .get_and_touch(&small.created.cookie_token)
        .expect("un autre réplica doit vérifier la session nominale");
    assert_eq!(peer_snap.authorized_workspaces.len(), 30);

    // Cas au-delà de 3072 octets : 90 espaces -> doit être refusé dès l'émission, jamais accepté sur A et rejeté sur B.
    let oversized = replica_a.create_or_rotate_with_access_and_workspaces(
        None,
        String::from("oidc:op-multi-ws"),
        Some(String::from("Opérateur Nombreux Espaces")),
        false,
        None,
        workspaces(90),
    );
    if let Ok(outcome) = oversized {
        let len = outcome.created.cookie_token.len();
        let accepted_a = replica_a
            .get_and_touch(&outcome.created.cookie_token)
            .is_some();
        let accepted_b = replica_b
            .get_and_touch(&outcome.created.cookie_token)
            .is_some();
        panic!(
            "CLDB-620 : cookie signé > 3072 octets émis ({len} octets, replica_a={accepted_a}, replica_b={accepted_b})"
        );
    }
}

#[test]
fn cldb_620_refus_cookie_signe_trop_grand_ne_revoque_pas_session_precedente() {
    let replica_a = make_replica(0x6B);
    let replica_b = make_replica(0x6B);

    let initial = replica_a
        .create_or_rotate_with_access_and_workspaces(
            None,
            String::from("oidc:op-rotate"),
            Some(String::from("Opérateur Rotation")),
            false,
            None,
            workspaces(5),
        )
        .expect("session initiale valide");
    let old_token = initial.created.cookie_token.to_string();

    let rotated = replica_a.create_or_rotate_with_access_and_workspaces(
        Some(&old_token),
        String::from("oidc:op-rotate"),
        Some(String::from("Opérateur Rotation")),
        false,
        None,
        workspaces(90),
    );
    assert!(
        rotated.is_err(),
        "CLDB-620 : la rotation vers un cookie signé > 3072 octets doit échouer avant d'altérer le magasin"
    );
    assert!(
        replica_a.get_and_touch(&old_token).is_some()
            && replica_b.get_and_touch(&old_token).is_some(),
        "CLDB-620 : la session précédente doit rester intacte si l'émission dépasse MAX_SIGNED_COOKIE_BYTES"
    );
}
