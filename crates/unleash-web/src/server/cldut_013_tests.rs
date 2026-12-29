// SPDX-License-Identifier: Apache-2.0
//! `CLDUT-013` : jeton de lancement, CSRF de session et de pré-authentification, périmètre
//! d'espace de travail, session liée à l'identité du proxy et identité transmise au démon.

use std::path::PathBuf;

use unleash_platform::UnavailableOsKeyring;
use unleash_protocol::ClientKind;

use super::*;
use crate::config::{TrustedProxyConfig, WebAuthConfig};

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

/// Pair TCP direct, sans proxy approuvé.
fn pair(adresse: &str, securise: bool) -> PeerContext {
    let peer_addr: SocketAddr = adresse.parse().expect("adresse de test");
    PeerContext {
        peer_addr,
        from_trusted_proxy: false,
        client_ip: peer_addr.ip().to_canonical(),
        is_secure: securise,
        trusted_proxy_user: None,
        trusted_proxy_groups: Vec::new(),
    }
}

/// Statut et motif rendus au client ; `None` si la requête est admise.
fn refus<T>(resultat: Result<T, HttpApiError>) -> Option<(u16, String)> {
    resultat
        .err()
        .map(|err| (err.status.as_u16(), err.payload.message))
}

fn session(jeton_csrf: &str, espaces: &[&str]) -> SessionSnapshot {
    SessionSnapshot {
        session_id: String::from("sess-test"),
        actor_label: String::from("oidc:alice"),
        display_name: None,
        read_only: false,
        csrf_token: Zeroizing::new(jeton_csrf.to_owned()),
        authorized_workspaces: espaces.iter().map(|e| (*e).to_owned()).collect(),
    }
}

#[test]
fn cldut_013_jeton_de_lancement_exige_la_valeur_exacte_dans_l_entete_bearer() {
    let jeton = "jeton-de-lancement-de-test";
    let empreinte = sha256_digest(jeton.as_bytes());
    let presente = |valeur: &str| {
        presented_launch_token_matches(&entetes(&[("authorization", valeur)]), &empreinte)
    };

    assert!(presente(&format!("Bearer {jeton}")));
    assert!(!presented_launch_token_matches(
        &HeaderMap::new(),
        &empreinte
    ));
    for refuse in [
        jeton.to_owned(),
        format!("Basic {jeton}"),
        String::from("Bearer "),
        format!("Bearer {jeton}x"),
        format!("Bearer {}", jeton.trim_end_matches('t')),
        format!("Bearer {}", jeton.to_uppercase()),
        format!("Bearer {jeton}\u{e9}"),
        // L'empreinte conservée en mémoire ne vaut pas le jeton.
        format!("Bearer {}", hex::encode(empreinte)),
    ] {
        assert!(!presente(&refuse), "{refuse}");
    }
}

