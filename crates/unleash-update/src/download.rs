// SPDX-License-Identifier: Apache-2.0
//! Téléchargement HTTP(S) borné en taille et en temps avec calcul SHA-256 à la volée (`Q-16`).

use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use sha2::{Digest as _, Sha256};
use tokio::io::AsyncWriteExt as _;

use crate::error::UpdateError;
use crate::manifest::{ReleaseManifest, parse_and_validate_base_url};

/// Configuration bornée du téléchargement d'un artefact de mise à jour.
#[derive(Debug, Clone)]
pub struct DownloadConfig {
    /// Répertoire de staging (doit se trouver sur le même système de fichiers que la cible).
    pub staging_dir: PathBuf,
    /// Borne maximale stricte d'octets acceptés pour l'artefact.
    pub max_bytes: u64,
    /// Délai maximal d'établissement de connexion TCP/TLS.
    pub connect_timeout: Duration,
    /// Délai maximal global pour la requête et le flux complet.
    pub request_timeout: Duration,
    /// Autorise `http://` uniquement vers une adresse loopback explicite (pour tests locaux).
    pub allow_insecure_loopback_http: bool,
}

impl DownloadConfig {
    /// Crée une configuration de téléchargement stricte (HTTPS exclusif par défaut).
    pub fn new(staging_dir: impl Into<PathBuf>, max_bytes: u64) -> Self {
        Self {
            staging_dir: staging_dir.into(),
            max_bytes,
            connect_timeout: Duration::from_secs(5),
            request_timeout: Duration::from_secs(60),
            allow_insecure_loopback_http: false,
        }
    }

    /// Active l'autorisation de `http://` sur loopback uniquement (tests d'intégration).
    #[must_use]
    pub const fn with_loopback_http_for_tests(mut self, allow: bool) -> Self {
        self.allow_insecure_loopback_http = allow;
        self
    }

    /// Valide les bornes strictes de configuration avant tout transport réseau.
    ///
    /// # Errors
    /// Retourne [`UpdateError::InvalidDownloadConfig`] si `max_bytes == 0` ou si un délai est nul.
    pub fn validate(&self) -> Result<(), UpdateError> {
        if self.max_bytes == 0 {
            return Err(UpdateError::InvalidDownloadConfig(String::from(
                "max_bytes doit être strictement positif",
            )));
        }
        if self.connect_timeout.is_zero() {
            return Err(UpdateError::InvalidDownloadConfig(String::from(
                "connect_timeout doit être non nul",
            )));
        }
        if self.request_timeout.is_zero() {
            return Err(UpdateError::InvalidDownloadConfig(String::from(
                "request_timeout doit être non nul",
            )));
        }
        Ok(())
    }
}

/// Artefact téléchargé en staging et vérifié (taille + SHA-256 exacts).
///
/// Nettoie automatiquement le fichier temporaire au `Drop` s'il n'a pas été déplacé par `apply`.
#[derive(Debug)]
pub struct StagedArtifact {
    temp_path: tempfile::TempPath,
    size_bytes: u64,
    sha256: String,
}

impl StagedArtifact {
    pub(crate) fn new(temp_path: tempfile::TempPath, size_bytes: u64, sha256: String) -> Self {
        Self {
            temp_path,
            size_bytes,
            sha256,
        }
    }

    /// Chemin sur disque du fichier temporaire vérifié.
    pub fn path(&self) -> &Path {
        self.temp_path.as_ref()
    }

    /// Taille vérifiée de l'artefact en octets.
    pub const fn size_bytes(&self) -> u64 {
        self.size_bytes
    }

    /// Empreinte SHA-256 hexadécimale vérifiée de l'artefact.
    pub fn sha256(&self) -> &str {
        &self.sha256
    }

