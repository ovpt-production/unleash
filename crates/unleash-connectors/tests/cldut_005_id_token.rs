// SPDX-License-Identifier: Apache-2.0
//! CLDUT-005 : un `id_token` ne lie un compte que s'il est signé par une clé connue, destiné à ce
//! client, émis par le bon fournisseur et encore valable.
//!
//! Les clés sont créées à l'exécution ; aucun réseau, aucune horloge réelle.

#![allow(
    clippy::expect_used,
    reason = "un échec de préparation doit arrêter le test avec un message clair"
)]

use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use ring::hmac;
use ring::rand::SystemRandom;
use ring::signature::{Ed25519KeyPair, KeyPair};
use serde_json::{Value, json};
use unleash_connectors::{
    ConnectorError, ConnectorProvider, ConnectorSecret, OidcJwkSet, OidcPublicKey,
    OidcValidationConfig, PrincipalSubjectType, ProviderPrincipalBinding, ValidatedOidcIdentity,
    validate_oidc_id_token, validate_oidc_refresh_id_token,
};
use unleash_domain::TimestampMs;

const CLIENT: &str = "client-factice";
const EXPIRATION_S: i64 = 1_760_003_600;
const TOLERANCE_S: i64 = 60;

/// Fournisseur d'identité factice : une paire de clés Ed25519 créée pour le test.
struct Emetteur(Ed25519KeyPair);

impl Emetteur {
    fn nouveau() -> Self {
        let document = Ed25519KeyPair::generate_pkcs8(&SystemRandom::new()).expect("clé de test");
        Self(Ed25519KeyPair::from_pkcs8(document.as_ref()).expect("clé de test"))
    }

    fn cle(&self, kid: &str) -> OidcPublicKey {
        OidcPublicKey::Ed25519 {
            kid: kid.to_owned(),
            x: self.0.public_key().as_ref().to_vec(),
        }
    }

    fn signer(&self, contenu: &str) -> String {
        let signature = self.0.sign(contenu.as_bytes());
        format!("{contenu}.{}", URL_SAFE_NO_PAD.encode(signature.as_ref()))
    }

    /// Jeton signé dont l'en-tête annonce la clé `cle-1`.
    fn jeton(&self, revendications: &Value) -> String {
        self.signer(&contenu(&entete("EdDSA", "cle-1"), revendications))
    }
}

fn entete(alg: &str, kid: &str) -> Value {
    json!({"alg": alg, "kid": kid})
}

fn contenu(entete: &Value, revendications: &Value) -> String {
    let segment = |valeur: &Value| URL_SAFE_NO_PAD.encode(valeur.to_string());
    format!("{}.{}", segment(entete), segment(revendications))
}

fn google() -> Value {
    json!({
        "iss": "https://accounts.google.com",
        "sub": "utilisateur-1",
        "aud": CLIENT,
        "nonce": "nonce-1",
        "exp": EXPIRATION_S,
    })
}

fn microsoft() -> Value {
    json!({
        "iss": "https://login.microsoftonline.com/locataire-1/v2.0",
        "tid": "locataire-1",
        "oid": "objet-1",
        "aud": CLIENT,
        "nonce": "nonce-1",
        "exp": EXPIRATION_S,
    })
}

/// Copie `base` en remplaçant les clés de `changements` ; `null` retire la clé.
fn avec(base: &Value, changements: &Value) -> Value {
    let mut objet = base.as_object().expect("objet").clone();
    for (cle, valeur) in changements.as_object().expect("objet") {
        if valeur.is_null() {
            objet.remove(cle);
        } else {
            objet.insert(cle.clone(), valeur.clone());
        }
    }
    Value::Object(objet)
}

/// Réglages du démon : client, `nonce` de la session et tolérance d'horloge d'une minute.
fn reglages(fournisseur: ConnectorProvider, seconde: i64) -> OidcValidationConfig {
    OidcValidationConfig {
        provider: fournisseur,
        expected_audience: CLIENT.to_owned(),
        expected_nonce: "nonce-1".to_owned(),
        expected_issuer: None,
        clock_skew_secs: TOLERANCE_S.unsigned_abs(),
        now_ms: TimestampMs::new(seconde * 1_000),
    }
}

