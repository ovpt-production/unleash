// SPDX-License-Identifier: Apache-2.0
//! `CLDUT-013` : attestation de l'identité opérateur transmise par l'hôte web, preuve
//! administrative et motifs de refus des gardes d'autorisation.

use serde_json::Map;
use unleash_domain::{AuthorityGeneration, CommandId, RequestId, Revision, Sequence, StreamId};
use unleash_protocol::ProtocolVersion;

use super::*;

const PREUVE_REFUSEE: &str =
    "Attestation d'identité opérateur refusée sans preuve administrative GUI valide";
const RESERVEE_GUI: &str = "Attestation d'identité opérateur réservée au client GUI";
const IDENTITE_INVALIDE: &str = "Identité opérateur Hello invalide";

fn preuve(octet: u8) -> AdminProof {
    AdminProof::from_bytes([octet; 32])
}

fn hello(
    client_kind: ClientKind,
    capacites: &[&str],
    admin_proof: Option<AdminProof>,
) -> HelloRequest {
    HelloRequest {
        protocol_version: ProtocolVersion,
        client_kind,
        client_version: String::from("0.1.0"),
        capabilities: capacites.iter().map(|c| (*c).to_owned()).collect(),
        admin_proof,
    }
}

fn pair_local() -> PeerCredentials {
    PeerCredentials {
        uid: effective_uid(),
        gid: 0,
        pid: Some(4_242),
    }
}

/// Authentifie auprès du démon dont la preuve administrative est `preuve(0xA1)`.
fn authentifier(
    inner: Arc<dyn AuthVerifierPort>,
    demande: &HelloRequest,
) -> Result<AuthenticatedSession, IpcError> {
    AdministrativeAuthVerifier {
        inner,
        expected: preuve(0xA1),
    }
    .authenticate_peer(pair_local(), demande)
}

/// Motif d'un refus d'authentification ; `None` si le pair est admis.
fn motif(resultat: Result<AuthenticatedSession, IpcError>) -> Option<String> {
    let err = resultat.err()?;
    assert_eq!(err.code, ErrorCode::AuthenticationFailed, "{}", err.message);
    Some(err.message)
}

/// Port injecté trop permissif : il accorde tout et ne contrôle aucune attestation.
struct PortPermissif;

impl AuthVerifierPort for PortPermissif {
    fn authenticate_peer(
        &self,
        peer: PeerCredentials,
        hello: &HelloRequest,
    ) -> Result<AuthenticatedSession, IpcError> {
        Ok(session(
            peer,
            hello.client_kind,
            &[
                Capability::Administer,
                Capability::QueryDaemonDiagnostic,
                Capability::QueryState,
                Capability::ManageProjects,
                Capability::ManageMissions,
                Capability::StopDaemon,
                Capability::WorkerReport,
            ],
        ))
    }
}

fn session(
    peer_creds: PeerCredentials,
    client_kind: ClientKind,
    capacites: &[Capability],
) -> AuthenticatedSession {
    AuthenticatedSession {
        peer_creds,
        client_kind,
        actor_ref: String::from("uid:test"),
        actor_id: ActorId::new("uid:test").expect("acteur de test"),
        capabilities: capacites.iter().copied().collect(),
        allowed_projects: None,
    }
}

fn commande(project_id: Option<ProjectId>) -> CommandEnvelope {
    CommandEnvelope {
        protocol_version: ProtocolVersion,
        request_id: RequestId::from_u128(1),
        command_id: CommandId::from_u128(2),
        authority_generation: AuthorityGeneration::from_u128(3),
        actor_ref: None,
        project_id,
        aggregate_id: uuid::Uuid::from_u128(4),
        expected_revision: Revision::INITIAL,
        command_type: String::from("PauseMission"),
        payload: Map::new(),
    }
}

#[test]
fn cldut_013_operateur_atteste_par_la_gui_prouvee_remplace_l_identite_du_service() {
    let atteste = authentifier(
        Arc::new(PeerUidAuthVerifier),
        &hello(
            ClientKind::Gui,
            &["autre", "unleash.operator:oidc:alice"],
            Some(preuve(0xA1)),
        ),
    )
    .expect("opérateur attesté");
    assert_eq!(atteste.actor_ref, "oidc:alice");
    assert_eq!(atteste.actor_id.as_str(), "oidc:alice");
    assert!(atteste.capabilities.contains(&Capability::Administer));

    // Sans attestation, les actions restent portées par l'uid du service.
    let service = authentifier(
        Arc::new(PeerUidAuthVerifier),
        &hello(ClientKind::Gui, &["autre"], Some(preuve(0xA1))),
    )
    .expect("GUI prouvée");
    assert_eq!(service.actor_ref, format!("uid:{}", effective_uid()));
}

