// SPDX-License-Identifier: Apache-2.0
#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing
)]

use std::fs as std_fs;
use std::os::unix::fs::{PermissionsExt, symlink};
use std::path::{Path, PathBuf};

use tempfile::{TempDir, tempdir};
use unleash_domain::{MissionId, RunId};
use unleash_protocol::git_integration::IntegrationStrategy;

use super::*;

fn git_run(dir: &Path, args: &[&str]) -> String {
    let out = std::process::Command::new("git")
        .current_dir(dir)
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env("GIT_CONFIG_GLOBAL", "")
        .env("GIT_TERMINAL_PROMPT", "0")
        .args(args)
        .output()
        .unwrap();
    assert!(
        out.status.success(),
        "git {args:?} a échoué : {}",
        String::from_utf8_lossy(&out.stderr)
    );
    String::from_utf8(out.stdout).unwrap().trim().to_owned()
}

fn init_canonical_repo() -> (TempDir, PathBuf, GitObjectId, GitObjectId, GitObjectId) {
    let dir = tempdir().unwrap();
    let repo_raw = dir.path().join("repo");
    std_fs::create_dir_all(&repo_raw).unwrap();
    let repo = std_fs::canonicalize(&repo_raw).unwrap();

    git_run(
        &repo,
        &[
            "init",
            "--quiet",
            "--object-format=sha1",
            "--initial-branch=main",
        ],
    );
    std_fs::write(repo.join("fichier.txt"), b"v1\n").unwrap();
    git_run(&repo, &["add", "--", "fichier.txt"]);
    git_run(
        &repo,
        &[
            "-c",
            "user.name=Fixture",
            "-c",
            "user.email=fixture@example.invalid",
            "commit",
            "--quiet",
            "-m",
            "c1",
        ],
    );
    let c1 = GitObjectId::parse(
        GitObjectFormat::Sha1,
        &git_run(&repo, &["rev-parse", "HEAD"]),
    )
    .unwrap();

    git_run(&repo, &["checkout", "--quiet", "-b", "feature"]);
    std_fs::write(repo.join("fichier.txt"), b"v2\n").unwrap();
    git_run(&repo, &["add", "--", "fichier.txt"]);
    git_run(
        &repo,
        &[
            "-c",
            "user.name=Fixture",
            "-c",
            "user.email=fixture@example.invalid",
            "commit",
            "--quiet",
            "-m",
            "c2",
        ],
    );
    let c2 = GitObjectId::parse(
        GitObjectFormat::Sha1,
        &git_run(&repo, &["rev-parse", "HEAD"]),
    )
    .unwrap();

    git_run(&repo, &["checkout", "--quiet", "-b", "diverged", &c1.hex]);
    std_fs::write(repo.join("autre.txt"), b"div\n").unwrap();
    git_run(&repo, &["add", "--", "autre.txt"]);
    git_run(
        &repo,
        &[
            "-c",
            "user.name=Fixture",
            "-c",
            "user.email=fixture@example.invalid",
            "commit",
            "--quiet",
            "-m",
            "c_div",
        ],
    );
    let c_div = GitObjectId::parse(
        GitObjectFormat::Sha1,
        &git_run(&repo, &["rev-parse", "HEAD"]),
    )
    .unwrap();

    // Détacher HEAD pour que `refs/heads/main`, `feature` et `diverged` soient libres.
    git_run(&repo, &["checkout", "--quiet", "--detach", &c1.hex]);

    (dir, repo, c1, c2, c_div)
}

fn payload_for(
    target_ref: &str,
    expected_target_oid: &GitObjectId,
    source_oid: &GitObjectId,
) -> PrepareIntegrationPayload {
    PrepareIntegrationPayload {
        repo_id: String::from("repo-cldut-050"),
        mission_id: MissionId::from_u128(0x5001),
        source_oid: source_oid.clone(),
        target_ref: target_ref.to_owned(),
        expected_target_oid: expected_target_oid.clone(),
        strategy: IntegrationStrategy::FfOnly,
        workflow_run_id: RunId::from_u128(0x5002),
        policy_version: String::from("v1"),
        required_validation_ids: vec![String::from("val-1")],
    }
}