/// Identité attendue ; sa liaison désigne pour toujours la personne reliée au compte.
fn identite(
    fournisseur: ConnectorProvider,
    emetteur: &str,
    sujet: &str,
    locataire: Option<&str>,
) -> ValidatedOidcIdentity {
    let locataire = locataire.map(str::to_owned);
    let personne = PrincipalSubjectType::User;
    let liaison =
        ProviderPrincipalBinding::new(fournisseur, emetteur, personne, sujet, locataire.clone());
    ValidatedOidcIdentity {
        binding: liaison.expect("liaison"),
        subject: sujet.to_owned(),
        tenant_id: locataire,
        issuer: emetteur.to_owned(),
        expires_at_secs: EXPIRATION_S.unsigned_abs(),
    }
}

fn valider(
    jeton: &str,
    cles: &OidcJwkSet,
    reglages: &OidcValidationConfig,
) -> Result<ValidatedOidcIdentity, ConnectorError> {
    validate_oidc_id_token(&ConnectorSecret::new(jeton), cles, reglages)
}

#[track_caller]
fn exiger_refus(cas: &str, resultat: Result<ValidatedOidcIdentity, ConnectorError>, raison: &str) {
    let refus = resultat.expect_err(cas).to_string();
    assert!(
        refus.contains(raison),
        "{cas} : attendu « {raison} », obtenu « {refus} »"
    );
}

#[test]
fn cldut_005_id_token_respecte_ses_bornes_de_temps_a_la_tolerance_pres() {
    let emetteur = Emetteur::nouveau();
    let cles = OidcJwkSet::from_keys(vec![emetteur.cle("cle-1")]);
    let debut_s = EXPIRATION_S - 3_600;
    let jeton = emetteur.jeton(&avec(&google(), &json!({"nbf": debut_s})));
    let a_la_seconde = |seconde| {
        let reglages = reglages(ConnectorProvider::GoogleDrive, seconde);
        valider(&jeton, &cles, &reglages)
    };

    let trop_tot = a_la_seconde(debut_s - TOLERANCE_S - 1);
    exiger_refus("trop tôt", trop_tot, "pas encore valide");
    a_la_seconde(debut_s - TOLERANCE_S).expect("première seconde admise");
    a_la_seconde(EXPIRATION_S + TOLERANCE_S - 1).expect("dernière seconde admise");
    let trop_tard = a_la_seconde(EXPIRATION_S + TOLERANCE_S);
    exiger_refus("trop tard", trop_tard, "id_token OIDC expiré");
}

/// Un jeton Google valable pour une autre application ne doit pas ouvrir de compte ici.
#[test]
fn cldut_005_id_token_google_doit_viser_ce_client_et_venir_de_google() {
    let emetteur = Emetteur::nouveau();
    let cles = OidcJwkSet::from_keys(vec![emetteur.cle("cle-1")]);
    let reglages = reglages(ConnectorProvider::GoogleDrive, EXPIRATION_S);
    // Au rafraîchissement seul `nonce` devient facultatif : les autres contrôles restent dus.
    let rafraichir = |jeton: &str| {
        validate_oidc_refresh_id_token(
            &ConnectorSecret::new(jeton),
            &cles,
            reglages.provider,
            CLIENT,
            None,
            reglages.clock_skew_secs,
            reglages.now_ms,
        )
    };

    let nominal = emetteur.jeton(&google());
    let attendue = identite(
        ConnectorProvider::GoogleDrive,
        "https://accounts.google.com",
        "utilisateur-1",
        None,
    );
    assert_eq!(valider(&nominal, &cles, &reglages), Ok(attendue));
    for changements in [
        json!({}),
        json!({"iss": "accounts.google.com"}),
        json!({"aud": [CLIENT]}),
        json!({"aud": [CLIENT, "autre"], "azp": CLIENT}),
    ] {
        let jeton = emetteur.jeton(&avec(&google(), &changements));
        let recue = valider(&jeton, &cles, &reglages).expect("jeton recevable");
        assert_eq!(rafraichir(&jeton), Ok(recue));
    }

    let autre_client = "'aud' non concordant";
    let azp = "'azp' requis et concordant";
    let autre_emetteur = "émetteur Google OIDC invalide";
    for (changements, raison) in [
        (json!({"aud": "autre"}), autre_client),
        (json!({"aud": ["autre"]}), autre_client),
        (json!({"aud": null}), "'aud' absent"),
        (json!({"aud": [CLIENT, "autre"]}), azp),
        (json!({"aud": [CLIENT, "autre"], "azp": "autre"}), azp),
        (json!({"iss": "https://google.example"}), autre_emetteur),
        (json!({"iss": null}), "'iss' absent"),
        (json!({"sub": null}), "'sub' absent"),
        (json!({"sub": " "}), "'sub' absent"),
        (json!({"exp": null}), "'exp' absent"),
        (json!({"exp": EXPIRATION_S - TOLERANCE_S}), "OIDC expiré"),
    ] {
        let cas = changements.to_string();
        let jeton = emetteur.jeton(&avec(&google(), &changements));
        exiger_refus(&cas, valider(&jeton, &cles, &reglages), raison);
        exiger_refus(&cas, rafraichir(&jeton), raison);
    }

    for (changements, raison) in [
        (json!({"nonce": null}), "'nonce' absent"),
        (json!({"nonce": "nonce-2"}), "'nonce' divergent"),
    ] {
        let cas = changements.to_string();
        let jeton = emetteur.jeton(&avec(&google(), &changements));
        exiger_refus(&cas, valider(&jeton, &cles, &reglages), raison);
    }

    // Un émetteur imposé par la configuration remplace ceux de Google.
    let impose = OidcValidationConfig {
        expected_issuer: Some("https://identite.example.test".to_owned()),
        ..reglages.clone()
    };
    let resultat = valider(&nominal, &cles, &impose);
    exiger_refus("émetteur imposé", resultat, autre_emetteur);
}

