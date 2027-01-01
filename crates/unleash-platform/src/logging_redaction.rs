// SPDX-License-Identifier: Apache-2.0
//! Rédaction défensive des secrets/PII, génération `UUIDv4` RFC 4122 et résolution runtime
//! de la version pour le subscriber de journalisation NDJSON OVPT (`INV-052`, M333).

#![forbid(unsafe_code)]

use std::fmt::Write as _;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

/// Longueur maximale acceptée pour un jeton de version brut.
const MAX_VERSION_LEN: usize = 64;

/// Longueur maximale acceptée pour un `x-request-id` entrant (`^[A-Za-z0-9._-]{1,128}$`).
pub const MAX_REQUEST_ID_LEN: usize = 128;

/// Variable d'environnement de niveau de journalisation spécifique Unleash.
pub const ENV_UNLEASH_LOG_LEVEL: &str = "UNLEASH_LOG_LEVEL";

/// Variable d'environnement générique de niveau de journalisation.
pub const ENV_LOG_LEVEL: &str = "LOG_LEVEL";

/// Résout la directive de filtrage de logs selon la priorité stricte :
/// `RUST_LOG` > `UNLEASH_LOG_LEVEL` > `LOG_LEVEL`.
#[must_use]
pub fn resolve_log_directive<'a>(
    rust_log: Option<&'a str>,
    unleash_log_level: Option<&'a str>,
    log_level: Option<&'a str>,
) -> Option<&'a str> {
    [rust_log, unleash_log_level, log_level]
        .into_iter()
        .flatten()
        .map(str::trim)
        .find(|v| !v.is_empty())
}

/// Lit la directive de filtrage de logs depuis l'environnement courant
/// (`RUST_LOG` > `UNLEASH_LOG_LEVEL` > `LOG_LEVEL`).
#[must_use]
pub fn resolve_log_directive_from_env() -> Option<String> {
    let rust_log = std::env::var("RUST_LOG").ok();
    let unleash_log_level = std::env::var(ENV_UNLEASH_LOG_LEVEL).ok();
    let log_level = std::env::var(ENV_LOG_LEVEL).ok();
    resolve_log_directive(
        rust_log.as_deref(),
        unleash_log_level.as_deref(),
        log_level.as_deref(),
    )
    .map(str::to_owned)
}

/// Résout le champ top-level `version` pour les logs NDJSON de façon pure et déterministe :
/// `OVPT_RELEASE_TAG` (runtime) > `OVPT_BUILD_VERSION` (runtime/compile) >
/// `UNLEASH_RELEASE_VERSION` (compile) > `CARGO_PKG_VERSION`.
#[must_use]
pub fn resolve_log_version_from(
    runtime_release_tag: Option<&str>,
    runtime_build_version: Option<&str>,
    compile_build_version: Option<&str>,
    compile_legacy_release_version: Option<&str>,
    cargo_pkg_version: &str,
) -> String {
    let candidates = [
        runtime_release_tag,
        runtime_build_version,
        compile_build_version,
        compile_legacy_release_version,
        Some(cargo_pkg_version),
    ];
    candidates
        .into_iter()
        .flatten()
        .find_map(sanitize_version_candidate)
        .unwrap_or_else(|| cargo_pkg_version.trim().to_owned())
}

/// Résout le champ top-level `version` depuis l'environnement runtime courant.
#[must_use]
pub fn resolve_log_version() -> String {
    let runtime_release_tag = std::env::var("OVPT_RELEASE_TAG").ok();
    let runtime_build_version = std::env::var("OVPT_BUILD_VERSION").ok();
    resolve_log_version_from(
        runtime_release_tag.as_deref(),
        runtime_build_version.as_deref(),
        option_env!("OVPT_BUILD_VERSION"),
        option_env!("UNLEASH_RELEASE_VERSION"),
        env!("CARGO_PKG_VERSION"),
    )
}

fn sanitize_version_candidate(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > MAX_VERSION_LEN {
        return None;
    }
    if !trimmed.bytes().all(|b| b.is_ascii_graphic()) {
        return None;
    }
    let lower = trimmed.to_ascii_lowercase();
    if matches!(lower.as_str(), "dev" | "unknown" | "none" | "null") || lower.starts_with("sha-") {
        return None;
    }
    Some(trimmed.to_owned())
}

