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

/// Normalise un candidat de version en paire `(release, version)` (`"vYY.MM.DD.FIX[-pre]"`,
/// `"YY.MM.DD.FIX[-pre]"`), en appliquant exactement les règles calendaires et de borne
/// partagées avec `tools/release_bundle.py` (`FIAB-049`, `M338-UNL-R010`).
fn normalize_release_candidate(raw: &str) -> Option<(String, String)> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > MAX_VERSION_LEN {
        return None;
    }
    if !trimmed.bytes().all(|b| b.is_ascii_graphic()) {
        return None;
    }
    let lower = trimmed.to_ascii_lowercase();
    if matches!(lower.as_str(), "dev" | "unknown" | "none" | "null")
        || lower.starts_with("sha-")
        || lower.contains("latest")
    {
        return None;
    }

    let stripped = trimmed
        .strip_prefix('v')
        .or_else(|| trimmed.strip_prefix('V'))
        .unwrap_or(trimmed);
    let normalized = normalize_and_validate_calver(stripped)?;
    Some((format!("v{normalized}"), normalized))
}

/// Convertit un manifeste `SemVer` `CalVer` 3 segments (`YY.MM.DD` ou `YY.MM.DD+FIX`) en 4 segments
/// `YY.MM.DD.FIX`, ou valide une version déjà en 4 segments (`YY.MM.DD.FIX[-pre]`), en vérifiant
/// la date grégorienne exacte, le compteur `fix` (`0..=999`, sans zéro initial superflu) et le
/// suffixe de pré-release autorisé.
fn normalize_and_validate_calver(version: &str) -> Option<String> {
    if version.contains("..")
        || version.ends_with('.')
        || version.ends_with('-')
        || version
            .rsplit_once('.')
            .is_some_and(|(_, ext)| ext.eq_ignore_ascii_case("lock"))
    {
        return None;
    }

    // Forme SemVer build metadata : `YY.MM.DD+FIX` (sans pré-release).
    if let Some((date_part, build_meta)) = version.split_once('+') {
        let (yy, mm, dd) = parse_calver_date(date_part)?;
        let fix = parse_calver_fix(build_meta)?;
        return Some(format!("{yy:02}.{mm:02}.{dd:02}.{fix}"));
    }

    let (core, pre) = match version.split_once('-') {
        Some((c, p)) => (c, Some(p)),
        None => (version, None),
    };

    let mut parts = core.split('.');
    let yy_s = parts.next()?;
    let mm_s = parts.next()?;
    let dd_s = parts.next()?;
    let fix_s = parts.next();
    if parts.next().is_some() {
        return None;
    }

    let (yy, mm, dd) = parse_calver_date_parts(yy_s, mm_s, dd_s)?;
    let fix = if let Some(raw_fix) = fix_s {
        parse_calver_fix(raw_fix)?
    } else {
        if pre.is_some() {
            return None;
        }
        0
    };

    if let Some(prerelease) = pre {
        if !is_valid_prerelease(prerelease) {
            return None;
        }
        Some(format!("{yy:02}.{mm:02}.{dd:02}.{fix}-{prerelease}"))
    } else {
        Some(format!("{yy:02}.{mm:02}.{dd:02}.{fix}"))
    }
}

fn parse_calver_date(date_part: &str) -> Option<(u16, u8, u8)> {
    let mut parts = date_part.split('.');
    let yy_s = parts.next()?;
    let mm_s = parts.next()?;
    let dd_s = parts.next()?;
    if parts.next().is_some() {
        return None;
    }
    parse_calver_date_parts(yy_s, mm_s, dd_s)
}

fn parse_calver_date_parts(yy_s: &str, mm_s: &str, dd_s: &str) -> Option<(u16, u8, u8)> {
    if yy_s.len() != 2
        || mm_s.len() != 2
        || dd_s.len() != 2
        || !yy_s.bytes().all(|b| b.is_ascii_digit())
        || !mm_s.bytes().all(|b| b.is_ascii_digit())
        || !dd_s.bytes().all(|b| b.is_ascii_digit())
    {
        return None;
    }
    let yy: u16 = yy_s.parse().ok()?;
    let mm: u8 = mm_s.parse().ok()?;
    let dd: u8 = dd_s.parse().ok()?;
    let year = 2000_u16.saturating_add(yy);
    let max_day = days_in_gregorian_month(year, mm)?;
    if dd == 0 || dd > max_day {
        return None;
    }
    Some((yy, mm, dd))
}

const fn days_in_gregorian_month(year: u16, month: u8) -> Option<u8> {
    let is_leap = (year.is_multiple_of(4) && !year.is_multiple_of(100)) || year.is_multiple_of(400);
    match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => Some(31),
        4 | 6 | 9 | 11 => Some(30),
        2 if is_leap => Some(29),
        2 => Some(28),
        _ => None,
    }
}

fn parse_calver_fix(raw: &str) -> Option<u16> {
    if raw.is_empty() || !raw.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    if raw.len() > 1 && raw.starts_with('0') {
        return None;
    }
    let fix: u16 = raw.parse().ok()?;
    (fix <= 999).then_some(fix)
}

fn is_valid_prerelease(prerelease: &str) -> bool {
    if prerelease.is_empty()
        || !prerelease.split('.').all(|seg| {
            !seg.is_empty() && seg.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
        })
    {
        return false;
    }
    let lower = prerelease.to_ascii_lowercase();
    let rest = ["alpha", "beta", "dev", "rc", "a", "b"]
        .into_iter()
        .find_map(|stage| lower.strip_prefix(stage));
    let Some(rest) = rest else {
        return false;
    };
    if rest.is_empty() {
        return true;
    }
    let digits = rest
        .strip_prefix('.')
        .or_else(|| rest.strip_prefix('-'))
        .or_else(|| rest.strip_prefix('_'))
        .unwrap_or(rest);
    if digits.is_empty() || !digits.bytes().all(|b| b.is_ascii_digit()) {
        return false;
    }
    digits.parse::<u32>().is_ok_and(|num| num <= 9_998)
}

/// Convertit un manifeste `SemVer` `CalVer` 3 segments (`YY.MM.DD` ou `YY.MM.DD+FIX`) en 4 segments
/// `YY.MM.DD.FIX` pour le repli ultime sur `CARGO_PKG_VERSION`.
fn normalize_calver_segments(version: &str) -> String {
    normalize_and_validate_calver(version).unwrap_or_else(|| version.to_owned())
}

/// Normalise un SHA Git en 12 caractères hexadécimaux minuscules (ou `None` s'il est invalide).
fn normalize_git_revision(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    let stripped = if trimmed
        .get(..4)
        .is_some_and(|prefix| prefix.eq_ignore_ascii_case("sha-"))
    {
        trimmed.get(4..).unwrap_or(trimmed)
    } else {
        trimmed
    };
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
