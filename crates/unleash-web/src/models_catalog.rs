// SPDX-License-Identifier: Apache-2.0
//! Découverte dynamique des modèles autorisés (`GET /api/v1/models`, `UX-26`).
//!
//! - Interroge dynamiquement `$UNLEASH_MODELS_CATALOG_URL` (ou dérive l'endpoint modèles
//!   depuis `$UNLEASH_C14_RELAY_URL`) via `reqwest` + `rustls` (TLS >= 1.2, mTLS optionnel,
//!   anti-SSRF, sans redirection ni proxy, réponse bornée `<= 1 MiB`, délai borné).
//! - Supporte à la fois le format `OpenAI` (`{ "data": [...] }`) et le format OVPT
//!   (`{ "models": [...], "default_model_id": ... }`).
//! - Cache mémoire TTL `60 s` contournable par `?refresh=1`.
//! - Repli gracieux hors-ligne sur les profils fournisseurs actifs du daemon ou liste vide
//!   informative, sans **jamais** exposer `gpt-6-luna` en dur ni aucune clé secrète (`INV-052`).

use std::collections::HashSet;
use std::fmt;
use std::net::{IpAddr, SocketAddr};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

use chrono::Utc;
use reqwest::header::{ACCEPT, AUTHORIZATION, CONTENT_TYPE, HeaderValue};
use reqwest::{Certificate, Client, Identity, StatusCode, Url};
use serde::{Deserialize, Serialize};
use tokio::sync::RwLock;
use unleash_gui_core::{GuiQueryInput, PresentationCore};
use unleash_protocol::OperationName;
use uuid::Uuid;
use zeroize::Zeroizing;

/// Identifiant déterministe sans secret du profil plateforme Airgap (`bootstrap-airgap-provider`).
pub const DEFAULT_AIRGAP_PLATFORM_SHARED_PROFILE_ID: Uuid =
    Uuid::from_u128(0xa17a_8800_0000_4000_8000_0000_0000_0001);

/// Durée de vie du cache mémoire pour une réponse live `c14-gateway` (`60 s`).
pub const MODELS_CATALOG_CACHE_TTL: Duration = Duration::from_secs(60);

/// Durée de vie réduite du cache mémoire lors d'un repli gracieux hors-ligne (`10 s`).
const FALLBACK_CACHE_TTL: Duration = Duration::from_secs(10);

/// Délai maximal par requête HTTP vers le catalogue de modèles.
const MODELS_FETCH_TIMEOUT: Duration = Duration::from_secs(10);

/// Plafond strict de taille du corps JSON retourné par le catalogue (`1 MiB`).
pub const MAX_MODELS_CATALOG_BYTES: usize = 1024 * 1024;

/// Plafond maximal d'entrées de modèles conservées.
const MAX_MODELS_ENTRIES: usize = 512;

/// Chemin interne AIFM C14 pour la découverte dynamique de modèles.
const AIFM_MODELS_CATALOG_PATH: &str = "/internal/v1/worker-missions/models";

/// Chemins par défaut des secrets mTLS injectés par `ai-guard` dans un Pod confiné.
const DEFAULT_MTLS_DIRS: &[&str] = &["/run/secrets/mtls", "/run/secrets/guardport"];

/// Entrée de modèle normalisée exposée par `GET /api/v1/models` (`UX-26`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DynamicModelEntry {
    /// Identifiant canonique du modèle (ex. `astra-6.3`).
    pub id: String,
    /// Libellé humain (ex. `Astra 6.3`).
    pub display_name: String,
    /// Fournisseur ou passerelle source (ex. `OVPT Cloud (C14)`).
    pub provider: String,
    /// Capacités normalisées (`text`, `streaming`, `tools`, `reasoning`, `vision`).
    #[serde(default)]
    pub capabilities: Vec<String>,
    /// Fenêtre de contexte maximale en tokens si connue.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context_window: Option<u64>,
    /// Statut opérationnel (`active`, `degraded`, `deprecated`).
    pub status: String,
    /// Indique si ce modèle est sélectionné par défaut par la politique entreprise.
    pub is_default: bool,
}

/// Réponse JSON canonique de `GET /api/v1/models` (`UX-26`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DynamicModelCatalogResponse {
    /// Source de provenance (`c14_gateway_live`, `active_profiles_fallback`, `empty_unconfigured`).
    pub source: String,
    /// Horodatage UTC ISO-8601 (`YYYY-MM-DDTHH:MM:SSZ`).
    pub fetched_at: String,
    /// `true` lorsque la politique entreprise verrouille la configuration fournisseurs/clés.
    pub policy_locked: bool,
    /// Identifiant du modèle par défaut recommandé, si disponible.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_model_id: Option<String>,
    /// Liste des modèles découverts dynamiquement.
    pub models: Vec<DynamicModelEntry>,
}

/// Configuration résolue de la découverte dynamique de modèles.
#[derive(Clone)]
pub struct ModelsCatalogConfig {
    /// URL explicite (`UNLEASH_MODELS_CATALOG_URL`) ou URL relais C14 (`UNLEASH_C14_RELAY_URL`).
    pub catalog_url: Option<String>,
    /// Répertoire mTLS optionnel (`tls.crt`, `tls.key`, `ca.crt`).
    pub mtls_dir: Option<PathBuf>,
    /// Certificat CA PEM optionnel pour la PKI interne.
    pub ca_cert_file: Option<PathBuf>,
    /// Chemin optionnel vers un jeton Bearer projeté relu à chaud (jamais journalisé).
    pub bearer_token_file: Option<PathBuf>,
    /// `true` si la politique entreprise est verrouillée (`UNLEASH_ENTERPRISE_POLICY_LOCKED=true`
    /// ou mode `persistent_confined_ui`).
    pub policy_locked: bool,
    /// Durée du cache mémoire (défaut `60 s`).
    pub cache_ttl: Duration,
    /// Allowlist explicite de profils plateforme sans secret autorisés en lecture seule
    /// pour les sessions scopées par workspace (ex. démo Airgap `OVPT_STACK=airgap`).
    pub platform_shared_profile_ids: Vec<Uuid>,
}

