// SPDX-License-Identifier: Apache-2.0
//! Synchronisation et lecture confinée des Compétences publiées depuis AIFM (`UX-27`).
//!
//! - Lit les compétences synchronisées depuis `$UNLEASH_SKILLS_DIR` (`manifest.json` +
//!   `<skill_id>/SKILL.md`), avec protection stricte contre toute traversée de chemin (`..`, `/`,
//!   `\`, liens symboliques sortants) et limites de taille bornées.
//! - Pull authentifié depuis `$UNLEASH_AIFM_SKILLS_URL` (`GET /internal/v1/skills/published`,
//!   mTLS optionnel `/run/secrets/mtls`, `If-None-Match` `ETag` `304 Not Modified`, écriture
//!   atomique `tmp` + `sync_all` + `rename`, purge propre des compétences dépubliées).
//! - Expose `GET /api/v1/skills/synced` et `POST /api/v1/skills/sync` dans `unleash-web`, ainsi
//!   qu'une tâche périodique (`60 s`) annulable proprement à l'arrêt du serveur.

use std::collections::{BTreeSet, HashSet};
use std::fmt;
use std::fs::{self, OpenOptions};
use std::io::Write as _;
use std::net::{IpAddr, SocketAddr};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use chrono::Utc;
use reqwest::header::{ACCEPT, AUTHORIZATION, ETAG, HeaderValue, IF_NONE_MATCH};
use reqwest::{Certificate, Client, Identity, StatusCode, Url};
use serde::{Deserialize, Serialize};
use tokio::sync::{Mutex, RwLock, watch};
use unleash_platform::assert_not_under_claude;
use zeroize::Zeroizing;

/// Intervalle par défaut entre deux synchronisations périodiques des compétences AIFM (`60 s`).
pub const DEFAULT_SKILLS_SYNC_INTERVAL: Duration = Duration::from_secs(60);

/// Plafond de lecture de `manifest.json` (`2 MiB`).
const MAX_MANIFEST_BYTES: usize = 2 * 1024 * 1024;

/// Plafond de lecture d'un fichier `SKILL.md` (`256 KiB`).
const MAX_SKILL_MARKDOWN_BYTES: usize = 256 * 1024;

/// Plafond de réponse HTTP pour `GET /internal/v1/skills/published` (`4 MiB`).
const MAX_AIFM_SKILLS_RESPONSE_BYTES: usize = 4 * 1024 * 1024;

/// Nombre maximal de compétences synchronisées retenues.
const MAX_SYNCED_SKILLS: usize = 256;

/// Délai maximal par requête HTTP pull vers AIFM.
const SKILLS_SYNC_HTTP_TIMEOUT: Duration = Duration::from_secs(10);

/// Répertoires mTLS par défaut injectés par `ai-guard`.
const DEFAULT_MTLS_DIRS: &[&str] = &["/run/secrets/mtls", "/run/secrets/guardport"];

/// Compétence synchronisée exposée par `GET /api/v1/skills/synced` et `POST /api/v1/skills/sync`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SyncedSkillEntry {
    /// Identifiant canonique sécurisé (`^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$`).
    pub id: String,
    /// Nom humain de la compétence.
    pub name: String,
    /// Description synthétique.
    #[serde(default)]
    pub description: String,
    /// Version publiée.
    #[serde(default = "default_skill_version")]
    pub version: String,
    /// Mots-clés / déclencheurs d'activation.
    #[serde(default)]
    pub triggers: Vec<String>,
    /// Contenu Markdown de `SKILL.md`.
    #[serde(default)]
    pub markdown: String,
    /// Source de provenance (`aifm_synced`).
    #[serde(default = "default_skill_source")]
    pub source: String,
    /// Horodatage ISO-8601 optionnel de dernière mise à jour.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub updated_at: Option<String>,
}

fn default_skill_version() -> String {
    String::from("1.0.0")
}

fn default_skill_source() -> String {
    String::from("aifm_synced")
}

/// Réponse JSON canonique de `GET /api/v1/skills/synced` et `POST /api/v1/skills/sync` (`UX-27`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SyncedSkillsCatalog {
    /// Compétences synchronisées prêtes à l'emploi.
    pub skills: Vec<SyncedSkillEntry>,
    /// Horodatage UTC ISO-8601 de la dernière synchronisation réussie, si connue.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub synced_at: Option<String>,
    /// Nombre total de compétences disponibles.
    pub count: usize,
    /// Origine de la lecture (`aifm_live`, `pvc_cache`, `pvc_cache_offline_fallback`,
    /// `pvc_write_failed`, `empty`).
    pub source: String,
    /// Répertoire local/PVC des compétences (`$UNLEASH_SKILLS_DIR`), si configuré.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub skills_dir: Option<String>,
    /// URL publique de l'Atelier Compétences AIFM (`https://aifm.<env>/skills`), si configurée.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub aifm_skills_url: Option<String>,
    /// `true` lorsque les compétences sont gouvernées par AIFM / mode confiné entreprise.
    pub enterprise_managed: bool,
}

/// Résumé compact de l'état de synchronisation des compétences (exposé dans `auth/status`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SkillsSyncStatusSummary {
    /// Nombre de compétences actuellement synchronisées.
    pub count: usize,
    /// Horodatage ISO-8601 de la dernière synchronisation.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub synced_at: Option<String>,
    /// URL publique de l'Atelier Compétences AIFM.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub aifm_skills_url: Option<String>,
}

/// Métadonnées stockées sur disque dans `$UNLEASH_SKILLS_DIR/manifest.json`.
#[derive(Debug, Clone, Serialize, Deserialize)]
struct DiskSkillsManifest {
    #[serde(default = "default_manifest_version")]
    schema_version: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    synced_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    etag: Option<String>,
    #[serde(default)]
    skills: Vec<DiskSkillManifestEntry>,
}

const fn default_manifest_version() -> u32 {
    1
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct DiskSkillManifestEntry {
    id: String,
    #[serde(default)]
    name: String,
    #[serde(default)]
    description: String,
    #[serde(default = "default_skill_version")]
    version: String,
    #[serde(default)]
    triggers: Vec<String>,
    #[serde(default = "default_skill_source")]
    source: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    updated_at: Option<String>,
}

/// Configuration de synchronisation des compétences AIFM.
#[derive(Clone)]
pub struct SkillsSyncConfig {
    /// Répertoire PVC/local de stockage des compétences (`UNLEASH_SKILLS_DIR`).
    pub skills_dir: Option<PathBuf>,
    /// URL interne pull AIFM (`UNLEASH_AIFM_SKILLS_URL`, ex. `.../internal/v1/skills/published`).
    pub aifm_skills_internal_url: Option<String>,
    /// URL publique Atelier Compétences AIFM (ex. `https://aifm.<env>/skills`).
    pub aifm_skills_public_url: Option<String>,
    /// Répertoire mTLS optionnel (`tls.crt`, `tls.key`, `ca.crt`).
    pub mtls_dir: Option<PathBuf>,
    /// Certificat CA PEM optionnel.
    pub ca_cert_file: Option<PathBuf>,
    /// Chemin optionnel vers un jeton Bearer projeté relu à chaud.
    pub bearer_token_file: Option<PathBuf>,
    /// `true` lorsque l'espace est géré par l'entreprise (mode confiné ou `UNLEASH_AIFM_SKILLS_URL`).
    pub enterprise_managed: bool,
    /// Intervalle entre deux synchronisations périodiques (défaut `60 s`).
    pub sync_interval: Duration,
}

impl fmt::Debug for SkillsSyncConfig {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("SkillsSyncConfig")
            .field("skills_dir", &self.skills_dir)
            .field(
                "aifm_skills_internal_url_configured",
                &self.aifm_skills_internal_url.is_some(),
            )
            .field("aifm_skills_public_url", &self.aifm_skills_public_url)
            .field("mtls_dir_configured", &self.mtls_dir.is_some())
            .field("ca_cert_configured", &self.ca_cert_file.is_some())
            .field("bearer_token_configured", &self.bearer_token_file.is_some())
            .field("enterprise_managed", &self.enterprise_managed)
            .field("sync_interval", &self.sync_interval)
            .finish()
    }
}

