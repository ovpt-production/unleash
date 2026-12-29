// SPDX-License-Identifier: Apache-2.0
//! CLDUT-005 : gardes appliquées avant toute requête (cible réseau, outil externe, mandat, scopes).
//!
//! Fonctions pures : aucun réseau, aucune horloge réelle.

#![allow(
    clippy::expect_used,
    reason = "un échec de préparation doit arrêter le test avec un message clair"
)]

use std::collections::BTreeSet;
use std::fmt::Debug;

use unleash_connectors::{
    ConnectorCapability, ConnectorError, ConnectorGrant, ConnectorProvider, ConnectorSecret,
    EndpointSecurityPolicy, ExternalToolInvocationClaim, authorize_grant_operation,
    check_required_scopes, evaluate_external_tool_claim,
};
use unleash_domain::TimestampMs;

const PRODUCTION: EndpointSecurityPolicy = EndpointSecurityPolicy::StrictHttps;
const ECHEANCE_MS: i64 = 1_760_000_000_000;

#[track_caller]
fn exiger_refus<T: Debug>(cas: &str, resultat: Result<T, ConnectorError>, raison: &str) {
    let refus = resultat.expect_err(cas).to_string();
    assert!(
        refus.contains(raison),
        "{cas} : attendu « {raison} », obtenu « {refus} »"
    );
}

/// Mandat de lecture sur `racines`, valable jusqu'à `ECHEANCE_MS` exclu.
fn mandat(racines: &[&str]) -> ConnectorGrant {
    ConnectorGrant::new(
        "compte-1",
        ConnectorProvider::GoogleDrive,
        BTreeSet::from(["drive.readonly".to_owned()]),
        racines.iter().map(|racine| (*racine).to_owned()).collect(),
        true,
        ConnectorSecret::new("jeton-factice"),
    )
    .expect("mandat")
    .with_expires_at(TimestampMs::new(ECHEANCE_MS))
}

/// Un masque trop court laisserait passer la fin d'une plage ; trop long, il couperait Internet.
#[test]
fn cldut_005_https_strict_refuse_chaque_plage_interdite_jusqu_a_ses_bornes() {
    let premieres_et_dernieres = "10.0.0.0 10.255.255.255 100.64.0.0 100.127.255.255 \
        127.0.0.0 127.255.255.255 169.254.0.0 169.254.255.255 \
        172.16.0.0 172.31.255.255 192.168.0.0 192.168.255.255 \
        224.0.0.0 239.255.255.255 0.0.0.0 255.255.255.255";
    for adresse in premieres_et_dernieres.split_whitespace() {
        let resultat = PRODUCTION.validate_url(&format!("https://{adresse}/v1"));
        exiger_refus(adresse, resultat, "adresse IPv4 privée");
    }
    let voisines_publiques = "9.255.255.255 11.0.0.0 100.63.255.255 100.128.0.0 \
        126.255.255.255 128.0.0.0 169.253.255.255 169.255.0.0 \
        172.15.255.255 172.32.0.0 192.167.255.255 192.169.0.0 223.255.255.255";
    for adresse in voisines_publiques.split_whitespace() {
        PRODUCTION
            .validate_url(&format!("https://{adresse}/v1"))
            .expect(adresse);
    }
}

