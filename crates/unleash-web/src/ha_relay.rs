// SPDX-License-Identifier: Apache-2.0
//! Relais interne authentifié Standby → Leader pour `unleash-web` en mode `active_lease` (`HYP-UNL-009`).
//!
//! - Préserve `INV-032` : `unleashd` n'ouvre aucun port TCP ; seul `unleash-web` relaie les
//!   opérations métier vers `ha_leader_web_url` annoncé par le leader actif dans `unleash_ha_leases`.
//! - Authentification mutuelle par clé dérivée HKDF-SHA256 depuis `session_signing_key_file`
//!   (`X-Unleash-HA-Hop: 1`, `X-Unleash-HA-Relay-Ts`, `X-Unleash-HA-Relay-Sig`), avec garde
//!   anti-boucle et fenêtre horaire bornée (`<= 30 s`).

use std::time::Duration;

use bytes::Bytes;
use chrono::Utc;
use http::header::{ACCEPT, AUTHORIZATION, CONTENT_TYPE, COOKIE, ORIGIN};
use http::{HeaderMap, HeaderName, HeaderValue, Method, StatusCode};
use http_body_util::combinators::BoxBody;
use http_body_util::{BodyExt as _, Full};
use ring::{hkdf, hmac};
use serde_json::Value;
use zeroize::Zeroizing;

use crate::security::{CSRF_HEADER_NAME, SEC_FETCH_SITE_HEADER};

/// En-tête de garde anti-boucle marquant une requête déjà relayée d'un Standby vers le Leader.
pub const HA_RELAY_HOP_HEADER: &str = "x-unleash-ha-hop";
/// En-tête portant l'horodatage Unix (secondes) de signature du relais interne.
pub const HA_RELAY_TS_HEADER: &str = "x-unleash-ha-relay-ts";
/// En-tête signé indiquant si la requête client initiale est arrivée en contexte sécurisé HTTPS (`1`/`0`).
pub const HA_RELAY_SECURE_HEADER: &str = "x-unleash-ha-relay-secure";
/// En-tête portant la signature HMAC-SHA256 hexadécimale du relais interne.
pub const HA_RELAY_SIG_HEADER: &str = "x-unleash-ha-relay-sig";

const HA_RELAY_HKDF_SALT: &[u8] = b"unleash.web.ha.relay.salt.v1";
const HA_RELAY_HKDF_INFO: &[u8] = b"unleash.web.ha.relay.hmac.v1";
const HA_RELAY_MAX_SKEW_SECS: i64 = 30;
const HA_RELAY_REQUEST_TIMEOUT: Duration = Duration::from_secs(15);

/// État HA extrait de la sonde `GetDaemonStatus` auprès du daemon co-localisé.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HaDaemonStatus {
    /// Mode HA annoncé (`active_lease` ou `None` en mode `SQLite` local).
    pub ha_mode: Option<String>,
    /// Rôle du daemon co-localisé (`leader` ou `standby`).
    pub ha_role: Option<String>,
    /// Identité du leader courant.
    pub ha_leader_id: Option<String>,
    /// URL HTTP(S) de la façade `unleash-web` du leader actif pour le relais Standby → Leader.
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
}

impl std::fmt::Debug for HaRelayAuth {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("HaRelayAuth")
            .field("key", &"<REDACTED>")
            .finish()
    }
}

impl HaRelayAuth {
    /// Dérive la clé de signature de relais depuis la clé partagée `session_signing_key`.
    #[must_use]
    pub fn derive_from_signing_key(signing_key: &[u8]) -> Self {
        let salt = hkdf::Salt::new(hkdf::HKDF_SHA256, HA_RELAY_HKDF_SALT);
        let prk = salt.extract(signing_key);
        let mut derived = Zeroizing::new([0u8; 32]);
        let info = [HA_RELAY_HKDF_INFO];
        if let Ok(okm) = prk.expand(&info, HkdfKeyLen32) {
            let _ = okm.fill(derived.as_mut());
        }
        Self { key_bytes: derived }
    }

