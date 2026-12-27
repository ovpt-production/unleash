// SPDX-License-Identifier: Apache-2.0
#![expect(
    clippy::unwrap_used,
    reason = "Assertions deterministes de tests unitaires CLDUT-045"
)]

use std::time::Duration;

use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};
use tokio::net::TcpListener;
use unleash_domain::{DataLocality, ModelPolicy};
use uuid::Uuid;

use super::*;
use crate::aifm_relay::AifmLlmRelayRequest;

async fn spawn_local_server(raw_response: Vec<u8>) -> String {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        if let Ok((mut sock, _)) = listener.accept().await {
            let mut buf = vec![0_u8; 4096];
            let _ = sock.read(&mut buf).await;
            let _ = sock.write_all(&raw_response).await;
            let _ = sock.shutdown().await;
        }
    });
    format!("http://{addr}")
}

fn sample_local_req(backend: LocalProBackendKind, endpoint: String) -> LocalProInferenceRequest {
    LocalProInferenceRequest {
        backend,
        endpoint,
        model: "qwen3:8b".to_owned(),
        messages: vec![LocalProChatMessage {
            role: "user".to_owned(),
            content: "ping".to_owned(),
        }],
        max_output_tokens: 64,
    }
}

#[test]
fn cldut_045_airgap_local_pro_politique_repli_et_validation_requete() {
    // Validation des bornes de LocalProInferencePolicy.
    let mut p_zero_conn = LocalProInferencePolicy::strict_local_pro();
    p_zero_conn.connect_timeout = Duration::ZERO;
    assert!(matches!(
        p_zero_conn.validate(),
        Err(LocalProError::InvalidConfig { .. })
    ));

    let mut p_zero_req = LocalProInferencePolicy::strict_local_pro();
    p_zero_req.request_timeout = Duration::ZERO;
    assert!(matches!(
        p_zero_req.validate(),
        Err(LocalProError::InvalidConfig { .. })
    ));

    let mut p_inverted = LocalProInferencePolicy::strict_local_pro();
    p_inverted.connect_timeout = Duration::from_secs(10);
    p_inverted.request_timeout = Duration::from_secs(5);
    assert!(matches!(
        p_inverted.validate(),
        Err(LocalProError::InvalidConfig { .. })
    ));

    let mut p_huge = LocalProInferencePolicy::strict_local_pro();
    p_huge.max_response_bytes = MAX_ALLOWED_LOCAL_PRO_RESPONSE_BYTES + 1;
    assert!(matches!(
        p_huge.validate(),
        Err(LocalProError::InvalidConfig { .. })
    ));

    // Allow external=true mais DataLocality::LocalOnly avec allow_cloud_fallback=true -> CloudFallbackForbidden.
    let mut p_local_fallback = LocalProInferencePolicy::strict_local_pro();
    p_local_fallback.allow_external = true;
    p_local_fallback.data_locality = DataLocality::LocalOnly;
    p_local_fallback.allow_cloud_fallback = true;
    assert_eq!(
        p_local_fallback.validate(),
        Err(LocalProError::CloudFallbackForbidden)
    );

    // validate_loopback_url : vide, controle, schema non http(s), mot de passe, hote externe -> LocalOnlyViolation.
    let strict = LocalProInferencePolicy::strict_local_pro();
    for bad in [
        "",
        "http://127.0.0.1:8080/a\nb",
        "ftp://127.0.0.1:8080",
        "http://:pw@127.0.0.1:8080",
        "https://api.openai.com/v1",
        "data:text/plain,abc",
    ] {
        assert!(matches!(
            strict.validate_loopback_url(bad),
            Err(LocalProError::LocalOnlyViolation { .. })
        ));
    }

    // guard_aifm_c14_relay : Forbidden -> PolicyForbidden ; chaque verrou airgap -> CloudFallbackForbidden ; tout explicite -> Ok.
    let relay_ext = AifmLlmRelayRequest::generate(
        Uuid::from_u128(0x4501),
        Uuid::from_u128(0x4502),
        "step-1".into(),
        "hello".into(),
        64,
        None,
        true,
    )
    .unwrap();
    let relay_local = AifmLlmRelayRequest::generate(
        Uuid::from_u128(0x4501),
        Uuid::from_u128(0x4502),
        "step-1".into(),
        "hello".into(),
        64,
        None,
        false,
    )
    .unwrap();

    let mut p_forbid = LocalProInferencePolicy::strict_local_pro();
    p_forbid.model_policy = ModelPolicy::Forbidden;
    assert_eq!(
        p_forbid.guard_aifm_c14_relay(&relay_ext),
        Err(LocalProError::PolicyForbidden)
    );
    assert_eq!(
        strict.guard_aifm_c14_relay(&relay_ext),
        Err(LocalProError::CloudFallbackForbidden)
    );

    let mut p_explicit = LocalProInferencePolicy::strict_local_pro();
    p_explicit.data_locality = DataLocality::ApprovedRemote;
    p_explicit.allow_external = true;
    p_explicit.allow_cloud_fallback = false;
    assert_eq!(
        p_explicit.guard_aifm_c14_relay(&relay_ext),
        Err(LocalProError::CloudFallbackForbidden)
    );
    p_explicit.allow_cloud_fallback = true;
    assert_eq!(
        p_explicit.guard_aifm_c14_relay(&relay_local),
        Err(LocalProError::CloudFallbackForbidden)
    );
    assert!(p_explicit.guard_aifm_c14_relay(&relay_ext).is_ok());

    // LocalProInferenceRequest::validate : modele, messages, roles, max_output_tokens.
    let base_req = sample_local_req(LocalProBackendKind::Ollama, "http://127.0.0.1:11434".into());
    assert!(base_req.validate().is_ok());

    let mut bad_model = base_req.clone();
    bad_model.model = "bad\nmodel".into();
    assert!(matches!(
        bad_model.validate(),
        Err(LocalProError::InvalidRequest { .. })
    ));

    let mut empty_msgs = base_req.clone();
    empty_msgs.messages.clear();
    assert!(matches!(
        empty_msgs.validate(),
        Err(LocalProError::InvalidRequest { .. })
    ));

    let mut too_many_msgs = base_req.clone();
    too_many_msgs.messages = vec![
        LocalProChatMessage {
            role: "user".into(),
            content: "x".into(),
        };
        MAX_LOCAL_PRO_MESSAGES + 1
    ];
    assert!(matches!(
        too_many_msgs.validate(),
        Err(LocalProError::InvalidRequest { .. })
    ));

    for bad_role in ["   ".to_owned(), "r".repeat(65), "user\t".to_owned()] {
        let mut r = base_req.clone();
        r.messages[0].role = bad_role;
        assert!(matches!(
            r.validate(),
            Err(LocalProError::InvalidRequest { .. })
        ));
    }
    let mut zero_tok = base_req.clone();
    zero_tok.max_output_tokens = 0;
    assert!(matches!(
        zero_tok.validate(),
        Err(LocalProError::InvalidRequest { .. })
    ));
    let mut huge_tok = base_req;
    huge_tok.max_output_tokens = MAX_LOCAL_PRO_OUTPUT_TOKENS + 1;
    assert!(matches!(
        huge_tok.validate(),
        Err(LocalProError::InvalidRequest { .. })
    ));

    // build_backend_url idempotent sur chemins deja complets.
    let full_oai = strict
        .validate_loopback_url("http://127.0.0.1:8080/v1/chat/completions")
        .unwrap();
    assert_eq!(
        build_backend_url(&full_oai, LocalProBackendKind::LlamaCpp)
            .unwrap()
            .as_str(),
        "http://127.0.0.1:8080/v1/chat/completions"
    );
    let full_oll = strict
        .validate_loopback_url("http://127.0.0.1:11434/api/chat")
        .unwrap();
    assert_eq!(
        build_backend_url(&full_oll, LocalProBackendKind::Ollama)
            .unwrap()
            .as_str(),
        "http://127.0.0.1:11434/api/chat"
    );
}

