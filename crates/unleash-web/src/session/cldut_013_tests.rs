// SPDX-License-Identifier: Apache-2.0
//! `CLDUT-013` : durée de vie exacte des sessions web, jetons signés partagés entre réplicas,
//! rotation à la connexion et déconnexion définitive.

use std::sync::atomic::{AtomicI64, Ordering};

use super::*;

const T0: i64 = 1_770_000_000;

/// Clé fabriquée à l'exécution, jamais écrite dans le dépôt.
fn cle_de_test() -> Zeroizing<Vec<u8>> {
    let alea = generate_random_token_256().expect("aléa de test");
    Zeroizing::new(alea.as_bytes().to_vec())
}

/// Horloge Unix pilotée par le test, arrêtée sur `T0`.
fn horloge_pilotee() -> (Arc<AtomicI64>, SharedUnixClock) {
    let heure = Arc::new(AtomicI64::new(T0));
    let lue = Arc::clone(&heure);
    (heure, Arc::new(move || lue.load(Ordering::SeqCst)))
}

/// Réplica à sessions signées, sans registre partagé ; inactivité égale à la durée absolue.
fn replica(cle: &Zeroizing<Vec<u8>>, ttl_secs: u64, horloge: &SharedUnixClock) -> SessionStore {
    SessionStore::with_shared_registry(
        Duration::from_secs(ttl_secs),
        Duration::from_secs(ttl_secs),
        16,
        Some(cle.clone()),
        None,
        None,
        Arc::clone(horloge),
    )
}

/// Réplica relié au registre partagé, tel que déployé à plusieurs réplicas.
fn replica_partage(
    cle: &Zeroizing<Vec<u8>>,
    ttl_secs: u64,
    inactivite_secs: u64,
    registre: &Path,
    horloge: &SharedUnixClock,
) -> SessionStore {
    SessionStore::with_shared_registry(
        Duration::from_secs(ttl_secs),
        Duration::from_secs(inactivite_secs),
        16,
        Some(cle.clone()),
        Some(Arc::new(FileSharedSessionRegistry::new(
            registre.to_path_buf(),
        ))),
        None,
        Arc::clone(horloge),
    )
}

