// SPDX-License-Identifier: Apache-2.0
//! Authentification cryptographique déléguée par la passerelle `ai-guard` (`Mandat 42` /
//! `aifm.persistent-workspace.v1` / `M315 [56]`, alignée octet pour octet sur `ai-guard`
//! `src/api/ui_proxy.rs` et `src/aifm/persistent_workspaces.rs`).
//!
//! Contrat filaire v3 lié à la requête vérifié en temps constant (`HMAC-SHA256`) :
//! - Domaine : `aiguard.ui_proxy.request.v3\0`
//! - Message canonique (11 champs séparés par `"\n"`, sans `"\n"` final) :
//!   `domain || tenant_id || "\n" || owner_principal_id || "\n" || owner_display_name || "\n" || workspace_id || "\n" || data_workspace_id_or_empty || "\n" || generation || "\n" || ts_unix || "\n" || nonce || "\n" || method_upper || "\n" || target || "\n" || body_sha256`
//! - En-têtes HTTP requis :
//!   - `x-aiguard-auth-version: 3` (rejet fail-closed de v1/v2 contre tout downgrade/replay)
//!   - `x-aiguard-tenant-id`
//!   - `x-aiguard-owner-principal`
//!   - `x-aiguard-owner-display-name`
//!   - `x-aiguard-workspace-id`
//!   - `x-aiguard-generation` (`u64 >= 1`, comparé strictement à `AIGUARD_WORKSPACE_GENERATION` si épinglée)
//!   - `x-aiguard-auth-ts` (Unix secondes, dérive bornée par `max_clock_skew_secs`)
//!   - `x-aiguard-nonce` (32..=64 caractères hexadécimaux minuscules `[0-9a-f]`, usage unique)
//!   - `x-aiguard-body-sha256` (64 caractères hexadécimaux minuscules, égal au SHA-256 du corps réel ;
//!     pour requêtes sans corps et WebSocket `GET` upgrade = `SHA256(b"")`)
//!   - `x-aiguard-auth-sig` (hexadécimal `HMAC-SHA256`, 64 caractères minuscules)
//! - En-tête optionnel lié dans la signature :
//!   - `x-aiguard-data-workspace-id` (UUID lowercase ou absent/`""`)
//!
//! Politique fail-closed :
//! - Version != `"3"`, en-tête manquant/malformé, corps divergent, signature invalide, horodatage
//!   expiré, génération nulle/obsolète ou rejeu/saturation de nonce → **`401 Unauthorized`**.
//! - Signature valide mais `tenant_id`, `workspace_id`, `owner_principal_id` ou
//!   `data_workspace_id` divergent de la cible épinglée au démarrage → **`403 Forbidden`**.
//! - Aucun cookie requis côté `unleash-web` (`ai-guard` retire `Cookie` et `Set-Cookie`) :
//!   le jeton `X-Unleash-CSRF` est dérivé par `HMAC-SHA256` avec une clé éphémère par démarrage
//!   liée à `(tenant_id, owner_principal_id, workspace_id, generation)`.

use std::collections::{BTreeSet, HashMap};
use std::fmt;
use std::sync::Mutex;

use http::{HeaderMap, Method};
use ring::{digest, hmac};
use subtle::ConstantTimeEq as _;
use uuid::Uuid;
use zeroize::Zeroizing;

use crate::config::{DEFAULT_AIGUARD_PROXY_MAX_CLOCK_SKEW_SECS, PersistentConfinedUiConfig};
use crate::error::{HttpApiError, WebError};

/// Domaine cryptographique historique v1 des en-têtes d'identité (rejeté fail-closed en v3).
pub const AIGUARD_PROXY_IDENTITY_HMAC_DOMAIN: &[u8] = b"aiguard.ui_proxy.identity.v1\0";

/// Domaine cryptographique historique v2 incluant `x-aiguard-data-workspace-id` (rejeté fail-closed en v3).
pub const AIGUARD_PROXY_IDENTITY_HMAC_DOMAIN_V2: &[u8] = b"aiguard.ui_proxy.identity.v2\0";

/// Domaine cryptographique canonique v3 liant l'identité, la génération, la requête HTTP,
/// l'empreinte du corps et le nonce à usage unique (`M315 [56]`).
pub const AIGUARD_PROXY_REQUEST_HMAC_DOMAIN_V3: &[u8] = b"aiguard.ui_proxy.request.v3\0";

/// Domaine interne de dérivation du jeton CSRF sans cookie par session AI-Guard.
const PERSISTENT_UI_CSRF_DOMAIN: &[u8] = b"unleash.persistent_ui.csrf.v1\0";

/// Capacité maximale par défaut du cache anti-rejeu borné des nonces `x-aiguard-nonce`.
pub const DEFAULT_AIGUARD_REPLAY_CACHE_CAPACITY: usize = 16_384;

/// Version contractuelle exigée sur `x-aiguard-auth-version`.
pub const AIGUARD_AUTH_VERSION_V3: &str = "3";

/// Empreinte SHA-256 hexadécimale minuscule canonique d'un corps vide (`b""`, requêtes GET et WebSocket upgrade).
pub const EMPTY_BODY_SHA256_HEX: &str =
    "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

/// En-tête de version du contrat cryptographique AI-Guard (`3`).
pub const HEADER_AIGUARD_AUTH_VERSION: &str = "x-aiguard-auth-version";
/// En-tête `tenant_id` signé par `ai-guard`.
pub const HEADER_AIGUARD_TENANT_ID: &str = "x-aiguard-tenant-id";
/// En-tête `owner_principal_id` signé par `ai-guard`.
pub const HEADER_AIGUARD_OWNER_PRINCIPAL: &str = "x-aiguard-owner-principal";
/// En-tête `owner_display_name` signé par `ai-guard`.
pub const HEADER_AIGUARD_OWNER_DISPLAY_NAME: &str = "x-aiguard-owner-display-name";
/// En-tête `workspace_id` (Atelier persistant) signé par `ai-guard`.
pub const HEADER_AIGUARD_WORKSPACE_ID: &str = "x-aiguard-workspace-id";
/// En-tête `data_workspace_id` (Workspace métier/données `ovpt.workspaces.v1`, Mandat 55) signé par `ai-guard`.
pub const HEADER_AIGUARD_DATA_WORKSPACE_ID: &str = "x-aiguard-data-workspace-id";
/// En-tête `generation` de session signé par `ai-guard`.
pub const HEADER_AIGUARD_GENERATION: &str = "x-aiguard-generation";
/// En-tête d'horodatage Unix (secondes) signé par `ai-guard`.
pub const HEADER_AIGUARD_AUTH_TS: &str = "x-aiguard-auth-ts";
/// En-tête de nonce hexadécimal unique (`32..=64` caractères minuscules) signé par `ai-guard`.
pub const HEADER_AIGUARD_NONCE: &str = "x-aiguard-nonce";
/// En-tête portant le SHA-256 hexadécimal minuscule du corps HTTP brut signé par `ai-guard`.
pub const HEADER_AIGUARD_BODY_SHA256: &str = "x-aiguard-body-sha256";
/// En-tête de signature hexadécimale `HMAC-SHA256` produite par `ai-guard`.
pub const HEADER_AIGUARD_AUTH_SIG: &str = "x-aiguard-auth-sig";

