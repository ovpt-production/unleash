// SPDX-License-Identifier: Apache-2.0
#![expect(
    clippy::unwrap_used,
    reason = "Assertions deterministes de tests unitaires CLDUT-045"
)]

use std::fs;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

use tempfile::tempdir;
use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};
use tokio::net::TcpListener;
use unleash_domain::ModelPolicy;
use unleash_protocol::{PlacementClass, ProviderTlsConfig};

use super::*;

async fn spawn_capture_server(raw_response: Vec<u8>) -> (String, tokio::task::JoinHandle<String>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let handle = tokio::spawn(async move {
        let Ok((mut sock, _)) = listener.accept().await else {
            return String::new();
        };
        let mut buf = vec![0_u8; 4096];
        let n = sock.read(&mut buf).await.unwrap_or(0);
        let _ = sock.write_all(&raw_response).await;
        let _ = sock.shutdown().await;
        String::from_utf8_lossy(&buf[..n]).into_owned()
    });
    (format!("http://{addr}"), handle)
}

#[test]
fn cldut_045_souverainete_repli_explicite_et_validation_urls_placement() {
    // ModelPolicy::Forbidden bloque toute inference, meme strictement locale.
    for (p, t) in [
        (PlacementClass::LocalLoopback, PlacementClass::LocalLoopback),
        (PlacementClass::ExternalCloud, PlacementClass::ExternalCloud),
    ] {
        assert_eq!(
            validate_fallback_sovereignty(p, t, ModelPolicy::Forbidden),
            Err(SovereigntyError::ModelPolicyForbidden)
        );
    }

    // Repli interdit vers un perimetre plus large (airgap local -> self-hosted/cloud, self-hosted -> cloud).
    for (primary, target) in [
        (
            PlacementClass::LocalLoopback,
            PlacementClass::SelfHostedPrivate,
        ),
        (PlacementClass::LocalLoopback, PlacementClass::ExternalCloud),
        (
            PlacementClass::SelfHostedPrivate,
            PlacementClass::ExternalCloud,
        ),
    ] {
        assert!(matches!(
            validate_fallback_sovereignty(primary, target, ModelPolicy::AllowedBounded),
            Err(SovereigntyError::ForbiddenPlacementFallback { .. })
        ));
    }

    // Repli explicite vers meme classe ou plus souverain autorise.
    for (primary, target) in [
        (PlacementClass::LocalLoopback, PlacementClass::LocalLoopback),
        (
            PlacementClass::SelfHostedPrivate,
            PlacementClass::LocalLoopback,
        ),
        (
            PlacementClass::ExternalCloud,
            PlacementClass::SelfHostedPrivate,
        ),
        (PlacementClass::ExternalCloud, PlacementClass::LocalLoopback),
    ] {
        validate_fallback_sovereignty(primary, target, ModelPolicy::AllowedBounded).unwrap();
    }

    // LocalLoopback interdit tout hote externe, meme en HTTPS, et autorise loopback HTTP/HTTPS.
    assert!(
        validate_endpoint_url_for_placement(
            "http://127.0.0.1:11434/v1",
            PlacementClass::LocalLoopback
        )
        .is_ok()
    );
    assert!(
        validate_endpoint_url_for_placement(
            "https://localhost:8443/v1",
            PlacementClass::LocalLoopback
        )
        .is_ok()
    );
    assert!(
        validate_endpoint_url_for_placement("http://[::1]:11434/v1", PlacementClass::LocalLoopback)
            .is_ok()
    );
    assert!(matches!(
        validate_endpoint_url_for_placement(
            "https://api.openai.com/v1",
            PlacementClass::LocalLoopback
        ),
        Err(TlsTransportError::InvalidUrl { .. })
    ));
    assert!(matches!(
        validate_endpoint_url_for_placement(
            "http://api.openai.com/v1",
            PlacementClass::LocalLoopback
        ),
        Err(TlsTransportError::HttpsRequired { .. })
    ));

    // Hors loopback : HTTPS obligatoire, loopback littéral interdit sauf allow_loopback=true.
    assert!(matches!(
        validate_endpoint_url_for_placement(
            "http://10.0.0.5:8080/v1",
            PlacementClass::SelfHostedPrivate
        ),
        Err(TlsTransportError::HttpsRequired { .. })
    ));
    assert!(matches!(
        validate_endpoint_url_for_placement(
            "https://127.0.0.1:8443/v1",
            PlacementClass::ExternalCloud
        ),
        Err(TlsTransportError::InvalidUrl { .. })
    ));
    assert!(
        validate_endpoint_url_for_placement_checked(
            "https://127.0.0.1:8443/v1",
            PlacementClass::ExternalCloud,
            true,
        )
        .is_ok()
    );

    // Userinfo, fragment, port 0, schema non http(s), URL sans base -> InvalidUrl.
    for bad in [
        "not-a-url",
        "data:text/plain,abc",
        "https://user@api.example.com/v1",
        "https://:pw@api.example.com/v1",
        "https://api.example.com/v1#frag",
        "https://api.example.com:0/v1",
        "https://api.example.com/v1?key=synth-secret",
        "https://api.example.com/v1?api_key=synth-secret",
        "ftp://api.example.com/v1",
    ] {
        assert!(
            matches!(
                validate_endpoint_url_for_placement(bad, PlacementClass::ExternalCloud),
                Err(TlsTransportError::InvalidUrl { .. })
            ),
            "URL invalide acceptee: {bad}"
        );
    }

    // PlacementAwareDnsResolver : ExternalCloud avec/sans allow_loopback_for_tests et LocalLoopback.
    let local_res = PlacementAwareDnsResolver {
        placement: PlacementClass::LocalLoopback,
        allow_loopback_for_tests: false,
    };
    assert!(local_res.allows_ip("127.0.0.1".parse().unwrap()));
    assert!(!local_res.allows_ip("10.0.0.5".parse().unwrap()));
    assert!(!local_res.allows_ip("169.254.169.254".parse().unwrap()));

    let ext_strict = PlacementAwareDnsResolver {
        placement: PlacementClass::ExternalCloud,
        allow_loopback_for_tests: false,
    };
    assert!(!ext_strict.allows_ip("127.0.0.1".parse().unwrap()));
    let ext_fixture = PlacementAwareDnsResolver {
        placement: PlacementClass::ExternalCloud,
        allow_loopback_for_tests: true,
    };
    assert!(ext_fixture.allows_ip("127.0.0.1".parse().unwrap()));
    assert!(!is_url_host_loopback(
        &Url::parse("data:text/plain,x").unwrap()
    ));
}