    /// Consomme la garde et conserve le chemin sur disque sans suppression au `Drop`.
    ///
    /// # Errors
    /// Retourne [`UpdateError::Io`] si la persistance du chemin échoue.
    pub fn persist(self, target_path: &Path) -> Result<(), UpdateError> {
        self.temp_path
            .persist(target_path)
            .map_err(|err| UpdateError::Io {
                operation: "persist_staged_artifact",
                source: err.error,
            })?;
        Ok(())
    }
}

const fn is_forbidden_update_ipv4(ip: Ipv4Addr, allow_loopback: bool) -> bool {
    let octets = ip.octets();
    let is_cgnat = octets[0] == 100 && (octets[1] & 0xc0) == 64;
    let is_this_network = octets[0] == 0;
    let is_reserved_future = octets[0] >= 240;
    let is_benchmark = octets[0] == 198 && (octets[1] == 18 || octets[1] == 19);
    if ip.is_loopback() {
        return !allow_loopback;
    }
    ip.is_private()
        || ip.is_link_local()
        || ip.is_unspecified()
        || ip.is_broadcast()
        || ip.is_multicast()
        || ip.is_documentation()
        || is_cgnat
        || is_this_network
        || is_reserved_future
        || is_benchmark
}

const fn is_forbidden_update_ipv6(ip: Ipv6Addr, allow_loopback: bool) -> bool {
    if ip.is_loopback() {
        return !allow_loopback;
    }
    let s = ip.segments();
    let is_ula = (s[0] & 0xfe00) == 0xfc00;
    let is_link_local = (s[0] & 0xffc0) == 0xfe80;
    let is_site_local = (s[0] & 0xffc0) == 0xfec0;
    let is_6to4 = s[0] == 0x2002;
    let is_teredo = s[0] == 0x2001 && s[1] == 0x0000;
    let is_doc = s[0] == 0x2001 && s[1] == 0x0db8;
    let is_ipv4_mapped =
        s[0] == 0 && s[1] == 0 && s[2] == 0 && s[3] == 0 && s[4] == 0 && s[5] == 0xffff;
    let is_ipv4_compatible =
        s[0] == 0 && s[1] == 0 && s[2] == 0 && s[3] == 0 && s[4] == 0 && s[5] == 0;
    let is_siit = s[0] == 0 && s[1] == 0 && s[2] == 0 && s[3] == 0 && s[4] == 0xffff && s[5] == 0;
    let is_nat64_well_known =
        s[0] == 0x0064 && s[1] == 0xff9b && s[2] == 0 && s[3] == 0 && s[4] == 0 && s[5] == 0;
    let is_nat64_local = s[0] == 0x0064 && s[1] == 0xff9b && s[2] == 0x0001;
    ip.is_unspecified()
        || ip.is_multicast()
        || is_ula
        || is_link_local
        || is_site_local
        || is_6to4
        || is_teredo
        || is_doc
        || is_ipv4_mapped
        || is_ipv4_compatible
        || is_siit
        || is_nat64_well_known
        || is_nat64_local
}

const fn is_forbidden_update_ip(ip: IpAddr, allow_loopback: bool) -> bool {
    match ip {
        IpAddr::V4(v4) => is_forbidden_update_ipv4(v4, allow_loopback),
        IpAddr::V6(v6) => is_forbidden_update_ipv6(v6, allow_loopback),
    }
}

fn is_forbidden_metadata_or_internal_domain(lower_no_dot: &str) -> bool {
    lower_no_dot.is_empty()
        || lower_no_dot == "metadata.google.internal"
        || lower_no_dot == "metadata.goog"
        || lower_no_dot.ends_with(".metadata.goog")
        || lower_no_dot == "instance-data"
        || lower_no_dot.ends_with(".instance-data")
        || lower_no_dot == "instance-data.ec2.internal"
        || lower_no_dot.ends_with(".internal")
        || Path::new(lower_no_dot)
            .extension()
            .is_some_and(|ext| ext.eq_ignore_ascii_case("local"))
}

