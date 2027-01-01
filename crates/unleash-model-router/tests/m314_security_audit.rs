// SPDX-License-Identifier: Apache-2.0
//! Mandat M314 — Tests défensifs permanents pour `unleash-model-router`
//! (Axes 1, 2, 6, 7, 8 : confinement `.claude`/TOCTOU TLS, `OPENROUTER_FREE_ONLY`,
//! duplicate-key JSON LLM, classification IPv6/CGNAT, DoS profond, Airgap et fail-closed).

#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    clippy::too_many_lines,
    clippy::doc_markdown
)]

use std::collections::BTreeMap;
use std::fs;
use std::time::Duration;

use serde_json::json;
use tempfile::tempdir;
use unleash_action_broker::NormalizedResourceRef;
use unleash_domain::{DataLocality, Sha256Digest};
use unleash_model_router::context_v2::ContextResolutionEnv;
use unleash_model_router::conversation_transport::{
    ConversationDialect, ConversationHistory, ConversationLimits, ConversationMessage,
    ConversationRole, FrozenRemoteConversationRequest,
};
use unleash_model_router::local_pro::{LocalProError, LocalProInferencePolicy};
use unleash_model_router::provider_answer::{ProviderAnswer, classify_provider_answer};
use unleash_model_router::tls::{
    ProviderTransportSecurity, TlsTransportError, build_provider_http_client,
};
use unleash_model_router::transport::{
    ProfileRef, enforce_airgap_zero_cloud_llm_env, enforce_openrouter_free_only_str,
};
use unleash_model_router::{Assembler, ModelOutcome, SseDecoder, StreamError};
use unleash_protocol::{PlacementClass, ProviderTlsConfig};

/// H04 (Axe 1) : le chargement PEM TLS (`build_provider_http_client` -> `read_bounded_pem_file`)
/// doit bloquer `.CLAUDE` (casse différente) et tout lien symbolique pointant dans `.claude/`
/// avant toute ouverture ou lecture de métadonnées/permissions (`INV-046`).
#[test]
fn m314_h04_tls_pem_loader_blocks_case_variant_and_symlink_into_claude_dir() {
    let dir = tempdir().unwrap();

    // 1. Variante de casse `.CLAUDE/client.key` (permissions 0644 pour détecter si le fichier est stat'é).
    let upper_claude = dir.path().join(".CLAUDE");
    fs::create_dir_all(&upper_claude).unwrap();
    let upper_key = upper_claude.join("client.key");
    let benign_cert = dir.path().join("client.crt");
    fs::write(&benign_cert, b"not-a-cert-but-non-empty").unwrap();
    fs::write(&upper_key, b"synthetic-key-payload").unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt as _;
        fs::set_permissions(&upper_key, fs::Permissions::from_mode(0o644)).unwrap();
    }

    let mut sec_case = ProviderTransportSecurity::new(
        PlacementClass::SelfHostedPrivate,
        Duration::from_secs(1),
        Duration::from_secs(2),
    );
    sec_case.tls = Some(ProviderTlsConfig {
        ca_cert_file: None,
        client_cert_file: Some(benign_cert.to_str().unwrap().to_owned()),
        client_key_file: Some(upper_key.to_str().unwrap().to_owned()),
    });
    match build_provider_http_client(&sec_case) {
        Err(TlsTransportError::InvalidPemFile { role, reason }) => {
            assert_eq!(role, "client_key_file");
            assert!(
                reason.contains(".claude"),
                "M314-H04: le rejet de `.CLAUDE` doit venir de la garde `.claude`, obtenu : {reason}"
            );
        }
        other => panic!(
            "M314-H04: `.CLAUDE/client.key` doit être bloqué par la garde `.claude` avant stat/lecture, obtenu : {other:?}"
        ),
    }

    // 2. Lien symbolique `safe-ca.pem -> .claude/secret-ca.pem`.
    #[cfg(unix)]
    {
        let lower_claude = dir.path().join(".claude");
        fs::create_dir_all(&lower_claude).unwrap();
        let target_in_claude = lower_claude.join("secret-ca.pem");
        fs::write(&target_in_claude, b"synthetic-secret-inside-claude").unwrap();
        let symlink_ca = dir.path().join("safe-ca.pem");
        std::os::unix::fs::symlink(&target_in_claude, &symlink_ca).unwrap();

        let mut sec_link = ProviderTransportSecurity::new(
            PlacementClass::SelfHostedPrivate,
            Duration::from_secs(1),
            Duration::from_secs(2),
        );
        sec_link.tls = Some(ProviderTlsConfig {
            ca_cert_file: Some(symlink_ca.to_str().unwrap().to_owned()),
            client_cert_file: None,
            client_key_file: None,
        });
        match build_provider_http_client(&sec_link) {
            Err(TlsTransportError::InvalidPemFile { role, reason }) => {
                assert_eq!(role, "ca_cert_file");
                assert!(
                    reason.contains(".claude"),
                    "M314-H04: un symlink vers `.claude/` doit être rejeté par la garde `.claude`, obtenu : {reason}"
                );
            }
            other => panic!(
                "M314-H04: un symlink vers `.claude/` ne doit jamais être ouvert, obtenu : {other:?}"
            ),
        }
    }
}

