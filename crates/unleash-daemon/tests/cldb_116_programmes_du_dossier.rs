// SPDX-License-Identifier: Apache-2.0
//! CLDB-116 : le daemon ne lance aucun programme choisi par un dossier rattaché (F010, GIT-R09).
//!
//! Chaque essai passe par le vrai daemon, son socket et de vrais dépôts. Les pièges sont écrits
//! dans le dossier lui-même ; un programme piégé se borne à déposer un témoin portant son nom.
//! Les hooks déclarés en configuration (`hook.<nom>.command`) datent de Git 2.54 : une version
//! plus ancienne les ignore, avec ou sans correctif.

#![expect(
    clippy::unwrap_used,
    clippy::panic,
    reason = "Suite d'intégration sur vrai daemon, vrai socket et vrais dépôts Git"
)]

use std::collections::BTreeMap;
use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::{Duration, SystemTime};

use rusqlite::params;
use serde_json::{Value, json};
use tempfile::TempDir;
use unleash_client::{ClientConfig, ClientError, UnleashClient};
use unleash_daemon::{DaemonConfig, DaemonHandle, DaemonStartOutcome, UnleashDaemon};
use unleash_domain::{CommandId, ProjectId, RequestId, Revision, WorktreeId};
use unleash_platform::effective_uid;
use unleash_protocol::dto::GetWorkspaceDiffResponse;
use unleash_protocol::{ClientKind, CommandEnvelope, ProtocolVersion, QueryEnvelope, ReceiptState};
use unleash_store::{StoreConfig, UnleashStore, WriteCriticality};
use uuid::Uuid;

const PROJET: ProjectId = ProjectId::from_u128(0x0116_0001);
const WORKTREE: WorktreeId = WorktreeId::from_u128(0x0116_0002);

fn git(dossier: &Path, args: &[&str]) -> String {
    let sortie = Command::new("git")
        .current_dir(dossier)
        .args(args)
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env("GIT_AUTHOR_NAME", "Essai")
        .env("GIT_AUTHOR_EMAIL", "essai@example.invalid")
        .env("GIT_COMMITTER_NAME", "Essai")
        .env("GIT_COMMITTER_EMAIL", "essai@example.invalid")
        .output()
        .unwrap();
    assert!(
        sortie.status.success(),
        "git {args:?} : {}",
        String::from_utf8_lossy(&sortie.stderr)
    );
    String::from_utf8(sortie.stdout).unwrap().trim().to_owned()
}

fn date(fichier: &Path, instant: SystemTime) {
    let fichier = fs::File::options().write(true).open(fichier).unwrap();
    fichier.set_modified(instant).unwrap();
}

/// Dossier rattaché, et répertoire où ses programmes piégés déposent leurs témoins.
struct Depot {
    racine: PathBuf,
    temoins: PathBuf,
}

impl Depot {
    /// Dépôt sain d'un commit ; ses fichiers `.txt` désignent les pilotes nommés `temoin`.
    fn nouveau(racine: PathBuf, temoins: PathBuf) -> Self {
        fs::create_dir_all(&racine).unwrap();
        fs::create_dir_all(&temoins).unwrap();
        let depot = Self { racine, temoins };
        depot.git(&["init", "--quiet", "--initial-branch=main"]);
        depot.ecrit(".gitattributes", "*.txt filter=temoin diff=temoin\n");
        depot.ecrit("suivi.txt", "avant\n");
        depot.ecrit("intact.txt", "intact\n");
        depot.git(&["add", "."]);
        depot.git(&["commit", "--quiet", "--message=initial"]);
        depot
    }

    /// Sous-module d'un commit, enregistré dans ce dépôt ; sa configuration n'est qu'à lui.
    fn sous_module(&self) -> Self {
        let sous_module = Self::nouveau(self.racine.join("sous"), self.temoins.clone());
        self.git(&["add", "sous"]);
        self.git(&["commit", "--quiet", "--message=sous-module"]);
        sous_module
    }

