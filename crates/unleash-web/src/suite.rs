// SPDX-License-Identifier: Apache-2.0
//! Contrats inter-services M321 pour `unleash-web` (`LEV-04`, `LEV-01`, `LEV-18`).
//!
//! - `GET /api/v1/suite/pending-summary` : résumé canonique `SuitePendingSummary`
//!   consolidant les 4 files locales (approbations AI-Guard, actions à réconcilier,
//!   alertes actives et décisions de missions).
//! - `POST /api/v1/command/PublishArtifactToDam` : publication documentaire sécurisée
//!   vers DAM (avec allowlist serveur anti-SSRF, isolation Airgap et repli structuré Scribe).
//! - `POST /api/v1/command/PromoteSkillToAifm` : promotion d'un brouillon de compétence
//!   Unleash vers le catalogue gouverné AIFM (`{ skill_slug, version, source_app, manifest }`).

use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};

use chrono::Utc;
use http::HeaderMap;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use subtle::ConstantTimeEq as _;
use url::Url;
use uuid::Uuid;

use crate::error::HttpApiError;

/// En-tête d'authentification inter-services BFF (`M321-INTERSERVICE-CONTRACTS.md` §9.1).
pub const SUITE_BRIDGE_TOKEN_HEADER: &str = "x-ovpt-suite-bridge-token";
/// En-tête propageant l'identité utilisateur (`sub`) sur appels inter-services BFF (§9.1).
pub const SUITE_ACTOR_SUB_HEADER: &str = "x-ovpt-actor-sub";
/// En-tête canonique de preuve MFA Step-Up (§9.1).
pub const MFA_STEP_UP_HEADER: &str = "x-aiguard-step-up";

/// Taille maximale du contenu Markdown accepté pour `PublishArtifactToDam` (1,5 Mio).
pub const MAX_PUBLISH_ARTIFACT_CONTENT_BYTES: usize = 1_572_864;
/// Taille maximale d'un manifeste de compétence accepté pour `PromoteSkillToAifm` (512 Kio).
pub const MAX_SKILL_MANIFEST_BYTES: usize = 524_288;
/// Nombre maximal d'éléments renvoyés dans `SuitePendingSummary.items`.
pub const MAX_PENDING_SUMMARY_ITEMS: usize = 100;

/// Compteur agrégé par catégorie dans [`SuitePendingSummary`].
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct SuitePendingBucket {
    /// Catégorie canonique (`approval`, `reconciliation`, `alert`, `mission_decision`).
    pub kind: String,
    /// Nombre d'éléments en attente dans cette catégorie.
    pub count: usize,
    /// Chemin relatif cible dans l'interface Unleash.
    pub target_path: String,
}

/// Élément actionnable individuel dans [`SuitePendingSummary`].
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct SuitePendingItem {
    /// Identifiant unique de l'élément.
    pub id: String,
    /// Catégorie canonique (`approval`, `reconciliation`, `alert`, `mission_decision`).
    pub kind: String,
    /// Titre lisible destiné à l'opérateur.
    pub title: String,
    /// Espace de travail ou projet associé.
    pub workspace: String,
    /// Priorité (`high`, `normal`, `low`).
    pub priority: String,
    /// Horodatage ISO-8601 UTC de création.
    pub created_at: String,
    /// Horodatage ISO-8601 UTC d'expiration éventuelle.
    pub expires_at: Option<String>,
    /// Chemin relatif profond dans Unleash.
    pub target_path: String,
    /// Acteur ou origine associée.
    pub actor: String,
}

/// Résumé JSON canonique `SuitePendingSummary` (`M321-INTERSERVICE-CONTRACTS.md` §3.1).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct SuitePendingSummary {
    /// Identifiant d'application fixe (`"unleash"`).
    pub app: String,
    /// Nombre total d'éléments en attente.
    pub total_pending: usize,
    /// Nombre d'éléments de priorité `"high"`.
    pub urgent_count: usize,
    /// Répartition par file.
    pub buckets: Vec<SuitePendingBucket>,
    /// Liste triée par urgence décroissante puis horodatage décroissant.
    pub items: Vec<SuitePendingItem>,
    /// Horodatage ISO-8601 UTC de génération.
    pub generated_at: String,
}

/// Requête canonique de `POST /api/v1/command/PublishArtifactToDam` (`LEV-01`).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PublishArtifactToDamRequest {
    /// Identifiant ou slug d'espace DAM cible.
    pub dam_workspace_id: String,
    /// Dossier DAM cible optionnel.
    #[serde(default)]
    pub folder_id: Option<String>,
    /// Titre du livrable à publier.
    pub title: String,
    /// Format demandé (`md`, `docx` ou `pdf`).
    #[serde(default = "default_artifact_format")]
    pub format: String,
    /// Contenu Markdown du rapport ou de la synthèse.
    pub content_markdown: String,
    /// Déclenche la réindexation AIFM après publication si pris en charge.
    #[serde(default)]
    pub reindex_aifm: bool,
    /// Indique si l'utilisateur souhaite ouvrir le document dans Scribe.
    #[serde(default = "default_true")]
    pub open_in_scribe: bool,
    /// Identifiant de corrélation optionnel.
    #[serde(default)]
    pub correlation_id: Option<String>,
}

fn default_artifact_format() -> String {
    String::from("md")
}

const fn default_true() -> bool {
    true
}

/// Paramètres Scribe structurés renvoyés en mode `deep_link_fallback` (`LEV-01` / `LEV-16`).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ScribeFallbackParams {
    /// Application source (`"unleash"`).
    pub from: String,
    /// Action Scribe (`"publish"`).
    pub action: String,
    /// Titre pré-rempli (`q`).
    pub q: String,
    /// Espace DAM cible (`ws`).
    pub ws: String,
}

/// Réponse de `POST /api/v1/command/PublishArtifactToDam`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct PublishArtifactToDamResponse {
    /// Statut de publication (`"published"`, `"queued"`, ou `"deep_link_fallback"`).
    pub status: String,
    /// Mode d'exécution (`"server_bridge"` ou `"deep_link_fallback"`).
    pub mode: String,
    /// Identifiant d'actif DAM créé lorsque le bridge serveur est actif.
    pub asset_id: Option<String>,
    /// Identifiant d'espace DAM cible.
    pub dam_workspace_id: String,
    /// Titre publié.
    pub title: String,
    /// Format demandé.
    pub format: String,
    /// Paramètres de repli structuré Scribe.
    pub scribe_params: ScribeFallbackParams,
    /// Identifiant de corrélation d'audit.
    pub correlation_id: String,
    /// Horodatage ISO-8601 UTC.
    pub audited_at: String,
}

/// Contrat JSON canonique de promotion de compétence vers AIFM (`LEV-18`).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct PromoteSkillContract {
    /// Slug de la compétence promue.
    pub skill_slug: String,
    /// Version du brouillon/compétence.
    pub version: String,
    /// Application d'origine (toujours `"unleash"`).
    pub source_app: String,
    /// Manifeste structuré de la compétence.
    pub manifest: Value,
}

/// Requête de `POST /api/v1/command/PromoteSkillToAifm` (`LEV-18`).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PromoteSkillToAifmRequest {
    /// Slug de la compétence.
    pub skill_slug: String,
    /// Version cible.
    pub version: String,
    /// Application source (doit être `"unleash"` ou omise).
    #[serde(default)]
    pub source_app: Option<String>,
    /// Manifeste structuré de la compétence.
    pub manifest: Value,
    /// Identifiant de corrélation optionnel.
    #[serde(default)]
    pub correlation_id: Option<String>,
}

