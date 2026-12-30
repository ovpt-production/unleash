// SPDX-License-Identifier: Apache-2.0
//! Mandat M314 — Tests défensifs permanents pour `unleash-update` (Axes 1 & 7 : SSRF et Airgap).

#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    clippy::too_many_lines,
    clippy::doc_markdown
)]

use unleash_update::{UpdateError, validate_asset_url, validate_asset_url_for_policy};

/// H02 (Axe 1 & Axe 7) : `validate_asset_url` doit rejeter les cibles SSRF (IMDS, loopback,
/// adresses privées RFC 1918 / CGNAT / ULA, IPv4-mapped, NAT64, 6to4, SIIT, métadonnées cloud)
/// même lorsque le schéma est `https://`.
#[test]
fn m314_h02_validate_asset_url_rejects_imds_loopback_private_and_metadata_hosts() {
    let ssrf_targets = [
        "https://169.254.169.254/latest/meta-data/iam/security-credentials/",
        "https://100.100.100.200/latest/meta-data/",
        "https://127.0.0.1/unleash-release.tar.gz",
        "https://127.0.0.2:8443/unleash-release.tar.gz",
        "https://localhost/unleash-release.tar.gz",
        "https://sub.localhost/unleash-release.tar.gz",
        "https://[::1]/unleash-release.tar.gz",
        "https://[::ffff:169.254.169.254]/latest/meta-data/",
        "https://[::ffff:127.0.0.1]/unleash-release.tar.gz",
        "https://[::ffff:10.0.0.1]/internal",
        "https://[64:ff9b::a9fe:a9fe]/latest/meta-data/",
        "https://[64:ff9b:1::a9fe:a9fe]/latest/meta-data/",
        "https://[fd00:ec2::254]/latest/meta-data/",
        "https://[fd20:ce::254]/latest/meta-data/",
        "https://[fe80::1]/unleash-release.tar.gz",
        "https://[fec0::1]/unleash-release.tar.gz",
        "https://[fc00::1]/unleash-release.tar.gz",
        "https://[2002:a9fe:a9fe::1]/latest/meta-data/",
        "https://0.0.0.0/unleash-release.tar.gz",
        "https://0.1.2.3/unleash-release.tar.gz",
        "https://10.0.0.1/internal.tar.gz",
        "https://172.16.0.1/internal.tar.gz",
        "https://192.168.1.10/internal.tar.gz",
        "https://100.64.0.1/internal.tar.gz",
        "https://240.0.0.1/reserved.tar.gz",
        "https://metadata.google.internal/computeMetadata/v1/",
        "https://metadata.goog/computeMetadata/v1/",
        "https://instance-data/latest/meta-data/",
    ];

    for bad in ssrf_targets {
        let res = validate_asset_url(bad, false);
        assert!(
            matches!(res, Err(UpdateError::InsecureUrlRejected(_))),
            "M314-H02: URL SSRF doit être rejetée par validate_asset_url(allow_loopback=false) : {bad}, obtenu {res:?}"
        );
    }

    // Une URL HTTPS publique légitime reste autorisée.
    assert!(
        validate_asset_url(
            "https://releases.ovpt.example/unleash-v26.12.29.0.tar.gz",
            false
        )
        .is_ok()
    );

    // Même avec `allow_insecure_loopback_http = true` (fixtures locales), les IMDS et IP privées
    // non-loopback restent strictement interdites.
    for still_forbidden in [
        "https://169.254.169.254/latest/meta-data/",
        "https://[fd00:ec2::254]/latest/meta-data/",
        "https://[::ffff:169.254.169.254]/latest/meta-data/",
        "https://10.0.0.1/internal.tar.gz",
        "https://metadata.google.internal/computeMetadata/v1/",
    ] {
        let res = validate_asset_url(still_forbidden, true);
        assert!(
            matches!(res, Err(UpdateError::InsecureUrlRejected(_))),
            "M314-H02: cible IMDS/privée doit rester rejetée même en mode loopback test : {still_forbidden}"
        );
    }

    // En mode Airgap, toute URL externe publique est également refusée fail-closed (Axe 7).
    let airgap_res = validate_asset_url_for_policy(
        "https://releases.ovpt.example/unleash-v26.12.29.0.tar.gz",
        false,
        true,
    );
    assert!(
        matches!(airgap_res, Err(UpdateError::InsecureUrlRejected(_))),
        "M314-H02: URL externe publique doit être rejetée en mode Airgap, obtenu {airgap_res:?}"
    );
}
