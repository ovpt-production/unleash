// SPDX-License-Identifier: Apache-2.0
//! Enveloppe canonique d'erreurs HTTP RFC 7807 (`application/problem+json`), assainissement
//! anti-fuite interne et filet anti-panic sans dépendance externe (`M333`, Point 6).
//!
//! - Ne modifie jamais [`unleash_gui_core::GuiErrorPayload`] (verrou CI `ts-rs`).
//! - Préserve intégralement `code`, `reason_code`, `retry_class` et `message` par `#[serde(flatten)]`
//!   afin de maintenir 100 % de compatibilité avec `apps/gui-renderer/src/ipc/webBridge.ts`
//!   (notamment la garde anti-déconnexion `403`).
//! - Empêche toute fuite de messages internes (`rusqlite`, `StoreError`, `std::io::Error`,
//!   chemins de sockets Unix, `serde_json::Error`, payload de panique).

use std::any::Any;
use std::future::Future;
use std::panic::AssertUnwindSafe;
use std::pin::Pin;
use std::task::{Context, Poll};

use bytes::Bytes;
use http::header::{
    ALLOW, CACHE_CONTROL, CONNECTION, CONTENT_TYPE, HeaderName, RETRY_AFTER, SET_COOKIE,
};
use http::{HeaderMap, HeaderValue, Response, StatusCode};
use http_body_util::combinators::BoxBody;
use http_body_util::{BodyExt as _, Full};
use serde::Serialize;
use unleash_gui_core::GuiErrorPayload;
use unleash_platform::logging::{
    HEADER_REQUEST_ID, HEADER_TRACEPARENT, current_trace_context, generate_request_id,
    strip_query_string,
};
use unleash_protocol::{ErrorCode, RetryClass};

use crate::error::HttpApiError;
use crate::security::apply_security_headers;

/// Type MIME canonique RFC 7807 / RFC 9457 pour les réponses d'erreur HTTP.
pub const CONTENT_TYPE_PROBLEM_JSON: &str = "application/problem+json";

const HEADER_X_REQUEST_ID: HeaderName = HeaderName::from_static("x-request-id");
const MAX_PANIC_SUMMARY_CHARS: usize = 240;

/// Contexte HTTP léger propagé par tâche pour corrélation des réponses d'erreur RFC 7807
/// (y compris sur les sondes `kube-probe/*` non tracées côté IPC).
#[derive(Debug, Clone)]
pub(crate) struct HttpRequestProblemContext {
    pub(crate) request_id: String,
    pub(crate) instance: String,
}

tokio::task_local! {
    static ACTIVE_PROBLEM_CONTEXT: HttpRequestProblemContext;
}

/// Exécute `fut` dans un scope portant le contexte RFC 7807 (`request_id`, `instance`).
pub(crate) async fn scope_problem_context<F>(ctx: HttpRequestProblemContext, fut: F) -> F::Output
where
    F: Future,
{
    ACTIVE_PROBLEM_CONTEXT.scope(ctx, fut).await
}

/// Retourne le contexte RFC 7807 actif de la requête HTTP courante, s'il existe.
#[must_use]
pub(crate) fn current_problem_context() -> Option<HttpRequestProblemContext> {
    ACTIVE_PROBLEM_CONTEXT.try_with(Clone::clone).ok()
}

/// Réponse HTTP d'erreur canonique RFC 7807 (`application/problem+json`) avec extension
/// `GuiErrorPayload` (`code`, `reason_code`, `retry_class`, `message`) sans modifier `unleash-gui-core`.
#[derive(Debug, Clone, Serialize)]
pub struct ProblemDetailsResponse {
    /// Référence URI du type de problème RFC 7807 (`"about:blank"`).
    #[serde(rename = "type")]
    pub problem_type: &'static str,
    /// Titre court HTTP standard (RFC 9110).
    pub title: &'static str,
    /// Code HTTP numérique (`400..=599`).
    pub status: u16,
    /// Code machine stable en `SCREAMING_SNAKE_CASE`.
    pub error_code: &'static str,
    /// Explication sûre destinée au client (zéro fuite interne).
    pub detail: String,
    /// Chemin de requête nettoyé (strictement sans query string `?`).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub instance: Option<String>,
    /// Identifiant de corrélation exact identique à l'en-tête `x-request-id`.
    pub request_id: String,
    /// Extension de compatibilité GUI (`code`, `reason_code`, `retry_class`, `message`).
    #[serde(flatten)]
    pub payload: GuiErrorPayload,
    /// Extension héritée optionnelle (ex. `"mfa_step_up_required"` sur `428`).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<&'static str>,
    /// Extension état de santé optionnelle (ex. `"degraded"` sur sonde `503`).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub health_status: Option<&'static str>,
    /// Extension état daemon optionnelle (ex. `"unavailable"` sur sonde `503`).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub daemon: Option<&'static str>,
}

