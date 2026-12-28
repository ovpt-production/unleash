// SPDX-License-Identifier: Apache-2.0
#![allow(clippy::too_many_lines)]
#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing
)]

use std::collections::HashSet;
use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::path::Path;

use tempfile::tempdir;
use tokio::io::AsyncReadExt;

use super::*;

fn run_git_fixture(dir: &Path, args: &[&str]) -> std::process::Output {
    let output = std::process::Command::new(GIT_PROGRAM)
        .current_dir(dir)
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env("GIT_CONFIG_GLOBAL", "")
        .env("GIT_TERMINAL_PROMPT", "0")
        .args(args)
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "git {args:?} a échoué : {}",
        String::from_utf8_lossy(&output.stderr)
    );
    output
}

fn init_committed_repo(dir: &Path, object_format: &str) -> String {
    run_git_fixture(
        dir,
        &[
            "init",
            "--quiet",
            &format!("--object-format={object_format}"),
            "--initial-branch=main",
        ],
    );
    fs::write(dir.join("tracked.txt"), b"contenu initial\n").unwrap();
    run_git_fixture(dir, &["add", "--", "tracked.txt"]);
    run_git_fixture(
        dir,
        &[
            "-c",
            "user.name=Fixture",
            "-c",
            "user.email=fixture@example.invalid",
            "commit",
            "--quiet",
            "-m",
            "initial",
        ],
    );
    let out = run_git_fixture(dir, &["rev-parse", "HEAD"]);
    String::from_utf8(out.stdout).unwrap().trim().to_owned()
}

async fn run_spawn_git_stdout(args: &[&str], dir: Option<&Path>) -> (bool, Vec<u8>) {
    let mut child = spawn_git(&arguments(args), dir).unwrap();
    let mut stdout = child.stdout.take().unwrap();
    let mut buf = Vec::new();
    stdout.read_to_end(&mut buf).await.unwrap();
    let status = child.wait().await.unwrap();
    (status.success(), buf)
}

