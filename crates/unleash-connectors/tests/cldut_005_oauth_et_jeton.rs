// SPDX-License-Identifier: Apache-2.0
//! CLDUT-005 : parcours `OAuth` loopback et destination du jeton d'accès.
//!
//! Chaque refus est vérifié avec sa raison : un refus obtenu pour une autre cause laisserait
//! croire que la garde visée fonctionne.

#![allow(
    clippy::expect_used,
    reason = "un échec de préparation doit arrêter le test avec un message clair"
)]

use std::collections::{BTreeMap, BTreeSet};
use std::fmt::Debug;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use sha2::{Digest, Sha256};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::task::JoinHandle;
use unleash_connectors::{
    ClientProfile, ConnectorConfig, ConnectorError, ConnectorGrant, ConnectorProvider,
    ConnectorSecret, DocumentChangesPage, DocumentConnector, DocumentListPage,
    EndpointSecurityPolicy, HttpTimeouts, ListChangesRequest, ListDocumentsRequest,
    LoopbackCallbackListener, LoopbackHost, OAuthAuthorizationCode, OAuthAuthorizationConfig,
    OAuthTokenSet, OneDriveConnector, PkceAuthorizationSession, build_authorization_url,
    exchange_authorization_code, generate_pkce_session_with_ttl, oauth_error_from_callback_url,
    refresh_access_token, verify_oauth_callback,
};
use unleash_domain::{ClockPort, TimestampMs};

const VALIDITE_MS: i64 = 60_000;
const RETOUR: &str = "http://127.0.0.1:43210/callback";
const CLIENT: &str = "client-factice";

/// Instant compté depuis l'ouverture de la session, sans horloge réelle.
const fn instant(apres_ms: i64) -> TimestampMs {
    TimestampMs::new(1_760_000_000_000 + apres_ms)
}

fn ouvrir_session(fournisseur: ConnectorProvider) -> PkceAuthorizationSession {
    generate_pkce_session_with_ttl(fournisseur, RETOUR, instant(0), VALIDITE_MS)
        .expect("session PKCE")
}

fn configuration(
    fournisseur: ConnectorProvider,
    point_de_jeton: &str,
    politique: EndpointSecurityPolicy,
) -> OAuthAuthorizationConfig {
    OAuthAuthorizationConfig {
        provider: fournisseur,
        client_profile: ClientProfile::OvptOfficial,
        client_id: CLIENT.to_owned(),
        public_client_credential: None,
        authorization_endpoint: "https://comptes.example.test/auth?prompt=consent".to_owned(),
        token_endpoint: point_de_jeton.to_owned(),
        redirect_uri: RETOUR.to_owned(),
        scopes: vec!["openid".to_owned(), "drive.readonly".to_owned()],
        security_policy: politique,
        timeouts: HttpTimeouts::default(),
    }
}

fn configuration_production(fournisseur: ConnectorProvider) -> OAuthAuthorizationConfig {
    configuration(
        fournisseur,
        "https://jetons.example.test/token",
        EndpointSecurityPolicy::StrictHttps,
    )
}

fn configuration_locale(point_de_jeton: &str) -> OAuthAuthorizationConfig {
    configuration(
        ConnectorProvider::GoogleDrive,
        point_de_jeton,
        EndpointSecurityPolicy::LoopbackHttpForTest,
    )
}

#[track_caller]
fn exiger_refus<T: Debug>(cas: &str, resultat: Result<T, ConnectorError>, raison: &str) {
    let refus = resultat.expect_err(cas).to_string();
    assert!(
        refus.contains(raison),
        "{cas} : attendu « {raison} », obtenu « {refus} »"
    );
}

/// Serveur HTTP local qui garde chaque requête reçue et répond toujours la même chose.
struct Temoin {
    port: u16,
    requetes: Arc<Mutex<Vec<String>>>,
    tache: JoinHandle<()>,
}