/// Génère un identifiant `UUIDv4` conforme RFC 4122 (`xxxxxxxx-xxxx-4xxx-[89ab]xxx-xxxxxxxxxxxx`)
/// sans nouvelle dépendance externe (via `getrandom`).
#[must_use]
pub fn generate_uuid_v4() -> String {
    let mut buf = [0u8; 16];
    if getrandom::fill(&mut buf).is_err() || buf.iter().all(|&b| b == 0) {
        static FALLBACK_COUNTER: AtomicU64 = AtomicU64::new(1);
        let tick = FALLBACK_COUNTER.fetch_add(1, Ordering::Relaxed);
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(1_u128, |d| d.as_nanos());
        let seed = nanos.to_be_bytes();
        let tick_bytes = tick.to_be_bytes();
        for (i, slot) in buf.iter_mut().enumerate() {
            let a = seed.get(i % seed.len()).copied().unwrap_or(0x5a);
            let b = tick_bytes
                .get(i % tick_bytes.len())
                .copied()
                .unwrap_or(0xa5);
            *slot = a ^ b ^ u8::try_from((i + 1) & 0xff).unwrap_or(1);
        }
    }
    // Version 4 (0100xxxx) et variante RFC 4122 (10xxxxxx).
    let [
        b0,
        b1,
        b2,
        b3,
        b4,
        b5,
        b6,
        b7,
        b8,
        b9,
        b10,
        b11,
        b12,
        b13,
        b14,
        b15,
    ] = buf;
    let v6 = (b6 & 0x0f) | 0x40;
    let v8 = (b8 & 0x3f) | 0x80;
    format!(
        "{b0:02x}{b1:02x}{b2:02x}{b3:02x}-{b4:02x}{b5:02x}-{v6:02x}{b7:02x}-{v8:02x}{b9:02x}-{b10:02x}{b11:02x}{b12:02x}{b13:02x}{b14:02x}{b15:02x}"
    )
}

/// Vérifie qu'une chaîne correspond au format canonique `UUIDv4` RFC 4122 en minuscules.
#[must_use]
pub fn is_uuid_v4(raw: &str) -> bool {
    let bytes = raw.as_bytes();
    if bytes.len() != 36 {
        return false;
    }
    for (idx, &b) in bytes.iter().enumerate() {
        match idx {
            8 | 13 | 18 | 23 => {
                if b != b'-' {
                    return false;
                }
            }
            14 => {
                if b != b'4' {
                    return false;
                }
            }
            19 => {
                if !matches!(b, b'8' | b'9' | b'a' | b'b') {
                    return false;
                }
            }
            _ => {
                if !(b.is_ascii_digit() || (b'a'..=b'f').contains(&b)) {
                    return false;
                }
            }
        }
    }
    true
}

/// Retourne `true` si la valeur porte un préfixe connu de secret/jeton interdit en `x-request-id`.
#[must_use]
pub fn is_forbidden_request_id_prefix(trimmed: &str) -> bool {
    const FORBIDDEN_PREFIXES: &[&str] = &[
        "sk-",
        "hvs.",
        "hvb.",
        "hvr.",
        "ghp_",
        "gho_",
        "ghu_",
        "ghs_",
        "github_pat_",
        "glpat-",
        "xoxb-",
        "xoxp-",
        "dckr_pat_",
        "dckr_oat_",
        "age-secret-key-",
        "vault:v",
        "xai-",
    ];
    if trimmed.starts_with("AKIA") || trimmed.starts_with("AIza") || trimmed.starts_with("eyJ") {
        return true;
    }
    let lower = trimmed.to_ascii_lowercase();
    FORBIDDEN_PREFIXES.iter().any(|p| lower.starts_with(p))
}

/// Retire toute query string d'un chemin ou d'une URL pour empêcher la fuite de `?code=`/`?token=`.
#[must_use]
pub fn strip_query_string_raw(path: &str) -> &str {
    path.split('?').next().unwrap_or("/")
}

/// Indique si un nom de champ de log transporte un secret ou une donnée PII devant être rédigée.
#[must_use]
pub fn is_sensitive_field_name(name: &str) -> bool {
    let norm = name.to_ascii_lowercase().replace('-', "_");
    norm.contains("secret")
        || norm.contains("token")
        || norm.contains("password")
        || norm.contains("passwd")
        || norm.contains("passphrase")
        || norm.contains("api_key")
        || norm.contains("apikey")
        || norm.contains("x_api_key")
        || norm.contains("authorization")
        || norm.contains("cookie")
        || norm.contains("credential")
        || norm.contains("private_key")
        || norm.contains("bearer")
        || norm.contains("code_verifier")
        || norm.contains("hmac")
        || norm.contains("auth_sig")
        || norm.contains("signature")
        || norm.contains("dsn")
        || norm.contains("email")
        || norm.contains("phone")
        || norm.contains("ssn")
        || norm.contains("iban")
        || norm == "otp"
        || norm.ends_with("_otp")
        || norm.starts_with("otp_")
}

