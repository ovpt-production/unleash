// SPDX-License-Identifier: Apache-2.0
#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing
)]

use std::fs;
use std::os::unix::fs::{PermissionsExt, symlink};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

use super::*;

static TEMP_SEQ: AtomicU64 = AtomicU64::new(0);

struct ShortTempDir(PathBuf);

impl ShortTempDir {
    fn new() -> Self {
        let id = TEMP_SEQ.fetch_add(1, Ordering::Relaxed);
        let pid = std::process::id() & 0xfff;
        let dir = std::env::temp_dir().join(format!("c5{pid:x}{id}"));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        Self(dir)
    }

    fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for ShortTempDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

#[test]
fn cldut_050_rendezvous_longueur_socket_ancetres_symlinks_et_qualification_racine() {
    // 1. `validate_unix_socket_path_len` : `.claude`, vide, NUL, sans nom, trop long brut et canonique.
    assert!(matches!(
        validate_unix_socket_path_len(Path::new("/tmp/.claude/a.sock")),
        Err(PlatformError::ForbiddenDocumentationPath { .. })
    ));
    assert!(matches!(
        validate_unix_socket_path_len(Path::new("")),
        Err(PlatformError::InvalidPath { .. })
    ));
    assert!(matches!(
        validate_unix_socket_path_len(Path::new("/tmp/a\0b.sock")),
        Err(PlatformError::InvalidPath { .. })
    ));
    assert!(matches!(
        validate_unix_socket_path_len(Path::new("/")),
        Err(PlatformError::InvalidPath { .. })
    ));
    assert!(matches!(
        validate_unix_socket_path_len(Path::new("/tmp/..")),
        Err(PlatformError::InvalidPath { .. })
    ));
    let long_raw = PathBuf::from(format!("/tmp/{}.sock", "a".repeat(100)));
    assert!(matches!(
        validate_unix_socket_path_len(&long_raw),
        Err(PlatformError::SocketPathTooLong { .. })
    ));

    // Expansion canonique > 103 octets alors que le chemin brut reste <= 103 octets
    // (longueur calculee dynamiquement pour rester valide quel que soit TMPDIR, y compris /tmp).
    let tmp = ShortTempDir::new();
    let canon_tmp_len = fs::canonicalize(tmp.path()).unwrap().as_os_str().len();
    let needed_dir_len = MAX_UNIX_SOCKET_PATH_BYTES
        .saturating_sub(canon_tmp_len)
        .saturating_add(8);
    let deep = tmp.path().join("d".repeat(needed_dir_len));
    fs::create_dir(&deep).unwrap();
    assert!(
        fs::canonicalize(&deep)
            .unwrap()
            .join("a.sock")
            .as_os_str()
            .len()
            > MAX_UNIX_SOCKET_PATH_BYTES
    );
    let short_link = tmp.path().join("s");
    symlink(&deep, &short_link).unwrap();
    let via_link = short_link.join("a.sock");
    assert!(via_link.as_os_str().len() <= MAX_UNIX_SOCKET_PATH_BYTES);
    assert!(matches!(
        validate_unix_socket_path_len(&via_link),
        Err(PlatformError::SocketPathTooLong { .. })
    ));

    let valid_sock = tmp.path().join("a.sock");
    validate_unix_socket_path_len(&valid_sock).unwrap();

    // 2. `check_ancestor_symlinks` refuse tout ancêtre lien symbolique non root et accepte un chemin sain.
    assert!(matches!(
        check_ancestor_symlinks(&short_link.join("nested/file")),
        Err(PlatformError::SymlinkNotAllowed { .. })
    ));
    check_ancestor_symlinks(&deep.join("futur/enfant")).unwrap();

    // 3. `qualify_runtime_root` & `create_rendezvous_dir_in_qualified_root`.
    let uid = effective_uid();
    assert!(matches!(
        qualify_runtime_root(&tmp.path().join("absent"), uid),
        Err(PlatformError::RuntimeRootUnavailable { .. })
    ));
    assert!(matches!(
        qualify_runtime_root(&short_link, uid),
        Err(PlatformError::RuntimeRootUnavailable { .. })
    ));
    let reg_file = tmp.path().join("fichier");
    fs::write(&reg_file, b"x").unwrap();
    assert!(matches!(
        qualify_runtime_root(&reg_file, uid),
        Err(PlatformError::RuntimeRootUnavailable { .. })
    ));
    let nested_under_sym = deep.join("rt");
    fs::create_dir(&nested_under_sym).unwrap();
    fs::set_permissions(&nested_under_sym, PermissionsExt::from_mode(0o700)).unwrap();
    assert!(matches!(
        qualify_runtime_root(&short_link.join("rt"), uid),
        Err(PlatformError::RuntimeRootUnavailable { .. })
    ));
    assert!(matches!(
        qualify_runtime_root(&nested_under_sym, uid.wrapping_add(1)),
        Err(PlatformError::RuntimeRootUnavailable { .. })
    ));
    let bad_mode = tmp.path().join("rt755");
    fs::create_dir(&bad_mode).unwrap();
    fs::set_permissions(&bad_mode, PermissionsExt::from_mode(0o755)).unwrap();
    assert!(matches!(
        qualify_runtime_root(&bad_mode, uid),
        Err(PlatformError::RuntimeRootUnavailable { .. })
    ));

    let good_root = tmp.path().join("rt700");
    fs::create_dir(&good_root).unwrap();
    fs::set_permissions(&good_root, PermissionsExt::from_mode(0o700)).unwrap();
    qualify_runtime_root(&good_root, uid).unwrap();

    create_rendezvous_dir_in_qualified_root(&good_root).unwrap();
    // Second appel sur sous-répertoire déjà existant : simple revalidation.
    create_rendezvous_dir_in_qualified_root(&good_root).unwrap();
    assert!(matches!(
        create_rendezvous_dir_in_qualified_root(&tmp.path().join("disparue")),
        Err(PlatformError::RuntimeRootUnavailable { .. })
    ));
}

#[test]
fn cldut_050_rendezvous_validation_repertoire_socket_et_fichiers_prives_atomiques() {
    let tmp = ShortTempDir::new();

    // 1. `validate_rendezvous_dir` : absent, symlink, fichier, mode 0755, puis 0700 valide.
    let missing = tmp.path().join("no");
    assert!(matches!(
        validate_rendezvous_dir(&missing),
        Err(PlatformError::NotFound { .. })
    ));
    let not_dir = tmp.path().join("f");
    fs::write(&not_dir, b"x").unwrap();
    assert!(matches!(
        validate_rendezvous_dir(&not_dir),
        Err(PlatformError::NotADirectory { .. })
    ));
    let rdv = tmp.path().join("r");
    fs::create_dir(&rdv).unwrap();
    fs::set_permissions(&rdv, PermissionsExt::from_mode(0o755)).unwrap();
    assert!(matches!(
        validate_rendezvous_dir(&rdv),
        Err(PlatformError::InsecurePermissions {
            expected_mode: 0o700,
            actual_mode: 0o755,
            ..
        })
    ));
    fs::set_permissions(&rdv, PermissionsExt::from_mode(0o700)).unwrap();
    validate_rendezvous_dir(&rdv).unwrap();

    let sym_rdv = tmp.path().join("lr");
    symlink(&rdv, &sym_rdv).unwrap();
    assert!(matches!(
        validate_rendezvous_dir(&sym_rdv),
        Err(PlatformError::SymlinkNotAllowed { .. })
    ));

    // 2. `validate_socket_file` : absent, symlink, fichier régulier, socket 0644, puis 0600 valide.
    let sock = rdv.join("a.sock");
    assert!(matches!(
        validate_socket_file(&sock),
        Err(PlatformError::NotFound { .. })
    ));
    let reg_as_sock = rdv.join("reg.sock");
    fs::write(&reg_as_sock, b"x").unwrap();
    assert!(matches!(
        validate_socket_file(&reg_as_sock),
        Err(PlatformError::NotASocket { .. })
    ));
    let sym_sock = rdv.join("sym.sock");
    symlink(&reg_as_sock, &sym_sock).unwrap();
    assert!(matches!(
        validate_socket_file(&sym_sock),
        Err(PlatformError::SymlinkNotAllowed { .. })
    ));

    let listener = bind_private_unix_listener(&sock).unwrap();
    validate_socket_file(&sock).unwrap();
    fs::set_permissions(&sock, PermissionsExt::from_mode(0o644)).unwrap();
    assert!(matches!(
        validate_socket_file(&sock),
        Err(PlatformError::InsecurePermissions {
            expected_mode: 0o600,
            actual_mode: 0o644,
            ..
        })
    ));
    drop(listener);

    // 3. `write_private_file_atomic` & `read_private_file_to_string`.
    let nested_file = tmp.path().join("sub/priv.txt");
    assert_eq!(read_private_file_to_string(&nested_file).unwrap(), None);
    write_private_file_atomic(&nested_file, b"premiere").unwrap();
    assert_eq!(
        fs::symlink_metadata(&nested_file).unwrap().mode() & 0o7777,
        0o600
    );
    assert_eq!(
        read_private_file_to_string(&nested_file)
            .unwrap()
            .as_deref(),
        Some("premiere")
    );
    // Réécriture dans parent déjà existant.
    write_private_file_atomic(&nested_file, b"seconde").unwrap();
    assert_eq!(
        read_private_file_to_string(&nested_file)
            .unwrap()
            .as_deref(),
        Some("seconde")
    );

    // Refus symlink cible à l'écriture et à la lecture, et refus répertoire à la lecture.
    let sym_file = tmp.path().join("sub/lien.txt");
    symlink(&nested_file, &sym_file).unwrap();
    assert!(matches!(
        write_private_file_atomic(&sym_file, b"x"),
        Err(PlatformError::SymlinkNotAllowed { .. })
    ));
    assert!(matches!(
        read_private_file_to_string(&sym_file),
        Err(PlatformError::SymlinkNotAllowed { .. })
    ));
    assert!(matches!(
        read_private_file_to_string(&rdv),
        Err(PlatformError::NotARegularFile { .. })
    ));
    assert!(matches!(
        write_private_file_atomic(&tmp.path().join(".claude/f"), b"x"),
        Err(PlatformError::ForbiddenDocumentationPath { .. })
    ));
}

#[test]
fn cldut_050_rendezvous_read_admin_credential_valide_droits_type_et_longueur() {
    let tmp = ShortTempDir::new();
    let rdv = tmp.path().join("r");
    fs::create_dir(&rdv).unwrap();
    fs::set_permissions(&rdv, PermissionsExt::from_mode(0o700)).unwrap();

    // 1. Absent -> Ok(None).
    assert!(read_admin_credential(&rdv).unwrap().is_none());

    // 2. Preuve synthétique valide de 64 octets ASCII en mode 0600.
    let proof_path = rdv.join(ADMIN_PROOF_FILENAME);
    let synthetic_proof = format!("{}{}", "a".repeat(32), "b".repeat(32));
    fs::write(&proof_path, synthetic_proof.as_bytes()).unwrap();
    fs::set_permissions(&proof_path, PermissionsExt::from_mode(0o600)).unwrap();
    let loaded = read_admin_credential(&rdv).unwrap().unwrap();
    assert_eq!(loaded.as_str(), synthetic_proof);

    // 3. Mode 0644 refusé.
    fs::set_permissions(&proof_path, PermissionsExt::from_mode(0o644)).unwrap();
    assert!(matches!(
        read_admin_credential(&rdv),
        Err(PlatformError::InsecurePermissions {
            expected_mode: 0o600,
            actual_mode: 0o644,
            ..
        })
    ));

    // 4. Longueur invalide (63 ou 65 octets) et octets non-ASCII refusés.
    fs::set_permissions(&proof_path, PermissionsExt::from_mode(0o600)).unwrap();
    for bad_bytes in [vec![b'a'; 63], vec![b'a'; 65], vec![0xff; 64]] {
        fs::write(&proof_path, &bad_bytes).unwrap();
        assert!(matches!(
            read_admin_credential(&rdv),
            Err(PlatformError::InvalidPath { .. })
        ));
    }

    // 5. Sous-répertoire nommé `admin-proof` -> NotARegularFile.
    fs::remove_file(&proof_path).unwrap();
    fs::create_dir(&proof_path).unwrap();
    assert!(matches!(
        read_admin_credential(&rdv),
        Err(PlatformError::NotARegularFile { .. })
    ));

    // 6. Lien symbolique nommé `admin-proof` -> OsCall (O_NOFOLLOW / ELOOP).
    fs::remove_dir(&proof_path).unwrap();
    let target = tmp.path().join("other");
    fs::write(&target, synthetic_proof.as_bytes()).unwrap();
    symlink(&target, &proof_path).unwrap();
    assert!(matches!(
        read_admin_credential(&rdv),
        Err(PlatformError::OsCall { .. })
    ));
}