    /// Calcule la signature HMAC-SHA256 hexadécimale d'un saut Standby → Leader.
    #[must_use]
    pub fn sign_hop(
        &self,
        method: &Method,
        path_and_query: &str,
        ts_unix: i64,
        peer_is_secure: bool,
    ) -> String {
        let key = hmac::Key::new(hmac::HMAC_SHA256, self.key_bytes.as_slice());
        let secure_flag = if peer_is_secure { "1" } else { "0" };
        let msg = format!(
            "{}\n{}\n{ts_unix}\n{secure_flag}",
            method.as_str(),
            path_and_query
        );
        let tag = hmac::sign(&key, msg.as_bytes());
        hex::encode(tag.as_ref())
    }

    /// Vérifie strictement en temps constant une requête entrante portant `X-Unleash-HA-Hop`.
    ///
    /// Retourne `Ok(peer_is_secure)` authentifié cryptographiquement par le Standby émetteur.
    ///
    /// # Errors
    /// Retourne une raison statique si un en-tête manque, est mal formé, périmé ou forgé.
    pub fn verify_hop(
        &self,
        headers: &HeaderMap,
        method: &Method,
        path_and_query: &str,
        now_unix: i64,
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
        let sig_hex = headers
            .get(HA_RELAY_SIG_HEADER)
            .and_then(|v| v.to_str().ok())
            .ok_or("signature de relais HA manquante")?;
        let sig_bytes =
            hex::decode(sig_hex.trim()).map_err(|_| "signature de relais HA invalide")?;
        let key = hmac::Key::new(hmac::HMAC_SHA256, self.key_bytes.as_slice());
        let msg = format!(
            "{}\n{}\n{ts_unix}\n{secure_raw}",
            method.as_str(),
            path_and_query
        );
        hmac::verify(&key, msg.as_bytes(), &sig_bytes)
            .map_err(|_| "signature HMAC de relais HA refusée")?;
        Ok(peer_is_secure)
    }
}

struct HkdfKeyLen32;