#[tokio::test]
async fn cldut_050_depot_git_hostile_neutralise_fsmonitor_filtres_hooks_et_environnement() {
    let sandbox = tempdir().unwrap();
    let repo = sandbox.path().join("repo");
    fs::create_dir_all(&repo).unwrap();
    let _head = init_committed_repo(&repo, "sha1");

    let sentinels = sandbox.path().join("sentinels");
    fs::create_dir_all(&sentinels).unwrap();
    let sentinel_fsmon = sentinels.join("fsmonitor-ran");
    let sentinel_clean = sentinels.join("clean-ran");
    let sentinel_smudge = sentinels.join("smudge-ran");
    let sentinel_process = sentinels.join("process-ran");
    let sentinel_diff = sentinels.join("diff-ran");
    let sentinel_hook = sentinels.join("hook-ran");

    let hooks_dir = sandbox.path().join("hostile-hooks");
    fs::create_dir_all(&hooks_dir).unwrap();
    for hook_name in ["post-checkout", "pre-commit", "fsmonitor-watchman"] {
        let hook_path = hooks_dir.join(hook_name);
        fs::write(
            &hook_path,
            format!("#!/bin/sh\necho pwn > '{}'\n", sentinel_hook.display()),
        )
        .unwrap();
        fs::set_permissions(&hook_path, PermissionsExt::from_mode(0o700)).unwrap();
    }

    run_git_fixture(
        &repo,
        &[
            "config",
            "core.fsmonitor",
            &format!("sh -c 'echo pwn > \"{}\"'", sentinel_fsmon.display()),
        ],
    );
    run_git_fixture(
        &repo,
        &["config", "core.hooksPath", hooks_dir.to_str().unwrap()],
    );
    run_git_fixture(&repo, &["config", "protocol.allow", "always"]);
    run_git_fixture(
        &repo,
        &[
            "config",
            "diff.external",
            &format!("sh -c 'echo pwn > \"{}\"'", sentinel_diff.display()),
        ],
    );
    run_git_fixture(
        &repo,
        &[
            "config",
            "filter.hostile.clean",
            &format!("sh -c 'echo pwn > \"{}\"'", sentinel_clean.display()),
        ],
    );
    run_git_fixture(
        &repo,
        &[
            "config",
            "filter.hostile.smudge",
            &format!("sh -c 'echo pwn > \"{}\"'", sentinel_smudge.display()),
        ],
    );
    run_git_fixture(
        &repo,
        &[
            "config",
            "filter.hostile.process",
            &format!("sh -c 'echo pwn > \"{}\"'", sentinel_process.display()),
        ],
    );
    run_git_fixture(&repo, &["config", "filter.hostile.required", "true"]);
    fs::write(repo.join(".gitattributes"), b"*.txt filter=hostile\n").unwrap();
    fs::write(repo.join("tracked.txt"), b"modifie en lecture seule\n").unwrap();

    let canonical_repo = fs::canonicalize(&repo).unwrap();
    let managed: HashSet<String> = [canonical_repo.to_str().unwrap().to_owned()]
        .into_iter()
        .collect();

    let inventory = collect(&repo, Some(&managed)).await.unwrap();
    assert_eq!(inventory.object_format, GitObjectFormat::Sha1);
    assert_eq!(inventory.coverage.status, InventoryCoverageStatus::Complete);
    assert_eq!(inventory.items.len(), 1);
    assert_eq!(inventory.items[0].ownership, WorktreeOwnership::Managed);
    assert_eq!(inventory.items[0].dirty, WorktreeDirty::Dirty);

    // Aucun hook, fsmonitor, filtre ni diff externe du dépôt hostile ne doit avoir été exécuté.
    for sentinel in [
        &sentinel_fsmon,
        &sentinel_clean,
        &sentinel_smudge,
        &sentinel_process,
        &sentinel_diff,
        &sentinel_hook,
    ] {
        assert!(
            !sentinel.exists(),
            "une commande hostile du dépôt a été exécutée : {}",
            sentinel.display()
        );
    }

    // `spawn_git` nettoie l'environnement, neutralise la configuration globale/système et force
    // `core.fsmonitor=false` ainsi que `protocol.allow=never` par-dessus `.git/config`.
    let (ok_fsmon, out_fsmon) =
        run_spawn_git_stdout(&["config", "--get", "core.fsmonitor"], Some(&repo)).await;
    assert!(ok_fsmon);
    assert_eq!(out_fsmon, b"false\n");

    let (ok_proto, out_proto) =
        run_spawn_git_stdout(&["config", "--get", "protocol.allow"], Some(&repo)).await;
    assert!(ok_proto);
    assert_eq!(out_proto, b"never\n");

    let (_ok_global, out_global) =
        run_spawn_git_stdout(&["config", "--global", "--list"], None).await;
    assert!(
        out_global.is_empty(),
        "GIT_CONFIG_GLOBAL doit être neutralisé : {:?}",
        String::from_utf8_lossy(&out_global)
    );

    // Un pilote de filtre au nom hostile (contenant `=`) ne peut pas être neutralisé par `-c` :
    // l'inspecteur doit passer fail-closed en `WorktreeDirty::Unknown` et `Incomplete`.
    let config_path = repo.join(".git/config");
    let mut raw_cfg = fs::read_to_string(&config_path).unwrap();
    raw_cfg.push_str("\n[filter \"bad=name\"]\n\tclean = echo pwn\n");
    fs::write(&config_path, raw_cfg).unwrap();

    let hostile_filter_inv = collect(&repo, None).await.unwrap();
    assert_eq!(
        hostile_filter_inv.coverage.status,
        InventoryCoverageStatus::Incomplete
    );
    assert_eq!(hostile_filter_inv.items.len(), 1);
    assert_eq!(hostile_filter_inv.items[0].dirty, WorktreeDirty::Unknown);
    assert_eq!(
        hostile_filter_inv.items[0].ownership,
        WorktreeOwnership::Unknown
    );
}