impl fmt::Debug for ModelsCatalogConfig {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ModelsCatalogConfig")
            .field("catalog_url_configured", &self.catalog_url.is_some())
            .field("mtls_dir_configured", &self.mtls_dir.is_some())
            .field("ca_cert_configured", &self.ca_cert_file.is_some())
            .field("bearer_token_configured", &self.bearer_token_file.is_some())
            .field("policy_locked", &self.policy_locked)
            .field("cache_ttl", &self.cache_ttl)
            .field(
                "platform_shared_profile_ids_count",
                &self.platform_shared_profile_ids.len(),
            )
            .finish()
    }
}

/// Résout l'allowlist de profils plateforme partagés (`UNLEASH_PLATFORM_SHARED_PROFILE_IDS`,
/// avec repli sûr sur [`DEFAULT_AIRGAP_PLATFORM_SHARED_PROFILE_ID`] uniquement si la variable
/// n'est pas définie et `OVPT_STACK=airgap`).
#[must_use]
pub fn resolve_platform_shared_profile_ids_from_lookup<F>(
    override_ids: Option<Vec<Uuid>>,
    lookup_env: &F,
) -> Vec<Uuid>
where
    F: Fn(&str) -> Option<String>,
{
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    if let Some(ids) = override_ids {
        for id in ids {
            if seen.insert(id) {
                out.push(id);
            }
        }
        return out;
    }
    if let Some(raw) = lookup_env("UNLEASH_PLATFORM_SHARED_PROFILE_IDS") {
        let trimmed = raw.trim();
        if trimmed.is_empty() || trimmed.eq_ignore_ascii_case("none") {
            return out;
        }
        for token in trimmed.split(',') {
            let entry = token.trim();
            if entry.is_empty() {
                continue;
            }
            match Uuid::parse_str(entry) {
                Ok(id) => {
                    if seen.insert(id) {
                        out.push(id);
                    }
                }
                Err(_) => {
                    tracing::warn!(
                        error_code = "PLATFORM_SHARED_PROFILE_ID_INVALID",
                        "UUID invalide ignoré dans UNLEASH_PLATFORM_SHARED_PROFILE_IDS"
                    );
                }
            }
        }
        return out;
    }
    if lookup_env("OVPT_STACK").is_some_and(|raw| raw.trim().eq_ignore_ascii_case("airgap")) {
        out.push(DEFAULT_AIRGAP_PLATFORM_SHARED_PROFILE_ID);
    }
    out
}

impl ModelsCatalogConfig {
    /// Résout la configuration depuis les variables d'environnement avec surcharges optionnelles.
    #[must_use]
    pub fn from_env(
        override_catalog_url: Option<String>,
        override_mtls_dir: Option<PathBuf>,
        override_ca_cert_file: Option<PathBuf>,
        override_policy_locked: Option<bool>,
        is_persistent_confined: bool,
    ) -> Self {
        Self::from_lookup(
            override_catalog_url,
            override_mtls_dir,
            override_ca_cert_file,
            override_policy_locked,
            None,
            is_persistent_confined,
            &|key| std::env::var(key).ok(),
        )
    }

    /// Résout la configuration depuis un lecteur d'environnement injectable (tests déterministes).
    #[must_use]
    pub fn from_lookup<F>(
        override_catalog_url: Option<String>,
        override_mtls_dir: Option<PathBuf>,
        override_ca_cert_file: Option<PathBuf>,
        override_policy_locked: Option<bool>,
        override_platform_shared_profile_ids: Option<Vec<Uuid>>,
        is_persistent_confined: bool,
        lookup_env: &F,
    ) -> Self
    where
        F: Fn(&str) -> Option<String>,
    {
        let read_non_empty = |name: &str| {
            lookup_env(name)
                .map(|s| s.trim().to_owned())
                .filter(|s| !s.is_empty())
        };
        let has_explicit_override = override_catalog_url.is_some();
        let raw_catalog_url = override_catalog_url
            .or_else(|| read_non_empty("UNLEASH_MODELS_CATALOG_URL"))
            .or_else(|| read_non_empty("UNLEASH_C14_RELAY_URL"));
        let mtls_dir = override_mtls_dir
            .or_else(|| read_non_empty("UNLEASH_MTLS_DIR").map(PathBuf::from))
            .or_else(|| {
                DEFAULT_MTLS_DIRS
                    .iter()
                    .map(PathBuf::from)
                    .find(|p| p.is_dir())
            });
        let ca_cert_file = override_ca_cert_file
            .or_else(|| read_non_empty("UNLEASH_CA_CERT_FILE").map(PathBuf::from))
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
        let bearer_token_file = read_non_empty("UNLEASH_AIFM_TOKEN_FILE")
            .map(PathBuf::from)
            .or_else(|| {
                let default_tok = PathBuf::from("/var/run/secrets/aifm/token");
                default_tok.is_file().then_some(default_tok)
            });
        let env_policy_locked =
            read_non_empty("UNLEASH_ENTERPRISE_POLICY_LOCKED").is_some_and(|raw| {
                matches!(
                    raw.to_ascii_lowercase().as_str(),
                    "1" | "true" | "yes" | "on"
                )
            });
        let policy_locked =
            override_policy_locked.unwrap_or(env_policy_locked || is_persistent_confined);
        let catalog_url = if is_persistent_confined
            && !has_explicit_override
            && bearer_token_file.is_none()
            && raw_catalog_url
                .as_deref()
                .is_some_and(|u| u.contains("/internal/v1/"))
        {
            None
        } else {
            raw_catalog_url
        };
        let platform_shared_profile_ids = resolve_platform_shared_profile_ids_from_lookup(
            override_platform_shared_profile_ids,
            lookup_env,
        );

        Self {
            catalog_url,
            mtls_dir,
            ca_cert_file,
            bearer_token_file,
            policy_locked,
            cache_ttl: MODELS_CATALOG_CACHE_TTL,
            platform_shared_profile_ids,
        }
    }
}

