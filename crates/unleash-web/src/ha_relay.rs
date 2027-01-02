// SPDX-License-Identifier: Apache-2.0
//! Relais interne authentifié Standby → Leader pour `unleash-web` en mode `active_lease` (`HYP-UNL-009`).
//!
//! - Préserve `INV-032` : `unleashd` n'ouvre aucun port TCP ; seul `unleash-web` relaie les
//!   opérations métier vers `ha_leader_web_url` annoncé par le leader actif dans `unleash_ha_leases`.
//! - Le saut Standby → Leader exige `https://` (TLS natif). L'authentification mutuelle utilise une
//!   clé dérivée HKDF-SHA256 depuis `session_signing_key_file` (`X-Unleash-HA-Hop: 1`,
//!   `X-Unleash-HA-Relay-Ts`, `X-Unleash-HA-Relay-Nonce`, `X-Unleash-HA-Relay-Sig`), avec garde
//!   anti-boucle, fenêtre horaire bornée (`<= 30 s`) et anti-rejeu borné du nonce (`<= 16_384`).
//! - Le HMAC couvre méthode, `path_and_query`, horodatage, drapeau sécurisé, nonce, SHA-256 du
//!   corps et les en-têtes d'authentification canoniques (`Cookie`, CSRF, workspace, suite-bridge, etc.).

use std::collections::HashMap;
use std::net::{IpAddr, SocketAddr};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::Duration;

use bytes::Bytes;
use chrono::Utc;
use http::header::{ACCEPT, AUTHORIZATION, CONTENT_TYPE, COOKIE, ORIGIN};
use http::{HeaderMap, HeaderName, HeaderValue, Method, StatusCode};
use http_body_util::combinators::BoxBody;
use http_body_util::{BodyExt as _, Full};
use ring::{hkdf, hmac};
use serde_json::Value;
use sha2::{Digest as _, Sha256};
use url::Url;
use zeroize::Zeroizing;

use crate::security::{CSRF_HEADER_NAME, SEC_FETCH_SITE_HEADER};
use crate::suite::{MFA_STEP_UP_HEADER, SUITE_ACTOR_SUB_HEADER, SUITE_BRIDGE_TOKEN_HEADER};

/// En-tête de garde anti-boucle marquant une requête déjà relayée d'un Standby vers le Leader.
pub const HA_RELAY_HOP_HEADER: &str = "x-unleash-ha-hop";
/// En-tête portant l'horodatage Unix (secondes) de signature du relais interne.
pub const HA_RELAY_TS_HEADER: &str = "x-unleash-ha-relay-ts";
/// En-tête signé indiquant si la requête client initiale est arrivée en contexte sécurisé HTTPS (`1`/`0`).
pub const HA_RELAY_SECURE_HEADER: &str = "x-unleash-ha-relay-secure";
/// En-tête portant le nonce unique anti-rejeu du relais interne.
pub const HA_RELAY_NONCE_HEADER: &str = "x-unleash-ha-relay-nonce";
/// En-tête portant la signature HMAC-SHA256 hexadécimale du relais interne.
pub const HA_RELAY_SIG_HEADER: &str = "x-unleash-ha-relay-sig";

const HA_RELAY_HKDF_SALT: &[u8] = b"unleash.web.ha.relay.salt.v1";
const HA_RELAY_HKDF_INFO: &[u8] = b"unleash.web.ha.relay.hmac.v2";
const HA_RELAY_MAX_SKEW_SECS: i64 = 30;
const HA_RELAY_REQUEST_TIMEOUT: Duration = Duration::from_secs(15);
const HA_RELAY_NONCE_BYTES: usize = 16;
/// Plafond strict de nonces conservés dans la fenêtre anti-rejeu (protection `DoS` mémoire).
pub const HA_RELAY_MAX_SEEN_NONCES: usize = 16_384;
/// Plafond du cache de clients HTTPS résolus par `(dns_name, SocketAddr)`.
const HA_RELAY_MAX_CACHED_CLIENTS: usize = 32;

/// En-têtes d'authentification / contexte liés au HMAC du saut Standby → Leader.
const HA_RELAY_SIGNED_HEADERS: &[&str] = &[
    "authorization",
    "content-type",
    "cookie",
    CSRF_HEADER_NAME,
    "origin",
    MFA_STEP_UP_HEADER,
    SUITE_ACTOR_SUB_HEADER,
    SUITE_BRIDGE_TOKEN_HEADER,
    "x-unleash-workspace",
];