#[test]
fn cldut_013_operateur_atteste_exige_la_gui_et_la_preuve_du_demon_courant() {
    let attestation = ["unleash.operator:oidc:alice"];
    let refus = |inner: Arc<dyn AuthVerifierPort>, nature, preuve_presentee| {
        motif(authentifier(
            inner,
            &hello(nature, &attestation, preuve_presentee),
        ))
    };

    for preuve_presentee in [None, Some(preuve(0xA2))] {
        assert_eq!(
            refus(
                Arc::new(PeerUidAuthVerifier),
                ClientKind::Gui,
                preuve_presentee
            )
            .as_deref(),
            Some(PREUVE_REFUSEE)
        );
    }
    for nature in [
        ClientKind::Cli,
        ClientKind::Tui,
        ClientKind::Worker,
        ClientKind::Probe,
    ] {
        assert_eq!(
            refus(Arc::new(PeerUidAuthVerifier), nature, Some(preuve(0xA1))).as_deref(),
            Some(RESERVEE_GUI),
            "{nature:?}"
        );
        // Même si le port injecté oublie ce contrôle, l'enveloppe administrative le refait.
        assert_eq!(
            refus(Arc::new(PortPermissif), nature, Some(preuve(0xA1))).as_deref(),
            Some(PREUVE_REFUSEE),
            "{nature:?}"
        );
    }
}

#[test]
fn cldut_013_identite_operateur_ambigue_ou_mal_formee_est_refusee() {
    let refus = |capacites: &[&str]| {
        motif(authentifier(
            Arc::new(PeerUidAuthVerifier),
            &hello(ClientKind::Gui, capacites, Some(preuve(0xA1))),
        ))
    };
    // Une seconde attestation, même identique, rend l'opérateur ambigu.
    for seconde in ["unleash.operator:oidc:bob", "unleash.operator:oidc:alice"] {
        assert_eq!(
            refus(&["unleash.operator:oidc:alice", seconde]).as_deref(),
            Some("Capacité opérateur dupliquée dans Hello")
        );
    }

    for (acteur, admis) in [
        (String::from("oidc:alice"), true),
        (String::from("password:admin"), true),
        (String::from("otp:0a1b2c3d"), true),
        (String::from("proxy:alice"), true),
        (String::from("aiguard:alice"), true),
        (format!("oidc:{}", "a".repeat(103)), true),
        (format!("oidc:{}", "a".repeat(104)), false),
        (String::new(), false),
        (String::from("oidc:"), false),
        (String::from("OIDC:alice"), false),
        (String::from("alice"), false),
        // Identités réservées au démon : un opérateur web ne peut pas les revendiquer.
        (String::from("uid:0"), false),
        (String::from("worker:uid:0:pid:1"), false),
        (String::from("oidc:alice bob"), false),
        (String::from("oidc:alice\u{a0}bob"), false),
        (String::from("oidc:alice\n"), false),
        (String::from("oidc:al\u{7}ice"), false),
    ] {
        assert_eq!(
            refus(&[&format!("unleash.operator:{acteur}")]).as_deref(),
            (!admis).then_some(IDENTITE_INVALIDE),
            "{acteur:?}"
        );
    }
}

#[test]
fn cldut_013_capacites_d_un_port_injecte_ne_remplacent_jamais_la_preuve() {
    let diagnostic = HashSet::from([Capability::QueryDaemonDiagnostic]);
    let ouvrier = HashSet::from([Capability::QueryDaemonDiagnostic, Capability::WorkerReport]);
    let accordees = |nature, preuve_presentee| {
        authentifier(
            Arc::new(PortPermissif),
            &hello(nature, &[], preuve_presentee),
        )
        .expect("pair local admis")
        .capabilities
    };

    for refusee in [None, Some(preuve(0xA2))] {
        for nature in [ClientKind::Cli, ClientKind::Tui, ClientKind::Gui] {
            assert_eq!(accordees(nature, refusee.clone()), diagnostic, "{nature:?}");
        }
    }
    // La preuve n'élève que les clients humains.
    for presentee in [None, Some(preuve(0xA1))] {
        assert_eq!(accordees(ClientKind::Probe, presentee.clone()), diagnostic);
        assert_eq!(accordees(ClientKind::Worker, presentee), ouvrier);
    }
    let humain = accordees(ClientKind::Gui, Some(preuve(0xA1)));
    assert!(humain.contains(&Capability::Administer));
    assert!(!humain.contains(&Capability::WorkerReport));
}