/// Réponse de `POST /api/v1/command/PromoteSkillToAifm`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct PromoteSkillToAifmResponse {
    /// Statut (`"promoted"` ou `"deep_link_fallback"`).
    pub status: String,
    /// Mode d'exécution (`"server_bridge"` ou `"deep_link_fallback"`).
    pub mode: String,
    /// Contrat JSON canonique validé.
    pub contract: PromoteSkillContract,
    /// Identifiant de corrélation d'audit.
    pub correlation_id: String,
    /// Horodatage ISO-8601 UTC.
    pub audited_at: String,
}

fn is_safe_slug_or_id(raw: &str, max_len: usize) -> bool {
    let trimmed = raw.trim();
    !trimmed.is_empty()
        && trimmed.len() <= max_len
        && trimmed
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b':'))
}

fn has_control_chars(raw: &str) -> bool {
    raw.chars()
        .any(|c| c.is_control() && c != '\n' && c != '\t')
}

fn normalize_correlation_id(raw: Option<&str>) -> String {
    if let Some(candidate) = raw.map(str::trim)
        && is_safe_slug_or_id(candidate, 128)
    {
        return candidate.to_owned();
    }
    Uuid::new_v4().to_string()
}

/// Valide une requête [`PublishArtifactToDamRequest`] côté serveur (fail-closed).
pub(crate) fn validate_publish_artifact_request(
    req: &PublishArtifactToDamRequest,
) -> Result<(), HttpApiError> {
    if !is_safe_slug_or_id(&req.dam_workspace_id, 128) {
        return Err(HttpApiError::bad_request(
            "dam_workspace_id invalide (alphanumérique, '-', '_', '.', 1..=128 caractères).",
        ));
    }
    if let Some(ref folder) = req.folder_id
        && !folder.trim().is_empty()
        && !is_safe_slug_or_id(folder, 128)
    {
        return Err(HttpApiError::bad_request("folder_id invalide."));
    }
    let title = req.title.trim();
    if title.is_empty() || title.len() > 256 || title.chars().any(char::is_control) {
        return Err(HttpApiError::bad_request(
            "title invalide (1..=256 caractères sans caractères de contrôle).",
        ));
    }
    if !matches!(req.format.as_str(), "md" | "docx" | "pdf") {
        return Err(HttpApiError::bad_request(
            "format invalide (attendu : md, docx ou pdf).",
        ));
    }
    if req.content_markdown.trim().is_empty()
        || req.content_markdown.len() > MAX_PUBLISH_ARTIFACT_CONTENT_BYTES
        || has_control_chars(&req.content_markdown)
    {
        return Err(HttpApiError::bad_request(
            "content_markdown invalide ou trop volumineux (plafond 1,5 Mio).",
        ));
    }
    Ok(())
}

/// Valide une requête [`PromoteSkillToAifmRequest`] côté serveur (fail-closed).
pub(crate) fn validate_promote_skill_request(
    req: &PromoteSkillToAifmRequest,
) -> Result<PromoteSkillContract, HttpApiError> {
    if !is_safe_slug_or_id(&req.skill_slug, 128) {
        return Err(HttpApiError::bad_request("skill_slug invalide."));
    }
    if !is_safe_slug_or_id(&req.version, 64) {
        return Err(HttpApiError::bad_request("version invalide."));
    }
    if let Some(ref src) = req.source_app
        && src.trim() != "unleash"
    {
        return Err(HttpApiError::bad_request(
            "source_app doit valoir \"unleash\".",
        ));
    }
    if !req.manifest.is_object() {
        return Err(HttpApiError::bad_request(
            "manifest doit être un objet JSON structuré.",
        ));
    }
    let serialized_len =
        serde_json::to_vec(&req.manifest).map_or(MAX_SKILL_MANIFEST_BYTES + 1, |bytes| bytes.len());
    if serialized_len > MAX_SKILL_MANIFEST_BYTES {
        return Err(HttpApiError::payload_too_large(MAX_SKILL_MANIFEST_BYTES));
    }
    Ok(PromoteSkillContract {
        skill_slug: req.skill_slug.trim().to_owned(),
        version: req.version.trim().to_owned(),
        source_app: String::from("unleash"),
        manifest: req.manifest.clone(),
    })
}

fn is_forbidden_metadata_or_special_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => is_forbidden_v4(v4),
        IpAddr::V6(v6) => is_forbidden_v6(v6),
    }
}

fn is_forbidden_v4(v4: Ipv4Addr) -> bool {
    v4.is_private()
        || v4.is_loopback()
        || v4.is_link_local()
        || v4.is_unspecified()
        || v4.is_broadcast()
        || v4.is_multicast()
        || v4.octets()[0] == 0
}

fn is_forbidden_v6(v6: Ipv6Addr) -> bool {
    if let Some(mapped) = v6.to_ipv4_mapped() {
        return is_forbidden_v4(mapped);
    }
    let seg0 = v6.segments()[0];
    let is_link_local = (seg0 & 0xffc0) == 0xfe80;
    let is_unique_local = (seg0 & 0xfe00) == 0xfc00;
    v6.is_loopback() || v6.is_unspecified() || v6.is_multicast() || is_link_local || is_unique_local
}

fn is_public_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => !is_forbidden_v4(v4),
        IpAddr::V6(v6) => {
            if let Some(mapped) = v6.to_ipv4_mapped() {
                return !is_forbidden_v4(mapped);
            }
            !is_forbidden_v6(v6)
        }
    }
}

fn has_dns_tld(host: &str, tld: &str) -> bool {
    host.rsplit_once('.')
        .is_some_and(|(prefix, suffix)| !prefix.is_empty() && suffix.eq_ignore_ascii_case(tld))
}

fn is_internal_or_airgap_host(host: &str) -> bool {
    host.ends_with(".svc.cluster.local")
        || has_dns_tld(host, "svc")
        || host.ends_with(".home.arpa")
        || host.ends_with(".internal")
        || has_dns_tld(host, "local")
        || host.contains("-airgap.")
        || host.contains(".airgap.")
}

fn is_cloud_origin_host(host: &str) -> bool {
    host.contains(".cloud.") || host.starts_with("cloud.") || has_dns_tld(host, "cloud")
}