struct CachedCatalog {
    response: DynamicModelCatalogResponse,
    fetched_at: Instant,
    ttl: Duration,
}

/// Service mémoire + HTTP mTLS de découverte dynamique des modèles pour `GET /api/v1/models`.
pub struct ModelsCatalogService {
    config: ModelsCatalogConfig,
    cache: RwLock<Option<CachedCatalog>>,
    /// Cache dédié aux profils plateforme partagés (`platform_shared_profiles_fallback`),
    /// strictement isolé du repli non scopé (`active_profiles_fallback`).
    platform_shared_cache: RwLock<Option<CachedCatalog>>,
}

impl fmt::Debug for ModelsCatalogService {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ModelsCatalogService")
            .field("config", &self.config)
            .finish_non_exhaustive()
    }
}

impl ModelsCatalogService {
    /// Initialise le service de découverte de modèles.
    #[must_use]
    pub fn new(config: ModelsCatalogConfig) -> Self {
        Self {
            config,
            cache: RwLock::new(None),
            platform_shared_cache: RwLock::new(None),
        }
    }

    /// Indique si la politique entreprise est verrouillée sur cette instance.
    #[must_use]
    pub const fn policy_locked(&self) -> bool {
        self.config.policy_locked
    }

    /// Retourne l'allowlist de profils plateforme partagés résolue pour cette instance.
    #[must_use]
    pub fn platform_shared_profile_ids(&self) -> &[Uuid] {
        &self.config.platform_shared_profile_ids
    }

    /// Retourne le catalogue dynamique des modèles (cache TTL `60 s`, ou rafraîchi si `force_refresh`).
    ///
    /// Ne renvoie jamais d'erreur fatale si le gateway est injoignable : bascule proprement
    /// sur les profils fournisseurs actifs du daemon ou sur une liste vide informative, sans
    /// jamais exposer `gpt-6-luna` en dur.
    pub async fn get_catalog(
        &self,
        core: &PresentationCore,
        force_refresh: bool,
    ) -> DynamicModelCatalogResponse {
        self.get_catalog_with_fallback(core, force_refresh, true)
            .await
    }

    /// Catalogue dynamique. `allow_unscoped_profile_fallback = false` interdit le repli
    /// `ListProviderProfiles(project_id: null)` non filtré afin de ne jamais exposer le
    /// catalogue `user/default` d'un tenant à une session OIDC scopée par workspace
    /// (`AUD-P5-UNLEASH-002`). Si `platform_shared_profile_ids` est configurée (ex. Airgap),
    /// seuls les profils actifs de cette allowlist sont exposés dans un slot cache isolé.
    pub async fn get_catalog_with_fallback(
        &self,
        core: &PresentationCore,
        force_refresh: bool,
        allow_unscoped_profile_fallback: bool,
    ) -> DynamicModelCatalogResponse {
        if !force_refresh {
            let guard = self.cache.read().await;
            if let Some(ref entry) = *guard
                && entry.fetched_at.elapsed() < entry.ttl
                && (allow_unscoped_profile_fallback
                    || entry.response.source != "active_profiles_fallback")
            {
                return entry.response.clone();
            }
            drop(guard);
            if !allow_unscoped_profile_fallback
                && !self.config.platform_shared_profile_ids.is_empty()
            {
                let shared_guard = self.platform_shared_cache.read().await;
                if let Some(ref entry) = *shared_guard
                    && entry.fetched_at.elapsed() < entry.ttl
                {
                    return entry.response.clone();
                }
            }
        }

        if let Some(ref raw_url) = self.config.catalog_url {
            match self.fetch_live_catalog(raw_url).await {
                Ok(live) => {
                    let mut guard = self.cache.write().await;
                    *guard = Some(CachedCatalog {
                        response: live.clone(),
                        fetched_at: Instant::now(),
                        ttl: self.config.cache_ttl,
                    });
                    return live;
                }
                Err(reason) => {
                    tracing::warn!(
                        error_code = "MODELS_CATALOG_FETCH_FALLBACK",
                        reason = %reason,
                        "Catalogue dynamique c14-gateway indisponible ; repli gracieux sur les profils actifs"
                    );
                }
            }
        }

        if !allow_unscoped_profile_fallback {
            if self.config.platform_shared_profile_ids.is_empty() {
                return DynamicModelCatalogResponse {
                    source: String::from("empty_unconfigured"),
                    fetched_at: Utc::now().format("%Y-%m-%dT%H:%M:%SZ").to_string(),
                    policy_locked: self.config.policy_locked,
                    default_model_id: None,
                    models: Vec::new(),
                };
            }
            let fallback = self
                .build_active_profiles_fallback_filtered(
                    core,
                    Some(&self.config.platform_shared_profile_ids),
                )
                .await;
            let mut shared_guard = self.platform_shared_cache.write().await;
            *shared_guard = Some(CachedCatalog {
                response: fallback.clone(),
                fetched_at: Instant::now(),
                ttl: FALLBACK_CACHE_TTL.min(self.config.cache_ttl),
            });
            return fallback;
        }

        let fallback = self
            .build_active_profiles_fallback_filtered(core, None)
            .await;
        let mut guard = self.cache.write().await;
        *guard = Some(CachedCatalog {
            response: fallback.clone(),
            fetched_at: Instant::now(),
            ttl: FALLBACK_CACHE_TTL.min(self.config.cache_ttl),
        });
        fallback
    }