/// Paramètres canoniques d'une signature AI-Guard v3 liée à la requête HTTP (`M315 [56]`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct AiGuardRequestSignatureInput<'a> {
    /// Identifiant UUID du tenant.
    pub tenant_id: Uuid,
    /// Identifiant principal du propriétaire.
    pub owner_principal_id: &'a str,
    /// Nom d'affichage humain (UTF-8).
    pub owner_display_name: &'a str,
    /// Identifiant UUID du workspace persistant (Atelier).
    pub workspace_id: Uuid,
    /// Identifiant UUID optionnel du workspace métier/données.
    pub data_workspace_id: Option<Uuid>,
    /// Numéro de génération courant du workspace (`>= 1`).
    pub generation: u64,
    /// Horodatage Unix UTC en secondes.
    pub ts_unix: i64,
    /// Nonce hexadécimal minuscule à usage unique (`32..=64` caractères).
    pub nonce: &'a str,
    /// Méthode HTTP ASCII en majuscules (`GET`, `POST`, etc.).
    pub method_upper: &'a str,
    /// Request-target HTTP filaire exact (`path` ou `path?query`, commençant par `/`).
    pub target: &'a str,
    /// Empreinte SHA-256 hexadécimale minuscule (64 caractères) du corps brut.
    pub body_sha256: &'a str,
}

/// Identité propriétaire vérifiée cryptographiquement pour une requête `persistent_confined_ui`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VerifiedAiGuardIdentity {
    /// Identifiant canonique transmis au daemon (`aiguard:<owner_principal_id>`).
    pub actor_label: String,
    /// Nom d'affichage humain non technique.
    pub display_name: Option<String>,
    /// Identifiant stable de session pour les quotas SSE (`aiguard-ws:<workspace>:<generation>`).
    pub session_id: String,
    /// Jeton `X-Unleash-CSRF` déterministe par démarrage et génération (zéro cookie requis).
    pub csrf_token: Zeroizing<String>,
    /// Génération de session proxy signée par `ai-guard`.
    pub generation: u64,
    /// Identifiant UUID vérifié du workspace métier/données (`ovpt.workspaces.v1`, Mandat 55).
    pub data_workspace_id: Option<Uuid>,
}

/// Cache anti-rejeu borné en mémoire indexé par date d'expiration et valeur du nonce.
#[derive(Debug)]
struct NonceReplayCache {
    max_entries: usize,
    by_expiry: BTreeSet<(i64, String)>,
    seen: HashMap<String, i64>,
}

impl NonceReplayCache {
    fn new(max_entries: usize) -> Self {
        Self {
            max_entries: max_entries.max(1),
            by_expiry: BTreeSet::new(),
            seen: HashMap::new(),
        }
    }

    fn check_and_insert(
        &mut self,
        nonce: &str,
        now_unix: i64,
        expires_at_unix: i64,
    ) -> Result<(), HttpApiError> {
        while let Some((exp, _)) = self.by_expiry.first() {
            if *exp >= now_unix {
                break;
            }
            if let Some((expired_ts, expired_nonce)) = self.by_expiry.pop_first()
                && self.seen.get(&expired_nonce) == Some(&expired_ts)
            {
                let _ = self.seen.remove(&expired_nonce);
            }
        }
        if self.seen.contains_key(nonce) {
            return Err(HttpApiError::unauthorized(
                "Rejeu de nonce cryptographique AI-Guard refusé.",
            ));
        }
        if self.seen.len() >= self.max_entries {
            return Err(HttpApiError::unauthorized(
                "Cache anti-rejeu AI-Guard saturé (refus fail-closed).",
            ));
        }
        let owned = nonce.to_owned();
        let _ = self.by_expiry.insert((expires_at_unix, owned.clone()));
        let _ = self.seen.insert(owned, expires_at_unix);
        Ok(())
    }
}

/// Vérificateur HMAC-SHA256 v3 des requêtes relayées par la passerelle `ai-guard`.
pub struct AiGuardProxyAuthenticator {
    config: PersistentConfinedUiConfig,
    hmac_key: Zeroizing<Vec<u8>>,
    csrf_secret: Zeroizing<[u8; 32]>,
    replay_cache: Mutex<NonceReplayCache>,
}

impl fmt::Debug for AiGuardProxyAuthenticator {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("AiGuardProxyAuthenticator")
            .field("workspace_id", &self.config.workspace_id)
            .field("tenant_id", &self.config.tenant_id)
            .field("owner_principal_id", &self.config.owner_principal_id)
            .field("max_clock_skew_secs", &self.config.max_clock_skew_secs)
            .field("expected_generation", &self.config.expected_generation)
            .field("hmac_key", &"[REDACTED]")
            .field("csrf_secret", &"[REDACTED]")
            .finish_non_exhaustive()
    }
}

impl AiGuardProxyAuthenticator {
    /// Construit le vérificateur à partir de la configuration validée et de la clé HMAC décodée.
    ///
    /// # Errors
    /// Retourne [`WebError::Auth`] si la source d'entropie CSRF échoue ou si la clé est trop courte.
    pub fn new(
        config: PersistentConfinedUiConfig,
        hmac_key: Zeroizing<Vec<u8>>,
    ) -> Result<Self, WebError> {
        Self::with_replay_cache_capacity(config, hmac_key, DEFAULT_AIGUARD_REPLAY_CACHE_CAPACITY)
    }

    /// Variante permettant de borner explicitement la capacité du cache anti-rejeu (tests).
    ///
    /// # Errors
    /// Retourne [`WebError::Auth`] si la source d'entropie CSRF échoue ou si la clé est trop courte.
    pub fn with_replay_cache_capacity(
        config: PersistentConfinedUiConfig,
        hmac_key: Zeroizing<Vec<u8>>,
        replay_cache_capacity: usize,
    ) -> Result<Self, WebError> {
        if hmac_key.len() < 32 {
            return Err(WebError::Auth(String::from(
                "clé HMAC ai-guard trop courte (minimum 32 octets)",
            )));
        }
        let mut csrf_bytes = [0u8; 32];
        getrandom::fill(&mut csrf_bytes)
            .map_err(|err| WebError::Auth(format!("échec RNG clé CSRF persistent_ui : {err}")))?;
        Ok(Self {
            config,
            hmac_key,
            csrf_secret: Zeroizing::new(csrf_bytes),
            replay_cache: Mutex::new(NonceReplayCache::new(replay_cache_capacity)),
        })
    }

    /// Retourne la configuration associée à ce workspace confiné.
    #[must_use]
    pub fn config(&self) -> &PersistentConfinedUiConfig {
        &self.config
    }

    /// Vérifie cryptographiquement la requête HTTP/WebSocket complète (`x-aiguard-*` v3)
    /// à l'horodatage courant UTC.
    ///
    /// # Errors
    /// - `401 Unauthorized` si la version n'est pas `3`, si un en-tête manque/est malformé,
    ///   si le corps ou la signature HMAC échoue, si l'horodatage est hors fenêtre, si la
    ///   génération est nulle ou obsolète, ou si le nonce est rejoué.
    /// - `403 Forbidden` si la signature est valide mais que `tenant_id`, `workspace_id`,
    ///   `owner_principal_id` ou `data_workspace_id` diverge de la cible épinglée au démarrage.
    pub(crate) fn verify_request(
        &self,
        method: &Method,
        target: &str,
        headers: &HeaderMap,
        body: &[u8],
    ) -> Result<VerifiedAiGuardIdentity, HttpApiError> {
        let now_unix = chrono::Utc::now().timestamp();
        self.verify_request_at(method, target, headers, body, now_unix)
    }