#[tokio::test]
async fn cldut_050_preparation_inspect_nominal_et_refus_checkout_symbolique_incomplet_ou_non_ff() {
    let (_dir, repo, c1, c2, c_div) = init_canonical_repo();

    // 1. Cas nominal fast-forward sur branche libre.
    let nominal = payload_for("refs/heads/main", &c1, &c2);
    let evidence_a = inspect(&repo, &nominal).await.unwrap();
    let evidence_b = inspect(&repo, &nominal).await.unwrap();
    assert_eq!(evidence_a.parents, vec![c1.clone()]);
    assert_eq!(evidence_a.profile_digest, evidence_b.profile_digest);

    // 2. Cible déplacée ou absente -> TargetMoved.
    let moved = payload_for("refs/heads/main", &c2, &c2);
    let err_moved = inspect(&repo, &moved).await.unwrap_err();
    assert_eq!(err_moved.reason_code, Some(ReasonCode::TargetMoved));

    let missing = payload_for("refs/heads/inexistante", &c1, &c2);
    let err_missing = inspect(&repo, &missing).await.unwrap_err();
    assert_eq!(err_missing.reason_code, Some(ReasonCode::TargetMoved));

    // 3. Source non fast-forward -> PolicyRefused.
    let non_ff = payload_for("refs/heads/feature", &c2, &c_div);
    let err_non_ff = inspect(&repo, &non_ff).await.unwrap_err();
    assert_eq!(err_non_ff.reason_code, Some(ReasonCode::PolicyRefused));

    // 4. Référence cible symbolique -> SymbolicTargetUnsupported.
    git_run(
        &repo,
        &["symbolic-ref", "refs/heads/alias-main", "refs/heads/main"],
    );
    let symbolic = payload_for("refs/heads/alias-main", &c1, &c2);
    let err_sym = inspect(&repo, &symbolic).await.unwrap_err();
    assert_eq!(
        err_sym.reason_code,
        Some(ReasonCode::SymbolicTargetUnsupported)
    );

    // 5. Branche cible actuellement checkout -> TargetCheckedOut.
    git_run(&repo, &["checkout", "--quiet", "main"]);
    let err_checked_out = inspect(&repo, &nominal).await.unwrap_err();
    assert_eq!(
        err_checked_out.reason_code,
        Some(ReasonCode::TargetCheckedOut)
    );

    // 6. Sous-module gitlink (CLDB-447) : les branches restent connues -> inspect passe ;
    // en revanche un dossier `.git/rebase-merge` sans `head-name` rend `branches_known() == false` -> ResourceBusy.
    git_run(&repo, &["checkout", "--quiet", "--detach", &c1.hex]);
    git_run(
        &repo,
        &[
            "update-index",
            "--add",
            "--cacheinfo",
            &format!("160000,{},submod", c1.hex),
        ],
    );
    assert!(inspect(&repo, &nominal).await.is_ok());
    std_fs::create_dir_all(repo.join(".git").join("rebase-merge")).unwrap();
    let err_incomplete = inspect(&repo, &nominal).await.unwrap_err();
    assert_eq!(err_incomplete.code, ErrorCode::ResourceBusy);
}