#[test]
fn cldut_013_refus_d_autorisation_distinguent_preuve_absente_et_capacite_absente() {
    let requete = QueryEnvelope {
        protocol_version: ProtocolVersion,
        request_id: RequestId::from_u128(5),
        query_type: String::from("GetStateSnapshot"),
        project_id: None,
        payload: Map::new(),
    };
    let abonnement = SubscribeEventsRequest {
        stream_id: StreamId::from_u128(6),
        after_sequence: Sequence::new(0),
        project_id: None,
        aggregate_id: None,
        batch_limit: 16,
    };
    let refus = |capacites: &[Capability]| {
        let session = session(pair_local(), ClientKind::Cli, capacites);
        [
            authorize_command(&session, &commande(None)),
            authorize_query(&session, &requete),
            authorize_subscription(&session, &abonnement),
        ]
        .map(|resultat| resultat.err().map(|err| (err.reason_code, err.message)))
    };
    let attendu =
        |message: &str| Some((Some(ReasonCode::OperationNotAuthorized), message.to_owned()));

    // Les capacités métier ne valent pas preuve administrative, et réciproquement.
    let metier = [Capability::ManageMissions, Capability::QueryState];
    assert_eq!(
        refus(&metier),
        std::array::from_fn(|_| attendu("Preuve administrative requise"))
    );
    assert_eq!(
        refus(&[Capability::Administer]),
        [
            attendu("Capacité requise absente pour 'PauseMission' (client Cli)"),
            attendu("Capacité requise absente pour la requête 'GetStateSnapshot'"),
            attendu("Capacité QueryState requise pour SubscribeEvents"),
        ]
    );
    let completes = [
        Capability::Administer,
        Capability::ManageMissions,
        Capability::QueryState,
    ];
    assert_eq!(refus(&completes), [None, None, None]);
}

#[test]
fn cldut_013_acteur_declare_dans_une_commande_est_exactement_celui_de_la_session() {
    let session = session(
        pair_local(),
        ClientKind::Cli,
        &[Capability::Administer, Capability::ManageMissions],
    );
    for (declare, admis) in [
        (None, true),
        (Some("uid:test"), true),
        (Some("uid:0"), false),
        (Some("UID:TEST"), false),
        (Some("uid:test "), false),
        (Some(""), false),
    ] {
        let mut demande = commande(None);
        demande.actor_ref = declare.map(str::to_owned);
        assert_eq!(
            authorize_command(&session, &demande)
                .err()
                .map(|err| err.code),
            (!admis).then_some(ErrorCode::AuthenticationFailed),
            "{declare:?}"
        );
    }
}

#[test]
fn cldut_013_rapport_d_ouvrier_exige_la_nature_et_la_capacite_d_un_ouvrier() {
    let mut rapport = commande(None);
    rapport.command_type = String::from("RecordClaim");
    let cas: [(ClientKind, &[Capability], bool); 3] = [
        (ClientKind::Worker, &[Capability::WorkerReport], true),
        (
            ClientKind::Worker,
            &[Capability::QueryDaemonDiagnostic],
            false,
        ),
        // La preuve administrative n'ouvre pas le canal des ouvriers.
        (
            ClientKind::Gui,
            &[Capability::Administer, Capability::WorkerReport],
            false,
        ),
    ];
    for (nature, capacites, admis) in cas {
        let motif = authorize_command(&session(pair_local(), nature, capacites), &rapport)
            .err()
            .map(|err| err.message);
        let attendu = (!admis).then(|| {
            format!("Opération réservée au canal worker authentifié pour 'RecordClaim' (client {nature:?})")
        });
        assert_eq!(motif, attendu);
    }
}

#[test]
fn cldut_013_commande_sans_projet_est_refusee_a_une_session_limitee() {
    let autorise = ProjectId::from_u128(0x10);
    let mut limitee = session(
        pair_local(),
        ClientKind::Cli,
        &[Capability::Administer, Capability::ManageMissions],
    );
    limitee.allowed_projects = Some(HashSet::from([autorise]));

    assert!(authorize_command(&limitee, &commande(Some(autorise))).is_ok());
    for hors_perimetre in [None, Some(ProjectId::from_u128(0x20))] {
        let err = authorize_command(&limitee, &commande(hors_perimetre)).unwrap_err();
        assert_eq!(err.code, ErrorCode::ScopeDenied);
        assert_eq!(err.reason_code, Some(ReasonCode::AccessDenied));
    }
}
