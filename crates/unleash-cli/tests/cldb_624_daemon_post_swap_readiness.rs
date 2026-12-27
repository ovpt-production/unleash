// SPDX-License-Identifier: Apache-2.0
//! CLDB-624 : la mise à jour d'`unleashd` doit vérifier le démarrage effectif du nouveau démon
//! (statut JSON `ready`) avant de supprimer la sauvegarde de rollback, et restaurer l'ancienne
//! version si le nouveau démon répond à `--version` mais échoue ou se dégrade au démarrage.

#![expect(
    clippy::expect_used,
    reason = "Tests d'intégration CLDB-624 sur unleash-update, unleash-cli et unleash-gui"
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
use unleash_gui::update_bridge::{GuiUpdateApplyRequest, GuiUpdaterPolicy, apply_release_update};
use unleash_update::{
    DetachedSignature, MANIFEST_SCHEMA_VERSION, RELEASE_MANIFEST_SIGNATURE_DOMAIN, ReleaseChannel,
    ReleaseManifest, SignedReleaseManifest, TrustedPublicKey, inspect_orphan_rollbacks,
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
            key_id: String::from("release-cldb-624"),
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
async fn cldb_624_daemon_qui_echoue_au_demarrage_declenche_rollback_cli_et_gui() {
    let (pair, pub_bytes, pub_hex) = gen_keypair();
    // Répond 0 à `--version`, mais échoue dès le vrai démarrage.
    let broken_daemon =
        b"#!/bin/sh\nif [ \"$1\" = \"--version\" ] || [ \"$1\" = \"--help\" ]; then echo unleashd 0.2.0; exit 0; fi\nexit 1\n"
            .to_vec();
    let broken_sha = hex::encode(Sha256::digest(&broken_daemon));
    let platform = current_platform_triple();

    let server = StubServer::start(|base| {
        let manifest = ReleaseManifest {
            schema_version: MANIFEST_SCHEMA_VERSION,
            version: semver::Version::new(0, 2, 0),
            channel: ReleaseChannel::Stable,
            platform: platform.clone(),
            asset_url: format!("{base}/unleashd.bin"),
            sha256: broken_sha.clone(),
            size_bytes: u64::try_from(broken_daemon.len()).expect("u64"),
            min_compatible_version: None,
        };
        HashMap::from([
            (String::from("/manifest.json"), sign(&manifest, &pair)),
            (String::from("/unleashd.bin"), broken_daemon.clone()),
        ])
    })
    .await;

    let old_daemon = b"#!/bin/sh\necho unleashd 0.1.0\nexit 0\n".to_vec();

    // 1. CLI
    let tmp_cli = tempfile::tempdir().expect("tempdir cli");
    let target_cli = tmp_cli.path().join("unleashd");
    write_exec(&target_cli, &old_daemon);

    let cli_args = UpdateApplyArgs {
        manifest_url: server.url("/manifest.json"),
        public_key_hex: pub_hex,
        key_id: Some(String::from("release-cldb-624")),
        target_bin: target_cli.clone(),
        channel: ReleaseChannelArg::Stable,
        current_version: Some(String::from("0.1.0")),
        platform: Some(platform.clone()),
        dry_run: false,
        allow_insecure_loopback_http: true,
        verify_exec_arg: None,
    };
    let cli_err = run_update_apply(&cli_args, Duration::from_secs(5)).await;
    assert!(
        cli_err.is_err(),
        "CLDB-624 : CLI doit refuser un unleashd qui répond à --version mais échoue au démarrage et restaurer l'ancienne version"
    );
    assert_eq!(
        fs::read(&target_cli).expect("read restored cli"),
        old_daemon,
        "CLDB-624 : l'ancien unleashd doit être intégralement restauré côté CLI"
    );
    assert!(
        inspect_orphan_rollbacks(&target_cli)
            .expect("orphans cli")
            .is_empty()
    );

    // 1b. Un --verify-exec-arg personnalisé (ex. --help) ne doit pas contourner la sonde ready sur unleashd.
    let cli_custom_arg = UpdateApplyArgs {
        verify_exec_arg: Some(String::from("--help")),
        ..cli_args
    };
    let cli_custom_err = run_update_apply(&cli_custom_arg, Duration::from_secs(5)).await;
    assert!(
        cli_custom_err.is_err(),
        "CLDB-624 : --verify-exec-arg=--help ne doit pas contourner la sonde ready sur unleashd"
    );
    assert_eq!(
        fs::read(&target_cli).expect("read restored cli custom arg"),
        old_daemon,
        "CLDB-624 : l'ancien unleashd doit être restauré même avec --verify-exec-arg personnalisé"
    );

    // 2. GUI bridge
    let tmp_gui = tempfile::tempdir().expect("tempdir gui");
    let target_gui = tmp_gui.path().join("unleashd");
    write_exec(&target_gui, &old_daemon);
    let key = TrustedPublicKey::from_bytes("release-cldb-624", pub_bytes).expect("key");
    let policy = GuiUpdaterPolicy::new(server.url("/manifest.json"), vec![key], target_gui.clone())
        .expect("policy")
        .with_current_version(semver::Version::new(0, 1, 0))
        .with_platform(platform)
        .with_loopback_http_for_tests(true)
        .with_timeout(Duration::from_secs(5));

    let gui_err = apply_release_update(
        &policy,
        &GuiUpdateApplyRequest {
            channel: Some(String::from("stable")),
            dry_run: false,
            expected_target_version: Some(String::from("0.2.0")),
        },
    )
    .await;
    assert!(
        gui_err.is_err(),
        "CLDB-624 : GUI bridge doit refuser un unleashd qui échoue au démarrage et restaurer l'ancienne version"
    );
    assert_eq!(
        fs::read(&target_gui).expect("read restored gui"),
        old_daemon,
        "CLDB-624 : l'ancien unleashd doit être intégralement restauré côté GUI"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn cldb_624_daemon_sain_ready_est_conserve_et_mode_degrade_est_rejete() {
    let (pair, _pub_bytes, pub_hex) = gen_keypair();
    let healthy_daemon = b"#!/bin/sh\nif [ \"$1\" = \"--version\" ]; then echo unleashd 0.2.0; exit 0; fi\necho '{\"status\":\"ready\",\"socket_path\":\"/tmp/ok.sock\"}'\nsleep 10\n".to_vec();
    let healthy_sha = hex::encode(Sha256::digest(&healthy_daemon));
    let degraded_daemon = b"#!/bin/sh\nif [ \"$1\" = \"--version\" ]; then echo unleashd 0.2.1; exit 0; fi\necho '{\"status\":\"read_only_recovery\",\"socket_path\":\"/tmp/ro.sock\"}'\nsleep 10\n".to_vec();
    let degraded_sha = hex::encode(Sha256::digest(&degraded_daemon));
    let platform = current_platform_triple();

    let server = StubServer::start(|base| {
        let m_ok = ReleaseManifest {
            schema_version: MANIFEST_SCHEMA_VERSION,
            version: semver::Version::new(0, 2, 0),
            channel: ReleaseChannel::Stable,
            platform: platform.clone(),
            asset_url: format!("{base}/healthy.bin"),
            sha256: healthy_sha.clone(),
            size_bytes: u64::try_from(healthy_daemon.len()).expect("u64"),
            min_compatible_version: None,
        };
        let m_deg = ReleaseManifest {
            schema_version: MANIFEST_SCHEMA_VERSION,
            version: semver::Version::new(0, 2, 1),
            channel: ReleaseChannel::Stable,
            platform: platform.clone(),
            asset_url: format!("{base}/degraded.bin"),
            sha256: degraded_sha.clone(),
            size_bytes: u64::try_from(degraded_daemon.len()).expect("u64"),
            min_compatible_version: None,
        };
        HashMap::from([
            (String::from("/healthy.json"), sign(&m_ok, &pair)),
            (String::from("/healthy.bin"), healthy_daemon.clone()),
            (String::from("/degraded.json"), sign(&m_deg, &pair)),
            (String::from("/degraded.bin"), degraded_daemon.clone()),
        ])
    })
    .await;

    let tmp = tempfile::tempdir().expect("tempdir");
    let target = tmp.path().join("unleashd");
    let old_daemon = b"#!/bin/sh\necho unleashd 0.1.0\nexit 0\n".to_vec();
    write_exec(&target, &old_daemon);

    // 1. Démon sain qui émet ready -> appliqué et sauvegarde nettoyée.
    let ok_args = UpdateApplyArgs {
        manifest_url: server.url("/healthy.json"),
        public_key_hex: pub_hex.clone(),
        key_id: Some(String::from("release-cldb-624")),
        target_bin: target.clone(),
        channel: ReleaseChannelArg::Stable,
        current_version: Some(String::from("0.1.0")),
        platform: Some(platform.clone()),
        dry_run: false,
        allow_insecure_loopback_http: true,
        verify_exec_arg: None,
    };
    let report = run_update_apply(&ok_args, Duration::from_secs(5))
        .await
        .expect("démon sain prêt doit être installé");
    assert_eq!(report.status, UpdateApplyStatus::Applied);
    assert!(report.backup_cleaned);
    assert_eq!(fs::read(&target).expect("read installed"), healthy_daemon);

    // 2. Démon dégradé (read_only_recovery) -> refusé et retour à la version saine précédente.
    let deg_args = UpdateApplyArgs {
        manifest_url: server.url("/degraded.json"),
        public_key_hex: pub_hex,
        key_id: Some(String::from("release-cldb-624")),
        target_bin: target.clone(),
        channel: ReleaseChannelArg::Stable,
        current_version: Some(String::from("0.2.0")),
        platform: Some(platform),
        dry_run: false,
        allow_insecure_loopback_http: true,
        verify_exec_arg: None,
    };
    let deg_res = run_update_apply(&deg_args, Duration::from_secs(5)).await;
    assert!(
        deg_res.is_err(),
        "CLDB-624 : un unleashd qui démarre en mode diagnostic dégradé ne doit pas remplacer le démon sain"
    );
    assert_eq!(
        fs::read(&target).expect("read restored healthy"),
        healthy_daemon
    );
}