/// État HA extrait de la sonde `GetDaemonStatus` auprès du daemon co-localisé.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HaDaemonStatus {
    /// Mode HA annoncé (`active_lease` ou `None` en mode `SQLite` local).
    pub ha_mode: Option<String>,
    /// Rôle du daemon co-localisé (`leader` ou `standby`).
    pub ha_role: Option<String>,
    /// Identité du leader courant.
    pub ha_leader_id: Option<String>,
    /// URL HTTPS de la façade `unleash-web` du leader actif pour le relais Standby → Leader.
    pub ha_leader_web_url: Option<String>,
    /// Clôture monotone courante du bail HA.
    pub ha_fence: Option<u64>,
    /// `true` lorsque le leader courant détient un bail non expiré dans `MySQL`.
    pub ha_leader_healthy: bool,
}

impl HaDaemonStatus {
    /// Extrait l'état HA depuis le résultat JSON de `GetDaemonStatus`.
    #[must_use]
    pub fn from_daemon_status(value: &Value) -> Self {
        let ha_mode = value
            .get("ha_mode")
            .and_then(Value::as_str)
            .map(str::to_owned);
        let ha_role = value
            .get("ha_role")
            .and_then(Value::as_str)
            .map(str::to_owned);
        let ha_leader_id = value
            .get("ha_leader_id")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(str::to_owned);
        let ha_leader_web_url = value
            .get("ha_leader_web_url")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(str::to_owned);
        let ha_fence = value.get("ha_fence").and_then(Value::as_u64);
        let ha_leader_healthy = value
            .get("ha_leader_healthy")
            .and_then(Value::as_bool)
            .unwrap_or(true);
        Self {
            ha_mode,
            ha_role,
            ha_leader_id,
            ha_leader_web_url,
            ha_fence,
            ha_leader_healthy,
        }
    }

    /// Retourne `true` lorsque le daemon co-localisé tourne en mode `active_lease`.
    #[must_use]
    pub fn is_active_lease(&self) -> bool {
        self.ha_mode.as_deref() == Some("active_lease")
    }

    /// Retourne `true` lorsque le daemon co-localisé est en veille (`standby`).
    #[must_use]
    pub fn is_standby(&self) -> bool {
        self.is_active_lease() && self.ha_role.as_deref() == Some("standby")
    }
}

/// Clé HKDF-SHA256 dérivée de `session_signing_key_file` authentifiant le relais Standby → Leader.
#[derive(Clone)]
pub struct HaRelayAuth {
    key_bytes: Zeroizing<[u8; 32]>,
    seen_nonces: Arc<Mutex<HashMap<String, i64>>>,
    max_seen_nonces: usize,
}

impl std::fmt::Debug for HaRelayAuth {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("HaRelayAuth")
            .field("key", &"<REDACTED>")
            .finish_non_exhaustive()
    }
}

impl HaRelayAuth {
    /// Dérive la clé de signature de relais depuis la clé partagée `session_signing_key`.
    #[must_use]
    pub fn derive_from_signing_key(signing_key: &[u8]) -> Self {
        Self::derive_with_nonce_limit(signing_key, HA_RELAY_MAX_SEEN_NONCES)
    }

    fn derive_with_nonce_limit(signing_key: &[u8], max_seen_nonces: usize) -> Self {
        let salt = hkdf::Salt::new(hkdf::HKDF_SHA256, HA_RELAY_HKDF_SALT);
        let prk = salt.extract(signing_key);
        let mut derived = Zeroizing::new([0u8; 32]);
        let info = [HA_RELAY_HKDF_INFO];
        if let Ok(okm) = prk.expand(&info, HkdfKeyLen32) {
            let _ = okm.fill(derived.as_mut());
        }
        Self {
            key_bytes: derived,
            seen_nonces: Arc::new(Mutex::new(HashMap::new())),
            max_seen_nonces: max_seen_nonces.max(1),
        }
    }