#[tokio::test]
async fn cldut_045_local_pro_infer_interdit_modele_redirection_et_corps_hostiles() {
    // 1. ModelPolicy::Forbidden -> PolicyForbidden sans aucun appel reseau.
    let mut p_forbid = LocalProInferencePolicy::strict_local_pro();
    p_forbid.model_policy = ModelPolicy::Forbidden;
    let client_forbid = LocalProClient::new(p_forbid).unwrap();
    let req_dummy = sample_local_req(LocalProBackendKind::LlamaCpp, "http://127.0.0.1:1".into());
    assert_eq!(
        client_forbid.infer(&req_dummy).await,
        Err(LocalProError::PolicyForbidden)
    );

    // 2. Redirection HTTP 302 vers le cloud externe -> LocalOnlyViolation sans suivre.
    let mut pol = LocalProInferencePolicy::strict_local_pro();
    pol.max_response_bytes = 256;
    let client = LocalProClient::new(pol).unwrap();
    let ep_redir = spawn_local_server(
        b"HTTP/1.1 302 Found\r\nLocation: https://api.openai.com/v1/chat/completions\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
            .to_vec(),
    )
    .await;
    assert!(matches!(
        client
            .infer(&sample_local_req(LocalProBackendKind::LlamaCpp, ep_redir))
            .await,
        Err(LocalProError::LocalOnlyViolation { .. })
    ));

    // 3. Statut HTTP 503 -> LocalModelUnavailable (aucun repli cloud).
    let ep_503 = spawn_local_server(
        b"HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
            .to_vec(),
    )
    .await;
    assert!(matches!(
        client
            .infer(&sample_local_req(LocalProBackendKind::LlamaCpp, ep_503))
            .await,
        Err(LocalProError::LocalModelUnavailable { .. })
    ));

    // 4. Content-Length > max_response_bytes -> MalformedResponse.
    let ep_cl = spawn_local_server(
        b"HTTP/1.1 200 OK\r\nContent-Length: 512\r\nConnection: close\r\n\r\n".to_vec(),
    )
    .await;
    assert!(matches!(
        client
            .infer(&sample_local_req(LocalProBackendKind::LlamaCpp, ep_cl))
            .await,
        Err(LocalProError::MalformedResponse { .. })
    ));

    // 5. Corps chunked depassant max_response_bytes -> MalformedResponse.
    let big_body = "x".repeat(300);
    let chunked = format!(
        "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n{:x}\r\n{}\r\n0\r\n\r\n",
        big_body.len(),
        big_body
    );
    let ep_chunk = spawn_local_server(chunked.into_bytes()).await;
    assert!(matches!(
        client
            .infer(&sample_local_req(LocalProBackendKind::LlamaCpp, ep_chunk))
            .await,
        Err(LocalProError::MalformedResponse { .. })
    ));

    // 6. Corps 200 vide ou UTF-8 invalide -> MalformedResponse.
    let ep_empty = spawn_local_server(
        b"HTTP/1.1 200 OK\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".to_vec(),
    )
    .await;
    assert!(matches!(
        client
            .infer(&sample_local_req(LocalProBackendKind::Ollama, ep_empty))
            .await,
        Err(LocalProError::MalformedResponse { .. })
    ));
    let mut bad_utf8 =
        b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\n".to_vec();
    bad_utf8.extend_from_slice(&[0xff, 0xfe]);
    let ep_utf8 = spawn_local_server(bad_utf8).await;
    assert!(matches!(
        client
            .infer(&sample_local_req(LocalProBackendKind::Ollama, ep_utf8))
            .await,
        Err(LocalProError::MalformedResponse { .. })
    ));
}