/// Résout le répertoire de compétences selon la priorité canonique (`AUI-3846`, `UX-27`) :
/// 1. surcharge explicite `override_skills_dir` (`ws_opts.skills_dir`),
/// 2. variable d'environnement `UNLEASH_SKILLS_DIR`,
/// 3. dossier dérivé `<workspace_dir>/.unleash/skills` (depuis `override_workspace_dir`, ou
///    `WORKSPACE_DIR` / `UNLEASH_WORKSPACE_DIR`).
#[must_use]
pub fn resolve_skills_dir_from_lookup<F>(
    override_skills_dir: Option<PathBuf>,
    override_workspace_dir: Option<&Path>,
    mut lookup_env: F,
) -> Option<PathBuf>
where
    F: FnMut(&str) -> Option<String>,
{
    let mut read_env_path = |key: &str| -> Option<PathBuf> {
        lookup_env(key)
            .map(|s| s.trim().to_owned())
            .filter(|s| !s.is_empty())
            .map(PathBuf::from)
    };
    override_skills_dir
        .filter(|p| !p.as_os_str().is_empty())
        .or_else(|| read_env_path("UNLEASH_SKILLS_DIR"))
        .or_else(|| {
            override_workspace_dir
                .filter(|p| !p.as_os_str().is_empty())
                .map(|ws| ws.join(".unleash/skills"))
        })
        .or_else(|| {
            read_env_path("WORKSPACE_DIR")
                .or_else(|| read_env_path("UNLEASH_WORKSPACE_DIR"))
                .map(|ws| ws.join(".unleash/skills"))
        })
}

impl SkillsSyncConfig {
    /// Construit la configuration à partir des variables d'environnement et surcharges optionnelles.
    #[must_use]
    pub fn from_env(
        override_skills_dir: Option<PathBuf>,
        override_internal_url: Option<String>,
        override_public_url: Option<String>,
        override_mtls_dir: Option<PathBuf>,
        override_ca_cert_file: Option<PathBuf>,
        is_persistent_confined: bool,
    ) -> Self {
        Self::from_lookup_with_workspace_dir(
            override_skills_dir,
            None,
            override_internal_url,
            override_public_url,
            override_mtls_dir,
            override_ca_cert_file,
            is_persistent_confined,
            |key| std::env::var(key).ok(),
        )
    }

    /// Construit la configuration à partir d'un fournisseur d'environnement injectable, d'une
    /// surcharge explicite `override_skills_dir` et d'un `override_workspace_dir` de repli
    /// (`AUI-3846`, `UX-27`).
    #[must_use]
    #[expect(
        clippy::too_many_arguments,
        reason = "Aligne la résolution injectable de SkillsSyncConfig avec WorkspaceRuntimeOptions (AUI-3846)"
    )]
    pub(crate) fn from_lookup_with_workspace_dir<F>(
        override_skills_dir: Option<PathBuf>,
        override_workspace_dir: Option<&Path>,
        override_internal_url: Option<String>,
        override_public_url: Option<String>,
        override_mtls_dir: Option<PathBuf>,
        override_ca_cert_file: Option<PathBuf>,
        is_persistent_confined: bool,
        lookup_env: F,
    ) -> Self
    where
        F: Fn(&str) -> Option<String>,
    {
        let read_env = |name: &str| -> Option<String> {
            lookup_env(name)
                .map(|s| s.trim().to_owned())
                .filter(|s| !s.is_empty())
        };
        let skills_dir = resolve_skills_dir_from_lookup(
            override_skills_dir,
            override_workspace_dir,
            &lookup_env,
        );
        let has_explicit_override = override_internal_url.is_some();
        let raw_internal_url =
            override_internal_url.or_else(|| read_env("UNLEASH_AIFM_SKILLS_URL"));
        let aifm_skills_public_url = override_public_url
            .and_then(|u| crate::auth::sanitize_scribe_public_url(&u))
            .or_else(|| resolve_public_aifm_skills_url_from_lookup(&lookup_env));
        let mtls_dir = override_mtls_dir
            .or_else(|| read_env("UNLEASH_MTLS_DIR").map(PathBuf::from))
            .or_else(|| {
                DEFAULT_MTLS_DIRS
                    .iter()
                    .map(PathBuf::from)
                    .find(|p| p.is_dir())
            });
        let ca_cert_file = override_ca_cert_file
            .or_else(|| read_env("UNLEASH_CA_CERT_FILE").map(PathBuf::from))
            .or_else(|| {
                mtls_dir
                    .as_ref()
                    .map(|d| d.join("ca.crt"))
                    .filter(|p| p.is_file())
            })
            .or_else(|| {
                let ovtp_ca = PathBuf::from("/etc/ovtp-pki/ca.crt");
                ovtp_ca.is_file().then_some(ovtp_ca)
            });
        let bearer_token_file = read_env("UNLEASH_AIFM_TOKEN_FILE")
            .map(PathBuf::from)
            .or_else(|| {
                let default_tok = PathBuf::from("/var/run/secrets/aifm/token");
                default_tok.is_file().then_some(default_tok)
            });
        let enterprise_managed = is_persistent_confined
            || raw_internal_url.is_some()
            || read_env("UNLEASH_ENTERPRISE_POLICY_LOCKED").is_some_and(|raw| {
                matches!(
                    raw.to_ascii_lowercase().as_str(),
                    "1" | "true" | "yes" | "on"
                )
            });
        // Zero-Secret confined workspace pods do not carry AIFM's control-plane bearer token;
        // avoid firing guaranteed-401 unauthenticated GETs to `/internal/v1/*` and serve from PVC cache.
        let aifm_skills_internal_url = if is_persistent_confined
            && !has_explicit_override
            && bearer_token_file.is_none()
            && raw_internal_url
                .as_deref()
                .is_some_and(|u| u.contains("/internal/v1/"))
        {
            None
        } else {
            raw_internal_url
        };

        Self {
            skills_dir,
            aifm_skills_internal_url,
            aifm_skills_public_url,
            mtls_dir,
            ca_cert_file,
            bearer_token_file,
            enterprise_managed,
            sync_interval: DEFAULT_SKILLS_SYNC_INTERVAL,
        }
    }
}

/// Résout l'URL publique validée de l'Atelier Compétences AIFM depuis l'environnement.
#[must_use]
pub fn resolve_public_aifm_skills_url_from_env() -> Option<String> {
    resolve_public_aifm_skills_url_from_lookup(|key| std::env::var(key).ok())
}

fn resolve_public_aifm_skills_url_from_lookup<F>(lookup_env: F) -> Option<String>
where
    F: Fn(&str) -> Option<String>,
{
    let read_env = |name: &str| -> Option<String> {
        lookup_env(name)
            .map(|s| s.trim().to_owned())
            .filter(|s| !s.is_empty())
    };
    if let Some(explicit) = read_env("UNLEASH_AIFM_SKILLS_PUBLIC_URL") {
        return crate::auth::sanitize_scribe_public_url(&explicit);
    }
    if let Some(base) =
        read_env("UNLEASH_AIFM_PUBLIC_URL").or_else(|| read_env("OVPT_AIFM_PUBLIC_URL"))
    {
        let clean = crate::auth::sanitize_scribe_public_url(&base)?;
        return if clean.ends_with("/skills") {
            Some(clean)
        } else {
            Some(format!("{clean}/skills"))
        };
    }
    read_env("UNLEASH_WEB_PUBLIC_ORIGIN")
        .and_then(|origin| derive_aifm_skills_url_from_web_origin(&origin))
}

/// Dérive dynamiquement l'URL publique de l'Atelier Compétences AIFM (`/skills`) depuis
/// `UNLEASH_WEB_PUBLIC_ORIGIN` (`M322 FB-02`) :
/// - Strictement HTTPS, sans userinfo, ni IP/localhost.
/// - Retire un éventuel préfixe d'atelier `w-<hex>.`.
/// - Mappe `ws-ai-guard.<rest>` → `https://aifm.<rest>/skills` et
///   `ws-ai-guard-<suffix>.<rest>` → `https://aifm-<suffix>.<rest>/skills` (0 fuite Cloud en Airgap).
fn derive_aifm_skills_url_from_web_origin(raw_origin: &str) -> Option<String> {
    let trimmed = raw_origin.trim();
    if trimmed.is_empty() || trimmed.len() > 2_048 || trimmed.bytes().any(|b| b.is_ascii_control())
    {
        return None;
    }
    let parsed = Url::parse(trimmed).ok()?;
    if parsed.scheme() != "https"
        || !parsed.username().is_empty()
        || parsed.password().is_some()
        || parsed.fragment().is_some()
    {
        return None;
    }
    let host = parsed
        .host_str()?
        .trim_end_matches('.')
        .to_ascii_lowercase();
    let bare_host = host.trim_start_matches('[').trim_end_matches(']');
    if bare_host.is_empty()
        || bare_host == "localhost"
        || bare_host.ends_with(".localhost")
        || bare_host.parse::<IpAddr>().is_ok()
    {
        return None;
    }
    let raw_labels: Vec<&str> = bare_host.split('.').filter(|s| !s.is_empty()).collect();
    let labels: &[&str] = if let Some(first) = raw_labels.first()
        && let Some(hex) = first.strip_prefix("w-")
        && !hex.is_empty()
        && hex.bytes().all(|b| b.is_ascii_hexdigit())
    {
        raw_labels.get(1..)?
    } else {
        &raw_labels
    };
    if labels.len() < 3 {
        return None;
    }
    let first = *labels.first()?;
    let second = *labels.get(1)?;
    if second == "standalone" {
        return None;
    }
    let tail = labels.get(1..)?.join(".");
    let aifm_host = if first == "ws-ai-guard" || first == "unleash" {
        format!("aifm.{tail}")
    } else if let Some(suffix) = first
        .strip_prefix("ws-ai-guard-")
        .or_else(|| first.strip_prefix("unleash-"))
    {
        if suffix.is_empty() || suffix == "standalone" {
            return None;
        }
        format!("aifm-{suffix}.{tail}")
    } else {
        return None;
    };
    let port_part = parsed.port().map_or_else(String::new, |p| format!(":{p}"));
    crate::auth::sanitize_scribe_public_url(&format!("https://{aifm_host}{port_part}/skills"))
}