impl Temoin {
    async fn demarrer(statut: &'static str, corps: &'static str) -> Self {
        let ecoute = TcpListener::bind("127.0.0.1:0").await.expect("port libre");
        let port = ecoute.local_addr().expect("adresse locale").port();
        let requetes = Arc::new(Mutex::new(Vec::new()));
        let journal = Arc::clone(&requetes);
        let tache = tokio::spawn(async move {
            while let Ok((mut flux, _)) = ecoute.accept().await {
                let requete = lire_requete(&mut flux).await;
                journal.lock().expect("journal").push(requete);
                let taille = corps.len();
                let reponse = format!(
                    "HTTP/1.1 {statut}\r\nContent-Length: {taille}\r\nConnection: close\r\n\r\n{corps}"
                );
                let _ = flux.write_all(reponse.as_bytes()).await;
                let _ = flux.shutdown().await;
            }
        });
        Self {
            port,
            requetes,
            tache,
        }
    }

    fn adresse(&self, chemin: &str) -> String {
        format!("http://127.0.0.1:{}{chemin}", self.port)
    }

    fn recues(&self) -> Vec<String> {
        self.requetes.lock().expect("journal").clone()
    }

    /// Champs du dernier formulaire reçu.
    fn dernier_formulaire(&self) -> BTreeMap<String, String> {
        let requete = self.recues().pop().expect("une requête reçue");
        let (_, corps) = requete.split_once("\r\n\r\n").expect("requête complète");
        url::form_urlencoded::parse(corps.as_bytes())
            .into_owned()
            .collect()
    }
}

impl Drop for Temoin {
    fn drop(&mut self) {
        self.tache.abort();
    }
}

async fn lire_requete(flux: &mut TcpStream) -> String {
    let mut octets = Vec::new();
    let mut tampon = [0_u8; 2048];
    loop {
        let lus = flux.read(&mut tampon).await.unwrap_or(0);
        octets.extend_from_slice(tampon.get(..lus).unwrap_or_default());
        let texte = String::from_utf8_lossy(&octets).into_owned();
        if lus == 0 || est_complete(&texte) {
            return texte;
        }
    }
}

fn est_complete(texte: &str) -> bool {
    let Some((entetes, corps)) = texte.split_once("\r\n\r\n") else {
        return false;
    };
    let taille = entetes
        .lines()
        .filter_map(|ligne| ligne.split_once(':'))
        .find(|(nom, _)| nom.eq_ignore_ascii_case("content-length"))
        .and_then(|(_, valeur)| valeur.trim().parse::<usize>().ok());
    corps.len() >= taille.unwrap_or(0)
}

fn champs(paires: &[(&str, &str)]) -> BTreeMap<String, String> {
    paires
        .iter()
        .map(|(cle, valeur)| ((*cle).to_owned(), (*valeur).to_owned()))
        .collect()
}

// --- Retour du navigateur ---------------------------------------------------------------------

/// Un autre port ou un autre chemin appartient à un autre programme local.
#[test]
fn cldut_005_retour_oauth_refuse_toute_adresse_autre_que_celle_de_la_session() {
    let mut session = ouvrir_session(ConnectorProvider::GoogleDrive);
    let requete = format!("code=code-legitime&state={}", session.state());
    let ailleurs = "hors redirect_uri attendu";
    let non_locale = "doit utiliser l'IP littérale";

    for (adresse, raison) in [
        ("http://127.0.0.1:43211/callback", ailleurs),
        ("http://[::1]:43210/callback", ailleurs),
        ("http://127.0.0.1:43210/callback/suite", ailleurs),
        ("http://127.0.0.1:43210/call", ailleurs),
        ("https://127.0.0.1:43210/callback", "exige le schéma http"),
        ("http://localhost:43210/callback", non_locale),
        ("http://evil.example:43210/callback", non_locale),
    ] {
        let retour = format!("{adresse}?{requete}");
        let resultat = verify_oauth_callback(&mut session, &retour, instant(1));
        exiger_refus(adresse, resultat, raison);
        assert!(!session.is_consumed(), "{adresse} ferme la tentative");
    }

    let retour = format!("{RETOUR}?{requete}");
    let code = verify_oauth_callback(&mut session, &retour, instant(1))
        .expect("le retour légitime reste accepté");
    assert_eq!(code.expose_secret(), "code-legitime");
}

