// SPDX-License-Identifier: Apache-2.0
#![expect(
    clippy::unwrap_used,
    reason = "Assertions deterministes de tests unitaires CLDUT-045"
)]

use reqwest::StatusCode;
use reqwest::header::{CACHE_CONTROL, CONTENT_TYPE, HeaderMap, HeaderValue, RETRY_AFTER};
use uuid::Uuid;

use super::*;

#[test]
fn cldut_045_relais_aifm_workspace_egress_entetes_et_recu_sha256() {
    let m_id = Uuid::from_u128(0x4511_1111_4111_8111_1111_1111_1111_1111);
    let a_id = Uuid::from_u128(0x4522_2222_4222_8222_2222_2222_2222_2222);
    let c_id = Uuid::from_u128(0x4533_3333_4333_8333_3333_3333_3333_3333);
    let r_id = Uuid::from_u128(0x4544_4444_4444_8444_4444_4444_4444_4444);
    let ws_id = Uuid::from_u128(0x4555_5555_4555_8555_5555_5555_5555_5555);

    // with_workspace_id refuse UUID nil et accepte un UUID canonique.
    let req_local = AifmLlmRelayRequest::generate(
        m_id,
        a_id,
        "step-a".into(),
        "prompt".into(),
        64,
        Some("prov-1".into()),
        false,
    )
    .unwrap();
    assert!(matches!(
        req_local.clone().with_workspace_id(Uuid::nil()),
        Err(AifmRelayError::InvalidRequest { .. })
    ));
    let req_ws = req_local.clone().with_workspace_id(ws_id).unwrap();
    assert_eq!(
        req_ws.workspace_id.as_deref(),
        Some(ws_id.hyphenated().to_string().as_str())
    );

    let corr_str = c_id.hyphenated().to_string();
    let base_resp = AifmLlmRelayResponse {
        schema_version: SCHEMA_LLM_RELAY_RESPONSE_V2.to_owned(),
        correlation_id: corr_str.clone(),
        mission_id: m_id.hyphenated().to_string(),
        attempt_id: a_id.hyphenated().to_string(),
        step_id: "step-a".into(),
        capability: LlmRelayCapability::Generate,
        provider_id: "prov-1".into(),
        egress_class: LlmRelayEgressClass::Local,
        accounting_status: LlmRelayAccountingStatus::Observed,
        input_tokens: Some(12),
        output_tokens: Some(5),
        receipt_id: r_id.hyphenated().to_string(),
        output_text: Some("reponse locale".into()),
        embedding: None,
        embedding_space_id: None,
        scores: None,
    };
    base_resp
        .validate_against_request(&req_local, &corr_str)
        .unwrap();

    // expected_correlation_id nil -> MalformedResponse.
    assert!(matches!(
        base_resp.validate_against_request(&req_local, "00000000-0000-0000-0000-000000000000"),
        Err(AifmRelayError::MalformedResponse { .. })
    ));

    // Divergence mission_id, attempt_id, step_id ou capability -> MalformedResponse.
    let mut bad_m = base_resp.clone();
    bad_m.mission_id = r_id.hyphenated().to_string();
    assert!(matches!(
        bad_m.validate_against_request(&req_local, &corr_str),
        Err(AifmRelayError::MalformedResponse { .. })
    ));
    let mut bad_a = base_resp.clone();
    bad_a.attempt_id = r_id.hyphenated().to_string();
    assert!(matches!(
        bad_a.validate_against_request(&req_local, &corr_str),
        Err(AifmRelayError::MalformedResponse { .. })
    ));
    let mut bad_cap = base_resp.clone();
    bad_cap.capability = LlmRelayCapability::JudgeJev;
    assert!(matches!(
        bad_cap.validate_against_request(&req_local, &corr_str),
        Err(AifmRelayError::MalformedResponse { .. })
    ));

    // Airgap : allow_external=false interdit une reponse declaree ExternalCloud, mais accepte Local.
    let mut leaked_cloud = base_resp.clone();
    leaked_cloud.egress_class = LlmRelayEgressClass::ExternalCloud;
    assert!(matches!(
        leaked_cloud.validate_against_request(&req_local, &corr_str),
        Err(AifmRelayError::MalformedResponse { .. })
    ));
    let req_ext = AifmLlmRelayRequest::generate(
        m_id,
        a_id,
        "step-a".into(),
        "prompt".into(),
        64,
        Some("prov-1".into()),
        true,
    )
    .unwrap();
    leaked_cloud
        .validate_against_request(&req_ext, &corr_str)
        .unwrap();

    // validate_json_content_type : absent, non-ASCII, text/html rejetes ; application/json et +json acceptes.
    let mut hdrs = HeaderMap::new();
    assert!(validate_json_content_type(&hdrs).is_err());
    hdrs.insert(CONTENT_TYPE, HeaderValue::from_bytes(&[0xff]).unwrap());
    assert!(validate_json_content_type(&hdrs).is_err());
    hdrs.insert(CONTENT_TYPE, HeaderValue::from_static("text/html"));
    assert!(validate_json_content_type(&hdrs).is_err());
    hdrs.insert(
        CONTENT_TYPE,
        HeaderValue::from_static("application/json; charset=utf-8"),
    );
    validate_json_content_type(&hdrs).unwrap();
    hdrs.insert(
        CONTENT_TYPE,
        HeaderValue::from_static("application/problem+json"),
    );
    validate_json_content_type(&hdrs).unwrap();

    // validate_v2_response_headers : Cache-Control=no-store + X-Correlation-Id unique et exact.
    let mut v2h = HeaderMap::new();
    assert!(validate_v2_response_headers(&v2h, &corr_str).is_err());
    v2h.insert(
        HEADER_CORRELATION_ID,
        HeaderValue::from_str(&corr_str).unwrap(),
    );
    v2h.insert(CACHE_CONTROL, HeaderValue::from_static("public"));
    assert!(validate_v2_response_headers(&v2h, &corr_str).is_err());
    v2h.insert(CACHE_CONTROL, HeaderValue::from_static("no-store"));
    v2h.append(CACHE_CONTROL, HeaderValue::from_static("no-store"));
    assert!(validate_v2_response_headers(&v2h, &corr_str).is_err());

    let mut v2h_ok = HeaderMap::new();
    v2h_ok.insert(CACHE_CONTROL, HeaderValue::from_static("no-store"));
    v2h_ok.insert(
        HEADER_CORRELATION_ID,
        HeaderValue::from_str(&r_id.hyphenated().to_string()).unwrap(),
    );
    assert!(validate_v2_response_headers(&v2h_ok, &corr_str).is_err());
    v2h_ok.insert(
        HEADER_CORRELATION_ID,
        HeaderValue::from_str(&corr_str).unwrap(),
    );
    validate_v2_response_headers(&v2h_ok, &corr_str).unwrap();

    // verify_receipt_sha256_header : empreinte exacte requise, 1 octet modifie rejete.
    let body = b"{\"ok\":true}";
    let digest = prefixed_sha256_bytes(body);
    v2h_ok.insert(
        HEADER_RECEIPT_SHA256,
        HeaderValue::from_str(&digest).unwrap(),
    );
    verify_receipt_sha256_header(&v2h_ok, body).unwrap();
    assert!(matches!(
        verify_receipt_sha256_header(&v2h_ok, b"{\"ok\":false}"),
        Err(AifmRelayError::MalformedResponse { .. })
    ));
}

