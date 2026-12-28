// SPDX-License-Identifier: Apache-2.0
//! CLDB-636 : git update-ref doit passer --create-reflog -m unleash:<id> et git worktree add
//! --lock doit poser --reason unleash:<allocation_id>.

#![allow(clippy::doc_markdown)]
use std::path::Path;
use std::process::Command;

use unleash_domain::{MissionId, RunId};
use unleash_protocol::GitObjectFormat;
use unleash_protocol::GitObjectId;
use unleash_protocol::git_integration::{IntegrationStrategy, PrepareIntegrationPayload};
use uuid::Uuid;

use super::integration_publish::{
    GitCasPublishOutcome, execute_ref_cas_with_observer, reobserve_post_cas_real,
};
use crate::git_inspector::preparation;

fn git_cmd(repo: &Path, args: &[&str]) -> String {
    let out = Command::new("git")
        .arg("-C")
        .arg(repo)
        .env("GIT_AUTHOR_NAME", "Test")
        .env("GIT_AUTHOR_EMAIL", "t@example.com")
        .env("GIT_COMMITTER_NAME", "Test")
        .env("GIT_COMMITTER_EMAIL", "t@example.com")
        .args(args)
        .output()
        .expect("run git");
    assert!(
        out.status.success(),
        "git {:?} failed: {}",
        args,
        String::from_utf8_lossy(&out.stderr)
    );
    String::from_utf8_lossy(&out.stdout).trim().to_owned()
}

fn init_temp_repo() -> (tempfile::TempDir, GitObjectId, GitObjectId) {
    let dir = tempfile::tempdir().expect("tempdir");
    git_cmd(dir.path(), &["init", "--object-format=sha1", "-b", "main"]);
    std::fs::write(
        dir.path().join("a.txt"),
        b"v1
",
    )
    .unwrap();
    git_cmd(dir.path(), &["add", "a.txt"]);
    git_cmd(dir.path(), &["commit", "-m", "base"]);
    let old_oid = GitObjectId::parse(
        GitObjectFormat::Sha1,
        &git_cmd(dir.path(), &["rev-parse", "HEAD"]),
    )
    .unwrap();
    std::fs::write(
        dir.path().join("a.txt"),
        b"v2
",
    )
    .unwrap();
    git_cmd(dir.path(), &["add", "a.txt"]);
    git_cmd(dir.path(), &["commit", "-m", "v2"]);
    let new_oid = GitObjectId::parse(
        GitObjectFormat::Sha1,
        &git_cmd(dir.path(), &["rev-parse", "HEAD"]),
    )
    .unwrap();
    (dir, old_oid, new_oid)
}

fn git_reflog_subject(repo: &Path, target_ref: &str) -> String {
    let out = Command::new("git")
        .arg("-C")
        .arg(repo)
        .args(["reflog", "show", "-n", "1", "--format=%gs", target_ref])
        .output()
        .expect("git reflog");
    assert!(
        out.status.success(),
        "CLDB-636 : git reflog show a echoue (reflog absent ?) : {}",
        String::from_utf8_lossy(&out.stderr)
    );
    String::from_utf8_lossy(&out.stdout).trim().to_owned()
}

#[tokio::test]
async fn cldb_636_update_ref_ecrit_reflog_avec_prefixe_unleash() {
    let (dir, old_oid, new_oid) = init_temp_repo();
    let repo = dir.path();
    let target = "refs/heads/cldb636-target";
    git_cmd(repo, &["update-ref", target, &old_oid.hex]);

    let outcome = execute_ref_cas_with_observer(
        repo,
        target,
        Some(&old_oid),
        &new_oid,
        reobserve_post_cas_real,
    )
    .await;
    assert!(
        matches!(outcome, GitCasPublishOutcome::VerifiedSuccess { .. }),
        "CAS publish attendu VerifiedSuccess (obtenu: {outcome:?})"
    );
    let subj = git_reflog_subject(repo, target);
    assert!(
        subj.starts_with("unleash:"),
        "CLDB-636 : git update-ref de publication doit inscrire unleash:<id> dans le reflog (observe: {subj:?})"
    );

    let target2 = "refs/heads/cldb636-adopt";
    git_cmd(repo, &["update-ref", target2, &old_oid.hex]);
    crate::git_ref_adoption::apply_adoption_ref_cas(repo, target2, &old_oid, &new_oid)
        .await
        .expect("adoption CAS");
    let subj2 = git_reflog_subject(repo, target2);
    assert!(
        subj2.starts_with("unleash:"),
        "CLDB-636 : git_ref_adoption::apply_adoption_ref_cas doit inscrire unleash:<id> dans le reflog (observe: {subj2:?})"
    );
}