/// `state` lie le retour à la tentative ouverte par cet utilisateur (anti-CSRF).
#[test]
fn cldut_005_retour_oauth_refuse_state_ou_code_douteux_sans_fermer_la_tentative() {
    let mut session = ouvrir_session(ConnectorProvider::OneDrive);
    let bon = session.state().to_owned();
    let autre_tentative = ouvrir_session(ConnectorProvider::OneDrive);
    let sans_code = "code d'autorisation absent ou invalide";

    for (requete, raison) in [
        ("code=c", "state absent du callback"),
        ("code=c&state=", "state divergent"),
        ("code=c&state=<autre>", "state divergent"),
        ("code=c&state=<bon>A", "state divergent"),
        ("code=c&state=<bon>&state=<autre>", "'state' dupliqué"),
        ("code=c&code=d&state=<bon>", "'code' dupliqué"),
        ("error=a&error=b&state=<bon>", "'error' dupliqué"),
        ("state=<bon>", sans_code),
        ("code=%20&state=<bon>", sans_code),
        ("code=c%0D%0AHost%3Ax&state=<bon>", sans_code),
    ] {
        let retour = format!("{RETOUR}?{requete}")
            .replace("<bon>", &bon)
            .replace("<autre>", autre_tentative.state());
        let resultat = verify_oauth_callback(&mut session, &retour, instant(1));
        exiger_refus(requete, resultat, raison);
        assert!(!session.is_consumed(), "{requete} ferme la tentative");
    }

    let retour = format!("{RETOUR}?code=c&state={bon}");
    verify_oauth_callback(&mut session, &retour, instant(1))
        .expect("le retour légitime reste accepté");
}

#[test]
fn cldut_005_retour_oauth_expire_exactement_a_l_echeance() {
    let mut session = ouvrir_session(ConnectorProvider::GoogleDrive);
    let retour = format!("{RETOUR}?code=c&state={}", session.state());

    for apres_ms in [VALIDITE_MS, VALIDITE_MS + 1] {
        let resultat = verify_oauth_callback(&mut session, &retour, instant(apres_ms));
        exiger_refus("échéance passée", resultat, "tentative OAuth expirée");
    }
    verify_oauth_callback(&mut session, &retour, instant(VALIDITE_MS - 1))
        .expect("la dernière milliseconde est admise");
}

/// Un refus du fournisseur est définitif, mais une page tierce ne peut pas le simuler.
#[test]
fn cldut_005_refus_du_fournisseur_ferme_la_tentative_seulement_avec_le_bon_state() {
    let mut session = ouvrir_session(ConnectorProvider::GoogleDrive);
    let bon = session.state().to_owned();

    let forge = format!("{RETOUR}?error=access_denied&state=devine");
    let resultat = verify_oauth_callback(&mut session, &forge, instant(1));
    exiger_refus("refus simulé", resultat, "state divergent");
    assert!(!session.is_consumed(), "une page tierce n'annule rien");

    let refus = format!("{RETOUR}?error=access_denied&code=c&state={bon}");
    let resultat = verify_oauth_callback(&mut session, &refus, instant(1));
    exiger_refus(
        "refus réel",
        resultat,
        "refusée par le fournisseur (access_denied)",
    );

    let tardif = format!("{RETOUR}?code=c&state={bon}");
    let resultat = verify_oauth_callback(&mut session, &tardif, instant(2));
    exiger_refus("code après refus", resultat, "déjà consommée");
}

/// Ce motif est enregistré dans l'état du compte : un texte libre ne doit pas y entrer.
#[test]
fn cldut_005_motif_d_erreur_du_navigateur_reste_un_code_court() {
    let generique = "oauth_callback_error";
    let (limite, au_dela) = ("a".repeat(64), "a".repeat(65));
    for (valeur, attendu) in [
        ("access_denied", "access_denied"),
        ("Access_Denied", "access_denied"),
        ("login-required.2", "login-required.2"),
        (limite.as_str(), limite.as_str()),
        (au_dela.as_str(), generique),
        ("", generique),
        ("appelez%20le%20support", generique),
        ("%3Cb%3E", generique),
        ("x%0Ay", generique),
    ] {
        let motif = oauth_error_from_callback_url(&format!("{RETOUR}?error={valeur}&state=s"));
        assert_eq!(motif.as_deref(), Some(attendu), "{valeur}");
    }
    let sans_erreur = oauth_error_from_callback_url(&format!("{RETOUR}?code=c&state=s"));
    assert_eq!(sans_erreur, None);
}