    async fn fetch_live_catalog(
        &self,
        raw_url: &str,
    ) -> Result<DynamicModelCatalogResponse, String> {
        let target = resolve_models_catalog_url(raw_url)?;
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
        .map_err(|_| String::from("tâche de chargement TLS interrompue"))??;

        let is_https = target.scheme() == "https";
        let mut builder = Client::builder()
            .tls_backend_rustls()
            .https_only(is_https)
            .min_tls_version(reqwest::tls::Version::TLS_1_2)
            .redirect(reqwest::redirect::Policy::none())
            .no_proxy()
            .retry(reqwest::retry::never())
            .dns_resolver(Arc::new(CatalogDnsResolver))
            .connect_timeout(Duration::from_secs(3))
            .read_timeout(MODELS_FETCH_TIMEOUT)
            .timeout(MODELS_FETCH_TIMEOUT);
        if let Some(ca_bytes) = ca_pem {
            let certs = Certificate::from_pem_bundle(&ca_bytes)
                .map_err(|_| String::from("bundle CA PEM invalide"))?;
            if !certs.is_empty() {
                builder = builder.tls_certs_only(certs);
            }
        }
        if let Some(id_bytes) = identity_pem {
            let identity = Identity::from_pem(&id_bytes)
                .map_err(|_| String::from("identité cliente mTLS PEM invalide"))?;
            builder = builder.identity(identity);
        }
        let client = builder
            .build()
            .map_err(|_| String::from("construction du client HTTP catalogue impossible"))?;

        let mut req_builder = crate::problem::attach_outbound_trace_headers(
            client.get(target).header(ACCEPT, "application/json"),
        );
        if let Some(token) = bearer_token {
            let raw_hdr = Zeroizing::new(format!("Bearer {}", token.as_str()));
            let mut hdr = HeaderValue::from_str(raw_hdr.as_str())
                .map_err(|_| String::from("en-tête Authorization invalide"))?;
            hdr.set_sensitive(true);
            req_builder = req_builder.header(AUTHORIZATION, hdr);
        }

        let mut response = req_builder
            .send()
            .await
            .map_err(|_| String::from("connexion au catalogue de modèles échouée"))?;
        let status = response.status();
        if status.is_redirection() {
            return Err(format!("redirection HTTP {} refusée", status.as_u16()));
        }
        if status != StatusCode::OK {
            return Err(format!("statut HTTP inattendu {}", status.as_u16()));
        }
        validate_json_content_type(response.headers())?;
        let raw = read_bounded_body(&mut response, MAX_MODELS_CATALOG_BYTES).await?;
        parse_dynamic_models_catalog_json(
            &raw,
            "c14_gateway_live",
            Utc::now().format("%Y-%m-%dT%H:%M:%SZ").to_string(),
            self.config.policy_locked,
        )
    }

    async fn build_active_profiles_fallback_filtered(
        &self,
        core: &PresentationCore,
        allowed_profile_ids: Option<&[Uuid]>,
    ) -> DynamicModelCatalogResponse {
        let now_iso = Utc::now().format("%Y-%m-%dT%H:%M:%SZ").to_string();
        let query_input = GuiQueryInput {
            project_id: None,
            payload: serde_json::Map::new(),
        };
        let query_res = tokio::time::timeout(
            Duration::from_secs(2),
            core.execute_query_as_operator(OperationName::ListProviderProfiles, query_input, None),
        )
        .await;

        let models = match query_res {
            Ok(Ok(resp)) => build_models_from_provider_profiles_value_filtered(
                &resp.result,
                allowed_profile_ids,
            ),
            _ => Vec::new(),
        };

        let default_model_id = models.first().map(|m| m.id.clone());
        let source = if models.is_empty() {
            String::from("empty_unconfigured")
        } else if allowed_profile_ids.is_some() {
            String::from("platform_shared_profiles_fallback")
        } else {
            String::from("active_profiles_fallback")
        };

        DynamicModelCatalogResponse {
            source,
            fetched_at: now_iso,
            policy_locked: self.config.policy_locked,
            default_model_id,
            models,
        }
    }
}

/// Indique si un objet JSON de profil fournisseur représente un profil actif (`AUI-3512`).
pub(crate) fn is_provider_profile_object_active(
    obj: &serde_json::Map<String, serde_json::Value>,
) -> bool {
    let raw_status = obj
        .get("subject_status")
        .filter(|v| !v.is_null())
        .or_else(|| obj.get("state").filter(|v| !v.is_null()));
    match raw_status {
        None => true,
        Some(val) => val
            .as_str()
            .is_some_and(|s| s.trim().eq_ignore_ascii_case("active")),
    }
}