#[tokio::test]
async fn cldb_636_worktree_lock_porte_unleash_allocation_id() {
    let (dir, old_oid, source_oid) = init_temp_repo();
    let repo_buf = std::fs::canonicalize(dir.path()).expect("canonicalize repo");
    let repo = repo_buf.as_path();
    let target = "refs/heads/cldb636-prep";
    git_cmd(repo, &["update-ref", target, &old_oid.hex]);

    let alloc_id = Uuid::from_u128(0x6360_0001);
    let wt_parent = tempfile::tempdir().expect("wt parent");
    let wt_root = std::fs::canonicalize(wt_parent.path()).expect("canonicalize wt parent");
    let worktree = wt_root.join("worktrees").join(alloc_id.to_string());
    let payload = PrepareIntegrationPayload {
        repo_id: String::from("repo-636"),
        mission_id: MissionId::from_u128(0x6360_0002),
        source_oid,
        target_ref: target.to_owned(),
        expected_target_oid: old_oid,
        strategy: IntegrationStrategy::FfOnly,
        workflow_run_id: RunId::from_u128(0x6360_0003),
        policy_version: String::from("1"),
        required_validation_ids: Vec::new(),
    };
    assert!(
        preparation::allocate(repo, &worktree, &payload)
            .await
            .is_ok(),
        "preparation::allocate doit reussir"
    );

    let lock_file = repo
        .join(".git/worktrees")
        .join(alloc_id.to_string())
        .join("locked");
    let reason = std::fs::read_to_string(&lock_file).expect("read worktree locked reason");
    let expected = format!("unleash:{alloc_id}");
    assert_eq!(
        reason.trim(),
        expected,
        "CLDB-636 : le verrou du worktree doit porter unleash:<allocation_id> (observe: {reason:?})"
    );
}

#[tokio::test]
async fn cldb_636_depot_nu_cree_reflog_et_motif_unleash() {
    let (src_dir, old_oid, new_oid) = init_temp_repo();
    let bare_dir = tempfile::tempdir().expect("bare");
    git_cmd(bare_dir.path(), &["init", "--bare", "--object-format=sha1"]);
    git_cmd(
        bare_dir.path(),
        &["config", "core.logAllRefUpdates", "false"],
    );
    git_cmd(
        src_dir.path(),
        &[
            "push",
            bare_dir.path().to_str().unwrap(),
            "HEAD:refs/heads/base",
        ],
    );
    let bare = bare_dir.path();

    let target = "refs/heads/cldb636-bare-target";
    git_cmd(bare, &["update-ref", target, &old_oid.hex]);
    let outcome = execute_ref_cas_with_observer(
        bare,
        target,
        Some(&old_oid),
        &new_oid,
        reobserve_post_cas_real,
    )
    .await;
    assert!(
        matches!(outcome, GitCasPublishOutcome::VerifiedSuccess { .. }),
        "CAS publish en depot nu attendu VerifiedSuccess (obtenu: {outcome:?})"
    );
    let subj = git_reflog_subject(bare, target);
    assert!(
        subj.starts_with("unleash:"),
        "CLDB-636 : git update-ref en depot nu doit creer le reflog avec --create-reflog et unleash:* (observe: {subj:?})"
    );

    let created = "refs/heads/cldb636-bare-created";
    let outcome_create =
        execute_ref_cas_with_observer(bare, created, None, &new_oid, reobserve_post_cas_real).await;
    assert!(
        matches!(outcome_create, GitCasPublishOutcome::VerifiedSuccess { .. }),
        "creation de ref en depot nu attendue VerifiedSuccess (obtenu: {outcome_create:?})"
    );
    let subj_create = git_reflog_subject(bare, created);
    assert!(
        subj_create.starts_with("unleash:"),
        "CLDB-636 : creation de ref en depot nu doit creer le reflog unleash:* (observe: {subj_create:?})"
    );

    let adopt = "refs/heads/cldb636-bare-adopt";
    git_cmd(bare, &["update-ref", adopt, &old_oid.hex]);
    crate::git_ref_adoption::apply_adoption_ref_cas(bare, adopt, &old_oid, &new_oid)
        .await
        .expect("adoption CAS en depot nu");
    let subj_adopt = git_reflog_subject(bare, adopt);
    assert_eq!(
        subj_adopt, "unleash:adoption",
        "CLDB-636 : git_ref_adoption en depot nu doit creer le reflog unleash:adoption (observe: {subj_adopt:?})"
    );
}
