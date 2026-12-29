// SPDX-License-Identifier: Apache-2.0
//! `CLDUT-013` : gardes d'entrée HTTP (`Host`, `Origin`, `Sec-Fetch-Site`, `X-Unleash-CSRF`,
//! cookies et en-têtes du proxy approuvé).
//!
//! Chaque refus est contrôlé par son motif : un refus obtenu pour une autre raison laisserait
//! passer inaperçue la disparition de la garde visée.

use http::StatusCode;

use super::*;

const HOTE_NON_AUTORISE: &str = "En-tête Host non autorisé (protection anti DNS-rebinding).";
const HOTE_MALFORME: &str = "En-tête Host malformé.";
const ORIGINE_INVALIDE: &str = "En-tête Origin invalide ou nul.";
const ORIGINE_NON_AUTORISEE: &str = "Origine non autorisée (protection anti-CSRF).";
const SITE_TIERS: &str = "Requête cross-site ou same-site refusée par Sec-Fetch-Site.";

/// Construit des en-têtes ; un nom répété produit un en-tête dupliqué.
fn entetes(paires: &[(&'static str, &str)]) -> HeaderMap {
    let mut headers = HeaderMap::new();
    for &(nom, valeur) in paires {
        headers.append(
            HeaderName::from_static(nom),
            HeaderValue::from_bytes(valeur.as_bytes()).expect("valeur d'en-tête de test"),
        );
    }
    headers
}

/// Motif du refus après contrôle du statut ; `None` si la requête est admise.
fn motif(resultat: Result<(), HttpApiError>, statut: StatusCode) -> Option<String> {
    let err = resultat.err()?;
    assert_eq!(err.status, statut, "{}", err.payload.message);
    Some(err.payload.message)
}

fn origine_publique(brute: Option<&str>) -> Option<NormalizedOrigin> {
    brute.map(|o| NormalizedOrigin::parse(o, true).expect("origine publique de test"))
}

fn refus_hote(
    paires: &[(&'static str, &str)],
    publique: Option<&str>,
    ecoute: &str,
    confine: bool,
) -> Option<String> {
    motif(
        validate_host_header_for_mode(
            &entetes(paires),
            origine_publique(publique).as_ref(),
            ecoute.parse().expect("adresse d'écoute de test"),
            confine,
        ),
        StatusCode::MISDIRECTED_REQUEST,
    )
}

/// Requête mutante (`Origin` exigé) reçue sur `127.0.0.1:7432`.
fn refus_origine(
    paires: &[(&'static str, &str)],
    publique: Option<&str>,
    securise: bool,
    confine: bool,
) -> Option<String> {
    motif(
        validate_origin_and_fetch_site_for_mode(
            &entetes(paires),
            origine_publique(publique).as_ref(),
            "127.0.0.1:7432".parse().expect("adresse d'écoute de test"),
            securise,
            true,
            confine,
        ),
        StatusCode::FORBIDDEN,
    )
}

#[test]
fn cldut_013_hote_local_exige_la_boucle_locale_et_le_port_d_ecoute() {
    for admis in [
        "localhost:7432",
        "LOCALHOST:7432",
        "127.0.0.1:7432",
        "[::1]:7432",
    ] {
        assert_eq!(
            refus_hote(&[("host", admis)], None, "127.0.0.1:7432", false),
            None,
            "{admis}"
        );
    }
    for refuse in [
        // Port d'un autre service local.
        "localhost:7431",
        "localhost:7433",
        "[::1]:7433",
        // Noms et adresses qu'un site tiers peut faire résoudre vers la boucle locale.
        "rebind.example:7432",
        "localhost.rebind.example:7432",
        "127.0.0.1.rebind.example:7432",
        "0.0.0.0:7432",
        "[::ffff:127.0.0.1]:7432",
        // Ports illisibles et crochets mal formés.
        "localhost:",
        "localhost:65536",
        "localhost:7432:7432",
        "[::1",
        "[::1]7432",
    ] {
        assert_eq!(
            refus_hote(&[("host", refuse)], None, "127.0.0.1:7432", false).as_deref(),
            Some(HOTE_NON_AUTORISE),
            "{refuse}"
        );
    }
}

#[test]
fn cldut_013_hote_absent_double_ou_malforme_est_refuse_avec_son_motif() {
    let cas: [(&[(&'static str, &str)], &str); 9] = [
        (&[], "En-tête Host manquant."),
        (
            &[("host", "localhost:7432"), ("host", "localhost:7432")],
            "En-têtes Host multiples refusés.",
        ),
        (
            &[("host", "localhosté:7432")],
            "En-tête Host non ASCII invalide.",
        ),
        (&[("host", "")], HOTE_MALFORME),
        (&[("host", "localhost :7432")], HOTE_MALFORME),
        (&[("host", "localhost\t:7432")], HOTE_MALFORME),
        (&[("host", "localhost:7432/")], HOTE_MALFORME),
        (&[("host", "tiers@localhost:7432")], HOTE_MALFORME),
        (&[("host", "localhost\\tiers:7432")], HOTE_MALFORME),
    ];
    for (paires, attendu) in cas {
        // Une origine publique configurée ne change rien à ces refus.
        for publique in [None, Some("http://localhost:7432")] {
            assert_eq!(
                refus_hote(paires, publique, "127.0.0.1:7432", true).as_deref(),
                Some(attendu),
                "{paires:?}"
            );
        }
    }
}

#[test]
fn cldut_013_hote_public_compare_le_nom_et_le_port_exacts() {
    let https = "https://unleash.example.com";
    let https_8443 = "https://unleash.example.com:8443";
    // (origine publique, Host présenté, admis)
    for (publique, presente, admis) in [
        (https, "unleash.example.com", true),
        (https, "UNLEASH.example.com:443", true),
        (https, "unleash.example.com:80", false),
        (https, "unleash.example.com:7432", false),
        (https, "autre.example.com", false),
        (https, "unleash.example.com.rebind.example", false),
        (https_8443, "unleash.example.com:8443", true),
        (https_8443, "unleash.example.com", false),
        (https_8443, "unleash.example.com:443", false),
        ("http://unleash.example.com", "unleash.example.com:80", true),
        (
            "http://unleash.example.com",
            "unleash.example.com:443",
            false,
        ),
        // Adresse d'écoute exacte : sondes kubelet et répartiteur de charge.
        (https, "10.0.0.5:7432", true),
        (https, "10.0.0.5:7433", false),
        (https, "10.0.0.6:7432", false),
    ] {
        let attendu = (!admis).then_some(HOTE_NON_AUTORISE);
        assert_eq!(
            refus_hote(
                &[("host", presente)],
                Some(publique),
                "10.0.0.5:7432",
                false
            )
            .as_deref(),
            attendu,
            "{publique} <- {presente}"
        );
    }
}

#[test]
fn cldut_013_hote_interne_est_reserve_au_mode_confine_et_au_port_d_ecoute() {
    // (écoute, Host présenté, admis en mode confiné)
    for (ecoute, presente, admis) in [
        ("0.0.0.0:8080", "ws-42.svc.cluster.local:8080", true),
        ("0.0.0.0:8080", "ws-42.svc.cluster.local:8081", false),
        ("0.0.0.0:8080", "ws-42.svc.cluster.local", false),
        ("0.0.0.0:8080", ":8080", false),
        ("0.0.0.0:8080", "[fd00::1", false),
        ("0.0.0.0:443", "ws-42.svc.cluster.local", true),
        ("0.0.0.0:80", "ws-42.svc.cluster.local", true),
    ] {
        for publique in [None, Some("https://unleash.example.com")] {
            let paires = [("host", presente)];
            assert_eq!(
                refus_hote(&paires, publique, ecoute, true).as_deref(),
                (!admis).then_some(HOTE_NON_AUTORISE),
                "confiné, {publique:?} : {ecoute} <- {presente}"
            );
            assert_eq!(
                refus_hote(&paires, publique, ecoute, false).as_deref(),
                Some(HOTE_NON_AUTORISE),
                "non confiné, {publique:?} : {ecoute} <- {presente}"
            );
        }
    }
}

#[test]
fn cldut_013_sec_fetch_site_refuse_tout_sauf_la_meme_origine_et_l_acces_direct() {
    let locale = ("origin", "http://localhost:7432");
    for (site, attendu) in [
        ("same-origin", None),
        ("Same-Origin", None),
        ("none", None),
        ("same-site", Some(SITE_TIERS)),
        ("cross-site", Some(SITE_TIERS)),
        ("", Some(SITE_TIERS)),
        ("same-origin, cross-site", Some(SITE_TIERS)),
        (
            "same-origin\u{e9}",
            Some("En-tête Sec-Fetch-Site invalide."),
        ),
    ] {
        assert_eq!(
            refus_origine(&[("sec-fetch-site", site), locale], None, false, false).as_deref(),
            attendu,
            "{site}"
        );
    }
    assert_eq!(
        refus_origine(
            &[
                ("sec-fetch-site", "same-origin"),
                ("sec-fetch-site", "cross-site"),
                locale
            ],
            None,
            false,
            false
        )
        .as_deref(),
        Some("En-têtes Sec-Fetch-Site multiples refusés.")
    );
}

#[test]
fn cldut_013_origin_absent_double_ou_invalide_est_refuse_avec_son_motif() {
    // `Sec-Fetch-Site: same-origin` ne dispense pas une requête mutante d'`Origin`.
    let meme_origine = ("sec-fetch-site", "same-origin");
    let absent = "En-tête Origin obligatoire pour les requêtes mutantes.";
    assert_eq!(
        refus_origine(&[meme_origine], None, false, false).as_deref(),
        Some(absent)
    );
    assert_eq!(
        refus_origine(
            &[
                ("origin", "http://localhost:7432"),
                ("origin", "http://localhost:7432")
            ],
            None,
            false,
            false
        )
        .as_deref(),
        Some("En-têtes Origin multiples refusés.")
    );
    for (origine, attendu) in [
        (
            "http://localhosté:7432",
            "En-tête Origin non ASCII invalide.",
        ),
        ("null", ORIGINE_INVALIDE),
        ("", ORIGINE_INVALIDE),
        ("ftp://localhost:7432", ORIGINE_INVALIDE),
        ("http://localhost:7432/", ORIGINE_INVALIDE),
        ("http://localhost:7432/chemin", ORIGINE_INVALIDE),
        ("http://localhost:7432?q", ORIGINE_INVALIDE),
        ("http://localhost:7432#f", ORIGINE_INVALIDE),
        ("http://tiers@localhost:7432", ORIGINE_INVALIDE),
        ("http://:x@localhost:7432", ORIGINE_INVALIDE),
        // La bibliothèque `url` efface la tabulation : sans ce refus, l'hôte lu serait `localhost`.
        ("http://local\thost:7432", ORIGINE_INVALIDE),
    ] {
        assert_eq!(
            refus_origine(&[("origin", origine)], None, false, false).as_deref(),
            Some(attendu),
            "{origine}"
        );
    }
}

#[test]
fn cldut_013_origin_facultatif_du_flux_sse_reste_controle_quand_il_est_present() {
    let refus = |paires: &[(&'static str, &str)]| {
        motif(
            validate_origin_and_fetch_site_for_mode(
                &entetes(paires),
                None,
                "127.0.0.1:7432".parse().expect("adresse d'écoute de test"),
                false,
                false,
                false,
            ),
            StatusCode::FORBIDDEN,
        )
    };
    assert_eq!(refus(&[]), None);
    assert_eq!(refus(&[("origin", "http://localhost:7432")]), None);
    assert_eq!(
        refus(&[("origin", "https://tiers.example")]).as_deref(),
        Some(ORIGINE_NON_AUTORISEE)
    );
}

#[test]
fn cldut_013_origin_local_suit_le_transport_et_le_port_d_ecoute() {
    // (origine, connexion sécurisée, admise)
    for (origine, securise, admise) in [
        ("http://localhost:7432", false, true),
        ("http://127.0.0.1:7432", false, true),
        ("http://[::1]:7432", false, true),
        ("https://localhost:7432", true, true),
        ("https://localhost:7432", false, false),
        ("http://localhost:7432", true, false),
        ("http://localhost:7433", false, false),
        ("http://localhost", false, false),
        ("http://tiers.example:7432", false, false),
        ("http://localhost.tiers.example:7432", false, false),
    ] {
        assert_eq!(
            refus_origine(&[("origin", origine)], None, securise, false).as_deref(),
            (!admise).then_some(ORIGINE_NON_AUTORISEE),
            "{origine} (sécurisé : {securise})"
        );
    }
}

#[test]
fn cldut_013_origin_public_configure_reste_exact_meme_en_mode_confine() {
    for (origine, admise) in [
        ("https://unleash.example.com", true),
        ("https://UNLEASH.example.com:443", true),
        ("http://unleash.example.com", false),
        ("https://unleash.example.com:8443", false),
        ("https://autre.unleash.example.com", false),
        ("https://unleash.example.com.tiers.example", false),
        ("http://localhost:7432", false),
    ] {
        for confine in [false, true] {
            assert_eq!(
                refus_origine(
                    &[("origin", origine)],
                    Some("https://unleash.example.com"),
                    true,
                    confine
                )
                .as_deref(),
                (!admise).then_some(ORIGINE_NON_AUTORISEE),
                "{origine} (confiné : {confine})"
            );
        }
    }
}

#[test]
fn cldut_013_origin_du_mode_confine_sans_origine_publique_exige_https_hors_boucle_locale() {
    // AUD-P5-UNLEASH-008 : sans public_origin, le mode confiné impose Origin == Host/X-Forwarded-Host.
    for (paires, admise) in [
        (
            vec![
                ("origin", "https://passerelle.example"),
                ("host", "passerelle.example"),
            ],
            true,
        ),
        (vec![("origin", "https://passerelle.example")], false),
        (
            vec![
                ("origin", "http://localhost:9000"),
                ("host", "localhost:9000"),
            ],
            true,
        ),
        (vec![("origin", "http://localhost:9000")], false),
        (
            vec![
                ("origin", "http://passerelle.example"),
                ("host", "passerelle.example"),
            ],
            false,
        ),
        (vec![("origin", "http://localhost.tiers.example")], false),
    ] {
        assert_eq!(
            refus_origine(&paires, None, false, true).as_deref(),
            (!admise).then_some(ORIGINE_NON_AUTORISEE),
            "{paires:?}"
        );
    }
}

#[test]
fn cldut_013_entete_csrf_doit_etre_unique_lisible_et_non_vide() {
    let lire = |valeurs: &[&str]| {
        let paires: Vec<_> = valeurs.iter().map(|v| (CSRF_HEADER_NAME, *v)).collect();
        extract_csrf_header(&entetes(&paires))
    };
    assert_eq!(lire(&[]), None);
    assert_eq!(lire(&["jeton", "jeton"]), None);
    assert_eq!(lire(&["   "]), None);
    assert_eq!(lire(&["jeton\u{e9}"]), None);
    assert_eq!(lire(&[" jeton "]).as_deref(), Some("jeton"));
}

#[test]
fn cldut_013_cookie_vide_ou_au_nom_voisin_ne_designe_aucune_session() {
    for (brut, attendu) in [
        ("unleash_session=a=b; autre=1", Some("a=b")),
        ("unleash_session=a; unleash_session=a", Some("a")),
        ("unleash_session=", None),
        ("unleash_session=a; unleash_session=", None),
        ("unleash_session", None),
        ("faux_unleash_session=b", None),
        ("__Host-unleash_session=b; unleash_session=a", Some("a")),
    ] {
        assert_eq!(
            extract_cookie(&entetes(&[("cookie", brut)]), LOCAL_SESSION_COOKIE_NAME).as_deref(),
            attendu,
            "{brut}"
        );
    }
}

/// Contexte d'une requête relayée par `10.0.0.5`, proxy approuvé du réseau `10.0.0.0/8`.
fn contexte_relaye(paires: &[(&'static str, &str)], tls_natif: bool) -> PeerContext {
    resolve_peer_context(
        "10.0.0.5:5555".parse().expect("adresse du proxy de test"),
        &entetes(paires),
        tls_natif,
        &["10.0.0.0/8".parse().expect("réseau approuvé de test")],
        Some(&TrustedProxyConfig::default()),
    )
}

#[test]
fn cldut_013_ip_cliente_retombe_sur_le_proxy_quand_la_chaine_n_est_pas_fiable() {
    let cas: [(&[&str], &str); 6] = [
        // L'adresse ajoutée par le proxy est à droite ; celle de gauche vient du client.
        (&["1.2.3.4, 203.0.113.7, 10.0.0.9"], "203.0.113.7"),
        (&["1.2.3.4", "203.0.113.7"], "203.0.113.7"),
        (&["203.0.113.7, illisible"], "10.0.0.5"),
        (&["203.0.113.7", "10.0.0.9\u{e9}"], "10.0.0.5"),
        (&["10.0.0.9, 10.1.2.3"], "10.0.0.5"),
        (&[" , "], "10.0.0.5"),
    ];
    for (chaines, attendue) in cas {
        let paires: Vec<_> = chaines.iter().map(|c| ("x-forwarded-for", *c)).collect();
        assert_eq!(
            contexte_relaye(&paires, false).client_ip.to_string(),
            attendue,
            "{chaines:?}"
        );
    }
}

#[test]
fn cldut_013_transport_securise_suit_le_dernier_maillon_declare() {
    for (declare, tls_natif, securise) in [
        ("https", false, true),
        ("http, HTTPS", false, true),
        // Le client a déclaré `https`, le proxy approuvé a reçu du `http`.
        ("https, http", false, false),
        (" , ", false, false),
        ("https\u{e9}", false, false),
        ("http", true, true),
    ] {
        assert_eq!(
            contexte_relaye(&[("x-forwarded-proto", declare)], tls_natif).is_secure,
            securise,
            "{declare} (TLS natif : {tls_natif})"
        );
    }
}

#[test]
fn cldut_013_groupe_du_proxy_illisible_ou_trop_long_est_ecarte_sans_masquer_les_autres() {
    let limite = "g".repeat(256);
    let trop_long = "g".repeat(257);
    let cas: [(&[&str], &[&str]); 5] = [
        (&["ops, lecture", "audit"], &["ops", "lecture", "audit"]),
        (&["ops,,lecture,"], &["ops", "lecture"]),
        (&["ops\u{e9}", "lecture"], &["lecture"]),
        (&[&limite], &[&limite]),
        (&[&trop_long, "lecture"], &["lecture"]),
    ];
    for (recus, retenus) in cas {
        let mut paires = vec![("x-forwarded-user", "alice")];
        paires.extend(recus.iter().map(|g| ("x-forwarded-groups", *g)));
        assert_eq!(
            contexte_relaye(&paires, false).trusted_proxy_groups,
            retenus,
            "{recus:?}"
        );
    }
}

#[test]
fn cldut_013_identite_du_proxy_double_vide_ou_illisible_est_ignoree_avec_ses_groupes() {
    let groupes = ("x-forwarded-groups", "ops");
    let limite = "a".repeat(256);
    let trop_long = "a".repeat(257);
    let cas: [(&[&str], Option<&str>); 9] = [
        (&["alice"], Some("alice")),
        (&[&limite], Some(&limite)),
        (&[&trop_long], None),
        (&["alice", "bob"], None),
        (&["alice", "alice"], None),
        (&["  "], None),
        (&["ali\tce"], None),
        (&["alic\u{e9}"], None),
        (&[], None),
    ];
    for (utilisateurs, attendu) in cas {
        let mut paires: Vec<_> = utilisateurs
            .iter()
            .map(|u| ("x-forwarded-user", *u))
            .collect();
        paires.push(groupes);
        let contexte = contexte_relaye(&paires, false);
        assert_eq!(
            contexte.trusted_proxy_user.as_deref(),
            attendu,
            "{utilisateurs:?}"
        );
        assert_eq!(
            contexte.trusted_proxy_groups.is_empty(),
            attendu.is_none(),
            "{utilisateurs:?}"
        );
    }
}
