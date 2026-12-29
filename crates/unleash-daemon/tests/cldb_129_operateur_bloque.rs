// SPDX-License-Identifier: Apache-2.0
//! AC-F017-009 (R7), REQ-SEC-009 : un opérateur suspendu ou révoqué n'engage plus aucune commande,
//! et l'opérateur local, propriétaire du daemon, garde toujours une issue.
//!
//! Daemon réel et commandes IPC réelles ; seules les actions en attente sont semées dans la base.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use std::os::unix::fs::PermissionsExt;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use serde_json::{Map, Value, json};
use tempfile::TempDir;
use unleash_client::{ClientConfig, ClientError, UnleashClient};
use unleash_daemon::{DaemonConfig, DaemonHandle, DaemonStartOutcome, UnleashDaemon};
use unleash_domain::{ActionId, CommandId, ProjectId, RequestId, Revision, Sha256Digest};
use unleash_protocol::{
    ClientKind, CommandEnvelope, CommandReceipt, ProtocolVersion, QueryEnvelope,
};
use unleash_store::{StoreConfig, UnleashStore, WriteCriticality};
use uuid::Uuid;

const PROJET_A: ProjectId = ProjectId::from_u128(0xc129_000a);
const PROJET_B: ProjectId = ProjectId::from_u128(0xc129_000b);
/// Une action en attente d'approbation dans chaque projet.
const ACTION_A: ActionId = ActionId::from_u128(0xc129_00aa);
const ACTION_B: ActionId = ActionId::from_u128(0xc129_00bb);
const PERIMETRE: &str = "cldb129.ecriture";
const ALICE: &str = "oidc:alice";
const BOB: &str = "oidc:bob";
const ACCEPTE: &str = "ACCEPTE";
const SUSPENDU: &str = "SUBJECT_SUSPENDED";
const REVOQUE: &str = "SUBJECT_REVOKED";

type Issue = Result<CommandReceipt, String>;

/// Raison du refus, ou `ACCEPTE`.
fn verdict(issue: &Issue) -> &str {
    issue.as_ref().err().map_or(ACCEPTE, String::as_str)
}

fn proprietaire() -> String {
    format!("uid:{}", unleash_platform::effective_uid())
}

fn empreinte() -> Sha256Digest {
    Sha256Digest::from_bytes(b"charge utile en attente")
}

fn seme_les_actions(config: StoreConfig) {
    let store = UnleashStore::open(config).unwrap();
    store.initialize_daemon_principals().unwrap();
    store
        .execute_in_writer_tx(WriteCriticality::Normal, |tx, now| {
            for (projet, action) in [(PROJET_A, ACTION_A), (PROJET_B, ACTION_B)] {
                tx.execute(
                    "INSERT INTO projects(project_id,name,created_at_ms) VALUES (?1,?1,?2)",
                    rusqlite::params![projet.to_string(), now.as_i64()],
                )?;
                tx.execute(
                    "INSERT INTO actions(action_id,origin_kind,control_principal_id,action_type,
                        payload_hash,policy_revision,authority_generation,daemon_epoch,fence,state,
                        reconcile_strategy,revision,created_at_ms,project_id,approval_scope)
                     SELECT ?1,'control_plane',?2,'fixture.cldb129',?3,1,authority_generation,
                        daemon_epoch,0,'approval_required','observe_then_decide',1,?4,?5,?6
                     FROM daemon_state WHERE singleton=1",
                    rusqlite::params![
                        action.to_string(),
                        proprietaire(),
                        empreinte().as_prefixed_str(),
                        now.as_i64(),
                        projet.to_string(),
                        PERIMETRE
                    ],
                )?;
            }
            Ok(())
        })
        .unwrap();
    store.shutdown().unwrap();
}

struct Banc {
    daemon: DaemonHandle,
    donnees: TempDir,
    _rendezvous: TempDir,
}

impl Banc {
    async fn demarre() -> Self {
        let dossier = || tempfile::Builder::new().prefix("u").tempdir().unwrap();
        let (donnees, rendezvous) = (dossier(), dossier());
        std::fs::set_permissions(rendezvous.path(), std::fs::Permissions::from_mode(0o700))
            .unwrap();
        let config = StoreConfig::new(donnees.path());
        tokio::task::spawn_blocking(move || seme_les_actions(config))
            .await
            .unwrap();
        let config = DaemonConfig {
            data_root: Some(donnees.path().to_path_buf()),
            rendezvous_dir: Some(rendezvous.path().to_path_buf()),
            ..DaemonConfig::default()
        };
        let DaemonStartOutcome::Started(daemon) = UnleashDaemon::start(config).await.unwrap()
        else {
            panic!("daemon attendu");
        };
        Self {
            daemon,
            donnees,
            _rendezvous: rendezvous,
        }
    }