/// Indique si un nom de champ représente un chemin ou une URL dont la query string doit être retirée.
#[must_use]
pub fn is_path_or_url_field(name: &str) -> bool {
    let norm = name.to_ascii_lowercase().replace('-', "_");
    matches!(
        norm.as_str(),
        "http_path" | "path" | "url" | "uri" | "endpoint" | "target_url" | "redirect_uri"
    ) || norm.ends_with("_url")
        || norm.ends_with("_uri")
        || norm.ends_with("_path")
}

/// Détecte les jetons `OpenAI`/`Anthropic` `sk-...` avec frontière de mot stricte
/// afin d'éviter tout faux positif sur `disk-`, `task-`, `ask-` ou `mask-`.
fn contains_sk_secret(value: &str) -> bool {
    let bytes = value.as_bytes();
    let mut offset = 0usize;
    while let Some(rel) = value.get(offset..).and_then(|s| s.find("sk-")) {
        let idx = offset + rel;
        let valid_boundary = idx == 0
            || bytes
                .get(idx - 1)
                .is_none_or(|b| !b.is_ascii_alphanumeric());
        if valid_boundary && let Some(after) = bytes.get(idx + 3..) {
            let key_len = after
                .iter()
                .take_while(|b| b.is_ascii_alphanumeric() || matches!(**b, b'-' | b'_'))
                .count();
            if key_len >= 8 {
                return true;
            }
        }
        offset = idx + 3;
    }
    false
}

/// Détecte les clés API xAI `xai-[A-Za-z0-9_-]{20,}` avec frontière de mot stricte.
fn contains_xai_secret(value: &str) -> bool {
    let bytes = value.as_bytes();
    let mut offset = 0usize;
    while let Some(rel) = value.get(offset..).and_then(|s| s.find("xai-")) {
        let idx = offset + rel;
        let valid_boundary = idx == 0
            || bytes
                .get(idx - 1)
                .is_none_or(|b| !b.is_ascii_alphanumeric());
        if valid_boundary && let Some(after) = bytes.get(idx + 4..) {
            let key_len = after
                .iter()
                .take_while(|b| b.is_ascii_alphanumeric() || matches!(**b, b'-' | b'_'))
                .count();
            if key_len >= 20 {
                return true;
            }
        }
        offset = idx + 4;
    }
    false
}

/// Détecte les en-têtes ou valeurs `Basic <base64>` (avec frontière de mot pour éviter les faux positifs).
fn contains_basic_auth(value: &str) -> bool {
    let lower = value.to_ascii_lowercase();
    if lower.contains("authorization: basic ") || lower.contains("authorization=basic ") {
        return true;
    }
    let bytes = value.as_bytes();
    let mut offset = 0usize;
    while let Some(rel) = value.get(offset..).and_then(|s| s.find("Basic ")) {
        let idx = offset + rel;
        let valid_boundary = idx == 0
            || bytes
                .get(idx - 1)
                .is_none_or(|b| !b.is_ascii_alphanumeric());
        if valid_boundary && let Some(after) = bytes.get(idx + 6..) {
            let token: Vec<u8> = after
                .iter()
                .copied()
                .take_while(|b| {
                    b.is_ascii_alphanumeric() || matches!(b, b'+' | b'/' | b'=' | b'_' | b'-')
                })
                .collect();
            let has_non_lower = token.iter().any(|b| !b.is_ascii_lowercase());
            if token.len() >= 8 || (token.len() >= 6 && has_non_lower) {
                return true;
            }
        }
        offset = idx + 6;
    }
    false
}

/// Détecte les identifiants inline dans une URL/DSN de la forme `scheme://user:pass@host`.
fn contains_url_userinfo_credentials(value: &str) -> bool {
    let mut offset = 0usize;
    while let Some(rel) = value.get(offset..).and_then(|s| s.find("://")) {
        let start = offset + rel + 3;
        if let Some(rest) = value.get(start..) {
            let authority_end = rest
                .find(|c: char| matches!(c, '/' | '?' | '#') || c.is_whitespace())
                .unwrap_or(rest.len());
            if let Some(authority) = rest.get(..authority_end)
                && let Some((userinfo, _host)) = authority.rsplit_once('@')
                && let Some((user, pass)) = userinfo.split_once(':')
                && !user.is_empty()
                && !pass.is_empty()
            {
                return true;
            }
        }
        offset = start;
    }
    false
}