/// Valide une URL de service pair côté serveur contre tout SSRF, contournement Airgap
/// ou sortie d'allowlist (`M321-INTERSERVICE-CONTRACTS.md` §0 & §9.1 — strictement fail-closed).
///
/// # Errors
/// Retourne une description lisible si l'URL est malformée, hors allowlist, cible une adresse
/// privée/loopback/link-local/métadonnées ou viole l'isolation Airgap.
pub fn validate_suite_bridge_url(
    raw_url: &str,
    airgap_enforced: bool,
    allowlist_hosts: &[String],
) -> Result<Url, String> {
    let trimmed = raw_url.trim();
    if trimmed.is_empty() || trimmed.len() > 1024 {
        return Err(String::from("URL bridge vide ou trop longue."));
    }
    let normalized_allowlist: Vec<String> = allowlist_hosts
        .iter()
        .map(|entry| entry.trim().trim_end_matches('.').to_ascii_lowercase())
        .filter(|entry| !entry.is_empty())
        .collect();
    if normalized_allowlist.is_empty() {
        return Err(String::from(
            "Allowlist serveur UNLEASH_SUITE_BRIDGE_ALLOWLIST absente ou vide (fail-closed anti-SSRF).",
        ));
    }

    let parsed = Url::parse(trimmed).map_err(|_| String::from("URL bridge malformée."))?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err(String::from(
            "Schéma URL bridge interdit (seuls http/https sont autorisés).",
        ));
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err(String::from(
            "Identifiants intégrés (userinfo) interdits dans l'URL bridge.",
        ));
    }
    let Some(raw_host) = parsed.host_str() else {
        return Err(String::from("Hôte URL bridge absent."));
    };
    let host = raw_host
        .trim_start_matches('[')
        .trim_end_matches(']')
        .trim_end_matches('.')
        .to_ascii_lowercase();
    if host.is_empty() {
        return Err(String::from("Hôte URL bridge vide."));
    }

    if let Ok(ip) = host.parse::<IpAddr>() {
        if is_forbidden_metadata_or_special_ip(ip) {
            return Err(String::from(
                "Adresse IP privée, loopback, link-local ou métadonnées interdite (anti-SSRF).",
            ));
        }
        if airgap_enforced && is_public_ip(ip) {
            return Err(String::from(
                "Adresse IP publique interdite en mode Airgap.",
            ));
        }
    } else if airgap_enforced {
        if host == "localhost" || host.ends_with(".localhost") {
            return Err(String::from(
                "Hôte loopback localhost refusé en mode Airgap.",
            ));
        }
        if is_cloud_origin_host(&host) {
            return Err(String::from(
                "Origine .cloud. strictement refusée en mode Airgap.",
            ));
        }
        if !is_internal_or_airgap_host(&host) {
            return Err(String::from(
                "Hôte externe refusé en mode Airgap (isolation stricte).",
            ));
        }
    }

    if !normalized_allowlist.iter().any(|entry| entry == &host) {
        return Err(String::from(
            "Hôte URL bridge absent de l'allowlist serveur.",
        ));
    }

    Ok(parsed)
}

/// Lit le jeton partagé d'authentification inter-services depuis `OVPT_SUITE_BRIDGE_TOKEN`.
#[must_use]
pub fn read_suite_bridge_token_from_env() -> Option<String> {
    std::env::var("OVPT_SUITE_BRIDGE_TOKEN")
        .ok()
        .map(|raw| raw.trim().to_owned())
        .filter(|s| !s.is_empty())
}

/// Vérifie en temps constant l'en-tête `X-OVPT-Suite-Bridge-Token` face au secret attendu,
/// ainsi que la présence d'un `X-OVPT-Actor-Sub` sain (fail-closed `401` si secret absent).
pub(crate) fn verify_suite_bridge_headers(
    headers: &HeaderMap,
    expected_token: Option<&str>,
) -> Result<String, HttpApiError> {
    let Some(expected) = expected_token.map(str::trim).filter(|s| !s.is_empty()) else {
        return Err(HttpApiError::unauthorized(
            "OVPT_SUITE_BRIDGE_TOKEN non configuré (authentification inter-services fail-closed).",
        ));
    };
    let provided = headers
        .get(SUITE_BRIDGE_TOKEN_HEADER)
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            HttpApiError::unauthorized("En-tête X-OVPT-Suite-Bridge-Token manquant ou invalide.")
        })?;
    let eq = provided.len() == expected.len()
        && bool::from(provided.as_bytes().ct_eq(expected.as_bytes()));
    if !eq {
        return Err(HttpApiError::unauthorized(
            "Jeton X-OVPT-Suite-Bridge-Token invalide.",
        ));
    }
    let actor_sub = headers
        .get(SUITE_ACTOR_SUB_HEADER)
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty() && s.len() <= 160 && !s.chars().any(char::is_control))
        .ok_or_else(|| {
            HttpApiError::unauthorized("En-tête X-OVPT-Actor-Sub manquant ou invalide.")
        })?;
    Ok(actor_sub.to_owned())
}

/// Requête canonique `POST /api/v1/command/SendArtifactToHector` (`LEV-07`, `W-04`).
#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SendArtifactToHectorRequest {
    /// Identifiant de la mission Hector cible.
    pub mission_id: String,
    /// Titre de l'artefact/rapport remonté dans Hector.
    pub title: String,
    /// Contenu Markdown du rapport ou de la synthèse.
    pub content_markdown: String,
    /// Type logique optionnel (`report`, `diff`, `summary`).
    #[serde(default = "default_artifact_kind")]
    pub artifact_kind: String,
    /// Espace de travail logique optionnel.
    #[serde(default)]
    pub workspace: Option<String>,
    /// Identifiant de run Unleash optionnel (`R-05` — transmis à Hector).
    #[serde(default)]
    pub run_id: Option<String>,
    /// Identifiant de corrélation optionnel.
    #[serde(default)]
    pub correlation_id: Option<String>,
}

fn default_artifact_kind() -> String {
    String::from("report")
}

/// Paramètres structurés de repli deep-link Hector lorsque le bridge serveur n'est pas configuré.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct HectorFallbackParams {
    /// Application source (`unleash`).
    pub from: String,
    /// Action canonique (`attach`).
    pub action: String,
    /// Identifiant de mission cible.
    pub inspect: String,
    /// Titre de l'artefact.
    pub q: String,
    /// Espace de travail logique.
    pub ws: String,
}

/// Réponse canonique de `POST /api/v1/command/SendArtifactToHector`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct SendArtifactToHectorResponse {
    /// Statut (`ingested` ou `deep_link_fallback`).
    pub status: String,
    /// Mode utilisé (`server_bridge` ou `deep_link_fallback`).
    pub mode: String,
    /// Identifiant de mission Hector cible.
    pub mission_id: String,
    /// Identifiant d'artefact retourné par Hector lorsqu'ingéré côté serveur.
    pub artifact_id: Option<String>,
    /// Titre normalisé.
    pub title: String,
    /// Paramètres structurés de repli deep-link Hector.
    pub hector_params: HectorFallbackParams,
    /// Identifiant de corrélation d'audit.
    pub correlation_id: String,
    /// Horodatage UTC de la réponse.
    pub audited_at: String,
}

/// Valide une requête [`SendArtifactToHectorRequest`] côté serveur (fail-closed).
pub(crate) fn validate_send_artifact_to_hector_request(
    req: &SendArtifactToHectorRequest,
) -> Result<(), HttpApiError> {
    if !is_safe_slug_or_id(&req.mission_id, 128) {
        return Err(HttpApiError::bad_request("mission_id invalide."));
    }
    let title = req.title.trim();
    if title.is_empty() || title.len() > 240 || title.chars().any(char::is_control) {
        return Err(HttpApiError::bad_request(
            "title invalide (1..240 caractères).",
        ));
    }
    if !matches!(req.artifact_kind.as_str(), "report" | "diff" | "summary") {
        return Err(HttpApiError::bad_request(
            "artifact_kind invalide (valeurs autorisées : report, diff, summary).",
        ));
    }
    if let Some(ref ws) = req.workspace
        && !is_safe_slug_or_id(ws, 128)
    {
        return Err(HttpApiError::bad_request("workspace invalide."));
    }
    if let Some(ref run_id) = req.run_id
        && !run_id.trim().is_empty()
        && !is_safe_slug_or_id(run_id, 128)
    {
        return Err(HttpApiError::bad_request("run_id invalide."));
    }
    if req.content_markdown.trim().is_empty()
        || req.content_markdown.len() > MAX_PUBLISH_ARTIFACT_CONTENT_BYTES
    {
        return Err(HttpApiError::bad_request(
            "content_markdown invalide ou trop volumineux (plafond 1,5 Mio).",
        ));
    }
    Ok(())
}