#[test]
fn cldut_013_csrf_de_session_distingue_jeton_absent_et_jeton_d_une_autre_session() {
    let local = pair("127.0.0.1:50000", false);
    let courante = session("jeton-csrf-de-la-session-courante", &[]);
    let controle = |paires: &[(&'static str, &str)], exige: bool| {
        refus(verify_session_workspace_and_csrf(
            &entetes(paires),
            None,
            &local,
            &courante,
            None,
            exige,
            false,
        ))
    };
    let absent = Some((403, String::from("En-tête X-Unleash-CSRF manquant.")));
    let invalide = Some((403, String::from("Jeton X-Unleash-CSRF invalide.")));
    let exact = ("x-unleash-csrf", "jeton-csrf-de-la-session-courante");

    assert_eq!(controle(&[exact], true), None);
    assert_eq!(controle(&[], true), absent);
    assert_eq!(controle(&[("x-unleash-csrf", " ")], true), absent);
    // Deux en-têtes, même identiques, trahissent un intermédiaire ambigu.
    assert_eq!(controle(&[exact, exact], true), absent);
    for autre in [
        "jeton-csrf-d-une-autre-session---",
        "jeton-csrf-de-la-session-courant",
        "jeton-csrf-de-la-session-courantes",
        "JETON-CSRF-DE-LA-SESSION-COURANTE",
    ] {
        assert_eq!(
            controle(&[("x-unleash-csrf", autre)], true),
            invalide,
            "{autre}"
        );
    }
    // Les lectures sans effet n'exigent pas l'en-tête.
    assert_eq!(controle(&[], false), None);
}

#[test]
fn cldut_013_espace_de_travail_hors_session_est_refuse_malgre_un_csrf_valide() {
    let local = pair("127.0.0.1:50000", false);
    let limitee = session("jeton-csrf", &["ws-finance", "ws-rd"]);
    let sans_perimetre = session("jeton-csrf", &[]);
    let controle = |courante: &SessionSnapshot, espace: &str, exige: bool| {
        let paires = [
            ("x-unleash-csrf", "jeton-csrf"),
            ("x-unleash-workspace", espace),
        ];
        refus(verify_session_workspace_and_csrf(
            &entetes(&paires),
            None,
            &local,
            courante,
            None,
            exige,
            false,
        ))
    };
    let hors_perimetre = Some((
        403,
        String::from("Accès refusé : workspace non autorisé pour votre session OIDC."),
    ));

    for exige in [true, false] {
        for admis in ["ws-rd", " WS-Finance ", ""] {
            assert_eq!(controle(&limitee, admis, exige), None, "{admis}");
        }
        for refuse in ["ws-direction", "ws-r", "ws-rd2", "ws-rd,ws-direction", "*"] {
            assert_eq!(
                controle(&limitee, refuse, exige),
                hors_perimetre,
                "{refuse}"
            );
        }
        assert_eq!(controle(&sans_perimetre, "ws-direction", exige), None);
    }
}

/// Serveur lié à un port libre de la boucle locale, jamais démarré : seul son état sert.
async fn serveur(config: WebConfig) -> WebServer {
    let config = WebConfig {
        listen_addr: SocketAddr::from(([127, 0, 0, 1], 0)),
        ..config
    };
    let demon = ClientConfig::new(PathBuf::from("demon-absent"), ClientKind::Gui, "test");
    let options = WebServerOptions {
        keyring: Some(Arc::new(UnavailableOsKeyring::new("test"))),
        ..WebServerOptions::default()
    };
    WebServer::bind(config, demon, options)
        .await
        .expect("serveur de test")
}

/// Cookie d'une session ouverte pour cet acteur.
fn cookie_de_session(etat: &WebAppState, acteur: &str) -> String {
    let ouverte = etat
        .sessions
        .create_or_rotate(None, acteur.to_owned(), None)
        .expect("session de test");
    let jeton = ouverte.created.cookie_token.as_str();
    format!("{}={jeton}", session_cookie_name(false))
}

/// Acteur de la session retenue pour une requête ordinaire ou pour une déconnexion.
async fn acteur_retenu(
    etat: &WebAppState,
    deconnexion: bool,
    peer: &PeerContext,
    paires: &[(&'static str, &str)],
) -> Option<String> {
    let headers = entetes(paires);
    let retenue = if deconnexion {
        resolve_session_for_logout(&headers, peer, etat).await
    } else {
        resolve_active_session(&headers, peer, etat).await
    };
    retenue
        .expect("registre de sessions disponible")
        .map(|(_, session)| session.actor_label)
}

#[tokio::test]
async fn cldut_013_identite_changee_ou_perdue_au_proxy_ferme_la_session() {
    let auth = WebAuthConfig {
        trusted_proxy: Some(TrustedProxyConfig {
            required_group: Some(String::from("operateurs")),
            ..TrustedProxyConfig::default()
        }),
        ..WebAuthConfig::default()
    };
    let web = serveur(WebConfig {
        auth_mode: AuthMode::TrustedProxy,
        auth,
        ..WebConfig::default()
    })
    .await;
    let relayee = |utilisateur: Option<&str>, groupe: &str| PeerContext {
        from_trusted_proxy: true,
        trusted_proxy_user: utilisateur.map(str::to_owned),
        trusted_proxy_groups: vec![groupe.to_owned()],
        ..pair("127.0.0.1:50000", false)
    };
    let alice = relayee(Some("alice"), "operateurs");

    for deconnexion in [false, true] {
        for suivante in [
            relayee(Some("bob"), "operateurs"),
            relayee(Some("alice"), "lecteurs"),
            relayee(None, "operateurs"),
        ] {
            let cookie = cookie_de_session(&web.state, "proxy:alice");
            let paires = [("cookie", cookie.as_str())];
            // Le retour de la première identité ne ranime pas la session fermée.
            for (peer, attendu) in [
                (&alice, Some("proxy:alice")),
                (&suivante, None),
                (&alice, None),
            ] {
                let retenu = acteur_retenu(&web.state, deconnexion, peer, &paires).await;
                assert_eq!(retenu.as_deref(), attendu, "{suivante:?}");
            }
        }
    }
}

#[tokio::test]
async fn cldut_013_requete_relayee_n_utilise_aucune_session_en_mode_local() {
    let web = serveur(WebConfig::default()).await;
    let cookie = cookie_de_session(&web.state, "local:none");
    let porteur = ("cookie", cookie.as_str());
    let direct = pair("127.0.0.1:50000", false);
    // Une seule adresse étrangère, celle du pair ou celle du client, suffit au refus.
    let distant = pair("192.0.2.7:50000", false);
    let pair_distant = PeerContext {
        client_ip: direct.client_ip,
        ..distant.clone()
    };
    let client_distant = PeerContext {
        client_ip: distant.client_ip,
        ..direct.clone()
    };

    for deconnexion in [false, true] {
        let retenu = acteur_retenu(&web.state, deconnexion, &direct, &[porteur]).await;
        assert_eq!(retenu.as_deref(), Some("local:none"));
        // Un tunnel ouvert sur la machine se trahit par ses en-têtes, même s'il annonce une
        // adresse locale.
        for nom in [
            "x-forwarded-for",
            "forwarded",
            "x-real-ip",
            "x-forwarded-host",
        ] {
            let paires = [porteur, (nom, "127.0.0.1")];
            let retenu = acteur_retenu(&web.state, deconnexion, &direct, &paires).await;
            assert_eq!(retenu, None, "{nom}");
        }
        for peer in [&pair_distant, &client_distant] {
            let retenu = acteur_retenu(&web.state, deconnexion, peer, &[porteur]).await;
            assert_eq!(retenu, None, "{peer:?}");
        }
    }
}

#[test]
fn cldut_013_connexion_exige_un_corps_json() {
    let local = pair("127.0.0.1:50000", false);
    let refus_attendu = Some((400, String::from("Content-Type: application/json requis.")));
    assert_eq!(
        refus(validate_login_request_headers(&HeaderMap::new(), &local)),
        refus_attendu
    );
    for (type_mime, admis) in [
        ("application/json", true),
        ("Application/JSON; charset=utf-8", true),
        // Types qu'un formulaire tiers peut envoyer sans contrôle préalable du navigateur.
        ("text/plain", false),
        ("application/x-www-form-urlencoded", false),
        ("multipart/form-data; boundary=x", false),
        ("text/plain; application/json", false),
        ("application/jsonp", false),
        ("", false),
    ] {
        assert_eq!(
            refus(validate_login_request_headers(
                &entetes(&[("content-type", type_mime)]),
                &local
            )),
            if admis { None } else { refus_attendu.clone() },
            "{type_mime}"
        );
    }
}

#[test]
fn cldut_013_connexion_exige_le_csrf_du_cookie_de_pre_authentification() {
    let json = ("content-type", "application/json");
    let invalide = Some((
        403,
        String::from("Jeton X-Unleash-CSRF pré-authentification invalide."),
    ));
    // Le nom du cookie lu suit le transport : `__Host-` en HTTPS.
    for (securise, cookie) in [
        (false, "unleash_preauth_csrf=jeton-pre-auth"),
        (true, "__Host-unleash_preauth_csrf=jeton-pre-auth"),
    ] {
        let client = pair("127.0.0.1:50000", securise);
        let controle = |paires: &[(&'static str, &str)]| {
            refus(validate_login_request_headers(&entetes(paires), &client))
        };
        let present = ("cookie", cookie);
        assert_eq!(
            controle(&[json, present, ("x-unleash-csrf", "jeton-pre-auth")]),
            None
        );
        assert_eq!(controle(&[json, present]), invalide);
        assert_eq!(
            controle(&[json, present, ("x-unleash-csrf", "jeton-pre-autre")]),
            invalide
        );
    }
}

#[test]
fn cldut_013_jeton_de_pre_authentification_reflete_est_borne_et_sans_balise() {
    for (jeton, admis) in [
        ("a".repeat(31), false),
        ("a".repeat(32), true),
        ("a".repeat(128), true),
        ("a".repeat(129), false),
        ("Az09-_".repeat(6), true),
        ("<script>".repeat(5), false),
        ("é".repeat(20), false),
        (format!("{} ", "a".repeat(32)), false),
        (format!("{};", "a".repeat(32)), false),
        (String::new(), false),
    ] {
        assert_eq!(is_valid_preauth_csrf_token(&jeton), admis, "{jeton}");
    }
}

#[test]
fn cldut_013_identite_operateur_reste_attribuable_et_acceptable_par_le_demon() {
    // Au-delà de 108 octets ou avec un blanc, le démon refuserait la connexion : l'identité est
    // alors remplacée par un condensat stable, jamais par l'identité anonyme du service web.
    let limite = format!("oidc:{}", "a".repeat(103));
    let trop_longue = format!("oidc:{}", "a".repeat(104));
    let voisine = format!("oidc:{}b", "a".repeat(103));

    for directe in [
        "oidc:alice",
        "password:admin",
        "otp:0a1b2c3d",
        "proxy:alice",
        "aiguard:alice",
        limite.as_str(),
    ] {
        assert_eq!(
            ipc_operator_actor_for_session(directe).as_deref(),
            Some(directe)
        );
    }
    let mut condensats = Vec::new();
    for (indirecte, prefixe) in [
        (trop_longue.as_str(), "oidc:sha256:"),
        (voisine.as_str(), "oidc:sha256:"),
        ("proxy:Alice Martin", "proxy:sha256:"),
        ("proxy:Alice\u{a0}Martin", "proxy:sha256:"),
        ("password:ad\u{7}min", "password:sha256:"),
    ] {
        let transmise = ipc_operator_actor_for_session(indirecte).expect("identité transmise");
        let condensat = transmise.strip_prefix(prefixe).expect("préfixe conservé");
        assert_eq!(condensat.len(), 32, "{transmise}");
        assert!(condensat.bytes().all(|b| b.is_ascii_hexdigit()));
        assert_eq!(
            ipc_operator_actor_for_session(indirecte),
            Some(transmise.clone())
        );
        assert!(!condensats.contains(&transmise), "collision : {transmise}");
        condensats.push(transmise);
    }
    for anonyme in ["local:none", "remote:none", "oidc:", "alice", ""] {
        assert_eq!(ipc_operator_actor_for_session(anonyme), None, "{anonyme}");
    }
}

#[test]
fn cldut_013_prefixe_de_chemin_n_est_retire_qu_a_une_frontiere_de_segment() {
    // Une sonde `/api/v1/healthz` échappe à la signature AI-Guard : un chemin voisin du préfixe
    // ne doit pas pouvoir se faire passer pour elle.
    let prefixe = Some("/ui-proxy/workspaces/42");
    for (brut, base, attendu) in [
        ("/ui-proxy/workspaces/42", prefixe, "/"),
        ("/ui-proxy/workspaces/42/", prefixe, "/"),
        (
            "/ui-proxy/workspaces/42/api/v1/healthz",
            prefixe,
            "/api/v1/healthz",
        ),
        (
            "/ui-proxy/workspaces/423/api/v1/healthz",
            prefixe,
            "/ui-proxy/workspaces/423/api/v1/healthz",
        ),
        ("/api/v1/healthz", prefixe, "/api/v1/healthz"),
        ("/api/v1/healthz", Some("/"), "/api/v1/healthz"),
        ("/api/v1/healthz", Some(""), "/api/v1/healthz"),
        ("/api/v1/healthz", None, "/api/v1/healthz"),
    ] {
        assert_eq!(strip_configured_base_path(brut, base), attendu, "{brut}");
    }
}
