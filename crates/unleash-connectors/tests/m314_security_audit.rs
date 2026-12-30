// SPDX-License-Identifier: Apache-2.0
//! Mandat M314 — Tests défensifs permanents pour `unleash-connectors` (Axe 1 : SSRF IPv6/IMDS/NAT64).

#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    clippy::too_many_lines,
    clippy::doc_markdown
)]

use unleash_connectors::{ConnectorError, EndpointSecurityPolicy, OvptDamEndpointPolicy};

/// H03 (Axe 1) : `OvptDamEndpointPolicy::ClusterMtlsHttps.validate_url` doit bloquer toutes les
/// variantes IPv4-mapped, NAT64, IPv6 IMDS AWS/OCI, 6to4, SIIT, site-local, Alibaba IMDS,
/// `0.0.0.0/8`, `240.0.0.0/4` et hôtes de métadonnées cloud (que `reqwest` ne soumet pas au
/// résolveur DNS personnalisé lorsqu'elles sont passées en littéraux IP).
#[test]
fn m314_h03_ovpt_dam_cluster_policy_rejects_ipv6_mapped_nat64_imds_and_metadata_hosts() {
    let policy = OvptDamEndpointPolicy::ClusterMtlsHttps;
    let ssrf_urls = [
        "https://[::ffff:169.254.169.254]:3443",
        "https://[::ffff:127.0.0.1]:3443",
        "https://[::ffff:100.100.100.200]:3443",
        "https://[64:ff9b::a9fe:a9fe]:3443",
        "https://[64:ff9b::7f00:1]:3443",
        "https://[64:ff9b:1::a9fe:a9fe]:3443",
        "https://[fd00:ec2::254]:3443",
        "https://[fd20:ce::254]:3443",
        "https://[2002:a9fe:a9fe::1]:3443",
        "https://[2002:7f00:1::1]:3443",
        "https://[::ffff:0:a9fe:a9fe]:3443",
        "https://[fec0::1]:3443",
        "https://100.100.100.200:3443",
        "https://0.1.2.3:3443",
        "https://240.0.0.1:3443",
        "https://metadata.google.internal:3443",
        "https://metadata.goog:3443",
        "https://instance-data:3443",
    ];

    for bad in ssrf_urls {
        let res = policy.validate_url(bad);
        assert!(
            matches!(res, Err(ConnectorError::ScopeDenied { .. })),
            "M314-H03: URL SSRF DAM doit être rejetée par ClusterMtlsHttps : {bad}, obtenu {res:?}"
        );
    }

    // Les services internes cluster légitimes (RFC 1918, ULA non-IMDS, *.svc.cluster.local) restent autorisés.
    for ok in [
        "https://ovpt-dam-service.ovpt-dam.svc.cluster.local:3443",
        "https://10.42.0.15:3443",
        "https://[fd12:3456::10]:3443",
    ] {
        assert!(
            policy.validate_url(ok).is_ok(),
            "M314-H03: endpoint DAM cluster légitime doit rester autorisé : {ok}"
        );
    }
}

/// H03 (Axe 1) : `EndpointSecurityPolicy::StrictHttps` doit également bloquer `0.0.0.0/8`,
/// `240.0.0.0/4`, `metadata.goog` et `instance-data`.
#[test]
fn m314_h03_strict_https_policy_rejects_this_network_reserved_and_metadata_hosts() {
    let policy = EndpointSecurityPolicy::StrictHttps;
    for bad in [
        "https://0.1.2.3/v1/files",
        "https://240.0.0.1/v1/files",
        "https://metadata.goog/computeMetadata/v1/",
        "https://instance-data/latest/meta-data/",
    ] {
        let res = policy.validate_url(bad);
        assert!(
            matches!(res, Err(ConnectorError::ScopeDenied { .. })),
            "M314-H03: URL SSRF doit être rejetée par StrictHttps : {bad}, obtenu {res:?}"
        );
    }
}
