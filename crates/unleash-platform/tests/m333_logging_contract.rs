// SPDX-License-Identifier: Apache-2.0
//! Tests de contrat permanents `M333` (`OVPT-API-LOG-CONTRACT-v1`, Points 4 & 5) pour
//! `unleash-platform` : NDJSON top-level (`version`, `event`, `method`/`path`/`status` + `http_*`),
//! rédaction négative zéro-secret/PII sans faux positif `sk-`, priorité `RUST_LOG` >
//! `UNLEASH_LOG_LEVEL` > `LOG_LEVEL`, et bornes `x-request-id` `{1,128}` + `UUIDv4`.

#![forbid(unsafe_code)]
#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::too_many_lines,
    clippy::indexing_slicing
)]

use std::sync::{Arc, Mutex};

use serde_json::Value;
use unleash_platform::logging::{
    EnvLogFilter, LogLevel, StderrTracingSubscriber, TraceContext, is_uuid_v4, validate_request_id,
};
use unleash_platform::logging_redaction::{resolve_log_directive, resolve_log_version_from};

#[test]
fn t_m333_ndjson_top_level_fields_levels_and_negative_redaction() {
    let buffer = Arc::new(Mutex::new(Vec::new()));
    let filter = EnvLogFilter::parse(LogLevel::Info, None);
    let subscriber =
        StderrTracingSubscriber::with_json_buffer("unleash-web", filter, Arc::clone(&buffer))
            .with_version("v26.12.31.1");

    let secret_canaries = [
        concat!(
            "Bearer eyJhbGciOiJSUzI1NiJ9.",
            "eyJzdWIiOiJ1c2VyLTQyIn0.",
            "m333sig123456789"
        ),
        "Basic dXNlcjpzdXBlcnNlY3JldA==",
        "Cookie: a=1; __Host-unleash_session=sess-secret-999; b=2",
        concat!("hvs.", "CAESIFakeOpenBaoToken987654321"),
        concat!("hvb.", "AAAAAQBatchSecretCanary"),
        concat!("hvr.", "AAAAAQRecoverySecretCanary"),
        concat!("ghp_", "1234567890abcdefABCDEF1234567890"),
        concat!("glpat-", "abcdef1234567890xyz"),
        concat!("xoxb-", "1234567890-slacksecret"),
        concat!("AKIA", "IOSFODNN7EXAMPLE"),
        concat!("sk-proj-", "OpenAiCanary987654321"),
        "password=hunter2secret",
        "https://admin:dbpass@db.internal:5432/unleash",
        "tok_query_secret_value",
        "alice@corp.internal",
    ];

    tracing::subscriber::with_default(subscriber, || {
        let span = tracing::info_span!(
            "http.request",
            request_id = "11111111-2222-4333-8444-555555555555",
            trace_id = "4bf92f3577b34da6a3ce929d0e0e4736",
            span_id = "00f067aa0ba902b7",
            tenant_id = "tenant-m333"
        );
        let _guard = span.enter();
        tracing::warn!(
            event = "http.request.completed",
            http_method = "POST",
            http_path = "/api/v1/query/GetHealth?token=tok_query_secret_value",
            http_status = 403_u16,
            duration_ms = 7_u64,
            error_code = "HTTP_FORBIDDEN",
            disk_label = "disk-usage",
            task_label = "task-01",
            x_api_key = "api-key-canary",
            hmac = "hmac-canary",
            email = "alice@corp.internal",
            s0 = secret_canaries[0],
            s1 = secret_canaries[1],
            s2 = secret_canaries[2],
            s3 = secret_canaries[3],
            s4 = secret_canaries[4],
            s5 = secret_canaries[5],
            s6 = secret_canaries[6],
            s7 = secret_canaries[7],
            s8 = secret_canaries[8],
            s9 = secret_canaries[9],
            s10 = secret_canaries[10],
            s11 = secret_canaries[11],
            s12 = secret_canaries[12],
            target_url = "https://idp.internal/cb?token=tok_query_secret_value",
            "http.request.completed"
        );
        tracing::error!(
            event = "http.request.completed",
            http_method = "GET",
            http_path = "/api/v1/healthz",
            http_status = 503_u16,
            duration_ms = 12_u64,
            error_code = "HTTP_SERVICE_UNAVAILABLE",
            "http.request.completed"
        );
    });

    let raw = String::from_utf8(buffer.lock().unwrap().clone()).unwrap();
    for canary in secret_canaries {
        assert!(
            !raw.contains(canary),
            "fuite de secret `{canary}` détectée dans NDJSON : {raw}"
        );
    }
    assert!(!raw.contains("api-key-canary"));
    assert!(!raw.contains("hmac-canary"));

    let rows: Vec<Value> = raw
        .lines()
        .map(|l| serde_json::from_str(l).expect("valid ndjson"))
        .collect();
    assert_eq!(rows.len(), 2);

    let r403 = &rows[0];
    assert_eq!(r403["level"], "warn");
    assert_eq!(r403["service"], "unleash-web");
    assert_eq!(r403["version"], "v26.12.31.1");
    assert_eq!(r403["event"], "http.request.completed");
    assert_eq!(r403["message"], "http.request.completed");
    assert_eq!(r403["request_id"], "11111111-2222-4333-8444-555555555555");
    assert_eq!(r403["trace_id"], "4bf92f3577b34da6a3ce929d0e0e4736");
    assert_eq!(r403["span_id"], "00f067aa0ba902b7");
    assert_eq!(r403["tenant_id"], "tenant-m333");
    assert_eq!(r403["http_method"], "POST");
    assert_eq!(r403["method"], "POST");
    assert_eq!(r403["http_path"], "/api/v1/query/GetHealth");
    assert_eq!(r403["path"], "/api/v1/query/GetHealth");
    assert_eq!(r403["target_url"], "https://idp.internal/cb");
    assert_eq!(r403["http_status"], 403);
    assert_eq!(r403["status"], 403);
    assert_eq!(r403["error_code"], "HTTP_FORBIDDEN");
    // Non-faux-positif `sk-`: `disk-usage` et `task-01` intacts.
    assert_eq!(r403["disk_label"], "disk-usage");
    assert_eq!(r403["task_label"], "task-01");
    assert_eq!(r403["x_api_key"], "[REDACTED]");
    assert_eq!(r403["hmac"], "[REDACTED]");
    assert_eq!(r403["email"], "[REDACTED]");

    let r503 = &rows[1];
    assert_eq!(r503["level"], "error");
    assert_eq!(r503["status"], 503);
    assert_eq!(r503["http_status"], 503);
    assert_eq!(r503["version"], "v26.12.31.1");
    assert_eq!(r503["event"], "http.request.completed");
}

