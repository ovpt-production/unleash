// SPDX-License-Identifier: Apache-2.0
//! CLDB-630 : le transport Gemini doit suivre nextPageToken jusqu a la fin de la liste
//! et refuser fail-closed toute pagination tronquee ou cyclique.

use super::*;
use std::process::Command;
use tokio_rustls::rustls::ServerConfig;
use tokio_rustls::rustls::crypto::aws_lc_rs;
use tokio_rustls::rustls::pki_types::{CertificateDer, PrivateKeyDer, PrivatePkcs8KeyDer};

struct LocalTls {
    _dir: tempfile::TempDir,
    ca_der: Vec<u8>,
    server: Arc<ServerConfig>,
}

fn run_openssl(cmd: &mut Command) {
    let out = cmd.output().expect("run openssl");
    assert!(
        out.status.success(),
        "openssl failed: {}",
        String::from_utf8_lossy(&out.stderr)
    );
}

impl LocalTls {
    fn new() -> Self {
        let dir = tempfile::tempdir().expect("tempdir");
        let root = dir.path();
        let (ca_key, ca_pem, ca_der_p) = (
            root.join("ca.key"),
            root.join("ca.pem"),
            root.join("ca.der"),
        );
        let (srv_key, srv_csr, srv_pem) =
            (root.join("s.key"), root.join("s.csr"), root.join("s.pem"));
        let (cert_der, key_der, cfg) =
            (root.join("s.der"), root.join("sk.der"), root.join("f.cnf"));
        std::fs::write(
            &cfg,
            "[req]
distinguished_name=dn
[dn]
[ca]
basicConstraints=critical,CA:TRUE
keyUsage=critical,keyCertSign,cRLSign
[server]
basicConstraints=critical,CA:FALSE
keyUsage=critical,digitalSignature
extendedKeyUsage=serverAuth
subjectAltName=DNS:localhost
",
        )
        .unwrap();
        for k in [&ca_key, &srv_key] {
            run_openssl(
                Command::new("/usr/bin/openssl")
                    .args([
                        "ecparam",
                        "-name",
                        "prime256v1",
                        "-genkey",
                        "-noout",
                        "-out",
                    ])
                    .arg(k),
            );
        }
        run_openssl(
            Command::new("/usr/bin/openssl")
                .args(["req", "-new", "-x509", "-key"])
                .arg(&ca_key)
                .args(["-out"])
                .arg(&ca_pem)
                .args(["-days", "1", "-subj", "/CN=Unleash CA", "-config"])
                .arg(&cfg)
                .args(["-extensions", "ca"]),
        );
        run_openssl(
            Command::new("/usr/bin/openssl")
                .args(["req", "-new", "-key"])
                .arg(&srv_key)
                .args(["-out"])
                .arg(&srv_csr)
                .args(["-subj", "/CN=localhost"]),
        );
        run_openssl(
            Command::new("/usr/bin/openssl")
                .args(["x509", "-req", "-in"])
                .arg(&srv_csr)
                .args(["-CA"])
                .arg(&ca_pem)
                .args(["-CAkey"])
                .arg(&ca_key)
                .args(["-CAcreateserial", "-out"])
                .arg(&srv_pem)
                .args(["-days", "1", "-sha256", "-extfile"])
                .arg(&cfg)
                .args(["-extensions", "server"]),
        );
        run_openssl(
            Command::new("/usr/bin/openssl")
                .args(["x509", "-in"])
                .arg(&srv_pem)
                .args(["-outform", "DER", "-out"])
                .arg(&cert_der),
        );
        run_openssl(
            Command::new("/usr/bin/openssl")
                .args(["pkcs8", "-topk8", "-nocrypt", "-in"])
                .arg(&srv_key)
                .args(["-outform", "DER", "-out"])
                .arg(&key_der),
        );
        run_openssl(
            Command::new("/usr/bin/openssl")
                .args(["x509", "-in"])
                .arg(&ca_pem)
                .args(["-outform", "DER", "-out"])
                .arg(&ca_der_p),
        );
        let cert = CertificateDer::from(std::fs::read(&cert_der).unwrap());
        let key = PrivateKeyDer::Pkcs8(PrivatePkcs8KeyDer::from(std::fs::read(&key_der).unwrap()));
        let server = ServerConfig::builder_with_provider(Arc::new(aws_lc_rs::default_provider()))
            .with_safe_default_protocol_versions()
            .unwrap()
            .with_no_client_auth()
            .with_single_cert(vec![cert], key)
            .unwrap();
        Self {
            _dir: dir,
            ca_der: std::fs::read(&ca_der_p).unwrap(),
            server: Arc::new(server),
        }
    }
}

async fn spawn_https_pages(
    fixture: &LocalTls,
    responses: Vec<String>,
) -> (
    u16,
    tokio::sync::oneshot::Receiver<Vec<String>>,
    tokio::task::JoinHandle<()>,
) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let acceptor = TlsAcceptor::from(Arc::clone(&fixture.server));
    let (tx, rx) = tokio::sync::oneshot::channel();
    let handle = tokio::spawn(async move {
        let mut received = Vec::new();
        for response in responses {
            let Ok((tcp, _)) = listener.accept().await else {
                break;
            };
            let Ok(mut tls) = acceptor.accept(tcp).await else {
                break;
            };
            let mut req_bytes = Vec::new();
            let mut buf = [0_u8; 4096];
            loop {
                match tls.read(&mut buf).await {
                    Ok(0) | Err(_) => break,
                    Ok(n) => {
                        req_bytes.extend_from_slice(&buf[..n]);
                        if req_bytes.windows(4).any(|w| w == b"\r\n\r\n") {
                            break;
                        }
                    }
                }
            }
            received.push(String::from_utf8_lossy(&req_bytes).into_owned());
            let _ = tls.write_all(response.as_bytes()).await;
            let _ = tls.shutdown().await;
        }
        let _ = tx.send(received);
    });
    (port, rx, handle)
}

