// SPDX-License-Identifier: Apache-2.0
//! M342 — preset first-class `xai` (Grok) : résolution, routes OpenAI-compatible,
//! `max_completion_tokens` pour `grok-*`, mock HTTP `/v1/chat/completions` + `/v1/models`,
//! et refus Airgap de `PlacementClass::ExternalCloud`.

use unleash_domain::{DataLocality, Sha256Digest};
use unleash_model_router::XAI_DEFAULT_ENDPOINT;
use unleash_model_router::catalog::preset_for;
use unleash_model_router::conversation_transport::{
    ConversationDialect, ConversationHistory, ConversationLimits, ConversationMessage,
    ConversationRole, FrozenRemoteConversationRequest,
};
use unleash_model_router::transport::{
    ProfileRef, enforce_airgap_zero_cloud_llm_env, is_xai_endpoint_or_provider,
};
use unleash_protocol::provider_probe::{RemoteProbeDialect, remote_probe_body};
use unleash_protocol::{PlacementClass, ProviderKind, SetProviderProfilePayload};

const XAI_MODELS: [&str; 5] = [
    "grok-4.20-non-reasoning",
    "grok-4.3",
    "grok-4.5",
    "grok-4.6",
    "grok-4.7",
];

type TestResult = Result<(), Box<dyn std::error::Error>>;

fn history() -> Result<ConversationHistory, Box<dyn std::error::Error>> {
    Ok(ConversationHistory::new(vec![ConversationMessage {
        role: ConversationRole::User,
        content: "ping".to_owned(),
    }])?)
}

fn limits() -> ConversationLimits {
    ConversationLimits {
        connect_ms: 2_000,
        total_ms: 10_000,
        output_tokens: 128,
        load_ms: 5_000,
        first_token_ms: 2_000,
        generation_ms: 5_000,
    }
}

fn profile() -> Result<ProfileRef, Box<dyn std::error::Error>> {
    Ok(ProfileRef::new(
        "xai-m342-profile",
        1,
        Sha256Digest::from_bytes(b"xai-m342-profile"),
    )?)
}

fn xai_payload(placement: &str) -> serde_json::Value {
    serde_json::json!({
        "provider_kind": "xai",
        "dialect": { "kind": "openai_chat_completions", "version": 1 },
        "placement_class": placement,
        "endpoint": "https://api.x.ai/v1",
        "model": "grok-4.20-non-reasoning",
        "locality": "approved_remote",
        "server_management": "user_managed",
        "auth": { "kind": "secret_ref", "secret_ref": "secret:xai-m342" },
        "limits": {
            "max_inflight": 4,
            "connect_timeout_ms": 2000,
            "queue_timeout_ms": 1000,
            "load_timeout_ms": 5000,
            "first_token_timeout_ms": 10000,
            "generation_timeout_ms": 30000
        },
        "declared_capabilities": ["text", "streaming", "tools"],
        "pricing": {
            "kind": "user_declared",
            "entry": {
                "currency": "USD",
                "input_micros_per_million": 1_250_000,
                "cached_input_micros_per_million": 200_000,
                "cache_write_micros_per_million": null,
                "output_micros_per_million": 2_500_000,
                "observed_at_ms": 1,
                "valid_until_ms": 2,
                "source_url": "https://docs.x.ai/docs/models"
            },
            "stale_policy": "warn"
        }
    })
}

#[test]
fn t_m342_resolve_provider_xai_preset_and_openai_compatible_routes() {
    let spec = preset_for(ProviderKind::Xai).expect("preset xai");
    assert_eq!(spec.label, "xAI (Grok)");
    assert_eq!(spec.default_endpoint, XAI_DEFAULT_ENDPOINT);
    assert_eq!(spec.default_placement, PlacementClass::ExternalCloud);
    assert_eq!(spec.default_max_inflight, 4);
    assert!(spec.requires_auth_by_default);
    assert!(spec.allows_custom_model_id);
    assert_eq!(spec.suggested_models, &XAI_MODELS);
    for retired in [
        "grok-4-fast-non-reasoning",
        "grok-4.1-fast-non-reasoning",
        "grok-2",
        "grok-3",
    ] {
        assert!(
            !spec.suggested_models.contains(&retired),
            "retired slug {retired} must not be suggested"
        );
    }

    let payload: SetProviderProfilePayload =
        serde_json::from_value(xai_payload("external_cloud")).expect("xai payload");
    assert_eq!(payload.provider_kind(), ProviderKind::Xai);
    assert_eq!(
        payload.effective_placement_class(),
        PlacementClass::ExternalCloud
    );
    let dest = payload.endpoint_destination().expect("destination");
    assert_eq!(
        dest.remote_chat_completions_endpoint().as_deref(),
        Some("https://api.x.ai/v1/chat/completions")
    );
    assert_eq!(
        dest.openai_models_inventory_endpoint().as_deref(),
        Some("https://api.x.ai/v1/models")
    );

    let endpoint = reqwest::Url::parse("https://api.x.ai/v1/chat/completions").expect("url");
    assert!(is_xai_endpoint_or_provider(&endpoint, "xai"));
    assert!(is_xai_endpoint_or_provider(&endpoint, "openai-compatible"));
}