/// Une attente vide rendrait inutile le contrôle correspondant : elle est refusée d'emblée.
#[test]
fn cldut_005_id_token_exige_un_client_un_nonce_et_un_fournisseur_oidc() {
    let emetteur = Emetteur::nouveau();
    let cles = OidcJwkSet::from_keys(vec![emetteur.cle("cle-1")]);
    let jeton = emetteur.jeton(&google());
    let base = reglages(ConnectorProvider::GoogleDrive, EXPIRATION_S);

    let sans_client = OidcValidationConfig {
        expected_audience: " ".to_owned(),
        ..base.clone()
    };
    let sans_nonce = OidcValidationConfig {
        expected_nonce: " ".to_owned(),
        ..base.clone()
    };
    let notion = OidcValidationConfig {
        provider: ConnectorProvider::Notion,
        ..base
    };
    for (cas, reglages, raison) in [
        ("sans client", sans_client, "sont obligatoires"),
        ("sans nonce", sans_nonce, "sont obligatoires"),
        ("Notion", notion, "n'utilise pas de jeton OIDC"),
    ] {
        exiger_refus(cas, valider(&jeton, &cles, &reglages), raison);
    }
}

/// Chez Microsoft, locataire et objet identifient la personne ; `iss` doit confirmer le locataire.
#[test]
fn cldut_005_id_token_microsoft_doit_nommer_un_locataire_confirme_par_l_emetteur() {
    let emetteur = Emetteur::nouveau();
    let cles = OidcJwkSet::from_keys(vec![emetteur.cle("cle-1")]);
    let mut reglages = reglages(ConnectorProvider::OneDrive, EXPIRATION_S);
    let incoherent = "émetteur Microsoft OIDC incohérent";

    let nominal = emetteur.jeton(&microsoft());
    let attendue = identite(
        ConnectorProvider::OneDrive,
        "https://login.microsoftonline.com/locataire-1/v2.0",
        "objet-1",
        Some("locataire-1"),
    );
    assert_eq!(valider(&nominal, &cles, &reglages), Ok(attendue));

    let commun = "https://login.microsoftonline.com/common/v2.0";
    for (changements, raison) in [
        (json!({"tid": "locataire-2"}), incoherent),
        (json!({"iss": commun}), incoherent),
        (json!({"tid": null}), "'tid' absent"),
        (json!({"oid": null}), "'oid' absent"),
    ] {
        let cas = changements.to_string();
        let jeton = emetteur.jeton(&avec(&microsoft(), &changements));
        exiger_refus(&cas, valider(&jeton, &cles, &reglages), raison);
    }

    // Client réservé à une entreprise : le jeton cohérent d'une autre entreprise est refusé.
    let prive = "https://login.microsoftonline.com/locataire-prive/v2.0";
    reglages.expected_issuer = Some(prive.to_owned());
    let resultat = valider(&nominal, &cles, &reglages);
    exiger_refus("autre entreprise", resultat, incoherent);
}