/// Construit la liste de modèles de secours depuis le JSON retourné par `ListProviderProfiles`
/// en écartant tout profil non actif (`revoked`, `suspended`, `disabled`, ou tout statut != `active`)
/// AVANT le regroupement par identifiant de modèle (`AUI-3512`).
/// Lorsque `allowed_profile_ids` est fourni, seuls les profils dont `profile_id` figure dans
/// l'allowlist sont retenus (fail-closed : 100 % des profils créés par les tenants sont exclus).
fn build_models_from_provider_profiles_value_filtered(
    result: &serde_json::Value,
    allowed_profile_ids: Option<&[Uuid]>,
) -> Vec<DynamicModelEntry> {
    let items = result
        .as_array()
        .or_else(|| result.get("items").and_then(serde_json::Value::as_array))
        .or_else(|| result.get("profiles").and_then(serde_json::Value::as_array));
    let Some(arr) = items else {
        return Vec::new();
    };

    let mut models = Vec::new();
    let mut seen = HashSet::new();
    for item in arr.iter().take(MAX_MODELS_ENTRIES) {
        let Some(obj) = item.as_object() else {
            continue;
        };
        if let Some(allowed_ids) = allowed_profile_ids {
            let pid = obj
                .get("profile_id")
                .and_then(serde_json::Value::as_str)
                .and_then(|raw| Uuid::parse_str(raw.trim()).ok());
            if !pid.is_some_and(|id| allowed_ids.contains(&id)) {
                continue;
            }
        }
        if !is_provider_profile_object_active(obj) {
            continue;
        }
        let Some(model_id) = obj
            .get("model")
            .or_else(|| obj.get("model_id"))
            .and_then(serde_json::Value::as_str)
            .map(str::trim)
            .filter(|s| {
                is_valid_model_id(s)
                    && !s.eq_ignore_ascii_case("gpt-6-luna")
                    && !s.eq_ignore_ascii_case("aifm-managed")
            })
        else {
            continue;
        };
        if !seen.insert(model_id.to_owned()) {
            continue;
        }
        let provider = obj
            .get("provider_kind")
            .and_then(serde_json::Value::as_str)
            .map_or_else(|| String::from("Actif"), humanize_provider_label);
        let capabilities = extract_capabilities(obj.get("declared_capabilities"));
        let context_window = obj
            .get("max_context_tokens")
            .or_else(|| obj.get("context_window"))
            .and_then(serde_json::Value::as_u64)
            .filter(|&v| v > 0);
        models.push(DynamicModelEntry {
            id: model_id.to_owned(),
            display_name: humanize_model_id(model_id),
            provider,
            capabilities,
            context_window,
            status: String::from("active"),
            is_default: models.is_empty(),
        });
    }
    models
}

/// Valide strictement une URL de catalogue de modèles (HTTPS hors loopback, anti-SSRF, `UX-26`).
///
/// # Errors
/// Retourne une description non secrète si l'URL enfreint la politique de transport.
pub fn validate_models_catalog_url(raw: &str) -> Result<Url, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 2_048 || trimmed.bytes().any(|b| b.is_ascii_control())
    {
        return Err(String::from("URL catalogue modèles vide ou invalide"));
    }
    let url = Url::parse(trimmed).map_err(|_| String::from("syntaxe URL catalogue invalide"))?;
    if url.cannot_be_a_base()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.fragment().is_some()
    {
        return Err(String::from(
            "URL catalogue modèles : userinfo et fragment interdits",
        ));
    }
    let Some(host) = url.host_str() else {
        return Err(String::from("hôte absent dans l'URL catalogue"));
    };
    let bare_host = host.trim_start_matches('[').trim_end_matches(']');
    let is_loopback = bare_host.eq_ignore_ascii_case("localhost")
        || bare_host
            .parse::<IpAddr>()
            .is_ok_and(|ip| ip.to_canonical().is_loopback());
    let scheme_ok = url.scheme() == "https" || (url.scheme() == "http" && is_loopback);
    if !scheme_ok {
        return Err(String::from(
            "URL catalogue modèles : HTTPS obligatoire hors loopback",
        ));
    }
    if let Ok(ip) = bare_host.parse::<IpAddr>()
        && unleash_protocol::is_forbidden_remote_ip(ip)
    {
        return Err(String::from(
            "URL catalogue modèles : adresse IP SSRF/IMDS/link-local interdite",
        ));
    }
    Ok(url)
}

/// Résout une URL de base C14 ou explicite vers son endpoint `/models` (`UX-26`).
///
/// # Errors
/// Retourne une erreur si l'URL est invalide ou non sécurisée.
pub fn resolve_models_catalog_url(raw: &str) -> Result<Url, String> {
    let mut url = validate_models_catalog_url(raw)?;
    let trimmed_path = url.path().trim_end_matches('/');
    if trimmed_path.ends_with("/models") {
        return Ok(url);
    }
    if let Some(prefix) = trimmed_path.strip_suffix("/internal/v1/worker-missions/llm-relay") {
        url.set_path(&format!("{prefix}{AIFM_MODELS_CATALOG_PATH}"));
        return Ok(url);
    }
    if trimmed_path.ends_with("/v1") {
        url.set_path(&format!("{trimmed_path}/models"));
        return Ok(url);
    }
    let prefix = if trimmed_path.is_empty() || trimmed_path == "/" {
        ""
    } else {
        trimmed_path
    };
    url.set_path(&format!("{prefix}{AIFM_MODELS_CATALOG_PATH}"));
    Ok(url)
}