/// Deux réplicas neufs liés par la seule signature, puis deux autres par le registre partagé.
fn paires_de_replicas(
    cle: &Zeroizing<Vec<u8>>,
    registre: &Path,
    horloge: &SharedUnixClock,
) -> [(&'static str, SessionStore, SessionStore); 2] {
    let signe = || replica(cle, 600, horloge);
    let partage = || replica_partage(cle, 600, 300, registre, horloge);
    [
        ("signature seule", signe(), signe()),
        ("registre partagé", partage(), partage()),
    ]
}

fn ouvrir(magasin: &SessionStore, precedente: Option<&str>) -> SessionCreateOutcome {
    magasin
        .create_or_rotate_with_access_and_workspaces(
            precedente,
            String::from("oidc:alice"),
            None,
            true,
            None,
            vec![String::from("ws-rd")],
        )
        .expect("session de test")
}

/// Instant de création exact de l'unique session du magasin.
fn creation(magasin: &SessionStore) -> Instant {
    let sessions = magasin.sessions.lock().expect("sessions de test");
    let entree = sessions.values().next().expect("une session");
    entree.created_at
}

fn charge_utile() -> SignedSessionPayload {
    SignedSessionPayload {
        v: 1,
        sid: String::from("sess-test"),
        act: String::from("oidc:alice"),
        dn: None,
        ro: true,
        csrf: "c".repeat(43),
        iat: T0,
        exp: T0 + 600,
        end: None,
        ws: Vec::new(),
    }
}

/// Jeton signé sur un domaine et un corps libres, tel que le fabriquerait un tiers.
fn jeton_libre(cle: &[u8], domaine: &[u8], json: &str) -> String {
    let corps = URL_SAFE_NO_PAD.encode(json);
    let mut message = domaine.to_vec();
    message.extend_from_slice(corps.as_bytes());
    let signature = hmac::sign(&hmac::Key::new(hmac::HMAC_SHA256, cle), &message);
    format!("u1.{corps}.{}", URL_SAFE_NO_PAD.encode(signature))
}

#[test]
fn cldut_013_session_expire_a_la_duree_absolue_et_a_l_inactivite_exactes() {
    let active_apres = |ttl_secs: u64, inactivite_secs: u64, delai: Duration| {
        let magasin = SessionStore::new(
            Duration::from_secs(ttl_secs),
            Duration::from_secs(inactivite_secs),
        );
        let ouverte = ouvrir(&magasin, None).created;
        magasin
            .get_and_touch_at(&ouverte.cookie_token, creation(&magasin) + delai)
            .is_some()
    };
    let juste_avant = Duration::new(599, 999_999_999);
    let echeance = Duration::from_secs(600);

    for (ttl_secs, inactivite_secs) in [(600, 3_600), (3_600, 600)] {
        assert!(active_apres(ttl_secs, inactivite_secs, juste_avant));
        assert!(!active_apres(ttl_secs, inactivite_secs, echeance));
    }
}

#[test]
fn cldut_013_activite_repousse_l_inactivite_mais_jamais_la_duree_absolue() {
    let magasin = SessionStore::new(Duration::from_secs(100), Duration::from_secs(40));
    let ouverte = ouvrir(&magasin, None).created;
    let debut = creation(&magasin);
    // La dernière lecture revient avant l'échéance : une session expirée ne renaît pas.
    for (secondes, active) in [
        (39, true),
        (78, true),
        (99, true),
        (100, false),
        (99, false),
    ] {
        let instant = debut + Duration::from_secs(secondes);
        assert_eq!(
            magasin
                .get_and_touch_at(&ouverte.cookie_token, instant)
                .is_some(),
            active,
            "T+{secondes} s"
        );
    }
}

#[test]
fn cldut_013_jeton_signe_refuse_l_echeance_atteinte_et_les_champs_vides() {
    let cle = cle_de_test();
    let admis = |modifier: fn(&mut SignedSessionPayload), maintenant: i64| {
        let mut charge = charge_utile();
        modifier(&mut charge);
        let jeton = sign_session_payload(&cle, &charge).expect("jeton de test");
        verify_signed_session_payload(&cle, &jeton, maintenant).is_some()
    };

    assert!(admis(|_| {}, T0 + 599));
    assert!(!admis(|_| {}, T0 + 600));
    assert!(admis(|c| c.csrf.truncate(32), T0));

    let refuses: [(&str, fn(&mut SignedSessionPayload)); 6] = [
        ("version antérieure", |c| c.v = 0),
        ("version future", |c| c.v = 2),
        ("session vide", |c| c.sid.clear()),
        ("acteur vide", |c| c.act.clear()),
        ("CSRF de 31 caractères", |c| c.csrf.truncate(31)),
        ("émission postérieure à l'échéance", |c| {
            c.iat = c.exp + 1;
        }),
    ];
    for (cas, modifier) in refuses {
        assert!(!admis(modifier, T0), "{cas}");
    }
}

#[test]
fn cldut_013_jeton_signe_falsifie_ou_detourne_d_un_autre_usage_est_refuse() {
    let cle = cle_de_test();
    let domaine: &[u8] = b"unleash.web.session.v1\0";
    let json = serde_json::to_string(&charge_utile()).expect("charge utile de test");
    let lire = |jeton: &str| verify_signed_session_payload(&cle, jeton, T0);

    let valide = jeton_libre(&cle, domaine, &json);
    assert!(lire(&valide).is_some_and(|charge| charge.ro));

    // Passer de lecture seule à écriture en gardant la signature d'origine.
    let (_, signature) = valide.rsplit_once('.').expect("signature de test");
    let promu = URL_SAFE_NO_PAD.encode(json.replace("\"ro\":true", "\"ro\":false"));
    let corps = URL_SAFE_NO_PAD.encode(&json);
    let champ_inconnu = json.replacen('{', "{\"role\":\"admin\",", 1);
    for (cas, jeton) in [
        ("corps modifié", format!("u1.{promu}.{signature}")),
        ("autre clé", jeton_libre(&cle_de_test(), domaine, &json)),
        ("même clé, autre usage", jeton_libre(&cle, b"", &json)),
        ("champ inconnu", jeton_libre(&cle, domaine, &champ_inconnu)),
        ("segment ajouté", format!("{valide}.{signature}")),
        ("autre version", valide.replacen("u1.", "u2.", 1)),
        ("signature vide", format!("u1.{corps}.")),
        ("signature absente", format!("u1.{corps}")),
        ("corps vide", format!("u1..{signature}")),
        ("jeton vide", String::new()),
    ] {
        assert!(lire(&jeton).is_none(), "{cas}");
    }
}

#[test]
fn cldut_013_jeton_signe_trop_long_est_refuse_malgre_une_signature_valide() {
    let cle = cle_de_test();
    let mut charge_ok = charge_utile();
    charge_ok.dn = Some("n".repeat(2_000));
    let jeton = sign_session_payload(&cle, &charge_ok).expect("jeton de test");
    assert!(jeton.len() <= 3_072, "{} octets", jeton.len());
    assert!(verify_signed_session_payload(&cle, &jeton, T0).is_some());

    // Au-delà de 3072 octets : refusé dès la signature (M306) ET à la vérification.
    let mut charge_trop_longue = charge_utile();
    charge_trop_longue.dn = Some("n".repeat(2_200));
    assert!(sign_session_payload(&cle, &charge_trop_longue).is_err());
    let jeton_trop_long = format!("{}{}", jeton.as_str(), "a".repeat(3_100));
    assert!(verify_signed_session_payload(&cle, &jeton_trop_long, T0).is_none());
}

#[test]
fn cldut_013_session_importee_conserve_son_age_face_a_une_duree_locale_plus_courte() {
    let cle = cle_de_test();
    let (heure, horloge) = horloge_pilotee();
    let jeton = ouvrir(&replica(&cle, 600, &horloge), None)
        .created
        .cookie_token;

    heure.store(T0 + 299, Ordering::SeqCst);
    let importateur = replica(&cle, 300, &horloge);
    let import = Instant::now();
    for (delai_ms, active) in [(0, true), (999, true), (1_000, false)] {
        assert_eq!(
            importateur
                .get_and_touch_at(&jeton, import + Duration::from_millis(delai_ms))
                .is_some(),
            active,
            "import + {delai_ms} ms"
        );
    }

    heure.store(T0 + 300, Ordering::SeqCst);
    assert!(replica(&cle, 300, &horloge).get_and_touch(&jeton).is_none());
}

#[test]
fn cldut_013_session_active_ailleurs_reste_soumise_a_la_duree_du_replica_qui_la_decouvre() {
    let cle = cle_de_test();
    let (heure, horloge) = horloge_pilotee();
    let dossier = tempfile::tempdir().expect("dossier de test");
    let registre = dossier.path().join("sessions.json");
    let emetteur = replica_partage(&cle, 600, 300, &registre, &horloge);
    let jeton = ouvrir(&emetteur, None).created.cookie_token;

    for (age, admise) in [(299, true), (300, false)] {
        heure.store(T0 + age, Ordering::SeqCst);
        // L'activité vient d'être partagée : seule la durée absolue du nouveau réplica joue.
        assert!(emetteur.get_and_touch(&jeton).is_some());
        let nouveau = replica_partage(&cle, 300, 300, &registre, &horloge);
        assert_eq!(
            nouveau.get_and_touch(&jeton).is_some(),
            admise,
            "T0+{age} s"
        );
    }
}

#[test]
fn cldut_013_session_reprise_par_un_autre_replica_garde_son_acteur_et_ses_limites() {
    let cle = cle_de_test();
    let (_, horloge) = horloge_pilotee();
    let dossier = tempfile::tempdir().expect("dossier de test");
    let registre = dossier.path().join("sessions.json");

    for (mode, emetteur, second) in paires_de_replicas(&cle, &registre, &horloge) {
        let ouverte = ouvrir(&emetteur, None).created;
        // La première requête lit le jeton signé, les suivantes la mémoire du réplica.
        for (lecture, magasin) in [
            ("ouverture", &emetteur),
            ("reprise", &second),
            ("relecture", &second),
        ] {
            let vue = magasin
                .get_and_touch(&ouverte.cookie_token)
                .expect("session admise");
            assert!(vue.read_only, "{mode}, {lecture}");
            assert_eq!(vue.authorized_workspaces, ["ws-rd"], "{mode}, {lecture}");
            assert_eq!(vue.actor_label, "oidc:alice", "{mode}, {lecture}");
            assert_eq!(vue.csrf_token, ouverte.snapshot.csrf_token);
            assert_eq!(vue.session_id, ouverte.snapshot.session_id);
        }
    }
}

#[test]
fn cldut_013_inactivite_partagee_ferme_la_session_des_la_requete_sur_tous_les_replicas() {
    let cle = cle_de_test();
    let (heure, horloge) = horloge_pilotee();
    let dossier = tempfile::tempdir().expect("dossier de test");
    let registre = dossier.path().join("sessions.json");
    let nouveau_replica = || replica_partage(&cle, 600, 100, &registre, &horloge);
    let (premier, second) = (nouveau_replica(), nouveau_replica());
    let ouverte = ouvrir(&premier, None).created;

    // L'activité vue par un réplica prolonge la session chez l'autre.
    for (secondes, magasin) in [(99, &second), (198, &premier)] {
        heure.store(T0 + secondes, Ordering::SeqCst);
        assert!(
            magasin.get_and_touch(&ouverte.cookie_token).is_some(),
            "T0+{secondes} s"
        );
    }

    // Cent secondes après la dernière requête, le jeton signé ne suffit plus, même sur un
    // réplica redémarré.
    heure.store(T0 + 298, Ordering::SeqCst);
    for magasin in [second, premier, nouveau_replica()] {
        assert!(magasin.get_and_touch(&ouverte.cookie_token).is_none());
    }
    // La fermeture est inscrite jusqu'à l'échéance absolue du jeton.
    let etat = std::fs::read_to_string(&registre)
        .map(|brut| parse_shared_registry_json(&brut))
        .expect("registre écrit")
        .expect("registre lisible");
    assert_eq!(
        etat.revocations,
        HashMap::from([(ouverte.snapshot.session_id, T0 + 600)])
    );
    assert!(etat.last_activity.is_empty());
}

#[test]
fn cldut_013_registre_perdu_ne_remet_pas_l_inactivite_a_zero() {
    let cle = cle_de_test();
    let (heure, horloge) = horloge_pilotee();
    let dossier = tempfile::tempdir().expect("dossier de test");
    let ouvert_sur =
        |nom: &str| replica_partage(&cle, 600, 300, &dossier.path().join(nom), &horloge);
    let jeton = ouvrir(&ouvert_sur("perdu.json"), None).created.cookie_token;

    // Sans trace d'activité, c'est l'heure d'émission du jeton qui compte.
    for (registre, age, admise) in [("neuf-1.json", 299, true), ("neuf-2.json", 300, false)] {
        heure.store(T0 + age, Ordering::SeqCst);
        assert_eq!(
            ouvert_sur(registre).get_and_touch(&jeton).is_some(),
            admise,
            "T0+{age} s"
        );
    }
}

#[test]
fn cldut_013_replica_plein_evince_la_session_la_moins_recente_sans_la_deconnecter() {
    let cle = cle_de_test();
    let (_, horloge) = horloge_pilotee();
    let dossier = tempfile::tempdir().expect("dossier de test");
    let registre = dossier.path().join("sessions.json");

    for (mode, emetteur, mut plein) in paires_de_replicas(&cle, &registre, &horloge) {
        plein.max_sessions = 2;
        let [a, b, c] = std::array::from_fn(|_| ouvrir(&emetteur, None).created.cookie_token);
        let debut = Instant::now();
        let lire = |jeton: &str, secondes: u64| {
            plein
                .get_and_touch_at(jeton, debut + Duration::from_secs(secondes))
                .is_some()
        };
        // `a` est relue avant l'arrivée de `c` : `b` devient la moins récente.
        assert!(
            lire(&a, 0) && lire(&b, 1) && lire(&a, 2) && lire(&c, 3),
            "{mode}"
        );
        let en_memoire = |jeton: &str| {
            let sessions = plein.sessions.lock().expect("sessions de test");
            sessions.contains_key(&sha256_digest(jeton.as_bytes()))
        };
        assert!(
            en_memoire(&a) && !en_memoire(&b) && en_memoire(&c),
            "{mode}"
        );
        assert!(lire(&b, 4), "{mode} : une session évincée reste ouverte");
    }
}

#[test]
fn cldut_013_connexion_revoque_l_ancienne_session_signee_par_un_autre_replica() {
    let cle = cle_de_test();
    let (_, horloge) = horloge_pilotee();
    let ancienne = ouvrir(&replica(&cle, 600, &horloge), None).created;
    let second = replica(&cle, 600, &horloge);

    let ouverte = ouvrir(&second, Some(&ancienne.cookie_token));
    assert_eq!(
        ouverte.replaced_session_id,
        Some(ancienne.snapshot.session_id)
    );
    assert!(second.get_and_touch(&ancienne.cookie_token).is_none());
    assert!(
        second
            .get_and_touch(&ouverte.created.cookie_token)
            .is_some()
    );

    // Un cookie forgé ne désigne aucune session à révoquer.
    assert_eq!(
        ouvrir(&second, Some("u1.forge.forge")).replaced_session_id,
        None
    );
    assert!(
        second
            .get_and_touch(&ouverte.created.cookie_token)
            .is_some()
    );
}

#[test]
fn cldut_013_reconnexion_ferme_l_ancienne_session_sur_tous_les_replicas_du_registre() {
    let cle = cle_de_test();
    let (_, horloge) = horloge_pilotee();
    let dossier = tempfile::tempdir().expect("dossier de test");
    let registre = dossier.path().join("sessions.json");
    let nouveau_replica = || replica_partage(&cle, 600, 300, &registre, &horloge);
    let (premier, second) = (nouveau_replica(), nouveau_replica());

    let ancienne = ouvrir(&premier, None).created.cookie_token;
    let nouvelle = ouvrir(&second, Some(&ancienne)).created.cookie_token;
    // Le premier réplica garde l'ancienne session en mémoire, le dernier vient de démarrer.
    for magasin in [premier, second, nouveau_replica()] {
        assert!(magasin.get_and_touch(&ancienne).is_none());
        assert!(magasin.get_and_touch(&nouvelle).is_some());
    }
}

#[test]
fn cldut_013_deconnexion_retrouve_la_session_en_lecture_seule_puis_l_interdit() {
    let cle = cle_de_test();
    let (heure, horloge) = horloge_pilotee();
    let emetteur = replica(&cle, 600, &horloge);
    let voisin = replica(&cle, 600, &horloge);
    let ouverte = ouvrir(&emetteur, None).created;

    for magasin in [&emetteur, &voisin] {
        let vue = magasin
            .resolve_for_logout(&ouverte.cookie_token)
            .expect("session à déconnecter");
        assert_eq!(vue.session_id, ouverte.snapshot.session_id);
        assert_eq!(vue.actor_label, "oidc:alice");
        assert_eq!(vue.csrf_token, ouverte.snapshot.csrf_token);
        assert_eq!(vue.authorized_workspaces, ["ws-rd"]);
        assert!(vue.read_only);
        for refuse in ["", "inconnu", "u1.forge.forge"] {
            assert!(magasin.resolve_for_logout(refuse).is_none(), "{refuse}");
            assert!(magasin.revoke(refuse).is_none(), "{refuse}");
        }
    }
    // Résoudre n'importe pas la session : un refus CSRF ultérieur reste sans effet de bord.
    assert!(voisin.sessions.lock().expect("sessions de test").is_empty());

    // La signature reste valide, mais la déconnexion est définitive sur ce réplica.
    assert!(voisin.revoke(&ouverte.cookie_token).is_some());
    assert!(voisin.resolve_for_logout(&ouverte.cookie_token).is_none());
    assert!(voisin.get_and_touch(&ouverte.cookie_token).is_none());
    assert!(voisin.revoke(&ouverte.cookie_token).is_none());

    heure.store(T0 + 600, Ordering::SeqCst);
    assert!(emetteur.resolve_for_logout(&ouverte.cookie_token).is_none());
}

#[test]
fn cldut_013_registre_partage_plein_garde_les_revocations_qui_durent_le_plus() {
    let revocations = |paires: &[(&str, i64)]| -> HashMap<String, i64> {
        let dater = |&(sid, echeance): &(&str, i64)| (sid.to_owned(), T0 + echeance);
        paires.iter().map(dater).collect()
    };
    let activites = |paires: &[(&str, i64)]| -> HashMap<String, SharedActivityRecord> {
        let dater = |&(sid, derniere): &(&str, i64)| {
            let trace = SharedActivityRecord {
                last_activity_unix: T0 + derniere,
                expires_at_unix: T0 + 600,
            };
            (sid.to_owned(), trace)
        };
        paires.iter().map(dater).collect()
    };
    let mut etat = SharedSessionRegistryState {
        revocations: revocations(&[
            ("echue", 0),
            ("courte", 1),
            ("longue", 600),
            ("moyenne", 300),
        ]),
        last_activity: activites(&[
            ("ancienne", -90),
            ("suivante", -30),
            ("recente", 0),
            ("longue", 0),
        ]),
        ..SharedSessionRegistryState::default()
    };

    // Oublier une révocation rouvrirait une session déconnectée : celle dont le jeton expire le
    // plus tôt part la première.
    assert!(prune_shared_state(&mut etat, T0, 2));
    assert_eq!(
        etat.revocations,
        revocations(&[("longue", 600), ("moyenne", 300)])
    );
    assert_eq!(
        etat.last_activity,
        activites(&[("suivante", -30), ("recente", 0)])
    );
    // Plus rien à retirer : le registre n'est pas réécrit.
    assert!(!prune_shared_state(&mut etat, T0, 2));
}

#[test]
fn cldut_013_registre_partage_illisible_est_refuse_sans_oublier_les_revocations() {
    let revocations = |brut: &str| parse_shared_registry_json(brut).map(|etat| etat.revocations);
    let attendues = HashMap::from([(String::from("sess-a"), T0)]);

    assert_eq!(revocations(" \n"), Ok(HashMap::new()));
    for lisible in [
        // Format courant, puis format antérieur à l'activité partagée.
        r#"{"version":2,"revocations":{"sess-a":1770000000}}"#,
        r#"{"sess-a":1770000000}"#,
    ] {
        assert_eq!(revocations(lisible).as_ref(), Ok(&attendues), "{lisible}");
    }
    for illisible in [
        "{",
        "[]",
        r#"{"version":2,"revocations":{"sess-a":17"#,
        r#"{"version":2,"revocations":{"sess-a":"jamais"}}"#,
        r#"{"version":2,"revocations":{},"inconnu":{}}"#,
        r#"{"version":3,"revocations":{"sess-a":1770000000}}"#,
    ] {
        assert!(revocations(illisible).is_err(), "{illisible}");
    }
}