    /// Opérateur web attesté, comme derrière la passerelle `unleash-web`.
    async fn operateur(&self, acteur: &str) -> Poste {
        self.poste(ClientKind::Gui, |config| config.with_operator_actor(acteur))
            .await
    }

    /// Ligne de commande locale : acteur `uid:`, propriétaire du daemon et de sa base.
    async fn local(&self) -> Poste {
        self.poste(ClientKind::Cli, |config| config).await
    }

    async fn poste(
        &self,
        nature: ClientKind,
        identite: impl FnOnce(ClientConfig) -> ClientConfig,
    ) -> Poste {
        let socket = self.daemon.socket_path().to_path_buf();
        let config = identite(ClientConfig::new(socket, nature, "cldb-129"));
        Poste(UnleashClient::connect(config).await.unwrap())
    }

    /// État de l'action et auteur de la décision, tels qu'enregistrés dans la base.
    fn decision(&self, action: ActionId) -> (String, Option<String>) {
        rusqlite::Connection::open_with_flags(
            self.donnees.path().join("unleash-authority.db"),
            rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY,
        )
        .unwrap()
        .query_row(
            "SELECT a.state, r.decided_by_actor FROM actions a
             LEFT JOIN approval_resolutions r ON r.action_id = a.action_id WHERE a.action_id = ?1",
            [action.to_string()],
            |ligne| Ok((ligne.get(0)?, ligne.get(1)?)),
        )
        .unwrap()
    }

    async fn arrete(self) {
        self.daemon.shutdown_graceful("cldb-129").await.unwrap();
    }
}

struct Poste(UnleashClient);

impl Poste {
    fn commande(&self, nom: &str, agregat: Uuid, revision: u64, charge: &Value) -> CommandEnvelope {
        static SUIVANTE: AtomicU64 = AtomicU64::new(0xc129_1000);
        let id = u128::from(SUIVANTE.fetch_add(1, Ordering::Relaxed));
        CommandEnvelope {
            protocol_version: ProtocolVersion,
            request_id: RequestId::from_u128(id),
            command_id: CommandId::from_u128(id),
            authority_generation: self.0.hello().authority_generation,
            actor_ref: None,
            project_id: None,
            aggregate_id: agregat,
            expected_revision: Revision::new(revision),
            command_type: nom.to_owned(),
            payload: charge.as_object().unwrap().clone(),
        }
    }

    async fn envoie(&mut self, commande: &CommandEnvelope) -> Issue {
        match self.0.send_command(commande).await {
            Ok(recu) => Ok(recu),
            Err(ClientError::Remote(refus)) => Err(refus
                .reason_code
                .map_or_else(|| refus.code.to_string(), |raison| raison.to_string())),
            Err(autre) => panic!("{} : {autre}", commande.command_type),
        }
    }

    fn approbation(&self, action: ActionId) -> CommandEnvelope {
        let charge = json!({"action_id": action, "approval_scope": PERIMETRE,
            "payload_digest": empreinte(), "decision": "approve", "reason": "cldb-129"});
        self.commande("ResolveActionApproval", action.as_uuid(), 1, &charge)
    }

    /// `SuspendSubject`, `ResumeSubject` ou `RevokeSubject` sur un opérateur, instance entière.
    fn gouvernance(&self, nom: &str, sujet: &str, revision: u64) -> CommandEnvelope {
        let charge = json!({"subject_kind": "actor", "subject_id": sujet, "scope_kind": "global",
            "reason": "compte compromis"});
        self.commande(nom, Uuid::from_u128(0xc129_5000), revision, &charge)
    }

    fn politique(&self, revision: u64) -> CommandEnvelope {
        let charge = json!({"scope_kind": "global", "scope_id": "global", "reason": "cldb-129",
            "isolation_mode": "standard", "policy_version": "v2"});
        let instance = self.0.hello().authority_generation.as_uuid();
        self.commande("SetPolicy", instance, revision, &charge)
    }

    /// Commande que le superviseur `persistent_confined_ui` envoie seul au démarrage.
    fn garde(&self) -> CommandEnvelope {
        let charge = json!({"config": {"config_id": "default", "guard_mode": "broker_only",
            "endpoint": null, "transport": "none", "secret_ref_id": null,
            "evaluate_timeout_ms": 5000, "health_check_interval_s": 30,
            "decision_cache_max_age_s": 0, "fallback_policy_ref": null,
            "guard_mapping_profile": "none_accepted", "reason": "cldb-129"}});
        let instance = self.0.hello().authority_generation.as_uuid();
        self.commande("ConfigureGuard", instance, 0, &charge)
    }

    fn sauvegarde(&self) -> CommandEnvelope {
        self.commande("RequestBackup", Uuid::new_v4(), 0, &json!({}))
    }
}