#[test]
fn cldut_005_id_token_exige_la_signature_d_une_cle_publiee_par_le_fournisseur() {
    let emetteur = Emetteur::nouveau();
    let intrus = Emetteur::nouveau();
    let une_cle = OidcJwkSet::from_keys(vec![emetteur.cle("cle-1")]);
    let deux_cles = OidcJwkSet::from_keys(vec![emetteur.cle("cle-1"), intrus.cle("cle-2")]);
    let reglages = reglages(ConnectorProvider::GoogleDrive, EXPIRATION_S);
    let signer = |alg: &str, kid: &str| emetteur.signer(&contenu(&entete(alg, kid), &google()));

    let nominal = emetteur.jeton(&google());
    let sans_kid = emetteur.signer(&contenu(&json!({"alg": "EdDSA"}), &google()));
    for jeton in [&nominal, &sans_kid] {
        valider(jeton, &une_cle, &reglages).expect("signature reconnue");
    }

    // Contenu remplacé en gardant la signature d'origine.
    let (_, signature) = nominal.rsplit_once('.').expect("trois segments");
    let autre_sujet = avec(&google(), &json!({"sub": "autre"}));
    let usurpe = contenu(&entete("EdDSA", "cle-1"), &autre_sujet);
    let usurpe = format!("{usurpe}.{signature}");
    // Falsification classique : la clé publique, connue de tous, sert de secret HMAC.
    let hs256 = contenu(&entete("HS256", "cle-1"), &google());
    let secret = hmac::Key::new(hmac::HMAC_SHA256, emetteur.0.public_key().as_ref());
    let empreinte = hmac::sign(&secret, hs256.as_bytes());
    let hs256 = format!("{hs256}.{}", URL_SAFE_NO_PAD.encode(empreinte.as_ref()));

    let faux = "échec de vérification cryptographique";
    let inconnue = "aucune clé JWKS correspondante";
    let interdit = "'none' strictement interdit";
    for (cas, jeton, cles, raison) in [
        ("contenu remplacé", usurpe, &une_cle, faux),
        ("secret HMAC public", hs256, &une_cle, faux),
        ("autre clé", intrus.jeton(&google()), &une_cle, faux),
        ("clé d'un autre", signer("EdDSA", "cle-2"), &deux_cles, faux),
        ("autre algorithme", signer("RS256", "cle-1"), &une_cle, faux),
        ("kid inconnu", signer("EdDSA", "cle-9"), &une_cle, inconnue),
        ("kid absent, deux clés", sans_kid, &deux_cles, inconnue),
        (
            "sans signature",
            signer("NoNe", "cle-1"),
            &une_cle,
            interdit,
        ),
    ] {
        exiger_refus(cas, valider(&jeton, cles, &reglages), raison);
    }
}

