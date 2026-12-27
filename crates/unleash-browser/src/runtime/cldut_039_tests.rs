// SPDX-License-Identifier: Apache-2.0
#![expect(
    clippy::unwrap_used,
    reason = "Assertions deterministes de tests unitaires CLDUT-039"
)]

use std::fs;

use tempfile::tempdir;
use unleash_domain::{ModelPolicy, RunId, Sha256Digest};

use super::*;
use crate::egress::EgressPolicy;
use crate::policy::{
    ConfinementProof, ExecutionMode, IsolationLevel, ModelAttemptKind, ModelPolicyEnforcer,
    check_execution_isolation,
};

#[test]
fn cldut_039_epinglage_runtime_version_bundle_et_bornes_sha256() {
    let dir = tempdir().unwrap();

    // compute_file_sha256_bounded : repertoire et depassement de borne rejetes.
    assert!(matches!(
        compute_file_sha256_bounded(dir.path(), "chrome", None),
        Err(BrowserError::RuntimeMismatch { .. })
    ));
    let big = dir.path().join("big.bin");
    fs::write(&big, b"0123456789abcdef").unwrap();
    assert!(matches!(
        compute_file_sha256_bounded(&big, "chrome", Some(8)),
        Err(BrowserError::RuntimeMismatch { .. })
    ));
    assert_eq!(
        compute_file_sha256_bounded(&big, "chrome", Some(16)).unwrap(),
        Sha256Digest::from_bytes(b"0123456789abcdef")
    );

    // Bundle Chrome macOS avec Info.plist adjacent.
    let contents = dir.path().join("Google Chrome for Testing.app/Contents");
    fs::create_dir_all(contents.join("MacOS")).unwrap();
    let chrome_bin = contents.join("MacOS/Google Chrome for Testing");
    let driver_bin = dir.path().join("chromedriver");
    fs::write(&chrome_bin, b"chrome-binary-156").unwrap();
    fs::write(&driver_bin, b"driver-binary-156").unwrap();
    fs::write(
        contents.join("Info.plist"),
        "<plist><dict><key>CFBundleShortVersionString</key><string>156.0.8078.4</string></dict></plist>",
    )
    .unwrap();
    let c_sha = Sha256Digest::from_bytes(b"chrome-binary-156");
    let d_sha = Sha256Digest::from_bytes(b"driver-binary-156");

    let valid = PinnedBrowserRuntime {
        engine: BrowserEngineKind::ChromeForTesting,
        platform: TargetPlatform::MacOsArm64,
        browser: PinnedBinary {
            path: chrome_bin.clone(),
            expected_version: "156.0.8078.4".into(),
            expected_sha256: c_sha,
        },
        driver: PinnedBinary {
            path: driver_bin.clone(),
            expected_version: "156.0.8078.4".into(),
            expected_sha256: d_sha,
        },
        mapping_version: "v1".into(),
    };
    verify_pinned_runtime(&valid, ExecutionMode::Mediated).unwrap();

    // Version observee dans Info.plist divergente de expected_version -> RuntimeMismatch.
    fs::write(
        contents.join("Info.plist"),
        "<plist><dict><key>CFBundleShortVersionString</key><string>155.0.0.1</string></dict></plist>",
    )
    .unwrap();
    assert!(matches!(
        verify_pinned_runtime(&valid, ExecutionMode::Mediated),
        Err(BrowserError::RuntimeMismatch { details_ref, .. }) if details_ref == "browser_bundle_version"
    ));

    // Repli fichier VERSION adjacent si Info.plist absent : concordant -> Ok, divergent -> Err.
    fs::remove_file(contents.join("Info.plist")).unwrap();
    fs::write(contents.join("MacOS/VERSION"), "156.0.8078.4\n").unwrap();
    verify_pinned_runtime(&valid, ExecutionMode::Mediated).unwrap();
    fs::write(contents.join("MacOS/VERSION"), "154.0.0.0\n").unwrap();
    assert!(matches!(
        verify_pinned_runtime(&valid, ExecutionMode::Mediated),
        Err(BrowserError::RuntimeMismatch { details_ref, .. }) if details_ref == "browser_bundle_version"
    ));
    fs::remove_file(contents.join("MacOS/VERSION")).unwrap();

    // Version attendue vide (navigateur ou driver) -> RuntimeMismatch.
    let mut empty_b = valid.clone();
    empty_b.browser.expected_version = "  ".into();
    assert!(matches!(
        verify_pinned_runtime(&empty_b, ExecutionMode::Mediated),
        Err(BrowserError::RuntimeMismatch { .. })
    ));
    let mut empty_d = valid.clone();
    empty_d.driver.expected_version = String::new();
    assert!(matches!(
        verify_pinned_runtime(&empty_d, ExecutionMode::Mediated),
        Err(BrowserError::RuntimeMismatch { .. })
    ));

    // Empreinte navigateur divergente -> RuntimeMismatch.
    let mut bad_browser_sha = valid.clone();
    bad_browser_sha.browser.expected_sha256 = Sha256Digest::from_bytes(b"autre");
    assert!(matches!(
        verify_pinned_runtime(&bad_browser_sha, ExecutionMode::Mediated),
        Err(BrowserError::RuntimeMismatch { details_ref, .. }) if details_ref == "browser_binary_sha256"
    ));

    // FirefoxOptional autorise des versions navigateur/driver distinctes ; Safari autorise hors Mediated (ProjectScript).
    let mut firefox = valid.clone();
    firefox.engine = BrowserEngineKind::FirefoxOptional;
    firefox.driver.expected_version = "0.35.0".into();
    verify_pinned_runtime(&firefox, ExecutionMode::Mediated).unwrap();

    let mut safari_script = valid;
    safari_script.engine = BrowserEngineKind::SafariUnsupported;
    verify_pinned_runtime(&safari_script, ExecutionMode::ProjectScript).unwrap();
}