fn parse_dynamic_model_entry(
    entry_obj: &serde_json::Map<String, serde_json::Value>,
) -> Option<DynamicModelEntry> {
    let id = entry_obj
        .get("id")
        .and_then(serde_json::Value::as_str)
        .map(str::trim)
        .filter(|s| is_valid_model_id(s))?;
    let display_name = entry_obj
        .get("display_name")
        .or_else(|| entry_obj.get("name"))
        .and_then(serde_json::Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty() && s.len() <= 160 && !s.chars().any(char::is_control))
        .map_or_else(|| humanize_model_id(id), str::to_owned);
    let provider = entry_obj
        .get("provider")
        .or_else(|| entry_obj.get("owned_by"))
        .and_then(serde_json::Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty() && s.len() <= 128 && !s.chars().any(char::is_control))
        .unwrap_or("OVPT Cloud (C14)")
        .to_owned();
    let capabilities = extract_capabilities(entry_obj.get("capabilities"));
    let context_window = entry_obj
        .get("context_window")
        .or_else(|| entry_obj.get("max_context_tokens"))
        .or_else(|| entry_obj.get("context_length"))
        .and_then(serde_json::Value::as_u64)
        .filter(|&v| v > 0);
    let status = entry_obj
        .get("status")
        .and_then(serde_json::Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty() && s.len() <= 32 && !s.chars().any(char::is_control))
        .unwrap_or("active")
        .to_owned();
    let is_default = entry_obj
        .get("is_default")
        .and_then(serde_json::Value::as_bool)
        .unwrap_or(false);
    Some(DynamicModelEntry {
        id: id.to_owned(),
        display_name,
        provider,
        capabilities,
        context_window,
        status,
        is_default,
    })
}

/// Parse et normalise un catalogue JSON `OpenAI` (`data`) ou OVPT (`models`) en [`DynamicModelCatalogResponse`].
///
/// # Errors
/// Retourne une erreur si le JSON est malformé, hors format ou dépasse `1 MiB`.
pub fn parse_dynamic_models_catalog_json(
    raw: &[u8],
    default_source: &str,
    fetched_at: String,
    policy_locked: bool,
) -> Result<DynamicModelCatalogResponse, String> {
    if raw.len() > MAX_MODELS_CATALOG_BYTES {
        return Err(format!(
            "catalogue modèles supérieur au plafond de {MAX_MODELS_CATALOG_BYTES} octets"
        ));
    }
    let doc: serde_json::Value =
        serde_json::from_slice(raw).map_err(|_| String::from("JSON catalogue modèles invalide"))?;
    let Some(obj) = doc.as_object() else {
        return Err(String::from("racine JSON catalogue modèles non objet"));
    };
    let raw_items = if let Some(arr) = obj.get("models").and_then(serde_json::Value::as_array) {
        arr
    } else if let Some(arr) = obj.get("data").and_then(serde_json::Value::as_array) {
        arr
    } else {
        return Err(String::from(
            "catalogue modèles JSON sans tableau `models` ni `data`",
        ));
    };

    let source = obj
        .get("source")
        .and_then(serde_json::Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty() && s.len() <= 64 && !s.chars().any(char::is_control))
        .unwrap_or(default_source)
        .to_owned();
    let effective_policy_locked = policy_locked
        || obj
            .get("policy_locked")
            .and_then(serde_json::Value::as_bool)
            .unwrap_or(false);
    let mut default_model_id = obj
        .get("default_model_id")
        .and_then(serde_json::Value::as_str)
        .map(str::trim)
        .filter(|s| is_valid_model_id(s))
        .map(str::to_owned);

    let mut models = Vec::new();
    let mut seen = HashSet::new();
    for item in raw_items.iter().take(MAX_MODELS_ENTRIES) {
        let Some(entry) = item.as_object().and_then(parse_dynamic_model_entry) else {
            continue;
        };
        if !seen.insert(entry.id.clone()) {
            continue;
        }
        if entry.is_default && default_model_id.is_none() {
            default_model_id = Some(entry.id.clone());
        }
        models.push(entry);
    }

    if default_model_id.is_none() {
        default_model_id = models
            .iter()
            .find(|m| m.status.eq_ignore_ascii_case("active"))
            .or_else(|| models.first())
            .map(|m| m.id.clone());
    }
    if let Some(ref def_id) = default_model_id {
        for model in &mut models {
            model.is_default = &model.id == def_id;
        }
    }

    Ok(DynamicModelCatalogResponse {
        source,
        fetched_at,
        policy_locked: effective_policy_locked,
        default_model_id,
        models,
    })
}

type OptionalTlsAndToken = (
    Option<Vec<u8>>,
    Option<Zeroizing<Vec<u8>>>,
    Option<Zeroizing<String>>,
);