    /// Calcule la signature HMAC-SHA256 hexadécimale d'un saut Standby → Leader.
    #[must_use]
    #[expect(
        clippy::too_many_arguments,
        reason = "HMAC du saut HA : méthode, cible, horodatage, drapeau sécurisé, nonce, corps et en-têtes"
    )]
    pub fn sign_hop(
        &self,
        method: &Method,
        path_and_query: &str,
        ts_unix: i64,
        peer_is_secure: bool,
        nonce: &str,
        body: &[u8],
        headers: &HeaderMap,
    ) -> String {
        let key = hmac::Key::new(hmac::HMAC_SHA256, self.key_bytes.as_slice());
        let secure_flag = if peer_is_secure { "1" } else { "0" };
        let msg = relay_hmac_message(
            method,
            path_and_query,
            ts_unix,
            secure_flag,
            nonce,
            body,
            headers,
        );
        let tag = hmac::sign(&key, msg.as_bytes());
        hex::encode(tag.as_ref())
    }

    /// Vérifie strictement en temps constant une requête entrante portant `X-Unleash-HA-Hop`.
    ///
    /// Retourne `Ok(peer_is_secure)` authentifié cryptographiquement par le Standby émetteur.
    ///
    /// # Errors
    /// Retourne une raison statique si un en-tête manque, est mal formé, périmé, rejoué ou forgé.
    pub fn verify_hop(
        &self,
        headers: &HeaderMap,
        method: &Method,
        path_and_query: &str,
        now_unix: i64,
        body: &[u8],
    ) -> Result<bool, &'static str> {
        let ts_raw = headers
            .get(HA_RELAY_TS_HEADER)
            .and_then(|v| v.to_str().ok())
            .ok_or("horodatage de relais HA manquant")?;
        let ts_unix = ts_raw
            .trim()
            .parse::<i64>()
            .map_err(|_| "horodatage de relais HA invalide")?;
        if (now_unix - ts_unix).abs() > HA_RELAY_MAX_SKEW_SECS {
            return Err("horodatage de relais HA expiré");
        }
        let secure_raw = headers
            .get(HA_RELAY_SECURE_HEADER)
            .and_then(|v| v.to_str().ok())
            .map(str::trim)
            .ok_or("drapeau sécurisé de relais HA manquant")?;
        let peer_is_secure = match secure_raw {
            "1" => true,
            "0" => false,
            _ => return Err("drapeau sécurisé de relais HA invalide"),
        };
        let nonce = headers
            .get(HA_RELAY_NONCE_HEADER)
            .and_then(|v| v.to_str().ok())
            .map(str::trim)
            .ok_or("nonce de relais HA manquant")?;
        if !is_relay_nonce(nonce) {
            return Err("nonce de relais HA invalide");
        }
        let sig_hex = headers
            .get(HA_RELAY_SIG_HEADER)
            .and_then(|v| v.to_str().ok())
            .ok_or("signature de relais HA manquante")?;
        let sig_bytes =
            hex::decode(sig_hex.trim()).map_err(|_| "signature de relais HA invalide")?;
        let key = hmac::Key::new(hmac::HMAC_SHA256, self.key_bytes.as_slice());
        let msg = relay_hmac_message(
            method,
            path_and_query,
            ts_unix,
            secure_raw,
            nonce,
            body,
            headers,
        );
        hmac::verify(&key, msg.as_bytes(), &sig_bytes)
            .map_err(|_| "signature HMAC de relais HA refusée")?;
        self.remember_nonce(nonce, now_unix)?;
        Ok(peer_is_secure)
    }

    fn remember_nonce(&self, nonce: &str, now_unix: i64) -> Result<(), &'static str> {
        let mut seen = self
            .seen_nonces
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        seen.retain(|_, ts| (now_unix - *ts).abs() <= HA_RELAY_MAX_SKEW_SECS);
        if seen.contains_key(nonce) {
            return Err("nonce de relais HA déjà utilisé");
        }
        if seen.len() >= self.max_seen_nonces {
            return Err("table anti-rejeu du relais HA saturée");
        }
        seen.insert(nonce.to_owned(), now_unix);
        Ok(())
    }
}

struct HkdfKeyLen32;

impl hkdf::KeyType for HkdfKeyLen32 {
    fn len(&self) -> usize {
        32
    }
}

/// Pool borné de clients HTTPS `reqwest` pour le relais Standby → Leader.
///
/// Réutilise le client de base ainsi que les clients dédiés avec `.resolve(dns_name, addr)`
/// afin d'éviter la reconstruction d'un pool TLS par requête en mode `prod-ha`.
#[derive(Clone)]
pub struct HaRelayClientPool {
    default_client: reqwest::Client,
    ca_pem: Option<Arc<Vec<u8>>>,
    resolved_clients: Arc<Mutex<HashMap<(String, SocketAddr), reqwest::Client>>>,
}

impl std::fmt::Debug for HaRelayClientPool {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("HaRelayClientPool")
            .field("ca_configured", &self.ca_pem.is_some())
            .finish_non_exhaustive()
    }
}

impl HaRelayClientPool {
    /// Construit le pool de clients HTTPS du relais Standby → Leader.
    ///
    /// # Errors
    /// Retourne une description bornée si la CA PEM ou le client TLS initial échoue.
    pub fn new(ca_pem: Option<Vec<u8>>) -> Result<Self, String> {
        let default_client = build_relay_http_client(ca_pem.as_deref())?;
        Ok(Self {
            default_client,
            ca_pem: ca_pem.map(Arc::new),
            resolved_clients: Arc::new(Mutex::new(HashMap::new())),
        })
    }