fn is_airgap_env() -> bool {
    let airgap_stack =
        std::env::var("OVPT_STACK").is_ok_and(|raw| raw.trim().eq_ignore_ascii_case("airgap"));
    let flag_false = |name: &str| {
        std::env::var(name).is_ok_and(|raw| {
            matches!(
                raw.trim().to_ascii_lowercase().as_str(),
                "0" | "false" | "no" | "off"
            )
        })
    };
    airgap_stack || flag_false("AIFM_ALLOW_EXTERNAL") || flag_false("AIFM_EGRESS_CLOUD_ALLOWED")
}

/// Valide l'URL de l'artefact en refusant tout schéma non HTTPS (hors loopback autorisé),
/// les informations d'authentification dans l'autorité, les fragments et les cibles SSRF
/// (IMDS, link-local, loopback hors mode test, RFC 1918, CGNAT, ULA, NAT64, IPv4-mapped).
///
/// # Errors
/// Retourne [`UpdateError::InsecureUrlRejected`] ou [`UpdateError::InvalidManifest`].
pub fn validate_asset_url(
    raw_url: &str,
    allow_insecure_loopback_http: bool,
) -> Result<url::Url, UpdateError> {
    validate_asset_url_for_policy(raw_url, allow_insecure_loopback_http, false)
}

/// Valide l'URL de l'artefact avec prise en compte explicite du mode Airgap (`airgap_enforced`).
/// En mode Airgap, toute URL externe non loopback est refusée fail-closed.
///
/// # Errors
/// Retourne [`UpdateError::InsecureUrlRejected`] ou [`UpdateError::InvalidManifest`].
pub fn validate_asset_url_for_policy(
    raw_url: &str,
    allow_insecure_loopback_http: bool,
    airgap_enforced: bool,
) -> Result<url::Url, UpdateError> {
    let parsed = parse_and_validate_base_url(raw_url)?;
    let Some(host) = parsed.host() else {
        return Err(UpdateError::InsecureUrlRejected(String::from(
            "hôte manquant dans l'URL",
        )));
    };
    let is_loopback = match host {
        url::Host::Domain(domain) => {
            let lower = domain.trim_end_matches('.').to_ascii_lowercase();
            lower == "localhost" || lower.ends_with(".localhost")
        }
        url::Host::Ipv4(ip) => ip.is_loopback(),
        url::Host::Ipv6(ip) => ip.is_loopback(),
    };
    match parsed.scheme() {
        "https" => {}
        "http" if allow_insecure_loopback_http && is_loopback => {}
        _ => return Err(UpdateError::InsecureUrlRejected(raw_url.to_owned())),
    }
    if airgap_enforced && !(allow_insecure_loopback_http && is_loopback) {
        return Err(UpdateError::InsecureUrlRejected(format!(
            "téléchargement externe interdit en mode Airgap : {raw_url}"
        )));
    }
    match host {
        url::Host::Domain(domain) => {
            let lower = domain.trim_end_matches('.').to_ascii_lowercase();
            if is_loopback {
                if !allow_insecure_loopback_http {
                    return Err(UpdateError::InsecureUrlRejected(raw_url.to_owned()));
                }
            } else if is_forbidden_metadata_or_internal_domain(&lower) {
                return Err(UpdateError::InsecureUrlRejected(raw_url.to_owned()));
            }
        }
        url::Host::Ipv4(ip) => {
            if is_forbidden_update_ipv4(ip, allow_insecure_loopback_http) {
                return Err(UpdateError::InsecureUrlRejected(raw_url.to_owned()));
            }
        }
        url::Host::Ipv6(ip) => {
            if is_forbidden_update_ipv6(ip, allow_insecure_loopback_http) {
                return Err(UpdateError::InsecureUrlRejected(raw_url.to_owned()));
            }
        }
    }
    Ok(parsed)
}

#[derive(Debug, Clone, Copy)]
struct UpdateAntiSsrfDnsResolver {
    allow_loopback: bool,
}

