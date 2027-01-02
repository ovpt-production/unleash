// SPDX-License-Identifier: Apache-2.0
//! Erreurs typées de l'hôte Web distant `unleash-web` (`ADR-27`).
//!
//! Aucune variante ni projection HTTP ne contient jamais de secret, mot de passe, code unique,
//! cookie de session, clé privée TLS ou jeton OIDC (`INV-052`).

use std::net::SocketAddr;

use http::StatusCode;
use thiserror::Error;
use unleash_client::ClientError;
use unleash_gui_core::{GuiErrorPayload, PresentationError};
use unleash_platform::PlatformError;
use unleash_protocol::{ErrorCode, ReasonCode, RetryClass};

/// Erreur typée de cycle de vie, configuration, sécurité ou transport de `unleash-web`.
#[derive(Debug, Error)]
#[non_exhaustive]
pub enum WebError {
    /// Configuration invalide ou refus fail-closed au démarrage.
    #[error("Configuration unleash-web invalide : {0}")]
    Config(String),

    /// Erreur plateforme (par ex. chemin interdit sous `.claude/`, `INV-046`).
    #[error("Erreur plateforme unleash-web : {0}")]
    Platform(#[from] PlatformError),

    /// Fichier secret refusé (permissions trop larges, lien hors confinement, taille ou encodage).
    #[error("Fichier secret `{field}` refusé : {reason}")]
    SecretFile {
        /// Nom du champ de configuration concerné.
        field: &'static str,
        /// Motif borné sans contenu secret.
        reason: String,
    },

    /// Erreur de chargement ou de configuration TLS (`rustls`).
    #[error("Erreur TLS unleash-web : {0}")]
    Tls(String),

    /// Échec d'écoute sur l'adresse réseau configurée.
    #[error("Impossible d'écouter sur {addr} : {source}")]
    Bind {
        /// Adresse TCP demandée.
        addr: SocketAddr,
        /// Erreur OS sous-jacente.
        source: std::io::Error,
    },

    /// Erreur de configuration ou d'initialisation du module d'authentification.
    #[error("Erreur d'authentification unleash-web : {0}")]
    Auth(String),

    /// Capacité concurrente de vérification dépassée (`429 Too Many Requests`).
    #[error("Capacité de traitement temporairement saturée : {0}")]
    RateLimited(String),

    /// Erreur provenant du cœur de présentation partagé `unleash-gui-core`.
    #[error("Erreur de présentation unleash-web : {0}")]
    Presentation(#[from] PresentationError),

    /// Erreur d'I/O locale.
    #[error("Erreur I/O unleash-web : {0}")]
    Io(#[from] std::io::Error),

    /// Erreur interne du serveur HTTP/SSE.
    #[error("Erreur serveur unleash-web : {0}")]
    Server(String),
}

/// Métadonnées RFC 7807 optionnelles (allouées sur le tas pour garder [`HttpApiError`] compact).
#[derive(Debug, Clone, Default)]
pub(crate) struct ProblemErrorMeta {
    pub(crate) allow_header: Option<&'static str>,
    pub(crate) error_code_override: Option<&'static str>,
    pub(crate) error_extension: Option<&'static str>,
    pub(crate) health_status: Option<&'static str>,
    pub(crate) daemon_status: Option<&'static str>,
    pub(crate) safe_5xx_message: bool,
}

/// Erreur HTTP structurée prête à être rendue en RFC 7807 (`application/problem+json`)
/// avec extension [`GuiErrorPayload`].
#[derive(Debug, Clone)]
pub(crate) struct HttpApiError {
    pub(crate) status: StatusCode,
    pub(crate) payload: GuiErrorPayload,
    pub(crate) retry_after_secs: Option<u64>,
    pub(crate) meta: Option<Box<ProblemErrorMeta>>,
}

impl HttpApiError {
    pub(crate) fn new(
        status: StatusCode,
        code: ErrorCode,
        reason_code: Option<ReasonCode>,
        retry_class: RetryClass,
        message: impl Into<String>,
    ) -> Self {
        Self {
            status,
            payload: GuiErrorPayload {
                code,
                reason_code,
                retry_class,
                message: message.into(),
            },
            retry_after_secs: None,
            meta: None,
        }
    }

    fn with_meta(mut self, meta: ProblemErrorMeta) -> Self {
        self.meta = Some(Box::new(meta));
        self
    }

    pub(crate) fn bad_request(message: impl Into<String>) -> Self {
        Self::new(
            StatusCode::BAD_REQUEST,
            ErrorCode::InvalidArgument,
            None,
            RetryClass::Never,
            message,
        )
    }

    pub(crate) fn unauthorized(message: impl Into<String>) -> Self {
        Self::new(
            StatusCode::UNAUTHORIZED,
            ErrorCode::AuthenticationFailed,
            None,
            RetryClass::Never,
            message,
        )
    }

    pub(crate) fn forbidden(message: impl Into<String>) -> Self {
        Self::new(
            StatusCode::FORBIDDEN,
            ErrorCode::CapabilityDenied,
            Some(ReasonCode::UnauthorizedAction),
            RetryClass::Never,
            message,
        )
    }

    pub(crate) fn not_found(message: impl Into<String>) -> Self {
        Self::new(
            StatusCode::NOT_FOUND,
            ErrorCode::NotFoundOrHidden,
            None,
            RetryClass::Never,
            message,
        )
    }

    pub(crate) fn conflict(message: impl Into<String>) -> Self {
        Self::new(
            StatusCode::CONFLICT,
            ErrorCode::RevisionConflict,
            None,
            RetryClass::AfterRefresh,
            message,
        )
    }

    pub(crate) fn method_not_allowed_with_allow(allow: &'static str) -> Self {
        Self::new(
            StatusCode::METHOD_NOT_ALLOWED,
            ErrorCode::InvalidArgument,
            None,
            RetryClass::Never,
            "Méthode HTTP non autorisée pour cette route.",
        )
        .with_meta(ProblemErrorMeta {
            allow_header: Some(allow),
            ..ProblemErrorMeta::default()
        })
    }

    pub(crate) fn precondition_required(
        error_extension: &'static str,
        error_code: &'static str,
        message: impl Into<String>,
    ) -> Self {
        Self::new(
            StatusCode::PRECONDITION_REQUIRED,
            ErrorCode::CapabilityDenied,
            Some(ReasonCode::UnauthorizedAction),
            RetryClass::Never,
            message,
        )
        .with_meta(ProblemErrorMeta {
            error_code_override: Some(error_code),
            error_extension: Some(error_extension),
            ..ProblemErrorMeta::default()
        })
    }

    pub(crate) fn probe_daemon_unavailable() -> Self {
        Self::new(
            StatusCode::SERVICE_UNAVAILABLE,
            ErrorCode::InternalFailure,
            None,
            RetryClass::AfterBackoff,
            "Daemon Unleash temporairement indisponible.",
        )
        .with_meta(ProblemErrorMeta {
            error_code_override: Some("DAEMON_UNAVAILABLE"),
            health_status: Some("degraded"),
            daemon_status: Some("unavailable"),
            safe_5xx_message: true,
            ..ProblemErrorMeta::default()
        })
    }

    pub(crate) fn payload_too_large(max_bytes: usize) -> Self {
        Self::new(
            StatusCode::PAYLOAD_TOO_LARGE,
            ErrorCode::InvalidArgument,
            None,
            RetryClass::Never,
            format!("Corps de requête trop volumineux (plafond {max_bytes} octets)."),
        )
    }

    pub(crate) fn request_timeout(message: impl Into<String>) -> Self {
        Self::new(
            StatusCode::REQUEST_TIMEOUT,
            ErrorCode::InvalidArgument,
            None,
            RetryClass::AfterBackoff,
            message,
        )
    }

    pub(crate) fn misdirected_request(message: impl Into<String>) -> Self {
        Self::new(
            StatusCode::MISDIRECTED_REQUEST,
            ErrorCode::CapabilityDenied,
            Some(ReasonCode::UnauthorizedAction),
            RetryClass::Never,
            message,
        )
    }

    pub(crate) fn upgrade_required(message: impl Into<String>) -> Self {
        Self::new(
            StatusCode::UPGRADE_REQUIRED,
            ErrorCode::CapabilityDenied,
            Some(ReasonCode::UnauthorizedAction),
            RetryClass::Never,
            message,
        )
    }

    pub(crate) fn too_many_requests(message: impl Into<String>, retry_after_secs: u64) -> Self {
        let mut err = Self::new(
            StatusCode::TOO_MANY_REQUESTS,
            ErrorCode::RateLimited,
            None,
            RetryClass::AfterBackoff,
            message,
        );
        err.retry_after_secs = Some(retry_after_secs.max(1));
        err
    }

    pub(crate) fn internal(message: impl Into<String>) -> Self {
        Self::new(
            StatusCode::INTERNAL_SERVER_ERROR,
            ErrorCode::InternalFailure,
            None,
            RetryClass::AfterBackoff,
            message,
        )
        .with_meta(ProblemErrorMeta {
            safe_5xx_message: true,
            ..ProblemErrorMeta::default()
        })
    }

    pub(crate) fn service_unavailable(message: impl Into<String>) -> Self {
        Self::new(
            StatusCode::SERVICE_UNAVAILABLE,
            ErrorCode::InternalFailure,
            None,
            RetryClass::AfterBackoff,
            message,
        )
        .with_meta(ProblemErrorMeta {
            safe_5xx_message: true,
            ..ProblemErrorMeta::default()
        })
    }

    pub(crate) fn insufficient_storage(message: impl Into<String>) -> Self {
        Self::new(
            StatusCode::INSUFFICIENT_STORAGE,
            ErrorCode::BudgetExceeded,
            None,
            RetryClass::Never,
            message,
        )
        .with_meta(ProblemErrorMeta {
            safe_5xx_message: true,
            ..ProblemErrorMeta::default()
        })
    }

    pub(crate) fn from_presentation(err: &PresentationError) -> Self {
        let mut payload = GuiErrorPayload::from(err);
        let status = match err {
            PresentationError::ForbiddenOperation { .. } => StatusCode::FORBIDDEN,
            PresentationError::InvalidInput { .. } => StatusCode::BAD_REQUEST,
            PresentationError::StreamCapacityExceeded { .. } => StatusCode::TOO_MANY_REQUESTS,
            PresentationError::CommandOutcomeUnknown { .. } => StatusCode::GATEWAY_TIMEOUT,
            PresentationError::Client(ClientError::Remote(ipc)) => match ipc.code {
                ErrorCode::InvalidArgument | ErrorCode::ProtocolIncompatible => {
                    StatusCode::BAD_REQUEST
                }
                ErrorCode::NotFoundOrHidden => StatusCode::NOT_FOUND,
                ErrorCode::AuthenticationFailed => StatusCode::UNAUTHORIZED,
                ErrorCode::CapabilityDenied | ErrorCode::ScopeDenied => StatusCode::FORBIDDEN,
                ErrorCode::RevisionConflict
                | ErrorCode::IdempotencyConflict
                | ErrorCode::StaleFence
                | ErrorCode::ResyncRequired => StatusCode::CONFLICT,
                ErrorCode::ResourceBusy | ErrorCode::RateLimited => StatusCode::TOO_MANY_REQUESTS,
                ErrorCode::BudgetExceeded
                | ErrorCode::IsolationUnavailable
                | ErrorCode::ContractViolation => StatusCode::UNPROCESSABLE_ENTITY,
                ErrorCode::OutcomeUnknown => StatusCode::GATEWAY_TIMEOUT,
                _ => StatusCode::BAD_GATEWAY,
            },
            PresentationError::Client(
                ClientError::AlreadyTerminal { .. } | ClientError::StaleLineageLocked { .. },
            ) => StatusCode::CONFLICT,
            PresentationError::StreamCancelled
            | PresentationError::ClientNotConnected
            | PresentationError::Client(_) => StatusCode::SERVICE_UNAVAILABLE,
            PresentationError::Host(_) => StatusCode::INTERNAL_SERVER_ERROR,
        };
        if status.is_server_error() {
            let error_code = crate::problem::default_error_code_for_status(status);
            if status == StatusCode::SERVICE_UNAVAILABLE {
                tracing::warn!(
                    event = "http.presentation.error",
                    error_code,
                    http_status = status.as_u16(),
                    internal_detail = %payload.message,
                    "Erreur interne 503 de présentation masquée avant réponse HTTP"
                );
            } else {
                tracing::error!(
                    event = "http.presentation.error",
                    error_code,
                    http_status = status.as_u16(),
                    internal_detail = %payload.message,
                    "Erreur interne 5xx de présentation masquée avant réponse HTTP"
                );
            }
            crate::problem::safe_fallback_detail_for_status(status)
                .clone_into(&mut payload.message);
        }
        Self {
            status,
            payload,
            retry_after_secs: (status == StatusCode::TOO_MANY_REQUESTS).then_some(5),
            meta: status.is_server_error().then(|| {
                Box::new(ProblemErrorMeta {
                    safe_5xx_message: true,
                    ..ProblemErrorMeta::default()
                })
            }),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use unleash_domain::{AuthorityGeneration, CommandId};

    #[test]
    fn unleash_web_replay_maps_already_terminal_and_stale_lineage_to_409_conflict() {
        let already_terminal = PresentationError::Client(ClientError::AlreadyTerminal {
            command_id: CommandId::from_u128(0x0132_0001),
        });
        assert_eq!(
            HttpApiError::from_presentation(&already_terminal).status,
            StatusCode::CONFLICT
        );

        let stale = PresentationError::Client(ClientError::StaleLineageLocked {
            command_id: CommandId::from_u128(0x0132_0002),
            pinned_generation: AuthorityGeneration::from_u128(0x0132_0003),
        });
        assert_eq!(
            HttpApiError::from_presentation(&stale).status,
            StatusCode::CONFLICT
        );

        assert_eq!(
            HttpApiError::from_presentation(&PresentationError::ClientNotConnected).status,
            StatusCode::SERVICE_UNAVAILABLE
        );
    }
}