// --- Écouteur local ---------------------------------------------------------------------------

const BON_RETOUR: &str = "GET /callback?code=c&state=etat-bon";
const FAUX_RETOUR: &str = "GET /callback?code=c&state=etat-faux";

/// Ouvre l'écouteur sur un port libre ; `etat-bon` est le seul `state` attendu.
async fn ecouter() -> (u16, JoinHandle<Result<String, ConnectorError>>) {
    let ecouteur = LoopbackCallbackListener::bind(LoopbackHost::Ipv4Localhost, "/callback")
        .await
        .expect("écouteur local");
    let port = ecouteur.port();
    let attente = tokio::spawn(async move {
        ecouteur
            .await_verified_callback("etat-bon", Duration::from_secs(20))
            .await
    });
    (port, attente)
}

/// Envoie des octets bruts et rend le code de statut reçu.
async fn frapper(port: u16, requete: &str) -> String {
    let mut flux = TcpStream::connect(("127.0.0.1", port))
        .await
        .expect("connexion locale");
    flux.write_all(requete.as_bytes()).await.expect("envoi");
    let mut reponse = String::new();
    flux.read_to_string(&mut reponse).await.expect("réponse");
    let statut = reponse.split_whitespace().nth(1);
    statut.unwrap_or_default().to_owned()
}

async fn demander(port: u16, ligne: &str) -> String {
    frapper(port, &format!("{ligne} HTTP/1.1\r\n\r\n")).await
}

/// Tout programme local peut frapper à ce port : seul le bon retour doit passer.
#[tokio::test]
async fn cldut_005_ecouteur_ecarte_le_bruit_et_ne_livre_que_le_retour_attendu() {
    let (port, attente) = ecouter().await;
    let preconnexion = TcpStream::connect(("127.0.0.1", port)).await;
    drop(preconnexion.expect("connexion refermée sans rien envoyer"));

    for (ligne, statut) in [
        ("POST /callback?code=c&state=etat-bon", "404"),
        ("GET /callback-bis?code=c&state=etat-bon", "404"),
        ("GET /callback", "400"),
        ("GET /callback?code=c", "400"),
        ("GET /callback?state=etat-bon&state=etat-faux", "400"),
        ("GET /callback?state=etat-faux&state=etat-bon", "400"),
    ] {
        assert_eq!(demander(port, ligne).await, statut, "{ligne}");
    }
    // Les en-têtes sont plafonnés : 16 384 octets passent, un octet de plus non.
    let debut = format!("{BON_RETOUR} HTTP/1.1\r\nX: ");
    let au_dela = format!("{debut:x<16385}");
    assert_eq!(frapper(port, &au_dela).await, "431");
    let au_plafond = format!("{debut:x<16380}\r\n\r\n");
    assert_eq!(frapper(port, &au_plafond).await, "200");
    let livre = attente.await.expect("tâche").expect("retour livré");
    assert_eq!(
        livre,
        format!("http://127.0.0.1:{port}/callback?code=c&state=etat-bon")
    );
}

/// Deviner `state` est borné : 31 essais sont tolérés, le 32e ferme la tentative.
#[tokio::test]
async fn cldut_005_ecouteur_ferme_la_tentative_au_trente_deuxieme_state_faux() {
    let (port, attente) = ecouter().await;
    for essai in 1..=31 {
        assert_eq!(demander(port, FAUX_RETOUR).await, "400", "essai {essai}");
    }
    assert_eq!(demander(port, BON_RETOUR).await, "200");
    attente
        .await
        .expect("tâche")
        .expect("retour légitime livré");

    let (port, attente) = ecouter().await;
    for essai in 1..=32 {
        assert_eq!(demander(port, FAUX_RETOUR).await, "400", "essai {essai}");
    }
    let resultat = attente.await.expect("tâche");
    exiger_refus("32 essais", resultat, "trop de requêtes callback");
}