fn load_optional_tls_and_token(
    mtls_dir: Option<&Path>,
    ca_cert_file: Option<&Path>,
    bearer_token_file: Option<&Path>,
) -> Result<OptionalTlsAndToken, String> {
    let ca_pem = match ca_cert_file {
        Some(path) if path.is_file() => Some(
            std::fs::read(path)
                .map_err(|_| String::from("lecture du certificat CA PEM impossible"))?,
        ),
        _ => None,
    };
    let identity_pem = if let Some(dir) = mtls_dir {
        let cert_path = dir.join("tls.crt");
        let key_path = dir.join("tls.key");
        if cert_path.is_file() && key_path.is_file() {
            let mut combined = Zeroizing::new(
                std::fs::read(&cert_path)
                    .map_err(|_| String::from("lecture certificat mTLS impossible"))?,
            );
            if !combined.ends_with(b"\n") {
                combined.push(b'\n');
            }
            let key_bytes = Zeroizing::new(
                std::fs::read(&key_path)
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
                std::fs::read_to_string(path)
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

fn validate_json_content_type(headers: &reqwest::header::HeaderMap) -> Result<(), String> {
    let Some(raw) = headers.get(CONTENT_TYPE) else {
        return Err(String::from("en-tête Content-Type absent"));
    };
    let Ok(ct) = raw.to_str() else {
        return Err(String::from("en-tête Content-Type non ASCII"));
    };
    let media = ct.split(';').next().unwrap_or("").trim();
    if media.eq_ignore_ascii_case("application/json")
        || media.to_ascii_lowercase().ends_with("+json")
    {
        Ok(())
    } else {
        Err(String::from("Content-Type non JSON refusé"))
    }
}

async fn read_bounded_body(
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
        .map_err(|_| String::from("lecture du corps HTTP interrompue"))?
    {
        if out.len().saturating_add(chunk.len()) > max_bytes {
            return Err(format!("corps HTTP supérieur à {max_bytes} octets"));
        }
        out.extend_from_slice(&chunk);
    }
    if out.is_empty() {
        return Err(String::from("corps HTTP 200 vide"));
    }
    Ok(out)
}

#[derive(Debug, Clone, Copy)]
struct CatalogDnsResolver;

impl reqwest::dns::Resolve for CatalogDnsResolver {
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
                    "catalogue endpoint resolved to a forbidden SSRF/IMDS/link-local IP",
                ))
                    as Box<dyn std::error::Error + Send + Sync>);
            }
            let addrs: reqwest::dns::Addrs = Box::new(allowed.into_iter());
            Ok(addrs)
        })
    }
}

fn is_valid_model_id(raw: &str) -> bool {
    !raw.is_empty() && raw.len() <= 256 && !raw.chars().any(char::is_control)
}

fn extract_capabilities(val: Option<&serde_json::Value>) -> Vec<String> {
    let mut out = Vec::new();
    let Some(val) = val else {
        return vec![String::from("text"), String::from("streaming")];
    };
    match val {
        serde_json::Value::Array(items) => {
            for item in items.iter().take(32) {
                if let Some(cap) = item.as_str().map(str::trim)
                    && !cap.is_empty()
                    && cap.len() <= 48
                    && !cap.chars().any(char::is_control)
                    && !out.iter().any(|existing: &String| existing == cap)
                {
                    out.push(cap.to_owned());
                }
            }
        }
        serde_json::Value::Object(map) => {
            for (k, v) in map.iter().take(32) {
                if v.as_bool() == Some(true)
                    && !k.is_empty()
                    && k.len() <= 48
                    && !k.chars().any(char::is_control)
                {
                    out.push(k.clone());
                }
            }
        }
        _ => {}
    }
    if out.is_empty() {
        out.push(String::from("text"));
    }
    out
}

fn humanize_model_id(id: &str) -> String {
    let tail = id.rsplit('/').next().unwrap_or(id);
    let words: Vec<String> = tail
        .split(['-', '_'])
        .filter(|part| !part.is_empty())
        .map(|part| {
            let mut chars = part.chars();
            match chars.next() {
                Some(first) if first.is_ascii_alphabetic() => {
                    let mut out = first.to_ascii_uppercase().to_string();
                    out.push_str(chars.as_str());
                    out
                }
                _ => part.to_owned(),
            }
        })
        .collect();
    if words.is_empty() {
        id.to_owned()
    } else {
        words.join(" ")
    }
}