    /// Variante déterministe avec horodatage injecté (tests).
    ///
    /// # Errors
    /// Retourne `401` (contrat v3/signature/horodatage/génération/nonce/corps invalide)
    /// ou `403` (propriétaire/tenant/workspace/data-workspace divergent).
    #[expect(
        clippy::too_many_lines,
        reason = "Validation séquentielle fail-closed complète du contrat HMAC v3 lié à la requête"
    )]
    pub(crate) fn verify_request_at(
        &self,
        method: &Method,
        target: &str,
        headers: &HeaderMap,
        body: &[u8],
        now_unix: i64,
    ) -> Result<VerifiedAiGuardIdentity, HttpApiError> {
        if !target.starts_with('/') || target.chars().any(char::is_control) {
            return Err(HttpApiError::unauthorized(
                "Cible de requête HTTP AI-Guard invalide.",
            ));
        }

        // 1. Validation de l'en-tête optionnel data-workspace avant le contrôle v3 pour préserver
        //    le code 403 fail-closed sur en-tête malformé (ASTRA-075).
        let raw_data_workspace =
            extract_optional_single_header(headers, HEADER_AIGUARD_DATA_WORKSPACE_ID)?;
        let header_data_workspace_id = Self::parse_data_workspace_header(raw_data_workspace)?;

        // 2. Exigence stricte de version v3 (zéro repli v1/v2 contre downgrade/replay).
        let raw_version = extract_single_header(headers, HEADER_AIGUARD_AUTH_VERSION, false)?;
        if raw_version != AIGUARD_AUTH_VERSION_V3 {
            return Err(HttpApiError::unauthorized(
                "Version de signature AI-Guard non prise en charge (v3 requise).",
            ));
        }

        let raw_tenant = extract_single_header(headers, HEADER_AIGUARD_TENANT_ID, false)?;
        let raw_owner = extract_single_header(headers, HEADER_AIGUARD_OWNER_PRINCIPAL, false)?;
        let raw_display = extract_single_header(headers, HEADER_AIGUARD_OWNER_DISPLAY_NAME, true)?;
        let raw_workspace = extract_single_header(headers, HEADER_AIGUARD_WORKSPACE_ID, false)?;
        let raw_gen = extract_single_header(headers, HEADER_AIGUARD_GENERATION, false)?;
        let raw_ts = extract_single_header(headers, HEADER_AIGUARD_AUTH_TS, false)?;
        let raw_nonce = extract_single_header(headers, HEADER_AIGUARD_NONCE, false)?;
        let raw_body_sha256 = extract_single_header(headers, HEADER_AIGUARD_BODY_SHA256, false)?;
        let raw_sig = extract_single_header(headers, HEADER_AIGUARD_AUTH_SIG, false)?;

        let tenant_id = Uuid::parse_str(raw_tenant)
            .map_err(|_| HttpApiError::unauthorized("En-tête x-aiguard-tenant-id invalide."))?;
        let workspace_id = Uuid::parse_str(raw_workspace)
            .map_err(|_| HttpApiError::unauthorized("En-tête x-aiguard-workspace-id invalide."))?;
        let generation = raw_gen
            .parse::<u64>()
            .map_err(|_| HttpApiError::unauthorized("En-tête x-aiguard-generation invalide."))?;
        let ts_unix = raw_ts
            .parse::<i64>()
            .map_err(|_| HttpApiError::unauthorized("En-tête x-aiguard-auth-ts invalide."))?;

        if !(32..=64).contains(&raw_nonce.len()) || !is_lower_hex(raw_nonce) {
            return Err(HttpApiError::unauthorized(
                "En-tête x-aiguard-nonce invalide (32..=64 caractères hexadécimaux minuscules requis).",
            ));
        }
        if raw_body_sha256.len() != 64 || !is_lower_hex(raw_body_sha256) {
            return Err(HttpApiError::unauthorized(
                "En-tête x-aiguard-body-sha256 invalide (64 caractères hexadécimaux minuscules requis).",
            ));
        }
        if raw_sig.len() != 64 || !is_lower_hex(raw_sig) {
            return Err(HttpApiError::unauthorized(
                "Signature x-aiguard-auth-sig invalide (64 caractères hexadécimaux minuscules requis).",
            ));
        }
        let presented_sig_bytes = hex::decode(raw_sig).map_err(|_| {
            HttpApiError::unauthorized("Signature x-aiguard-auth-sig hexadécimale invalide.")
        })?;
        if presented_sig_bytes.len() != 32 {
            return Err(HttpApiError::unauthorized(
                "Signature x-aiguard-auth-sig de taille invalide.",
            ));
        }

        // 3. Vérification de l'intégrité du corps HTTP avant l'évaluation HMAC.
        let computed_body_sha256 = sha256_hex_lower(body);
        if !bool::from(
            computed_body_sha256
                .as_bytes()
                .ct_eq(raw_body_sha256.as_bytes()),
        ) {
            return Err(HttpApiError::unauthorized(
                "Empreinte SHA-256 du corps HTTP divergente de x-aiguard-body-sha256.",
            ));
        }

        // 4. Vérification HMAC-SHA256 v3 en temps constant (avant toute mutation du cache nonce).
        let method_upper = method.as_str().to_ascii_uppercase();
        let expected_sig = compute_aiguard_request_hmac_v3(
            &self.hmac_key,
            &AiGuardRequestSignatureInput {
                tenant_id,
                owner_principal_id: raw_owner,
                owner_display_name: raw_display,
                workspace_id,
                data_workspace_id: header_data_workspace_id,
                generation,
                ts_unix,
                nonce: raw_nonce,
                method_upper: &method_upper,
                target,
                body_sha256: raw_body_sha256,
            },
        );
        if !bool::from(expected_sig.as_ref().ct_eq(&presented_sig_bytes)) {
            return Err(HttpApiError::unauthorized(
                "Signature cryptographique AI-Guard v3 invalide.",
            ));
        }

        // 5. Vérification anti-rejeu temporel (fenêtre symétrique bornée).
        let max_skew = i64::try_from(self.config.max_clock_skew_secs)
            .unwrap_or(i64::try_from(DEFAULT_AIGUARD_PROXY_MAX_CLOCK_SKEW_SECS).unwrap_or(60));
        let delta = now_unix.saturating_sub(ts_unix).abs();
        if delta > max_skew {
            return Err(HttpApiError::unauthorized(
                "Horodatage d'identité AI-Guard expiré ou hors tolérance.",
            ));
        }

        // 6. Contrôle strict de génération (rejet 0 et rejet de toute génération obsolète/divergente).
        if generation == 0 {
            return Err(HttpApiError::unauthorized(
                "Génération AI-Guard nulle refusée.",
            ));
        }
        if let Some(expected_gen) = self.config.expected_generation
            && generation != expected_gen
        {
            return Err(HttpApiError::unauthorized(
                "Génération de workspace AI-Guard obsolète ou divergente.",
            ));
        }

        // 7. Cache anti-rejeu borné sur `x-aiguard-nonce` (consommé uniquement après HMAC+fenêtre+génération valides).
        let expires_at_unix = ts_unix.saturating_add(max_skew);
        {
            let mut cache = self.replay_cache.lock().map_err(|_| {
                HttpApiError::unauthorized("Cache anti-rejeu AI-Guard indisponible.")
            })?;
            cache.check_and_insert(raw_nonce, now_unix, expires_at_unix)?;
        }

        // 8. Étanchéité stricte (zero IDOR) : la signature est valide, vérifier la cible exacte.
        if tenant_id != self.config.tenant_id {
            return Err(HttpApiError::forbidden(
                "Accès refusé : tenant AI-Guard non autorisé sur ce workspace.",
            ));
        }
        if workspace_id != self.config.workspace_id {
            return Err(HttpApiError::forbidden(
                "Accès refusé : identifiant de workspace AI-Guard incompatible.",
            ));
        }
        if !bool::from(
            raw_owner
                .as_bytes()
                .ct_eq(self.config.owner_principal_id.as_bytes()),
        ) {
            return Err(HttpApiError::forbidden(
                "Accès refusé : seul le propriétaire du workspace peut ouvrir cette interface.",
            ));
        }

        // 9. Mandat 55 (ovpt.workspaces.v1) : cohérence stricte fail-closed HTTP 403 entre
        //    AIGUARD_DATA_WORKSPACE_ID (config démarrage) et X-AIGuard-Data-Workspace-Id.
        self.enforce_data_workspace_match(header_data_workspace_id)?;

        let display_name = sanitize_display_name(raw_display);
        let csrf_token = self.derive_csrf_token(tenant_id, raw_owner, workspace_id, generation);
        let actor_label = format!("aiguard:{raw_owner}");
        let session_id = format!("aiguard-ws:{workspace_id}:{generation}");

        Ok(VerifiedAiGuardIdentity {
            actor_label,
            display_name,
            session_id,
            csrf_token,
            generation,
            data_workspace_id: header_data_workspace_id.or(self.config.data_workspace_id),
        })
    }

    fn parse_data_workspace_header(
        raw_data_workspace: Option<&str>,
    ) -> Result<Option<Uuid>, HttpApiError> {
        match raw_data_workspace {
            Some(raw) => {
                let parsed = Uuid::parse_str(raw).ok().filter(|id| !id.is_nil());
                if parsed.is_none() {
                    return Err(HttpApiError::forbidden(
                        "Accès refusé : en-tête x-aiguard-data-workspace-id invalide ou nul.",
                    ));
                }
                Ok(parsed)
            }
            None => Ok(None),
        }
    }

    fn enforce_data_workspace_match(
        &self,
        header_data_workspace_id: Option<Uuid>,
    ) -> Result<(), HttpApiError> {
        if let Some(expected_data_ws) = self.config.data_workspace_id {
            match header_data_workspace_id {
                Some(actual_data_ws) if actual_data_ws == expected_data_ws => {}
                Some(_) => {
                    return Err(HttpApiError::forbidden(
                        "Accès refusé : x-aiguard-data-workspace-id divergent du workspace métier verrouillé au démarrage.",
                    ));
                }
                None => {
                    return Err(HttpApiError::forbidden(
                        "Accès refusé : en-tête x-aiguard-data-workspace-id obligatoire absent.",
                    ));
                }
            }
        }
        Ok(())
    }

    fn derive_csrf_token(
        &self,
        tenant_id: Uuid,
        owner_principal_id: &str,
        workspace_id: Uuid,
        generation: u64,
    ) -> Zeroizing<String> {
        let key = hmac::Key::new(hmac::HMAC_SHA256, self.csrf_secret.as_ref());
        let mut ctx = hmac::Context::with_key(&key);
        ctx.update(PERSISTENT_UI_CSRF_DOMAIN);
        ctx.update(tenant_id.to_string().as_bytes());
        ctx.update(b"\n");
        ctx.update(owner_principal_id.as_bytes());
        ctx.update(b"\n");
        ctx.update(workspace_id.to_string().as_bytes());
        ctx.update(b"\n");
        ctx.update(generation.to_string().as_bytes());
        let tag = ctx.sign();
        Zeroizing::new(hex::encode(tag.as_ref()))
    }
}

