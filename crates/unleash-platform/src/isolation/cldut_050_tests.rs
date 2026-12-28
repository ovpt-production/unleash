// SPDX-License-Identifier: Apache-2.0
#![allow(clippy::too_many_lines)]
#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing
)]

use std::collections::BTreeMap;
use std::fs;
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::os::unix::fs::symlink;
use std::os::unix::process::ExitStatusExt;
use std::path::{Path, PathBuf};
use std::process::{ExitStatus, Output};
use std::sync::atomic::{AtomicU64, Ordering};

use super::*;

static TEMP_SEQ: AtomicU64 = AtomicU64::new(0);

struct LocalTempDir(PathBuf);

impl LocalTempDir {
    fn new(tag: &str) -> Self {
        let id = TEMP_SEQ.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!("c50i-{tag}-{}-{id}", std::process::id()));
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

fn make_spec(base: &Path, kind: IsolationProfileKind) -> StrictIsolationSpec {
    let work = base.join("work");
    let data = base.join("data");
    let sock = base.join("sock");
    let prof = base.join("prof");
    for d in [&work, &data, &sock, &prof] {
        fs::create_dir_all(d).unwrap();
    }
    StrictIsolationSpec {
        profile_kind: kind,
        assigned_write_roots: vec![work],
        data_root: data,
        socket_dir: sock,
        keychain_paths: vec![],
        declared_credential_paths: vec![],
        egress_proxy_addr: None,
        extra_loopback_control_ports: vec![],
        profile_output_dir: prof,
    }
}

#[test]
fn cldut_050_isolation_entrees_bwrap_environnement_traversee_et_claude() {
    let tmp = LocalTempDir::new("bwrap");
    let mut spec = make_spec(tmp.path(), IsolationProfileKind::BrowserEngine);
    spec.egress_proxy_addr = Some(SocketAddr::from((Ipv4Addr::LOCALHOST, 18080)));
    spec.extra_loopback_control_ports = vec![9223, 9222, 9222];

    // Fichier régulier dans `declared_credential_paths` -> masqué via `--ro-bind /dev/null`.
    let cred_file = tmp.path().join("cred.token");
    fs::write(&cred_file, b"fixture").unwrap();
    spec.declared_credential_paths = vec![cred_file.clone()];

    // Dossier `.claude` réel dans la racine d'écriture -> masqué en post-bind via `--tmpfs`.
    let claude_dir = spec.assigned_write_roots[0].join(".claude");
    fs::create_dir(&claude_dir).unwrap();

    let mut clean_env = BTreeMap::new();
    clean_env.insert(String::from("LANG"), String::from("C"));
    clean_env.insert(String::from("PATH"), String::from("/usr/bin:/bin"));
    let args = vec![String::from("--version")];

    let plan = build_linux_bwrap_plan_with_context(
        "/bin/echo",
        &args,
        &clean_env,
        &spec,
        LinuxSeccompArch::X86_64,
        None,
        Some(&spec.assigned_write_roots[0]),
    )
    .unwrap();

    assert!(plan.bwrap_args.contains(&String::from("--clearenv")));
    assert!(
        plan.bwrap_args
            .windows(3)
            .any(|w| w == ["--setenv", "LANG", "C"])
    );
    assert!(
        plan.bwrap_args
            .windows(3)
            .any(|w| w == ["--setenv", "HTTP_PROXY", "http://127.0.0.1:18080"])
    );
    assert!(
        plan.bwrap_args
            .windows(3)
            .any(|w| w == ["--setenv", "UNLEASH_LOOPBACK_CONTROL_PORTS", "9222,9223"])
    );
    let cred_str = cred_file.display().to_string();
    assert!(
        plan.bwrap_args
            .windows(3)
            .any(|w| w == ["--ro-bind", "/dev/null", cred_str.as_str()])
    );
    let claude_str = claude_dir.display().to_string();
    assert!(
        plan.bwrap_args
            .windows(2)
            .any(|w| w == ["--tmpfs", claude_str.as_str()])
    );
    assert_eq!(plan.allowed_loopback_control_ports, vec![9222, 9223]);

    // Fichier régulier `.claude` dans la racine d'écriture -> masqué par `--ro-bind /dev/null`.
    fs::remove_dir(&claude_dir).unwrap();
    fs::write(&claude_dir, b"doc").unwrap();
    let plan_file_claude = build_linux_bwrap_plan_with_context(
        "/bin/echo",
        &[],
        &clean_env,
        &spec,
        LinuxSeccompArch::X86_64,
        None,
        None,
    )
    .unwrap();
    assert!(
        plan_file_claude
            .bwrap_args
            .windows(3)
            .any(|w| w == ["--ro-bind", "/dev/null", claude_str.as_str()])
    );

    // Lien symbolique `.claude` dans la racine d'écriture -> refus fail-closed.
    fs::remove_file(&claude_dir).unwrap();
    symlink(&cred_file, &claude_dir).unwrap();
    assert!(matches!(
        build_linux_bwrap_plan_with_context(
            "/bin/echo",
            &[],
            &clean_env,
            &spec,
            LinuxSeccompArch::X86_64,
            None,
            None,
        ),
        Err(StrictIsolationError::ObligationUnenforceable { .. })
    ));
    fs::remove_file(&claude_dir).unwrap();

    // Lien symbolique dans `deny_reads` -> refusé par `append_bwrap_mask`.
    let sym_cred = tmp.path().join("sym-cred");
    symlink(&cred_file, &sym_cred).unwrap();
    let mut sym_args = Vec::new();
    assert!(matches!(
        append_bwrap_mask(&mut sym_args, &sym_cred, false, "test"),
        Err(StrictIsolationError::ObligationUnenforceable { .. })
    ));
    // Chemin inexistant ignoré proprement par `append_bwrap_mask`.
    append_bwrap_mask(&mut sym_args, &tmp.path().join("absent"), false, "test").unwrap();
    assert!(sym_args.is_empty());

    // Rejets de `validate_bwrap_command_inputs` : programme vide, `..`, `.claude`, NUL dans args,
    // clés/valeurs d'environnement hostiles.
    for bad_prog in ["   ", "/usr/bin/../bin/sh", "/tmp/.CLAUDE/bin", "/bin/a\nb"] {
        assert!(matches!(
            validate_bwrap_command_inputs(bad_prog, &[], &clean_env, "test"),
            Err(StrictIsolationError::ObligationUnenforceable { .. })
        ));
    }
    assert!(matches!(
        validate_bwrap_command_inputs("/bin/echo", &[String::from("ok\0nul")], &clean_env, "test"),
        Err(StrictIsolationError::ObligationUnenforceable { .. })
    ));
    for (bad_k, bad_v) in [
        ("", "v"),
        ("BAD=KEY", "v"),
        ("BAD\0KEY", "v"),
        ("GOOD_KEY", "bad\0val"),
    ] {
        let mut bad_env = BTreeMap::new();
        bad_env.insert(bad_k.to_owned(), bad_v.to_owned());
        assert!(matches!(
            validate_bwrap_command_inputs("/bin/echo", &[], &bad_env, "test"),
            Err(StrictIsolationError::ObligationUnenforceable { .. })
        ));
    }

    // Chevauchement racine d'écriture avec `/run/unleash/egress` refusé dès qu'un pont egress est actif.
    for bad_wr in [
        PathBuf::from("/run/unleash"),
        PathBuf::from("/run/unleash/egress/sub"),
    ] {
        let mut overlap = spec.clone();
        overlap.assigned_write_roots = vec![bad_wr];
        assert!(matches!(
            build_linux_bwrap_plan_with_context(
                "/bin/echo",
                &[],
                &clean_env,
                &overlap,
                LinuxSeccompArch::X86_64,
                None,
                None,
            ),
            Err(StrictIsolationError::ObligationUnenforceable { .. })
        ));
    }
}

#[test]
fn cldut_050_isolation_chemins_reseau_et_seatbelt_strict() {
    let tmp = LocalTempDir::new("seatbelt");
    let base = make_spec(tmp.path(), IsolationProfileKind::WorkspaceCommand);

    // 1. `validate_network_spec` : ports de contrôle hors BrowserEngine, proxy non loopback, port 0.
    let mut bad_ctrl = base.clone();
    bad_ctrl.extra_loopback_control_ports = vec![9222];
    assert!(matches!(
        validate_network_spec(&bad_ctrl, "test"),
        Err(StrictIsolationError::ObligationUnenforceable { .. })
    ));

    let mut non_loopback = base.clone();
    non_loopback.egress_proxy_addr = Some(SocketAddr::new(
        IpAddr::V4(Ipv4Addr::new(10, 0, 0, 1)),
        8080,
    ));
    assert!(matches!(
        validate_network_spec(&non_loopback, "test"),
        Err(StrictIsolationError::ObligationUnenforceable { .. })
    ));

    let mut zero_ctrl = make_spec(tmp.path(), IsolationProfileKind::BrowserEngine);
    zero_ctrl.extra_loopback_control_ports = vec![0];
    assert!(matches!(
        validate_network_spec(&zero_ctrl, "test"),
        Err(StrictIsolationError::ObligationUnenforceable { .. })
    ));

    // 2. `resolve_and_validate_isolation_paths` : vide, relatif, `..`, contrôle, `.CLAUDE`, chevauchements.
    let mut empty_wr = base.clone();
    empty_wr.assigned_write_roots.clear();
    assert!(resolve_and_validate_isolation_paths(&empty_wr, "test").is_err());

    for bad_path in [
        PathBuf::from("relatif/work"),
        PathBuf::from("/tmp/a/../b"),
        PathBuf::from("/tmp/bad\tpath"),
        PathBuf::from("/tmp/proj/.CLAUDE/work"),
    ] {
        let mut s = base.clone();
        s.assigned_write_roots = vec![bad_path];
        assert!(resolve_and_validate_isolation_paths(&s, "test").is_err());
    }

    // Racine d'écriture englobant `data_root` ou chevauchant `socket_dir` dans les deux sens.
    let mut wraps_data = base.clone();
    wraps_data.assigned_write_roots = vec![tmp.path().to_path_buf()];
    assert!(resolve_and_validate_isolation_paths(&wraps_data, "test").is_err());

    let mut inside_sock = base.clone();
    inside_sock.assigned_write_roots = vec![base.socket_dir.join("child")];
    assert!(resolve_and_validate_isolation_paths(&inside_sock, "test").is_err());

    let mut wraps_sock = base.clone();
    wraps_sock.socket_dir = base.assigned_write_roots[0].join("sock");
    assert!(resolve_and_validate_isolation_paths(&wraps_sock, "test").is_err());

    // 3. `build_macos_seatbelt_profile_with_program` : BrowserEngine + LocalManagedService avec programme.
    let mut browser = make_spec(tmp.path(), IsolationProfileKind::BrowserEngine);
    browser.egress_proxy_addr = Some(SocketAddr::from((Ipv4Addr::LOCALHOST, 18080)));
    browser.extra_loopback_control_ports = vec![9222];
    let prof_a = build_macos_seatbelt_profile_with_program(&browser, None).unwrap();
    let prof_b = build_macos_seatbelt_profile_with_program(&browser, None).unwrap();
    assert_eq!(prof_a.digest, prof_b.digest);
    assert_eq!(prof_a.allowed_loopback_ports, vec![9222, 18080]);
    assert!(
        prof_a
            .sbpl
            .contains("(allow network-outbound (remote ip \"localhost:18080\"))")
    );
    assert!(
        prof_a
            .sbpl
            .contains("(allow network-bind (local ip \"localhost:9222\"))")
    );

    let svc = make_spec(tmp.path(), IsolationProfileKind::LocalManagedService);
    let svc_prof = build_macos_seatbelt_profile_with_program(
        &svc,
        Some(Path::new("/Users/fixture/bin/local-tool")),
    )
    .unwrap();
    assert!(
        svc_prof
            .sbpl
            .contains("(literal \"/Users/fixture/bin/local-tool\")")
    );
    // Un binaire placé sous `$HOME/.ssh` ne doit jamais être ré-autorisé.
    let ssh_prof = build_macos_seatbelt_profile_with_program(
        &svc,
        Some(Path::new("/Users/fixture/.ssh/evil-tool")),
    )
    .unwrap();
    assert!(!ssh_prof.sbpl.contains("/Users/fixture/.ssh/evil-tool"));
}

struct MockPreflight {
    os: HostIsolationOs,
    mac_res: Result<String, StrictIsolationError>,
    linux_res: Result<String, StrictIsolationError>,
}

impl IsolationPreflightPort for MockPreflight {
    fn target_os(&self) -> HostIsolationOs {
        self.os
    }