/// Retourne le titre RFC 9110 canonique pour un statut HTTP d'erreur.
#[must_use]
pub const fn http_status_title(status: StatusCode) -> &'static str {
    match status.as_u16() {
        400 => "Bad Request",
        401 => "Unauthorized",
        403 => "Forbidden",
        404 => "Not Found",
        405 => "Method Not Allowed",
        408 => "Request Timeout",
        409 => "Conflict",
        413 => "Payload Too Large",
        421 => "Misdirected Request",
        422 => "Unprocessable Entity",
        426 => "Upgrade Required",
        428 => "Precondition Required",
        429 => "Too Many Requests",
        502 => "Bad Gateway",
        503 => "Service Unavailable",
        504 => "Gateway Timeout",
        507 => "Insufficient Storage",
        s if s >= 400 && s < 500 => "Client Error",
        _ => "Internal Server Error",
    }
}

/// Retourne le code machine `SCREAMING_SNAKE_CASE` par défaut pour un statut HTTP d'erreur.
#[must_use]
pub const fn default_error_code_for_status(status: StatusCode) -> &'static str {
    match status.as_u16() {
        400 => "BAD_REQUEST",
        401 => "UNAUTHORIZED",
        403 => "FORBIDDEN",
        404 => "NOT_FOUND",
        405 => "METHOD_NOT_ALLOWED",
        408 => "REQUEST_TIMEOUT",
        409 => "CONFLICT",
        413 => "PAYLOAD_TOO_LARGE",
        421 => "MISDIRECTED_REQUEST",
        422 => "UNPROCESSABLE_ENTITY",
        426 => "UPGRADE_REQUIRED",
        428 => "PRECONDITION_REQUIRED",
        429 => "TOO_MANY_REQUESTS",
        502 => "BAD_GATEWAY",
        503 => "SERVICE_UNAVAILABLE",
        504 => "GATEWAY_TIMEOUT",
        507 => "INSUFFICIENT_STORAGE",
        s if s >= 500 && s < 600 => "INTERNAL_ERROR",
        _ => "CLIENT_ERROR",
    }
}

/// Retourne le libellé générique sûr (sans détail interne) pour un statut HTTP.
#[must_use]
pub const fn safe_fallback_detail_for_status(status: StatusCode) -> &'static str {
    match status.as_u16() {
        400 => "Requête invalide.",
        401 => "Authentification requise.",
        403 => "Accès refusé.",
        404 => "Ressource introuvable.",
        405 => "Méthode HTTP non autorisée pour cette route.",
        408 => "Délai maximal de lecture de la requête dépassé.",
        409 => "Conflit détecté sur l'état de la ressource.",
        413 => "Corps de requête trop volumineux.",
        421 => "En-tête Host invalide ou non autorisé.",
        422 => "Requête sémantiquement invalide.",
        426 => "HTTPS requis pour accéder à cette ressource.",
        428 => "Condition préalable requise.",
        429 => "Trop de requêtes ; veuillez réessayer ultérieurement.",
        502 => "Le service backend a rencontré une erreur interne.",
        503 => "Service temporairement indisponible.",
        504 => "Délai d'attente dépassé ; réconciliation requise avant toute réémission.",
        507 => "Quota de stockage de l'espace de travail dépassé.",
        _ => "Erreur interne du serveur.",
    }
}