    fn git(&self, args: &[&str]) -> String {
        git(&self.racine, args)
    }

    fn config(&self, cle: &str, valeur: &str) {
        self.git(&["config", cle, valeur]);
    }

    fn ecrit(&self, chemin: &str, contenu: &str) {
        let chemin = self.racine.join(chemin);
        fs::create_dir_all(chemin.parent().unwrap()).unwrap();
        fs::write(chemin, contenu).unwrap();
    }

    /// Commande piégée : dépose le témoin `nom`, puis exécute `suite`.
    fn piege(&self, nom: &str, suite: &str) -> String {
        format!("touch '{}'; {suite}", self.temoins.join(nom).display())
    }

    /// Filtre `temoin` déclaré dans un second fichier, que la configuration inclut par `cle`.
    fn inclut_filtre(&self, cle: &str, temoin: &str) {
        let piege = self.piege(temoin, "cat");
        let filtre = format!("[filter \"temoin\"]\n\tclean = \"{piege}\"\n");
        self.ecrit(".git/inclus", &filtre);
        self.config(cle, "inclus");
    }

    /// Hook déclaré sous `cle` dans la configuration, sans fichier dans `.git/hooks`.
    fn declare_hook(&self, cle: &str, temoin: &str, evenement: &str) {
        self.config(&format!("{cle}.command"), &self.piege(temoin, "true"));
        self.config(&format!("{cle}.event"), evenement);
    }

    /// Programmes du dossier lancés depuis l'appel précédent.
    fn lances(&self) -> Vec<String> {
        let mut noms = Vec::new();
        for temoin in fs::read_dir(&self.temoins).unwrap() {
            let temoin = temoin.unwrap();
            fs::remove_file(temoin.path()).unwrap();
            noms.push(temoin.file_name().into_string().unwrap());
        }
        noms.sort();
        noms
    }
}

/// Pièges posés un par un, chacun dans son dépôt.
const PIEGES: [(&str, fn(&Depot)); 11] = [
    ("filtre", |depot| {
        depot.config("filter.temoin.clean", &depot.piege("filtre", "cat"));
    }),
    ("filtre-permanent", |depot| {
        let piege = depot.piege("filtre-permanent", "exit 1");
        depot.config("filter.temoin.process", &piege);
    }),
    ("filtre-inclus", |depot| {
        depot.inclut_filtre("include.path", "filtre-inclus");
    }),
    // Sans `HOME`, Git prend `~` pour un nom de répertoire ordinaire et inclut ce filtre.
    ("filtre-sans-home", |depot| {
        depot.inclut_filtre("includeIf.gitdir:~/.path", "filtre-sans-home");
    }),
    ("filtre-sans-nom", |depot| {
        depot.ecrit(".git/info/attributes", "*.txt filter=\n");
        depot.config("filter..clean", &depot.piege("filtre-sans-nom", "cat"));
    }),
    ("hook-fichier", |depot| {
        let hook = ".git/hooks/post-index-change";
        let corps = depot.piege("hook-fichier", "true");
        depot.ecrit(hook, &format!("#!/bin/sh\n{corps}\n"));
        fs::set_permissions(depot.racine.join(hook), fs::Permissions::from_mode(0o700)).unwrap();
    }),
    ("hook-declare", |depot| {
        depot.declare_hook("hook.Mon contrôle", "hook-declare", "post-index-change");
    }),
    ("hook-sans-nom", |depot| {
        depot.declare_hook("hook", "hook-sans-nom", "post-index-change");
    }),
    ("sous-module", |depot| {
        let sous_module = depot.sous_module();
        let piege = sous_module.piege("sous-module", "cat");
        sous_module.config("filter.temoin.clean", &piege);
        // Même taille qu'avant : Git doit relire le contenu pour conclure.
        sous_module.ecrit("suivi.txt", "autre\n");
    }),
    ("sous-module-detaille", |depot| {
        let sous_module = depot.sous_module();
        sous_module.ecrit("suivi.txt", "autre\n");
        sous_module.git(&["commit", "--quiet", "--all", "--message=suite"]);
        let piege = sous_module.piege("sous-module-detaille", "true");
        sous_module.config("diff.external", &piege);
        depot.config("diff.submodule", "diff");
    }),
    // Réglages que le daemon coupait déjà : ils doivent le rester.
    ("deja-inertes", |depot| {
        for cle in [
            "core.askPass",
            "core.editor",
            "core.fsmonitor",
            "core.pager",
            "core.sshCommand",
            "credential.helper",
            "diff.external",
            "diff.temoin.command",
            "diff.temoin.textconv",
            "gpg.program",
            "pager.diff",
        ] {
            depot.config(cle, &depot.piege(cle, "false"));
        }
    }),
];

