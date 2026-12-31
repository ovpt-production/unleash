// SPDX-License-Identifier: Apache-2.0
//! Propagation asynchrone des en-têtes de corrélation (`x-request-id` + W3C `traceparent`)
//! vers les appels HTTP sortants d'`unleash-connectors` (OVPT-DAM, `OpenBao` Transit KMS,
//! adaptateurs documentaires et sondes MCP) sans dépendance externe additionnelle (`M333`).

#![forbid(unsafe_code)]

use std::future::Future;

use uuid::Uuid;

/// En-tête HTTP canonique d'identifiant de corrélation.
pub const HEADER_REQUEST_ID: &str = "x-request-id";

/// En-tête HTTP W3C Trace Context.
pub const HEADER_TRACEPARENT: &str = "traceparent";

/// En-têtes de corrélation propagés sur les requêtes HTTP sortantes de `unleash-connectors`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ConnectorTraceHeaders {
    /// Identifiant de corrélation (`x-request-id`).
    pub request_id: String,
    /// En-tête W3C `traceparent` optionnel (`00-<32hex>-<16hex>-01`).
    pub traceparent: Option<String>,
}

tokio::task_local! {
    static ACTIVE_CONNECTOR_TRACE: ConnectorTraceHeaders;
}

/// Exécute `fut` dans un scope asynchrone propageant `headers` à tous les appels HTTP
/// sortants d'`unleash-connectors` (OVPT-DAM, `OpenBao` Transit KMS, connecteurs).
pub async fn scope_connector_trace<F>(headers: ConnectorTraceHeaders, fut: F) -> F::Output
where
    F: Future,
{
    ACTIVE_CONNECTOR_TRACE.scope(headers, fut).await
}

/// Retourne une copie du contexte de corrélation actif dans la tâche courante, s'il existe.
#[must_use]
pub fn current_connector_trace() -> Option<ConnectorTraceHeaders> {
    ACTIVE_CONNECTOR_TRACE.try_with(Clone::clone).ok()
}

/// Retourne `(request_id, traceparent)` prêt à être injecté sur un appel sortant :
/// utilise le scope actif si présent, sinon génère un `UUIDv4` RFC 4122.
#[must_use]
pub fn outbound_trace_headers() -> (String, Option<String>) {
    if let Some(active) = current_connector_trace() {
        (active.request_id, active.traceparent)
    } else {
        (Uuid::new_v4().to_string(), None)
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn t_m333_connector_trace_scope_propagates_request_id_and_traceparent() {
        let (fallback_id, fallback_tp) = outbound_trace_headers();
        assert_eq!(fallback_id.len(), 36);
        assert!(fallback_tp.is_none());

        let expected_id = "44444444-5555-4666-8777-888888888888";
        let expected_tp = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01";
        let observed = scope_connector_trace(
            ConnectorTraceHeaders {
                request_id: expected_id.to_owned(),
                traceparent: Some(expected_tp.to_owned()),
            },
            async { outbound_trace_headers() },
        )
        .await;
        assert_eq!(observed.0, expected_id);
        assert_eq!(observed.1.as_deref(), Some(expected_tp));
    }
}