#[tokio::test]
async fn cldut_045_local_pro_infer_openai_compat_et_ollama_usage_et_roles() {
    let client = LocalProClient::new(LocalProInferencePolicy::strict_local_pro()).unwrap();

    // 1. OpenAI-compat nominal (LlamaCpp) avec compteurs usage.
    let oai_ok = r#"{"model":"qwen3-8b-gguf","choices":[{"message":{"role":"assistant","content":"ok-local"},"finish_reason":"stop"}],"usage":{"prompt_tokens":12,"completion_tokens":8,"total_tokens":20}}"#;
    let ep_oai = spawn_local_server(
        format!(
            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
            oai_ok.len(),
            oai_ok
        )
        .into_bytes(),
    )
    .await;
    let resp_oai = client
        .infer(&sample_local_req(LocalProBackendKind::LlamaCpp, ep_oai))
        .await
        .unwrap();
    assert_eq!(resp_oai.model_used, "qwen3-8b-gguf");
    assert_eq!(resp_oai.assistant_text, "ok-local");
    assert_eq!(resp_oai.usage.unwrap().total_tokens, Some(20));

    // Role inattendu, choices vide, ou modele rapporte avec caractere de controle -> MalformedResponse.
    assert!(matches!(
        parse_backend_response(
            LocalProBackendKind::LlamaCpp,
            "qwen3:8b",
            r#"{"choices":[{"message":{"role":"tool","content":"x"}}]}"#,
        ),
        Err(LocalProError::MalformedResponse { .. })
    ));
    assert!(matches!(
        parse_backend_response(
            LocalProBackendKind::LlamaCpp,
            "qwen3:8b",
            r#"{"choices":[]}"#
        ),
        Err(LocalProError::MalformedResponse { .. })
    ));
    assert!(matches!(
        parse_backend_response(
            LocalProBackendKind::LlamaCpp,
            "qwen3:8b",
            r#"{"model":"bad\nmodel","choices":[{"message":{"role":"assistant","content":"x"}}]}"#,
        ),
        Err(LocalProError::MalformedResponse { .. })
    ));

    // 2. Ollama /api/chat nominal avec somme usage, usage partiel, sans usage, et role invalide.
    let oll_ok = r#"{"model":"qwen3:8b","message":{"role":"assistant","content":"salut"},"done_reason":"stop","prompt_eval_count":10,"eval_count":5}"#;
    let ep_oll = spawn_local_server(
        format!(
            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
            oll_ok.len(),
            oll_ok
        )
        .into_bytes(),
    )
    .await;
    let resp_oll = client
        .infer(&sample_local_req(LocalProBackendKind::Ollama, ep_oll))
        .await
        .unwrap();
    assert_eq!(resp_oll.assistant_text, "salut");
    assert_eq!(resp_oll.usage.unwrap().total_tokens, Some(15));

    let partial = parse_backend_response(
        LocalProBackendKind::Ollama,
        "qwen3:8b",
        r#"{"message":{"role":"assistant","content":"ok"},"prompt_eval_count":7}"#,
    )
    .unwrap();
    assert_eq!(partial.usage.unwrap().total_tokens, None);

    let no_usage = parse_backend_response(
        LocalProBackendKind::Ollama,
        "qwen3:8b",
        r#"{"message":{"content":"ok"}}"#,
    )
    .unwrap();
    assert!(no_usage.usage.is_none());

    assert!(matches!(
        parse_backend_response(
            LocalProBackendKind::Ollama,
            "qwen3:8b",
            r#"{"message":{"role":"user","content":"hijack"}}"#,
        ),
        Err(LocalProError::MalformedResponse { .. })
    ));
}
