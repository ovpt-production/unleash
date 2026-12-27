// SPDX-License-Identifier: Apache-2.0
//! CLDB-114 : un atelier persistant joint AI-Guard avec les seuls fichiers qu'AI-Guard lui monte
//! (`unleashd --pinned-guard-mtls-dir`, sans `secret_ref_id`).
//!
//! 1. Un réglage accepté doit pouvoir servir : sans l'identité `GuardPort` de l'atelier (jeton et
//!    clé HMAC), `ConfigureGuard` refuse et dit pourquoi, au lieu de bloquer chaque action ensuite.
//! 2. Avec cette identité, une action va au bout face à un AI-Guard qui exige le certificat client
//!    et le jeton, et qui signe ses réponses.

#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing
)]

use std::fs;
use std::os::unix::fs::PermissionsExt as _;
use std::path::Path;
use std::process::Command;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::time::Duration;

use serde_json::{Value, json};
use tempfile::TempDir;
use tokio::io::{AsyncRead, AsyncReadExt as _, AsyncWriteExt as _};
use tokio::net::TcpListener;
use tokio_rustls::TlsAcceptor;
use tokio_rustls::rustls::crypto::aws_lc_rs;
use tokio_rustls::rustls::pki_types::pem::PemObject as _;
use tokio_rustls::rustls::pki_types::{CertificateDer, PrivateKeyDer};
use tokio_rustls::rustls::server::WebPkiClientVerifier;
use tokio_rustls::rustls::{RootCertStore, ServerConfig};
use unleash_action_broker::GUARD_PORT_PROTOCOL_VERSION;
use unleash_client::{ClientConfig, ClientError, UnleashClient};
use unleash_daemon::{DaemonConfig, DaemonHandle, DaemonStartOutcome, UnleashDaemon};
use unleash_domain::{CommandId, RequestId, Revision};
use unleash_guard_adapter::wire::{
    GuardEvaluateResponseV1_1, GuardHealthResponse, ReasonEntryV1_1, WireCapabilitiesResponse,
    WireGuardDecision, WireHealthStatus,
};
use unleash_guard_adapter::{
    APPROVAL_V1_PROFILE_ID, CONTRACT_VERSION_V1_1, DEFAULT_CONTRACT_VERSION,
};
use unleash_protocol::{ClientKind, CommandEnvelope, ErrorCode, ProtocolVersion, QueryEnvelope};
use uuid::Uuid;

/// Adresse `GuardPort` posée par AI-Guard dans un atelier Kubernetes.
const WORKSPACE_GUARD_URL: &str = "https://gateway-mtls.ai-guard.svc.cluster.local:8443";
const TOKEN_FILE: &str = "workspace-guard.token";
const HMAC_FILE: &str = "workspace-guard-hmac.key";

fn workspace_token() -> String {
    "jeton-factice-".repeat(3)
}

fn workspace_key() -> String {
    "cle-factice-".repeat(4)
}

/// Autorité, serveur et client fabriqués à l'exécution : aucune clé dans le dépôt.
struct Pki(TempDir);

impl Pki {
    fn new() -> Self {
        let pki = Self(tempfile::tempdir().unwrap());
        fs::write(
            pki.0.path().join("ext.cnf"),
            "[req]\ndistinguished_name=dn\n[dn]\n\
             [ca]\nbasicConstraints=critical,CA:TRUE\nkeyUsage=critical,keyCertSign\n\
             [server]\nbasicConstraints=critical,CA:FALSE\nextendedKeyUsage=serverAuth\nsubjectAltName=IP:127.0.0.1\n\
             [client]\nbasicConstraints=critical,CA:FALSE\nextendedKeyUsage=clientAuth\n",
        )
        .unwrap();
        for name in ["ca", "server", "client"] {
            pki.openssl(&format!(
                "ecparam -name prime256v1 -genkey -noout -out {name}.ec"
            ));
            pki.openssl(&format!(
                "pkcs8 -topk8 -nocrypt -in {name}.ec -out {name}.key"
            ));
        }
        pki.openssl(
            "req -new -x509 -days 1 -key ca.key -out ca.crt -subj /CN=ca -config ext.cnf -extensions ca",
        );
        for name in ["server", "client"] {
            pki.openssl(&format!(
                "req -new -key {name}.key -out {name}.csr -subj /CN={name} -config ext.cnf"
            ));
            pki.openssl(&format!(
                "x509 -req -days 1 -sha256 -in {name}.csr -CA ca.crt -CAkey ca.key -CAcreateserial \
                 -out {name}.crt -extfile ext.cnf -extensions {name}"
            ));
        }
        pki
    }