#[test]
fn t_m333_request_id_bounds_uuidv4_and_env_fallbacks() {
    assert_eq!(validate_request_id("a").as_deref(), Some("a"));
    let max_128 = "z".repeat(128);
    assert_eq!(
        validate_request_id(&max_128).as_deref(),
        Some(max_128.as_str())
    );
    assert!(validate_request_id("").is_none());
    assert!(validate_request_id(&"z".repeat(129)).is_none());
    assert!(validate_request_id("disk-123").is_some());
    assert!(validate_request_id("task-01").is_some());
    for forbidden in [
        concat!("sk-proj-", "secret123456"),
        concat!("hvs.", "secret123456"),
        concat!("hvb.", "secret123456"),
        concat!("hvr.", "secret123456"),
        concat!("ghp_", "secret123456"),
        concat!("glpat-", "secret123456"),
        concat!("xoxb-", "secret123456"),
        concat!("eyJhbGciOiJSUzI1NiJ9.", "eyJzdWIiOiIxIn0.", "sig1234567890"),
        "bad\r\nid",
    ] {
        assert!(
            validate_request_id(forbidden).is_none(),
            "doit rejeter `{forbidden}`"
        );
    }

    let generated = TraceContext::from_incoming(Some("bad\nid"), None, None);
    assert!(is_uuid_v4(&generated.request_id));

    assert_eq!(
        resolve_log_directive(None, Some("debug"), Some("warn")),
        Some("debug")
    );
    assert_eq!(
        resolve_log_directive(None, None, Some("warn")),
        Some("warn")
    );
    assert_eq!(
        resolve_log_version_from(Some("v26.12.31.2"), None, None, None, "26.12.29"),
        "v26.12.31.2"
    );
}