#[tokio::test]
async fn cldut_050_preparation_refuse_depot_hostile_grafts_shallow_symlink_et_oid_non_commit() {
    let (dir, repo, c1, c2, _c_div) = init_canonical_repo();
    let git = Inspector::bounded_by(Instant::now() + STEP_TIMEOUT);

    // 1. Chemin non canonique (symlink vers dépôt) refusé.
    let repo_alias = std_fs::canonicalize(dir.path()).unwrap().join("alias-repo");
    symlink(&repo, &repo_alias).unwrap();
    let err_alias = check_write_paths(&repo_alias).await.unwrap_err();
    assert_eq!(err_alias.code, ErrorCode::InvalidArgument);

    // 2. Dépôt dont `.git` est un fichier (worktree lié, pas dépôt principal) refusé.
    let fake_linked = std_fs::canonicalize(dir.path())
        .unwrap()
        .join("linked-fake");
    std_fs::create_dir_all(&fake_linked).unwrap();
    std_fs::write(fake_linked.join(".git"), b"gitdir: /nonexistent\n").unwrap();
    assert_eq!(
        check_write_paths(&fake_linked).await.unwrap_err().code,
        ErrorCode::InvalidArgument
    );

    // 3. `.git/worktrees` redirigé par lien symbolique refusé ; vrai répertoire accepté.
    let wt_dir = repo.join(".git/worktrees");
    let decoy = std_fs::canonicalize(dir.path()).unwrap().join("decoy-wt");
    std_fs::create_dir_all(&decoy).unwrap();
    symlink(&decoy, &wt_dir).unwrap();
    assert_eq!(
        check_write_paths(&repo).await.unwrap_err().code,
        ErrorCode::InvalidArgument
    );
    std_fs::remove_file(&wt_dir).unwrap();
    std_fs::create_dir(&wt_dir).unwrap();
    check_write_paths(&repo).await.unwrap();

    // 4. Présence de `.git/info/grafts` (ascendance réécrite) refusée.
    let grafts_path = repo.join(".git/info/grafts");
    std_fs::create_dir_all(grafts_path.parent().unwrap()).unwrap();
    std_fs::write(&grafts_path, format!("{}\n", c2.hex)).unwrap();
    assert_eq!(
        check_repository(&git, &repo).await.unwrap_err().code,
        ErrorCode::InvalidArgument
    );
    std_fs::remove_file(&grafts_path).unwrap();

    // 5. Dépôt shallow (`.git/shallow`) refusé.
    let shallow_path = repo.join(".git/shallow");
    std_fs::write(&shallow_path, format!("{}\n", c1.hex)).unwrap();
    assert_eq!(
        check_repository(&git, &repo).await.unwrap_err().code,
        ErrorCode::InvalidArgument
    );
    std_fs::remove_file(&shallow_path).unwrap();
    check_repository(&git, &repo).await.unwrap();

    // 6. `require_commit` refuse format mismatch, OID nul, hex invalide et OID de blob.
    let sha256_oid = GitObjectId {
        format: GitObjectFormat::Sha256,
        hex: "a".repeat(64),
    };
    assert_eq!(
        require_commit(&git, &repo, GitObjectFormat::Sha1, &sha256_oid)
            .await
            .unwrap_err()
            .code,
        ErrorCode::InvalidArgument
    );
    let null_oid = GitObjectId::parse(GitObjectFormat::Sha1, &"0".repeat(40)).unwrap();
    assert_eq!(
        require_commit(&git, &repo, GitObjectFormat::Sha1, &null_oid)
            .await
            .unwrap_err()
            .code,
        ErrorCode::InvalidArgument
    );
    let malformed_oid = GitObjectId {
        format: GitObjectFormat::Sha1,
        hex: String::from("not-hex"),
    };
    assert_eq!(
        require_commit(&git, &repo, GitObjectFormat::Sha1, &malformed_oid)
            .await
            .unwrap_err()
            .code,
        ErrorCode::InvalidArgument
    );
    let blob_hex = git_run(&repo, &["hash-object", "-w", "fichier.txt"]);
    let blob_oid = GitObjectId::parse(GitObjectFormat::Sha1, &blob_hex).unwrap();
    assert_eq!(
        require_commit(&git, &repo, GitObjectFormat::Sha1, &blob_oid)
            .await
            .unwrap_err()
            .code,
        ErrorCode::InvalidArgument
    );
    require_commit(&git, &repo, GitObjectFormat::Sha1, &c1)
        .await
        .unwrap();

    // 7. `read_parents` sur commit racine puis commit enfant, et `output_line`.
    assert!(read_parents(&git, &repo, &c1).await.unwrap().is_empty());
    assert_eq!(read_parents(&git, &repo, &c2).await.unwrap(), vec![c1]);
    assert_eq!(output_line(b"abc\n"), Some("abc"));
    assert_eq!(output_line(b"abc"), None);
    assert_eq!(output_line(b"a\nb\n"), None);
    assert_eq!(output_line(&[0xff, b'\n']), None);
}

