// SPDX-License-Identifier: Apache-2.0
//! Contrat unifié d'identité de version `OVPT-VERSION-1` pour `unleash-web`.
//!
//! Résolution selon la hiérarchie stricte :
//! 1. Runtime K8s : `OVPT_RELEASE_TAG` (priorité 1 — zéro rebuild post-tag).
//! 2. Build-time : `OVPT_BUILD_VERSION` (runtime ou `option_env!`), puis `UNLEASH_RELEASE_VERSION`.
//! 3. Manifeste `SemVer` `CalVer` : `CARGO_PKG_VERSION` (`YY.MM.DD` ou `YY.MM.DD+FIX`).
//!
//! Zéro secret, zéro donnée d'infrastructure interne exposée.

use serde::{Deserialize, Serialize};

/// Identifiant produit canonique `OVPT-VERSION-1` pour Unleash.
pub const PRODUCT_NAME: &str = "unleash";

/// Valeur de repli lorsque aucune révision Git hexadécimale valide n'est disponible.
pub const UNKNOWN_REVISION: &str = "unknown";

/// Longueur maximale acceptée pour un jeton de version brut (défense en profondeur).
const MAX_VERSION_LEN: usize = 64;

/// Longueur cible de la révision courte hexadécimale (`<12hex>`).
const SHORT_REVISION_LEN: usize = 12;

/// Longueur minimale d'un SHA Git court valide.
const MIN_REVISION_LEN: usize = 7;

/// Réponse JSON publique exposée par `GET /api/version` et `GET /api/v1/version` (`OVPT-VERSION-1`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProductVersionInfo {
    /// Identifiant canonique du produit (`"unleash"`).
    pub product: String,
    /// Tag de release `CalVer` normalisé (`"vYY.MM.DD.FIX"`).
    pub release: String,
    /// Numéro de version sans préfixe `v` (`"YY.MM.DD.FIX"`).
    pub version: String,
    /// Révision Git courte (12 caractères hexadécimaux minuscules, ou `"unknown"`).
    pub revision: String,
}

/// Sources d'entrée injectables pour la résolution déterministe de version (tests sans mutation d'env).
#[derive(Debug, Clone, Copy, Default)]
pub struct VersionSources<'a> {
    /// Priorité 1 : `OVPT_RELEASE_TAG` (runtime K8s).
    pub runtime_release_tag: Option<&'a str>,
    /// Priorité 2a : `OVPT_BUILD_VERSION` (runtime env).
    pub runtime_build_version: Option<&'a str>,
    /// Priorité 2b : `OVPT_BUILD_VERSION` (compile-time).
    pub compile_build_version: Option<&'a str>,
    /// Priorité 2c : `UNLEASH_RELEASE_VERSION` (compile-time).
    pub compile_legacy_release_version: Option<&'a str>,
    /// Priorité 3 : `CARGO_PKG_VERSION` (manifeste `SemVer` `CalVer`).
    pub cargo_pkg_version: &'a str,
    /// Révision Git candidate issue de l'environnement runtime (`OVPT_GIT_SHA`, `UNLEASH_GIT_REVISION`, `VCS_REF`).
    pub runtime_git_sha: Option<&'a str>,
    /// Révision Git candidate injectée à la compilation.
    pub compile_git_sha: Option<&'a str>,
}

/// Résout l'identité de version courante depuis l'environnement runtime et les métadonnées compilées.
pub fn resolve_product_version_from_env() -> ProductVersionInfo {
    let runtime_release_tag = std::env::var("OVPT_RELEASE_TAG").ok();
    let runtime_build_version = std::env::var("OVPT_BUILD_VERSION").ok();
    let runtime_git_sha = std::env::var("OVPT_GIT_SHA")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .or_else(|| {
            std::env::var("UNLEASH_GIT_REVISION")
                .ok()
                .filter(|s| !s.trim().is_empty())
        })
        .or_else(|| {
            std::env::var("VCS_REF")
                .ok()
                .filter(|s| !s.trim().is_empty())
        });

    let compile_git_sha = option_env!("OVPT_GIT_SHA")
        .filter(|s| !s.trim().is_empty())
        .or_else(|| option_env!("UNLEASH_GIT_REVISION").filter(|s| !s.trim().is_empty()))
        .or_else(|| option_env!("VCS_REF").filter(|s| !s.trim().is_empty()));

    resolve_product_version(VersionSources {
        runtime_release_tag: runtime_release_tag.as_deref(),
        runtime_build_version: runtime_build_version.as_deref(),
        compile_build_version: option_env!("OVPT_BUILD_VERSION"),
        compile_legacy_release_version: option_env!("UNLEASH_RELEASE_VERSION"),
        cargo_pkg_version: env!("CARGO_PKG_VERSION"),
        runtime_git_sha: runtime_git_sha.as_deref(),
        compile_git_sha,
    })
}