/// Détecte un marqueur de fuite d'erreur interne (`rusqlite`, chemin socket UDS, `serde_json`, etc.).
#[must_use]
pub fn contains_internal_leak_marker(raw: &str) -> bool {
    const MARKERS: &[&str] = &[
        "sqlite_",
        "rusqlite",
        "unique constraint failed",
        "no such table",
        "no such column",
        "daemon.sock",
        "unleash-rdv",
        "/run/user/",
        "/run/unleash",
        "/var/run/",
        "/volumes/",
        "serde_json",
        "tokio::task::joinerror",
        "std::io::error",
        "os error ",
        "backtrac",
    ];
    let lower = raw.to_ascii_lowercase();
    if MARKERS.iter().any(|m| lower.contains(m)) {
        return true;
    }
    lower.contains(" at line ") && lower.contains(" column ")
}

/// Assainit le message destiné au client HTTP afin d'empêcher toute fuite de détail interne.
#[must_use]
pub fn sanitize_client_error_detail(
    status: StatusCode,
    raw_message: &str,
    allow_static_5xx_message: bool,
) -> String {
    let trimmed = raw_message.trim();
    if trimmed.is_empty() {
        return safe_fallback_detail_for_status(status).to_owned();
    }
    if status.is_server_error() && !allow_static_5xx_message {
        return safe_fallback_detail_for_status(status).to_owned();
    }
    if contains_internal_leak_marker(trimmed) {
        return safe_fallback_detail_for_status(status).to_owned();
    }
    trimmed.to_owned()
}

/// Construit une réponse HTTP RFC 7807 (`application/problem+json`) à partir d'un [`HttpApiError`].
pub(crate) fn build_problem_response(
    err: &HttpApiError,
    is_secure: bool,
    set_cookies: &[String],
) -> Response<BoxBody<Bytes, std::io::Error>> {
    let (request_id, instance) = match current_problem_context() {
        Some(ctx) => (
            ctx.request_id,
            Some(strip_query_string(&ctx.instance).to_owned()),
        ),
        None => (generate_request_id(), None),
    };

    let meta = err.meta.as_deref();
    let safe_5xx_message = meta.is_some_and(|m| m.safe_5xx_message);
    let error_code = meta
        .and_then(|m| m.error_code_override)
        .unwrap_or_else(|| default_error_code_for_status(err.status));

    let safe_detail =
        sanitize_client_error_detail(err.status, &err.payload.message, safe_5xx_message);
    if safe_detail != err.payload.message.trim() {
        tracing::warn!(
            event = "http.error.sanitized",
            error_code,
            http_status = err.status.as_u16(),
            "Détail d'erreur interne masqué avant réponse HTTP RFC 7807"
        );
    }

    let mut payload = err.payload.clone();
    payload.message.clone_from(&safe_detail);

    let problem = ProblemDetailsResponse {
        problem_type: "about:blank",
        title: http_status_title(err.status),
        status: err.status.as_u16(),
        error_code,
        detail: safe_detail,
        instance,
        request_id,
        payload,
        error: meta.and_then(|m| m.error_extension),
        health_status: meta.and_then(|m| m.health_status),
        daemon: meta.and_then(|m| m.daemon_status),
    };

    render_problem_response(
        err.status,
        &problem,
        is_secure,
        set_cookies,
        meta.and_then(|m| m.allow_header),
        err.retry_after_secs,
    )
}

/// Construit une réponse RFC 7807 `500 Internal Server Error` corrélée suite à une panique interceptée.
#[must_use]
pub fn build_panic_problem_response(
    request_id: &str,
    instance: Option<&str>,
    is_secure: bool,
) -> Response<BoxBody<Bytes, std::io::Error>> {
    let safe_detail = String::from("Erreur interne du serveur.");
    let problem = ProblemDetailsResponse {
        problem_type: "about:blank",
        title: "Internal Server Error",
        status: StatusCode::INTERNAL_SERVER_ERROR.as_u16(),
        error_code: "INTERNAL_ERROR",
        detail: safe_detail.clone(),
        instance: instance.map(|p| strip_query_string(p).to_owned()),
        request_id: request_id.to_owned(),
        payload: GuiErrorPayload {
            code: ErrorCode::InternalFailure,
            reason_code: None,
            retry_class: RetryClass::AfterBackoff,
            message: safe_detail,
        },
        error: None,
        health_status: None,
        daemon: None,
    };
    let mut resp = render_problem_response(
        StatusCode::INTERNAL_SERVER_ERROR,
        &problem,
        is_secure,
        &[],
        None,
        None,
    );
    if let Ok(val) = HeaderValue::from_str(request_id) {
        resp.headers_mut().insert(HEADER_X_REQUEST_ID, val);
    }
    resp
}