    /// Retourne le client HTTPS mutualisé pour la cible, en cachant par `(dns_name, SocketAddr)`.
    ///
    /// # Errors
    /// Retourne une description bornée si la construction du client résolu échoue.
    pub fn client_for_resolve(
        &self,
        resolve: Option<&(String, SocketAddr)>,
    ) -> Result<reqwest::Client, String> {
        let Some((dns_name, addr)) = resolve else {
            return Ok(self.default_client.clone());
        };
        let key = (dns_name.clone(), *addr);
        {
            let guard = self
                .resolved_clients
                .lock()
                .unwrap_or_else(PoisonError::into_inner);
            if let Some(existing) = guard.get(&key) {
                return Ok(existing.clone());
            }
        }
        let built = build_relay_http_client_with_resolve(
            self.ca_pem.as_deref().map(Vec::as_slice),
            dns_name,
            *addr,
        )?;
        let mut guard = self
            .resolved_clients
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        if guard.len() >= HA_RELAY_MAX_CACHED_CLIENTS {
            guard.clear();
        }
        let entry = guard.entry(key).or_insert(built);
        Ok(entry.clone())
    }
}

fn is_relay_nonce(nonce: &str) -> bool {
    nonce.len() == HA_RELAY_NONCE_BYTES * 2 && nonce.bytes().all(|b| b.is_ascii_hexdigit())
}

fn body_sha256_hex(body: &[u8]) -> String {
    hex::encode(Sha256::digest(body))
}

fn canonical_signed_headers(headers: &HeaderMap) -> String {
    let mut out = String::new();
    for name in HA_RELAY_SIGNED_HEADERS {
        out.push_str(name);
        out.push(':');
        if let Some(val) = headers.get(*name)
            && let Ok(s) = val.to_str()
        {
            out.push_str(s);
        }
        out.push('\n');
    }
    out
}

fn relay_hmac_message(
    method: &Method,
    path_and_query: &str,
    ts_unix: i64,
    secure_flag: &str,
    nonce: &str,
    body: &[u8],
    headers: &HeaderMap,
) -> String {
    format!(
        "{}\n{}\n{ts_unix}\n{secure_flag}\n{nonce}\n{}\n{}",
        method.as_str(),
        path_and_query,
        body_sha256_hex(body),
        canonical_signed_headers(headers)
    )
}

fn generate_relay_nonce() -> Result<String, String> {
    let mut raw = [0u8; HA_RELAY_NONCE_BYTES];
    getrandom::fill(&mut raw).map_err(|err| format!("entropie nonce relais HA : {err}"))?;
    Ok(hex::encode(raw))
}

/// Indique si l'URL leader du relais HA est un `https://` utilisable (fail-closed sinon).
#[must_use]
pub fn is_https_leader_web_url(url: &str) -> bool {
    let trimmed = url.trim();
    trimmed.starts_with("https://")
        && trimmed.len() <= 512
        && !trimmed.chars().any(|c| c.is_control() || c.is_whitespace())
}

/// Indique si la requête entrante porte déjà le marqueur anti-boucle de relais HA.
#[must_use]
pub fn has_relay_hop_header(headers: &HeaderMap) -> bool {
    headers.contains_key(HA_RELAY_HOP_HEADER)
}

/// Indique si un chemin API métier doit être relayé au Leader actif lorsqu'un Standby le reçoit.
#[must_use]
pub fn is_leader_relayed_api_path(path: &str) -> bool {
    matches!(
        path,
        "/api/v1/operations"
            | "/api/v1/markdown"
            | "/api/v1/secrets/import-write-only"
            | "/api/v1/suite/pending-summary"
            | "/api/v1/suite/emergency-revoke"
            | "/api/v1/suite/workspaces/provision"
    ) || path.starts_with("/api/v1/query/")
        || path.starts_with("/api/v1/command/")
}

/// Cible HTTPS du Leader, éventuellement réécrite pour vérifier le certificat via `public_origin`
/// tout en joignant l'IP du Pod leader.
struct RelayHttpsTarget {
    request_base: String,
    resolve: Option<(String, SocketAddr)>,
}

fn parse_url_host_ip(host: &str) -> Option<IpAddr> {
    let trimmed = host
        .strip_prefix('[')
        .and_then(|inner| inner.strip_suffix(']'))
        .unwrap_or(host);
    trimmed.parse().ok()
}