    fn openssl(&self, args: &str) {
        let system = Path::new("/usr/bin/openssl");
        let out = Command::new(if system.is_file() {
            system
        } else {
            Path::new("openssl")
        })
        .args(args.split_whitespace())
        .current_dir(self.0.path())
        .output()
        .unwrap();
        assert!(
            out.status.success(),
            "openssl {args} : {}",
            String::from_utf8_lossy(&out.stderr)
        );
    }

    /// Ce qu'AI-Guard monte dans l'atelier avant CLDB-114 : `tls.crt`, `tls.key` et `ca.crt`.
    fn mount(&self) -> TempDir {
        let mounted = tempfile::tempdir().unwrap();
        for (from, to) in [
            ("client.crt", "tls.crt"),
            ("client.key", "tls.key"),
            ("ca.crt", "ca.crt"),
        ] {
            fs::copy(self.0.path().join(from), mounted.path().join(to)).unwrap();
        }
        mounted
    }

    fn acceptor(&self) -> TlsAcceptor {
        let file = |name: &str| self.0.path().join(name);
        let mut roots = RootCertStore::empty();
        roots
            .add(CertificateDer::from_pem_file(file("ca.crt")).unwrap())
            .unwrap();
        let provider = Arc::new(aws_lc_rs::default_provider());
        let verifier =
            WebPkiClientVerifier::builder_with_provider(Arc::new(roots), Arc::clone(&provider))
                .build()
                .unwrap();
        let config = ServerConfig::builder_with_provider(provider)
            .with_safe_default_protocol_versions()
            .unwrap()
            .with_client_cert_verifier(verifier)
            .with_single_cert(
                vec![CertificateDer::from_pem_file(file("server.crt")).unwrap()],
                PrivateKeyDer::from_pem_file(file("server.key")).unwrap(),
            )
            .unwrap();
        TlsAcceptor::from(Arc::new(config))
    }
}

/// AI-Guard réduit à ses règles de contrat : certificat client exigé, jeton exigé (401 sinon),
/// réponses signées avec la clé de l'atelier.
struct FakeAiGuard {
    url: String,
    refused_without_token: AtomicUsize,
    evaluations: AtomicUsize,
    sign_with_another_key: AtomicBool,
}

impl FakeAiGuard {
    async fn start(pki: &Pki) -> Arc<Self> {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let guard = Arc::new(Self {
            url: format!("https://{}", listener.local_addr().unwrap()),
            refused_without_token: AtomicUsize::new(0),
            evaluations: AtomicUsize::new(0),
            sign_with_another_key: AtomicBool::new(false),
        });
        let (acceptor, served) = (pki.acceptor(), Arc::clone(&guard));
        tokio::spawn(async move {
            while let Ok((stream, _)) = listener.accept().await {
                let (acceptor, guard) = (acceptor.clone(), Arc::clone(&served));
                tokio::spawn(tokio::time::timeout(Duration::from_secs(10), async move {
                    let mut tls = acceptor.accept(stream).await.ok()?;
                    let (head, body) = read_request(&mut tls).await?;
                    let (status, reply) = guard.answer(&head, &body);
                    let reply = format!(
                        "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{reply}",
                        reply.len()
                    );
                    tls.write_all(reply.as_bytes()).await.ok()?;
                    tls.shutdown().await.ok()
                }));
            }
        });
        guard
    }