fn looks_like_jwt(value: &str) -> bool {
    value.split_whitespace().any(|token| {
        let cleaned = token.trim_matches(|c: char| matches!(c, '"' | '\'' | ',' | ';' | ')' | '('));
        let mut parts = cleaned.split('.');
        match (parts.next(), parts.next(), parts.next(), parts.next()) {
            (Some(h), Some(p), Some(s), None) => {
                h.starts_with("eyJ") && h.len() >= 10 && p.len() >= 10 && s.len() >= 10
            }
            _ => false,
        }
    })
}

/// Indique si une chaîne brute contient un motif secret devant être intégralement rédigé.
#[must_use]
pub fn contains_sensitive_value(value: &str) -> bool {
    const SENSITIVE_LOWER_NEEDLES: &[&str] = &[
        "bearer ",
        "cookie:",
        "unleash_session=",
        "jsessionid=",
        "kc_restart=",
        "kc_auth_session_hash=",
        "client_secret=",
        "client_secret:",
        "password=",
        "passwd=",
        "secret=",
        "refresh_token=",
        "id_token=",
        "private_key=",
        "access_token=",
        "session_token=",
        "api_key=",
        "apikey=",
        "?key=",
        "&key=",
        "?token=",
        "&token=",
        "?code=",
        "&code=",
        "?state=",
        "&state=",
        "x-goog-api-key",
        "x-api-key",
        "anthropic-api-key",
        "x-ovpt-c14-relay-token",
        "x-ovpt-suite-bridge-token",
        "x-aiguard-auth-sig",
        "x-vault-token",
    ];
    const SENSITIVE_CASE_NEEDLES: &[&str] = &[
        "-----BEGIN ",
        "AIza",
        "AKIA",
        "ghp_",
        "gho_",
        "ghu_",
        "ghs_",
        "github_pat_",
        "glpat-",
        "xoxb-",
        "xoxp-",
        "hvs.",
        "hvb.",
        "hvr.",
        "vault:v",
        "dckr_pat_",
        "dckr_oat_",
        "AGE-SECRET-KEY-",
    ];

    let lower = value.to_ascii_lowercase();
    if SENSITIVE_LOWER_NEEDLES.iter().any(|n| lower.contains(n)) {
        return true;
    }
    if SENSITIVE_CASE_NEEDLES.iter().any(|n| value.contains(n)) {
        return true;
    }

    contains_sk_secret(value)
        || contains_xai_secret(value)
        || contains_basic_auth(value)
        || contains_url_userinfo_credentials(value)
        || looks_like_jwt(value)
}

/// Rédige et neutralise une valeur textuelle destinée à un log (anti-secret, anti-CRLF, anti-ANSI).
#[must_use]
pub fn sanitize_for_log(raw: &str) -> String {
    if contains_sensitive_value(raw) {
        return String::from("[REDACTED]");
    }
    let mut out = String::with_capacity(raw.len());
    for ch in raw.chars() {
        match ch {
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push(' '),
            c if c.is_control() => {
                let _ = write!(out, "\\u{{{:x}}}", c as u32);
            }
            c => out.push(c),
        }
    }
    out
}

/// Rédige la valeur d'un champ nommé (`name`) : masque les champs sensibles et retire les
/// query strings des champs de chemin/URL avant contrôle anti-secret.
#[must_use]
pub fn sanitize_field_str(name: &str, raw: &str) -> String {
    if is_sensitive_field_name(name) {
        return String::from("[REDACTED]");
    }
    if is_path_or_url_field(name) {
        return sanitize_for_log(strip_query_string_raw(raw));
    }
    sanitize_for_log(raw)
}