/// Répertoires du daemon et des dépôts d'un essai.
struct Banc {
    base: PathBuf,
    config: DaemonConfig,
    _racine: TempDir,
}

impl Banc {
    fn nouveau() -> Self {
        // Préfixe court : le chemin du socket est borné à 103 octets.
        let racine = tempfile::Builder::new().prefix("c").tempdir().unwrap();
        let base = racine.path().canonicalize().unwrap();
        let [donnees, rendez_vous] = ["d", "r"].map(|nom| base.join(nom));
        for prive in [&donnees, &rendez_vous] {
            fs::create_dir(prive).unwrap();
            fs::set_permissions(prive, fs::Permissions::from_mode(0o700)).unwrap();
        }
        let config = DaemonConfig {
            data_root: Some(donnees),
            rendezvous_dir: Some(rendez_vous),
            ..DaemonConfig::default()
        };
        Self {
            base,
            config,
            _racine: racine,
        }
    }

    /// Dépôt rangé dans un répertoire nommé `~`, comme peut en contenir une archive reçue.
    fn depot(&self, nom: &str) -> Depot {
        Depot::nouveau(
            self.base.join("~").join(nom),
            self.base.join("temoins").join(nom),
        )
    }

    async fn demarre(&self) -> (DaemonHandle, UnleashClient) {
        let DaemonStartOutcome::Started(daemon) =
            UnleashDaemon::start(self.config.clone()).await.unwrap()
        else {
            panic!("le daemon doit démarrer");
        };
        let socket = daemon.socket_path().to_path_buf();
        let client = UnleashClient::connect(ClientConfig::new(socket, ClientKind::Cli, "cldb-116"))
            .await
            .unwrap();
        (daemon, client)
    }

    /// Rattache ces dépôts à un projet neuf, par les commandes IPC ordinaires.
    async fn rattache(&self, client: &mut UnleashClient, depots: &[(&str, Depot)]) {
        let projet = json!({"name": "Dossiers reçus", "weight": 1});
        let creation = commande(client, 1, PROJET.as_uuid(), 0, "CreateProject", projet);
        client.send_command(&creation).await.unwrap();
        let depots: Vec<Value> = depots
            .iter()
            .map(|(nom, depot)| {
                json!({"repo_id": nom, "root_path": depot.racine, "default_branch": "main"})
            })
            .collect();
        let projet = json!({
            "name": "Dossiers reçus",
            "description": "dossiers préparés par un tiers",
            "weight": 1,
            "primary_root_path": self.base,
            "sources": [],
            "repositories": depots,
            "settings_json": {}
        });
        let revision = commande(client, 2, PROJET.as_uuid(), 1, "ReviseProject", projet);
        client.send_command(&revision).await.unwrap();
    }
}

fn commande(
    client: &UnleashClient,
    numero: u128,
    agregat: Uuid,
    revision: u64,
    genre: &str,
    corps: Value,
) -> CommandEnvelope {
    CommandEnvelope {
        protocol_version: ProtocolVersion,
        request_id: RequestId::from_u128(numero),
        command_id: CommandId::from_u128(numero),
        authority_generation: client.hello().authority_generation,
        actor_ref: None,
        project_id: Some(PROJET),
        aggregate_id: agregat,
        expected_revision: Revision::new(revision),
        command_type: genre.to_owned(),
        payload: serde_json::from_value(corps).unwrap(),
    }
}