/// Google et Microsoft signent en RS256 : exemple public de la RFC 7515, annexe A.2.
#[test]
fn cldut_005_id_token_reconnait_la_signature_rs256_de_la_rfc_7515() {
    let module = "ofgWCuLjybRlzo0tZWJjNiuSfb4p4fAkd_wWJcyQoTbji9k0l8W26mPddxHmfHQp-Vaw-4qPCJrc\
        S2mJPMEzP1Pt0Bm4d4QlL-yRT-SFd2lZS-pCgNMsD1W_YpRPEwOWvG6b32690r2jZ47soMZo9wGzjb_7OMg0\
        LOL-bSf63kpaSHSXndS5z5rexMdbBYUsLA9e-KXBdQOS-UTo7WTBEMa2R2CapHg665xsmtdVMTBQY4uDZlxv\
        b3qCo5ZwKh9kG4LT6_I5IhlJH7aGhyxXFvUK-DWNmoudF8NAco9_h9iaGNj8q2ethFkMLs91kzk2PAcDTW9g\
        b54h4FRWyuXpoQ";
    let signature = "cC4hiUPoj9Eetdgtv3hF80EGrhuB__dzERat0XF9g2VtQgr9PJbu3XOiZj5RZmh7AAuHIm4\
        Bh-0Qc_lF5YKt_O8W2Fp5jujGbds9uJdbF9CUAr7t1dnZcAcQjbKBYNX4BAynRFdiuB--f_nZLgrnbyTyWzO\
        75vRK5h6xBArLIARNPvkSjtQBMHlb1L07Qe7K0GarZRmB_eSN9383LcOLn6_dO--xi12jzDwusC-eOkHWEsq\
        tFZESc6BfI7noOPqvhJ1phCnvWh6IeYI2w9QOYEUipUTI8np6LbgGY9Fs98rqVt5AXLIhWkWywlVmtVrBp0i\
        gcN_IoypGlUPQGe77Rw";
    let cle = json!({"kty": "RSA", "kid": "rfc-7515", "n": module, "e": "AQAB"});
    let cles = OidcJwkSet::from_jwks_json(&json!({"keys": [cle]}).to_string()).expect("JWKS");
    let reglages = reglages(ConnectorProvider::GoogleDrive, 1_300_819_380);
    let verifier = |revendications: &str| {
        let entete = URL_SAFE_NO_PAD.encode(r#"{"alg":"RS256"}"#);
        let contenu = URL_SAFE_NO_PAD.encode(revendications);
        valider(&format!("{entete}.{contenu}.{signature}"), &cles, &reglages)
    };
    let exemple = "{\"iss\":\"joe\",\r\n \"exp\":1300819380,\r\n \
        \"http://example.com/is_root\":true}";

    // Signature reconnue : l'exemple n'est refusé qu'ensuite, faute de `nonce`.
    exiger_refus("exemple d'origine", verifier(exemple), "'nonce' absent");
    let modifie = verifier(&exemple.replace("joe", "eve"));
    exiger_refus("contenu modifié", modifie, "échec de vérification");
}

#[test]
fn cldut_005_id_token_mal_forme_ou_demesure_est_refuse() {
    let emetteur = Emetteur::nouveau();
    let cles = OidcJwkSet::from_keys(vec![emetteur.cle("cle-1")]);
    let reglages = reglages(ConnectorProvider::GoogleDrive, EXPIRATION_S);
    let nominal = emetteur.jeton(&google());
    let (sans_signature, _) = nominal.rsplit_once('.').expect("trois segments");
    let liste = emetteur.jeton(&json!(["pas", "un", "objet"]));

    let segments = "3 segments attendus";
    for (cas, jeton, raison) in [
        ("deux segments", sans_signature.to_owned(), segments),
        ("quatre segments", format!("{nominal}.x"), segments),
        ("65 536 octets", "a".repeat(65_536), segments),
        ("65 537 octets", "a".repeat(65_537), "taille maximale"),
        ("en-tête", "%.e30.e30".to_owned(), "en-tête JWT"),
        ("sans alg", "e30.e30.e30".to_owned(), "en-tête JSON"),
        ("signature", format!("{sans_signature}.%"), "signature JWT"),
        ("contenu", liste, "claims JSON id_token invalides"),
    ] {
        exiger_refus(cas, valider(&jeton, &cles, &reglages), raison);
    }
}

/// Une clé symétrique, anonyme, incomplète ou illisible ne devient jamais une clé de confiance.
#[test]
fn cldut_005_jwks_ne_garde_que_des_cles_asymetriques_identifiees() {
    let emetteur = Emetteur::nouveau();
    let x = URL_SAFE_NO_PAD.encode(emetteur.0.public_key().as_ref());
    let utile = json!({"kty": "OKP", "crv": "Ed25519", "kid": "cle-1", "x": x});
    let lire = |cles: &[Value]| OidcJwkSet::from_jwks_json(&json!({"keys": cles}).to_string());

    let mut cles = vec![
        json!({"kty": "oct", "kid": "cle-1", "k": x}),
        json!({"kty": "OKP", "crv": "Ed25519", "x": x}),
        json!({"kty": "OKP", "crv": "Ed25519", "kid": "cle-1"}),
        json!({"kty": "OKP", "crv": "X25519", "kid": "cle-1", "x": x}),
        json!({"kty": "EC", "crv": "P-256", "kid": "cle-1", "x": x}),
        json!({"kty": "EC", "crv": "P-384", "kid": "cle-1", "x": x, "y": x}),
        json!({"kty": "RSA", "kid": "cle-1", "e": "AQAB"}),
    ];
    let refus = lire(&cles).expect_err("aucune clé sûre");
    assert!(refus.to_string().contains("aucune clé JWKS exploitable"));
    cles.push(utile.clone());
    let retenue = OidcJwkSet::from_keys(vec![emetteur.cle("cle-1")]);
    assert_eq!(lire(&cles), Ok(retenue));

    for (cle, raison) in [
        (json!({"kty": "RSA", "n": "%", "e": "AQAB"}), "RSA 'n'"),
        (json!({"kty": "RSA", "n": "AQAB", "e": "%"}), "RSA 'e'"),
        (
            json!({"kty": "EC", "crv": "P-256", "x": "%", "y": x}),
            "EC 'x'",
        ),
        (
            json!({"kty": "EC", "crv": "P-256", "x": x, "y": "%"}),
            "EC 'y'",
        ),
        (json!({"kty": "OKP", "crv": "Ed25519", "x": "%"}), "OKP 'x'"),
    ] {
        let illisible = avec(&cle, &json!({"kid": "cle-2"}));
        let refus = lire(&[utile.clone(), illisible]).expect_err("clé illisible");
        assert!(refus.to_string().contains(raison), "{raison} : {refus}");
    }
}