fn resolve_relay_https_target(
    leader_web_url: &str,
    public_origin: Option<&str>,
) -> Result<RelayHttpsTarget, String> {
    if !is_https_leader_web_url(leader_web_url) {
        return Err(String::from(
            "relais Standby -> Leader exige une URL leader https:// (HTTP clair refusé)",
        ));
    }
    let parsed = Url::parse(leader_web_url.trim())
        .map_err(|_| String::from("URL HTTPS du leader HA invalide"))?;
    if parsed.scheme() != "https" {
        return Err(String::from(
            "relais Standby -> Leader exige une URL leader https:// (HTTP clair refusé)",
        ));
    }
    let host = parsed
        .host_str()
        .ok_or_else(|| String::from("URL HTTPS du leader HA sans hôte"))?;
    let port = parsed
        .port_or_known_default()
        .ok_or_else(|| String::from("URL HTTPS du leader HA sans port"))?;
    let request_base = leader_web_url.trim().trim_end_matches('/').to_owned();

    let origin_host = public_origin.and_then(|origin| {
        Url::parse(origin)
            .ok()
            .and_then(|u| u.host_str().map(str::to_owned))
    });
    let host_is_ip = parse_url_host_ip(host).is_some();
    if host_is_ip
        && let Some(dns_name) = origin_host
        && parse_url_host_ip(&dns_name).is_none()
        && dns_name != host
    {
        let ip = parse_url_host_ip(host).ok_or_else(|| String::from("IP du leader HA invalide"))?;
        let mut rewritten = parsed.clone();
        rewritten
            .set_host(Some(&dns_name))
            .map_err(|_| String::from("réécriture SNI du relais HA impossible"))?;
        rewritten
            .set_port(Some(port))
            .map_err(|()| String::from("port du relais HA invalide"))?;
        let rewritten_base = rewritten.as_str().trim_end_matches('/').to_owned();
        return Ok(RelayHttpsTarget {
            request_base: rewritten_base,
            resolve: Some((dns_name, SocketAddr::new(ip, port))),
        });
    }

    Ok(RelayHttpsTarget {
        request_base,
        resolve: None,
    })
}

/// Relaie une requête HTTPS métier déjà authentifiée du Standby vers `leader_web_url`.
///
/// # Errors
/// Retourne un message borné non secret si le leader est injoignable ou en cours de bascule.
#[expect(
    clippy::too_many_arguments,
    reason = "Relais HTTPS authentifié Standby -> Leader portant méthode, cible, en-têtes, corps et origine sécurisée"
)]
pub async fn forward_to_leader(
    client_pool: &HaRelayClientPool,
    leader_web_url: &str,
    relay_auth: &HaRelayAuth,
    method: &Method,
    path_and_query: &str,
    incoming_headers: &HeaderMap,
    body: Vec<u8>,
    public_origin: Option<&str>,
    peer_is_secure: bool,
) -> Result<ResponseStatusAndBody, String> {
    let target = resolve_relay_https_target(leader_web_url, public_origin)?;
    let http = client_pool.client_for_resolve(target.resolve.as_ref())?;
    let target_url = format!("{}{path_and_query}", target.request_base);
    let reqwest_method = reqwest::Method::from_bytes(method.as_str().as_bytes())
        .map_err(|_| String::from("méthode HTTP de relais invalide"))?;

    let ts_unix = Utc::now().timestamp();
    let secure_flag = if peer_is_secure { "1" } else { "0" };
    let nonce = generate_relay_nonce()?;

    let signed_headers = collect_relay_forward_headers(
        incoming_headers,
        public_origin,
        target.request_base.as_str(),
    );

    let sig = relay_auth.sign_hop(
        method,
        path_and_query,
        ts_unix,
        peer_is_secure,
        &nonce,
        &body,
        &signed_headers,
    );

    let mut req = crate::problem::attach_outbound_trace_headers(
        http.request(reqwest_method, &target_url)
            .timeout(HA_RELAY_REQUEST_TIMEOUT)
            .header(HA_RELAY_HOP_HEADER, "1")
            .header(HA_RELAY_TS_HEADER, ts_unix.to_string())
            .header(HA_RELAY_SECURE_HEADER, secure_flag)
            .header(HA_RELAY_NONCE_HEADER, nonce)
            .header(HA_RELAY_SIG_HEADER, sig),
    );

    for (name, val) in &signed_headers {
        if let Ok(s) = val.to_str() {
            req = req.header(name.as_str(), s);
        }
    }

    let resp = req
        .body(body)
        .send()
        .await
        .map_err(|err| format!("relais Standby -> Leader injoignable ({err})"))?;
    relay_response_from_leader(resp).await
}

fn collect_relay_forward_headers(
    incoming_headers: &HeaderMap,
    public_origin: Option<&str>,
    leader_base: &str,
) -> HeaderMap {
    let mut forwarded = HeaderMap::new();
    for name in [
        COOKIE.as_str(),
        CSRF_HEADER_NAME,
        CONTENT_TYPE.as_str(),
        ACCEPT.as_str(),
        SEC_FETCH_SITE_HEADER,
        AUTHORIZATION.as_str(),
        "x-unleash-workspace",
        "x-ovpt-correlation-id",
        MFA_STEP_UP_HEADER,
        SUITE_BRIDGE_TOKEN_HEADER,
        SUITE_ACTOR_SUB_HEADER,
        "tracestate",
        "last-event-id",
    ] {
        if let Some(val) = incoming_headers.get(name)
            && let Ok(s) = val.to_str()
            && let (Ok(hn), Ok(hv)) = (
                HeaderName::from_bytes(name.as_bytes()),
                HeaderValue::from_str(s),
            )
        {
            forwarded.insert(hn, hv);
        }
    }

    // L'origine entrante a déjà été vérifiée par le Standby ; aligner `Origin` sur `public_origin`
    // ou l'origine du leader garantit que le contrôle CSRF du Leader valide le relais interne.
    if incoming_headers.contains_key(ORIGIN) {
        let forwarded_origin = public_origin.unwrap_or(leader_base);
        if let Ok(hv) = HeaderValue::from_str(forwarded_origin) {
            forwarded.insert(ORIGIN, hv);
        }
    }
    forwarded
}