/// H05 (Axes 7 & 1) : `enforce_openrouter_free_only_str` ne doit pas être contournable via un
/// point FQDN final (`https://openrouter.ai./api/v1` ou `https://api.openrouter.ai./v1`).
#[test]
fn m314_h05_openrouter_free_only_rejects_trailing_fqdn_dot_bypass() {
    for paid_url in [
        "https://openrouter.ai./api/v1",
        "https://openrouter.ai../api/v1",
        "https://api.openrouter.ai./v1/chat/completions",
        "https://OPENROUTER.AI./api/v1/chat/completions",
    ] {
        assert!(
            enforce_openrouter_free_only_str(
                paid_url,
                "openai_compatible",
                "openai/gpt-6-luna",
                true
            )
            .is_err(),
            "M314-H05: modèle payant OpenRouter sur FQDN avec point final doit être refusé : {paid_url}"
        );
    }

    // Un modèle `:free` reste autorisé même avec FQDN canonique.
    assert!(
        enforce_openrouter_free_only_str(
            "https://openrouter.ai./api/v1",
            "openai_compatible",
            "meta-llama/llama-3.3-70b-instruct:free",
            true
        )
        .is_ok()
    );
}

/// H08 (Axes 2 & 8) : `Assembler` doit rejeter les clés JSON dupliquées dans les arguments d'outils
/// proposés par un LLM (anti-smuggling / différentiel de parseur JSON sous prompt injection).
#[test]
fn m314_h08_assembler_rejects_duplicate_json_keys_in_llm_tool_arguments() {
    let mut contracts = BTreeMap::new();
    contracts.insert(
        String::from("read_file"),
        json!({
            "type": "object",
            "properties": { "path": { "type": "string" } },
            "required": ["path"],
            "additionalProperties": false
        }),
    );

    let mut asm = Assembler::new(contracts).unwrap();
    asm.accept(r#"{"type":"tool_start","index":0,"id":"call_1","name":"read_file"}"#)
        .unwrap();
    asm.accept(
        r#"{"type":"tool_delta","index":0,"arguments":"{\"path\":\"/allowed/readme.md\",\"path\":\"/etc/passwd\"}"}"#,
    )
    .unwrap();
    asm.accept(r#"{"type":"tool_end","index":0}"#).unwrap();

    let outcome = asm
        .accept(r#"{"type":"complete","usage":null}"#)
        .unwrap()
        .expect("terminal outcome");
    assert_eq!(
        outcome,
        ModelOutcome::InvalidSchema,
        "M314-H08: des clés JSON dupliquées dans les arguments d'outil LLM doivent produire InvalidSchema"
    );
}

/// H09 (Axes 1 & 2) : `FrozenRemoteConversationRequest::resources()` doit classifier les littéraux
/// IPv6 privés entre crochets (`[fd00::1]`, `[::ffff:10.0.0.1]`) et CGNAT (`100.64.0.1`) avec
/// `is_private_or_loopback = true` pour le broker d'actions.
#[test]
fn m314_h09_remote_conversation_classifies_bracketed_ipv6_and_cgnat_as_private() {
    let history = ConversationHistory::new(vec![ConversationMessage {
        role: ConversationRole::User,
        content: String::from("Bonjour"),
    }])
    .unwrap();
    let limits = ConversationLimits {
        connect_ms: 1_000,
        total_ms: 10_000,
        output_tokens: 128,
        load_ms: 1_000,
        first_token_ms: 5_000,
        generation_ms: 5_000,
    };

    for endpoint in [
        "https://[fd12:3456::1]:8443/v1/chat/completions",
        "https://[::ffff:10.0.0.5]:8443/v1/chat/completions",
        "https://100.64.1.2:8443/v1/chat/completions",
    ] {
        let profile = ProfileRef::new("prof-priv", 1, Sha256Digest::from_bytes(b"p")).unwrap();
        let req = FrozenRemoteConversationRequest::new(
            endpoint,
            "openai-compatible",
            ConversationDialect::OpenaiChatCompletions,
            "local-model",
            profile,
            None,
            DataLocality::ApprovedRemote,
            &history,
            limits,
        )
        .unwrap()
        .with_placement(PlacementClass::SelfHostedPrivate)
        .unwrap();

        let net_ref = req
            .resources()
            .into_iter()
            .find_map(|r| match r {
                NormalizedResourceRef::NetworkEndpoint {
                    host,
                    is_private_or_loopback,
                    ..
                } => Some((host, is_private_or_loopback)),
                _ => None,
            })
            .expect("NetworkEndpoint present");

        assert!(
            net_ref.1,
            "M314-H09: l'hôte privé `{}` ({endpoint}) doit être marqué is_private_or_loopback=true",
            net_ref.0
        );
    }
}

/// H13 (Axe 6 — PROTEGE_TEST_AJOUTE) : bornage strict contre DoS algorithmique (JSON imbriqué à
/// 500 niveaux dans les arguments d'outil LLM, lignes SSE > 64 KiB, > 64 outils).
#[test]
fn m314_h13_deep_json_500_levels_and_oversized_sse_bounded() {
    // 1. JSON profond de 500 niveaux dans arguments d'outil -> InvalidSchema sans débordement pile.
    let mut contracts = BTreeMap::new();
    contracts.insert(String::from("deep_tool"), json!({"type": "object"}));
    let mut asm = Assembler::new(contracts).unwrap();
    asm.accept(r#"{"type":"tool_start","index":0,"id":"call_deep","name":"deep_tool"}"#)
        .unwrap();
    let deep = format!(
        "{}{}",
        "{\"a\":".repeat(500),
        "1".to_owned() + &"}".repeat(500)
    );
    let delta = json!({"type": "tool_delta", "index": 0, "arguments": deep}).to_string();
    asm.accept(&delta).unwrap();
    asm.accept(r#"{"type":"tool_end","index":0}"#).unwrap();
    let outcome = asm
        .accept(r#"{"type":"complete","usage":null}"#)
        .unwrap()
        .expect("terminal");
    assert_eq!(outcome, ModelOutcome::InvalidSchema);

    // 2. Ligne SSE dépassant MAX_LINE (64 KiB) -> LimitExceeded.
    let mut decoder = SseDecoder::new();
    let huge_line = vec![b'a'; 70_000];
    assert_eq!(decoder.push(&huge_line), Err(StreamError::LimitExceeded));

    // 3. Plus de 64 outils dans un seul tour -> LimitExceeded.
    let mut asm_many = Assembler::new(BTreeMap::new()).unwrap();
    for i in 0..64u32 {
        let ev = json!({"type":"tool_start","index":i,"id":format!("c{i}"),"name":"t"}).to_string();
        asm_many.accept(&ev).unwrap();
    }
    let overflow = json!({"type":"tool_start","index":64,"id":"c64","name":"t"}).to_string();
    assert_eq!(asm_many.accept(&overflow), Err(StreamError::LimitExceeded));
}

/// H14 (Axe 7 — PROTEGE_TEST_AJOUTE) : les tombstones purgés dans `ContextResolutionEnv` ne
/// peuvent jamais être ressuscités, et `enforce_airgap_zero_cloud_llm_env` bloque les clés Cloud
/// en mode Airgap sans jamais divulguer la valeur du secret dans le message d'erreur.
#[test]
fn m314_h14_context_v2_purged_tombstone_cannot_be_resurrected_and_airgap_env_blocks_cloud_keys() {
    let mut env = ContextResolutionEnv::strict();
    let key = (String::from("doc:confidential"), String::from("rev-1"));
    env.register_segment_bytes(&key.0, &key.1, b"secret-content".to_vec());
    if let Some(entry) = env.segment_contents.get_mut(&key) {
        entry.purged = true;
        entry.bytes.clear();
    }
    // Tentative de réinjection après purge : le tombstone doit être préservé.
    env.register_segment_bytes(&key.0, &key.1, b"resurrected".to_vec());
    let stored = env.segment_contents.get(&key).unwrap();
    assert!(stored.purged);
    assert!(stored.bytes.is_empty());

    // Garde Airgap ARB-2 : refuse toute clé Cloud sans jamais exposer sa valeur.
    let canary = "sk-m314-never-leak-this-secret-value";
    let err = enforce_airgap_zero_cloud_llm_env(
        [("OVPT_STACK", "airgap"), ("OPENAI_API_KEY", canary)],
        false,
    )
    .expect_err("OPENAI_API_KEY interdit en mode Airgap");
    assert!(err.contains("OPENAI_API_KEY"));
    assert!(
        !err.contains(canary),
        "le message d'erreur Airgap ne doit jamais exposer la valeur du secret"
    );
}

/// H15 (Axe 8 — PROTEGE_TEST_AJOUTE) : flux LLM tronqué sans événement terminal, réponses HTTP
/// amont 503/502/429 et politique LocalPro fail-closed (zéro repli cloud silencieux).
#[test]
fn m314_h15_hostile_truncated_llm_stream_and_degraded_503_fail_closed() {
    // 1. Flux tronqué sans `complete` -> StreamError::Interrupted.
    let mut asm = Assembler::new(BTreeMap::new()).unwrap();
    asm.accept(r#"{"type":"tool_start","index":0,"id":"c1","name":"x"}"#)
        .unwrap();
    assert_eq!(asm.finish(), Err(StreamError::Interrupted));

    // 2. Statuts amont dégradés (503/502/504/429) -> Undecided, jamais Accepted.
    for status in [429u16, 500, 502, 503, 504] {
        assert_eq!(
            classify_provider_answer(status),
            ProviderAnswer::Undecided,
            "HTTP {status} doit rester Undecided (fail-closed)"
        );
    }

    // 3. Politique LocalPro : bloque toute URL externe avant socket et interdit cloud fallback.
    let mut policy = LocalProInferencePolicy::strict_local_pro();
    assert!(matches!(
        policy.validate_loopback_url("https://api.openai.com/v1"),
        Err(LocalProError::LocalOnlyViolation { .. })
    ));
    policy.allow_cloud_fallback = true;
    assert_eq!(
        policy.validate(),
        Err(LocalProError::CloudFallbackForbidden)
    );
}