struct SyncStateMeta {
    etag: Option<String>,
    synced_at: Option<String>,
    last_count: usize,
}

/// Service de lecture PVC et de synchronisation pull AIFM des compétences (`UX-27`).
pub struct SkillsSyncService {
    config: SkillsSyncConfig,
    meta: RwLock<SyncStateMeta>,
    sync_lock: Mutex<()>,
}

impl fmt::Debug for SkillsSyncService {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("SkillsSyncService")
            .field("config", &self.config)
            .finish_non_exhaustive()
    }
}

impl SkillsSyncService {
    /// Initialise le service de synchronisation des compétences.
    #[must_use]
    pub fn new(config: SkillsSyncConfig) -> Self {
        Self {
            config,
            meta: RwLock::new(SyncStateMeta {
                etag: None,
                synced_at: None,
                last_count: 0,
            }),
            sync_lock: Mutex::new(()),
        }
    }

    /// Indique si une URL pull AIFM est configurée pour la synchronisation périodique.
    #[must_use]
    pub fn has_upstream(&self) -> bool {
        self.config.aifm_skills_internal_url.is_some()
    }

    /// Intervalle configuré entre deux pulls périodiques.
    #[must_use]
    pub const fn sync_interval(&self) -> Duration {
        self.config.sync_interval
    }

    /// Répertoire de compétences configuré, si présent.
    #[must_use]
    pub fn skills_dir(&self) -> Option<&Path> {
        self.config.skills_dir.as_deref()
    }

    /// URL publique de l'Atelier Compétences AIFM, si configurée.
    #[must_use]
    pub fn aifm_skills_public_url(&self) -> Option<&str> {
        self.config.aifm_skills_public_url.as_deref()
    }

    /// Retourne un résumé synchrone léger pour `GET /api/v1/auth/status`.
    #[must_use]
    pub fn cached_summary(&self) -> SkillsSyncStatusSummary {
        let (count, synced_at) = self
            .meta
            .try_read()
            .map_or((0, None), |g| (g.last_count, g.synced_at.clone()));
        SkillsSyncStatusSummary {
            count,
            synced_at,
            aifm_skills_url: self.config.aifm_skills_public_url.clone(),
        }
    }

    /// Lit le catalogue synchronisé présent dans `$UNLEASH_SKILLS_DIR` (`GET /api/v1/skills/synced`).
    pub async fn read_synced_catalog(&self) -> SyncedSkillsCatalog {
        let skills_dir = self.config.skills_dir.clone();
        let public_url = self.config.aifm_skills_public_url.clone();
        let enterprise_managed = self.config.enterprise_managed;

        let Some(dir) = skills_dir else {
            return SyncedSkillsCatalog {
                skills: Vec::new(),
                synced_at: None,
                count: 0,
                source: String::from("empty"),
                skills_dir: None,
                aifm_skills_url: public_url,
                enterprise_managed,
            };
        };
        let dir_display = dir.display().to_string();
        let read_res = tokio::task::spawn_blocking(move || read_skills_from_dir(&dir)).await;
        match read_res {
            Ok(Ok((skills, disk_synced_at, disk_etag))) => {
                let count = skills.len();
                let effective_synced_at = {
                    let mut guard = self.meta.write().await;
                    guard.last_count = count;
                    if guard.etag.is_none() && disk_etag.is_some() {
                        guard.etag = disk_etag;
                    }
                    if disk_synced_at.is_some() {
                        guard.synced_at.clone_from(&disk_synced_at);
                    }
                    guard.synced_at.clone()
                };
                let source = if count == 0 { "empty" } else { "pvc_cache" };
                SyncedSkillsCatalog {
                    skills,
                    synced_at: effective_synced_at,
                    count,
                    source: String::from(source),
                    skills_dir: Some(dir_display),
                    aifm_skills_url: public_url,
                    enterprise_managed,
                }
            }
            Ok(Err(reason)) => {
                tracing::warn!(
                    error_code = "SKILLS_DIR_READ_FAILED",
                    reason = %reason,
                    "Lecture confinée du répertoire de compétences impossible"
                );
                SyncedSkillsCatalog {
                    skills: Vec::new(),
                    synced_at: None,
                    count: 0,
                    source: String::from("empty"),
                    skills_dir: Some(dir_display),
                    aifm_skills_url: public_url,
                    enterprise_managed,
                }
            }
            Err(_) => SyncedSkillsCatalog {
                skills: Vec::new(),
                synced_at: None,
                count: 0,
                source: String::from("empty"),
                skills_dir: Some(dir_display),
                aifm_skills_url: public_url,
                enterprise_managed,
            },
        }
    }

    /// Déclenche une synchronisation pull immédiate depuis `UNLEASH_AIFM_SKILLS_URL`
    /// (`POST /api/v1/skills/sync`), avec écriture atomique sur PVC, purge des compétences
    /// dépubliées et repli gracieux hors-ligne sur le cache PVC existant.
    pub async fn sync_now(&self) -> SyncedSkillsCatalog {
        let _guard = self.sync_lock.lock().await;
        let Some(ref raw_url) = self.config.aifm_skills_internal_url else {
            return self.read_synced_catalog().await;
        };

        let current_etag = {
            let g = self.meta.read().await;
            g.etag.clone()
        };

        match self.pull_from_aifm(raw_url, current_etag.as_deref()).await {
            Ok(PullOutcome::NotModified { new_etag }) => {
                let now_iso = Utc::now().format("%Y-%m-%dT%H:%M:%SZ").to_string();
                {
                    let mut g = self.meta.write().await;
                    if let Some(et) = new_etag {
                        g.etag = Some(et);
                    }
                    g.synced_at = Some(now_iso.clone());
                }
                let mut catalog = self.read_synced_catalog().await;
                catalog.synced_at = Some(now_iso);
                catalog.source = String::from("aifm_live");
                catalog
            }
            Ok(PullOutcome::Updated { skills, etag }) => {
                let now_iso = Utc::now().format("%Y-%m-%dT%H:%M:%SZ").to_string();
                if let Some(dir) = self.config.skills_dir.clone() {
                    let skills_to_write = skills.clone();
                    let synced_at_for_disk = now_iso.clone();
                    let etag_for_disk = etag.clone();
                    let write_res = tokio::task::spawn_blocking(move || {
                        write_skills_atomically_and_purge(
                            &dir,
                            &skills_to_write,
                            &synced_at_for_disk,
                            etag_for_disk.as_deref(),
                        )
                    })
                    .await;
                    let write_err = match write_res {
                        Ok(Ok(())) => None,
                        Ok(Err(err)) => Some(err),
                        Err(_) => Some(String::from(
                            "tâche d'écriture PVC des compétences interrompue",
                        )),
                    };
                    if let Some(err) = write_err {
                        tracing::warn!(
                            error_code = "SKILLS_PVC_WRITE_FAILED",
                            reason = %err,
                            "Écriture atomique des compétences synchronisées sur PVC en échec"
                        );
                        let mut confirmed = self.read_synced_catalog().await;
                        confirmed.source = String::from("pvc_write_failed");
                        return confirmed;
                    }
                }
                let count = skills.len();
                {
                    let mut g = self.meta.write().await;
                    g.etag = etag;
                    g.synced_at = Some(now_iso.clone());
                    g.last_count = count;
                }
                SyncedSkillsCatalog {
                    skills,
                    synced_at: Some(now_iso),
                    count,
                    source: String::from("aifm_live"),
                    skills_dir: self
                        .config
                        .skills_dir
                        .as_ref()
                        .map(|p| p.display().to_string()),
                    aifm_skills_url: self.config.aifm_skills_public_url.clone(),
                    enterprise_managed: self.config.enterprise_managed,
                }
            }
            Err(reason) => {
                tracing::warn!(
                    error_code = "SKILLS_SYNC_OFFLINE_FALLBACK",
                    reason = %reason,
                    "Synchronisation AIFM compétences indisponible ; repli gracieux sur le cache PVC"
                );
                let mut cached = self.read_synced_catalog().await;
                cached.source = if cached.count > 0 {
                    String::from("pvc_cache_offline_fallback")
                } else {
                    String::from("empty")
                };
                cached
            }
        }
    }