/// Calcule l'empreinte SHA-256 hexadécimale minuscule (64 caractères) d'un tampon d'octets.
#[must_use]
pub fn sha256_hex_lower(bytes: &[u8]) -> String {
    let hash = digest::digest(&digest::SHA256, bytes);
    hex::encode(hash.as_ref())
}

/// Calcule le tag `HMAC-SHA256` canonique v3 `aiguard.ui_proxy.request.v3\0` liant l'identité,
/// la génération, le nonce unique, la méthode HTTP, la cible filaire et l'empreinte du corps.
///
/// Aligné octet pour octet sur `ai-guard` (`src/api/ui_proxy.rs`).
#[must_use]
pub fn compute_aiguard_request_hmac_v3(
    hmac_key: &[u8],
    input: &AiGuardRequestSignatureInput<'_>,
) -> hmac::Tag {
    let key = hmac::Key::new(hmac::HMAC_SHA256, hmac_key);
    let mut ctx = hmac::Context::with_key(&key);
    ctx.update(AIGUARD_PROXY_REQUEST_HMAC_DOMAIN_V3);
    ctx.update(input.tenant_id.to_string().as_bytes());
    ctx.update(b"\n");
    ctx.update(input.owner_principal_id.as_bytes());
    ctx.update(b"\n");
    ctx.update(input.owner_display_name.as_bytes());
    ctx.update(b"\n");
    ctx.update(input.workspace_id.to_string().as_bytes());
    ctx.update(b"\n");
    if let Some(data_ws) = input.data_workspace_id {
        ctx.update(data_ws.to_string().as_bytes());
    }
    ctx.update(b"\n");
    ctx.update(input.generation.to_string().as_bytes());
    ctx.update(b"\n");
    ctx.update(input.ts_unix.to_string().as_bytes());
    ctx.update(b"\n");
    ctx.update(input.nonce.as_bytes());
    ctx.update(b"\n");
    ctx.update(input.method_upper.as_bytes());
    ctx.update(b"\n");
    ctx.update(input.target.as_bytes());
    ctx.update(b"\n");
    ctx.update(input.body_sha256.as_bytes());
    ctx.sign()
}

/// Calcule le tag `HMAC-SHA256` historique v1 `aiguard.ui_proxy.identity.v1\0`
/// (conservé uniquement pour les tests de rejet de rétrogradation v1 -> v3).
#[must_use]
pub fn compute_aiguard_identity_hmac(
    hmac_key: &[u8],
    tenant_id: Uuid,
    owner_principal_id: &str,
    owner_display_name: &str,
    workspace_id: Uuid,
    generation: u64,
    ts_unix: i64,
) -> hmac::Tag {
    let key = hmac::Key::new(hmac::HMAC_SHA256, hmac_key);
    let mut ctx = hmac::Context::with_key(&key);
    ctx.update(AIGUARD_PROXY_IDENTITY_HMAC_DOMAIN);
    ctx.update(tenant_id.to_string().as_bytes());
    ctx.update(b"\n");
    ctx.update(owner_principal_id.as_bytes());
    ctx.update(b"\n");
    ctx.update(owner_display_name.as_bytes());
    ctx.update(b"\n");
    ctx.update(workspace_id.to_string().as_bytes());
    ctx.update(b"\n");
    ctx.update(generation.to_string().as_bytes());
    ctx.update(b"\n");
    ctx.update(ts_unix.to_string().as_bytes());
    ctx.sign()
}