#[test]
fn cldut_045_pem_permissions_mtls_et_entetes_interdits() {
    let dir = tempdir().unwrap();

    // Traversee '..' et '.claude' refusees avant ouverture.
    assert!(matches!(
        read_bounded_pem_file("../evil.pem", "ca_cert_file", false),
        Err(TlsTransportError::InvalidPemFile { .. })
    ));
    assert!(matches!(
        read_bounded_pem_file("/tmp/.claude/key.pem", "client_key_file", true),
        Err(TlsTransportError::InvalidPemFile { .. })
    ));
    assert!(matches!(
        read_bounded_pem_file(dir.path().to_str().unwrap(), "ca_cert_file", false),
        Err(TlsTransportError::InvalidPemFile { .. })
    ));

    // Fichier vide et fichier > MAX_TLS_PEM_FILE_BYTES rejetes.
    let empty_pem = dir.path().join("empty.pem");
    fs::write(&empty_pem, b"").unwrap();
    assert!(matches!(
        read_bounded_pem_file(empty_pem.to_str().unwrap(), "ca_cert_file", false),
        Err(TlsTransportError::InvalidPemFile { .. })
    ));
    let huge_pem = dir.path().join("huge.pem");
    fs::write(
        &huge_pem,
        vec![b'A'; usize::try_from(MAX_TLS_PEM_FILE_BYTES).unwrap() + 1],
    )
    .unwrap();
    assert!(matches!(
        read_bounded_pem_file(huge_pem.to_str().unwrap(), "ca_cert_file", false),
        Err(TlsTransportError::InvalidPemFile { .. })
    ));

    // Permissions cle privee mTLS : 0o644 refuse (InsecureKeyPermissions), 0o600 accepte.
    let key_file = dir.path().join("client.key");
    fs::write(&key_file, b"synthetic-non-pem-placeholder").unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt as _;
        fs::set_permissions(&key_file, fs::Permissions::from_mode(0o644)).unwrap();
        assert!(matches!(
            read_bounded_pem_file(key_file.to_str().unwrap(), "client_key_file", true),
            Err(TlsTransportError::InsecureKeyPermissions)
        ));
        fs::set_permissions(&key_file, fs::Permissions::from_mode(0o600)).unwrap();
    }
    assert!(read_bounded_pem_file(key_file.to_str().unwrap(), "client_key_file", true).is_ok());

    // Paire mTLS incomplete -> IncompleteMtlsPair ; CA PEM invalide -> InvalidPemFile.
    let mut sec_incomplete = ProviderTransportSecurity::new(
        PlacementClass::SelfHostedPrivate,
        Duration::from_secs(1),
        Duration::from_secs(2),
    );
    sec_incomplete.tls = Some(ProviderTlsConfig {
        ca_cert_file: None,
        client_cert_file: Some(key_file.to_str().unwrap().to_owned()),
        client_key_file: None,
    });
    assert!(matches!(
        build_provider_http_client(&sec_incomplete),
        Err(TlsTransportError::IncompleteMtlsPair)
    ));

    let mut sec_bad_ca = ProviderTransportSecurity::new(
        PlacementClass::SelfHostedPrivate,
        Duration::from_secs(1),
        Duration::from_secs(2),
    );
    sec_bad_ca.tls = Some(ProviderTlsConfig {
        ca_cert_file: Some(key_file.to_str().unwrap().to_owned()),
        client_cert_file: None,
        client_key_file: None,
    });
    assert!(matches!(
        build_provider_http_client(&sec_bad_ca),
        Err(TlsTransportError::InvalidPemFile {
            role: "ca_cert_file",
            ..
        })
    ));

    // En-tetes extra interdits (secrets, framing, proxy spoofing) rejetes ; en-tete benin accepte.
    for forbidden in ["Authorization", "x-api-key", "Host", "Transfer-Encoding"] {
        let mut sec = ProviderTransportSecurity::new(
            PlacementClass::LocalLoopback,
            Duration::from_secs(1),
            Duration::from_secs(2),
        );
        sec.extra_headers
            .insert(forbidden.to_owned(), "val".to_owned());
        assert!(
            matches!(
                build_provider_http_client(&sec),
                Err(TlsTransportError::InvalidHeader { .. })
            ),
            "en-tete interdit accepte: {forbidden}"
        );
    }
    let mut sec_ok = ProviderTransportSecurity::new(
        PlacementClass::LocalLoopback,
        Duration::from_secs(1),
        Duration::from_secs(2),
    );
    sec_ok
        .extra_headers
        .insert("X-Title".to_owned(), "UnleashTest".to_owned());
    assert!(build_provider_http_client(&sec_ok).is_ok());
}