    fn preflight_macos_seatbelt(
        &self,
        _sandbox_exec: &Path,
    ) -> Result<String, StrictIsolationError> {
        self.mac_res.clone()
    }

    fn preflight_linux_bwrap(&self, _bwrap: &Path) -> Result<String, StrictIsolationError> {
        self.linux_res.clone()
    }
}

#[test]
fn cldut_050_isolation_preflight_bwrap_et_probe_host_injectable() {
    let bwrap = Path::new("/usr/bin/bwrap");

    // 1. `interpret_linux_bwrap_preflight_output` : succès, stderr vide, stderr non vide, NotFound, autre IO.
    let ok_out = Output {
        status: ExitStatus::from_raw(0),
        stdout: Vec::new(),
        stderr: Vec::new(),
    };
    assert_eq!(
        interpret_linux_bwrap_preflight_output(bwrap, Ok(ok_out)).unwrap(),
        "linux-bwrap-unshare-net-seccomp-v1"
    );

    let fail_empty = Output {
        status: ExitStatus::from_raw(1 << 8),
        stdout: Vec::new(),
        stderr: Vec::new(),
    };
    assert!(matches!(
        interpret_linux_bwrap_preflight_output(bwrap, Ok(fail_empty)),
        Err(StrictIsolationError::StrictIsolationUnavailable {
            backend_missing: false,
            ..
        })
    ));

    let fail_stderr = Output {
        status: ExitStatus::from_raw(1 << 8),
        stdout: Vec::new(),
        stderr: b"userns disabled\n".to_vec(),
    };
    match interpret_linux_bwrap_preflight_output(bwrap, Ok(fail_stderr)) {
        Err(StrictIsolationError::StrictIsolationUnavailable {
            backend_missing: false,
            reason,
            ..
        }) => assert!(reason.contains("userns disabled")),
        other => panic!("attendu erreur bwrap avec stderr, reçu {other:?}"),
    }

    assert!(matches!(
        interpret_linux_bwrap_preflight_output(
            bwrap,
            Err(std::io::Error::new(std::io::ErrorKind::NotFound, "absent"))
        ),
        Err(StrictIsolationError::StrictIsolationUnavailable {
            backend_missing: true,
            ..
        })
    ));
    assert!(matches!(
        interpret_linux_bwrap_preflight_output(
            bwrap,
            Err(std::io::Error::new(
                std::io::ErrorKind::PermissionDenied,
                "eperm"
            ))
        ),
        Err(StrictIsolationError::StrictIsolationUnavailable {
            backend_missing: false,
            ..
        })
    ));

    // 2. `probe_host_isolation_with` : macOS, Linux et Unsupported.
    let mac_report = probe_host_isolation_with(&MockPreflight {
        os: HostIsolationOs::MacOs,
        mac_res: Ok(String::from("macos-seatbelt-v1")),
        linux_res: Ok(String::new()),
    })
    .unwrap();
    assert_eq!(mac_report.backend_name, "macos-seatbelt");
    assert_eq!(mac_report.supported_capabilities.len(), 4);
    assert!(
        !mac_report
            .supported_capabilities
            .contains(&HostIsolationCapability::NetworkEgressProxyOnly)
    );

    let linux_report = probe_host_isolation_with(&MockPreflight {
        os: HostIsolationOs::Linux,
        mac_res: Ok(String::new()),
        linux_res: Ok(String::from("linux-bwrap-v1")),
    })
    .unwrap();
    assert_eq!(linux_report.backend_name, "linux-bubblewrap");

    assert!(matches!(
        probe_host_isolation_with(&MockPreflight {
            os: HostIsolationOs::Unsupported,
            mac_res: Ok(String::new()),
            linux_res: Ok(String::new()),
        }),
        Err(StrictIsolationError::StrictIsolationUnavailable {
            backend_missing: true,
            ..
        })
    ));
}