fn http_ok(body: &str) -> String {
    format!(
        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
        body.len(),
        body
    )
}

#[tokio::test]
async fn cldb_630_gemini_suit_next_page_token_jusqu_a_la_liste_complete() {
    let fixture = LocalTls::new();
    let page1 = r#"{"models":[{"name":"models/gemini-3.5-flash-lite","displayName":"Gemini 3.5 Flash-Lite"}],"nextPageToken":"tok-page-2"}"#;
    let page2 = r#"{"models":[{"name":"models/gemini-neon","displayName":"Gemini Neon"}]}"#;
    let (port, reqs_rx, server) =
        spawn_https_pages(&fixture, vec![http_ok(page1), http_ok(page2)]).await;

    let sref = SecretRef::new("secret:gemini-cldb630").unwrap();
    let request = FrozenExtendedInventoryRequest::new(ExtendedInventorySpec {
        endpoint: format!("https://localhost:{port}/v1beta/models"),
        dialect: ExtendedInventoryDialect::GoogleGeminiModels,
        placement: PlacementClass::ExternalCloud,
        locality: DataLocality::ApprovedRemote,
        model_policy: ModelPolicy::AllowedBounded,
        profile: sample_profile(),
        auth: ExtendedInventoryAuth::GoogleApiKey {
            secret_ref: sref.clone(),
        },
        tls: None,
        extra_headers: BTreeMap::new(),
        connect_timeout_ms: 1000,
        timeout_ms: 3000,
        max_response_bytes: 65_536,
    })
    .unwrap()
    .with_fixture_tls_roots(ProbeTlsRoots::pinned(std::slice::from_ref(&fixture.ca_der)).unwrap());

    let exec = run_brokered(request, Some((&sref, "AIzaFakePaginationKey"))).await;
    server.abort();
    let names: Vec<String> = match exec.outcome {
        InventoryOutcome::Listed(inv) => inv.models.into_iter().map(|m| m.name).collect(),
        other @ InventoryOutcome::Failed(_) => {
            panic!("CLDB-630 : attendu Listed complet sur 2 pages, obtenu {other:?}")
        }
    };
    assert_eq!(
        names,
        vec![
            String::from("gemini-3.5-flash-lite"),
            String::from("gemini-neon")
        ],
        "CLDB-630 : le transport Gemini doit paginer via nextPageToken et renvoyer tous les modèles (observé: {names:?})"
    );
    if let Ok(reqs) = reqs_rx.await {
        assert_eq!(
            reqs.len(),
            2,
            "CLDB-630 : deux pages doivent être interrogées"
        );
        assert!(
            reqs[1].starts_with("GET /v1beta/models?pageToken=tok-page-2 HTTP/1.1\r\n"),
            "CLDB-630 : la seconde page doit transmettre ?pageToken=tok-page-2 (reçu: {})",
            reqs[1]
        );
    }
}

#[tokio::test]
async fn cldb_630_gemini_refuse_pagination_tronquee_ou_cyclique() {
    let truncated_body =
        br#"{"models":[{"name":"models/gemini-3.5-flash-lite"}],"nextPageToken":"more"}"#;
    let parsed =
        parse_extended_response(ExtendedInventoryDialect::GoogleGeminiModels, truncated_body);
    assert!(
        matches!(parsed, Err(InventoryError::InvalidResponse)),
        "CLDB-630 : parse_extended_response ne doit jamais annoncer complète une page Gemini portant nextPageToken (obtenu: {parsed:?})"
    );

    let fixture = LocalTls::new();
    let cyclic =
        r#"{"models":[{"name":"models/gemini-3.5-flash-lite"}],"nextPageToken":"same-loop-tok"}"#;
    let (port, _rx, server) =
        spawn_https_pages(&fixture, vec![http_ok(cyclic), http_ok(cyclic)]).await;
    let sref = SecretRef::new("secret:gemini-cldb630-loop").unwrap();
    let request = FrozenExtendedInventoryRequest::new(ExtendedInventorySpec {
        endpoint: format!("https://localhost:{port}/v1beta/models"),
        dialect: ExtendedInventoryDialect::GoogleGeminiModels,
        placement: PlacementClass::ExternalCloud,
        locality: DataLocality::ApprovedRemote,
        model_policy: ModelPolicy::AllowedBounded,
        profile: sample_profile(),
        auth: ExtendedInventoryAuth::GoogleApiKey {
            secret_ref: sref.clone(),
        },
        tls: None,
        extra_headers: BTreeMap::new(),
        connect_timeout_ms: 1000,
        timeout_ms: 3000,
        max_response_bytes: 65_536,
    })
    .unwrap()
    .with_fixture_tls_roots(ProbeTlsRoots::pinned(std::slice::from_ref(&fixture.ca_der)).unwrap());

    let exec = run_brokered(request, Some((&sref, "AIzaFakeLoopKey"))).await;
    server.abort();
    assert!(
        matches!(
            exec.outcome,
            InventoryOutcome::Failed(InventoryError::InvalidResponse)
        ),
        "CLDB-630 : un jeton nextPageToken répété en boucle doit être refusé en InvalidResponse (obtenu: {:?})",
        exec.outcome
    );
}
