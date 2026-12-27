// SPDX-License-Identifier: Apache-2.0
#![expect(
    clippy::unwrap_used,
    reason = "Assertions deterministes de tests unitaires CLDUT-039"
)]

use std::time::Duration;

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use ring::signature::{Ed25519KeyPair, KeyPair as _};
use sha2::{Digest as _, Sha256};
use tempfile::tempdir;
use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};
use tokio::net::TcpListener;

use crate::download::{DownloadConfig, download_verified_artifact, validate_asset_url};
use crate::error::UpdateError;
use crate::manifest::{
    DetachedSignature, ReleaseChannel, ReleaseManifest, SignedReleaseManifest, TrustedPublicKey,
    parse_and_validate_base_url, parse_calver_tag, parse_release_version,
};
use crate::verify::{
    UpdatePolicy, enforce_update_policy, verify_file_digest_and_size, verify_manifest_signature,
    verify_signed_manifest_for_policy,
};

fn sample_manifest(version: &str, sha256: String, size_bytes: u64, url: &str) -> ReleaseManifest {
    ReleaseManifest {
        schema_version: 1,
        version: semver::Version::parse(version).unwrap(),
        channel: ReleaseChannel::Stable,
        platform: String::from("aarch64-apple-darwin"),
        asset_url: url.to_owned(),
        sha256,
        size_bytes,
        min_compatible_version: None,
    }
}

fn sign_manifest(
    manifest: &ReleaseManifest,
    seed: [u8; 32],
    key_id: &str,
) -> (SignedReleaseManifest, TrustedPublicKey) {
    let pair = Ed25519KeyPair::from_seed_unchecked(&seed).unwrap();
    let pub_bytes: [u8; 32] = pair.public_key().as_ref().try_into().unwrap();
    let trusted = TrustedPublicKey::from_bytes(key_id, pub_bytes).unwrap();
    let payload = manifest.signed_payload_bytes().unwrap();
    let sig = pair.sign(&payload);
    let signed = SignedReleaseManifest {
        manifest: manifest.clone(),
        signature: DetachedSignature {
            key_id: key_id.to_owned(),
            signature_base64: BASE64_STANDARD.encode(sig.as_ref()),
        },
    };
    (signed, trusted)
}

async fn spawn_one_shot_http(raw_response: Vec<u8>) -> String {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        if let Ok((mut sock, _)) = listener.accept().await {
            let mut req_buf = [0_u8; 2048];
            let _ = sock.read(&mut req_buf).await;
            let _ = sock.write_all(&raw_response).await;
            let _ = sock.shutdown().await;
        }
    });
    format!("http://{addr}/release.bin")
}

#[test]
fn cldut_039_calver_et_manifest_valident_dates_bornes_sha256_et_urls() {
    // parse_calver_tag : espaces, vide, prefixe 'v' manquant, nombre de composantes, chiffres, zero initial de FIX, FIX > 999.
    for bad in [
        "",
        " v26.12.20.0",
        "v26.12.20.0 ",
        "26.12.20.0",
        "v26.12.20",
        "v2.12.20.0",
        "v26.1.20.0",
        "v26.12.2.0",
        "v26.12.20.",
        "v2a.12.20.0",
        "v26.1a.20.0",
        "v26.12.2a.0",
        "v26.12.20.a",
        "v26.12.20.01",
        "v26.12.20.1000",
        "v26.00.10.0",
        "v26.13.10.0",
        "v26.12.00.0",
        "v26.02.29.0",
        "v26.04.31.0",
        "v26.12.20.0-",
        "v26.12.20.0-latest",
        "v26.12.20.0-rc.LATEST",
        "v26.12.20.0-rc..1",
    ] {
        assert!(
            matches!(parse_calver_tag(bad), Err(UpdateError::InvalidManifest(_))),
            "tag CalVer invalide accepte: {bad}"
        );
    }

    // Annee bissextile (2028) et multi-chiffres FIX (999) + prerelease valide.
    assert_eq!(
        parse_calver_tag("v28.02.29.999-rc.1").unwrap(),
        semver::Version::parse("28.229.999-rc.1").unwrap()
    );
    assert_eq!(
        parse_calver_tag("v26.04.30.12").unwrap(),
        semver::Version::parse("26.430.12").unwrap()
    );

    // parse_release_version : vide/espaces rejetes, CalVer et SemVer acceptes, SemVer invalide rejete.
    assert!(parse_release_version("").is_err());
    assert!(parse_release_version(" 1.0.0").is_err());
    assert_eq!(
        parse_release_version("v26.12.20.0").unwrap(),
        semver::Version::parse("26.1220.0").unwrap()
    );
    assert_eq!(
        parse_release_version("v1.2.3").unwrap(),
        semver::Version::new(1, 2, 3)
    );
    assert!(parse_release_version("not-a-version").is_err());

    // parse_and_validate_base_url : espaces, controles, userinfo/password, fragment '#', schema non http(s), hote absent.
    for bad_url in [
        " https://releases.example/a.bin",
        "https://releases.example/a\n.bin",
        "ftp://releases.example/a.bin",
        "https://user@releases.example/a.bin",
        "https://:pw@releases.example/a.bin",
        "https://releases.example/a.bin#frag",
        "https://releases.example/a.bin#",
        "http://",
    ] {
        assert!(
            parse_and_validate_base_url(bad_url).is_err(),
            "URL invalide acceptee: {bad_url}"
        );
    }
    assert!(parse_and_validate_base_url("https://releases.example/a.bin").is_ok());

    // ReleaseManifest::validate : schema_version != 1, platform vide ou > 128, sha256 court/majuscule, size_bytes == 0.
    let base = sample_manifest(
        "1.2.0",
        "a".repeat(64),
        64,
        "https://releases.example/unleash.bin",
    );
    assert!(base.validate().is_ok());

    let mut bad_schema = base.clone();
    bad_schema.schema_version = 2;
    assert!(matches!(
        bad_schema.validate(),
        Err(UpdateError::InvalidManifest(_))
    ));

    let mut empty_plat = base.clone();
    empty_plat.platform = "   ".to_owned();
    assert!(matches!(
        empty_plat.validate(),
        Err(UpdateError::InvalidManifest(_))
    ));

    let mut huge_plat = base.clone();
    huge_plat.platform = "x".repeat(129);
    assert!(matches!(
        huge_plat.validate(),
        Err(UpdateError::InvalidManifest(_))
    ));

    let mut short_sha = base.clone();
    short_sha.sha256 = "a".repeat(63);
    assert!(matches!(
        short_sha.validate(),
        Err(UpdateError::InvalidManifest(_))
    ));

    let mut zero_size = base;
    zero_size.size_bytes = 0;
    assert!(matches!(
        zero_size.validate(),
        Err(UpdateError::InvalidManifest(_))
    ));
}

