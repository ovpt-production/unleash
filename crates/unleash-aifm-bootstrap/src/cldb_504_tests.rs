// SPDX-License-Identifier: Apache-2.0
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use super::*;

#[test]
fn cldb_504_v1_error_response_decodes_c12_json_err_for_503_retry_and_409_code() {
    let corr = "11111111-1111-4111-8111-111111111111";
    let mut retry_headers = HeaderMap::new();
    retry_headers.insert(RETRY_AFTER, HeaderValue::from_static("1"));

    // 1. Format exact emis par C12 Rust (json_err) sur 503 -> doit renvoyer Unavailable (reprise).
    let c12_503 = format!(
        r#"{{"code":"MISSION_UNAVAILABLE","message":"pool sature","correlation_id":"{corr}","retryable":true}}"#
    );
    let out_503 = classify_v1_error_response::<()>(
        "fetch",
        StatusCode::SERVICE_UNAVAILABLE,
        &retry_headers,
        c12_503.as_bytes(),
    )
    .expect("CLDB-504: un 503 C12 json_err retryable doit retourner EndpointOutcome::Unavailable pour reessayer");
    assert!(matches!(
        out_503,
        EndpointOutcome::Unavailable {
            status: 503,
            ref code,
            retry_after_secs: Some(1),
        } if code == "MISSION_UNAVAILABLE"
    ));

    // 2. 409 C12 json_err REVIEW_REPORT_NOT_RECORDED -> doit conserver son code exact (pas HTTP_409).
    let headers = HeaderMap::new();
    let c12_409 = format!(
        r#"{{"code":"REVIEW_REPORT_NOT_RECORDED","message":"absent","correlation_id":"{corr}","retryable":false}}"#
    );
    let err_409 = classify_v1_error_response::<()>(
        "review-report/read",
        StatusCode::CONFLICT,
        &headers,
        c12_409.as_bytes(),
    )
    .expect_err("409 doit rester AifmConflict");
    assert!(matches!(
        err_409,
        BootstrapError::AifmConflict { status: 409, ref code, .. }
            if code == "REVIEW_REPORT_NOT_RECORDED"
    ));

    // 3. 503 C12 json_err non-retryable (retryable=false) -> reste AifmRejected (jamais Unavailable).
    let c12_503_no_retry = format!(
        r#"{{"code":"PROVIDER_UNAVAILABLE_NO_EXTERNAL_FALLBACK","message":"refus","correlation_id":"{corr}","retryable":false}}"#
    );
    let err_no_retry = classify_v1_error_response::<()>(
        "fetch",
        StatusCode::SERVICE_UNAVAILABLE,
        &headers,
        c12_503_no_retry.as_bytes(),
    )
    .expect_err("CLDB-504: un 503 retryable=false ne doit pas devenir Unavailable");
    assert!(matches!(
        err_no_retry,
        BootstrapError::AifmRejected { status: 503, ref code, retryable: false, .. }
            if code == "PROVIDER_UNAVAILABLE_NO_EXTERNAL_FALLBACK"
    ));

    // 4. Temoins : format v1 canonique et JSON hors contrat.
    let v1_503 = br#"{"schema_version":"aifm.worker-mission-error.v1","code":"MISSION_UNAVAILABLE","retryable":true}"#;
    let v1_out = classify_v1_error_response::<()>(
        "fetch",
        StatusCode::SERVICE_UNAVAILABLE,
        &retry_headers,
        v1_503,
    )
    .expect("temoin: format v1 canonique reste Unavailable");
    assert!(matches!(
        v1_out,
        EndpointOutcome::Unavailable { status: 503, .. }
    ));

    let garbage_err = classify_v1_error_response::<()>(
        "fetch",
        StatusCode::SERVICE_UNAVAILABLE,
        &headers,
        br#"{"unexpected":true}"#,
    )
    .expect_err("temoin: JSON inconnu reste AifmRejected");
    assert!(matches!(
        garbage_err,
        BootstrapError::AifmRejected { status: 503, ref code, retryable: false, .. }
            if code == "HTTP_503"
    ));
}