#[tokio::test]
async fn cldut_050_preparation_allocate_cree_worktree_detache_verrouille_sans_hooks_et_refuse_collision()
 {
    let (dir, repo, c1, c2, _c_div) = init_canonical_repo();
    let canon_dir = std_fs::canonicalize(dir.path()).unwrap();
    let payload = payload_for("refs/heads/main", &c1, &c2);

    // Dépôt hostile : hook `post-checkout` exécutable + `core.fsmonitor` pointant sur sentinelles.
    let sentinel_hook = canon_dir.join("sentinel-hook");
    let sentinel_fsmon = canon_dir.join("sentinel-fsmon");
    let hooks_dir = canon_dir.join("hooks");
    std_fs::create_dir_all(&hooks_dir).unwrap();
    let hook_file = hooks_dir.join("post-checkout");
    std_fs::write(
        &hook_file,
        format!("#!/bin/sh\necho pwn > '{}'\n", sentinel_hook.display()),
    )
    .unwrap();
    std_fs::set_permissions(&hook_file, PermissionsExt::from_mode(0o700)).unwrap();
    git_run(
        &repo,
        &["config", "core.hooksPath", hooks_dir.to_str().unwrap()],
    );
    git_run(
        &repo,
        &[
            "config",
            "core.fsmonitor",
            &format!("sh -c 'echo pwn > \"{}\"'", sentinel_fsmon.display()),
        ],
    );

    // 1. Allocation nominale créant la racine gérée puis seconde allocation dans la racine existante.
    let managed_root = canon_dir.join("managed-wts");
    let wt1 = managed_root.join("wt-1");
    allocate(&repo, &wt1, &payload)
        .await
        .map_err(|_| "allocate wt1 a échoué")
        .unwrap();
    assert!(wt1.join(".git").is_file());
    assert!(
        !wt1.join("fichier.txt").exists(),
        "--no-checkout ne doit pas extraire de fichiers"
    );
    assert!(
        !sentinel_hook.exists(),
        "core.hooksPath=/dev/null doit neutraliser le hook"
    );
    assert!(
        !sentinel_fsmon.exists(),
        "core.fsmonitor=false doit neutraliser fsmonitor"
    );

    let wt2 = managed_root.join("wt-2");
    allocate(&repo, &wt2, &payload)
        .await
        .map_err(|_| "allocate wt2 a échoué")
        .unwrap();
    assert!(wt2.join(".git").is_file());

    // 2. Collision : cible déjà occupée -> AllocationError::Unknown.
    let occupied = managed_root.join("occupied");
    std_fs::write(&occupied, b"existant").unwrap();
    assert!(matches!(
        allocate(&repo, &occupied, &payload).await,
        Err(AllocationError::Unknown)
    ));

    // 3. Parent lien symbolique ou fichier régulier refusé.
    let sym_parent = canon_dir.join("sym-parent");
    symlink(&managed_root, &sym_parent).unwrap();
    assert!(matches!(
        allocate(&repo, &sym_parent.join("wt-3"), &payload).await,
        Err(AllocationError::Unknown)
    ));

    let file_parent = canon_dir.join("file-parent");
    std_fs::write(&file_parent, b"pas un dossier").unwrap();
    assert!(
        ensure_managed_parent(&file_parent.join("wt-4"))
            .await
            .is_err()
    );
    assert!(ensure_managed_parent(Path::new("/")).await.is_err());

    // 4. Dépôt non canonique refusé avant écriture -> AllocationError::Refused.
    let alias_repo = canon_dir.join("alias-repo");
    symlink(&repo, &alias_repo).unwrap();
    assert!(matches!(
        allocate(&alias_repo, &managed_root.join("wt-5"), &payload).await,
        Err(AllocationError::Refused(_))
    ));
}