impl reqwest::dns::Resolve for UpdateAntiSsrfDnsResolver {
    fn resolve(&self, name: reqwest::dns::Name) -> reqwest::dns::Resolving {
        let allow_loopback = self.allow_loopback;
        let host = name.as_str().to_owned();
        Box::pin(async move {
            let trimmed = host.trim_start_matches('[').trim_end_matches(']');
            let candidates: Vec<SocketAddr> = if let Ok(ip) = trimmed.parse::<IpAddr>() {
                vec![SocketAddr::new(ip, 0)]
            } else {
                tokio::net::lookup_host((trimmed, 0)).await?.collect()
            };
            let allowed: Vec<SocketAddr> = candidates
                .into_iter()
                .filter(|addr| !is_forbidden_update_ip(addr.ip(), allow_loopback))
                .collect();
            if allowed.is_empty() {
                return Err(Box::new(std::io::Error::new(
                    std::io::ErrorKind::PermissionDenied,
                    "résolution DNS de mise à jour refusée par la politique anti-SSRF",
                ))
                    as Box<dyn std::error::Error + Send + Sync>);
            }
            let addrs: reqwest::dns::Addrs = Box::new(allowed.into_iter());
            Ok(addrs)
        })
    }
}

async fn create_staging_file(
    staging_dir: PathBuf,
) -> Result<(tokio::fs::File, tempfile::TempPath), UpdateError> {
    let named = tokio::task::spawn_blocking(move || tempfile::NamedTempFile::new_in(&staging_dir))
        .await
        .map_err(|e| UpdateError::Transport(format!("tâche de staging interrompue : {e}")))?
        .map_err(|source| UpdateError::Io {
            operation: "create_staging_temp",
            source,
        })?;
    let (std_file, temp_path) = named.into_parts();
    Ok((tokio::fs::File::from_std(std_file), temp_path))
}

async fn stream_response_to_staging(
    mut response: reqwest::Response,
    manifest: &ReleaseManifest,
    config: &DownloadConfig,
) -> Result<StagedArtifact, UpdateError> {
    let (mut file, temp_path) = create_staging_file(config.staging_dir.clone()).await?;
    let mut hasher = Sha256::new();
    let mut downloaded: u64 = 0;

    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|e| UpdateError::Transport(e.to_string()))?
    {
        let chunk_len = u64::try_from(chunk.len()).map_err(|_| UpdateError::DownloadTooLarge {
            observed_bytes: u64::MAX,
            max_bytes: config.max_bytes,
        })?;
        downloaded = downloaded
            .checked_add(chunk_len)
            .ok_or(UpdateError::DownloadTooLarge {
                observed_bytes: u64::MAX,
                max_bytes: config.max_bytes,
            })?;
        if downloaded > config.max_bytes {
            return Err(UpdateError::DownloadTooLarge {
                observed_bytes: downloaded,
                max_bytes: config.max_bytes,
            });
        }
        if downloaded > manifest.size_bytes {
            return Err(UpdateError::SizeMismatch {
                expected_bytes: manifest.size_bytes,
                actual_bytes: downloaded,
            });
        }
        hasher.update(&chunk);
        file.write_all(&chunk)
            .await
            .map_err(|source| UpdateError::Io {
                operation: "write_staging_chunk",
                source,
            })?;
    }

    file.flush().await.map_err(|source| UpdateError::Io {
        operation: "flush_staging_file",
        source,
    })?;
    file.sync_all().await.map_err(|source| UpdateError::Io {
        operation: "sync_staging_file",
        source,
    })?;
    drop(file);

    if downloaded != manifest.size_bytes {
        return Err(UpdateError::SizeMismatch {
            expected_bytes: manifest.size_bytes,
            actual_bytes: downloaded,
        });
    }

    let actual_sha256 = hex::encode(hasher.finalize());
    if actual_sha256 != manifest.sha256 {
        return Err(UpdateError::ChecksumMismatch {
            expected_sha256: manifest.sha256.clone(),
            actual_sha256,
        });
    }

    Ok(StagedArtifact::new(temp_path, downloaded, actual_sha256))
}