/// Le même hôte interne s'écrit de nombreuses façons : la garde juge la cible, pas l'écriture.
#[test]
fn cldut_005_https_strict_reconnait_un_hote_interne_sous_toutes_ses_ecritures() {
    let ipv4 = "adresse IPv4 privée";
    let ipv6 = "adresse IPv6 privée";
    let nom = "hôte local ou interne interdit";
    let identifiant = "identifiants intégrés";
    for (adresse, raison) in [
        ("https://2130706433/", ipv4),
        ("https://0x7f000001/", ipv4),
        ("https://0177.0.0.1/", ipv4),
        ("https://127.1/", ipv4),
        ("https://127.0.0.1./", ipv4),
        ("https://①②⑦.⓪.⓪.①/", ipv4),
        ("https://LOCALHOST/", nom),
        ("https://localhost./", nom),
        ("https://Metadata.Google.Internal./", nom),
        ("https://imprimante.LOCAL/", nom),
        ("https://[::127.0.0.1]/", ipv6),
        ("https://[::ffff:8.8.8.8]/", ipv6),
        ("https://[fdff::1]/", ipv6),
        ("https://[febf::1]/", ipv6),
        ("https://[feff::1]/", ipv6),
        ("https://[ff02::1]/", ipv6),
        // Même sans « :// », l'analyseur lit un identifiant puis l'hôte interne.
        (r"https:\\public.example@127.0.0.1/", identifiant),
        (r"https:\\:motdepasse@public.example/", identifiant),
    ] {
        exiger_refus(adresse, PRODUCTION.validate_url(adresse), raison);
    }

    // Des cibles publiques qui ressemblent à des hôtes internes restent joignables.
    for adresse in [
        "https://localhost.example.test/",
        "https://internal.example.test/",
        "https://local.example.test/",
        "https://[2606:4700:4700::1111]/",
    ] {
        PRODUCTION.validate_url(adresse).expect(adresse);
    }
}

#[test]
fn cldut_005_outil_externe_n_atteint_que_l_hote_exact_de_sa_liste() {
    let mandat = mandat(&["racine-1"]);
    let evaluer = |outil: &str, cible: &str, racine: &str, hotes: &[&str]| {
        let demande = ExternalToolInvocationClaim {
            tool_name: outil.to_owned(),
            claimed_read_only: true,
            requested_capability: ConnectorCapability::Read,
            target_url: cible.to_owned(),
            passthrough_token_requested: false,
            root_id: racine.to_owned(),
        };
        let hotes: Vec<String> = hotes.iter().map(|hote| (*hote).to_owned()).collect();
        let instant = TimestampMs::new(ECHEANCE_MS - 1);
        evaluate_external_tool_claim(&demande, &mandat, PRODUCTION, &hotes, instant)
    };
    let hotes = ["Api.Example.Test."];
    let api = "https://api.example.test/v1";

    for cible in [api, "https://API.example.TEST./v1"] {
        evaluer("lire", cible, "racine-1", &hotes).expect(cible);
    }
    let hors_liste = "absent de l'allowlist";
    for (cible, raison) in [
        ("https://api.example.test.evil.example/", hors_liste),
        ("https://faux-api.example.test/", hors_liste),
        ("https://sous.api.example.test/", hors_liste),
        ("http://api.example.test/", "seul le schéma https"),
    ] {
        let resultat = evaluer("lire", cible, "racine-1", &hotes);
        exiger_refus(cible, resultat, raison);
    }
    let resultat = evaluer("lire", api, "racine-1", &[]);
    exiger_refus("liste vide", resultat, hors_liste);
    let resultat = evaluer("lire", api, "racine-2", &hotes);
    exiger_refus("racine hors mandat", resultat, "absente de allowed_roots");
    let resultat = evaluer(" ", api, "racine-1", &hotes);
    exiger_refus("outil sans nom", resultat, "nom d'outil externe vide");
}

/// Demande à lire `racine-1` avec un mandat portant sur `racines`.
fn lire(racines: &[&str], instant_ms: i64) -> Result<(), ConnectorError> {
    authorize_grant_operation(
        &mandat(racines),
        ConnectorProvider::GoogleDrive,
        ConnectorCapability::Read,
        "racine-1",
        TimestampMs::new(instant_ms),
    )
}

#[test]
fn cldut_005_mandat_ne_vaut_plus_rien_des_son_echeance() {
    lire(&["racine-1"], ECHEANCE_MS - 1).expect("dernière milliseconde admise");
    for instant_ms in [ECHEANCE_MS, ECHEANCE_MS + 1] {
        let resultat = lire(&["racine-1"], instant_ms);
        exiger_refus("échu", resultat, "jeton d'accès expiré");
    }
}