    fn answer(&self, head: &str, body: &[u8]) -> (&'static str, String) {
        let expected = format!("Bearer {}", workspace_token());
        if header(head, "authorization") != Some(expected.as_str()) {
            self.refused_without_token.fetch_add(1, Ordering::SeqCst);
            return ("401 Unauthorized", String::from("{}"));
        }
        let key = if self.sign_with_another_key.load(Ordering::SeqCst) {
            "autre-cle-factice-".repeat(2)
        } else {
            workspace_key()
        };
        let now_ms = chrono::Utc::now().timestamp_millis();
        let reply = match head.split_whitespace().nth(1) {
            Some("/v1/health") => {
                let mut health = GuardHealthResponse {
                    schema_version: DEFAULT_CONTRACT_VERSION.into(),
                    status: WireHealthStatus::Healthy,
                    contract_version: DEFAULT_CONTRACT_VERSION.into(),
                    policy_version: "1".into(),
                    checked_at_ms: now_ms,
                    signature_sha256: None,
                };
                health.sign_hmac(key.as_bytes()).unwrap();
                serde_json::to_string(&health)
            }
            Some("/v1/capabilities") => {
                let mut capabilities = WireCapabilitiesResponse {
                    schema_version: DEFAULT_CONTRACT_VERSION.into(),
                    protocol_version: GUARD_PORT_PROTOCOL_VERSION.into(),
                    contract_versions: vec![
                        DEFAULT_CONTRACT_VERSION.into(),
                        CONTRACT_VERSION_V1_1.into(),
                    ],
                    mapping_profiles: vec![APPROVAL_V1_PROFILE_ID.into()],
                    default_mapping_profile: APPROVAL_V1_PROFILE_ID.into(),
                    supports_revocation: true,
                    supports_suspend_resume: false,
                    supports_execute_authorized_action: false,
                    supports_remote_approval: true,
                    supports_remote_policy_write: false,
                    supports_policy_summary: true,
                    supports_audit_reference: true,
                    supported_obligations: Vec::new(),
                    supported_effect_classes: vec!["local_write".into()],
                    max_timeout_ms: 60_000,
                    recommended_timeout_ms: 5_000,
                    checked_at_ms: now_ms,
                    signature_sha256: None,
                };
                capabilities.sign_hmac(key.as_bytes()).unwrap();
                serde_json::to_string(&capabilities)
            }
            Some("/v1/evaluate") => {
                let number = self.evaluations.fetch_add(1, Ordering::SeqCst);
                let request: Value = serde_json::from_slice(body).unwrap();
                let text = |field: &str| request[field].as_str().unwrap().to_owned();
                let mut decision = GuardEvaluateResponseV1_1 {
                    schema_version: CONTRACT_VERSION_V1_1.into(),
                    request_id: text("request_id"),
                    authorization_evaluation_id: text("authorization_evaluation_id"),
                    decision: WireGuardDecision::Allow,
                    evaluation_id: format!("evaluation-{number}"),
                    policy_version: "1".into(),
                    policy_revision: 1,
                    reason_code: "ALLOW".into(),
                    reason_message: "Action permise".into(),
                    reasons: vec![ReasonEntryV1_1 {
                        code: "ALLOW".into(),
                        message: "Action permise".into(),
                        source: "policy".into(),
                    }],
                    expires_at_ms: Some(now_ms + 300_000),
                    constraints: Vec::new(),
                    audit_ref: format!("audit:{number}"),
                    request_hash: format!("sha256:{}", "a".repeat(64)),
                    signature_sha256: None,
                };
                decision.sign_hmac(key.as_bytes()).unwrap();
                serde_json::to_string(&decision)
            }
            _ => return ("404 Not Found", String::from("{}")),
        };
        ("200 OK", reply.unwrap())
    }
}

fn header<'a>(head: &'a str, name: &str) -> Option<&'a str> {
    head.lines().find_map(|line| {
        let (key, value) = line.split_once(':')?;
        key.eq_ignore_ascii_case(name).then(|| value.trim())
    })
}

async fn read_request(stream: &mut (impl AsyncRead + Unpin)) -> Option<(String, Vec<u8>)> {
    let mut raw = Vec::new();
    loop {
        if stream.read_buf(&mut raw).await.ok()? == 0 {
            return None;
        }
        let Some(end) = raw.windows(4).position(|bytes| bytes == b"\r\n\r\n") else {
            continue;
        };
        let head = String::from_utf8_lossy(&raw[..end]).into_owned();
        let length: usize =
            header(&head, "content-length").map_or(0, |value| value.parse().unwrap());
        if let Some(body) = raw.get(end + 4..end + 4 + length) {
            return Some((head, body.to_vec()));
        }
    }
}