/// Construit une réponse [`SendArtifactToHectorResponse`] en mode repli structuré Hector.
#[must_use]
pub fn build_send_artifact_to_hector_fallback(
    req: &SendArtifactToHectorRequest,
) -> SendArtifactToHectorResponse {
    let correlation_id = normalize_correlation_id(req.correlation_id.as_deref());
    let mission_id = req.mission_id.trim().to_owned();
    let title = req.title.trim().to_owned();
    let ws = req
        .workspace
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("default")
        .to_owned();
    SendArtifactToHectorResponse {
        status: String::from("deep_link_fallback"),
        mode: String::from("deep_link_fallback"),
        mission_id: mission_id.clone(),
        artifact_id: None,
        title: title.clone(),
        hector_params: HectorFallbackParams {
            from: String::from("unleash"),
            action: String::from("attach"),
            inspect: mission_id,
            q: title,
            ws,
        },
        correlation_id,
        audited_at: Utc::now().to_rfc3339(),
    }
}

/// Construit le corps JSON canonique pour `POST {hector}/v1/missions/{id}/artifacts/ingest` (`R-05`).
///
/// N'inclut que les champs attendus par `MissionArtifactIngestRequest` côté Hector (`run_id`,
/// `source_app`, `title`, `kind`, `content_markdown`), le `correlation_id` étant déjà transmis
/// dans l'en-tête `X-OVPT-Correlation-Id`.
#[must_use]
pub fn build_hector_mission_artifact_ingest_payload(
    req: &SendArtifactToHectorRequest,
    fallback: &SendArtifactToHectorResponse,
) -> Value {
    let run_id = req
        .run_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(&fallback.correlation_id);
    serde_json::json!({
        "run_id": run_id,
        "source_app": "unleash",
        "title": fallback.title,
        "kind": req.artifact_kind,
        "content_markdown": req.content_markdown,
    })
}

/// Requête canonique `POST /api/v1/suite/workspaces/provision` (`LEV-18`, `R-02`).
#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SuiteProvisionWorkspaceRequest {
    /// Slug unique de l'espace provisionné.
    pub slug: String,
    /// Nom d'affichage optionnel (défaut = `slug`).
    #[serde(default)]
    pub display_name: Option<String>,
    /// Groupe `IdP` associé optionnel.
    #[serde(default)]
    pub idp_group: Option<String>,
    /// Profil de sécurité optionnel (ex. `strict`, `airgap`, `standard`).
    #[serde(default)]
    pub security_profile: Option<String>,
    /// Applications cibles déclarées dans le fan-out suite.
    #[serde(default)]
    pub apps: Vec<String>,
    /// Clé d'idempotence optionnelle propagée par l'orchestrateur.
    #[serde(default)]
    pub idempotency_key: Option<String>,
}

/// Enregistrement interne d'un espace provisionné côté Unleash (`R-02`).
#[derive(Debug, Clone)]
pub(crate) struct SuiteProvisionedWorkspaceRecord {
    pub(crate) display_name: String,
    pub(crate) idp_group: Option<String>,
    pub(crate) security_profile: Option<String>,
    pub(crate) idempotency_key: String,
}

/// Réponse canonique `POST /api/v1/suite/workspaces/provision` (`201 created` / `200 already_exists`).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct SuiteProvisionWorkspaceResponse {
    /// Application répondante (`unleash`).
    pub app: String,
    /// Statut idempotent (`created` ou `already_exists`).
    pub status: String,
    /// Slug normalisé de l'espace.
    pub slug: String,
    /// Nom d'affichage retenu.
    pub display_name: String,
    /// Groupe `IdP` associé.
    pub idp_group: Option<String>,
    /// Profil de sécurité appliqué.
    pub security_profile: Option<String>,
    /// Clé d'idempotence retenue.
    pub idempotency_key: String,
    /// Acteur ayant déclenché le provisionnement.
    pub actor_sub: String,
    /// Identifiant de corrélation d'audit.
    pub correlation_id: String,
    /// Horodatage ISO-8601 UTC.
    pub audited_at: String,
}

/// Valeurs normalisées et validées d'une requête [`SuiteProvisionWorkspaceRequest`].
pub(crate) struct ValidatedProvisionWorkspace {
    pub(crate) slug: String,
    pub(crate) display_name: String,
    pub(crate) idp_group: Option<String>,
    pub(crate) security_profile: Option<String>,
    pub(crate) idempotency_key: String,
}

/// Valide une requête [`SuiteProvisionWorkspaceRequest`] côté serveur (fail-closed).
pub(crate) fn validate_provision_workspace_request(
    req: &SuiteProvisionWorkspaceRequest,
) -> Result<ValidatedProvisionWorkspace, HttpApiError> {
    let slug = req.slug.trim().to_ascii_lowercase();
    let slug_starts_ok = slug
        .bytes()
        .next()
        .is_some_and(|b| b.is_ascii_alphanumeric());
    if !slug_starts_ok || !is_safe_slug_or_id(&slug, 128) || slug.contains(':') {
        return Err(HttpApiError::bad_request(
            "slug invalide (alphanumérique, '-', '_', '.', 1..=128 caractères).",
        ));
    }
    let display_name = match req.display_name.as_deref().map(str::trim) {
        Some(name) if !name.is_empty() => {
            if name.len() > 200 || name.chars().any(char::is_control) {
                return Err(HttpApiError::bad_request(
                    "display_name invalide (1..=200 caractères sans contrôle).",
                ));
            }
            name.to_owned()
        }
        _ => slug.clone(),
    };
    let clean_opt = |raw: Option<&str>, field: &str| -> Result<Option<String>, HttpApiError> {
        let Some(trimmed) = raw.map(str::trim).filter(|s| !s.is_empty()) else {
            return Ok(None);
        };
        if trimmed.len() > 160 || trimmed.chars().any(char::is_control) {
            return Err(HttpApiError::bad_request(format!("{field} invalide.")));
        }
        Ok(Some(trimmed.to_owned()))
    };
    let idp_group = clean_opt(req.idp_group.as_deref(), "idp_group")?;
    let security_profile = clean_opt(req.security_profile.as_deref(), "security_profile")?;
    let idempotency_key = clean_opt(req.idempotency_key.as_deref(), "idempotency_key")?
        .unwrap_or_else(|| format!("prov-unleash-{slug}"));
    if req.apps.len() > 16
        || req
            .apps
            .iter()
            .any(|a| a.trim().is_empty() || a.len() > 32 || a.chars().any(char::is_control))
    {
        return Err(HttpApiError::bad_request("apps invalide."));
    }
    Ok(ValidatedProvisionWorkspace {
        slug,
        display_name,
        idp_group,
        security_profile,
        idempotency_key,
    })
}