async fn relay_response_from_leader(
    resp: reqwest::Response,
) -> Result<ResponseStatusAndBody, String> {
    let status = StatusCode::from_u16(resp.status().as_u16()).unwrap_or(StatusCode::BAD_GATEWAY);
    let mut forwarded_headers = Vec::new();
    for (name, val) in resp.headers() {
        let lower = name.as_str();
        if matches!(
            lower,
            "content-type"
                | "cache-control"
                | "x-request-id"
                | "retry-after"
                | "set-cookie"
                | "allow"
        ) && let (Ok(hn), Ok(hv)) = (
            HeaderName::from_bytes(lower.as_bytes()),
            HeaderValue::from_bytes(val.as_bytes()),
        ) {
            forwarded_headers.push((hn, hv));
        }
    }
    let bytes = resp
        .bytes()
        .await
        .map_err(|err| format!("lecture réponse Leader relayée impossible ({err})"))?;
    Ok(ResponseStatusAndBody {
        status,
        headers: forwarded_headers,
        body: bytes,
    })
}

/// Réponse brute renvoyée par le Leader et retransmise par le Standby.
#[derive(Debug)]
pub struct ResponseStatusAndBody {
    /// Statut HTTP retourné par le Leader.
    pub status: StatusCode,
    /// En-têtes filtrés à préserver (`Content-Type`, `X-Request-ID`, `Set-Cookie`, etc.).
    pub headers: Vec<(HeaderName, HeaderValue)>,
    /// Corps binaire de la réponse.
    pub body: Bytes,
}

impl ResponseStatusAndBody {
    /// Convertit en réponse HTTP `hyper` prête à recevoir les en-têtes de sécurité locaux.
    #[must_use]
    pub fn into_http_response(self) -> http::Response<BoxBody<Bytes, std::io::Error>> {
        let mut builder = http::Response::builder().status(self.status);
        for (name, val) in self.headers {
            builder = builder.header(name, val);
        }
        builder
            .body(Full::new(self.body).map_err(|never| match never {}).boxed())
            .unwrap_or_else(|_| {
                http::Response::new(
                    Full::new(Bytes::new())
                        .map_err(|never| match never {})
                        .boxed(),
                )
            })
    }
}

fn relay_http_client_builder(ca_pem: Option<&[u8]>) -> Result<reqwest::ClientBuilder, String> {
    let mut builder = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(2))
        .read_timeout(HA_RELAY_REQUEST_TIMEOUT)
        .timeout(HA_RELAY_REQUEST_TIMEOUT)
        .redirect(reqwest::redirect::Policy::none())
        .https_only(true)
        .no_proxy();
    if let Some(pem) = ca_pem {
        let cert = reqwest::Certificate::from_pem(pem)
            .map_err(|err| format!("certificat CA relais HA invalide : {err}"))?;
        builder = builder.add_root_certificate(cert);
    }
    Ok(builder)
}

/// Construit le client HTTPS `reqwest` dédié au relais Standby → Leader (charge la CA PEM si fournie).
///
/// # Errors
/// Retourne une description bornée si le client TLS ne peut être initialisé.
pub fn build_relay_http_client(ca_pem: Option<&[u8]>) -> Result<reqwest::Client, String> {
    relay_http_client_builder(ca_pem)?
        .build()
        .map_err(|err| format!("initialisation client HTTP relais HA : {err}"))
}

