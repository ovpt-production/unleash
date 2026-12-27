// SPDX-License-Identifier: Apache-2.0
//! CLDB-619 : `extract_cookie` doit ignorer les paires étrangères non ASCII ou non UTF-8
//! au lieu de rejeter tout l'en-tête `Cookie`, tout en restant fail-closed sur le cookie demandé.

#![expect(
    clippy::expect_used,
    reason = "Tests d'intégration CLDB-619 sur unleash-web::security::extract_cookie"
)]

use http::{HeaderMap, HeaderValue};
use unleash_web::security::extract_cookie;

#[test]
fn cldb_619_extract_cookie_ignore_paire_etrangere_non_ascii_avant_ou_apres() {
    let mut before = HeaderMap::new();
    before.append(
        http::header::COOKIE,
        HeaderValue::from_bytes(b"theme=\xc3\xa9t\xc3\xa9; unleash_session=tok-cldb-619-a")
            .expect("HeaderValue valide"),
    );
    assert_eq!(
        extract_cookie(&before, "unleash_session").as_deref(),
        Some("tok-cldb-619-a"),
        "CLDB-619 : un cookie étranger non ASCII placé avant la session ne doit pas masquer unleash_session"
    );

    let mut after = HeaderMap::new();
    after.append(
        http::header::COOKIE,
        HeaderValue::from_bytes(b"unleash_session=tok-cldb-619-b; theme=\xc3\xa9t\xc3\xa9")
            .expect("HeaderValue valide"),
    );
    assert_eq!(
        extract_cookie(&after, "unleash_session").as_deref(),
        Some("tok-cldb-619-b"),
        "CLDB-619 : un cookie étranger non ASCII placé après la session ne doit pas masquer unleash_session"
    );

    let mut raw_non_utf8 = HeaderMap::new();
    raw_non_utf8.append(
        http::header::COOKIE,
        HeaderValue::from_bytes(b"legacy=\xff\xfe; __Host-unleash_session=tok-cldb-619-c")
            .expect("HeaderValue valide"),
    );
    assert_eq!(
        extract_cookie(&raw_non_utf8, "__Host-unleash_session").as_deref(),
        Some("tok-cldb-619-c"),
        "CLDB-619 : un cookie étranger contenant des octets bruts non UTF-8 ne doit pas masquer __Host-unleash_session"
    );
}

#[test]
fn cldb_619_extract_cookie_reste_fail_closed_sur_doublons_et_valeur_cible_invalide() {
    let mut conflicting = HeaderMap::new();
    conflicting.append(
        http::header::COOKIE,
        HeaderValue::from_bytes(
            b"theme=\xc3\xa9t\xc3\xa9; __Host-unleash_session=a; __Host-unleash_session=b",
        )
        .expect("HeaderValue valide"),
    );
    assert_eq!(
        extract_cookie(&conflicting, "__Host-unleash_session"),
        None,
        "CLDB-619 : deux valeurs divergentes du cookie cible doivent rester rejetées fail-closed"
    );

    let mut non_ascii_target = HeaderMap::new();
    non_ascii_target.append(
        http::header::COOKIE,
        HeaderValue::from_bytes(b"__Host-unleash_session=\xc3\xa9; __Host-unleash_session=valid")
            .expect("HeaderValue valide"),
    );
    assert_eq!(
        extract_cookie(&non_ascii_target, "__Host-unleash_session"),
        None,
        "CLDB-619 : un doublon non ASCII portant le même nom que la session doit rester rejeté fail-closed"
    );

    let mut empty_target = HeaderMap::new();
    empty_target.append(
        http::header::COOKIE,
        HeaderValue::from_bytes(b"theme=\xc3\xa9t\xc3\xa9; __Host-unleash_session=")
            .expect("HeaderValue valide"),
    );
    assert_eq!(
        extract_cookie(&empty_target, "__Host-unleash_session"),
        None,
        "CLDB-619 : une valeur vide du cookie cible doit rester rejetée"
    );

    let mut duplicate_same = HeaderMap::new();
    duplicate_same.append(
        http::header::COOKIE,
        HeaderValue::from_bytes(
            b"theme=\xc3\xa9t\xc3\xa9; __Host-unleash_session=same; __Host-unleash_session=same",
        )
        .expect("HeaderValue valide"),
    );
    assert_eq!(
        extract_cookie(&duplicate_same, "__Host-unleash_session").as_deref(),
        Some("same"),
        "CLDB-619 : deux valeurs identiques du cookie cible avec un voisin non ASCII doivent rester acceptées"
    );
}