/// Télécharge l'artefact du manifeste en streaming vers le répertoire de staging et vérifie taille et SHA-256.
///
/// # Errors
/// Retourne [`UpdateError`] en cas d'URL non sûre, dépassement de `max_bytes`, délai dépassé,
/// erreur HTTP/transport, divergence de taille ou divergence SHA-256.
///
/// # Cancellation safety
/// Annuler ou abandonner le `Future` supprime automatiquement le fichier temporaire incomplet via `Drop`
/// sans jamais modifier le binaire cible.
pub async fn download_verified_artifact(
    manifest: &ReleaseManifest,
    config: &DownloadConfig,
) -> Result<StagedArtifact, UpdateError> {
    config.validate()?;
    manifest.validate()?;
    if manifest.size_bytes > config.max_bytes {
        return Err(UpdateError::DownloadTooLarge {
            observed_bytes: manifest.size_bytes,
            max_bytes: config.max_bytes,
        });
    }
    let url = validate_asset_url_for_policy(
        &manifest.asset_url,
        config.allow_insecure_loopback_http,
        is_airgap_env(),
    )?;
    let https_only = url.scheme() == "https";

    let client = reqwest::Client::builder()
        .tls_backend_rustls()
        .https_only(https_only)
        .no_proxy()
        .dns_resolver(Arc::new(UpdateAntiSsrfDnsResolver {
            allow_loopback: config.allow_insecure_loopback_http,
        }))
        .redirect(reqwest::redirect::Policy::none())
        .retry(reqwest::retry::never())
        .connect_timeout(config.connect_timeout)
        .timeout(config.request_timeout)
        .build()
        .map_err(|e| UpdateError::Transport(e.to_string()))?;

    let req_id = generate_update_request_id();
    let response = client
        .get(url)
        .header("x-request-id", req_id)
        .send()
        .await
        .map_err(|e| UpdateError::Transport(e.to_string()))?;

    if !response.status().is_success() {
        return Err(UpdateError::HttpStatus {
            status: response.status().as_u16(),
        });
    }

    if let Some(content_length) = response.content_length() {
        if content_length > config.max_bytes {
            return Err(UpdateError::DownloadTooLarge {
                observed_bytes: content_length,
                max_bytes: config.max_bytes,
            });
        }
        if content_length != manifest.size_bytes {
            return Err(UpdateError::SizeMismatch {
                expected_bytes: manifest.size_bytes,
                actual_bytes: content_length,
            });
        }
    }

    stream_response_to_staging(response, manifest, config).await
}

fn generate_update_request_id() -> String {
    use ring::rand::{SecureRandom as _, SystemRandom};

    let rng = SystemRandom::new();
    let mut buf = [0u8; 16];
    if rng.fill(&mut buf).is_err() {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_or(1_u128, |d| d.as_nanos());
        buf = nanos.to_be_bytes();
    }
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn url_validation_rejects_credentials_and_non_https_schemes() {
        assert!(validate_asset_url("https://releases.ovpt.example/app.bin", false).is_ok());
        assert!(matches!(
            validate_asset_url("https://user:pass@releases.ovpt.example/app.bin", false),
            Err(UpdateError::InsecureUrlRejected(_))
        ));
        assert!(matches!(
            validate_asset_url("file:///tmp/app.bin", true),
            Err(UpdateError::InsecureUrlRejected(_))
        ));
        assert!(matches!(
            validate_asset_url("http://127.0.0.1:8080/app.bin", false),
            Err(UpdateError::InsecureUrlRejected(_))
        ));
        assert!(validate_asset_url("http://127.0.0.1:8080/app.bin", true).is_ok());
        assert!(validate_asset_url("http://[::1]:8080/app.bin", true).is_ok());
    }
}
