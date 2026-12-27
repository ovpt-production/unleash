// SPDX-License-Identifier: Apache-2.0
#![expect(
    clippy::unwrap_used,
    reason = "Assertions deterministes de tests unitaires CLDUT-039"
)]

use std::fs;
use std::time::Duration;

use sha2::{Digest as _, Sha256};
use tempfile::tempdir;

use super::*;

#[test]
fn cldut_039_echange_atomique_cross_dir_permissions_et_verification_executable() {
    let target_dir = tempdir().unwrap();
    let staged_dir = tempdir().unwrap();

    let missing_target = target_dir.path().join("absent-target");
    assert!(matches!(
        ensure_regular_file(&missing_target, "stat_target", true),
        Err(UpdateError::TargetNotFound(_))
    ));
    assert!(matches!(
        ensure_regular_file(&missing_target, "stat_staged", false),
        Err(UpdateError::Io { .. })
    ));
    assert!(matches!(
        ensure_regular_file(target_dir.path(), "stat_target", true),
        Err(UpdateError::InvalidTargetPath(_))
    ));

    // Echange cross-directory (prepare_same_dir_source copie vers target_parent) + verification post-echange.
    let target = target_dir.path().join("unleash-bin");
    let staged = staged_dir.path().join("unleash-new.bin");
    let old_script = b"#!/bin/sh\nexit 0\n";
    let new_script = b"#!/bin/sh\nexit 0\n# v2\n";
    let new_sha = hex::encode(Sha256::digest(new_script));
    fs::write(&target, old_script).unwrap();
    fs::write(&staged, new_script).unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt as _;
        fs::set_permissions(&target, fs::Permissions::from_mode(0o755)).unwrap();
    }

    let receipt = apply_atomic_update_with_timestamp(&target, &staged, &new_sha, 4242, |p| {
        verify_executable_post_swap(p, true, &[], Duration::from_secs(2))
    })
    .unwrap();
    assert!(receipt.backup_cleaned);
    assert_eq!(receipt.installed_sha256, new_sha);
    assert_eq!(fs::read(&target).unwrap(), new_script);
    assert!(!receipt.backup_path.exists());

    // verify_post_swap rejette toute divergence d'empreinte apres echange.
    let mismatch = verify_post_swap(&target, &"0".repeat(64), |_| Ok(())).unwrap_err();
    assert!(mismatch.contains("divergente"));

    // verify_executable_post_swap : repertoire, fichier vide, non executable, code retour non nul, require_executable=false.
    assert!(
        verify_executable_post_swap(target_dir.path(), true, &[], Duration::from_secs(1)).is_err()
    );
    let empty_file = target_dir.path().join("empty.bin");
    fs::write(&empty_file, b"").unwrap();
    assert!(verify_executable_post_swap(&empty_file, true, &[], Duration::from_secs(1)).is_err());

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt as _;
        let non_exec = target_dir.path().join("nonexec.sh");
        fs::write(&non_exec, b"#!/bin/sh\nexit 0\n").unwrap();
        fs::set_permissions(&non_exec, fs::Permissions::from_mode(0o644)).unwrap();
        let non_exec_err =
            verify_executable_post_swap(&non_exec, true, &[], Duration::from_secs(1)).unwrap_err();
        assert!(non_exec_err.contains("exécutables"), "got: {non_exec_err}");

        // require_executable=false mais executable valide -> Ok ; code de sortie non nul -> Err.
        let ok_script = target_dir.path().join("ok.sh");
        fs::write(&ok_script, b"#!/bin/sh\nexit 0\n").unwrap();
        fs::set_permissions(&ok_script, fs::Permissions::from_mode(0o755)).unwrap();
        assert!(
            verify_executable_post_swap(&ok_script, false, &[], Duration::from_secs(1)).is_ok()
        );

        let fail_script = target_dir.path().join("fail.sh");
        fs::write(&fail_script, b"#!/bin/sh\nexit 7\n").unwrap();
        fs::set_permissions(&fail_script, fs::Permissions::from_mode(0o755)).unwrap();
        let err = verify_executable_post_swap(&fail_script, true, &[], Duration::from_secs(1))
            .unwrap_err();
        assert!(err.contains("statut"));
    }
}

#[test]
fn cldut_039_reconciliation_orphelins_empreinte_et_restauration() {
    let dir = tempdir().unwrap();
    let target = dir.path().join("unleash");
    let active_bytes = b"active-v2";
    fs::write(&target, active_bytes).unwrap();

    // 1. Aucun orphelin -> NoneFound (y compris si un fichier .rollback.nonnumerique existe).
    let non_numeric = dir.path().join("unleash.rollback.not_a_number");
    fs::write(&non_numeric, b"ignore").unwrap();
    assert_eq!(
        reconcile_orphan_rollbacks(&target, None).unwrap(),
        OrphanReconciliation::NoneFound
    );

    // 2. Cible corrompue face a expected_active_sha256 -> ChecksumMismatch et sauvegarde PRESERVEE.
    let backup_100 = dir.path().join("unleash.rollback.100");
    fs::write(&backup_100, b"previous-v1").unwrap();
    assert!(matches!(
        reconcile_orphan_rollbacks(&target, Some(&"f".repeat(64))),
        Err(UpdateError::ChecksumMismatch { .. })
    ));
    assert!(
        backup_100.exists(),
        "la sauvegarde doit etre conservee si la cible est corrompue"
    );

    // 3. Sans empreinte exigee -> nettoyage des sauvegardes perimees.
    assert_eq!(
        reconcile_orphan_rollbacks(&target, None).unwrap(),
        OrphanReconciliation::CleanedStaleBackups {
            removed_paths: vec![backup_100.clone()],
        }
    );
    assert!(!backup_100.exists());

    // 4. Cible absente avec deux sauvegardes -> restaure la plus recente (200) et supprime la plus ancienne (100).
    fs::remove_file(&target).unwrap();
    let older = dir.path().join("unleash.rollback.100");
    let newer = dir.path().join("unleash.rollback.200");
    fs::write(&older, b"very-old").unwrap();
    fs::write(&newer, b"latest-good").unwrap();
    assert_eq!(
        reconcile_orphan_rollbacks(&target, None).unwrap(),
        OrphanReconciliation::RestoredInterruptedTarget {
            restored_from: newer.clone(),
        }
    );
    assert_eq!(fs::read(&target).unwrap(), b"latest-good");
    assert!(!older.exists());
    assert!(!newer.exists());

    // 5. Cible non-reguliere (symlink) -> refusee.
    #[cfg(unix)]
    {
        fs::remove_file(&target).unwrap();
        let real = dir.path().join("real-file");
        fs::write(&real, b"real").unwrap();
        std::os::unix::fs::symlink(&real, &target).unwrap();
        let stale = dir.path().join("unleash.rollback.300");
        fs::write(&stale, b"stale").unwrap();
        assert!(matches!(
            reconcile_orphan_rollbacks(&target, None),
            Err(UpdateError::InvalidTargetPath(_))
        ));
    }
}