#[test]
fn cldut_039_signature_ed25519_rotation_anti_retrogradation_et_canal() {
    let dir = tempdir().unwrap();
    let artifact_path = dir.path().join("bin.dat");
    let content = b"unleash-release-payload-v2";
    std::fs::write(&artifact_path, content).unwrap();
    let digest = hex::encode(Sha256::digest(content));

    let mut manifest = sample_manifest(
        "2.1.0",
        digest.clone(),
        u64::try_from(content.len()).unwrap(),
        "https://releases.example/v2.1.0.bin",
    );
    manifest.min_compatible_version = Some(semver::Version::new(2, 0, 0));

    let (signed, key_active) = sign_manifest(&manifest, [0x39; 32], "k-2026-active");
    let (_, key_old) = sign_manifest(&manifest, [0x40; 32], "k-2025-old");

    // Verification nominale (rotation multi-cles) + min_compatible_version satisfaite.
    let policy_ok = UpdatePolicy::new(
        semver::Version::new(2, 0, 0),
        "aarch64-apple-darwin",
        ReleaseChannel::Stable,
    );
    verify_signed_manifest_for_policy(&signed, &[key_old.clone(), key_active.clone()], &policy_ok)
        .unwrap();

    // Separation de domaine : signature sans domaine rejetee.
    let pair = Ed25519KeyPair::from_seed_unchecked(&[0x39; 32]).unwrap();
    let raw_canon = manifest.canonical_json_bytes().unwrap();
    let wrong_domain_sig = DetachedSignature {
        key_id: "k-2026-active".to_owned(),
        signature_base64: BASE64_STANDARD.encode(pair.sign(&raw_canon).as_ref()),
    };
    assert!(matches!(
        verify_manifest_signature(&manifest, &wrong_domain_sig, &[key_active.clone()]),
        Err(UpdateError::InvalidSignature)
    ));

    // Cle inconnue / key_id avec espace / manifeste modifie.
    let mut tampered = signed.clone();
    tampered.manifest.size_bytes += 1;
    assert!(matches!(
        verify_signed_manifest_for_policy(&tampered, &[key_active.clone()], &policy_ok),
        Err(UpdateError::InvalidSignature)
    ));
    let mut bad_kid = signed.signature.clone();
    bad_kid.key_id = " k-2026-active".to_owned();
    assert!(matches!(
        verify_manifest_signature(&manifest, &bad_kid, &[key_active.clone()]),
        Err(UpdateError::InvalidSignatureEncoding(_))
    ));
    assert!(matches!(
        verify_manifest_signature(&manifest, &signed.signature, &[key_old]),
        Err(UpdateError::UnknownKeyId { .. })
    ));

    // Politique : current < min_compatible_version -> BelowMinCompatibleVersion.
    let too_old = UpdatePolicy::new(
        semver::Version::new(1, 9, 9),
        "aarch64-apple-darwin",
        ReleaseChannel::Stable,
    );
    assert!(matches!(
        enforce_update_policy(&manifest, &too_old),
        Err(UpdateError::BelowMinCompatibleVersion { .. })
    ));

    // Retrogradation -> DowngradeRejected ; meme version avec build metadata -> SameVersionRejected puis admise si allow_reinstall.
    let newer_current = UpdatePolicy::new(
        semver::Version::new(2, 2, 0),
        "aarch64-apple-darwin",
        ReleaseChannel::Stable,
    );
    assert!(matches!(
        enforce_update_policy(&manifest, &newer_current),
        Err(UpdateError::DowngradeRejected { .. })
    ));
    let mut build_meta_manifest = manifest.clone();
    build_meta_manifest.version = semver::Version::parse("2.1.0+build.42").unwrap();
    let same_policy = UpdatePolicy::new(
        semver::Version::new(2, 1, 0),
        "aarch64-apple-darwin",
        ReleaseChannel::Stable,
    );
    assert!(matches!(
        enforce_update_policy(&build_meta_manifest, &same_policy),
        Err(UpdateError::SameVersionRejected { .. })
    ));
    assert!(
        enforce_update_policy(
            &build_meta_manifest,
            &same_policy.with_allow_reinstall(true)
        )
        .is_ok()
    );

    // Pre-release sur Stable, canal Beta sous politique Stable, plateforme divergente.
    let mut pre_stable = manifest.clone();
    pre_stable.version = semver::Version::parse("2.2.0-rc.1").unwrap();
    assert!(matches!(
        enforce_update_policy(&pre_stable, &policy_ok),
        Err(UpdateError::PrereleaseRejectedOnStable { .. })
    ));
    let mut beta_manifest = manifest.clone();
    beta_manifest.channel = ReleaseChannel::Beta;
    assert!(matches!(
        enforce_update_policy(&beta_manifest, &policy_ok),
        Err(UpdateError::ChannelMismatch { .. })
    ));
    let mut other_plat = manifest;
    other_plat.platform = "x86_64-unknown-linux-gnu".to_owned();
    assert!(matches!(
        enforce_update_policy(&other_plat, &policy_ok),
        Err(UpdateError::PlatformMismatch { .. })
    ));

    // Verification fichier streaming : ok, mauvaise taille, mauvaise empreinte.
    verify_file_digest_and_size(
        &artifact_path,
        u64::try_from(content.len()).unwrap(),
        &digest,
    )
    .unwrap();
    assert!(matches!(
        verify_file_digest_and_size(&artifact_path, 999, &digest),
        Err(UpdateError::SizeMismatch { .. })
    ));
    assert!(matches!(
        verify_file_digest_and_size(
            &artifact_path,
            u64::try_from(content.len()).unwrap(),
            &"0".repeat(64)
        ),
        Err(UpdateError::ChecksumMismatch { .. })
    ));
}

