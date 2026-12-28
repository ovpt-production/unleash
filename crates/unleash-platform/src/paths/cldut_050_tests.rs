// SPDX-License-Identifier: Apache-2.0
#![allow(clippy::too_many_lines)]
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

struct LocalTempDir(PathBuf);

impl LocalTempDir {
    fn new(tag: &str) -> Self {
        let id = TEMP_SEQ.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!("c50p-{tag}-{}-{id}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        Self(dir)
    }

    fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for LocalTempDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

#[test]
fn cldut_050_paths_resolve_for_adr14_override_xdg_et_rendezvous_immunise() {
    // 1. macOS nominal et `with_data_root_override`.
    let mac_env = EnvSnapshot {
        home: Some(PathBuf::from("/Users/fixture")),
        ..EnvSnapshot::default()
    };
    let mac = PlatformPaths::resolve_for(PlatformOsKind::MacOs, &mac_env).unwrap();
    assert_eq!(
        mac.config_dir,
        PathBuf::from("/Users/fixture/Library/Application Support/Unleash/config")
    );
    assert_eq!(
        mac.data_dir,
        PathBuf::from("/Users/fixture/Library/Application Support/Unleash/data")
    );
    assert_eq!(
        mac.default_worktrees_dir,
        PathBuf::from("/Users/fixture/Library/Application Support/Unleash/data/worktrees")
    );
    assert_eq!(
        mac.logs_dir,
        PathBuf::from("/Users/fixture/Library/Logs/Unleash")
    );
    assert_eq!(
        mac.cache_dir,
        PathBuf::from("/Users/fixture/Library/Caches/Unleash")
    );

    let overridden = mac
        .with_data_root_override(Path::new("/var/lib/unleash-custom"))
        .unwrap();
    assert_eq!(overridden.config_dir, mac.config_dir);
    assert_eq!(
        overridden.data_dir,
        PathBuf::from("/var/lib/unleash-custom")
    );
    assert_eq!(
        overridden.artifacts_dir,
        PathBuf::from("/var/lib/unleash-custom/artifacts")
    );
    assert_eq!(
        overridden.browser_runtimes_dir,
        PathBuf::from("/var/lib/unleash-custom/runtimes/browser")
    );
    assert!(matches!(
        mac.with_data_root_override(Path::new("relatif/data")),
        Err(PlatformError::InvalidPath { .. })
    ));
    assert!(matches!(
        mac.with_data_root_override(Path::new("/tmp/ws/.claude/data")),
        Err(PlatformError::ForbiddenDocumentationPath { .. })
    ));

    // 2. Linux par défaut (y compris XDG vide/espaces) puis surcharges XDG valides.
    let linux_default_env = EnvSnapshot {
        home: Some(PathBuf::from("/home/fixture")),
        xdg_config_home: Some(String::from("   ")),
        ..EnvSnapshot::default()
    };
    let linux_def = PlatformPaths::resolve_for(PlatformOsKind::Linux, &linux_default_env).unwrap();
    assert_eq!(
        linux_def.config_dir,
        PathBuf::from("/home/fixture/.config/unleash")
    );
    assert_eq!(
        linux_def.data_dir,
        PathBuf::from("/home/fixture/.local/share/unleash")
    );
    assert_eq!(
        linux_def.logs_dir,
        PathBuf::from("/home/fixture/.local/state/unleash/logs")
    );
    assert_eq!(
        linux_def.cache_dir,
        PathBuf::from("/home/fixture/.cache/unleash")
    );

    let linux_xdg_env = EnvSnapshot {
        home: Some(PathBuf::from("/home/fixture")),
        xdg_config_home: Some(String::from("/opt/xdg/cfg")),
        xdg_data_home: Some(String::from("/opt/xdg/data")),
        xdg_state_home: Some(String::from("/opt/xdg/state")),
        xdg_cache_home: Some(String::from("/opt/xdg/cache")),
        ..EnvSnapshot::default()
    };
    let linux_xdg = PlatformPaths::resolve_for(PlatformOsKind::Linux, &linux_xdg_env).unwrap();
    assert_eq!(linux_xdg.config_dir, PathBuf::from("/opt/xdg/cfg/unleash"));
    assert_eq!(linux_xdg.data_dir, PathBuf::from("/opt/xdg/data/unleash"));
    assert_eq!(
        linux_xdg.logs_dir,
        PathBuf::from("/opt/xdg/state/unleash/logs")
    );
    assert_eq!(linux_xdg.cache_dir, PathBuf::from("/opt/xdg/cache/unleash"));

    // 3. Rejets de HOME absent, relatif ou `.claude`, et de XDG relatif, `..` ou `.claude`.
    assert!(matches!(
        PlatformPaths::resolve_for(PlatformOsKind::Linux, &EnvSnapshot::default()),
        Err(PlatformError::InvalidPath { .. })
    ));
    assert!(matches!(
        PlatformPaths::resolve_for(
            PlatformOsKind::MacOs,
            &EnvSnapshot {
                home: Some(PathBuf::from("home/relatif")),
                ..EnvSnapshot::default()
            }
        ),
        Err(PlatformError::InvalidPath { .. })
    ));
    assert!(matches!(
        PlatformPaths::resolve_for(
            PlatformOsKind::Linux,
            &EnvSnapshot {
                home: Some(PathBuf::from("/tmp/.claude")),
                ..EnvSnapshot::default()
            }
        ),
        Err(PlatformError::ForbiddenDocumentationPath { .. })
    ));
    for bad_xdg in ["relatif/xdg", "/opt/xdg/../escape"] {
        assert!(matches!(
            PlatformPaths::resolve_for(
                PlatformOsKind::Linux,
                &EnvSnapshot {
                    home: Some(PathBuf::from("/home/fixture")),
                    xdg_data_home: Some(bad_xdg.to_owned()),
                    ..EnvSnapshot::default()
                }
            ),
            Err(PlatformError::InvalidPath { .. })
        ));
    }
    assert!(matches!(
        PlatformPaths::resolve_for(
            PlatformOsKind::Linux,
            &EnvSnapshot {
                home: Some(PathBuf::from("/home/fixture")),
                xdg_cache_home: Some(String::from("/opt/proj/.claude/cache")),
                ..EnvSnapshot::default()
            }
        ),
        Err(PlatformError::ForbiddenDocumentationPath { .. })
    ));

    // 4. `canonical_rendezvous_dir_with` ignore totalement `XDG_RUNTIME_DIR` et `TMPDIR`.
    let env_a = EnvSnapshot {
        home: Some(PathBuf::from("/home/a")),
        xdg_runtime_dir: Some(String::from("/tmp/hostile-a")),
        tmpdir: Some(String::from("/tmp/hostile-tmp-a")),
        ..EnvSnapshot::default()
    };
    let env_b = EnvSnapshot {
        home: Some(PathBuf::from("/home/b")),
        xdg_runtime_dir: Some(String::from("/tmp/hostile-b")),
        tmpdir: Some(String::from("/tmp/hostile-tmp-b")),
        ..EnvSnapshot::default()
    };
    assert_eq!(
        canonical_rendezvous_dir_with(PlatformOsKind::Linux, 4242, &env_a).unwrap(),
        PathBuf::from("/run/user/4242/unleash")
    );
    assert_eq!(
        canonical_rendezvous_dir_with(PlatformOsKind::Linux, 4242, &env_a).unwrap(),
        canonical_rendezvous_dir_with(PlatformOsKind::Linux, 4242, &env_b).unwrap()
    );
    assert_eq!(
        canonical_rendezvous_dir_with(PlatformOsKind::MacOs, 501, &env_a).unwrap(),
        canonical_rendezvous_dir_with(PlatformOsKind::MacOs, 501, &env_b).unwrap()
    );

    // 5. `prepare_rendezvous_dir_in_runtime_root` exige une racine qualifiée `0700`.
    let tmp = LocalTempDir::new("rtroot");
    let uid = effective_uid();
    let missing_root = tmp.path().join("absent");
    assert!(matches!(
        prepare_rendezvous_dir_in_runtime_root(&missing_root, uid),
        Err(PlatformError::RuntimeRootUnavailable { .. })
    ));
    assert!(!missing_root.exists());

    let root = tmp.path().join("rt700");
    fs::create_dir(&root).unwrap();
    fs::set_permissions(&root, PermissionsExt::from_mode(0o700)).unwrap();
    let prepared = prepare_rendezvous_dir_in_runtime_root(&root, uid).unwrap();
    assert_eq!(prepared, root.join("unleash"));
    assert_eq!(
        fs::symlink_metadata(&prepared)
            .unwrap()
            .permissions()
            .mode()
            & 0o7777,
        0o700
    );
}

#[test]
fn cldut_050_paths_garde_claude_normalisation_lexicale_et_liens_symboliques() {
    // 1. `normalize_lexical` résout `.` et `..` en absolu comme en relatif.
    assert_eq!(
        normalize_lexical(Path::new("/a/./b/../c")),
        PathBuf::from("/a/c")
    );
    assert_eq!(
        normalize_lexical(Path::new("/../../a")),
        PathBuf::from("/a")
    );
    assert_eq!(
        normalize_lexical(Path::new("../a/b/../c")),
        PathBuf::from("../a/c")
    );

    // 2. Garde directe et par traversée lexicale.
    assert!(matches!(
        assert_not_under_claude(Path::new("/tmp/proj/.claude/state")),
        Err(PlatformError::ForbiddenDocumentationPath { .. })
    ));
    assert!(matches!(
        assert_not_under_claude(Path::new("/tmp/proj/sub/../.claude/db")),
        Err(PlatformError::ForbiddenDocumentationPath { .. })
    ));

    // 3. Lien symbolique pendant (cible inexistante) pointant vers `.claude` : intercepté par `read_link`.
    let tmp = LocalTempDir::new("claude");
    let dangling_evil = tmp.path().join("dangling-link");
    symlink("../.claude/secret", &dangling_evil).unwrap();
    assert!(matches!(
        assert_not_under_claude(&dangling_evil),
        Err(PlatformError::ForbiddenDocumentationPath { .. })
    ));

    // 4. Lien symbolique vers un vrai dossier `.claude` consulté via un enfant inexistant :
    // intercepté par `canonicalize_with_existing_prefix`.
    let real_claude = tmp.path().join(".claude");
    fs::create_dir(&real_claude).unwrap();
    let alias_claude = tmp.path().join("alias-doc");
    symlink(&real_claude, &alias_claude).unwrap();
    assert!(matches!(
        assert_not_under_claude(&alias_claude.join("nested/state.sqlite")),
        Err(PlatformError::ForbiddenDocumentationPath { .. })
    ));

    // 5. Lien symbolique bénin hors `.claude` accepté.
    let safe_dir = tmp.path().join("safe-target");
    fs::create_dir(&safe_dir).unwrap();
    let safe_link = tmp.path().join("safe-alias");
    symlink(&safe_dir, &safe_link).unwrap();
    assert_not_under_claude(&safe_link).unwrap();
    assert_not_under_claude(&safe_link.join("ok.db")).unwrap();
}