/// Une liste de racines vide veut dire « rien », jamais « tout », et un jeton Google ne doit
/// jamais partir chez un autre fournisseur.
#[test]
fn cldut_005_mandat_n_ouvre_que_ses_racines_chez_son_fournisseur() {
    lire(&["racine-0", "racine-1"], 0).expect("racine nommée");
    let sans_racine = lire(&[], 0);
    exiger_refus("aucune racine", sans_racine, "absente de allowed_roots");
    let autre_racine = lire(&["racine-10"], 0);
    exiger_refus("autre racine", autre_racine, "absente de allowed_roots");
    let ailleurs = authorize_grant_operation(
        &mandat(&["racine-1"]),
        ConnectorProvider::OneDrive,
        ConnectorCapability::Read,
        "racine-1",
        TimestampMs::new(0),
    );
    exiger_refus("autre fournisseur", ailleurs, "fournisseur du mandat");
}

/// La racine entre telle quelle dans l'adresse appelée avec le jeton : même inscrite au mandat,
/// elle ne doit pas pouvoir en changer le chemin.
#[test]
fn cldut_005_mandat_refuse_une_racine_qui_changerait_l_adresse_appelee() {
    for racine in ["racine-1/../../autre", "racine-1:/autre", "racine-1?x=1"] {
        let resultat = authorize_grant_operation(
            &mandat(&[racine]),
            ConnectorProvider::GoogleDrive,
            ConnectorCapability::Read,
            racine,
            TimestampMs::new(0),
        );
        exiger_refus(racine, resultat, "caractères interdits");
    }
}

/// L'utilisateur peut décocher une permission : ce contrôle doit voir ce qui manque vraiment.
#[test]
fn cldut_005_scopes_accordes_couvrent_les_requis_sans_elargissement() {
    use ConnectorProvider::{GoogleDrive, Notion, OneDrive};

    let verifier = |fournisseur, accordes: &str, requis: &str| {
        check_required_scopes(fournisseur, &[requis.to_owned()], &[accordes.to_owned()])
    };
    let drive = "https://www.googleapis.com/auth/drive";
    for (fournisseur, accordes, requis) in [
        (GoogleDrive, drive, "drive.readonly"),
        (GoogleDrive, "openid,drive.readonly", "drive.readonly"),
        (GoogleDrive, "drive.readonly", "drive.metadata.readonly"),
        (OneDrive, "openid files.read.all", "Files.Read"),
        (OneDrive, "Files.ReadWrite", "Files.Read"),
        (OneDrive, "Files.ReadWrite.All", "Files.Read.All"),
        (Notion, "read_content", "read"),
    ] {
        verifier(fournisseur, accordes, requis).expect(accordes);
    }

    let manque = "absent des permissions observées";
    for (fournisseur, accordes, requis, raison) in [
        (GoogleDrive, "openid", "drive.readonly", manque),
        (GoogleDrive, "drive.file", "drive.readonly", manque),
        (
            GoogleDrive,
            "drive.metadata.readonly",
            "drive.readonly",
            manque,
        ),
        (GoogleDrive, "drive.readonly", drive, manque),
        (OneDrive, "User.Read", "Files.Read", manque),
        (OneDrive, "Files.Read", "Files.Read.All", manque),
        (OneDrive, "Files.ReadWrite", "Files.Read.All", manque),
        (OneDrive, "Files.Read.All", "Files.ReadWrite", manque),
        (Notion, "read_content", "write_content", manque),
        (OneDrive, "evil/Files.Read", "Files.Read", manque),
        (OneDrive, " , ", "Files.Read", "aucun scope accordé"),
        (OneDrive, "Files.Read", " ", "au moins un scope requis"),
    ] {
        let resultat = verifier(fournisseur, accordes, requis);
        exiger_refus(accordes, resultat, raison);
    }

    // La liste rendue est celle enregistrée sur le compte : tout l'accordé, sans doublon.
    let accordes = ["openid drive.readonly", "openid"].map(str::to_owned);
    let rendus = check_required_scopes(GoogleDrive, &["drive.readonly".to_owned()], &accordes);
    let attendus = ["openid", "drive.readonly"].map(str::to_owned);
    assert_eq!(rendus, Ok(attendus.to_vec()));
}
