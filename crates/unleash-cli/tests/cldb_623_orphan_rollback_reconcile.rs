// SPDX-License-Identifier: Apache-2.0
//! CLDB-623 : `unleash update apply` et `apply_release_update` doivent réconcilier une sauvegarde
//! de rollback orpheline avant l'échange, et `UpdateError::OrphanRollbackPresent` doit nommer
//! le chemin exact du fichier orphelin lorsque la réconciliation n'a pas lieu (`--dry-run` / `apply_atomic_update`).

#![expect(
    clippy::expect_used,
    reason = "Tests d'intégration CLDB-623 sur unleash-update, unleash-cli et unleash-gui"
)]

use std::collections::HashMap;
use std::fmt::Write as _;
use std::fs;
use std::sync::Arc;
use std::time::Duration;

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use ring::rand::SystemRandom;
use ring::signature::{Ed25519KeyPair, KeyPair as _};
use sha2::{Digest as _, Sha256};
use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};
use tokio::net::TcpListener;
use tokio::task::JoinHandle;
use unleash_cli::update::{
    ReleaseChannelArg, UpdateApplyArgs, UpdateApplyStatus, current_platform_triple,
    run_update_apply,
};
use unleash_gui::update_bridge::{
    GuiUpdateApplyRequest, GuiUpdateApplyStatus, GuiUpdaterPolicy, apply_release_update,
};
use unleash_update::{
    DetachedSignature, MANIFEST_SCHEMA_VERSION, RELEASE_MANIFEST_SIGNATURE_DOMAIN, ReleaseChannel,
    ReleaseManifest, SignedReleaseManifest, TrustedPublicKey, apply_atomic_update,
    inspect_orphan_rollbacks,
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
            key_id: String::from("release-cldb-623"),
            signature_base64: BASE64_STANDARD.encode(sig.as_ref()),
        },
    };
    serde_json::to_vec(&signed).expect("json manifest")
}

#[cfg(unix)]
fn write_exec(path: &std::path::Path, bytes: &[u8]) {
    use std::os::unix::fs::PermissionsExt as _;
    fs::write(path, bytes).expect("write binary");
    fs::set_permissions(path, fs::Permissions::from_mode(0o755)).expect("chmod 0755");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn cldb_623_apply_cli_et_gui_reconcilient_rollback_orphelin() {
    let (pair, pub_bytes, pub_hex) = gen_keypair();
    let new_bin = b"#!/bin/sh\necho unleash-v0.2.0\nexit 0\n".to_vec();
    let new_sha = hex::encode(Sha256::digest(&new_bin));
    let platform = current_platform_triple();

    let server = StubServer::start(|base| {
        let manifest = ReleaseManifest {
            schema_version: MANIFEST_SCHEMA_VERSION,
            version: semver::Version::new(0, 2, 0),
            channel: ReleaseChannel::Stable,
            platform: platform.clone(),
            asset_url: format!("{base}/unleash.bin"),
            sha256: new_sha.clone(),
            size_bytes: u64::try_from(new_bin.len()).expect("u64"),
            min_compatible_version: None,
        };
        HashMap::from([
            (String::from("/manifest.json"), sign(&manifest, &pair)),
            (String::from("/unleash.bin"), new_bin.clone()),
        ])
    })
    .await;

    // 1. CLI : sauvegarde orpheline identique laissée après interruption -> réconciliée et appliquée
    let tmp_cli = tempfile::tempdir().expect("tempdir cli");
    let target_cli = tmp_cli.path().join("unleash");
    let old_bin = b"#!/bin/sh\necho unleash-v0.1.0\nexit 0\n";
    write_exec(&target_cli, old_bin);
    let orphan_cli = tmp_cli.path().join("unleash.rollback.1700000001");
    fs::write(&orphan_cli, old_bin).expect("write orphan cli");

    let cli_args = UpdateApplyArgs {
        manifest_url: server.url("/manifest.json"),
        public_key_hex: pub_hex.clone(),
        key_id: Some(String::from("release-cldb-623")),
        target_bin: target_cli.clone(),
        channel: ReleaseChannelArg::Stable,
        current_version: Some(String::from("0.1.0")),
        platform: Some(platform.clone()),
        dry_run: false,
        allow_insecure_loopback_http: true,
        verify_exec_arg: None,
    };
    let cli_res = run_update_apply(&cli_args, Duration::from_secs(10)).await;
    let cli_report = cli_res.expect(
        "CLDB-623 : run_update_apply doit réconcilier le rollback orphelin avant d'appliquer la mise à jour",
    );
    assert_eq!(cli_report.status, UpdateApplyStatus::Applied);
    assert_eq!(fs::read(&target_cli).expect("read cli"), new_bin);
    assert!(
        inspect_orphan_rollbacks(&target_cli)
            .expect("inspect")
            .is_empty()
    );

    // 2. GUI bridge : même réconciliation avant apply_release_update
    let tmp_gui = tempfile::tempdir().expect("tempdir gui");
    let target_gui = tmp_gui.path().join("unleash-desktop");
    write_exec(&target_gui, old_bin);
    let orphan_gui = tmp_gui.path().join("unleash-desktop.rollback.1700000002");
    fs::write(&orphan_gui, old_bin).expect("write orphan gui");

    let key = TrustedPublicKey::from_bytes("release-cldb-623", pub_bytes).expect("key");
    let policy = GuiUpdaterPolicy::new(server.url("/manifest.json"), vec![key], target_gui.clone())
        .expect("policy")
        .with_current_version(semver::Version::new(0, 1, 0))
        .with_platform(platform)
        .with_loopback_http_for_tests(true)
        .with_timeout(Duration::from_secs(10));
    let gui_res = apply_release_update(
        &policy,
        &GuiUpdateApplyRequest {
            channel: Some(String::from("stable")),
            dry_run: false,
            expected_target_version: Some(String::from("0.2.0")),
        },
    )
    .await;
    let gui_report = gui_res.expect(
        "CLDB-623 : apply_release_update doit réconcilier le rollback orphelin avant d'appliquer la mise à jour",
    );
    assert_eq!(gui_report.status, GuiUpdateApplyStatus::Applied);
    assert_eq!(fs::read(&target_gui).expect("read gui"), new_bin);
    assert!(
        inspect_orphan_rollbacks(&target_gui)
            .expect("inspect gui")
            .is_empty()
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn cldb_623_erreur_rollback_orphelin_inclut_chemin_exact() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let target = tmp.path().join("unleash");
    let staged = tmp.path().join("unleash.staged");
    let orphan = tmp.path().join("unleash.rollback.1700000099");
    let bytes = b"new-binary-bytes";
    let sha = hex::encode(Sha256::digest(bytes));
    fs::write(&target, b"old-binary-bytes").expect("write target");
    fs::write(&staged, bytes).expect("write staged");
    fs::write(&orphan, b"stale-backup").expect("write orphan");

    let err = apply_atomic_update(&target, &staged, &sha, |_| Ok(()))
        .expect_err("apply_atomic_update doit refuser en présence d'un rollback orphelin");
    let msg = err.to_string();
    let expected_path = orphan.display().to_string();
    assert!(
        msg.contains(&expected_path),
        "CLDB-623 : le message d'erreur OrphanRollbackPresent doit nommer le chemin exact '{expected_path}' (obtenu: '{msg}')"
    );
}