    async fn pull_from_aifm(
        &self,
        raw_url: &str,
        if_none_match: Option<&str>,
    ) -> Result<PullOutcome, String> {
        let target = validate_aifm_skills_url(raw_url)?;
        let mtls_dir = self.config.mtls_dir.clone();
        let ca_cert_file = self.config.ca_cert_file.clone();
        let bearer_token_file = self.config.bearer_token_file.clone();
        let (ca_pem, identity_pem, bearer_token) = tokio::task::spawn_blocking(move || {
            load_optional_tls_and_token(
                mtls_dir.as_deref(),
                ca_cert_file.as_deref(),
                bearer_token_file.as_deref(),
            )
        })
        .await
        .map_err(|_| String::from("tâche chargement TLS compétences interrompue"))??;

        let is_https = target.scheme() == "https";
        let mut builder = Client::builder()
            .tls_backend_rustls()
            .https_only(is_https)
            .min_tls_version(reqwest::tls::Version::TLS_1_2)
            .redirect(reqwest::redirect::Policy::none())
            .no_proxy()
            .retry(reqwest::retry::never())
            .dns_resolver(Arc::new(SkillsDnsResolver))
            .connect_timeout(Duration::from_secs(3))
            .read_timeout(SKILLS_SYNC_HTTP_TIMEOUT)
            .timeout(SKILLS_SYNC_HTTP_TIMEOUT);
        if let Some(ca_bytes) = ca_pem {
            let certs = Certificate::from_pem_bundle(&ca_bytes)
                .map_err(|_| String::from("bundle CA PEM compétences invalide"))?;
            if !certs.is_empty() {
                builder = builder.tls_certs_only(certs);
            }
        }
        if let Some(id_bytes) = identity_pem {
            let identity = Identity::from_pem(&id_bytes)
                .map_err(|_| String::from("identité cliente mTLS compétences invalide"))?;
            builder = builder.identity(identity);
        }
        let client = builder
            .build()
            .map_err(|_| String::from("construction du client HTTP compétences impossible"))?;

        let mut req_builder = crate::problem::attach_outbound_trace_headers(
            client.get(target).header(ACCEPT, "application/json"),
        );
        if let Some(etag) = if_none_match
            && let Ok(val) = HeaderValue::from_str(etag)
        {
            req_builder = req_builder.header(IF_NONE_MATCH, val);
        }
        if let Some(token) = bearer_token {
            let raw_hdr = Zeroizing::new(format!("Bearer {}", token.as_str()));
            let mut hdr = HeaderValue::from_str(raw_hdr.as_str())
                .map_err(|_| String::from("en-tête Authorization compétences invalide"))?;
            hdr.set_sensitive(true);
            req_builder = req_builder.header(AUTHORIZATION, hdr);
        }

        let mut response = req_builder
            .send()
            .await
            .map_err(|_| String::from("connexion à l'endpoint compétences AIFM échouée"))?;
        let status = response.status();
        let resp_etag = response
            .headers()
            .get(ETAG)
            .and_then(|v| v.to_str().ok())
            .map(str::trim)
            .filter(|s| !s.is_empty() && s.len() <= 256 && !s.chars().any(char::is_control))
            .map(str::to_owned);

        if status == StatusCode::NOT_MODIFIED {
            return Ok(PullOutcome::NotModified {
                new_etag: resp_etag,
            });
        }
        if status.is_redirection() {
            return Err(format!("redirection HTTP {} refusée", status.as_u16()));
        }
        if status != StatusCode::OK {
            return Err(format!("statut HTTP AIFM inattendu {}", status.as_u16()));
        }

        let raw = read_bounded_bytes(&mut response, MAX_AIFM_SKILLS_RESPONSE_BYTES).await?;
        let skills = parse_published_skills_payload(&raw)?;
        Ok(PullOutcome::Updated {
            skills,
            etag: resp_etag,
        })
    }
}

enum PullOutcome {
    NotModified {
        new_etag: Option<String>,
    },
    Updated {
        skills: Vec<SyncedSkillEntry>,
        etag: Option<String>,
    },
}

/// Lance la tâche de synchronisation périodique (boot + toutes les `60 s`), annulable proprement
/// via `shutdown_rx`.
pub(crate) fn spawn_periodic_skills_sync_task(
    service: Arc<SkillsSyncService>,
    mut shutdown_rx: watch::Receiver<bool>,
) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        if !service.has_upstream() {
            // Hydrate le compteur initial depuis le cache PVC sans trafic réseau.
            let _ = service.read_synced_catalog().await;
            return;
        }
        // Synchronisation initiale au démarrage.
        let _ = service.sync_now().await;

        let mut tick = tokio::time::interval(service.sync_interval().max(Duration::from_secs(5)));
        tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        tick.tick().await; // consomme le tick immédiat déjà exécuté au boot
        loop {
            tokio::select! {
                biased;
                changed = shutdown_rx.changed() => {
                    if changed.is_err() || *shutdown_rx.borrow() {
                        break;
                    }
                }
                _ = tick.tick() => {
                    let _ = service.sync_now().await;
                }
            }
        }
    })
}

/// Valide strictement un identifiant de compétence contre toute traversée de chemin (`UX-27`).
///
/// N'accepte que `^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$` sans `..`, `/`, `\` ni `\0`.
#[must_use]
pub fn is_valid_skill_id(raw: &str) -> bool {
    if raw.is_empty() || raw.len() > 128 || raw.contains("..") {
        return false;
    }
    let mut bytes = raw.bytes();
    let Some(first) = bytes.next() else {
        return false;
    };
    first.is_ascii_alphanumeric()
        && bytes.all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
}

/// Valide l'URL interne pull AIFM (HTTPS strict hors loopback, anti-SSRF).
///
/// # Errors
/// Retourne une description non secrète si l'URL enfreint la politique de sécurité.
pub fn validate_aifm_skills_url(raw: &str) -> Result<Url, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 2_048 || trimmed.bytes().any(|b| b.is_ascii_control())
    {
        return Err(String::from("UNLEASH_AIFM_SKILLS_URL vide ou invalide"));
    }
    let url = Url::parse(trimmed).map_err(|_| String::from("syntaxe URL AIFM skills invalide"))?;
    if url.cannot_be_a_base()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.fragment().is_some()
    {
        return Err(String::from(
            "URL AIFM skills : userinfo et fragment interdits",
        ));
    }
    let Some(host) = url.host_str() else {
        return Err(String::from("hôte absent dans UNLEASH_AIFM_SKILLS_URL"));
    };
    let bare_host = host.trim_start_matches('[').trim_end_matches(']');
    let is_loopback = bare_host.eq_ignore_ascii_case("localhost")
        || bare_host
            .parse::<IpAddr>()
            .is_ok_and(|ip| ip.to_canonical().is_loopback());
    let scheme_ok = url.scheme() == "https" || (url.scheme() == "http" && is_loopback);
    if !scheme_ok {
        return Err(String::from(
            "UNLEASH_AIFM_SKILLS_URL : HTTPS obligatoire hors loopback",
        ));
    }
    if let Ok(ip) = bare_host.parse::<IpAddr>()
        && unleash_protocol::is_forbidden_remote_ip(ip)
    {
        return Err(String::from(
            "UNLEASH_AIFM_SKILLS_URL : adresse IP SSRF/IMDS/link-local interdite",
        ));
    }
    Ok(url)
}