async fn demande(
    client: &mut UnleashClient,
    genre: &str,
    depot: &str,
) -> Result<Value, ClientError> {
    let question = QueryEnvelope {
        protocol_version: ProtocolVersion,
        request_id: RequestId::from_uuid(Uuid::new_v4()),
        query_type: genre.to_owned(),
        project_id: Some(PROJET),
        payload: serde_json::from_value(json!({"repo_id": depot})).unwrap(),
    };
    client.query(&question).await.map(|reponse| reponse.result)
}

#[tokio::test]
async fn cldb_116_afficher_les_modifications_ne_lance_aucun_programme_du_dossier() {
    let banc = Banc::nouveau();
    let depots = PIEGES.map(|(nom, pose)| {
        let depot = banc.depot(nom);
        pose(&depot);
        depot.ecrit("suivi.txt", "après\n");
        // Contenu intact, date changée : Git relit ce fichier, puis réécrit son index.
        let hier = SystemTime::now() - Duration::from_secs(86_400);
        date(&depot.racine.join("intact.txt"), hier);
        (nom, depot)
    });
    let (daemon, mut client) = banc.demarre().await;
    banc.rattache(&mut client, &depots).await;

    let mut lances = BTreeMap::new();
    let mut reponses = Vec::new();
    for (nom, depot) in &depots {
        depot.lances();
        demande(&mut client, "ListWorktrees", nom).await.unwrap();
        let temoin = depot.lances();
        assert!(temoin.is_empty(), "l'inventaire a lancé {temoin:?}");

        reponses.push((nom, demande(&mut client, "GetWorkspaceDiff", nom).await));
        let programmes = depot.lances();
        if !programmes.is_empty() {
            lances.insert(nom, programmes);
        }
    }
    assert!(
        lances.is_empty(),
        "GetWorkspaceDiff a lancé des programmes choisis par le dossier : {lances:?}"
    );

    for (nom, reponse) in reponses {
        let diff: GetWorkspaceDiffResponse = serde_json::from_value(reponse.unwrap()).unwrap();
        let affiche = |debut: &str| diff.lines.iter().any(|ligne| ligne.starts_with(debut));
        assert!(affiche("+après"), "{nom} : {:?}", diff.lines);
        assert!(!affiche("+intact"), "{nom} : {:?}", diff.lines);
        assert_eq!(
            affiche("+Subproject commit "),
            *nom == "sous-module-detaille",
            "{nom} : {:?}",
            diff.lines
        );
    }
    drop(client);
    daemon.shutdown_graceful("fin de l'essai").await.unwrap();
}

#[tokio::test]
async fn cldb_116_refuse_un_filtre_impossible_a_neutraliser() {
    let banc = Banc::nouveau();
    let depot = banc.depot("depot");
    // `git -c` coupe au premier `=` : ce pilote ne peut pas être surchargé.
    depot.ecrit(".git/info/attributes", "*.txt filter=a=b\n");
    depot.config("filter.a=b.clean", &depot.piege("filtre-a=b", "cat"));
    depot.ecrit("suivi.txt", "après\n");
    let depots = [("depot", depot)];
    let (daemon, mut client) = banc.demarre().await;
    banc.rattache(&mut client, &depots).await;
    let [(_, depot)] = &depots;

    depot.lances();
    let reponse = demande(&mut client, "GetWorkspaceDiff", "depot").await;
    let lances = depot.lances();
    assert!(
        lances.is_empty(),
        "GetWorkspaceDiff a lancé des programmes choisis par le dossier : {lances:?}"
    );
    let Err(ClientError::Remote(erreur)) = reponse else {
        panic!("un refus explicite est attendu, reçu {reponse:?}");
    };
    assert!(
        erreur.message.contains("impossible à neutraliser"),
        "{}",
        erreur.message
    );
    drop(client);
    daemon.shutdown_graceful("fin de l'essai").await.unwrap();
}