fn render_problem_response(
    status: StatusCode,
    problem: &ProblemDetailsResponse,
    is_secure: bool,
    set_cookies: &[String],
    allow_header: Option<&'static str>,
    retry_after_secs: Option<u64>,
) -> Response<BoxBody<Bytes, std::io::Error>> {
    let bytes = serde_json::to_vec(problem).unwrap_or_else(|_| {
        br#"{"type":"about:blank","title":"Internal Server Error","status":500,"error_code":"INTERNAL_ERROR","detail":"Erreur interne du serveur.","request_id":"unknown","code":"InternalFailure","reason_code":null,"retry_class":"after_backoff","message":"Erreur interne du serveur."}"#.to_vec()
    });
    let mut resp = Response::new(full_body(Bytes::from(bytes)));
    *resp.status_mut() = status;
    let headers = resp.headers_mut();
    headers.insert(
        CONTENT_TYPE,
        HeaderValue::from_static(CONTENT_TYPE_PROBLEM_JSON),
    );
    headers.insert(CACHE_CONTROL, HeaderValue::from_static("no-store"));
    if let Some(allow) = allow_header {
        headers.insert(ALLOW, HeaderValue::from_static(allow));
    }
    if let Some(secs) = retry_after_secs
        && let Ok(val) = HeaderValue::from_str(&secs.to_string())
    {
        headers.insert(RETRY_AFTER, val);
    }
    if status == StatusCode::REQUEST_TIMEOUT || status == StatusCode::PAYLOAD_TOO_LARGE {
        headers.insert(CONNECTION, HeaderValue::from_static("close"));
    }
    append_cookies(headers, set_cookies);
    apply_security_headers(headers, is_secure, false);
    resp
}

fn append_cookies(headers: &mut HeaderMap, cookies: &[String]) {
    for cookie in cookies {
        if let Ok(val) = HeaderValue::from_str(cookie) {
            headers.append(SET_COOKIE, val);
        }
    }
}

fn full_body(bytes: Bytes) -> BoxBody<Bytes, std::io::Error> {
    Full::new(bytes).map_err(|never| match never {}).boxed()
}

/// Wrapper de `Future` sans dépendance externe ni `unsafe` interceptant toute panique
/// durant `poll` via `std::panic::catch_unwind(AssertUnwindSafe(...))`.
pub struct CatchUnwindFuture<F> {
    inner: Pin<Box<F>>,
}

impl<F> CatchUnwindFuture<F> {
    /// Enveloppe un futur dans un garde anti-panic.
    #[must_use]
    pub fn new(fut: F) -> Self {
        Self {
            inner: Box::pin(fut),
        }
    }
}

impl<F: Future> Future for CatchUnwindFuture<F> {
    type Output = Result<F::Output, String>;