fn build_relay_http_client_with_resolve(
    ca_pem: Option<&[u8]>,
    dns_name: &str,
    addr: SocketAddr,
) -> Result<reqwest::Client, String> {
    relay_http_client_builder(ca_pem)?
        .resolve(dns_name, addr)
        .build()
        .map_err(|err| format!("initialisation client HTTPS relais HA : {err}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn signed_headers_fixture(cookie: &str, csrf: &str) -> HeaderMap {
        let mut headers = HeaderMap::new();
        if let Ok(v) = HeaderValue::from_str(cookie) {
            let _ = headers.insert(COOKIE, v);
        }
        if let Ok(v) = HeaderValue::from_str(csrf) {
            let _ = headers.insert(CSRF_HEADER_NAME, v);
        }
        let _ = headers.insert(
            ORIGIN,
            HeaderValue::from_static("https://unleash.example.com"),
        );
        headers
    }

    fn attach_hop_headers(
        headers: &mut HeaderMap,
        now: i64,
        nonce: &str,
        sig: &str,
        secure: &'static str,
    ) {
        let _ = headers.insert(HA_RELAY_HOP_HEADER, HeaderValue::from_static("1"));
        let _ = headers.insert(HA_RELAY_SECURE_HEADER, HeaderValue::from_static(secure));
        if let Ok(ts_v) = HeaderValue::from_str(&now.to_string()) {
            let _ = headers.insert(HA_RELAY_TS_HEADER, ts_v);
        }
        if let Ok(nonce_v) = HeaderValue::from_str(nonce) {
            let _ = headers.insert(HA_RELAY_NONCE_HEADER, nonce_v);
        }
        if let Ok(sig_v) = HeaderValue::from_str(sig) {
            let _ = headers.insert(HA_RELAY_SIG_HEADER, sig_v);
        }
    }

    fn signed_create_project_hop(
        key: &[u8],
        now: i64,
        nonce: &str,
    ) -> (HaRelayAuth, HeaderMap, &'static [u8]) {
        let auth = HaRelayAuth::derive_from_signing_key(key);
        let body = br#"{"op":"CreateProject"}"#;
        let mut headers = signed_headers_fixture("session=abc", "csrf-1");
        let sig = auth.sign_hop(
            &Method::POST,
            "/api/v1/command/CreateProject",
            now,
            true,
            nonce,
            body,
            &headers,
        );
        attach_hop_headers(&mut headers, now, nonce, &sig, "1");
        (auth, headers, body)
    }

    fn fresh_test_nonce() -> String {
        match generate_relay_nonce() {
            Ok(nonce) => nonce,
            Err(err) => {
                assert!(err.is_empty(), "test relay nonce failed: {err}");
                String::new()
            }
        }
    }

    fn fresh_test_key() -> [u8; 32] {
        let mut key = [0_u8; 32];
        assert!(getrandom::fill(&mut key).is_ok());
        key
    }

    #[test]
    fn relay_hmac_accepts_valid_hop_and_rejects_tampered_body_or_cookie() {
        let now = 1_850_000_000_i64;
        let key = fresh_test_key();
        let nonce = fresh_test_nonce();
        let (auth, headers, body) = signed_create_project_hop(&key, now, &nonce);
        assert_eq!(
            auth.verify_hop(
                &headers,
                &Method::POST,
                "/api/v1/command/CreateProject",
                now + 5,
                body
            ),
            Ok(true)
        );
        assert!(
            auth.verify_hop(
                &headers,
                &Method::POST,
                "/api/v1/command/DeleteProject",
                now + 5,
                body
            )
            .is_err()
        );
        assert!(
            auth.verify_hop(
                &headers,
                &Method::POST,
                "/api/v1/command/CreateProject",
                now + 5,
                br#"{"op":"DeleteProject"}"#
            )
            .is_err()
        );
        let mut tampered_cookie = headers.clone();
        let _ = tampered_cookie.insert(COOKIE, HeaderValue::from_static("session=stolen"));
        assert!(
            auth.verify_hop(
                &tampered_cookie,
                &Method::POST,
                "/api/v1/command/CreateProject",
                now + 5,
                body
            )
            .is_err()
        );
        assert!(
            auth.verify_hop(
                &headers,
                &Method::POST,
                "/api/v1/command/CreateProject",
                now + 6,
                body
            )
            .is_err()
        );
    }

    #[test]
    fn relay_hmac_rejects_expired_secure_flag_and_wrong_key() {
        let now = 1_850_000_000_i64;
        let key = fresh_test_key();
        let nonce = fresh_test_nonce();
        let (auth_exp, headers_exp, body) = signed_create_project_hop(&key, now, &nonce);
        assert!(
            auth_exp
                .verify_hop(
                    &headers_exp,
                    &Method::POST,
                    "/api/v1/command/CreateProject",
                    now + 60,
                    body
                )
                .is_err()
        );
        let (auth_sec, mut headers_sec, body_sec) = signed_create_project_hop(&key, now, &nonce);
        let _ = headers_sec.insert(HA_RELAY_SECURE_HEADER, HeaderValue::from_static("0"));
        assert!(
            auth_sec
                .verify_hop(
                    &headers_sec,
                    &Method::POST,
                    "/api/v1/command/CreateProject",
                    now + 5,
                    body_sec
                )
                .is_err()
        );
        let nonce_ok = fresh_test_nonce();
        let (_auth, headers_ok, body_ok) = signed_create_project_hop(&key, now, &nonce_ok);
        let mut other_key = fresh_test_key();
        if other_key == key {
            other_key[0] ^= 0xff;
        }
        let other = HaRelayAuth::derive_from_signing_key(&other_key);
        assert!(
            other
                .verify_hop(
                    &headers_ok,
                    &Method::POST,
                    "/api/v1/command/CreateProject",
                    now + 5,
                    body_ok
                )
                .is_err()
        );
    }

    #[test]
    fn relay_forwards_and_signs_real_suite_bridge_headers() {
        let mut incoming = HeaderMap::new();
        let _ = incoming.insert(
            SUITE_BRIDGE_TOKEN_HEADER,
            HeaderValue::from_static("bridge-s2s-secret"),
        );
        let _ = incoming.insert(
            SUITE_ACTOR_SUB_HEADER,
            HeaderValue::from_static("aiguard-sec-admin"),
        );
        let mut forwarded = collect_relay_forward_headers(
            &incoming,
            Some("https://unleash.prod.k8s.home.arpa"),
            "https://unleash.prod.k8s.home.arpa:7432",
        );
        assert_eq!(
            forwarded
                .get(SUITE_BRIDGE_TOKEN_HEADER)
                .and_then(|v| v.to_str().ok()),
            Some("bridge-s2s-secret")
        );
        assert_eq!(
            forwarded
                .get(SUITE_ACTOR_SUB_HEADER)
                .and_then(|v| v.to_str().ok()),
            Some("aiguard-sec-admin")
        );
        let key = fresh_test_key();
        let auth = HaRelayAuth::derive_from_signing_key(&key);
        let now = 1_850_000_000_i64;
        let nonce = fresh_test_nonce();
        let body = br#"{"subject":"victim"}"#;
        let sig = auth.sign_hop(
            &Method::POST,
            "/api/v1/suite/emergency-revoke",
            now,
            true,
            &nonce,
            body,
            &forwarded,
        );
        attach_hop_headers(&mut forwarded, now, &nonce, &sig, "1");
        let mut tampered_actor = forwarded.clone();
        let _ = tampered_actor.insert(
            SUITE_ACTOR_SUB_HEADER,
            HeaderValue::from_static("spoofed-actor"),
        );
        assert!(
            auth.verify_hop(
                &tampered_actor,
                &Method::POST,
                "/api/v1/suite/emergency-revoke",
                now + 1,
                body,
            )
            .is_err()
        );
        assert_eq!(
            auth.verify_hop(
                &forwarded,
                &Method::POST,
                "/api/v1/suite/emergency-revoke",
                now + 1,
                body,
            ),
            Ok(true)
        );
    }

    #[test]
    fn relay_nonce_table_is_bounded_and_prunes_expired_entries() {
        let key = fresh_test_key();
        let auth = HaRelayAuth::derive_with_nonce_limit(&key, 2);
        let now = 1_850_000_000_i64;
        let nonce_1 = fresh_test_nonce();
        let nonce_2 = fresh_test_nonce();
        let nonce_3 = fresh_test_nonce();
        assert!(auth.remember_nonce(&nonce_1, now).is_ok());
        assert!(auth.remember_nonce(&nonce_2, now).is_ok());
        assert!(
            auth.remember_nonce(&nonce_3, now).is_err(),
            "3rd live nonce beyond cap=2 must fail closed"
        );
        assert!(
            auth.remember_nonce(&nonce_3, now + HA_RELAY_MAX_SKEW_SECS + 1)
                .is_ok(),
            "expired entries must be pruned before admitting fresh nonces"
        );
    }

    #[test]
    fn relay_client_pool_caches_resolved_targets() {
        let pool = HaRelayClientPool::new(None).expect("pool");
        let target = (
            String::from("unleash.prod.k8s.home.arpa"),
            "10.42.0.15:7432".parse().expect("addr"),
        );
        let _c1 = pool.client_for_resolve(Some(&target)).expect("first");
        let _c2 = pool.client_for_resolve(Some(&target)).expect("cached");
        let cached_len = pool
            .resolved_clients
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .len();
        assert_eq!(cached_len, 1);
    }

    #[test]
    fn relay_rejects_cleartext_leader_urls() {
        assert!(!is_https_leader_web_url("http://10.42.0.15:7432"));
        assert!(!is_https_leader_web_url("http://127.0.0.1:7432"));
        assert!(is_https_leader_web_url("https://10.42.0.15:7432"));
        assert!(resolve_relay_https_target("http://10.42.0.15:7432", None).is_err());
        let rewritten = resolve_relay_https_target(
            "https://10.42.0.15:7432",
            Some("https://unleash.prod.k8s.home.arpa"),
        )
        .expect("réécriture SNI");
        assert_eq!(
            rewritten.request_base,
            "https://unleash.prod.k8s.home.arpa:7432"
        );
        assert_eq!(
            rewritten.resolve,
            Some((
                String::from("unleash.prod.k8s.home.arpa"),
                "10.42.0.15:7432".parse().expect("addr")
            ))
        );
        let loopback = resolve_relay_https_target("https://127.0.0.1:17443", None).expect("ip san");
        assert_eq!(loopback.request_base, "https://127.0.0.1:17443");
        assert!(loopback.resolve.is_none());
    }
}
