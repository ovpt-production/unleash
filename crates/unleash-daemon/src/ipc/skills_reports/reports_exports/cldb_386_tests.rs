// SPDX-License-Identifier: Apache-2.0
#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing
)]

use serde_json::json;

use super::{redact_secrets_in_json, redact_secrets_in_text};

#[test]
fn cldb_386_redacts_yaml_json_spaced_kv_secrets_and_preserves_numeric_token_limits() {
    let text = concat!(
        "password=val_eq_386\n",
        "password: val_colon_386\n",
        "\"password\": \"val_json_386\"\n",
        "API_KEY = val_space_386\n",
        "api_key: 'val_single_386'\n",
        "note: texte_normal_386\n",
        "url: https://example.test/docs\n"
    );
    let redacted = redact_secrets_in_text(text);
    for leaked in [
        "val_eq_386",
        "val_colon_386",
        "val_json_386",
        "val_space_386",
        "val_single_386",
    ] {
        assert!(
            !redacted.contains(leaked),
            "CLDB-386: secret '{leaked}' non masque dans le texte expurge:\n{redacted}"
        );
    }
    assert!(
        redacted.contains("texte_normal_386") && redacted.contains("https://example.test/docs"),
        "temoin: les textes et URL non sensibles doivent rester intacts:\n{redacted}"
    );

    let doc = json!({
        "budget": {
            "max_input_tokens": 8192,
            "max_output_tokens": 2048,
            "max_tokens": 10240
        },
        "scope_key": "repo:main",
        "api_key": "fake_key_json_386",
        "refresh_token": "fake_refresh_json_386",
        "instructions": "password: fake_instr_colon_386\n\"password\": \"fake_instr_quoted_386\"\nAPI_KEY = fake_instr_space_386"
    });
    let clean = redact_secrets_in_json(doc);
    assert_eq!(
        clean["budget"]["max_input_tokens"],
        json!(8192),
        "CLDB-386: max_input_tokens numerique doit etre preserve"
    );
    assert_eq!(
        clean["budget"]["max_output_tokens"],
        json!(2048),
        "CLDB-386: max_output_tokens numerique doit etre preserve"
    );
    assert_eq!(
        clean["budget"]["max_tokens"],
        json!(10240),
        "CLDB-386: max_tokens numerique doit etre preserve"
    );
    assert_eq!(
        clean["scope_key"],
        json!("repo:main"),
        "temoin: scope_key non secret doit etre preserve"
    );
    assert_eq!(clean["api_key"], json!("[REDACTED]"));
    assert_eq!(clean["refresh_token"], json!("[REDACTED]"));

    let adv_doc = json!({
        "credentials": ["secret_arr_386"],
        "passwords": {"raw": "secret_obj_386"},
        "access_tokens": "secret_toks_386",
        "token_usage": {"input_tokens": 120, "output_tokens": 45},
        "escaped_log": r#"{"password": "secret_esc_386", "api_key":"secret_esc2_386"}"#
    });
    let adv_clean = redact_secrets_in_json(adv_doc);
    assert_eq!(adv_clean["token_usage"]["input_tokens"], json!(120));
    assert_eq!(adv_clean["token_usage"]["output_tokens"], json!(45));
    let adv_ser = serde_json::to_string(&adv_clean).unwrap();
    for leaked in [
        "secret_arr_386",
        "secret_obj_386",
        "secret_toks_386",
        "secret_esc_386",
        "secret_esc2_386",
    ] {
        assert!(
            !adv_ser.contains(leaked),
            "CLDB-386: secret '{leaked}' non masque dans le JSON: {adv_ser}"
        );
    }

    let serialized = serde_json::to_string(&clean).unwrap();
    for leaked in [
        "fake_key_json_386",
        "fake_refresh_json_386",
        "fake_instr_colon_386",
        "fake_instr_quoted_386",
        "fake_instr_space_386",
    ] {
        assert!(
            !serialized.contains(leaked),
            "CLDB-386: valeur secrete '{leaked}' encore presente dans le JSON exporte: {serialized}"
        );
    }
}