/// Requête canonique `POST /api/v1/suite/emergency-revoke` (`LEV-18`, `B-07`).
#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SuiteEmergencyRevokeRequest {
    /// Identifiant du sujet cible (forme canonique).
    #[serde(default)]
    pub subject: Option<String>,
    /// Alias accepté pour le sujet cible (`target_subject`).
    #[serde(default)]
    pub target_subject: Option<String>,
    /// Confirmation explicite du sujet cible (anti-erreur humaine).
    pub confirm_subject: String,
    /// Motif d'audit obligatoire (>= 5 caractères).
    pub reason: String,
    /// Reçu de révocation propagé depuis l'orchestrateur (`ai-guard`).
    #[serde(default)]
    pub revocation_receipt_id: Option<String>,
    /// Identifiant de corrélation d'audit.
    #[serde(default)]
    pub correlation_id: Option<String>,
}

/// Réponse canonique `POST /api/v1/suite/emergency-revoke`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct SuiteEmergencyRevokeResponse {
    /// Application répondante (`unleash`).
    pub app: String,
    /// Statut de la révocation (`revoked`).
    pub status: String,
    /// Sujet révoqué.
    pub subject: String,
    /// Nombre de sessions locales actives révoquées.
    pub sessions_revoked: usize,
    /// Reçu d'audit de révocation.
    pub revocation_receipt_id: String,
    /// Acteur ayant déclenché la révocation.
    pub actor_sub: String,
    /// Identifiant de corrélation.
    pub correlation_id: String,
    /// Horodatage UTC de la révocation.
    pub audited_at: String,
}

/// Valide une requête [`SuiteEmergencyRevokeRequest`] et retourne `(subject, reason, receipt_id, correlation_id)`.
pub(crate) fn validate_emergency_revoke_request(
    req: &SuiteEmergencyRevokeRequest,
) -> Result<(String, String, String, String), HttpApiError> {
    let raw_subject = match (
        req.subject
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty()),
        req.target_subject
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty()),
    ) {
        (Some(s), Some(t)) if s != t => {
            return Err(HttpApiError::bad_request(
                "subject et target_subject doivent correspondre lorsqu'ils sont tous deux fournis.",
            ));
        }
        (Some(s), _) | (None, Some(s)) => s,
        (None, None) => {
            return Err(HttpApiError::bad_request(
                "Champ subject (ou target_subject) obligatoire.",
            ));
        }
    };
    if raw_subject.len() > 256 || raw_subject.chars().any(char::is_control) {
        return Err(HttpApiError::bad_request("subject invalide."));
    }
    let confirm = req.confirm_subject.trim();
    if confirm != raw_subject {
        return Err(HttpApiError::bad_request(
            "confirm_subject doit correspondre exactement au sujet cible.",
        ));
    }
    let reason = req.reason.trim();
    if reason.len() < 5 || reason.len() > 512 || reason.chars().any(char::is_control) {
        return Err(HttpApiError::bad_request(
            "reason obligatoire (5..512 caractères).",
        ));
    }
    let receipt_id = req
        .revocation_receipt_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty() && s.len() <= 128 && !s.chars().any(char::is_control))
        .map_or_else(|| format!("rev-unleash-{}", Uuid::new_v4()), str::to_owned);
    let correlation_id = normalize_correlation_id(req.correlation_id.as_deref());
    Ok((
        raw_subject.to_owned(),
        reason.to_owned(),
        receipt_id,
        correlation_id,
    ))
}

/// Vérifie la preuve MFA Step-Up présentée dans [`MFA_STEP_UP_HEADER`].
///
/// Un en-tête absent ou vide exige un step-up (`428`). Toute valeur présente est
/// refusée (`401`) : Unleash ne peut pas vérifier localement les grants opaques
/// émis par AI-Guard, donc la simple présence d'une chaîne non vide n'est pas
/// une preuve. Les révocations inter-sujets passent par le jeton bridge suite.
pub(crate) fn verify_mfa_step_up_proof(headers: &HeaderMap) -> Result<(), HttpApiError> {
    let presented = headers
        .get(MFA_STEP_UP_HEADER)
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|v| !v.is_empty());
    if presented.is_none() {
        return Err(HttpApiError::precondition_required(
            "mfa_step_up_required",
            "MFA_STEP_UP_REQUIRED",
            "Preuve MFA Step-Up requise (X-AIGuard-Step-Up) pour la révocation d'urgence.",
        ));
    }
    Err(HttpApiError::unauthorized(
        "Preuve MFA Step-Up invalide ou non vérifiable.",
    ))
}

/// Indique si un acteur de session peut révoquer `target_subject`.
///
/// La session ne peut révoquer que son propre `actor_label` exact. Un suffixe
/// `:subject` est réservé au chemin bridge : `revoke_by_subject` élargit alors
/// la révocation à tout libellé égal au sujet ou terminé par `:subject`.
#[must_use]
pub(crate) fn session_actor_matches_revoke_subject(
    actor_label: &str,
    target_subject: &str,
) -> bool {
    let actor = actor_label.trim().to_ascii_lowercase();
    let needle = target_subject.trim().to_ascii_lowercase();
    !actor.is_empty() && actor == needle
}

/// Lit l'allowlist d'hôtes pairs depuis `UNLEASH_SUITE_BRIDGE_ALLOWLIST` (séparés par virgules).
pub fn read_suite_bridge_allowlist_from_env() -> Vec<String> {
    std::env::var("UNLEASH_SUITE_BRIDGE_ALLOWLIST")
        .ok()
        .map(|raw| {
            raw.split(',')
                .map(|s| s.trim().trim_end_matches('.').to_ascii_lowercase())
                .filter(|s| !s.is_empty())
                .collect()
        })
        .unwrap_or_default()
}

/// Construit une réponse [`PublishArtifactToDamResponse`] en mode repli structuré Scribe.
#[must_use]
pub fn build_publish_artifact_fallback(
    req: &PublishArtifactToDamRequest,
) -> PublishArtifactToDamResponse {
    let correlation_id = normalize_correlation_id(req.correlation_id.as_deref());
    let ws = req.dam_workspace_id.trim().to_owned();
    let title = req.title.trim().to_owned();
    PublishArtifactToDamResponse {
        status: String::from("deep_link_fallback"),
        mode: String::from("deep_link_fallback"),
        asset_id: None,
        dam_workspace_id: ws.clone(),
        title: title.clone(),
        format: req.format.clone(),
        scribe_params: ScribeFallbackParams {
            from: String::from("unleash"),
            action: String::from("publish"),
            q: title,
            ws,
        },
        correlation_id,
        audited_at: Utc::now().to_rfc3339(),
    }
}

/// Construit une réponse [`PromoteSkillToAifmResponse`] en mode repli structuré AIFM.
#[must_use]
pub fn build_promote_skill_fallback(
    contract: PromoteSkillContract,
    correlation_id: Option<&str>,
) -> PromoteSkillToAifmResponse {
    PromoteSkillToAifmResponse {
        status: String::from("deep_link_fallback"),
        mode: String::from("deep_link_fallback"),
        contract,
        correlation_id: normalize_correlation_id(correlation_id),
        audited_at: Utc::now().to_rfc3339(),
    }
}

fn json_str<'a>(obj: &'a serde_json::Map<String, Value>, key: &str) -> Option<&'a str> {
    obj.get(key)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

fn extract_array<'a>(value: &'a Value, keys: &[&str]) -> &'a [Value] {
    if let Some(arr) = value.as_array() {
        return arr.as_slice();
    }
    if let Some(obj) = value.as_object() {
        for key in keys {
            if let Some(arr) = obj.get(*key).and_then(Value::as_array) {
                return arr.as_slice();
            }
        }
    }
    &[]
}