#[test]
fn cldut_039_inventaire_local_paires_et_metadonnees_bornees() {
    let dir = tempdir().unwrap();

    // 1. Aucun binaire -> paired_chrome_driver_ready == false.
    let empty_inv = inventory_local_runtimes(&LocalInventorySearchPaths {
        unleash_runtimes_dir: Some(dir.path().join("inexistant")),
        ..Default::default()
    });
    assert!(!empty_inv.paired_chrome_driver_ready);
    assert!(empty_inv.status_note.contains("Aucun"));

    // 2. Uniquement chromedriver dans executable_search_dirs -> non appaire.
    let bin_dir = dir.path().join("path-bin");
    fs::create_dir_all(&bin_dir).unwrap();
    fs::write(bin_dir.join("chromedriver"), b"drv-only").unwrap();
    let drv_only = inventory_local_runtimes(&LocalInventorySearchPaths {
        executable_search_dirs: vec![bin_dir.clone(), dir.path().join("no-drv")],
        ..Default::default()
    });
    assert!(!drv_only.paired_chrome_driver_ready);
    assert_eq!(drv_only.chromedrivers.len(), 1);
    assert!(drv_only.status_note.contains("sans binaire"));

    // 3. Paire complete Chrome + chromedriver dans unleash_runtimes_dir avec VERSION.
    let rt_root = dir.path().join("runtimes");
    let pkg = rt_root.join("cft-156");
    fs::create_dir_all(pkg.join("chrome-linux64")).unwrap();
    fs::create_dir_all(pkg.join("chromedriver-linux64")).unwrap();
    fs::write(pkg.join("chrome-linux64/chrome"), b"linux-chrome").unwrap();
    fs::write(pkg.join("chrome-linux64/VERSION"), "156.0.8078.4").unwrap();
    fs::write(pkg.join("chromedriver-linux64/chromedriver"), b"linux-drv").unwrap();
    let paired = inventory_local_runtimes(&LocalInventorySearchPaths {
        unleash_runtimes_dir: Some(rt_root),
        ..Default::default()
    });
    assert!(paired.paired_chrome_driver_ready);
    assert_eq!(paired.chrome_for_testing.len(), 1);
    assert_eq!(
        paired.chrome_for_testing[0].version.as_deref(),
        Some("156.0.8078.4")
    );
    assert_eq!(paired.chromedrivers.len(), 1);

    // 4. Metadonnees : VERSION vide ignoree, plist avec <string> vide -> None, symlink refuse.
    let meta_dir = dir.path().join("meta");
    fs::create_dir_all(&meta_dir).unwrap();
    let bin_empty_ver = meta_dir.join("chrome");
    fs::write(&bin_empty_ver, b"bin").unwrap();
    fs::write(meta_dir.join("VERSION"), "   \n").unwrap();
    assert_eq!(read_adjacent_chrome_version(&bin_empty_ver), None);
    assert_eq!(
        extract_plist_string_value(
            "<dict><key>CFBundleShortVersionString</key><string>   </string></dict>",
            "CFBundleShortVersionString"
        ),
        None
    );

    #[cfg(unix)]
    {
        let real = meta_dir.join("real.txt");
        fs::write(&real, "156.0.0.1").unwrap();
        let link = meta_dir.join("link.txt");
        std::os::unix::fs::symlink(&real, &link).unwrap();
        assert_eq!(read_bounded_regular_metadata_text(&link, 128), None);
    }
}

