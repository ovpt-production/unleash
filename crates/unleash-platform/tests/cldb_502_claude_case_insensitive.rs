// SPDX-License-Identifier: Apache-2.0
//! CLDB-502: protection insensible à la casse du répertoire .claude.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use std::path::Path;

use unleash_platform::PlatformError;
use unleash_platform::paths::assert_not_under_claude;
use unleash_platform::rendezvous::write_private_file_atomic;

#[test]
fn cldb_502_refuses_uppercase_and_mixed_case_claude_directory() {
    let root = std::env::temp_dir().join(format!("cldb-502-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&root);
    let claude_dir = root.join(".claude");
    std::fs::create_dir_all(&claude_dir).unwrap();

    for candidate in [
        Path::new("/tmp/proj/.CLAUDE/state").to_path_buf(),
        root.join(".CLAUDE/state"),
        root.join(".Claude/db.sqlite"),
        root.join(".cLaUdE/nested/file.txt"),
    ] {
        let err = assert_not_under_claude(&candidate).expect_err(&format!(
            "CLDB-502: assert_not_under_claude doit refuser un segment .claude quelle que soit la casse ({})",
            candidate.display()
        ));
        assert!(
            matches!(err, PlatformError::ForbiddenDocumentationPath { .. }),
            "CLDB-502: attendu ForbiddenDocumentationPath pour {}, obtenu: {err:?}",
            candidate.display()
        );
    }

    // Frontiere reelle d'ecriture : write_private_file_atomic ne doit pas ecrire dans .claude via .CLAUDE.
    let target_upper = root.join(".CLAUDE/injected.txt");
    let write_err = write_private_file_atomic(&target_upper, b"interdit")
        .expect_err("CLDB-502: write_private_file_atomic doit refuser une ecriture sous .CLAUDE/");
    assert!(matches!(
        write_err,
        PlatformError::ForbiddenDocumentationPath { .. }
    ));
    assert!(
        !claude_dir.join("injected.txt").exists(),
        "CLDB-502: aucun fichier ne doit etre ecrit dans .claude/ via .CLAUDE/"
    );

    // Temoins legitimes : un dossier normal ou simplement prefixe reste autorise.
    assert_not_under_claude(&root.join("data/state")).expect("temoin: data/state autorise");
    assert_not_under_claude(&root.join(".claude_backup/state"))
        .expect("temoin: .claude_backup autorise");

    let _ = std::fs::remove_dir_all(&root);
}
