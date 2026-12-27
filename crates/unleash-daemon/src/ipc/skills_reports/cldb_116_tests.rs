// SPDX-License-Identifier: Apache-2.0
//! CLDB-116 : préparer puis publier une intégration ne lance aucun hook déclaré par le dépôt.
//!
//! `hook.<nom>.command` date de Git 2.54, et `core.hooksPath` ne le coupe pas : une version plus
//! ancienne ignore ces clés, avec ou sans correctif.

use std::path::{Path, PathBuf};
use std::process::Command;

use tempfile::TempDir;
use unleash_domain::{MissionId, RunId};
use unleash_protocol::git_integration::{IntegrationStrategy, PrepareIntegrationPayload};
use unleash_protocol::{GitObjectFormat, GitObjectId};

use super::integration_publish::{
    GitCasPublishOutcome, execute_ref_cas_with_observer, reobserve_post_cas_real,
};
use crate::git_inspector::preparation;

const CIBLE: &str = "refs/heads/integration";

/// Dépôt dont la branche cible attend une avance rapide, et dont un hook déclaré dépose un témoin.
struct Depot {
    racine: PathBuf,
    temoin: PathBuf,
    ancien: GitObjectId,
    nouveau: GitObjectId,
    base: TempDir,
}

impl Depot {
    fn piege() -> Self {
        let base = tempfile::tempdir().unwrap();
        let racine = base.path().canonicalize().unwrap().join("~/depot");
        let temoin = racine.with_file_name("temoin");
        std::fs::create_dir_all(&racine).unwrap();
        git(&racine, &["init", "--quiet", "--initial-branch=main"]);
        for message in ["ancien", "nouveau"] {
            git(
                &racine,
                &["commit", "--quiet", "--allow-empty", "-m", message],
            );
        }
        git(&racine, &["branch", "integration", "main~1"]);
        let oid = |nom: &str| {
            GitObjectId::parse(GitObjectFormat::Sha1, &git(&racine, &["rev-parse", nom])).unwrap()
        };
        let (ancien, nouveau) = (oid(CIBLE), oid("main"));
        let commande = format!("touch '{}'; true", temoin.display());
        git(&racine, &["config", "hook.essai.command", &commande]);
        for evenement in ["post-checkout", "reference-transaction"] {
            git(&racine, &["config", "--add", "hook.essai.event", evenement]);
        }
        // Sans `HOME`, Git prend `~` pour un nom de répertoire ordinaire et inclut ce hook.
        let evenement = "reference-transaction";
        let inclus = format!("[hook \"inclus\"]\ncommand = \"{commande}\"\nevent = {evenement}\n");
        std::fs::write(racine.join(".git/inclus"), inclus).unwrap();
        git(&racine, &["config", "includeIf.gitdir:~/.path", "inclus"]);
        Self {
            racine,
            temoin,
            ancien,
            nouveau,
            base,
        }
    }
}

fn git(depot: &Path, args: &[&str]) -> String {
    let sortie = Command::new("git")
        .current_dir(depot)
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

#[tokio::test]
async fn cldb_116_preparer_une_integration_ne_lance_aucun_hook_declare() {
    let depot = Depot::piege();
    let candidat = depot
        .base
        .path()
        .canonicalize()
        .unwrap()
        .join("geres/candidat");
    let demande = PrepareIntegrationPayload {
        repo_id: String::from("depot"),
        mission_id: MissionId::from_u128(1),
        source_oid: depot.nouveau.clone(),
        target_ref: String::from(CIBLE),
        expected_target_oid: depot.ancien.clone(),
        strategy: IntegrationStrategy::FfOnly,
        workflow_run_id: RunId::from_u128(1),
        policy_version: String::from("politique-1"),
        required_validation_ids: Vec::new(),
    };

    let prepare = preparation::allocate(&depot.racine, &candidat, &demande).await;

    assert!(
        !depot.temoin.exists(),
        "la préparation a lancé un hook choisi par le dossier"
    );
    assert!(prepare.is_ok(), "le worktree doit être préparé");
    assert!(candidat.join(".git").exists());
}

#[tokio::test]
async fn cldb_116_publier_une_integration_ne_lance_aucun_hook_declare() {
    let depot = Depot::piege();

    let issue = execute_ref_cas_with_observer(
        &depot.racine,
        CIBLE,
        Some(&depot.ancien),
        &depot.nouveau,
        reobserve_post_cas_real,
    )
    .await;

    assert!(
        !depot.temoin.exists(),
        "la publication a lancé un hook choisi par le dossier"
    );
    assert!(
        matches!(issue, GitCasPublishOutcome::VerifiedSuccess { .. }),
        "{issue:?}"
    );
    let publiee = git(&depot.racine, &["rev-parse", CIBLE]);
    assert_eq!(publiee, depot.nouveau.hex);
}