#[tokio::test]
async fn cldb_129_un_operateur_revoque_n_engage_plus_aucune_commande() {
    let banc = Banc::demarre().await;
    let (mut alice, mut bob) = (banc.operateur(ALICE).await, banc.operateur(BOB).await);
    let revocation = alice.gouvernance("RevokeSubject", BOB, 0);
    alice.envoie(&revocation).await.unwrap();
    // Témoin : cette commande sœur refusait déjà un compte révoqué.
    let sauvegarde = bob.sauvegarde();
    assert_eq!(verdict(&bob.envoie(&sauvegarde).await), REVOQUE);

    let import = json!({"namespace": "provider", "purpose": "api_key", "secret_kind": "bearer_token",
        "target_kind": "provider_profile", "target_id": "prof-a"});
    let mut gardees = Vec::new();
    for commande in [
        bob.approbation(ACTION_A),
        bob.politique(0),
        bob.garde(),
        bob.commande("BeginSecretImport", Uuid::new_v4(), 0, &import),
        bob.gouvernance("RevokeSubject", ALICE, 0),
    ] {
        let issue = bob.envoie(&commande).await;
        if verdict(&issue) != REVOQUE {
            gardees.push(format!("{} {}", commande.command_type, verdict(&issue)));
        }
    }
    assert!(
        gardees.is_empty(),
        "bob, révoqué, commande encore l'instance : {} ; action décidée : {:?}",
        gardees.join(", "),
        banc.decision(ACTION_A)
    );
    assert_eq!(
        banc.decision(ACTION_A),
        (String::from("approval_required"), None)
    );

    // Un opérateur en règle n'est pas gêné.
    let approbation = alice.approbation(ACTION_A);
    alice.envoie(&approbation).await.unwrap();
    assert_eq!(banc.decision(ACTION_A).1.as_deref(), Some(ALICE));
    banc.arrete().await;
}

#[tokio::test]
async fn cldb_129_un_operateur_suspendu_ne_leve_pas_sa_propre_suspension() {
    let banc = Banc::demarre().await;
    let (mut alice, mut bob) = (banc.operateur(ALICE).await, banc.operateur(BOB).await);
    let suspension = alice.gouvernance("SuspendSubject", BOB, 0);
    alice.envoie(&suspension).await.unwrap();

    let levee = bob.gouvernance("ResumeSubject", BOB, 1);
    assert_eq!(
        verdict(&bob.envoie(&levee).await),
        SUSPENDU,
        "bob, suspendu, lève lui-même sa suspension"
    );

    // Levée par un autre opérateur, la suspension rend tous ses droits à bob.
    let levee = alice.gouvernance("ResumeSubject", BOB, 1);
    alice.envoie(&levee).await.unwrap();
    let approbation = bob.approbation(ACTION_A);
    bob.envoie(&approbation).await.unwrap();
    assert_eq!(banc.decision(ACTION_A).1.as_deref(), Some(BOB));
    banc.arrete().await;
}

#[tokio::test]
async fn cldb_129_une_suspension_de_projet_vaut_pour_les_actions_de_ce_projet() {
    let banc = Banc::demarre().await;
    let (mut alice, mut bob) = (banc.operateur(ALICE).await, banc.operateur(BOB).await);
    let secret_a = Uuid::from_u128(0xc129_7777);
    let mut set_sec_a = alice.commande(
        "SetSecretReference",
        secret_a,
        0,
        &json!({
            "secret_ref_id": secret_a.to_string(),
            "opaque_secret_ref": "os-secret:a",
            "target_kind": "provider_profile",
            "target_id": "prof-a",
            "scope_kind": "project",
            "scope_id": PROJET_A,
            "reason": "secret projet A"
        }),
    );
    set_sec_a.project_id = Some(PROJET_A);
    alice.envoie(&set_sec_a).await.unwrap();
    let charge = json!({"subject_kind": "actor", "subject_id": BOB, "scope_kind": "project",
        "scope_id": PROJET_A, "reason": "accès au projet retiré"});
    let mut suspension = alice.commande("SuspendSubject", PROJET_A.as_uuid(), 0, &charge);
    suspension.project_id = Some(PROJET_A);
    alice.envoie(&suspension).await.unwrap();

    // Aucune de ces enveloppes ne nomme le projet : seule l'action permet de le connaître.
    let mut decidees = Vec::new();
    for commande in [
        bob.approbation(ACTION_A),
        bob.commande(
            "ReconcileAction",
            ACTION_A.as_uuid(),
            1,
            &json!({"action_id": ACTION_A, "reason": "cldb-129"}),
        ),
        bob.commande(
            "ResolveActionOutcome",
            ACTION_A.as_uuid(),
            1,
            &json!({"action_id": ACTION_A, "disposition": "abandon_effect", "reason": "cldb-129"}),
        ),
        bob.commande(
            "RevokeSecretReference",
            secret_a,
            1,
            &json!({"secret_ref_id": secret_a.to_string(), "reason": "cldb-129"}),
        ),
    ] {
        let issue = bob.envoie(&commande).await;
        if verdict(&issue) != SUSPENDU {
            decidees.push(format!("{} {}", commande.command_type, verdict(&issue)));
        }
    }
    assert!(
        decidees.is_empty(),
        "bob, suspendu du projet A, décide encore de son action : {}",
        decidees.join(", ")
    );

    // Le projet nommé par l'enveloppe compte aussi, et le projet B reste ouvert.
    for (projet, attendu) in [(PROJET_A, SUSPENDU), (PROJET_B, ACCEPTE)] {
        let charge = json!({"scope_kind": "project", "scope_id": projet, "reason": "cldb-129",
            "isolation_mode": "strict", "policy_version": "v2"});
        let mut politique = bob.commande("SetPolicy", projet.as_uuid(), 0, &charge);
        politique.project_id = Some(projet);
        assert_eq!(verdict(&bob.envoie(&politique).await), attendu, "{projet}");
    }
    let approbation = bob.approbation(ACTION_B);
    bob.envoie(&approbation).await.unwrap();
    assert_eq!(banc.decision(ACTION_B).1.as_deref(), Some(BOB));
    banc.arrete().await;
}