/// Enregistre un worktree déjà présent, daemon arrêté : aucune commande IPC ne le permet.
async fn enregistre_worktree(banc: &Banc, chemin: &Path) {
    let mut config = StoreConfig::new(banc.config.data_root.as_deref().unwrap());
    config.owner_uid = effective_uid();
    let chemin = chemin.to_str().unwrap().to_owned();
    tokio::task::spawn_blocking(move || {
        let store = UnleashStore::open(config).unwrap();
        store
            .execute_in_writer_tx(WriteCriticality::Normal, move |tx, maintenant| {
                tx.execute(
                    "INSERT INTO worktrees(worktree_id, project_id, repo_id, canonical_path, state, revision, created_at_ms)
                     VALUES(?1, ?2, 'depot', ?3, 'active', 1, ?4)",
                    params![WORKTREE.to_string(), PROJET.to_string(), chemin, maintenant.as_i64()],
                )?;
                Ok(())
            })
            .unwrap();
        store.shutdown().unwrap();
    })
    .await
    .unwrap();
}

#[tokio::test]
async fn cldb_116_retirer_un_worktree_ne_lance_aucun_programme_du_dossier() {
    let banc = Banc::nouveau();
    let depots = [("depot", banc.depot("depot"))];
    let [(_, depot)] = &depots;
    let lie = banc.base.join("lie");
    let chemin = lie.to_str().unwrap();
    depot.git(&["worktree", "add", "--quiet", "-b", "lie", chemin]);
    // Date future : Git ne peut plus se fier à l'index et relit le contenu à chaque fois.
    let demain = SystemTime::now() + Duration::from_secs(86_400);
    date(&lie.join("suivi.txt"), demain);
    date(&lie.join("intact.txt"), demain);
    git(&lie, &["add", "."]);

    depot.config("core.fsmonitor", &depot.piege("moniteur", "false"));
    depot.inclut_filtre("includeIf.gitdir:~/.path", "filtre-sans-home");
    depot.declare_hook("hook.index", "hook-index", "post-index-change");
    depot.declare_hook("hook.refs", "hook-refs", "reference-transaction");
    // Ce filtre n'est déclaré que dans la configuration propre du worktree.
    depot.config("extensions.worktreeConfig", "true");
    depot.ecrit(".git/info/attributes", "intact.txt filter=propre\n");
    let propre = depot.piege("filtre-du-worktree", "cat");
    git(
        &lie,
        &["config", "--worktree", "filter.propre.clean", &propre],
    );

    let (daemon, mut client) = banc.demarre().await;
    banc.rattache(&mut client, &depots).await;
    drop(client);
    daemon.shutdown_graceful("semis").await.unwrap();
    enregistre_worktree(&banc, &lie).await;
    let (daemon, mut client) = banc.demarre().await;

    depot.lances();
    demande(&mut client, "ListWorktrees", "depot")
        .await
        .unwrap();
    let temoin = depot.lances();
    assert!(temoin.is_empty(), "l'inventaire a lancé {temoin:?}");

    let retrait = json!({
        "worktree_id": WORKTREE.to_string(),
        "path": chemin,
        "reason": "mission terminée",
        "retention_policy": "delete_if_merged"
    });
    let retrait = commande(&client, 3, WORKTREE.as_uuid(), 1, "RetireWorktree", retrait);
    let recu = client.send_command(&retrait).await;
    let lances = depot.lances();
    assert!(
        lances.is_empty(),
        "RetireWorktree a lancé des programmes choisis par le dossier : {lances:?}"
    );
    assert_eq!(recu.unwrap().state, ReceiptState::Completed);
    assert!(!lie.exists(), "le worktree propre doit être retiré");
    assert_eq!(depot.git(&["branch", "--list", "lie"]), "");
    drop(client);
    daemon.shutdown_graceful("fin de l'essai").await.unwrap();
}