#[test]
fn cldut_039_politique_isolation_et_egress_canari_et_origines() {
    let proof_ok = ConfinementProof::VerifiedOsSandbox {
        backend: "seatbelt".into(),
        proof_digest: Sha256Digest::from_bytes(b"seatbelt-profile"),
    };

    // ProjectScript autorise sous AllowedBounded sans confinement, ou sous Forbidden+Strict avec confinement verifie.
    check_execution_isolation(
        ExecutionMode::ProjectScript,
        ModelPolicy::AllowedBounded,
        IsolationLevel::Standard,
        &ConfinementProof::Unconfined,
    )
    .unwrap();
    check_execution_isolation(
        ExecutionMode::ProjectScript,
        ModelPolicy::Forbidden,
        IsolationLevel::Strict,
        &proof_ok,
    )
    .unwrap();

    // ModelPolicyEnforcer : autorise sous AllowedBounded, interdit sous Forbidden et construit ZeroModelProofReport.
    let enforcer = ModelPolicyEnforcer::new();
    let run_id = RunId::from_u128(0x3910);
    enforcer
        .record_authorized_dispatch(run_id, ModelPolicy::AllowedBounded, "ok")
        .unwrap();
    assert_eq!(enforcer.dispatch_count(), 1);
    assert!(matches!(
        enforcer.record_authorized_dispatch(run_id, ModelPolicy::Forbidden, "bloque"),
        Err(BrowserError::ModelUseForbidden { .. })
    ));
    assert!(matches!(
        enforcer.guard_model_call(
            run_id,
            ModelPolicy::Forbidden,
            ModelAttemptKind::Vision,
            "capture"
        ),
        Err(BrowserError::ModelUseForbidden { .. })
    ));
    let report = enforcer.build_zero_model_proof(
        run_id,
        ExecutionMode::Mediated,
        ModelPolicy::Forbidden,
        &proof_ok,
        3,
    );
    assert_eq!(report.model_dispatch_count, 1);
    assert_eq!(report.model_denied_attempt_count, 2);
    assert_eq!(report.egress_blocked_count, 3);
    assert!(report.confinement_verified);
    assert_eq!(report.denied_attempts.len(), 2);

    // EgressPolicy : origines autorisees vs non autorisees, canari modele et SSRF IPv6.
    let mut policy = EgressPolicy::from_urls(&["https://shop.example:443/cart"]).unwrap();
    policy
        .add_model_canary_url("https://api.llm-canary.example/v1/chat")
        .unwrap();
    assert!(
        policy
            .check_origin("https://shop.example:443", ModelPolicy::Forbidden)
            .is_ok()
    );
    assert!(matches!(
        policy.check_origin("https://evil.example:443", ModelPolicy::Forbidden),
        Err(BrowserError::EgressBlocked { .. })
    ));
    assert!(matches!(
        policy.check_origin("https://api.llm-canary.example:443", ModelPolicy::Forbidden),
        Err(BrowserError::EgressBlocked { reason, .. }) if reason == "model_policy_forbidden"
    ));
    for bad in [
        "javascript:alert(1)",
        "data:text/html,<h1>x</h1>",
        "http://[::ffff:169.254.169.254]/latest",
        "https://user:secret@shop.example/cart",
    ] {
        assert!(
            EgressPolicy::from_urls(&[bad]).is_err(),
            "origine interdite acceptee: {bad}"
        );
    }
}