#[test]
fn cldut_045_relais_aifm_classification_cout_budget_revocation_et_url() {
    let c_id = Uuid::from_u128(0x4566_6666_4666_8666_6666_6666_6666_6666)
        .hyphenated()
        .to_string();

    // SUBJECT_REVOKED -> MissionRevoked (non retryable).
    let subj_rev = format!(
        r#"{{"code":"SUBJECT_REVOKED","message":"revoque","correlation_id":"{c_id}","retryable":false}}"#
    );
    let err_rev = classify_error_reply(StatusCode::FORBIDDEN, &HeaderMap::new(), &subj_rev);
    assert!(matches!(
        err_rev,
        AifmRelayError::MissionRevoked { status: 403, .. }
    ));
    assert!(!err_rev.is_retryable());

    // 402 -> BudgetExceeded ; 429 avec Retry-After unique vs duplique.
    let err_402 = classify_error_reply(StatusCode::PAYMENT_REQUIRED, &HeaderMap::new(), "");
    assert!(matches!(
        err_402,
        AifmRelayError::BudgetExceeded { status: 402, .. }
    ));

    let mut hdr_one = HeaderMap::new();
    hdr_one.insert(RETRY_AFTER, HeaderValue::from_static("45"));
    assert_eq!(parse_retry_after_secs(&hdr_one), Some(45));
    let mut hdr_dup = HeaderMap::new();
    hdr_dup.append(RETRY_AFTER, HeaderValue::from_static("45"));
    hdr_dup.append(RETRY_AFTER, HeaderValue::from_static("90"));
    assert_eq!(parse_retry_after_secs(&hdr_dup), None);

    // validate_relay_base_url : vide, controle, non-base, userinfo, password, query, fragment, port 0.
    for bad in [
        "",
        "https://aifm.internal/a\nb",
        "data:text/plain,abc",
        "http://aifm.internal:8443",
        "https://user@aifm.internal",
        "https://:pw@aifm.internal",
        "https://aifm.internal?x=1",
        "https://aifm.internal#frag",
        "https://aifm.internal:0",
    ] {
        assert!(
            matches!(
                validate_relay_base_url(bad),
                Err(AifmRelayError::InvalidConfig { .. })
            ),
            "relay_base_url invalide acceptee: {bad}"
        );
    }
    assert!(validate_relay_base_url("https://aifm.internal:8443").is_ok());
}