    fn poll(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Self::Output> {
        let inner = self.inner.as_mut();
        match std::panic::catch_unwind(AssertUnwindSafe(|| inner.poll(cx))) {
            Ok(Poll::Ready(val)) => Poll::Ready(Ok(val)),
            Ok(Poll::Pending) => Poll::Pending,
            Err(payload) => Poll::Ready(Err(extract_panic_summary(payload.as_ref()))),
        }
    }
}

/// Exécute un handler HTTP asynchrone protégé par [`CatchUnwindFuture`] : en cas de panique,
/// journalise l'incident au niveau `error` (jamais exposé au client) et renvoie une réponse
/// HTTP `500` RFC 7807 corrélée au `request_id`.
pub async fn catch_unwind_http<F>(
    fut: F,
    request_id: &str,
    instance: Option<&str>,
    is_secure: bool,
) -> Response<BoxBody<Bytes, std::io::Error>>
where
    F: Future<Output = Response<BoxBody<Bytes, std::io::Error>>>,
{
    match CatchUnwindFuture::new(fut).await {
        Ok(resp) => resp,
        Err(panic_summary) => {
            tracing::error!(
                event = "http.request.panic",
                error_code = "INTERNAL_ERROR",
                panic_detail = %panic_summary,
                "Panique interceptée dans un handler HTTP unleash-web"
            );
            build_panic_problem_response(request_id, instance, is_secure)
        }
    }
}

fn extract_panic_summary(payload: &(dyn Any + Send)) -> String {
    let raw = if let Some(s) = payload.downcast_ref::<&str>() {
        (*s).to_owned()
    } else if let Some(s) = payload.downcast_ref::<String>() {
        s.clone()
    } else {
        String::from("non-string panic payload")
    };
    raw.chars().take(MAX_PANIC_SUMMARY_CHARS).collect()
}

/// Injecte les en-têtes sortants `x-request-id` et `traceparent` depuis le `TraceContext` actif
/// (ou génère un `UUIDv4` `x-request-id` si hors scope).
pub(crate) fn attach_outbound_trace_headers(
    req: reqwest::RequestBuilder,
) -> reqwest::RequestBuilder {
    if let Some(ctx) = current_trace_context() {
        req.header(HEADER_REQUEST_ID, ctx.request_id.as_str())
            .header(HEADER_TRACEPARENT, ctx.traceparent())
    } else {
        req.header(HEADER_REQUEST_ID, generate_request_id())
    }
}

#[cfg(test)]
#[allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing
)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn t_m333_catch_unwind_http_returns_rfc7807_500_without_panic_leak() {
        let panic_canary = "INTERNAL_DB_PANIC_DIAG_CANARY_XYZ_999";
        let req_id = "11111111-2222-4333-8444-555555555555";
        let resp = catch_unwind_http(
            async move {
                panic!("INTERNAL_DB_PANIC_DIAG_CANARY_XYZ_999");
            },
            req_id,
            Some("/api/v1/query/GetHealth?token=ignored"),
            false,
        )
        .await;

        assert_eq!(resp.status(), StatusCode::INTERNAL_SERVER_ERROR);
        assert_eq!(
            resp.headers()
                .get(CONTENT_TYPE)
                .and_then(|v| v.to_str().ok()),
            Some(CONTENT_TYPE_PROBLEM_JSON)
        );
        assert_eq!(
            resp.headers()
                .get(HEADER_X_REQUEST_ID)
                .and_then(|v| v.to_str().ok()),
            Some(req_id)
        );

        let body_bytes = resp.into_body().collect().await.unwrap().to_bytes();
        let body_text = String::from_utf8(body_bytes.to_vec()).unwrap();
        assert!(
            !body_text.contains(panic_canary),
            "le payload de panique ne doit jamais fuir"
        );
        let parsed: serde_json::Value = serde_json::from_str(&body_text).unwrap();
        assert_eq!(parsed["type"], "about:blank");
        assert_eq!(parsed["title"], "Internal Server Error");
        assert_eq!(parsed["status"], 500);
        assert_eq!(parsed["error_code"], "INTERNAL_ERROR");
        assert_eq!(parsed["code"], "InternalFailure");
        assert_eq!(parsed["retry_class"], "after_backoff");
        assert_eq!(parsed["request_id"], req_id);
        assert_eq!(parsed["instance"], "/api/v1/query/GetHealth");
    }

    #[test]
    fn t_m333_sanitize_client_error_detail_strips_sqlite_uds_and_serde() {
        assert_eq!(
            sanitize_client_error_detail(
                StatusCode::BAD_GATEWAY,
                "SQLITE_BUSY: database is locked at /run/unleash-rdv/daemon.sock",
                false,
            ),
            "Le service backend a rencontré une erreur interne."
        );
        assert_eq!(
            sanitize_client_error_detail(
                StatusCode::BAD_REQUEST,
                "missing field `project_id` at line 1 column 2",
                false,
            ),
            "Requête invalide."
        );
        assert_eq!(
            sanitize_client_error_detail(
                StatusCode::FORBIDDEN,
                "Accès lecture seule (rôle viewer).",
                false,
            ),
            "Accès lecture seule (rôle viewer)."
        );
    }
}
