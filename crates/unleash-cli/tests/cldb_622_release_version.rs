// SPDX-License-Identifier: Apache-2.0
//! CLDB-622 : `UNLEASH_RELEASE_VERSION` doit être injectée à la publication, `update` doit
//! refuser l'absence de version explicite en compilation locale (au lieu de supposer `1.0.0`),
//! et `.github/workflows/release.yml` doit injecter la variable et vérifier `--version`.

#![expect(
    clippy::expect_used,
    reason = "Tests d'intégration CLDB-622 sur unleash-cli, unleash-gui et release.yml"
)]

use std::collections::HashMap;
use std::fmt::Write as _;
use std::fs;
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::Arc;
use std::time::Duration;

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use ring::rand::SystemRandom;
use ring::signature::{Ed25519KeyPair, KeyPair as _};
use sha2::{Digest as _, Sha256};
use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};
use tokio::net::TcpListener;
use tokio::process::Command;
use tokio::task::JoinHandle;
use unleash_cli::update::current_platform_triple;
use unleash_gui::update_bridge::{
    GuiUpdateCheckRequest, GuiUpdateCheckStatus, GuiUpdaterPolicy, check_release_update,
};
use unleash_update::{
    DetachedSignature, MANIFEST_SCHEMA_VERSION, RELEASE_MANIFEST_SIGNATURE_DOMAIN, ReleaseChannel,
    ReleaseManifest, SignedReleaseManifest, TrustedPublicKey, parse_release_version,
};

struct StubServer {
    base_url: String,
    task: JoinHandle<()>,
}

impl StubServer {
    async fn start(routes_builder: impl FnOnce(&str) -> HashMap<String, Vec<u8>>) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind loopback");
        let base_url = format!("http://{}", listener.local_addr().expect("addr"));
        let routes = Arc::new(routes_builder(&base_url));
        let task = tokio::spawn(async move {
            while let Ok((mut stream, _)) = listener.accept().await {
                let routes = Arc::clone(&routes);
                tokio::spawn(async move {
                    let mut buf = [0_u8; 4096];
                    let Ok(n) = stream.read(&mut buf).await else {
                        return;
                    };
                    let req = String::from_utf8_lossy(&buf[..n]);
                    let path = req
                        .lines()
                        .next()
                        .and_then(|l| l.split_whitespace().nth(1))
                        .unwrap_or("/");
                    if let Some(body) = routes.get(path) {
                        let mut head = String::new();
                        let _ = write!(
                            head,
                            "HTTP/1.1 200 OK\r\nContent-Type: application/octet-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                            body.len()
                        );
                        let _ = stream.write_all(head.as_bytes()).await;
                        let _ = stream.write_all(body).await;
                    } else {
                        let _ = stream
                            .write_all(
                                b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                            )
                            .await;
                    }
                    let _ = stream.shutdown().await;
                });
            }
        });
        Self { base_url, task }
    }

    fn url(&self, path: &str) -> String {
        format!("{}{}", self.base_url, path)
    }
}

impl Drop for StubServer {
    fn drop(&mut self) {
        self.task.abort();
    }
}

fn gen_keypair() -> (Ed25519KeyPair, [u8; 32], String) {
    let rng = SystemRandom::new();
    let pkcs8 = Ed25519KeyPair::generate_pkcs8(&rng).expect("pkcs8");
    let pair = Ed25519KeyPair::from_pkcs8(pkcs8.as_ref()).expect("keypair");
    let pub_bytes: [u8; 32] = pair
        .public_key()
        .as_ref()
        .try_into()
        .expect("32-byte pubkey");
    let pub_hex = hex::encode(pub_bytes);
    (pair, pub_bytes, pub_hex)
}