/// `unleashd` lancé comme par `unleash worker persistent-ui`, et son client.
struct Atelier {
    daemon: DaemonHandle,
    client: UnleashClient,
    guard_url: String,
    last_id: u128,
    _directories: [TempDir; 2],
}

impl Atelier {
    async fn start(guard_url: &str, mounted: &Path) -> Self {
        let (rendezvous, data) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
        fs::set_permissions(rendezvous.path(), fs::Permissions::from_mode(0o700)).unwrap();
        let DaemonStartOutcome::Started(daemon) = UnleashDaemon::start(DaemonConfig {
            data_root: Some(data.path().to_path_buf()),
            rendezvous_dir: Some(rendezvous.path().to_path_buf()),
            pinned_guard_endpoint: Some(guard_url.to_owned()),
            pinned_guard_mtls_dir: Some(mounted.to_path_buf()),
            ..DaemonConfig::default()
        })
        .await
        .unwrap() else {
            panic!("daemon attendu")
        };
        let client = UnleashClient::connect(ClientConfig::new(
            daemon.socket_path().to_path_buf(),
            ClientKind::Cli,
            "cldb-114",
        ))
        .await
        .unwrap();
        Self {
            daemon,
            client,
            guard_url: guard_url.to_owned(),
            last_id: 0xC114_0000,
            _directories: [rendezvous, data],
        }
    }

    async fn command(
        &mut self,
        command_type: &str,
        aggregate_id: Uuid,
        payload: &Value,
    ) -> Result<(), ClientError> {
        self.last_id += 1;
        self.client
            .send_command(&CommandEnvelope {
                protocol_version: ProtocolVersion,
                request_id: RequestId::from_u128(self.last_id),
                command_id: CommandId::from_u128(self.last_id),
                authority_generation: self.client.hello().authority_generation,
                actor_ref: None,
                project_id: None,
                aggregate_id,
                expected_revision: Revision::INITIAL,
                command_type: command_type.into(),
                payload: payload.as_object().unwrap().clone(),
            })
            .await
            .map(|_| ())
    }

    async fn query(&mut self, query_type: &str, payload: &Value) -> Value {
        self.last_id += 1;
        self.client
            .query(&QueryEnvelope {
                protocol_version: ProtocolVersion,
                request_id: RequestId::from_u128(self.last_id),
                query_type: query_type.into(),
                project_id: None,
                payload: payload.as_object().unwrap().clone(),
            })
            .await
            .unwrap()
            .result
    }

    /// Même charge que `unleash worker persistent-ui`.
    async fn configure_guard(&mut self) -> Result<(), ClientError> {
        let generation = self.client.hello().authority_generation.as_uuid();
        let payload = json!({"config": {
            "config_id": "default",
            "guard_mode": "guard_required",
            "endpoint": self.guard_url,
            "transport": "https_mtls",
            "secret_ref_id": null,
            "evaluate_timeout_ms": 5000,
            "health_check_interval_s": 30,
            "decision_cache_max_age_s": 0,
            "fallback_policy_ref": null,
            "guard_mapping_profile": APPROVAL_V1_PROFILE_ID,
            "reason": "persistent_confined_ui mandatory GuardPort v1.1 (fail-closed)"
        }});
        self.command("ConfigureGuard", generation, &payload).await
    }

    async fn guard_health(&mut self) -> String {
        let health = self.query("ReadGuardHealth", &json!({})).await;
        health["health_status"].as_str().unwrap().to_owned()
    }

    /// Demande une sauvegarde et rend son état final, avec le motif s'il y en a un.
    async fn backup(&mut self) -> String {
        let backup_id = Uuid::from_u128(self.last_id + 1);
        self.command("RequestBackup", backup_id, &json!({}))
            .await
            .unwrap();
        tokio::time::timeout(Duration::from_secs(30), async {
            loop {
                let backup = self
                    .query("GetBackupManifest", &json!({"backup_id": backup_id}))
                    .await;
                let state = backup["state"].as_str().unwrap();
                match backup["blocked_reason"].as_str() {
                    Some(reason) => return format!("{state} ({reason})"),
                    None if state == "completed" => return state.to_owned(),
                    None => tokio::time::sleep(Duration::from_millis(25)).await,
                }
            }
        })
        .await
        .expect("la sauvegarde doit aboutir ou être bloquée")
    }
}