/// Calcule le tag `HMAC-SHA256` historique v2 `aiguard.ui_proxy.identity.v2\0`
/// (conservé uniquement pour les tests de rejet de rétrogradation v2 -> v3).
#[expect(
    clippy::too_many_arguments,
    reason = "Signature cryptographique historique des 7 champs AI-Guard v2 (tests anti-downgrade)"
)]
#[must_use]
pub fn compute_aiguard_identity_hmac_v2(
    hmac_key: &[u8],
    tenant_id: Uuid,
    owner_principal_id: &str,
    owner_display_name: &str,
    workspace_id: Uuid,
    generation: u64,
    ts_unix: i64,
    data_workspace_id: Uuid,
) -> hmac::Tag {
    let key = hmac::Key::new(hmac::HMAC_SHA256, hmac_key);
    let mut ctx = hmac::Context::with_key(&key);
    ctx.update(AIGUARD_PROXY_IDENTITY_HMAC_DOMAIN_V2);
    ctx.update(tenant_id.to_string().as_bytes());
    ctx.update(b"\n");
    ctx.update(owner_principal_id.as_bytes());
    ctx.update(b"\n");
    ctx.update(owner_display_name.as_bytes());
    ctx.update(b"\n");
    ctx.update(workspace_id.to_string().as_bytes());
    ctx.update(b"\n");
    ctx.update(generation.to_string().as_bytes());
    ctx.update(b"\n");
    ctx.update(ts_unix.to_string().as_bytes());
    ctx.update(b"\n");
    ctx.update(data_workspace_id.to_string().as_bytes());
    ctx.sign()
}

fn is_lower_hex(raw: &str) -> bool {
    raw.bytes()
        .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn extract_optional_single_header<'a>(
    headers: &'a HeaderMap,
    name: &str,
) -> Result<Option<&'a str>, HttpApiError> {
    let mut values = headers.get_all(name).iter();
    let Some(first) = values.next() else {
        return Ok(None);
    };
    if values.next().is_some() {
        return Err(HttpApiError::forbidden(format!(
            "En-tête d'identité AI-Guard dupliqué refusé : {name}."
        )));
    }
    let text = first.to_str().map_err(|_| {
        HttpApiError::forbidden(format!("En-tête d'identité AI-Guard non ASCII : {name}."))
    })?;
    let trimmed = text.trim();
    if trimmed.is_empty() || trimmed.len() > 256 || trimmed.chars().any(char::is_control) {
        return Err(HttpApiError::forbidden(format!(
            "En-tête d'identité AI-Guard invalide : {name}."
        )));
    }
    Ok(Some(trimmed))
}

fn extract_single_header<'a>(
    headers: &'a HeaderMap,
    name: &str,
    allow_empty: bool,
) -> Result<&'a str, HttpApiError> {
    let mut values = headers.get_all(name).iter();
    let Some(first) = values.next() else {
        return Err(HttpApiError::unauthorized(format!(
            "En-tête d'identité AI-Guard manquant : {name}."
        )));
    };
    if values.next().is_some() {
        return Err(HttpApiError::unauthorized(format!(
            "En-tête d'identité AI-Guard dupliqué refusé : {name}."
        )));
    }
    let text = if name == HEADER_AIGUARD_OWNER_DISPLAY_NAME {
        std::str::from_utf8(first.as_bytes()).ok()
    } else {
        first.to_str().ok()
    }
    .ok_or_else(|| {
        HttpApiError::unauthorized(format!(
            "En-tête d'identité AI-Guard non UTF-8/ASCII : {name}."
        ))
    })?;
    let trimmed = text.trim();
    if (!allow_empty && trimmed.is_empty())
        || trimmed.len() > 256
        || trimmed.chars().any(char::is_control)
    {
        return Err(HttpApiError::unauthorized(format!(
            "En-tête d'identité AI-Guard invalide : {name}."
        )));
    }
    Ok(trimmed)
}