#[tokio::test]
async fn cldut_045_decouverte_cle_au_bon_hote_sans_redirection_et_corps_borne() {
    let local_sec = ProviderTransportSecurity::new(
        PlacementClass::LocalLoopback,
        Duration::from_secs(2),
        Duration::from_secs(3),
    );
    let synth_bearer = format!("{}_{}", "cldut045-bearer", "loopback");
    let synth_gkey = format!("{}_{}", "cldut045-gkey", "loopback");

    // 1. discover_openai_models nominal avec Bearer -> envoye en en-tete au bon hote.
    let ok_json = r#"{"data":[{"id":"qwen3:8b"}]}"#;
    let raw_ok = format!(
        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
        ok_json.len(),
        ok_json
    );
    let (base_ok, cap_ok) = spawn_capture_server(raw_ok.into_bytes()).await;
    let inv = discover_openai_models(
        &format!("{base_ok}/v1/models"),
        &local_sec,
        Some(&synth_bearer),
    )
    .await
    .unwrap();
    assert_eq!(inv.data.len(), 1);
    assert_eq!(inv.data[0].id, "qwen3:8b");
    let captured = cap_ok.await.unwrap().to_ascii_lowercase();
    assert!(captured.contains(&format!(
        "authorization: bearer {}",
        synth_bearer.to_ascii_lowercase()
    )));

    // 2. Redirection 302 vers un serveur leurre : jamais suivie et la cle ne touche JAMAIS le leurre.
    let decoy = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let decoy_addr = decoy.local_addr().unwrap();
    let decoy_hits = Arc::new(AtomicUsize::new(0));
    let hits_clone = Arc::clone(&decoy_hits);
    let decoy_task = tokio::spawn(async move {
        if let Ok(Ok(_)) = tokio::time::timeout(Duration::from_millis(250), decoy.accept()).await {
            hits_clone.fetch_add(1, Ordering::SeqCst);
        }
    });
    let redir_raw = format!(
        "HTTP/1.1 302 Found\r\nLocation: http://{decoy_addr}/steal\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
    );
    let (base_redir, _cap_r) = spawn_capture_server(redir_raw.into_bytes()).await;
    assert!(matches!(
        discover_openai_models(
            &format!("{base_redir}/v1/models"),
            &local_sec,
            Some(&synth_bearer)
        )
        .await,
        Err(TlsTransportError::InventoryRejected { status: 302 })
    ));
    let _ = decoy_task.await;
    assert_eq!(
        decoy_hits.load(Ordering::SeqCst),
        0,
        "la cle ne doit jamais suivre une redirection"
    );

    // 3. Reponse 500, Content-Length > MAX_INVENTORY_LIST_BYTES, JSON invalide, et sans Bearer.
    let (base_500, _) = spawn_capture_server(
        b"HTTP/1.1 500 Internal Server Error\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
            .to_vec(),
    )
    .await;
    assert!(matches!(
        discover_openai_models(&format!("{base_500}/v1/models"), &local_sec, None).await,
        Err(TlsTransportError::InventoryRejected { status: 500 })
    ));
    let huge_cl = format!(
        "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        MAX_INVENTORY_LIST_BYTES + 1
    );
    let (base_huge, _) = spawn_capture_server(huge_cl.into_bytes()).await;
    assert!(matches!(
        discover_openai_models(&format!("{base_huge}/v1/models"), &local_sec, None).await,
        Err(TlsTransportError::InventoryRejected { status: 0 })
    ));

    // 4. ExternalCloud refuse localhost avant reseau pour OpenAI et Gemini.
    let ext_sec = ProviderTransportSecurity::new(
        PlacementClass::ExternalCloud,
        Duration::from_secs(1),
        Duration::from_secs(2),
    );
    assert!(matches!(
        discover_openai_models("https://localhost:8443/v1/models", &ext_sec, None).await,
        Err(TlsTransportError::InvalidUrl { .. })
    ));
    assert!(matches!(
        discover_gemini_models(
            "https://localhost:8443/v1beta/models",
            &ext_sec,
            GeminiInventoryAuth::GoogleApiKey(&synth_gkey),
        )
        .await,
        Err(TlsTransportError::InvalidUrl { .. })
    ));

    // 5. discover_gemini_models : refuse toute query string, envoie x-goog-api-key ou Vertex Bearer en en-tete.
    assert!(matches!(
        discover_gemini_models(
            "http://127.0.0.1:1/v1beta/models?pageSize=10",
            &local_sec,
            GeminiInventoryAuth::GoogleApiKey(&synth_gkey),
        )
        .await,
        Err(TlsTransportError::InvalidUrl { .. })
    ));
    let gem_json = r#"{"models":[{"name":"models/gemini-2.5-pro"}]}"#;
    let gem_raw = format!(
        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
        gem_json.len(),
        gem_json
    );
    let (base_g1, cap_g1) = spawn_capture_server(gem_raw.clone().into_bytes()).await;
    let g_inv = discover_gemini_models(
        &format!("{base_g1}/v1beta/models"),
        &local_sec,
        GeminiInventoryAuth::GoogleApiKey(&synth_gkey),
    )
    .await
    .unwrap();
    assert_eq!(g_inv.models.len(), 1);
    let g1_req = cap_g1.await.unwrap().to_ascii_lowercase();
    assert!(g1_req.contains(&format!(
        "x-goog-api-key: {}",
        synth_gkey.to_ascii_lowercase()
    )));

    let (base_g2, cap_g2) = spawn_capture_server(gem_raw.into_bytes()).await;
    let _ = discover_gemini_models(
        &format!("{base_g2}/v1beta/models"),
        &local_sec,
        GeminiInventoryAuth::VertexBearer(&synth_bearer),
    )
    .await
    .unwrap();
    let g2_req = cap_g2.await.unwrap().to_ascii_lowercase();
    assert!(g2_req.contains(&format!(
        "authorization: bearer {}",
        synth_bearer.to_ascii_lowercase()
    )));

    let (base_g403, _) = spawn_capture_server(
        b"HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".to_vec(),
    )
    .await;
    assert!(matches!(
        discover_gemini_models(
            &format!("{base_g403}/v1beta/models"),
            &local_sec,
            GeminiInventoryAuth::GoogleApiKey(&synth_gkey),
        )
        .await,
        Err(TlsTransportError::InventoryRejected { status: 403 })
    ));
}