fn humanize_provider_label(kind: &str) -> String {
    match kind.trim().to_ascii_lowercase().as_str() {
        "aifm_relay" => String::from("OVPT Cloud (C14)"),
        "google_gemini" | "google_vertex" => String::from("Google Gemini"),
        "openai" | "openai_compatible" => String::from("OpenAI"),
        "anthropic" | "anthropic_compatible" => String::from("Anthropic"),
        "mistral" => String::from("Mistral AI"),
        "xai" => String::from("xAI (Grok)"),
        "ollama" => String::from("Ollama (local)"),
        "vllm" => String::from("vLLM"),
        other if !other.is_empty() => other.to_owned(),
        _ => String::from("Fournisseur actif"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ux26_web_catalog_parser_normalizes_openai_and_ovpt_and_rejects_ssrf() {
        let oai = br#"{"data":[{"id":"astra-6.3","owned_by":"OVPT Cloud (C14)","context_window":200000,"capabilities":["text","streaming","tools","reasoning","vision"]}]}"#;
        let parsed = parse_dynamic_models_catalog_json(
            oai,
            "c14_gateway_live",
            String::from("2026-12-26T17:00:00Z"),
            true,
        )
        .expect("parse oai");
        assert_eq!(parsed.default_model_id.as_deref(), Some("astra-6.3"));
        assert_eq!(
            parsed.models.first().map(|m| m.display_name.as_str()),
            Some("Astra 6.3")
        );
        assert!(parsed.policy_locked);

        assert!(
            validate_models_catalog_url("https://engine-v1.ovpt-aifm.svc.cluster.local:8447")
                .is_ok()
        );
        assert!(validate_models_catalog_url("http://127.0.0.1:8080/v1/models").is_ok());
        assert!(
            validate_models_catalog_url("http://engine-v1.ovpt-aifm.svc.cluster.local:8447")
                .is_err()
        );
        assert!(validate_models_catalog_url("https://169.254.169.254/v1/models").is_err());
    }

    #[test]
    fn aui_3512_fallback_filters_non_active_subject_status_and_state_before_dedup() {
        // (a) Modèles distincts avec statuts active / revoked / suspended / disabled / autre.
        let payload_distinct = serde_json::json!({
            "profiles": [
                {
                    "model": "model-revoked-subject",
                    "provider_kind": "openai",
                    "subject_status": "revoked"
                },
                {
                    "model": "model-suspended-subject",
                    "provider_kind": "anthropic",
                    "subject_status": "suspended"
                },
                {
                    "model": "model-disabled-state",
                    "provider_kind": "mistral",
                    "state": "disabled"
                },
                {
                    "model": "model-other-status",
                    "provider_kind": "openai",
                    "subject_status": "archived"
                },
                {
                    "model": "model-null-subject-revoked-state",
                    "provider_kind": "openai",
                    "subject_status": null,
                    "state": "revoked"
                },
                {
                    "model": "astra-6.3",
                    "provider_kind": "aifm_relay",
                    "max_context_tokens": 200_000
                },
                {
                    "model": "claude-haiku-5-5",
                    "provider_kind": "anthropic",
                    "subject_status": "active",
                    "max_context_tokens": 128_000
                }
            ]
        });

        let models_a = build_models_from_provider_profiles_value_filtered(&payload_distinct, None);
        let ids_a: Vec<&str> = models_a.iter().map(|m| m.id.as_str()).collect();
        assert_eq!(ids_a, vec!["astra-6.3", "claude-haiku-5-5"]);
        assert!(models_a.first().is_some_and(|m| m.is_default));
        assert!(models_a.get(1).is_some_and(|m| !m.is_default));

        // (b) Deux profils du même modèle : le premier révoqué (et un autre suspendu),
        // le suivant actif -> le modèle reste disponible via le profil actif.
        let payload_same_model = serde_json::json!({
            "profiles": [
                {
                    "model": "astra-6.3",
                    "provider_kind": "openai",
                    "subject_status": "revoked",
                    "max_context_tokens": 32_000
                },
                {
                    "model": "astra-6.3",
                    "provider_kind": "mistral",
                    "subject_status": "suspended",
                    "max_context_tokens": 64_000
                },
                {
                    "model": "astra-6.3",
                    "provider_kind": "aifm_relay",
                    "subject_status": "active",
                    "max_context_tokens": 200_000
                }
            ]
        });

        let models_b =
            build_models_from_provider_profiles_value_filtered(&payload_same_model, None);
        assert_eq!(models_b.len(), 1);
        let entry = models_b.first().expect("active profile kept");
        assert_eq!(entry.id, "astra-6.3");
        assert_eq!(entry.provider, "OVPT Cloud (C14)");
        assert_eq!(entry.context_window, Some(200_000));
        assert!(entry.is_default);
    }

    #[test]
    fn airgap_platform_shared_profile_ids_resolution_and_strict_filtering() {
        assert_eq!(
            DEFAULT_AIRGAP_PLATFORM_SHARED_PROFILE_ID.to_string(),
            "a17a8800-0000-4000-8000-000000000001"
        );
        // Cloud/OSS default (neither var set) -> empty (100% #120 fail-closed)
        assert!(resolve_platform_shared_profile_ids_from_lookup(None, &|_| None).is_empty());
        // Airgap default when UNLEASH_PLATFORM_SHARED_PROFILE_IDS unset
        let airgap_default = resolve_platform_shared_profile_ids_from_lookup(None, &|k| {
            (k == "OVPT_STACK").then(|| String::from("AIRGAP"))
        });
        assert_eq!(
            airgap_default,
            vec![DEFAULT_AIRGAP_PLATFORM_SHARED_PROFILE_ID]
        );
        // Explicit "" or "none" disables even on airgap
        for disable in ["", "   ", "none", "NONE"] {
            let disabled = resolve_platform_shared_profile_ids_from_lookup(None, &|k| match k {
                "OVPT_STACK" => Some(String::from("airgap")),
                "UNLEASH_PLATFORM_SHARED_PROFILE_IDS" => Some(String::from(disable)),
                _ => None,
            });
            assert!(disabled.is_empty(), "disable={disable:?} must yield empty");
        }
        // Explicit CSV allowlist deduplicates and ignores invalid UUIDs
        let extra = Uuid::from_u128(0xa17a_8800_0000_4000_8000_0000_0000_0002);
        let explicit = resolve_platform_shared_profile_ids_from_lookup(None, &|k| {
            (k == "UNLEASH_PLATFORM_SHARED_PROFILE_IDS").then(|| {
                format!(
                    " {DEFAULT_AIRGAP_PLATFORM_SHARED_PROFILE_ID} , not-a-uuid , {extra} , {DEFAULT_AIRGAP_PLATFORM_SHARED_PROFILE_ID} "
                )
            })
        });
        assert_eq!(
            explicit,
            vec![DEFAULT_AIRGAP_PLATFORM_SHARED_PROFILE_ID, extra]
        );

        // Strict filtering: retains ONLY active allowlisted profile, drops tenant profiles & revoked
        let payload = serde_json::json!({
            "profiles": [
                {
                    "profile_id": "a17a8800-0000-4000-8000-000000000001",
                    "model": "nemotron-3.5-bolt-e2b",
                    "provider_kind": "vllm",
                    "subject_status": "active"
                },
                {
                    "profile_id": "00000000-0000-4000-8000-00000000b001",
                    "model": "company-b-secret-model",
                    "provider_kind": "openai_compatible",
                    "subject_status": "active"
                },
                {
                    "profile_id": extra.to_string(),
                    "model": "revoked-platform-model",
                    "provider_kind": "vllm",
                    "subject_status": "revoked"
                }
            ]
        });
        let filtered =
            build_models_from_provider_profiles_value_filtered(&payload, Some(&explicit));
        assert_eq!(filtered.len(), 1);
        assert_eq!(
            filtered.first().map(|m| m.id.as_str()),
            Some("nemotron-3.5-bolt-e2b")
        );
    }
}