impl hkdf::KeyType for HkdfKeyLen32 {
    fn len(&self) -> usize {
        32
    }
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

/// Relaie une requête HTTP métier déjà authentifiée du Standby vers `leader_web_url`.
///
/// # Errors
/// Retourne un message borné non secret si le leader est injoignable ou en cours de bascule.
#[expect(
    clippy::too_many_arguments,
    reason = "Relais HTTP authentifié Standby -> Leader portant méthode, cible, en-têtes, corps et origine sécurisée"
)]
pub async fn forward_to_leader(
    client: &reqwest::Client,
    leader_web_url: &str,
    relay_auth: &HaRelayAuth,
    method: &Method,
    path_and_query: &str,
    incoming_headers: &HeaderMap,
    body: Vec<u8>,
    public_origin: Option<&str>,
    peer_is_secure: bool,
) -> Result<ResponseStatusAndBody, String> {
    let base = leader_web_url.trim_end_matches('/');
    let target_url = format!("{base}{path_and_query}");
    let reqwest_method = reqwest::Method::from_bytes(method.as_str().as_bytes())
        .map_err(|_| String::from("méthode HTTP de relais invalide"))?;

    let ts_unix = Utc::now().timestamp();
    let secure_flag = if peer_is_secure { "1" } else { "0" };
    let sig = relay_auth.sign_hop(method, path_and_query, ts_unix, peer_is_secure);

    let mut req = crate::problem::attach_outbound_trace_headers(
        client
            .request(reqwest_method, &target_url)
            .timeout(HA_RELAY_REQUEST_TIMEOUT)
            .header(HA_RELAY_HOP_HEADER, "1")
            .header(HA_RELAY_TS_HEADER, ts_unix.to_string())
            .header(HA_RELAY_SECURE_HEADER, secure_flag)
            .header(HA_RELAY_SIG_HEADER, sig),
    );

    for name in [
        COOKIE.as_str(),
        CSRF_HEADER_NAME,
        CONTENT_TYPE.as_str(),
        ACCEPT.as_str(),
        SEC_FETCH_SITE_HEADER,
        AUTHORIZATION.as_str(),
        "x-unleash-workspace",
        "x-ovpt-correlation-id",
        "x-aiguard-step-up",
        "x-unleash-suite-bridge-token",
        "x-unleash-suite-actor",
        "tracestate",
        "last-event-id",
    ] {
        if let Some(val) = incoming_headers.get(name)
            && let Ok(s) = val.to_str()
        {
            req = req.header(name, s);
        }
    }

    // L'origine entrante a déjà été vérifiée par le Standby ; aligner `Origin` sur `public_origin`
    // ou l'origine du leader garantit que le contrôle CSRF du Leader valide le relais interne.
    if incoming_headers.contains_key(ORIGIN) {
        let forwarded_origin = public_origin.unwrap_or(base);
        req = req.header(ORIGIN, forwarded_origin);
    }

    let resp = req
        .body(body)
        .send()
        .await
        .map_err(|err| format!("relais Standby -> Leader injoignable ({err})"))?;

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

/// Construit le client HTTP `reqwest` dédié au relais Standby → Leader (charge la CA PEM si fournie).
///
/// # Errors
/// Retourne une description bornée si le client TLS ne peut être initialisé.
pub fn build_relay_http_client(ca_pem: Option<&[u8]>) -> Result<reqwest::Client, String> {
    let mut builder = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(2))
        .read_timeout(HA_RELAY_REQUEST_TIMEOUT)
        .timeout(HA_RELAY_REQUEST_TIMEOUT)
        .redirect(reqwest::redirect::Policy::none())
        .no_proxy();
    if let Some(pem) = ca_pem {
        let cert = reqwest::Certificate::from_pem(pem)
            .map_err(|err| format!("certificat CA relais HA invalide : {err}"))?;
        builder = builder.add_root_certificate(cert);
    }
    builder
        .build()
        .map_err(|err| format!("initialisation client HTTP relais HA : {err}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn relay_hmac_accepts_valid_hop_and_rejects_tampered_or_expired() {
        let auth = HaRelayAuth::derive_from_signing_key(b"0123456789abcdef0123456789abcdef");
        let now = 1_850_000_000_i64;
        let sig = auth.sign_hop(&Method::POST, "/api/v1/command/CreateProject", now, true);
        let mut headers = HeaderMap::new();
        assert!(
            headers
                .insert(HA_RELAY_HOP_HEADER, HeaderValue::from_static("1"))
                .is_none()
        );
        let _ = headers.insert(HA_RELAY_SECURE_HEADER, HeaderValue::from_static("1"));
        if let Ok(ts_v) = HeaderValue::from_str(&now.to_string()) {
            let _ = headers.insert(HA_RELAY_TS_HEADER, ts_v);
        }
        if let Ok(sig_v) = HeaderValue::from_str(&sig) {
            let _ = headers.insert(HA_RELAY_SIG_HEADER, sig_v);
        }
        assert_eq!(
            auth.verify_hop(
                &headers,
                &Method::POST,
                "/api/v1/command/CreateProject",
                now + 5
            ),
            Ok(true)
        );
        // Chemin modifié -> refusé.
        assert!(
            auth.verify_hop(
                &headers,
                &Method::POST,
                "/api/v1/command/DeleteProject",
                now + 5
            )
            .is_err()
        );
        // Expiré (> 30s) -> refusé.
        assert!(
            auth.verify_hop(
                &headers,
                &Method::POST,
                "/api/v1/command/CreateProject",
                now + 60
            )
            .is_err()
        );
        // Drapeau sécurisé falsifié -> refusé.
        let mut tampered_sec = headers.clone();
        let _ = tampered_sec.insert(HA_RELAY_SECURE_HEADER, HeaderValue::from_static("0"));
        assert!(
            auth.verify_hop(
                &tampered_sec,
                &Method::POST,
                "/api/v1/command/CreateProject",
                now + 5
            )
            .is_err()
        );
        // Autre clé -> refusé.
        let other = HaRelayAuth::derive_from_signing_key(b"fedcba9876543210fedcba9876543210");
        assert!(
            other
                .verify_hop(
                    &headers,
                    &Method::POST,
                    "/api/v1/command/CreateProject",
                    now + 5
                )
                .is_err()
        );
    }
}