fn format_timestamp_ms_or_now(
    obj: &serde_json::Map<String, Value>,
    key: &str,
    now: &str,
) -> String {
    if let Some(s) = json_str(obj, key) {
        return s.to_owned();
    }
    if let Some(ms) = obj.get(key).and_then(Value::as_i64)
        && let Some(dt) = chrono::DateTime::from_timestamp_millis(ms)
    {
        return dt.to_rfc3339();
    }
    now.to_owned()
}

fn priority_rank(priority: &str) -> u8 {
    match priority {
        "high" => 0,
        "normal" => 1,
        _ => 2,
    }
}

fn collect_recovery_pending(
    recovery_val: Option<&Value>,
    workspace_fallback: &str,
    actor_fallback: &str,
    generated_at: &str,
    items: &mut Vec<SuitePendingItem>,
) -> (usize, usize) {
    let mut approval_count: usize = 0;
    let mut reconciliation_count: usize = 0;
    let Some(rec_val) = recovery_val else {
        return (0, 0);
    };
    for entry in extract_array(rec_val, &["items", "pending_unknown_actions"]) {
        let Some(obj) = entry.as_object() else {
            continue;
        };
        let Some(id) = json_str(obj, "action_id").or_else(|| json_str(obj, "id")) else {
            continue;
        };
        let state = json_str(obj, "state").unwrap_or("");
        let workspace = json_str(obj, "project_id").unwrap_or(workspace_fallback);
        let created_at = format_timestamp_ms_or_now(obj, "created_at_ms", generated_at);
        let expires_at = json_str(obj, "expires_at").map(str::to_owned);
        let actor = json_str(obj, "actor").unwrap_or(actor_fallback);

        if state == "approval_required" {
            approval_count += 1;
            let title = json_str(obj, "reason")
                .or_else(|| json_str(obj, "title"))
                .unwrap_or("Approbation AI-Guard requise");
            items.push(SuitePendingItem {
                id: id.to_owned(),
                kind: String::from("approval"),
                title: title.to_owned(),
                workspace: workspace.to_owned(),
                priority: String::from("high"),
                created_at,
                expires_at,
                target_path: format!("/settings/security?inspect={id}"),
                actor: actor.to_owned(),
            });
        } else if state == "outcome_unknown" {
            reconciliation_count += 1;
            let title = json_str(obj, "reason")
                .or_else(|| json_str(obj, "classification"))
                .unwrap_or("Action à réconcilier");
            items.push(SuitePendingItem {
                id: id.to_owned(),
                kind: String::from("reconciliation"),
                title: title.to_owned(),
                workspace: workspace.to_owned(),
                priority: String::from("high"),
                created_at,
                expires_at,
                target_path: format!("/activity?reconcile={id}"),
                actor: actor.to_owned(),
            });
        }
    }
    (approval_count, reconciliation_count)
}

fn collect_alerts_pending(
    alerts_val: Option<&Value>,
    workspace_fallback: &str,
    generated_at: &str,
    items: &mut Vec<SuitePendingItem>,
) -> usize {
    let Some(a_val) = alerts_val else {
        return 0;
    };
    let mut alert_count: usize = 0;
    for entry in extract_array(a_val, &["alerts", "items"]) {
        let Some(obj) = entry.as_object() else {
            continue;
        };
        let state = json_str(obj, "state").unwrap_or("active");
        if state == "resolved" || state == "superseded" {
            continue;
        }
        let Some(id) = json_str(obj, "alert_id").or_else(|| json_str(obj, "id")) else {
            continue;
        };
        alert_count += 1;
        let severity = json_str(obj, "severity").unwrap_or("warning");
        let blocking = obj
            .get("blocking")
            .and_then(Value::as_bool)
            .unwrap_or(false)
            || severity.eq_ignore_ascii_case("blocking")
            || severity.eq_ignore_ascii_case("error");
        let priority = if blocking { "high" } else { "normal" };
        let title = json_str(obj, "message")
            .or_else(|| json_str(obj, "title"))
            .unwrap_or("Alerte active");
        let workspace = json_str(obj, "project_id").unwrap_or(workspace_fallback);
        let created_at = format_timestamp_ms_or_now(obj, "created_at_ms", generated_at);
        items.push(SuitePendingItem {
            id: id.to_owned(),
            kind: String::from("alert"),
            title: title.to_owned(),
            workspace: workspace.to_owned(),
            priority: priority.to_owned(),
            created_at,
            expires_at: None,
            target_path: format!("/overview?alert={id}"),
            actor: String::from("unleash-daemon"),
        });
    }
    alert_count
}

fn collect_missions_pending(
    missions_val: Option<&Value>,
    workspace_fallback: &str,
    actor_fallback: &str,
    generated_at: &str,
    items: &mut Vec<SuitePendingItem>,
) -> usize {
    let Some(m_val) = missions_val else {
        return 0;
    };
    let mut mission_decision_count: usize = 0;
    for entry in extract_array(m_val, &["items", "missions"]) {
        let Some(obj) = entry.as_object() else {
            continue;
        };
        let state = json_str(obj, "state").unwrap_or("");
        let needs_decision = matches!(
            state,
            "awaiting_decision"
                | "pending_decision"
                | "needs_review"
                | "ready_for_review"
                | "blocked"
        );
        if !needs_decision {
            continue;
        }
        let Some(id) = json_str(obj, "mission_id").or_else(|| json_str(obj, "id")) else {
            continue;
        };
        mission_decision_count += 1;
        let title = json_str(obj, "title").unwrap_or("Décision mission en attente");
        let workspace = json_str(obj, "project_id").unwrap_or(workspace_fallback);
        let created_at = format_timestamp_ms_or_now(obj, "updated_at_ms", generated_at);
        items.push(SuitePendingItem {
            id: id.to_owned(),
            kind: String::from("mission_decision"),
            title: title.to_owned(),
            workspace: workspace.to_owned(),
            priority: if state == "blocked" {
                String::from("high")
            } else {
                String::from("normal")
            },
            created_at,
            expires_at: None,
            target_path: format!("/conversations?mission={id}"),
            actor: actor_fallback.to_owned(),
        });
    }
    mission_decision_count
}