fn parse_published_skill_entry(
    obj: &serde_json::Map<String, serde_json::Value>,
) -> Result<Option<SyncedSkillEntry>, String> {
    let Some(id_raw) = obj
        .get("id")
        .or_else(|| obj.get("skill_id"))
        .and_then(serde_json::Value::as_str)
        .map(str::trim)
    else {
        return Ok(None);
    };
    if !is_valid_skill_id(id_raw) {
        return Err(format!(
            "identifiant de compétence invalide ou tentative de traversée rejetée : `{id_raw}`"
        ));
    }
    let name = obj
        .get("name")
        .or_else(|| obj.get("title"))
        .and_then(serde_json::Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty() && s.len() <= 160 && !s.chars().any(char::is_control))
        .unwrap_or(id_raw)
        .to_owned();
    let description = obj
        .get("description")
        .and_then(serde_json::Value::as_str)
        .map(str::trim)
        .filter(|s| s.len() <= 2_048)
        .unwrap_or("")
        .to_owned();
    let version = obj
        .get("version")
        .and_then(serde_json::Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty() && s.len() <= 64 && !s.chars().any(char::is_control))
        .unwrap_or("1.0.0")
        .to_owned();
    let triggers = obj
        .get("triggers")
        .and_then(serde_json::Value::as_array)
        .map(|arr| {
            arr.iter()
                .take(32)
                .filter_map(serde_json::Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty() && s.len() <= 128 && !s.chars().any(char::is_control))
                .map(str::to_owned)
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();
    let markdown = obj
        .get("markdown")
        .or_else(|| obj.get("content"))
        .or_else(|| obj.get("skill_md"))
        .and_then(serde_json::Value::as_str)
        .unwrap_or("")
        .to_owned();
    if markdown.len() > MAX_SKILL_MARKDOWN_BYTES {
        return Err(format!(
            "SKILL.md trop volumineux pour `{id_raw}` (> {MAX_SKILL_MARKDOWN_BYTES} octets)"
        ));
    }
    let updated_at = obj
        .get("updated_at")
        .or_else(|| obj.get("published_at"))
        .and_then(serde_json::Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty() && s.len() <= 64 && !s.chars().any(char::is_control))
        .map(str::to_owned);
    Ok(Some(SyncedSkillEntry {
        id: id_raw.to_owned(),
        name,
        description,
        version,
        triggers,
        markdown,
        source: String::from("aifm_synced"),
        updated_at,
    }))
}

/// Parse la réponse JSON de `GET /internal/v1/skills/published` (`{ "skills": [...] }`,
/// `{ "items": [...] }` ou tableau racine) en validant strictement chaque `skill_id`.
///
/// # Errors
/// Retourne une erreur si le JSON est invalide ou si un `skill_id` tente une traversée de chemin.
pub fn parse_published_skills_payload(raw: &[u8]) -> Result<Vec<SyncedSkillEntry>, String> {
    if raw.len() > MAX_AIFM_SKILLS_RESPONSE_BYTES {
        return Err(String::from("réponse compétences AIFM trop volumineuse"));
    }
    let doc: serde_json::Value =
        serde_json::from_slice(raw).map_err(|_| String::from("JSON compétences AIFM invalide"))?;
    let items = match &doc {
        serde_json::Value::Array(arr) => arr,
        serde_json::Value::Object(map) => map
            .get("skills")
            .or_else(|| map.get("items"))
            .and_then(serde_json::Value::as_array)
            .ok_or_else(|| {
                String::from("payload compétences AIFM sans tableau `skills`/`items`")
            })?,
        _ => return Err(String::from("racine JSON compétences AIFM invalide")),
    };

    let mut out = Vec::new();
    let mut seen = HashSet::new();
    for item in items.iter().take(MAX_SYNCED_SKILLS) {
        let Some(obj) = item.as_object() else {
            continue;
        };
        let Some(entry) = parse_published_skill_entry(obj)? else {
            continue;
        };
        if seen.insert(entry.id.clone()) {
            out.push(entry);
        }
    }
    Ok(out)
}

fn scan_skills_without_manifest(canonical_root: &Path) -> Result<Vec<SyncedSkillEntry>, String> {
    let mut out = Vec::new();
    let entries = fs::read_dir(canonical_root)
        .map_err(|_| String::from("lecture du répertoire compétences impossible"))?;
    for entry in entries.flatten().take(MAX_SYNCED_SKILLS) {
        let Ok(ft) = entry.file_type() else {
            continue;
        };
        if !ft.is_dir() || ft.is_symlink() {
            continue;
        }
        let Some(id) = entry.file_name().to_str().map(str::to_owned) else {
            continue;
        };
        if !is_valid_skill_id(&id) {
            continue;
        }
        let skill_md_path = entry.path().join("SKILL.md");
        if !skill_md_path.exists() {
            continue;
        }
        let Ok(bytes) =
            read_confined_file(canonical_root, &skill_md_path, MAX_SKILL_MARKDOWN_BYTES)
        else {
            continue;
        };
        let Ok(markdown) = String::from_utf8(bytes) else {
            continue;
        };
        out.push(SyncedSkillEntry {
            name: id.clone(),
            id,
            description: String::new(),
            version: default_skill_version(),
            triggers: Vec::new(),
            markdown,
            source: default_skill_source(),
            updated_at: None,
        });
    }
    out.sort_by(|a, b| a.id.cmp(&b.id));
    Ok(out)
}

/// Lit en mode confiné `$UNLEASH_SKILLS_DIR/manifest.json` et `<skill_id>/SKILL.md` (`UX-27`).
///
/// Rejette tout lien symbolique sortant, toute traversée `..`, et applique les plafonds de taille.
///
/// # Errors
/// Retourne une description non secrète si le répertoire viole `.claude/` ou la containment.
pub fn read_skills_from_dir(
    skills_dir: &Path,
) -> Result<(Vec<SyncedSkillEntry>, Option<String>, Option<String>), String> {
    assert_not_under_claude(skills_dir)
        .map_err(|_| String::from("répertoire compétences sous .claude/ interdit"))?;
    if !skills_dir.exists() {
        return Ok((Vec::new(), None, None));
    }
    let root_meta = fs::symlink_metadata(skills_dir)
        .map_err(|_| String::from("métadonnées répertoire compétences illisibles"))?;
    if root_meta.file_type().is_symlink() || !root_meta.is_dir() {
        return Err(String::from(
            "UNLEASH_SKILLS_DIR doit être un répertoire réel (non symlink)",
        ));
    }
    let canonical_root = fs::canonicalize(skills_dir)
        .map_err(|_| String::from("canonicalisation de UNLEASH_SKILLS_DIR impossible"))?;
    assert_not_under_claude(&canonical_root)
        .map_err(|_| String::from("répertoire compétences canonique sous .claude/ interdit"))?;

    let manifest_path = canonical_root.join("manifest.json");
    if manifest_path.exists() {
        let raw = read_confined_file(&canonical_root, &manifest_path, MAX_MANIFEST_BYTES)?;
        let manifest: DiskSkillsManifest = serde_json::from_slice(&raw)
            .map_err(|_| String::from("manifest.json des compétences malformé"))?;
        let mut out = Vec::new();
        let mut seen = HashSet::new();
        for entry in manifest.skills.into_iter().take(MAX_SYNCED_SKILLS) {
            if !is_valid_skill_id(&entry.id) {
                return Err(format!(
                    "traversée ou skill_id interdit dans manifest.json : `{}`",
                    entry.id
                ));
            }
            if !seen.insert(entry.id.clone()) {
                continue;
            }
            let entry_dir = canonical_root.join(&entry.id);
            let skill_md_path = entry_dir.join("SKILL.md");
            let markdown = if skill_md_path.exists() {
                let bytes =
                    read_confined_file(&canonical_root, &skill_md_path, MAX_SKILL_MARKDOWN_BYTES)?;
                String::from_utf8(bytes)
                    .map_err(|_| format!("SKILL.md non UTF-8 pour `{}`", entry.id))?
            } else {
                String::new()
            };
            out.push(SyncedSkillEntry {
                name: if entry.name.trim().is_empty() {
                    entry.id.clone()
                } else {
                    entry.name
                },
                id: entry.id,
                description: entry.description,
                version: entry.version,
                triggers: entry.triggers,
                markdown,
                source: entry.source,
                updated_at: entry.updated_at,
            });
        }
        return Ok((out, manifest.synced_at, manifest.etag));
    }

    Ok((scan_skills_without_manifest(&canonical_root)?, None, None))
}

/// Écrit atomiquement `<skill_id>/SKILL.md` et `manifest.json` (`tmp` + `sync_all` + `rename`)
/// puis purge les sous-répertoires de compétences dépubliées (`UX-27`).
///
/// # Errors
/// Retourne une erreur en cas de violation de chemin ou d'échec I/O.
pub fn write_skills_atomically_and_purge(
    skills_dir: &Path,
    skills: &[SyncedSkillEntry],
    synced_at: &str,
    etag: Option<&str>,
) -> Result<(), String> {
    assert_not_under_claude(skills_dir)
        .map_err(|_| String::from("écriture compétences sous .claude/ interdite"))?;
    fs::create_dir_all(skills_dir)
        .map_err(|err| format!("création répertoire compétences impossible : {err}"))?;
    let canonical_root = fs::canonicalize(skills_dir)
        .map_err(|err| format!("canonicalisation répertoire compétences impossible : {err}"))?;
    assert_not_under_claude(&canonical_root)
        .map_err(|_| String::from("écriture compétences canonique sous .claude/ interdite"))?;

    let mut active_ids = BTreeSet::new();
    let mut manifest_entries = Vec::with_capacity(skills.len());

    for skill in skills.iter().take(MAX_SYNCED_SKILLS) {
        if !is_valid_skill_id(&skill.id) {
            return Err(format!(
                "refus d'écriture : skill_id invalide `{}`",
                skill.id
            ));
        }
        if skill.markdown.len() > MAX_SKILL_MARKDOWN_BYTES {
            return Err(format!(
                "refus d'écriture : SKILL.md dépasse {MAX_SKILL_MARKDOWN_BYTES} octets pour `{}`",
                skill.id
            ));
        }
        active_ids.insert(skill.id.clone());
        let target_dir = canonical_root.join(&skill.id);
        if let Ok(meta) = fs::symlink_metadata(&target_dir)
            && meta.file_type().is_symlink()
        {
            return Err(format!(
                "refus d'écriture sur lien symbolique `{}`",
                skill.id
            ));
        }
        fs::create_dir_all(&target_dir)
            .map_err(|err| format!("création sous-dossier compétence échouée : {err}"))?;
        let canonical_skill_dir = fs::canonicalize(&target_dir)
            .map_err(|err| format!("canonicalisation sous-dossier compétence échouée : {err}"))?;
        if !canonical_skill_dir.starts_with(&canonical_root) {
            return Err(String::from("évasion hors UNLEASH_SKILLS_DIR refusée"));
        }
        let skill_md_target = canonical_skill_dir.join("SKILL.md");
        atomic_write_file(&skill_md_target, skill.markdown.as_bytes())?;

        manifest_entries.push(DiskSkillManifestEntry {
            id: skill.id.clone(),
            name: skill.name.clone(),
            description: skill.description.clone(),
            version: skill.version.clone(),
            triggers: skill.triggers.clone(),
            source: skill.source.clone(),
            updated_at: skill.updated_at.clone(),
        });
    }

    let manifest = DiskSkillsManifest {
        schema_version: 1,
        synced_at: Some(synced_at.to_owned()),
        etag: etag.map(str::to_owned),
        skills: manifest_entries,
    };
    let manifest_bytes = serde_json::to_vec_pretty(&manifest)
        .map_err(|_| String::from("sérialisation manifest.json impossible"))?;
    atomic_write_file(&canonical_root.join("manifest.json"), &manifest_bytes)?;

    // Purge des compétences dépubliées : ne retire que les répertoires directs valides absents du manifest.
    if let Ok(entries) = fs::read_dir(&canonical_root) {
        for entry in entries.flatten() {
            let Ok(ft) = entry.file_type() else {
                continue;
            };
            if !ft.is_dir() || ft.is_symlink() {
                continue;
            }
            let Some(name) = entry.file_name().to_str().map(str::to_owned) else {
                continue;
            };
            if !is_valid_skill_id(&name) || active_ids.contains(&name) {
                continue;
            }
            let candidate = entry.path();
            if let Ok(canon) = fs::canonicalize(&candidate)
                && canon.starts_with(&canonical_root)
                && canon != canonical_root
            {
                let _ = fs::remove_dir_all(&canon);
            }
        }
    }

    Ok(())
}

fn read_confined_file(
    canonical_root: &Path,
    target: &Path,
    max_bytes: usize,
) -> Result<Vec<u8>, String> {
    let lmeta =
        fs::symlink_metadata(target).map_err(|_| String::from("fichier compétence introuvable"))?;
    if lmeta.file_type().is_symlink() || !lmeta.is_file() {
        return Err(String::from(
            "lien symbolique ou entrée non-fichier interdite dans UNLEASH_SKILLS_DIR",
        ));
    }
    let canonical = fs::canonicalize(target)
        .map_err(|_| String::from("canonicalisation fichier compétence impossible"))?;
    if !canonical.starts_with(canonical_root) {
        return Err(String::from("accès hors UNLEASH_SKILLS_DIR refusé"));
    }
    let size = usize::try_from(lmeta.len()).unwrap_or(usize::MAX);
    if size > max_bytes {
        return Err(format!("fichier compétence supérieur à {max_bytes} octets"));
    }
    fs::read(&canonical).map_err(|_| String::from("lecture fichier compétence impossible"))
}

fn atomic_write_file(target: &Path, bytes: &[u8]) -> Result<(), String> {
    let parent = target
        .parent()
        .ok_or_else(|| String::from("chemin cible sans parent"))?;
    let tmp_name = format!(
        ".tmp-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    );
    let tmp_path = parent.join(tmp_name);

    let mut opts = OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt as _;
        opts.mode(0o640);
    }
    let write_res = (|| -> Result<(), std::io::Error> {
        let mut f = opts.open(&tmp_path)?;
        f.write_all(bytes)?;
        f.sync_all()?;
        drop(f);
        fs::rename(&tmp_path, target)?;
        Ok(())
    })();
    if let Err(err) = write_res {
        let _ = fs::remove_file(&tmp_path);
        return Err(format!("écriture atomique échouée : {err}"));
    }
    Ok(())
}

type OptionalSkillsTlsAndToken = (
    Option<Vec<u8>>,
    Option<Zeroizing<Vec<u8>>>,
    Option<Zeroizing<String>>,
);

fn load_optional_tls_and_token(
    mtls_dir: Option<&Path>,
    ca_cert_file: Option<&Path>,
    bearer_token_file: Option<&Path>,
) -> Result<OptionalSkillsTlsAndToken, String> {
    let ca_pem = match ca_cert_file {
        Some(path) if path.is_file() => Some(
            fs::read(path).map_err(|_| String::from("lecture du certificat CA PEM impossible"))?,
        ),
        _ => None,
    };
    let identity_pem = if let Some(dir) = mtls_dir {
        let cert_path = dir.join("tls.crt");
        let key_path = dir.join("tls.key");
        if cert_path.is_file() && key_path.is_file() {
            let mut combined = Zeroizing::new(
                fs::read(&cert_path)
                    .map_err(|_| String::from("lecture certificat mTLS impossible"))?,
            );
            if !combined.ends_with(b"\n") {
                combined.push(b'\n');
            }
            let key_bytes = Zeroizing::new(
                fs::read(&key_path)
                    .map_err(|_| String::from("lecture clé privée mTLS impossible"))?,
            );
            combined.extend_from_slice(&key_bytes);
            Some(combined)
        } else {
            None
        }
    } else {
        None
    };
    let bearer_token = match bearer_token_file {
        Some(path) if path.is_file() => {
            let raw = Zeroizing::new(
                fs::read_to_string(path)
                    .map_err(|_| String::from("lecture du jeton Bearer projeté impossible"))?,
            );
            let trimmed = raw.trim();
            if trimmed.is_empty() || trimmed.bytes().any(|b| b.is_ascii_control()) {
                None
            } else {
                Some(Zeroizing::new(trimmed.to_owned()))
            }
        }
        _ => None,
    };
    Ok((ca_pem, identity_pem, bearer_token))
}

async fn read_bounded_bytes(
    response: &mut reqwest::Response,
    max_bytes: usize,
) -> Result<Vec<u8>, String> {
    let max_u64 = u64::try_from(max_bytes).unwrap_or(u64::MAX);
    if response
        .content_length()
        .is_some_and(|declared| declared > max_u64)
    {
        return Err(format!("Content-Length supérieur à {max_bytes} octets"));
    }
    let mut out = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|_| String::from("lecture corps HTTP compétences interrompue"))?
    {
        if out.len().saturating_add(chunk.len()) > max_bytes {
            return Err(format!(
                "corps HTTP compétences supérieur à {max_bytes} octets"
            ));
        }
        out.extend_from_slice(&chunk);
    }
    Ok(out)
}

#[derive(Debug, Clone, Copy)]
struct SkillsDnsResolver;

impl reqwest::dns::Resolve for SkillsDnsResolver {
    fn resolve(&self, name: reqwest::dns::Name) -> reqwest::dns::Resolving {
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
                .filter(|addr| !unleash_protocol::is_forbidden_remote_ip(addr.ip()))
                .collect();
            if allowed.is_empty() {
                return Err(Box::new(std::io::Error::new(
                    std::io::ErrorKind::PermissionDenied,
                    "AIFM skills endpoint resolved to a forbidden SSRF/IMDS/link-local IP",
                ))
                    as Box<dyn std::error::Error + Send + Sync>);
            }
            let addrs: reqwest::dns::Addrs = Box::new(allowed.into_iter());
            Ok(addrs)
        })
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use super::*;

    #[test]
    fn ux27_skill_id_and_dir_read_reject_path_traversal_and_symlinks() {
        for good in ["compta-tva", "audit_v1.2", "Skill-42"] {
            assert!(is_valid_skill_id(good), "expected valid skill id {good}");
        }
        for evil in [
            "",
            "..",
            "../etc",
            "foo/../bar",
            "foo/bar",
            "foo\\bar",
            ".hidden",
            "bad\0id",
        ] {
            assert!(
                !is_valid_skill_id(evil),
                "must reject evil skill id {evil:?}"
            );
        }

        let tmp = tempfile::tempdir().unwrap();
        let skills_dir = tmp.path().join("skills");
        fs::create_dir_all(&skills_dir).unwrap();

        // Manifeste piégé par traversée `../secret` -> rejeté fail-closed.
        fs::write(
            skills_dir.join("manifest.json"),
            r#"{"schema_version":1,"skills":[{"id":"../etc","name":"Evil"}]}"#,
        )
        .unwrap();
        assert!(read_skills_from_dir(&skills_dir).is_err());

        // Symlink sortant sur SKILL.md -> rejeté fail-closed.
        let secret_file = tmp.path().join("outside-secret.txt");
        fs::write(&secret_file, "TOP_SECRET").unwrap();
        fs::create_dir_all(skills_dir.join("legit-skill")).unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(&secret_file, skills_dir.join("legit-skill/SKILL.md")).unwrap();
        fs::write(
            skills_dir.join("manifest.json"),
            r#"{"schema_version":1,"skills":[{"id":"legit-skill","name":"Legit"}]}"#,
        )
        .unwrap();
        #[cfg(unix)]
        assert!(read_skills_from_dir(&skills_dir).is_err());
    }

    #[test]
    fn ux27_atomic_write_and_purge_unpublished_skills() {
        let tmp = tempfile::tempdir().unwrap();
        let skills_dir = tmp.path().join("skills");
        let s1 = SyncedSkillEntry {
            id: String::from("compta-bilan"),
            name: String::from("Bilan comptable"),
            description: String::from("Analyse bilan"),
            version: String::from("1.0.0"),
            triggers: vec![String::from("bilan")],
            markdown: String::from("# Bilan\nConsignes."),
            source: String::from("aifm_synced"),
            updated_at: Some(String::from("2026-12-26T17:00:00Z")),
        };
        let s2 = SyncedSkillEntry {
            id: String::from("tva-ca3"),
            name: String::from("TVA CA3"),
            description: String::from("Déclaration TVA"),
            version: String::from("2.1.0"),
            triggers: vec![String::from("tva")],
            markdown: String::from("# TVA\nConsignes TVA."),
            source: String::from("aifm_synced"),
            updated_at: None,
        };

        write_skills_atomically_and_purge(
            &skills_dir,
            &[s1.clone(), s2],
            "2026-12-26T17:00:00Z",
            Some("\"etag-v1\""),
        )
        .unwrap();
        assert!(skills_dir.join("compta-bilan/SKILL.md").is_file());
        assert!(skills_dir.join("tva-ca3/SKILL.md").is_file());

        let (read1, synced_at, etag) = read_skills_from_dir(&skills_dir).unwrap();
        assert_eq!(read1.len(), 2);
        assert_eq!(synced_at.as_deref(), Some("2026-12-26T17:00:00Z"));
        assert_eq!(etag.as_deref(), Some("\"etag-v1\""));

        // Dépublication de `tva-ca3` : doit être purgé proprement du PVC !
        write_skills_atomically_and_purge(
            &skills_dir,
            &[s1],
            "2026-12-26T17:05:00Z",
            Some("\"etag-v2\""),
        )
        .unwrap();
        assert!(skills_dir.join("compta-bilan/SKILL.md").is_file());
        assert!(!skills_dir.join("tva-ca3").exists());
        let (read2, _, _) = read_skills_from_dir(&skills_dir).unwrap();
        assert_eq!(read2.len(), 1);
        assert_eq!(read2.first().map(|s| s.id.as_str()), Some("compta-bilan"));
    }

    #[tokio::test]
    async fn ux27_pull_sync_supports_etag_304_and_offline_pvc_fallback() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let hits = Arc::new(AtomicUsize::new(0));
        let hits_srv = Arc::clone(&hits);

        let srv = tokio::spawn(async move {
            for step in 0..2 {
                let (mut sock, _) = listener.accept().await.unwrap();
                let mut buf = vec![0u8; 4096];
                let n = sock.read(&mut buf).await.unwrap();
                let req = String::from_utf8_lossy(buf.get(..n).unwrap_or(&[])).to_ascii_lowercase();
                hits_srv.fetch_add(1, Ordering::SeqCst);
                if step == 0 {
                    let body = r###"{"skills":[{"id":"audit-juridique","name":"Audit Juridique","description":"Revues contrats","version":"1.2.0","triggers":["contrat"],"markdown":"## Audit\nVérifier les clauses."}]}"###;
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nETag: \"skills-v1\"\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        body.len(),
                        body
                    );
                    sock.write_all(resp.as_bytes()).await.unwrap();
                } else {
                    assert!(
                        req.contains("if-none-match: \"skills-v1\""),
                        "second sync must send If-None-Match: {req}"
                    );
                    let resp = "HTTP/1.1 304 Not Modified\r\nETag: \"skills-v1\"\r\nConnection: close\r\n\r\n";
                    sock.write_all(resp.as_bytes()).await.unwrap();
                }
            }
        });

        let tmp = tempfile::tempdir().unwrap();
        let skills_dir = tmp.path().join("pvc-skills");
        let svc = SkillsSyncService::new(SkillsSyncConfig {
            skills_dir: Some(skills_dir.clone()),
            aifm_skills_internal_url: Some(format!("http://{addr}/internal/v1/skills/published")),
            aifm_skills_public_url: Some(String::from("https://aifm.qa.k8s.home.arpa/skills")),
            mtls_dir: None,
            ca_cert_file: None,
            bearer_token_file: None,
            enterprise_managed: true,
            sync_interval: Duration::from_secs(60),
        });

        // 1. Premier pull -> 200 OK -> écriture PVC.
        let cat1 = svc.sync_now().await;
        assert_eq!(cat1.source, "aifm_live");
        assert_eq!(cat1.count, 1);
        assert_eq!(
            cat1.skills.first().map(|s| s.id.as_str()),
            Some("audit-juridique")
        );
        assert!(skills_dir.join("audit-juridique/SKILL.md").is_file());

        // 2. Second pull -> 304 Not Modified -> préserve PVC et retourne aifm_live.
        let cat2 = svc.sync_now().await;
        assert_eq!(cat2.source, "aifm_live");
        assert_eq!(cat2.count, 1);
        srv.await.unwrap();
        assert_eq!(hits.load(Ordering::SeqCst), 2);

        // 3. Serveur arrêté (hors-ligne) -> repli gracieux sur le cache PVC !
        let cat3 = svc.sync_now().await;
        assert_eq!(cat3.source, "pvc_cache_offline_fallback");
        assert_eq!(cat3.count, 1);
        assert_eq!(
            cat3.skills.first().map(|s| s.id.as_str()),
            Some("audit-juridique")
        );
    }

    #[tokio::test]
    async fn aui_3517_pvc_write_failure_preserves_confirmed_copy_timestamp_and_etag() {
        use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};

        let tmp = tempfile::tempdir().unwrap();
        let skills_dir = tmp.path().join("pvc-skills");
        let confirmed_ts = "2026-01-15T10:00:00Z";
        let confirmed_skill = SyncedSkillEntry {
            id: String::from("compta-confirmee"),
            name: String::from("Comptabilité confirmée"),
            description: String::from("Copie confirmée sur PVC"),
            version: String::from("1.0.0"),
            triggers: vec![String::from("compta")],
            markdown: String::from("# Confirmée\n"),
            source: String::from("aifm_synced"),
            updated_at: Some(String::from(confirmed_ts)),
        };
        write_skills_atomically_and_purge(
            &skills_dir,
            &[confirmed_skill],
            confirmed_ts,
            Some("\"skills-v1\""),
        )
        .unwrap();

        // Fichier régulier bloquant la création du sous-dossier `skill-bloquee` (déterministe même en root).
        let obstacle = skills_dir.join("skill-bloquee");
        fs::write(&obstacle, b"block-dir-creation").unwrap();

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let srv = tokio::spawn(async move {
            for step in 0..2 {
                let (mut sock, _) = listener.accept().await.unwrap();
                let mut buf = vec![0u8; 4096];
                let n = sock.read(&mut buf).await.unwrap();
                let req = String::from_utf8_lossy(buf.get(..n).unwrap_or(&[])).to_ascii_lowercase();
                assert!(
                    req.contains("if-none-match: \"skills-v1\""),
                    "step {step} must preserve confirmed ETag \"skills-v1\" (got: {req})"
                );
                let body = r##"{"skills":[{"id":"skill-bloquee","name":"Compétence v2","description":"Nouvelle version","version":"2.0.0","triggers":["v2"],"markdown":"# V2\n"}]}"##;
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nETag: \"skills-v2\"\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                sock.write_all(resp.as_bytes()).await.unwrap();
            }
        });

        let svc = SkillsSyncService::new(SkillsSyncConfig {
            skills_dir: Some(skills_dir.clone()),
            aifm_skills_internal_url: Some(format!("http://{addr}/internal/v1/skills/published")),
            aifm_skills_public_url: Some(String::from("https://aifm.qa.k8s.home.arpa/skills")),
            mtls_dir: None,
            ca_cert_file: None,
            bearer_token_file: None,
            enterprise_managed: true,
            sync_interval: Duration::from_secs(60),
        });

        // Hydrate l'état confirmé initial (etag = "skills-v1", synced_at = confirmed_ts).
        let initial = svc.read_synced_catalog().await;
        assert_eq!(initial.source, "pvc_cache");
        assert_eq!(initial.synced_at.as_deref(), Some(confirmed_ts));
        assert_eq!(initial.count, 1);

        // 1. Sync alors que l'écriture PVC échoue -> NE renvoie PAS aifm_live, préserve copie + date confirmées.
        let failed = svc.sync_now().await;
        assert_eq!(failed.source, "pvc_write_failed");
        assert_ne!(failed.source, "aifm_live");
        assert_eq!(failed.synced_at.as_deref(), Some(confirmed_ts));
        assert_eq!(failed.count, 1);
        assert_eq!(
            failed.skills.first().map(|s| s.id.as_str()),
            Some("compta-confirmee")
        );
        let summary = svc.cached_summary();
        assert_eq!(summary.count, 1);
        assert_eq!(summary.synced_at.as_deref(), Some(confirmed_ts));

        // La relecture ultérieure reste strictement cohérente avec la réponse d'échec.
        let reopened = svc.read_synced_catalog().await;
        assert_eq!(reopened.synced_at.as_deref(), Some(confirmed_ts));
        assert_eq!(
            reopened.skills.first().map(|s| s.id.as_str()),
            Some("compta-confirmee")
        );

        // 2. Une fois le PVC rétabli, l'ETag n'ayant pas été écrasé par "skills-v2", la reprise aboutit.
        fs::remove_file(&obstacle).unwrap();
        let recovered = svc.sync_now().await;
        assert_eq!(recovered.source, "aifm_live");
        assert_eq!(recovered.count, 1);
        assert_eq!(
            recovered.skills.first().map(|s| s.id.as_str()),
            Some("skill-bloquee")
        );
        srv.await.unwrap();
    }

    #[test]
    fn aui_3846_resolve_skills_dir_respects_explicit_env_and_workspace_priority() {
        let env_both = |key: &str| -> Option<String> {
            match key {
                "UNLEASH_SKILLS_DIR" => Some(String::from("/env/skills")),
                "WORKSPACE_DIR" => Some(String::from("/env/workspace")),
                _ => None,
            }
        };
        let env_skills_only = |key: &str| -> Option<String> {
            (key == "UNLEASH_SKILLS_DIR").then(|| String::from("/env/skills"))
        };
        let env_ws_only = |key: &str| -> Option<String> {
            (key == "WORKSPACE_DIR").then(|| String::from("/env/workspace"))
        };
        let env_unleash_ws_only = |key: &str| -> Option<String> {
            (key == "UNLEASH_WORKSPACE_DIR").then(|| String::from("/env/unleash-ws"))
        };
        let env_none = |_: &str| -> Option<String> { None };

        // 1. Surcharge explicite `ws_opts.skills_dir` prime sur tout.
        assert_eq!(
            resolve_skills_dir_from_lookup(
                Some(PathBuf::from("/explicit/skills")),
                Some(Path::new("/explicit/ws")),
                env_both,
            ),
            Some(PathBuf::from("/explicit/skills"))
        );

        // 2. Sans surcharge explicite, `UNLEASH_SKILLS_DIR` prime sur `WORKSPACE_DIR` et `ws_opts.workspace_dir`.
        assert_eq!(
            resolve_skills_dir_from_lookup(None, Some(Path::new("/env/workspace")), env_both),
            Some(PathBuf::from("/env/skills"))
        );
        assert_eq!(
            resolve_skills_dir_from_lookup(None, None, env_skills_only),
            Some(PathBuf::from("/env/skills"))
        );

        // 3. Sans surcharge ni `UNLEASH_SKILLS_DIR`, repli sur `ws_opts.workspace_dir/.unleash/skills`
        //    ou `WORKSPACE_DIR` / `UNLEASH_WORKSPACE_DIR` + `/.unleash/skills`.
        assert_eq!(
            resolve_skills_dir_from_lookup(None, Some(Path::new("/explicit/ws")), env_ws_only),
            Some(PathBuf::from("/explicit/ws/.unleash/skills"))
        );
        assert_eq!(
            resolve_skills_dir_from_lookup(None, None, env_ws_only),
            Some(PathBuf::from("/env/workspace/.unleash/skills"))
        );
        assert_eq!(
            resolve_skills_dir_from_lookup(None, None, env_unleash_ws_only),
            Some(PathBuf::from("/env/unleash-ws/.unleash/skills"))
        );
        assert_eq!(resolve_skills_dir_from_lookup(None, None, env_none), None);
    }

    #[test]
    fn m322_fb02_resolve_public_aifm_skills_url_priority_and_dynamic_origin_derivation() {
        // 1. Priority: UNLEASH_AIFM_SKILLS_PUBLIC_URL > UNLEASH_AIFM_PUBLIC_URL > OVPT_AIFM_PUBLIC_URL > UNLEASH_WEB_PUBLIC_ORIGIN
        let all_set = |k: &str| -> Option<String> {
            match k {
                "UNLEASH_AIFM_SKILLS_PUBLIC_URL" => Some("https://custom.aifm.test/skills/".into()),
                "UNLEASH_AIFM_PUBLIC_URL" => Some("https://aifm1.test".into()),
                "OVPT_AIFM_PUBLIC_URL" => Some("https://aifm2.test".into()),
                "UNLEASH_WEB_PUBLIC_ORIGIN" => Some("https://ws-ai-guard.qa.k8s.home.arpa".into()),
                _ => None,
            }
        };
        assert_eq!(
            resolve_public_aifm_skills_url_from_lookup(all_set).as_deref(),
            Some("https://custom.aifm.test/skills")
        );

        let aifm_public = |k: &str| -> Option<String> {
            match k {
                "UNLEASH_AIFM_PUBLIC_URL" => Some("https://aifm.qa.k8s.home.arpa/".into()),
                "UNLEASH_WEB_PUBLIC_ORIGIN" => Some("https://ws-ai-guard.dev.k8s.home.arpa".into()),
                _ => None,
            }
        };
        assert_eq!(
            resolve_public_aifm_skills_url_from_lookup(aifm_public).as_deref(),
            Some("https://aifm.qa.k8s.home.arpa/skills")
        );

        // 2. Dynamic derivation from UNLEASH_WEB_PUBLIC_ORIGIN across all lanes (0 hardcoded domain, 0 Cloud leak in Airgap)
        for (origin, expected) in [
            (
                "https://ws-ai-guard.cloud.demo.ovpt.ai",
                Some("https://aifm.cloud.demo.ovpt.ai/skills"),
            ),
            (
                "https://ws-ai-guard.airgap.demo.ovpt.ai",
                Some("https://aifm.airgap.demo.ovpt.ai/skills"),
            ),
            (
                "https://ws-ai-guard.qa.k8s.home.arpa",
                Some("https://aifm.qa.k8s.home.arpa/skills"),
            ),
            (
                "https://ws-ai-guard-airgap.qa.k8s.home.arpa",
                Some("https://aifm-airgap.qa.k8s.home.arpa/skills"),
            ),
            (
                "https://ws-ai-guard.dev.k8s.home.arpa",
                Some("https://aifm.dev.k8s.home.arpa/skills"),
            ),
            (
                "https://w-a1b2c3d4.ws-ai-guard.cloud.demo.ovpt.ai",
                Some("https://aifm.cloud.demo.ovpt.ai/skills"),
            ),
            (
                "https://w-deadbeef.ws-ai-guard-airgap.qa.k8s.home.arpa",
                Some("https://aifm-airgap.qa.k8s.home.arpa/skills"),
            ),
            // Strictly HTTPS, reject http / standalone / unknown / IP / credentials
            ("http://ws-ai-guard.qa.k8s.home.arpa", None),
            ("https://ws-ai-guard-standalone.qa.k8s.home.arpa", None),
            ("https://user:pass@ws-ai-guard.qa.k8s.home.arpa", None),
            ("https://127.0.0.1:8443", None),
            ("https://unknown.example.com", None),
        ] {
            let lookup = |k: &str| -> Option<String> {
                (k == "UNLEASH_WEB_PUBLIC_ORIGIN").then(|| origin.to_owned())
            };
            assert_eq!(
                resolve_public_aifm_skills_url_from_lookup(lookup).as_deref(),
                expected,
                "origin={origin}"
            );
        }
    }

    #[test]
    fn confined_zero_secret_workspace_skips_unauthenticated_internal_skills_pull() {
        let lookup = |k: &str| -> Option<String> {
            match k {
                "UNLEASH_AIFM_SKILLS_URL" => Some(String::from(
                    "https://engine-v1.ovpt-aifm.svc.cluster.local:8447/internal/v1/skills/published",
                )),
                "UNLEASH_AIFM_PUBLIC_URL" => Some(String::from("https://aifm.cloud.demo.ovpt.ai")),
                _ => None,
            }
        };
        let cfg = SkillsSyncConfig::from_lookup_with_workspace_dir(
            None, None, None, None, None, None, true, lookup,
        );
        assert!(cfg.enterprise_managed);
        assert_eq!(
            cfg.aifm_skills_public_url.as_deref(),
            Some("https://aifm.cloud.demo.ovpt.ai/skills")
        );
        assert!(
            cfg.aifm_skills_internal_url.is_none(),
            "Zero-Secret confined pod without bearer token must not fire unauthenticated /internal/v1/ pulls"
        );
    }
}