// --- URL d'autorisation -----------------------------------------------------------------------

#[test]
fn cldut_005_url_d_autorisation_porte_exactement_les_valeurs_de_la_session() {
    for (fournisseur, hors_ligne) in [
        (ConnectorProvider::GoogleDrive, Some("offline")),
        (ConnectorProvider::OneDrive, None),
    ] {
        let session = ouvrir_session(fournisseur);
        let adresse = build_authorization_url(&configuration_production(fournisseur), &session)
            .expect("URL d'autorisation");
        assert_eq!(adresse.host_str(), Some("comptes.example.test"));

        // L'égalité stricte prouve aussi que `code_verifier` n'est jamais confié au navigateur.
        let mut attendus = champs(&[
            ("prompt", "consent"),
            ("response_type", "code"),
            ("client_id", CLIENT),
            ("redirect_uri", RETOUR),
            ("scope", "openid drive.readonly"),
            ("state", session.state()),
            ("nonce", session.nonce()),
            ("code_challenge", session.code_challenge()),
            ("code_challenge_method", "S256"),
        ]);
        attendus.extend(hors_ligne.map(|valeur| ("access_type".to_owned(), valeur.to_owned())));
        assert_eq!(
            adresse.query_pairs().count(),
            attendus.len(),
            "sans doublon"
        );
        let observes: BTreeMap<String, String> = adresse.query_pairs().into_owned().collect();
        assert_eq!(observes, attendus, "{fournisseur}");
    }
}

#[test]
fn cldut_005_url_d_autorisation_refuse_une_configuration_incoherente_ou_detournee() {
    #[track_caller]
    fn refuser(raison: &str, alterer: impl FnOnce(&mut OAuthAuthorizationConfig)) {
        let mut config = configuration_production(ConnectorProvider::GoogleDrive);
        alterer(&mut config);
        let session = ouvrir_session(ConnectorProvider::GoogleDrive);
        exiger_refus(raison, build_authorization_url(&config, &session), raison);
    }

    refuser("fournisseur OAuth incohérent", |config| {
        config.provider = ConnectorProvider::OneDrive;
    });
    refuser("client_id OAuth obligatoire", |config| {
        config.client_id = String::from(" ");
    });
    refuser("au moins un scope", |config| config.scopes.clear());
    refuser("au moins un scope", |config| {
        config.scopes.push(String::from(" "));
    });
    refuser("différent de celui de la session", |config| {
        config.redirect_uri = String::from("http://127.0.0.1:43211/callback");
    });
    for (cible, raison) in [
        ("http://comptes.example.test/", "seul le schéma https"),
        ("https://10.0.0.8/", "adresse IPv4 privée"),
        ("https://comptes.example.test@evil.example/", "'@' interdit"),
    ] {
        refuser(raison, |config| {
            config.authorization_endpoint = String::from(cible);
        });
    }
}

// --- Échange et rafraîchissement --------------------------------------------------------------

const ACCES: &str = r#"{"access_token":"acces-factice","expires_in":3600,"scope":"openid"}"#;