/// Agrège les projections brutes `InspectRecovery`, `ListAlerts` et `ListMissions`
/// dans le contrat canonique [`SuitePendingSummary`] (`LEV-04`).
#[must_use]
pub fn build_pending_summary_from_values(
    recovery_val: Option<&Value>,
    alerts_val: Option<&Value>,
    missions_val: Option<&Value>,
    default_workspace: &str,
    default_actor: &str,
) -> SuitePendingSummary {
    let generated_at = Utc::now().to_rfc3339();
    let workspace_fallback = if default_workspace.trim().is_empty() {
        "default"
    } else {
        default_workspace.trim()
    };
    let actor_fallback = if default_actor.trim().is_empty() {
        "unleash"
    } else {
        default_actor.trim()
    };

    let mut items: Vec<SuitePendingItem> = Vec::new();
    let (approval_count, reconciliation_count) = collect_recovery_pending(
        recovery_val,
        workspace_fallback,
        actor_fallback,
        &generated_at,
        &mut items,
    );
    let alert_count =
        collect_alerts_pending(alerts_val, workspace_fallback, &generated_at, &mut items);
    let mission_decision_count = collect_missions_pending(
        missions_val,
        workspace_fallback,
        actor_fallback,
        &generated_at,
        &mut items,
    );

    items.sort_by(|a, b| {
        priority_rank(&a.priority)
            .cmp(&priority_rank(&b.priority))
            .then_with(|| b.created_at.cmp(&a.created_at))
            .then_with(|| a.id.cmp(&b.id))
    });
    if items.len() > MAX_PENDING_SUMMARY_ITEMS {
        items.truncate(MAX_PENDING_SUMMARY_ITEMS);
    }

    let total_pending =
        approval_count + reconciliation_count + alert_count + mission_decision_count;
    let urgent_count = items.iter().filter(|item| item.priority == "high").count();

    let buckets = vec![
        SuitePendingBucket {
            kind: String::from("approval"),
            count: approval_count,
            target_path: String::from("/settings/security"),
        },
        SuitePendingBucket {
            kind: String::from("reconciliation"),
            count: reconciliation_count,
            target_path: String::from("/activity"),
        },
        SuitePendingBucket {
            kind: String::from("alert"),
            count: alert_count,
            target_path: String::from("/overview"),
        },
        SuitePendingBucket {
            kind: String::from("mission_decision"),
            count: mission_decision_count,
            target_path: String::from("/conversations"),
        },
    ];

    SuitePendingSummary {
        app: String::from("unleash"),
        total_pending,
        urgent_count,
        buckets,
        items,
        generated_at,
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn m321_suite_pending_summary_aggregates_all_four_queues_sorted_by_urgency() {
        let recovery = json!({
            "items": [
                {
                    "action_id": "appr-1",
                    "project_id": "proj-fin",
                    "state": "approval_required",
                    "reason": "Autoriser egress api.example.org"
                },
                {
                    "action_id": "rec-1",
                    "project_id": "proj-fin",
                    "state": "outcome_unknown",
                    "classification": "external_effect",
                    "reason": "Vérifier déploiement distant"
                },
                {
                    "action_id": "done-1",
                    "project_id": "proj-fin",
                    "state": "completed"
                }
            ]
        });
        let alerts = json!({
            "alerts": [
                {
                    "alert_id": "alert-1",
                    "severity": "warning",
                    "state": "active",
                    "message": "Index obsolète"
                },
                {
                    "alert_id": "alert-resolved",
                    "severity": "error",
                    "state": "resolved",
                    "message": "Résolue"
                }
            ]
        });
        let missions = json!({
            "missions": [
                {
                    "mission_id": "mis-1",
                    "project_id": "proj-fin",
                    "state": "awaiting_decision",
                    "title": "Clôturer mission audit Q4"
                },
                {
                    "mission_id": "mis-active",
                    "project_id": "proj-fin",
                    "state": "active",
                    "title": "En cours"
                }
            ]
        });

        let summary = build_pending_summary_from_values(
            Some(&recovery),
            Some(&alerts),
            Some(&missions),
            "finance",
            "alice",
        );

        assert_eq!(summary.app, "unleash");
        assert_eq!(summary.total_pending, 4);
        assert_eq!(summary.urgent_count, 2);
        assert_eq!(summary.buckets.len(), 4);
        assert_eq!(
            summary.buckets.first().map(|b| (b.kind.as_str(), b.count)),
            Some(("approval", 1))
        );
        assert_eq!(
            summary.buckets.get(1).map(|b| (b.kind.as_str(), b.count)),
            Some(("reconciliation", 1))
        );
        assert_eq!(
            summary.buckets.get(2).map(|b| (b.kind.as_str(), b.count)),
            Some(("alert", 1))
        );
        assert_eq!(
            summary.buckets.get(3).map(|b| (b.kind.as_str(), b.count)),
            Some(("mission_decision", 1))
        );
        // Urgent items come first
        assert_eq!(
            summary.items.first().map(|i| i.priority.as_str()),
            Some("high")
        );
        assert_eq!(
            summary.items.get(1).map(|i| i.priority.as_str()),
            Some("high")
        );
    }

    #[test]
    fn m321_ssrf_and_airgap_allowlist_blocks_unsafe_bridge_urls() {
        let allow_internal = vec![String::from("dam.dev.k8s.home.arpa")];
        // Strict fail-closed: empty allowlist MUST reject even a legitimate-looking host
        assert!(validate_suite_bridge_url("https://dam.dev.k8s.home.arpa", false, &[]).is_err());
        assert!(
            validate_suite_bridge_url("https://ovpt-dam.svc.cluster.local", true, &[]).is_err()
        );
        // Metadata IPv4 and IPv4-mapped IPv6 blocked even if placed in allowlist
        assert!(
            validate_suite_bridge_url(
                "http://169.254.169.254/latest/meta-data",
                false,
                &[String::from("169.254.169.254")]
            )
            .is_err()
        );
        assert!(
            validate_suite_bridge_url(
                "http://[::ffff:169.254.169.254]/latest/meta-data",
                false,
                &[String::from("::ffff:169.254.169.254")]
            )
            .is_err()
        );
        assert!(
            validate_suite_bridge_url(
                "http://[::ffff:10.0.0.5]:8080",
                false,
                &[String::from("::ffff:10.0.0.5")]
            )
            .is_err()
        );
        // Private IPv4 & loopback IPv4/IPv6 blocked
        assert!(
            validate_suite_bridge_url("http://10.0.0.5:8080", false, &[String::from("10.0.0.5")])
                .is_err()
        );
        assert!(
            validate_suite_bridge_url("http://127.0.0.1:8080", true, &[String::from("127.0.0.1")])
                .is_err()
        );
        assert!(
            validate_suite_bridge_url("http://[::1]:8080", true, &[String::from("::1")]).is_err()
        );
        // localhost & .cloud. rejected in Airgap mode even if allowlisted
        assert!(
            validate_suite_bridge_url("http://localhost:8080", true, &[String::from("localhost")])
                .is_err()
        );
        assert!(
            validate_suite_bridge_url(
                "https://dam.cloud.home.arpa",
                true,
                &[String::from("dam.cloud.home.arpa")]
            )
            .is_err()
        );
        // file:// & userinfo blocked
        assert!(validate_suite_bridge_url("file:///etc/passwd", false, &allow_internal).is_err());
        assert!(
            validate_suite_bridge_url(
                "https://user:pass@dam.dev.k8s.home.arpa",
                false,
                &allow_internal
            )
            .is_err()
        );
        // Public IP in Airgap mode blocked even with allowlist
        assert!(
            validate_suite_bridge_url("https://8.8.8.8/api", true, &[String::from("8.8.8.8")])
                .is_err()
        );
        // Host not in explicit allowlist blocked
        assert!(
            validate_suite_bridge_url("https://evil.dev.k8s.home.arpa", false, &allow_internal)
                .is_err()
        );
        // Legitimate internal Airgap cluster service in allowlist allowed
        assert!(
            validate_suite_bridge_url(
                "https://ovpt-dam.ovpt-dam-airgap.svc.cluster.local:8443",
                true,
                &[String::from("ovpt-dam.ovpt-dam-airgap.svc.cluster.local")]
            )
            .is_ok()
        );
    }

    #[test]
    fn m321_bridge_token_hector_and_emergency_revoke_validation() {
        let mut headers = HeaderMap::new();
        // Fail-closed when secret is absent
        assert!(verify_suite_bridge_headers(&headers, None).is_err());
        // Missing token rejected
        assert!(verify_suite_bridge_headers(&headers, Some("super-secret-token")).is_err());
        // Wrong token rejected
        headers.insert(SUITE_BRIDGE_TOKEN_HEADER, "wrong".parse().expect("hdr"));
        headers.insert(SUITE_ACTOR_SUB_HEADER, "alice".parse().expect("hdr"));
        assert!(verify_suite_bridge_headers(&headers, Some("super-secret-token")).is_err());
        // Valid token + actor_sub accepted
        headers.insert(
            SUITE_BRIDGE_TOKEN_HEADER,
            "super-secret-token".parse().expect("hdr"),
        );
        assert_eq!(
            verify_suite_bridge_headers(&headers, Some("super-secret-token")).expect("ok"),
            "alice"
        );
        // Missing actor_sub rejected
        headers.remove(SUITE_ACTOR_SUB_HEADER);
        assert!(verify_suite_bridge_headers(&headers, Some("super-secret-token")).is_err());

        // Hector artifact validation + R-05 wire payload contract
        let hector_req = SendArtifactToHectorRequest {
            mission_id: String::from("mission-42"),
            title: String::from("Rapport Q4"),
            content_markdown: String::from("# Synthèse\nValidée."),
            artifact_kind: String::from("report"),
            workspace: Some(String::from("finance-2026")),
            run_id: Some(String::from("run-unleash-99")),
            correlation_id: None,
        };
        assert!(validate_send_artifact_to_hector_request(&hector_req).is_ok());
        let hector_fb = build_send_artifact_to_hector_fallback(&hector_req);
        assert_eq!(hector_fb.hector_params.action, "attach");
        assert_eq!(hector_fb.hector_params.inspect, "mission-42");
        let ingest_payload = build_hector_mission_artifact_ingest_payload(&hector_req, &hector_fb);
        assert_eq!(
            ingest_payload.get("run_id").and_then(Value::as_str),
            Some("run-unleash-99")
        );
        assert_eq!(
            ingest_payload.get("source_app").and_then(Value::as_str),
            Some("unleash")
        );
        assert_eq!(
            ingest_payload.get("title").and_then(Value::as_str),
            Some("Rapport Q4")
        );
        assert_eq!(
            ingest_payload.get("kind").and_then(Value::as_str),
            Some("report")
        );
        assert!(ingest_payload.get("workspace").is_none());
        assert!(ingest_payload.get("correlation_id").is_none());

        // R-02: Workspace provisioning request validation
        let prov_req = SuiteProvisionWorkspaceRequest {
            slug: String::from("FinOps-EU"),
            display_name: Some(String::from("FinOps Europe")),
            idp_group: Some(String::from("ovpt-finops")),
            security_profile: Some(String::from("strict")),
            apps: vec![String::from("unleash"), String::from("dam")],
            idempotency_key: Some(String::from("idem-001")),
        };
        let validated_prov =
            validate_provision_workspace_request(&prov_req).expect("valid provision");
        assert_eq!(validated_prov.slug, "finops-eu");
        assert_eq!(validated_prov.display_name, "FinOps Europe");
        assert_eq!(validated_prov.idempotency_key, "idem-001");
        let bad_slug_prov = SuiteProvisionWorkspaceRequest {
            slug: String::from("../etc/passwd"),
            ..prov_req
        };
        assert!(validate_provision_workspace_request(&bad_slug_prov).is_err());

        // Emergency revoke validation (accepts subject or target_subject, enforces confirm_subject & reason >= 5)
        let ok_rev = SuiteEmergencyRevokeRequest {
            subject: None,
            target_subject: Some(String::from("alice@ovpt.test")),
            confirm_subject: String::from("alice@ovpt.test"),
            reason: String::from("Incident de sécurité critique"),
            revocation_receipt_id: Some(String::from("rev-001")),
            correlation_id: None,
        };
        let (subj, _, receipt, _) =
            validate_emergency_revoke_request(&ok_rev).expect("valid revoke");
        assert_eq!(subj, "alice@ovpt.test");
        assert_eq!(receipt, "rev-001");

        let bad_confirm = SuiteEmergencyRevokeRequest {
            confirm_subject: String::from("bob@ovpt.test"),
            ..ok_rev.clone()
        };
        assert!(validate_emergency_revoke_request(&bad_confirm).is_err());

        let short_reason = SuiteEmergencyRevokeRequest {
            reason: String::from("abc"),
            ..ok_rev
        };
        assert!(validate_emergency_revoke_request(&short_reason).is_err());
    }

    #[test]
    fn emergency_revoke_session_actor_must_match_target_subject() {
        assert!(session_actor_matches_revoke_subject(
            "oidc:alice",
            "oidc:alice"
        ));
        assert!(!session_actor_matches_revoke_subject(
            "aiguard:m321-owner",
            "m321-owner"
        ));
        assert!(!session_actor_matches_revoke_subject(
            "aiguard:m321-owner",
            "victim-operator"
        ));
        assert!(!session_actor_matches_revoke_subject("oidc:alice", "bob"));
        assert!(!session_actor_matches_revoke_subject(
            "oidc:notalice",
            "alice"
        ));
        assert!(!session_actor_matches_revoke_subject(
            "oidc:evil:alice",
            "alice"
        ));
    }

    #[test]
    fn emergency_revoke_rejects_unverified_mfa_step_up_header() {
        let mut headers = HeaderMap::new();
        let missing = verify_mfa_step_up_proof(&headers).expect_err("missing");
        assert_eq!(missing.status, http::StatusCode::PRECONDITION_REQUIRED);

        headers.insert(
            MFA_STEP_UP_HEADER,
            "loa2-verified-token".parse().expect("hdr"),
        );
        let dummy = verify_mfa_step_up_proof(&headers).expect_err("dummy");
        assert_eq!(dummy.status, http::StatusCode::UNAUTHORIZED);
    }

    #[test]
    fn m321_publish_artifact_and_promote_skill_validation() {
        let valid_pub = PublishArtifactToDamRequest {
            dam_workspace_id: String::from("finance-2026"),
            folder_id: Some(String::from("reports")),
            title: String::from("Synthèse Audit Q4"),
            format: String::from("md"),
            content_markdown: String::from("# Rapport\n\nContenu validé."),
            reindex_aifm: true,
            open_in_scribe: true,
            correlation_id: None,
        };
        assert!(validate_publish_artifact_request(&valid_pub).is_ok());
        let fb = build_publish_artifact_fallback(&valid_pub);
        assert_eq!(fb.status, "deep_link_fallback");
        assert_eq!(fb.scribe_params.from, "unleash");
        assert_eq!(fb.scribe_params.action, "publish");

        let bad_format = PublishArtifactToDamRequest {
            format: String::from("exe"),
            ..valid_pub
        };
        assert!(validate_publish_artifact_request(&bad_format).is_err());

        let valid_skill = PromoteSkillToAifmRequest {
            skill_slug: String::from("audit-finops-q4"),
            version: String::from("1.0.0"),
            source_app: Some(String::from("unleash")),
            manifest: json!({ "name": "Audit FinOps", "instructions": "# Consignes" }),
            correlation_id: None,
        };
        let contract = validate_promote_skill_request(&valid_skill).expect("valid skill");
        assert_eq!(contract.source_app, "unleash");
        assert_eq!(contract.skill_slug, "audit-finops-q4");

        let bad_source = PromoteSkillToAifmRequest {
            source_app: Some(String::from("spoofed")),
            ..valid_skill
        };
        assert!(validate_promote_skill_request(&bad_source).is_err());
    }
}