#[tokio::test]
async fn cldb_129_le_proprietaire_local_bloque_garde_la_main_sur_son_instance() {
    let banc = Banc::demarre().await;
    let (mut alice, mut local) = (banc.operateur(ALICE).await, banc.local().await);
    let uid = proprietaire();
    let suspension = alice.gouvernance("SuspendSubject", &uid, 0);
    alice.envoie(&suspension).await.unwrap();

    // Les gardes propres à chaque commande restent en place ; la levée, elle, est toujours possible.
    let sauvegarde = local.sauvegarde();
    assert_eq!(verdict(&local.envoie(&sauvegarde).await), SUSPENDU);
    let levee = local.gouvernance("ResumeSubject", &uid, 1);
    local
        .envoie(&levee)
        .await
        .expect("le propriétaire suspendu lève sa suspension");

    // Une révocation est définitive : elle ne doit pas rendre l'instance ingouvernable, ni bloquer
    // les commandes que le superviseur envoie seul au démarrage et à l'arrêt.
    let revocation = alice.gouvernance("RevokeSubject", &uid, 2);
    alice.envoie(&revocation).await.unwrap();
    let riposte = local.gouvernance("RevokeSubject", ALICE, 0);
    local
        .envoie(&riposte)
        .await
        .expect("le propriétaire révoqué écarte l'opérateur web");
    let approbation = alice.approbation(ACTION_A);
    assert_eq!(verdict(&alice.envoie(&approbation).await), REVOQUE);
    let garde = local.garde();
    local
        .envoie(&garde)
        .await
        .expect("démarrage du superviseur");
    let etat = QueryEnvelope {
        protocol_version: ProtocolVersion,
        request_id: RequestId::from_u128(0xc129_9000),
        query_type: String::from("GetDaemonStatus"),
        project_id: None,
        payload: Map::new(),
    };
    let etat = local.0.query(&etat).await.unwrap().result;
    let revision = etat.get("revision").and_then(Value::as_u64).unwrap();
    let instance = local.0.hello().authority_generation.as_uuid();
    let charge = json!({"reason": "arrêt du superviseur", "drain_timeout_ms": 1_500});
    let arret = local.commande("StopDaemon", instance, revision, &charge);
    local.envoie(&arret).await.expect("arrêt du superviseur");
    tokio::time::timeout(Duration::from_secs(30), banc.daemon.wait_stopped())
        .await
        .expect("daemon arrêté");
}

#[tokio::test]
async fn cldb_129_un_recu_deja_obtenu_reste_relisible_apres_la_suspension() {
    let banc = Banc::demarre().await;
    let (mut alice, mut bob) = (banc.operateur(ALICE).await, banc.operateur(BOB).await);
    let politique = bob.politique(0);
    let recu = bob.envoie(&politique).await.unwrap();
    let suspension = alice.gouvernance("SuspendSubject", BOB, 0);
    alice.envoie(&suspension).await.unwrap();

    // Réponse perdue : le client renvoie la même commande et retrouve son reçu, sans nouvel effet.
    let relecture = bob.envoie(&politique).await;
    assert_eq!(verdict(&relecture), ACCEPTE);
    assert_eq!(relecture.unwrap().receipt_id, recu.receipt_id);
    let nouvelle = bob.politique(recu.new_revision.as_u64());
    assert_eq!(
        verdict(&bob.envoie(&nouvelle).await),
        SUSPENDU,
        "bob, suspendu, change encore la politique de sécurité"
    );
    banc.arrete().await;
}