fn sanitize_display_name(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.chars().count() > 128 || trimmed.chars().any(char::is_control)
    {
        return None;
    }
    Some(trimmed.to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;
    use http::HeaderValue;
    use std::path::PathBuf;

    fn sample_authenticator_with_gen(
        expected_generation: Option<u64>,
    ) -> (AiGuardProxyAuthenticator, Vec<u8>, Uuid, Uuid) {
        let tenant_id = Uuid::from_u128(0x1111_2222_3333_4444_5555_6666_7777_8888);
        let workspace_id = Uuid::from_u128(0xaaaa_bbbb_cccc_dddd_eeee_ffff_0000_1111);
        let key = vec![0x42u8; 32];
        let cfg = PersistentConfinedUiConfig {
            workspace_id,
            tenant_id,
            owner_principal_id: String::from("user-alice"),
            proxy_auth_key_file: PathBuf::from("/run/secrets/ui-proxy-hmac.key"),
            workspace_label: Some(String::from("Atelier Projet Alpha")),
            return_url: Some(String::from("https://hector.qa.k8s.home.arpa/workspaces")),
            model_profile_id: Some(String::from("sovereign-c14-default")),
            c14_relay_configured: true,
            allow_local_api_keys: false,
            max_clock_skew_secs: 60,
            expected_generation,
            data_workspace_id: None,
            data_workspace_slug: None,
            data_workspace_label: None,
            allow_public_workspace_read: false,
        };
        let auth =
            AiGuardProxyAuthenticator::new(cfg, Zeroizing::new(key.clone())).expect("auth init");
        (auth, key, tenant_id, workspace_id)
    }

    fn sample_authenticator() -> (AiGuardProxyAuthenticator, Vec<u8>, Uuid, Uuid) {
        sample_authenticator_with_gen(None)
    }

    #[allow(clippy::too_many_arguments)]
    fn signed_v3_headers(
        key: &[u8],
        tenant_id: Uuid,
        owner: &str,
        display: &str,
        workspace_id: Uuid,
        data_workspace_id: Option<Uuid>,
        generation: u64,
        ts_unix: i64,
        nonce: &str,
        method: &Method,
        target: &str,
        body: &[u8],
    ) -> HeaderMap {
        let body_sha256 = sha256_hex_lower(body);
        let method_upper = method.as_str().to_ascii_uppercase();
        let sig = hex::encode(
            compute_aiguard_request_hmac_v3(
                key,
                &AiGuardRequestSignatureInput {
                    tenant_id,
                    owner_principal_id: owner,
                    owner_display_name: display,
                    workspace_id,
                    data_workspace_id,
                    generation,
                    ts_unix,
                    nonce,
                    method_upper: &method_upper,
                    target,
                    body_sha256: &body_sha256,
                },
            )
            .as_ref(),
        );
        let mut map = HeaderMap::new();
        map.insert(
            HEADER_AIGUARD_AUTH_VERSION,
            HeaderValue::from_static(AIGUARD_AUTH_VERSION_V3),
        );
        map.insert(
            HEADER_AIGUARD_TENANT_ID,
            HeaderValue::from_str(&tenant_id.to_string()).expect("hdr"),
        );
        map.insert(
            HEADER_AIGUARD_OWNER_PRINCIPAL,
            HeaderValue::from_str(owner).expect("hdr"),
        );
        map.insert(
            HEADER_AIGUARD_OWNER_DISPLAY_NAME,
            HeaderValue::from_bytes(display.as_bytes()).expect("hdr"),
        );
        map.insert(
            HEADER_AIGUARD_WORKSPACE_ID,
            HeaderValue::from_str(&workspace_id.to_string()).expect("hdr"),
        );
        if let Some(dws) = data_workspace_id {
            map.insert(
                HEADER_AIGUARD_DATA_WORKSPACE_ID,
                HeaderValue::from_str(&dws.to_string()).expect("hdr"),
            );
        }
        map.insert(
            HEADER_AIGUARD_GENERATION,
            HeaderValue::from_str(&generation.to_string()).expect("hdr"),
        );
        map.insert(
            HEADER_AIGUARD_AUTH_TS,
            HeaderValue::from_str(&ts_unix.to_string()).expect("hdr"),
        );
        map.insert(
            HEADER_AIGUARD_NONCE,
            HeaderValue::from_str(nonce).expect("hdr"),
        );
        map.insert(
            HEADER_AIGUARD_BODY_SHA256,
            HeaderValue::from_str(&body_sha256).expect("hdr"),
        );
        map.insert(
            HEADER_AIGUARD_AUTH_SIG,
            HeaderValue::from_str(&sig).expect("hdr"),
        );
        map
    }

    #[test]
    fn proxy_preserves_utf8_display_name() {
        let (auth, key, tenant_id, workspace_id) = sample_authenticator();
        let name = "Élodie Martin";
        let headers = signed_v3_headers(
            &key,
            tenant_id,
            "user-alice",
            name,
            workspace_id,
            None,
            7,
            1_800_000_000,
            "00000000000000000000000000000001",
            &Method::GET,
            "/api/v1/auth/status",
            b"",
        );
        let identity = auth
            .verify_request_at(
                &Method::GET,
                "/api/v1/auth/status",
                &headers,
                b"",
                1_800_000_010,
            )
            .expect("signed UTF-8 display name");
        assert_eq!(identity.display_name.as_deref(), Some(name));
    }

    #[test]
    fn valid_signature_authenticates_and_derives_stable_csrf() {
        let (auth, key, tenant_id, workspace_id) = sample_authenticator();
        let hdrs1 = signed_v3_headers(
            &key,
            tenant_id,
            "user-alice",
            "Alice Martin",
            workspace_id,
            None,
            7,
            1_800_000_000,
            "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            &Method::GET,
            "/api/v1/auth/status",
            b"",
        );
        let hdrs2 = signed_v3_headers(
            &key,
            tenant_id,
            "user-alice",
            "Alice Martin",
            workspace_id,
            None,
            7,
            1_800_000_010,
            "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
            &Method::GET,
            "/api/v1/auth/status",
            b"",
        );
        let id1 = auth
            .verify_request_at(
                &Method::GET,
                "/api/v1/auth/status",
                &hdrs1,
                b"",
                1_800_000_010,
            )
            .expect("valid sig 1");
        let id2 = auth
            .verify_request_at(
                &Method::GET,
                "/api/v1/auth/status",
                &hdrs2,
                b"",
                1_800_000_020,
            )
            .expect("valid sig 2");
        assert_eq!(id1.actor_label, "aiguard:user-alice");
        assert_eq!(id1.display_name.as_deref(), Some("Alice Martin"));
        assert_eq!(id1.csrf_token.as_str(), id2.csrf_token.as_str());
        assert_eq!(id1.generation, 7);
    }

    #[test]
    fn missing_or_bad_signature_returns_401_and_wrong_owner_or_workspace_returns_403() {
        let (auth, key, tenant_id, workspace_id) = sample_authenticator();
        let target = "/api/v1/auth/status";

        // Missing headers -> 401
        let err = auth
            .verify_request_at(&Method::GET, target, &HeaderMap::new(), b"", 1_800_000_000)
            .expect_err("unsigned");
        assert_eq!(err.status, http::StatusCode::UNAUTHORIZED);

        // Wrong key -> 401
        let bad_key = vec![0x99u8; 32];
        let bad_sig_hdrs = signed_v3_headers(
            &bad_key,
            tenant_id,
            "user-alice",
            "Alice",
            workspace_id,
            None,
            1,
            1_800_000_000,
            "10000000000000000000000000000001",
            &Method::GET,
            target,
            b"",
        );
        let err = auth
            .verify_request_at(&Method::GET, target, &bad_sig_hdrs, b"", 1_800_000_000)
            .expect_err("bad sig");
        assert_eq!(err.status, http::StatusCode::UNAUTHORIZED);

        // Expired ts (> 60s skew) -> 401
        let expired_hdrs = signed_v3_headers(
            &key,
            tenant_id,
            "user-alice",
            "Alice",
            workspace_id,
            None,
            1,
            1_800_000_000,
            "10000000000000000000000000000002",
            &Method::GET,
            target,
            b"",
        );
        let err = auth
            .verify_request_at(&Method::GET, target, &expired_hdrs, b"", 1_800_000_061)
            .expect_err("expired");
        assert_eq!(err.status, http::StatusCode::UNAUTHORIZED);

        // Valid signature, different owner -> 403
        let wrong_owner = signed_v3_headers(
            &key,
            tenant_id,
            "user-bob",
            "Bob",
            workspace_id,
            None,
            1,
            1_800_000_000,
            "10000000000000000000000000000003",
            &Method::GET,
            target,
            b"",
        );
        let err = auth
            .verify_request_at(&Method::GET, target, &wrong_owner, b"", 1_800_000_000)
            .expect_err("wrong owner");
        assert_eq!(err.status, http::StatusCode::FORBIDDEN);

        // Valid signature, different workspace -> 403
        let other_ws = Uuid::from_u128(0xdead_beef_dead_beef_dead_beef_dead_beef);
        let wrong_ws = signed_v3_headers(
            &key,
            tenant_id,
            "user-alice",
            "Alice",
            other_ws,
            None,
            1,
            1_800_000_000,
            "10000000000000000000000000000004",
            &Method::GET,
            target,
            b"",
        );
        let err = auth
            .verify_request_at(&Method::GET, target, &wrong_ws, b"", 1_800_000_000)
            .expect_err("wrong workspace");
        assert_eq!(err.status, http::StatusCode::FORBIDDEN);

        // Valid signature, different tenant -> 403
        let other_tenant = Uuid::from_u128(0x9999_8888_7777_6666_5555_4444_3333_2222);
        let wrong_tenant = signed_v3_headers(
            &key,
            other_tenant,
            "user-alice",
            "Alice",
            workspace_id,
            None,
            1,
            1_800_000_000,
            "10000000000000000000000000000005",
            &Method::GET,
            target,
            b"",
        );
        let err = auth
            .verify_request_at(&Method::GET, target, &wrong_tenant, b"", 1_800_000_000)
            .expect_err("wrong tenant");
        assert_eq!(err.status, http::StatusCode::FORBIDDEN);
    }

    #[test]
    fn astra_075_data_workspace_header_is_cryptographically_bound_in_v3() {
        let (auth, key, tenant_id, workspace_id) = sample_authenticator();
        let data_ws = Uuid::from_u128(0xaaaa_bbbb_cccc_dddd_eeee_ffff_0000_1111);
        let ts = 1_800_000_000;
        let target = "/api/v1/auth/status";

        // 1. Injected x-aiguard-data-workspace-id on a signature computed without it MUST fail (401).
        let mut injected = signed_v3_headers(
            &key,
            tenant_id,
            "user-alice",
            "Alice",
            workspace_id,
            None,
            7,
            ts,
            "20000000000000000000000000000001",
            &Method::GET,
            target,
            b"",
        );
        injected.insert(
            HEADER_AIGUARD_DATA_WORKSPACE_ID,
            HeaderValue::from_str(&data_ws.to_string()).expect("hdr"),
        );
        let err = auth
            .verify_request_at(&Method::GET, target, &injected, b"", ts + 5)
            .expect_err("injected data_workspace header must fail closed");
        assert_eq!(err.status, http::StatusCode::UNAUTHORIZED);

        // 2. Malformed x-aiguard-data-workspace-id MUST fail closed (403).
        let mut malformed_ws = signed_v3_headers(
            &key,
            tenant_id,
            "user-alice",
            "Alice",
            workspace_id,
            None,
            7,
            ts,
            "20000000000000000000000000000002",
            &Method::GET,
            target,
            b"",
        );
        malformed_ws.insert(
            HEADER_AIGUARD_DATA_WORKSPACE_ID,
            HeaderValue::from_static("not-a-uuid"),
        );
        let err = auth
            .verify_request_at(&Method::GET, target, &malformed_ws, b"", ts + 5)
            .expect_err("malformed data_workspace header must fail closed");
        assert_eq!(err.status, http::StatusCode::FORBIDDEN);

        // 3. Canonical v3 signature with matching x-aiguard-data-workspace-id succeeds.
        let valid_v3 = signed_v3_headers(
            &key,
            tenant_id,
            "user-alice",
            "Alice",
            workspace_id,
            Some(data_ws),
            7,
            ts,
            "20000000000000000000000000000003",
            &Method::GET,
            target,
            b"",
        );
        let verified = auth
            .verify_request_at(&Method::GET, target, &valid_v3, b"", ts + 5)
            .expect("canonical v3 signature must succeed");
        assert_eq!(verified.data_workspace_id, Some(data_ws));

        // 4. Stripping x-aiguard-data-workspace-id from a bound v3 signature MUST fail (401).
        let mut stripped = signed_v3_headers(
            &key,
            tenant_id,
            "user-alice",
            "Alice",
            workspace_id,
            Some(data_ws),
            7,
            ts,
            "20000000000000000000000000000004",
            &Method::GET,
            target,
            b"",
        );
        stripped.remove(HEADER_AIGUARD_DATA_WORKSPACE_ID);
        let err = auth
            .verify_request_at(&Method::GET, target, &stripped, b"", ts + 5)
            .expect_err("stripped data_workspace header must fail");
        assert_eq!(err.status, http::StatusCode::UNAUTHORIZED);
    }

    #[test]
    #[expect(
        clippy::too_many_lines,
        reason = "Suite complète M315 [56] : génération stale, rejeu nonce, substitution méthode/cible/corps, WS upgrade et downgrade v1"
    )]
    fn m315_56_rejects_stale_generation_replay_nonce_method_path_body_and_v1_v2_downgrade() {
        let (auth, key, tenant_id, workspace_id) = sample_authenticator_with_gen(Some(5));
        let ts = 1_800_000_000;
        let body = br#"{"project_name":"alpha"}"#;
        let target = "/api/v1/command/CreateProject?mode=strict";

        // 1. Stale generation N (4) when expected is N+1 (5) -> 401 Unauthorized.
        let stale_gen = signed_v3_headers(
            &key,
            tenant_id,
            "user-alice",
            "Alice",
            workspace_id,
            None,
            4,
            ts,
            "30000000000000000000000000000001",
            &Method::POST,
            target,
            body,
        );
        let err = auth
            .verify_request_at(&Method::POST, target, &stale_gen, body, ts + 2)
            .expect_err("stale generation N must be rejected when expected=N+1");
        assert_eq!(err.status, http::StatusCode::UNAUTHORIZED);

        // 2. Generation 0 -> 401 Unauthorized.
        let zero_gen = signed_v3_headers(
            &key,
            tenant_id,
            "user-alice",
            "Alice",
            workspace_id,
            None,
            0,
            ts,
            "30000000000000000000000000000002",
            &Method::POST,
            target,
            body,
        );
        let err = auth
            .verify_request_at(&Method::POST, target, &zero_gen, body, ts + 2)
            .expect_err("generation 0 must be rejected");
        assert_eq!(err.status, http::StatusCode::UNAUTHORIZED);

        // 3. Valid v3 POST with expected_generation=5 succeeds once, then replay of same nonce MUST fail (401).
        let valid_post = signed_v3_headers(
            &key,
            tenant_id,
            "user-alice",
            "Alice",
            workspace_id,
            None,
            5,
            ts,
            "30000000000000000000000000000003",
            &Method::POST,
            target,
            body,
        );
        let ok = auth
            .verify_request_at(&Method::POST, target, &valid_post, body, ts + 2)
            .expect("first use of nonce must succeed");
        assert_eq!(ok.generation, 5);
        let replay_err = auth
            .verify_request_at(&Method::POST, target, &valid_post, body, ts + 3)
            .expect_err("replay of identical nonce must be rejected");
        assert_eq!(replay_err.status, http::StatusCode::UNAUTHORIZED);

        // 4. Method substitution (GET signed headers replayed on POST) -> 401.
        let get_signed = signed_v3_headers(
            &key,
            tenant_id,
            "user-alice",
            "Alice",
            workspace_id,
            None,
            5,
            ts,
            "30000000000000000000000000000004",
            &Method::GET,
            "/api/v1/auth/status",
            b"",
        );
        let err = auth
            .verify_request_at(
                &Method::POST,
                "/api/v1/auth/status",
                &get_signed,
                b"",
                ts + 2,
            )
            .expect_err("method substitution must fail");
        assert_eq!(err.status, http::StatusCode::UNAUTHORIZED);

        // 5. Path/query substitution -> 401.
        let err = auth
            .verify_request_at(
                &Method::GET,
                "/api/v1/auth/status?tampered=1",
                &get_signed,
                b"",
                ts + 2,
            )
            .expect_err("query substitution must fail");
        assert_eq!(err.status, http::StatusCode::UNAUTHORIZED);

        // 6. Body substitution -> 401.
        let post_signed = signed_v3_headers(
            &key,
            tenant_id,
            "user-alice",
            "Alice",
            workspace_id,
            None,
            5,
            ts,
            "30000000000000000000000000000005",
            &Method::POST,
            target,
            body,
        );
        let err = auth
            .verify_request_at(
                &Method::POST,
                target,
                &post_signed,
                br#"{"project_name":"evil"}"#,
                ts + 2,
            )
            .expect_err("body substitution must fail");
        assert_eq!(err.status, http::StatusCode::UNAUTHORIZED);

        // 7. WebSocket GET upgrade with empty body SHA-256 succeeds and resists replay.
        let ws_target = "/api/v1/events?stream=terminal";
        let ws_hdrs = signed_v3_headers(
            &key,
            tenant_id,
            "user-alice",
            "Alice",
            workspace_id,
            None,
            5,
            ts,
            "30000000000000000000000000000006",
            &Method::GET,
            ws_target,
            b"",
        );
        assert_eq!(
            ws_hdrs
                .get(HEADER_AIGUARD_BODY_SHA256)
                .and_then(|v| v.to_str().ok()),
            Some(EMPTY_BODY_SHA256_HEX)
        );
        let ws_ok = auth
            .verify_request_at(&Method::GET, ws_target, &ws_hdrs, b"", ts + 2)
            .expect("WebSocket GET upgrade v3 signature must succeed");
        assert_eq!(ws_ok.generation, 5);
        let ws_replay = auth
            .verify_request_at(&Method::GET, ws_target, &ws_hdrs, b"", ts + 3)
            .expect_err("WebSocket upgrade replay must fail");
        assert_eq!(ws_replay.status, http::StatusCode::UNAUTHORIZED);

        // 8. Legacy v1/v2 downgrade (missing x-aiguard-auth-version or version=1/2) -> 401.
        let legacy_sig = hex::encode(
            compute_aiguard_identity_hmac(
                &key,
                tenant_id,
                "user-alice",
                "Alice",
                workspace_id,
                5,
                ts,
            )
            .as_ref(),
        );
        let mut legacy = HeaderMap::new();
        legacy.insert(
            HEADER_AIGUARD_TENANT_ID,
            HeaderValue::from_str(&tenant_id.to_string()).expect("hdr"),
        );
        legacy.insert(
            HEADER_AIGUARD_OWNER_PRINCIPAL,
            HeaderValue::from_static("user-alice"),
        );
        legacy.insert(
            HEADER_AIGUARD_OWNER_DISPLAY_NAME,
            HeaderValue::from_static("Alice"),
        );
        legacy.insert(
            HEADER_AIGUARD_WORKSPACE_ID,
            HeaderValue::from_str(&workspace_id.to_string()).expect("hdr"),
        );
        legacy.insert(HEADER_AIGUARD_GENERATION, HeaderValue::from_static("5"));
        legacy.insert(
            HEADER_AIGUARD_AUTH_TS,
            HeaderValue::from_str(&ts.to_string()).expect("hdr"),
        );
        legacy.insert(
            HEADER_AIGUARD_AUTH_SIG,
            HeaderValue::from_str(&legacy_sig).expect("hdr"),
        );
        let err = auth
            .verify_request_at(&Method::GET, "/api/v1/auth/status", &legacy, b"", ts + 2)
            .expect_err("legacy v1 headers without version=3 must be rejected");
        assert_eq!(err.status, http::StatusCode::UNAUTHORIZED);
    }

    #[test]
    fn m315_56_replay_cache_fails_closed_on_saturation_and_evicts_expired_entries() {
        let tenant_id = Uuid::from_u128(0x1111_2222_3333_4444_5555_6666_7777_8888);
        let workspace_id = Uuid::from_u128(0xaaaa_bbbb_cccc_dddd_eeee_ffff_0000_1111);
        let key = vec![0x42u8; 32];
        let cfg = PersistentConfinedUiConfig {
            workspace_id,
            tenant_id,
            owner_principal_id: String::from("user-alice"),
            proxy_auth_key_file: PathBuf::from("/run/secrets/ui-proxy-hmac.key"),
            workspace_label: None,
            return_url: None,
            model_profile_id: None,
            c14_relay_configured: true,
            allow_local_api_keys: false,
            max_clock_skew_secs: 60,
            expected_generation: Some(2),
            data_workspace_id: None,
            data_workspace_slug: None,
            data_workspace_label: None,
            allow_public_workspace_read: false,
        };
        let auth = AiGuardProxyAuthenticator::with_replay_cache_capacity(
            cfg,
            Zeroizing::new(key.clone()),
            2,
        )
        .expect("auth init");
        let ts = 1_800_000_000;
        let target = "/api/v1/auth/status";

        let h1 = signed_v3_headers(
            &key,
            tenant_id,
            "user-alice",
            "Alice",
            workspace_id,
            None,
            2,
            ts,
            "40000000000000000000000000000001",
            &Method::GET,
            target,
            b"",
        );
        let h2 = signed_v3_headers(
            &key,
            tenant_id,
            "user-alice",
            "Alice",
            workspace_id,
            None,
            2,
            ts,
            "40000000000000000000000000000002",
            &Method::GET,
            target,
            b"",
        );
        let h3 = signed_v3_headers(
            &key,
            tenant_id,
            "user-alice",
            "Alice",
            workspace_id,
            None,
            2,
            ts,
            "40000000000000000000000000000003",
            &Method::GET,
            target,
            b"",
        );

        auth.verify_request_at(&Method::GET, target, &h1, b"", ts)
            .expect("slot 1");
        auth.verify_request_at(&Method::GET, target, &h2, b"", ts)
            .expect("slot 2");
        // Cache is now full (2/2) -> slot 3 MUST fail closed (401).
        let err = auth
            .verify_request_at(&Method::GET, target, &h3, b"", ts)
            .expect_err("saturated cache must fail closed");
        assert_eq!(err.status, http::StatusCode::UNAUTHORIZED);

        // After expiry window (> ts + 60), expired nonces are evicted and a fresh request succeeds.
        let h4 = signed_v3_headers(
            &key,
            tenant_id,
            "user-alice",
            "Alice",
            workspace_id,
            None,
            2,
            ts + 120,
            "40000000000000000000000000000004",
            &Method::GET,
            target,
            b"",
        );
        auth.verify_request_at(&Method::GET, target, &h4, b"", ts + 120)
            .expect("expired entries evicted; fresh request succeeds");
    }

    #[test]
    fn m315_56_golden_vector_cross_repo_parity_with_ai_guard() {
        // Vecteurs dorés verrouillés octet pour octet avec `ai-guard/tests/m315_bucket2_hardening.rs`.
        let key = [0x42_u8; 32];
        let tenant_id = Uuid::from_u128(0x1111_2222_3333_4444_5555_6666_7777_8888);
        let workspace_id = Uuid::from_u128(0xaaaa_bbbb_cccc_dddd_eeee_ffff_0000_1111);
        let data_workspace_id = Uuid::from_u128(0xdead_beef_cafe_babe_0123_4567_89ab_cdef);
        let body = br#"{"action":"run"}"#;
        let body_sha256 = sha256_hex_lower(body);
        assert_eq!(
            body_sha256,
            "ad3c2a08c5c85ca19511fa98f4c129be3b8ef474023f0e2209e7affbdd6cfb72"
        );

        let unscoped = hex::encode(
            compute_aiguard_request_hmac_v3(
                &key,
                &AiGuardRequestSignatureInput {
                    tenant_id,
                    owner_principal_id: "user-alice",
                    owner_display_name: "Alice Martin",
                    workspace_id,
                    data_workspace_id: None,
                    generation: 7,
                    ts_unix: 1_800_000_000,
                    nonce: "0123456789abcdef0123456789abcdef",
                    method_upper: "POST",
                    target: "/api/v1/commands?mode=strict",
                    body_sha256: &body_sha256,
                },
            )
            .as_ref(),
        );
        assert_eq!(
            unscoped,
            "3acb04116a15177a805f2df9539dacccb18262b0c7b4e24c01b0968c1faa8286"
        );

        let scoped = hex::encode(
            compute_aiguard_request_hmac_v3(
                &key,
                &AiGuardRequestSignatureInput {
                    tenant_id,
                    owner_principal_id: "user-alice",
                    owner_display_name: "Alice Martin",
                    workspace_id,
                    data_workspace_id: Some(data_workspace_id),
                    generation: 7,
                    ts_unix: 1_800_000_000,
                    nonce: "0123456789abcdef0123456789abcdef",
                    method_upper: "POST",
                    target: "/api/v1/commands?mode=strict",
                    body_sha256: &body_sha256,
                },
            )
            .as_ref(),
        );
        assert_eq!(
            scoped,
            "917782157134fb990d0e59a97004ff4e5227d0cebc9114c2cd3522879ba84d1b"
        );
    }
}