fn sign(manifest: &ReleaseManifest, pair: &Ed25519KeyPair) -> Vec<u8> {
    let canonical = serde_jcs::to_vec(manifest).expect("jcs");
    let mut payload = Vec::with_capacity(RELEASE_MANIFEST_SIGNATURE_DOMAIN.len() + canonical.len());
    payload.extend_from_slice(RELEASE_MANIFEST_SIGNATURE_DOMAIN);
    payload.extend_from_slice(&canonical);
    let sig = pair.sign(&payload);
    let signed = SignedReleaseManifest {
        manifest: manifest.clone(),
        signature: DetachedSignature {
            key_id: String::from("release-cldb-622"),
            signature_base64: BASE64_STANDARD.encode(sig.as_ref()),
        },
    };
    serde_json::to_vec(&signed).expect("json manifest")
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn cldb_622_cli_refuse_update_sans_current_version_en_build_local() {
    let (pair, _pub_bytes, pub_hex) = gen_keypair();
    let artifact = b"#!/bin/sh\necho old-release-v26.12.21.0\nexit 0\n".to_vec();
    let sha = hex::encode(Sha256::digest(&artifact));
    let platform = current_platform_triple();

    let server = StubServer::start(|base| {
        let manifest = ReleaseManifest {
            schema_version: MANIFEST_SCHEMA_VERSION,
            version: parse_release_version("v26.12.21.0").expect("calver"),
            channel: ReleaseChannel::Stable,
            platform: platform.clone(),
            asset_url: format!("{base}/unleash.bin"),
            sha256: sha.clone(),
            size_bytes: u64::try_from(artifact.len()).expect("u64"),
            min_compatible_version: None,
        };
        HashMap::from([
            (String::from("/manifest.json"), sign(&manifest, &pair)),
            (String::from("/unleash.bin"), artifact.clone()),
        ])
    })
    .await;

    let tmp = tempfile::tempdir().expect("tempdir");
    let target = tmp.path().join("unleash");
    let current_bytes = b"#!/bin/sh\necho current-v26.12.23.1\nexit 0\n".to_vec();
    fs::write(&target, &current_bytes).expect("write target");

    let check_out = Command::new(env!("CARGO_BIN_EXE_unleash"))
        .args([
            "update",
            "check",
            "--manifest-url",
            &server.url("/manifest.json"),
            "--public-key-hex",
            &pub_hex,
            "--allow-insecure-loopback-http",
            "--json",
        ])
        .stdin(Stdio::null())
        .output()
        .await
        .expect("run unleash update check");
    assert!(
        !check_out.status.success(),
        "CLDB-622 : `unleash update check` sans --current-version ni UNLEASH_RELEASE_VERSION ne doit pas supposer 1.0.0 et annoncer v26.12.21.0 comme mise à jour (stdout={})",
        String::from_utf8_lossy(&check_out.stdout)
    );

    let apply_out = Command::new(env!("CARGO_BIN_EXE_unleash"))
        .args([
            "update",
            "apply",
            "--manifest-url",
            &server.url("/manifest.json"),
            "--public-key-hex",
            &pub_hex,
            "--target-bin",
            &target.display().to_string(),
            "--allow-insecure-loopback-http",
            "--json",
        ])
        .stdin(Stdio::null())
        .output()
        .await
        .expect("run unleash update apply");
    assert!(
        !apply_out.status.success(),
        "CLDB-622 : `unleash update apply` sans --current-version ni UNLEASH_RELEASE_VERSION ne doit pas écraser le binaire"
    );
    assert_eq!(
        fs::read(&target).expect("read target"),
        current_bytes,
        "CLDB-622 : le binaire cible doit rester intact"
    );

    // Témoin : avec --current-version explicite, l'anti-downgrade et la mise à jour fonctionnent.
    let downgrade_out = Command::new(env!("CARGO_BIN_EXE_unleash"))
        .args([
            "update",
            "check",
            "--manifest-url",
            &server.url("/manifest.json"),
            "--public-key-hex",
            &pub_hex,
            "--current-version",
            "v26.12.23.1",
            "--allow-insecure-loopback-http",
            "--json",
        ])
        .stdin(Stdio::null())
        .output()
        .await
        .expect("run downgrade witness");
    assert_eq!(downgrade_out.status.code(), Some(6));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn cldb_622_gui_refuse_version_implicite_et_release_yml_verifie_version() {
    let (pair, pub_bytes, _pub_hex) = gen_keypair();
    let artifact = b"#!/bin/sh\necho old-gui\nexit 0\n".to_vec();
    let sha = hex::encode(Sha256::digest(&artifact));
    let platform = current_platform_triple();

    let server = StubServer::start(|base| {
        let manifest = ReleaseManifest {
            schema_version: MANIFEST_SCHEMA_VERSION,
            version: parse_release_version("v26.12.21.0").expect("calver"),
            channel: ReleaseChannel::Stable,
            platform: platform.clone(),
            asset_url: format!("{base}/gui.bin"),
            sha256: sha.clone(),
            size_bytes: u64::try_from(artifact.len()).expect("u64"),
            min_compatible_version: None,
        };
        HashMap::from([
            (String::from("/manifest.json"), sign(&manifest, &pair)),
            (String::from("/gui.bin"), artifact.clone()),
        ])
    })
    .await;

    let tmp = tempfile::tempdir().expect("tempdir");
    let target = tmp.path().join("unleash-gui");
    fs::write(&target, b"#!/bin/sh\nexit 0\n").expect("write gui target");
    let key = TrustedPublicKey::from_bytes("release-cldb-622", pub_bytes).expect("trusted key");

    let implicit_policy = GuiUpdaterPolicy::new(server.url("/manifest.json"), vec![key], target)
        .expect("policy")
        .with_loopback_http_for_tests(true)
        .with_timeout(Duration::from_secs(5));

    let res = check_release_update(&implicit_policy, &GuiUpdateCheckRequest::default()).await;
    assert!(
        res.is_err(),
        "CLDB-622 : GuiUpdaterPolicy sans UNLEASH_RELEASE_VERSION ni with_current_version ne doit pas accepter v26.12.21.0 face à 1.0.0 implicite (obtenu: {res:?})"
    );

    let older_policy = implicit_policy
        .clone()
        .with_current_version(parse_release_version("v26.12.20.0").expect("calver"));
    let ok_resp = check_release_update(&older_policy, &GuiUpdateCheckRequest::default())
        .await
        .expect("mise à jour avec version explicite doit réussir");
    assert_eq!(ok_resp.status, GuiUpdateCheckStatus::UpdateAvailable);

    let workflow_path =
        PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../.github/workflows/release.yml");
    let workflow = fs::read_to_string(&workflow_path).expect("lire release.yml");
    assert!(
        workflow.matches("UNLEASH_RELEASE_VERSION").count() >= 2,
        "CLDB-622 : .github/workflows/release.yml doit injecter UNLEASH_RELEASE_VERSION depuis le tag de release"
    );
    assert!(
        workflow.contains("--version") && workflow.contains("TAG"),
        "CLDB-622 : .github/workflows/release.yml doit vérifier que --version correspond au tag publié"
    );
}