#[tokio::test]
async fn cldut_050_collect_gere_unborn_sous_module_sha256_et_sous_repertoire_refuse() {
    // 1. Un sous-répertoire d'un dépôt Git est refusé : jamais de remontée vers un `.git` parent.
    let parent_repo = tempdir().unwrap();
    let head_oid = init_committed_repo(parent_repo.path(), "sha1");
    let nested = parent_repo.path().join("sous-dossier/profond");
    fs::create_dir_all(&nested).unwrap();
    assert_eq!(
        ensure_repository_root(&nested),
        Err(InventoryError::UnreadableRepository)
    );

    // Dépôt bare incomplet sans `objects` refusé.
    let bare_incomplete = tempdir().unwrap();
    fs::write(
        bare_incomplete.path().join("HEAD"),
        "ref: refs/heads/main\n",
    )
    .unwrap();
    fs::create_dir(bare_incomplete.path().join("refs")).unwrap();
    assert_eq!(
        ensure_repository_root(bare_incomplete.path()),
        Err(InventoryError::UnreadableRepository)
    );

    // 2. Dépôt propre sans sous-module : `Clean` puis ajout d'un gitlink `160000` -> `Unknown`.
    let clean_inv = collect(parent_repo.path(), Some(&HashSet::new()))
        .await
        .unwrap();
    assert_eq!(clean_inv.coverage.status, InventoryCoverageStatus::Complete);
    assert_eq!(clean_inv.items[0].dirty, WorktreeDirty::Clean);

    run_git_fixture(
        parent_repo.path(),
        &[
            "update-index",
            "--add",
            "--cacheinfo",
            &format!("160000,{head_oid},vendor-submod"),
        ],
    );
    let gitlink_inv = collect(parent_repo.path(), Some(&HashSet::new()))
        .await
        .unwrap();
    assert_eq!(
        gitlink_inv.coverage.status,
        InventoryCoverageStatus::Incomplete
    );
    assert_eq!(gitlink_inv.items[0].dirty, WorktreeDirty::Unknown);

    // 3. Branche unborn (0 commit) : propre, puis fichier non suivi, puis indexé, puis modifié.
    let unborn = tempdir().unwrap();
    run_git_fixture(
        unborn.path(),
        &[
            "init",
            "--quiet",
            "--object-format=sha1",
            "--initial-branch=main",
        ],
    );
    let inv_empty = collect(unborn.path(), Some(&HashSet::new())).await.unwrap();
    assert_eq!(inv_empty.items[0].head_oid, None);
    assert_eq!(inv_empty.items[0].dirty, WorktreeDirty::Clean);

    fs::write(unborn.path().join("nouveau.txt"), b"v1\n").unwrap();
    let inv_untracked = collect(unborn.path(), Some(&HashSet::new())).await.unwrap();
    assert_eq!(inv_untracked.items[0].dirty, WorktreeDirty::Dirty);

    run_git_fixture(unborn.path(), &["add", "--", "nouveau.txt"]);
    let inv_staged = collect(unborn.path(), Some(&HashSet::new())).await.unwrap();
    assert_eq!(inv_staged.items[0].dirty, WorktreeDirty::Dirty);

    fs::write(unborn.path().join("nouveau.txt"), b"v2-non-indexe\n").unwrap();
    let inv_unstaged = collect(unborn.path(), Some(&HashSet::new())).await.unwrap();
    assert_eq!(inv_unstaged.items[0].dirty, WorktreeDirty::Dirty);

    // 4. Dépôt SHA-256 propre reconnu avec son format d'objet exact.
    let sha256_repo = tempdir().unwrap();
    let _head256 = init_committed_repo(sha256_repo.path(), "sha256");
    let inv256 = collect(sha256_repo.path(), Some(&HashSet::new()))
        .await
        .unwrap();
    assert_eq!(inv256.object_format, GitObjectFormat::Sha256);
    assert_eq!(inv256.coverage.status, InventoryCoverageStatus::Complete);
    assert_eq!(inv256.items[0].dirty, WorktreeDirty::Clean);

    // 5. `filter_overrides` (durci CLDB-116) neutralise tous les filtres/hooks et refuse `=` ou préfixe inconnu.
    assert_eq!(
        filter_overrides(b"\nfilter.ok_1.clean\n\n").map(|v| v.len()),
        Some(8)
    );
    assert_eq!(
        filter_overrides(b"filter.evil;touch.clean\n").map(|v| v.len()),
        Some(8)
    );
    assert_eq!(filter_overrides(b"filter.a=b.clean\n"), None);
    assert_eq!(filter_overrides(b"core.fsmonitor.cmd\n"), None);
}
