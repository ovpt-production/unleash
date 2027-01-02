// SPDX-License-Identifier: Apache-2.0
//! Version-source arbitration as announced by OVPT-VERSION-1.
#![allow(dead_code, unreachable_pub)]
#[path = "../src/version.rs"]
mod version;
use version::{VersionSources, resolve_product_version as resolve};

fn with_runtime(candidate: &str) -> version::ProductVersionInfo {
    resolve(VersionSources {
        runtime_release_tag: Some(candidate),
        runtime_build_version: Some("v28.02.29.2-rc.1"),
        compile_build_version: Some("v27.01.01.0"),
        cargo_pkg_version: "26.12.29",
        ..Default::default()
    })
}

#[test]
fn m338c_valid_calendar_and_priority_chain() {
    assert_eq!(with_runtime("  V28.02.29+999 ").release, "v28.02.29.999");
    assert_eq!(with_runtime("27.01.01").release, "v27.01.01.0");
    assert_eq!(with_runtime("v28.02.29.1-rc.3").release, "v28.02.29.1-rc.3");
    for raw in [
        "",
        "  ",
        "v",
        "V",
        "unknown",
        "null",
        "none",
        "DEV",
        "sha-0123abc",
        "x1",
        "vfr",
        "A B",
        "é",
        "00000000000000000000000000000000000000000000000000000000000000000",
    ] {
        assert_eq!(with_runtime(raw).release, "v28.02.29.2-rc.1", "{raw}");
    }
    for (compile, legacy, expected) in [
        (Some("v27.03.01.0"), Some("v27.02.01.0"), "v27.03.01.0"),
        (Some(""), Some("v27.02.01.0"), "v27.02.01.0"),
        (None, None, "v26.12.29.0"),
    ] {
        let r = resolve(VersionSources {
            compile_build_version: compile,
            compile_legacy_release_version: legacy,
            cargo_pkg_version: "26.12.29",
            ..Default::default()
        });
        assert_eq!(r.release, expected);
        assert_eq!(r.product, "unleash");
        assert_eq!(r.version, expected.trim_start_matches('v'));
    }
}

#[test]
fn m338c_runtime_versions_invalid_for_release_packaging_do_not_override_the_build() {
    let candidates = [
        "v26.02.29.0",
        "v26.04.31.0",
        "v27.13.01.0",
        "v27.01.01.1000",
        "v27.01.01.01",
        "v27.01.01+foo",
        "v27.01+99",
        "v27.01.01+",
        "v27..01.0",
        "v27.not.01",
        "v27.02.28.1-latest",
    ];
    let failures = candidates
        .into_iter()
        .filter_map(|s| {
            let v = with_runtime(s);
            (v.release != "v28.02.29.2-rc.1").then_some(v.release)
        })
        .collect::<Vec<_>>();
    assert_eq!(
        failures,
        Vec::<String>::new(),
        "runtime values superseding a valid release"
    );
}

#[test]
fn m338c_revision_lengths_and_fallback() {
    for (raw, expected) in [
        ("123456", "abcdef0"),
        ("1234567", "1234567"),
        ("sha-0123456789ABCDEF", "0123456789ab"),
        ("SHA-FFABCDEF", "ffabcdef"),
        ("not_hex", "abcdef0"),
    ] {
        let rev = resolve(VersionSources {
            runtime_git_sha: Some(raw),
            compile_git_sha: Some("abcdef0"),
            cargo_pkg_version: "26.12.29",
            ..Default::default()
        });
        assert_eq!(rev.revision, expected);
    }
    for n in 0..=65 {
        let input = "A".repeat(n);
        let rev = resolve(VersionSources {
            runtime_git_sha: Some(&input),
            cargo_pkg_version: "26.12.29",
            ..Default::default()
        });
        let expected = if (7..=64).contains(&n) {
            "a".repeat(n.min(12))
        } else {
            "unknown".to_owned()
        };
        assert_eq!(rev.revision, expected);
    }
}

#[test]
fn m338c_mixed_case_revision_prefix_matches_renderer() {
    let rev = resolve(VersionSources {
        runtime_git_sha: Some("Sha-A1B2C3D4"),
        cargo_pkg_version: "26.12.29",
        ..Default::default()
    });
    assert_eq!(rev.revision, "a1b2c3d4");
}