/// Dérive un identifiant d'événement stable pour le champ top-level `event`.
#[must_use]
pub fn derive_event_name(
    explicit_event: Option<&str>,
    audit_event: Option<&str>,
    message: &str,
    target: &str,
) -> String {
    if let Some(ev) = explicit_event.map(str::trim).filter(|s| !s.is_empty()) {
        return ev.to_owned();
    }
    if let Some(ev) = audit_event.map(str::trim).filter(|s| !s.is_empty()) {
        return ev.to_owned();
    }
    if message.contains('.')
        && !message.contains(' ')
        && message.len() <= 96
        && message
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
    {
        return message.to_owned();
    }
    target.replace("::", ".")
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use super::*;

    #[test]
    fn t_m333_redaction_extended_secrets_pii_and_no_sk_false_positive() {
        // Non-faux-positifs `sk-` : disk-, task-, ask-, mask- doivent survivre intacts.
        for benign in [
            "disk-usage-report",
            "task-123456789012",
            "ask-user-confirmation",
            "mask-field-alpha",
            "xai-short",
            "maxai-not-a-secret-token-value",
            "Basic auth check passed",
            "https://service.internal:8443/api/v1/healthz",
        ] {
            assert_eq!(
                sanitize_for_log(benign),
                benign,
                "faux positif de rédaction sur `{benign}`"
            );
        }

        // Canaris secrets factices devant être intégralement rédigés.
        for (idx, sample) in [
            concat!("sk-proj-", "OpenAiCanary987654321"),
            concat!("key=sk-ant-", "api03-AnthropicCanary1234"),
            "Basic dXNlcjpwYXNzd29yZA==",
            "Authorization: Basic YWRtaW46c2VjcmV0",
            "Cookie: a=1; __Host-unleash_session=sess123; b=2",
            "Set-Cookie: session=abc; HttpOnly; Secure",
            concat!("ghp_", "1234567890abcdefABCDEF1234567890"),
            concat!("glpat-", "abcdef1234567890"),
            concat!("xoxb-", "1234567890-abcdef"),
            concat!("AKIA", "IOSFODNN7EXAMPLE"),
            concat!("hvs.", "CAESIFakeOpenBaoToken123456"),
            concat!("hvb.", "AAAAAQFakeBatchToken"),
            concat!("hvr.", "AAAAAQFakeRecoveryToken"),
            "xai-test-fake-placeholder-000000000000000000",
            "password=supersecretvalue",
            "https://admin:hunter2@db.internal:5432/unleash",
            "failed GET https://idp.internal/cb?token=tok123",
            concat!(
                "eyJhbGciOiJSUzI1NiJ9.",
                "eyJzdWIiOiJ1c2VyLTEifQ.",
                "signature12345"
            ),
        ]
        .into_iter()
        .enumerate()
        {
            assert_eq!(
                sanitize_for_log(sample),
                "[REDACTED]",
                "canari #{idx} non rédigé"
            );
        }

        // Champs sensibles / PII (y compris variantes tiret/underscore).
        for field in [
            "x-api-key",
            "x_api_key",
            "hmac",
            "email",
            "user_email",
            "password",
            "secret",
            "session_token",
            "signature",
            "auth_sig",
        ] {
            assert_eq!(
                sanitize_field_str(field, "harmless-looking-value"),
                "[REDACTED]",
                "champ sensible `{field}` doit être rédigé"
            );
        }

        // Suppression query string sur les champs URL/path, mais rédaction si DSN userinfo.
        assert_eq!(
            sanitize_field_str(
                "target_url",
                "https://api.ovpt.test/v1/items?token=abc&code=1"
            ),
            "https://api.ovpt.test/v1/items"
        );
        assert_eq!(
            sanitize_field_str("redirect_uri", "https://user:pass@api.ovpt.test/cb?code=1"),
            "[REDACTED]"
        );
    }

    #[test]
    fn t_m333_unleash_log_level_and_log_level_env_fallback() {
        assert_eq!(
            resolve_log_directive(Some("debug"), Some("warn"), Some("error")),
            Some("debug")
        );
        assert_eq!(
            resolve_log_directive(Some("  "), Some("warn"), Some("error")),
            Some("warn")
        );
        assert_eq!(
            resolve_log_directive(None, None, Some("info")),
            Some("info")
        );
        assert_eq!(resolve_log_directive(None, Some(""), Some("  ")), None);
    }

    #[test]
    fn t_m333_version_resolution_and_uuid_v4_format() {
        assert_eq!(
            resolve_log_version_from(
                Some("v26.12.31.1"),
                Some("v26.12.30.0"),
                Some("26.12.29"),
                None,
                "26.12.29"
            ),
            "v26.12.31.1"
        );
        assert_eq!(
            resolve_log_version_from(
                Some("dev"),
                Some("sha-abcdef123456"),
                None,
                None,
                "26.12.29"
            ),
            "26.12.29"
        );

        let a = generate_uuid_v4();
        let b = generate_uuid_v4();
        assert!(is_uuid_v4(&a), "UUIDv4 généré (a) invalide");
        assert!(is_uuid_v4(&b), "UUIDv4 généré (b) invalide");
        assert_ne!(a, b);
    }
}