#[tokio::test]
async fn cldb_114_atelier_sans_identite_guardport_est_refuse_des_la_configuration() {
    let pki = Pki::new();
    let mounted = pki.mount();
    let (token, key) = (
        mounted.path().join(TOKEN_FILE),
        mounted.path().join(HMAC_FILE),
    );
    let mut atelier = Atelier::start(WORKSPACE_GUARD_URL, mounted.path()).await;

    for (case, file) in [
        ("aucune identité", None),
        ("jeton seul", Some((&token, workspace_token()))),
        ("clé seule", Some((&key, workspace_key()))),
    ] {
        if let Some((path, value)) = &file {
            fs::write(path, value).unwrap();
        }
        let refusal = match atelier.configure_guard().await {
            Err(ClientError::Remote(refusal)) => refusal,
            Err(other) => panic!("{case} : erreur inattendue {other}"),
            Ok(()) => panic!(
                "{case} : réglage accepté, puis AI-Guard `{}` et sauvegarde `{}` ; aucune action de l'atelier ne peut aboutir",
                atelier.guard_health().await,
                atelier.backup().await
            ),
        };
        assert_eq!(refusal.code, ErrorCode::InvalidArgument, "{case}");
        assert!(
            refusal.message.contains("identité GuardPort"),
            "{case} : le refus doit dire quoi corriger, obtenu « {} »",
            refusal.message
        );
        for leak in [
            workspace_token(),
            workspace_key(),
            mounted.path().display().to_string(),
        ] {
            assert!(!refusal.message.contains(&leak), "{case} : fuite de {leak}");
        }
        if let Some((path, _)) = file {
            fs::remove_file(path).unwrap();
        }
    }

    // Témoin : l'identité complète suffit, fins de ligne comprises.
    fs::write(&token, format!("{}\n", workspace_token())).unwrap();
    fs::write(&key, format!("{}\n", workspace_key())).unwrap();
    atelier
        .configure_guard()
        .await
        .expect("un atelier muni de son identité doit être accepté");
    atelier.daemon.shutdown_graceful("test").await.unwrap();
}

#[tokio::test]
async fn cldb_114_atelier_avec_son_identite_mene_une_action_au_bout() {
    let pki = Pki::new();
    let guard = FakeAiGuard::start(&pki).await;
    let mounted = pki.mount();
    fs::write(
        mounted.path().join(TOKEN_FILE),
        format!("{}\n", workspace_token()),
    )
    .unwrap();
    fs::write(
        mounted.path().join(HMAC_FILE),
        format!("{}\n", workspace_key()),
    )
    .unwrap();
    let mut atelier = Atelier::start(&guard.url, mounted.path()).await;
    atelier.configure_guard().await.unwrap();

    assert_eq!(
        atelier.guard_health().await,
        "healthy",
        "AI-Guard a refusé {} appel(s) sans le jeton de l'atelier (401)",
        guard.refused_without_token.load(Ordering::SeqCst)
    );
    assert_eq!(atelier.backup().await, "completed");
    assert_eq!(guard.refused_without_token.load(Ordering::SeqCst), 0);
    let evals_before = guard.evaluations.load(Ordering::SeqCst);
    assert!(
        evals_before >= 1,
        "la sauvegarde doit avoir été soumise à AI-Guard"
    );

    // Une réponse signée avec une autre clé n'est pas crue : la clé de l'atelier sert vraiment.
    guard.sign_with_another_key.store(true, Ordering::SeqCst);
    assert_eq!(atelier.guard_health().await, "unavailable");
    let rejected_backup_id = Uuid::from_u128(atelier.last_id + 1);
    atelier
        .command("RequestBackup", rejected_backup_id, &json!({}))
        .await
        .unwrap();
    tokio::time::sleep(Duration::from_millis(400)).await;
    let rejected = atelier
        .query(
            "GetBackupManifest",
            &json!({"backup_id": rejected_backup_id}),
        )
        .await;
    assert_ne!(rejected["state"].as_str(), Some("completed"));
    assert_eq!(
        guard.evaluations.load(Ordering::SeqCst),
        evals_before,
        "une réponse /v1/capabilities mal signée ne doit jamais atteindre /v1/evaluate"
    );
    atelier.daemon.shutdown_graceful("test").await.unwrap();
}