/// Variantes de `bonne` avec lesquelles aucun secret ne doit partir, et la raison du refus.
fn configurations_refusees(
    bonne: &OAuthAuthorizationConfig,
) -> [(OAuthAuthorizationConfig, &'static str); 2] {
    let sans_client = OAuthAuthorizationConfig {
        client_id: " ".to_owned(),
        ..bonne.clone()
    };
    let hors_politique = OAuthAuthorizationConfig {
        token_endpoint: "http://192.0.2.10:8080/token".to_owned(),
        ..bonne.clone()
    };
    [
        (sans_client, "client_id OAuth obligatoire"),
        (hors_politique, "n'autorise que 127.0.0.1"),
    ]
}

/// Le code et le vérificateur PKCE valent un compte : rien ne part tant qu'une garde refuse.
#[tokio::test]
async fn cldut_005_echange_n_envoie_rien_sans_retour_verifie_ni_hors_delai_ou_politique() {
    let jetons = Temoin::demarrer("200 OK", ACCES).await;
    let config = configuration_locale(&jetons.adresse("/token"));
    let mut session = ouvrir_session(ConnectorProvider::GoogleDrive);

    let invente = OAuthAuthorizationCode::new("code-invente");
    let resultat = exchange_authorization_code(&config, &mut session, &invente, instant(1)).await;
    exiger_refus("sans retour", resultat, "session PKCE non validée");

    let retour = format!("{RETOUR}?code=c&state={}", session.state());
    let code = verify_oauth_callback(&mut session, &retour, instant(1)).expect("retour vérifié");
    let retour_distant = OAuthAuthorizationConfig {
        redirect_uri: "https://evil.example/callback".to_owned(),
        ..config.clone()
    };
    let retour_distant = (retour_distant, "exige le schéma http");
    for (refusee, raison) in configurations_refusees(&config)
        .into_iter()
        .chain([retour_distant])
    {
        let resultat = exchange_authorization_code(&refusee, &mut session, &code, instant(1)).await;
        exiger_refus(raison, resultat, raison);
    }
    let echeance = instant(VALIDITE_MS);
    let resultat = exchange_authorization_code(&config, &mut session, &code, echeance).await;
    exiger_refus("hors délai", resultat, "expirée avant l'échange");

    assert_eq!(jetons.recues(), Vec::<String>::new());
    assert!(
        !session.is_exchanged(),
        "un refus local ne brûle pas le code"
    );
}

#[tokio::test]
async fn cldut_005_echange_envoie_une_seule_fois_le_code_avec_le_verificateur_du_defi() {
    let jetons = Temoin::demarrer("200 OK", ACCES).await;
    let mut config = configuration_locale(&jetons.adresse("/token"));
    config.public_client_credential = Some(ConnectorSecret::new("identifiant-public"));
    let mut session = ouvrir_session(ConnectorProvider::GoogleDrive);
    let retour = format!("{RETOUR}?code=code-legitime&state={}", session.state());
    let code = verify_oauth_callback(&mut session, &retour, instant(1)).expect("retour vérifié");

    let fin = instant(VALIDITE_MS - 1);
    let obtenus = exchange_authorization_code(&config, &mut session, &code, fin)
        .await
        .expect("échange à la dernière milliseconde");
    assert_eq!(obtenus.access_token.expose_secret(), "acces-factice");
    assert_eq!(obtenus.expires_in_secs, Some(3_600));
    assert_eq!(obtenus.scope.as_deref(), Some("openid"));

    let verificateur = session.code_verifier().expose_secret();
    let attendus = champs(&[
        ("grant_type", "authorization_code"),
        ("code", "code-legitime"),
        ("redirect_uri", RETOUR),
        ("client_id", CLIENT),
        ("code_verifier", verificateur),
        ("client_secret", "identifiant-public"),
    ]);
    assert_eq!(jetons.dernier_formulaire(), attendus);
    let defi = URL_SAFE_NO_PAD.encode(Sha256::digest(verificateur));
    assert_eq!(defi, session.code_challenge());

    let resultat = exchange_authorization_code(&config, &mut session, &code, fin).await;
    exiger_refus("rejeu", resultat, "déjà échangée");
    assert_eq!(jetons.recues().len(), 1);
}

/// Après une panne, impossible de savoir si le code a servi : il ne repart jamais.
#[tokio::test]
async fn cldut_005_echange_interrompu_par_une_panne_n_est_pas_rejoue() {
    let jetons = Temoin::demarrer("503 Service Unavailable", "{}").await;
    let config = configuration_locale(&jetons.adresse("/token"));
    let mut session = ouvrir_session(ConnectorProvider::GoogleDrive);
    let retour = format!("{RETOUR}?code=c&state={}", session.state());
    let code = verify_oauth_callback(&mut session, &retour, instant(1)).expect("retour vérifié");

    for raison in ["indisponibilité serveur fournisseur", "déjà échangée"] {
        let resultat = exchange_authorization_code(&config, &mut session, &code, instant(1)).await;
        exiger_refus(raison, resultat, raison);
    }
    assert_eq!(jetons.recues().len(), 1);
}

#[tokio::test]
async fn cldut_005_rafraichissement_n_envoie_que_les_champs_prevus() {
    let jetons = Temoin::demarrer("200 OK", ACCES).await;
    let mut config = configuration_locale(&jetons.adresse("/token"));
    let renouvellement = ConnectorSecret::new("renouvellement-factice");

    let blanc = ConnectorSecret::new("  ");
    let resultat = refresh_access_token(&config, &blanc, None, instant(0)).await;
    exiger_refus("jeton blanc", resultat, "refresh_token absent ou vide");
    for (refusee, raison) in configurations_refusees(&config) {
        let resultat = refresh_access_token(&refusee, &renouvellement, None, instant(0)).await;
        exiger_refus(raison, resultat, raison);
    }
    assert_eq!(jetons.recues(), Vec::<String>::new());

    // Un scope blanc ne devient pas une demande de scope vide.
    refresh_access_token(&config, &renouvellement, Some(" "), instant(0))
        .await
        .expect("rafraîchissement simple");
    let mut attendus = champs(&[
        ("grant_type", "refresh_token"),
        ("refresh_token", "renouvellement-factice"),
        ("client_id", CLIENT),
    ]);
    assert_eq!(jetons.dernier_formulaire(), attendus);

    config.public_client_credential = Some(ConnectorSecret::new("identifiant-public"));
    refresh_access_token(&config, &renouvellement, Some("openid"), instant(0))
        .await
        .expect("rafraîchissement complet");
    attendus.extend(champs(&[
        ("client_secret", "identifiant-public"),
        ("scope", "openid"),
    ]));
    assert_eq!(jetons.dernier_formulaire(), attendus);
}

#[tokio::test]
async fn cldut_005_reponse_de_jeton_inexploitable_est_refusee_et_ses_champs_blancs_ignores() {
    async fn rafraichir(
        statut: &'static str,
        corps: &'static str,
    ) -> Result<OAuthTokenSet, ConnectorError> {
        let jetons = Temoin::demarrer(statut, corps).await;
        let config = configuration_locale(&jetons.adresse("/token"));
        let renouvellement = ConnectorSecret::new("renouvellement-factice");
        refresh_access_token(&config, &renouvellement, None, instant(0)).await
    }

    for (statut, corps, raison) in [
        ("200 OK", r#"{"access_token":" "}"#, "sans access_token"),
        ("200 OK", r#"{"scope":"openid"}"#, "JSON invalide"),
        ("200 OK", "<html></html>", "JSON invalide"),
        ("400 Bad Request", "{}", "échange OAuth rejeté"),
    ] {
        exiger_refus(corps, rafraichir(statut, corps).await, raison);
    }

    // Un `refresh_token` blanc écraserait celui du coffre : il doit valoir « absent ».
    let corps = r#"{"access_token":"a","refresh_token":" ","id_token":"","token_type":""}"#;
    let obtenus = rafraichir("200 OK", corps).await.expect("réponse minimale");
    assert!(obtenus.refresh_token.is_none());
    assert!(obtenus.id_token.is_none());
    assert_eq!(obtenus.token_type, "Bearer");
}

// --- Destination du jeton d'accès -------------------------------------------------------------

#[derive(Debug)]
struct HorlogeFixe;

impl ClockPort for HorlogeFixe {
    fn now_ms(&self) -> TimestampMs {
        instant(0)
    }
}

/// Compte `OneDrive` lisant `racine-1` sur un serveur local, sous `/v1.0`.
struct CompteOneDrive {
    api: Temoin,
    connecteur: OneDriveConnector,
    mandat: ConnectorGrant,
}

impl CompteOneDrive {
    async fn ouvrir() -> Self {
        let api = Temoin::demarrer("200 OK", r#"{"value":[]}"#).await;
        let reglages =
            ConnectorConfig::for_loopback_test(api.adresse("/v1.0"), Arc::new(HorlogeFixe));
        let mandat = ConnectorGrant::new(
            "compte-1",
            ConnectorProvider::OneDrive,
            BTreeSet::from(["Files.Read".to_owned()]),
            BTreeSet::from(["racine-1".to_owned()]),
            true,
            ConnectorSecret::new("jeton-factice"),
        );
        Self {
            api,
            connecteur: OneDriveConnector::new(reglages).expect("connecteur local"),
            mandat: mandat.expect("mandat"),
        }
    }

    async fn changements(&self, curseur: &str) -> Result<DocumentChangesPage, ConnectorError> {
        let demande = ListChangesRequest {
            root_id: "racine-1".to_owned(),
            container_id: None,
            cursor: Some(curseur.to_owned()),
            page_size: 10,
        };
        self.connecteur.list_changes(&self.mandat, demande).await
    }

    async fn liste(&self, curseur: &str) -> Result<DocumentListPage, ConnectorError> {
        let demande = ListDocumentsRequest {
            root_id: "racine-1".to_owned(),
            container_id: None,
            cursor: Some(curseur.to_owned()),
            page_size: 10,
            query: None,
        };
        self.connecteur.list_documents(&self.mandat, demande).await
    }
}

/// `nextLink` et `deltaLink` viennent d'une réponse : suivre une autre origine livrerait le jeton.
#[tokio::test]
async fn cldut_005_curseur_onedrive_n_emmene_jamais_le_jeton_hors_de_l_api_configuree() {
    let compte = CompteOneDrive::ouvrir().await;
    let voisin = Temoin::demarrer("200 OK", "{}").await;

    let hors_api = "hors origine ou préfixe API";
    for (modele, raison) in [
        ("http://127.0.0.1:<voisin>/v1.0/delta", hors_api),
        ("http://[::1]:<api>/v1.0/delta", hors_api),
        ("https://127.0.0.1:<api>/v1.0/delta", hors_api),
        ("http://127.0.0.1:<api>/v1.0-interne/delta", hors_api),
        ("http://127.0.0.1:<api>/v1.0/%2e%2e/interne", hors_api),
        ("http://evil.example:80/v1.0", "port explicite obligatoire"),
        ("http://evil.example:<api>/v1.0", "n'autorise que 127.0.0.1"),
        ("http://127.0.0.1:<api>@evil.example/", "'@' interdit"),
    ] {
        let curseur = modele
            .replace("<api>", &compte.api.port.to_string())
            .replace("<voisin>", &voisin.port.to_string());
        exiger_refus(modele, compte.changements(&curseur).await, raison);
        exiger_refus(modele, compte.liste(&curseur).await, raison);
    }
    assert_eq!(compte.api.recues(), Vec::<String>::new());
    assert_eq!(voisin.recues(), Vec::<String>::new());
}

/// Un lien de suite de l'API est suivi tel quel ; tout autre curseur n'est qu'un paramètre.
#[tokio::test]
async fn cldut_005_curseur_onedrive_legitime_est_suivi_et_curseur_opaque_reste_un_parametre() {
    let compte = CompteOneDrive::ouvrir().await;
    let racine = "/v1.0/me/drive/items/racine-1";
    let exiger_appel = |cible: &str| {
        let recue = compte.api.recues().pop().expect("requête reçue par l'API");
        let premiere_ligne = format!("GET {racine}/{cible} HTTP/1.1\r\n");
        assert!(recue.starts_with(&premiere_ligne), "{cible} : {recue}");
        assert!(recue.contains("Bearer jeton-factice"), "{cible} : {recue}");
    };

    let lien = compte.api.adresse(&format!("{racine}/delta?token=suite"));
    compte.changements(&lien).await.expect("lien delta");
    exiger_appel("delta?token=suite");
    let lien = compte.api.adresse(&format!("{racine}/children?page=2"));
    compte.liste(&lien).await.expect("lien de liste");
    exiger_appel("children?page=2");

    let opaque = "HTTP://evil.example/";
    let encode = "HTTP%3A%2F%2Fevil.example%2F";
    compte.changements(opaque).await.expect("curseur delta");
    exiger_appel(&format!("delta?token={encode}"));
    compte.liste(opaque).await.expect("curseur de liste");
    exiger_appel(&format!("children?%24skiptoken={encode}"));
}