#[test]
fn t_m342_xai_conversation_and_probe_use_max_completion_tokens_for_grok() -> TestResult {
    let payload: SetProviderProfilePayload = serde_json::from_value(xai_payload("external_cloud"))?;
    let chat_endpoint = payload
        .endpoint_destination()?
        .remote_chat_completions_endpoint()
        .ok_or("missing chat route")?;
    let frozen = FrozenRemoteConversationRequest::new(
        &chat_endpoint,
        "xai",
        ConversationDialect::OpenaiChatCompletions,
        "grok-4.20-non-reasoning",
        profile()?,
        None,
        DataLocality::ApprovedRemote,
        &history()?,
        limits(),
    )?;
    let body = frozen.request_body();
    assert_eq!(
        body.get("max_completion_tokens")
            .and_then(serde_json::Value::as_u64),
        Some(128)
    );
    assert!(body.get("max_tokens").is_none());
    assert_eq!(
        body.get("model").and_then(serde_json::Value::as_str),
        Some("grok-4.20-non-reasoning")
    );
    let manifest = frozen.action_manifest();
    assert_eq!(
        manifest.get("endpoint").and_then(serde_json::Value::as_str),
        Some("https://api.x.ai/v1/chat/completions")
    );

    let probe = remote_probe_body(
        RemoteProbeDialect::OpenaiChatCompletions,
        "grok-4.20-non-reasoning",
        "ping",
        16,
    );
    assert_eq!(
        probe
            .get("max_completion_tokens")
            .and_then(serde_json::Value::as_u64),
        Some(16)
    );
    assert!(probe.get("max_tokens").is_none());
    Ok(())
}

#[test]
fn t_m342_xai_cannot_declare_self_hosted_private_and_airgap_blocks_external_cloud() {
    let self_hosted =
        serde_json::from_value::<SetProviderProfilePayload>(xai_payload("self_hosted_private"));
    assert!(
        self_hosted.is_err(),
        "xai is an external cloud provider and cannot declare self_hosted_private"
    );

    let payload: SetProviderProfilePayload =
        serde_json::from_value(xai_payload("external_cloud")).expect("xai payload");
    assert_eq!(
        payload.effective_placement_class(),
        PlacementClass::ExternalCloud
    );
    assert!(payload.provider_kind().is_external_cloud_provider());

    let err = enforce_airgap_zero_cloud_llm_env(
        [
            ("OVPT_STACK", "airgap"),
            (
                "XAI_API_KEY",
                "xai-test-fake-placeholder-000000000000000000",
            ),
        ],
        false,
    )
    .expect_err("Airgap MUST reject XAI_API_KEY");
    assert!(err.contains("ARB-2"), "must cite ARB-2: {err}");
    assert!(err.contains("XAI_API_KEY"), "must cite var name: {err}");
    assert!(
        !err.contains("xai-test-fake-placeholder"),
        "secret canary MUST NEVER leak in error message"
    );
}

#[tokio::test]
async fn t_m342_mock_http_xai_chat_completions_and_models() -> TestResult {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
    let port = listener.local_addr()?.port();
    let server = tokio::spawn(async move {
        for _ in 0..2 {
            let Ok((mut socket, _)) = listener.accept().await else {
                break;
            };
            let mut buf = vec![0_u8; 4096];
            let Ok(n) = tokio::io::AsyncReadExt::read(&mut socket, &mut buf).await else {
                break;
            };
            let req = String::from_utf8_lossy(buf.get(..n).unwrap_or(&[]));
            let (status_line, body) = if req.starts_with("GET /v1/models ") {
                (
                    "HTTP/1.1 200 OK",
                    r#"{"data":[{"id":"grok-4.20-non-reasoning","owned_by":"xai"}]}"#,
                )
            } else if req.starts_with("POST /v1/chat/completions ") {
                (
                    "HTTP/1.1 200 OK",
                    r#"{"id":"chatcmpl-m342","object":"chat.completion","choices":[{"index":0,"message":{"role":"assistant","content":"pong"},"finish_reason":"stop"}]}"#,
                )
            } else {
                ("HTTP/1.1 404 Not Found", r#"{"error":"not found"}"#)
            };
            let response = format!(
                "{status_line}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
            if tokio::io::AsyncWriteExt::write_all(&mut socket, response.as_bytes())
                .await
                .is_err()
            {
                break;
            }
        }
    });

    let client = reqwest::Client::builder().no_proxy().build()?;
    let models = client
        .get(format!("http://127.0.0.1:{port}/v1/models"))
        .send()
        .await?;
    assert!(models.status().is_success());
    let models_json: serde_json::Value = serde_json::from_str(&models.text().await?)?;
    assert_eq!(
        models_json
            .get("data")
            .and_then(|v| v.get(0))
            .and_then(|v| v.get("id"))
            .and_then(serde_json::Value::as_str),
        Some("grok-4.20-non-reasoning")
    );

    let chat = client
        .post(format!("http://127.0.0.1:{port}/v1/chat/completions"))
        .header("content-type", "application/json")
        .body(
            serde_json::json!({
                "model": "grok-4.20-non-reasoning",
                "messages": [{"role": "user", "content": "ping"}],
                "max_completion_tokens": 16,
                "stream": false
            })
            .to_string(),
        )
        .send()
        .await?;
    assert!(chat.status().is_success());
    let chat_json: serde_json::Value = serde_json::from_str(&chat.text().await?)?;
    assert_eq!(
        chat_json
            .get("choices")
            .and_then(|v| v.get(0))
            .and_then(|v| v.get("message"))
            .and_then(|v| v.get("content"))
            .and_then(serde_json::Value::as_str),
        Some("pong")
    );
    server.await?;
    Ok(())
}