/// Résout l'identité de version de façon pure et déterministe selon la hiérarchie `OVPT-VERSION-1`.
pub fn resolve_product_version(sources: VersionSources<'_>) -> ProductVersionInfo {
    let candidates = [
        sources.runtime_release_tag,
        sources.runtime_build_version,
        sources.compile_build_version,
        sources.compile_legacy_release_version,
        Some(sources.cargo_pkg_version),
    ];

    let (release, version) = candidates
        .into_iter()
        .flatten()
        .find_map(normalize_release_candidate)
        .unwrap_or_else(|| {
            let fallback = normalize_calver_segments(sources.cargo_pkg_version.trim());
            (format!("v{fallback}"), fallback)
        });

    let revision = sources
        .runtime_git_sha
        .and_then(normalize_git_revision)
        .or_else(|| sources.compile_git_sha.and_then(normalize_git_revision))
        .unwrap_or_else(|| UNKNOWN_REVISION.to_owned());

    ProductVersionInfo {
        product: PRODUCT_NAME.to_owned(),
        release,
        version,
        revision,
    }
}

/// Normalise un candidat de version en paire `(release, version)` (`"vYY.MM.DD.FIX"`, `"YY.MM.DD.FIX"`).
fn normalize_release_candidate(raw: &str) -> Option<(String, String)> {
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

    let stripped = trimmed
        .strip_prefix('v')
        .or_else(|| trimmed.strip_prefix('V'))
        .unwrap_or(trimmed);
    if stripped.is_empty() || !stripped.bytes().next().is_some_and(|b| b.is_ascii_digit()) {
        return None;
    }

    let normalized = normalize_calver_segments(stripped);
    Some((format!("v{normalized}"), normalized))
}

/// Convertit un manifeste `SemVer` `CalVer` 3 segments (`YY.MM.DD` ou `YY.MM.DD+FIX`) en 4 segments
/// `YY.MM.DD.FIX` alignés sur les tags `CalVer` OVPT ; laisse intacte toute version déjà en 4 segments.
fn normalize_calver_segments(version: &str) -> String {
    if let Some((base, build_meta)) = version.split_once('+')
        && is_three_numeric_segments(base)
        && !build_meta.is_empty()
        && build_meta.bytes().all(|b| b.is_ascii_digit())
    {
        return format!("{base}.{build_meta}");
    }
    if is_three_numeric_segments(version) {
        return format!("{version}.0");
    }
    version.to_owned()
}

fn is_three_numeric_segments(s: &str) -> bool {
    let mut count = 0usize;
    for part in s.split('.') {
        if part.is_empty() || !part.bytes().all(|b| b.is_ascii_digit()) {
            return false;
        }
        count += 1;
    }
    count == 3
}

/// Normalise un SHA Git en 12 caractères hexadécimaux minuscules (ou `None` s'il est invalide).
fn normalize_git_revision(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    let stripped = trimmed
        .strip_prefix("sha-")
        .or_else(|| trimmed.strip_prefix("SHA-"))
        .unwrap_or(trimmed);
    if stripped.len() < MIN_REVISION_LEN || stripped.len() > 64 {
        return None;
    }
    if !stripped.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    let short: String = stripped
        .chars()
        .take(SHORT_REVISION_LEN)
        .map(|c| c.to_ascii_lowercase())
        .collect();
    Some(short)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn priority_runtime_release_tag_overrides_build_and_cargo_pkg() {
        let info = resolve_product_version(VersionSources {
            runtime_release_tag: Some("v26.12.29.2"),
            runtime_build_version: Some("v26.12.29.1"),
            compile_build_version: Some("v26.12.29.0"),
            compile_legacy_release_version: Some("v26.12.28.1"),
            cargo_pkg_version: "26.12.29",
            runtime_git_sha: Some("ABCDEF0123456789deadbeef0000111122223333"),
            compile_git_sha: Some("111111111111"),
        });
        assert_eq!(info.product, "unleash");
        assert_eq!(info.release, "v26.12.29.2");
        assert_eq!(info.version, "26.12.29.2");
        assert_eq!(info.revision, "abcdef012345");
    }

    #[test]
    fn priority_build_version_overrides_cargo_pkg_when_runtime_tag_absent() {
        let info = resolve_product_version(VersionSources {
            runtime_release_tag: Some("   "),
            runtime_build_version: Some("26.12.29+3"),
            compile_build_version: Some("v26.12.28.0"),
            compile_legacy_release_version: None,
            cargo_pkg_version: "26.12.29",
            runtime_git_sha: None,
            compile_git_sha: Some("sha-0123456789ABCDEF"),
        });
        assert_eq!(info.release, "v26.12.29.3");
        assert_eq!(info.version, "26.12.29.3");
        assert_eq!(info.revision, "0123456789ab");
    }

    #[test]
    fn fallback_cargo_pkg_version_normalizes_calver_three_segments() {
        let info = resolve_product_version(VersionSources {
            runtime_release_tag: None,
            runtime_build_version: Some("sha-abcdef123456"),
            compile_build_version: Some("dev"),
            compile_legacy_release_version: None,
            cargo_pkg_version: "26.12.29",
            runtime_git_sha: Some("not-a-sha!"),
            compile_git_sha: None,
        });
        assert_eq!(info.product, "unleash");
        assert_eq!(info.release, "v26.12.29.0");
        assert_eq!(info.version, "26.12.29.0");
        assert_eq!(info.revision, "unknown");
    }

    #[test]
    fn cargo_pkg_version_is_aligned_on_calver_not_legacy_1_0_0() {
        let pkg = env!("CARGO_PKG_VERSION");
        assert_ne!(pkg, "1.0.0");
        assert_ne!(pkg, "0.1.0");
        assert_eq!(pkg, "26.12.29");
    }
}