#[tokio::test]
async fn cldut_039_telechargement_borne_taille_chunked_et_redirection() {
    let dir = tempdir().unwrap();

    // DownloadConfig::validate : max_bytes == 0, connect_timeout == 0, request_timeout == 0.
    assert!(matches!(
        DownloadConfig::new(dir.path(), 0).validate(),
        Err(UpdateError::InvalidDownloadConfig(_))
    ));
    let mut zero_conn = DownloadConfig::new(dir.path(), 1024);
    zero_conn.connect_timeout = Duration::ZERO;
    assert!(matches!(
        zero_conn.validate(),
        Err(UpdateError::InvalidDownloadConfig(_))
    ));
    let mut zero_req = DownloadConfig::new(dir.path(), 1024);
    zero_req.request_timeout = Duration::ZERO;
    assert!(matches!(
        zero_req.validate(),
        Err(UpdateError::InvalidDownloadConfig(_))
    ));

    // validate_asset_url : localhost loopback autorise seulement si opt-in, domaine externe HTTP toujours refuse.
    assert!(validate_asset_url("http://localhost:8080/a.bin", true).is_ok());
    assert!(matches!(
        validate_asset_url("http://releases.example/a.bin", true),
        Err(UpdateError::InsecureUrlRejected(_))
    ));

    // 1. manifest.size_bytes > config.max_bytes refuse AVANT tout appel reseau.
    let cfg_small = DownloadConfig::new(dir.path(), 8).with_loopback_http_for_tests(true);
    let oversized_manifest = sample_manifest("1.0.0", "a".repeat(64), 32, "http://127.0.0.1:1/a");
    assert!(matches!(
        download_verified_artifact(&oversized_manifest, &cfg_small).await,
        Err(UpdateError::DownloadTooLarge {
            observed_bytes: 32,
            max_bytes: 8
        })
    ));

    let cfg = DownloadConfig::new(dir.path(), 32).with_loopback_http_for_tests(true);
    let body = b"hello-unleash-039";
    let sha = hex::encode(Sha256::digest(body));

    // 2. Content-Length divergent par rapport a manifest.size_bytes -> SizeMismatch.
    let url_cl_mismatch = spawn_one_shot_http(
        b"HTTP/1.1 200 OK\r\nContent-Length: 5\r\nConnection: close\r\n\r\n12345".to_vec(),
    )
    .await;
    let m_cl = sample_manifest("1.0.0", sha.clone(), 17, &url_cl_mismatch);
    assert!(matches!(
        download_verified_artifact(&m_cl, &cfg).await,
        Err(UpdateError::SizeMismatch {
            expected_bytes: 17,
            actual_bytes: 5
        })
    ));

    // 3. Content-Length > config.max_bytes -> DownloadTooLarge.
    let url_cl_huge = spawn_one_shot_http(
        b"HTTP/1.1 200 OK\r\nContent-Length: 999\r\nConnection: close\r\n\r\n".to_vec(),
    )
    .await;
    let m_huge_cl = sample_manifest("1.0.0", sha.clone(), 17, &url_cl_huge);
    assert!(matches!(
        download_verified_artifact(&m_huge_cl, &cfg).await,
        Err(UpdateError::DownloadTooLarge {
            observed_bytes: 999,
            max_bytes: 32
        })
    ));

    // 4. Redirection 302 jamais suivie -> HttpStatus { status: 302 }.
    let url_redir = spawn_one_shot_http(
        b"HTTP/1.1 302 Found\r\nLocation: http://127.0.0.1:9/evil\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
            .to_vec(),
    )
    .await;
    let m_redir = sample_manifest("1.0.0", sha.clone(), 17, &url_redir);
    assert!(matches!(
        download_verified_artifact(&m_redir, &cfg).await,
        Err(UpdateError::HttpStatus { status: 302 })
    ));

    // 5. Flux chunked (sans Content-Length) depassant manifest.size_bytes (mais <= max_bytes) -> SizeMismatch.
    let url_chunk_over = spawn_one_shot_http(
        b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n14\r\n01234567890123456789\r\n0\r\n\r\n"
            .to_vec(),
    )
    .await;
    let m_over = sample_manifest("1.0.0", sha.clone(), 17, &url_chunk_over);
    assert!(matches!(
        download_verified_artifact(&m_over, &cfg).await,
        Err(UpdateError::SizeMismatch {
            expected_bytes: 17,
            actual_bytes: 20
        })
    ));

    // 6. Flux chunked tronque (< manifest.size_bytes) -> SizeMismatch.
    let url_chunk_short = spawn_one_shot_http(
        b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n5\r\nhello\r\n0\r\n\r\n"
            .to_vec(),
    )
    .await;
    let m_short = sample_manifest("1.0.0", sha.clone(), 17, &url_chunk_short);
    assert!(matches!(
        download_verified_artifact(&m_short, &cfg).await,
        Err(UpdateError::SizeMismatch {
            expected_bytes: 17,
            actual_bytes: 5
        })
    ));

    // 7. Flux chunked nominal exact -> StagedArtifact verifie puis supprime automatiquement au Drop.
    let chunk_ok = format!(
        "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n{:x}\r\n{}\r\n0\r\n\r\n",
        body.len(),
        std::str::from_utf8(body).unwrap()
    );
    let url_ok = spawn_one_shot_http(chunk_ok.into_bytes()).await;
    let m_ok = sample_manifest("1.0.0", sha.clone(), 17, &url_ok);
    let staged = download_verified_artifact(&m_ok, &cfg).await.unwrap();
    let staged_path = staged.path().to_path_buf();
    assert_eq!(staged.size_bytes(), 17);
    assert_eq!(staged.sha256(), sha);
    assert!(staged_path.exists());
    drop(staged);
    assert!(!staged_path.exists());

    // 8. Flux chunked de bonne taille mais empreinte alteree -> ChecksumMismatch.
    let tampered = b"iello-unleash-039";
    let chunk_bad_sha = format!(
        "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n{:x}\r\n{}\r\n0\r\n\r\n",
        tampered.len(),
        std::str::from_utf8(tampered).unwrap()
    );
    let url_bad_sha = spawn_one_shot_http(chunk_bad_sha.into_bytes()).await;
    let m_bad_sha = sample_manifest("1.0.0", sha, 17, &url_bad_sha);
    assert!(matches!(
        download_verified_artifact(&m_bad_sha, &cfg).await,
        Err(UpdateError::ChecksumMismatch { .. })
    ));
}
