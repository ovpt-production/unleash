// SPDX-License-Identifier: Apache-2.0
//! Serveur HTTP/HTTPS et routeur fermé d'`unleash-web` (`ADR-27`, `INV-032`).
//!
//! - Écoute TCP (`hyper` HTTP/1.1) avec TLS natif optionnel (`tokio-rustls` TLS 1.2/1.3).
//! - Aucun proxy générique : expose uniquement les routes fermées `/api/v1/auth/*`,
//!   `/api/v1/operations`, `/api/v1/query/{operation}`, `/api/v1/command/{operation}`,
//!   `/api/v1/markdown`, `/api/v1/events`, `/api/v1/secrets/import-write-only` (si opt-in)
//!   et les assets statiques confinés (`/`, `/assets/*`).
//! - Arrêt propre sur signal sans jamais arrêter `unleashd` (`INV-032`).

use std::collections::HashMap;
use std::fmt;
use std::future::Future;
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, RwLock};
use std::time::{Duration, Instant};

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use bytes::Bytes;
use http::header::{
    ACCEPT, CACHE_CONTROL, CONTENT_LENGTH, CONTENT_SECURITY_POLICY, CONTENT_TYPE, HeaderName,
    HeaderValue, LOCATION, RETRY_AFTER, SET_COOKIE, USER_AGENT,
};
use http::{HeaderMap, Method, Request, Response, StatusCode};
use http_body_util::combinators::BoxBody;
use http_body_util::{BodyExt as _, Full};
use hyper::body::Incoming;
use hyper::server::conn::http1;
use hyper::service::{Service, service_fn};
use hyper_util::rt::{TokioIo, TokioTimer};
use rustls_pki_types::pem::PemObject as _;
use rustls_pki_types::{CertificateDer, PrivateKeyDer};
use tokio::net::TcpListener;
use tokio::sync::{Semaphore, watch};
use tokio::task::JoinSet;
use tokio_rustls::TlsAcceptor;
use tracing::Instrument as _;
use unleash_client::{ClientConfig, CommandCorrelationQueue};
use unleash_domain::ProjectId;
use unleash_gui_core::{
    FORBIDDEN_GUI_OPERATIONS, GuiCommandInput, GuiMarkdownInput, GuiQueryInput,
    MAX_GUI_PAYLOAD_BYTES, PresentationCore, PresentationError, StreamLimits,
    ensure_operation_kind, exposed_gui_operations, parse_markdown_ast,
};
use unleash_platform::KeyringPort;
use unleash_platform::keyring::OsNativeKeyring;
use unleash_platform::logging::{
    TraceContext, generate_request_id, scope_trace_context, strip_query_string,
};
use unleash_protocol::{OperationKind, OperationName};
use url::Url;
use zeroize::Zeroizing;

use crate::assets::StaticAssets;
use crate::auth::{
    AuthRuntime, DataWorkspaceScopeStatus, PersistentWorkspaceStatus, WebAuthStatus,
    WebCapabilities, WebLoginPayload, WebLogoutResult,
};
use crate::config::{AuthMode, LoadedTlsMaterial, NormalizedOrigin, ValidatedConfig, WebConfig};
use crate::error::{HttpApiError, WebError};
use crate::ha_relay::{
    HaDaemonStatus, HaRelayAuth, HaRelayClientPool, forward_to_leader, has_relay_hop_header,
    is_https_leader_web_url, is_leader_relayed_api_path,
};
use crate::models_catalog::{ModelsCatalogConfig, ModelsCatalogService};
use crate::problem::{
    HttpRequestProblemContext, attach_outbound_trace_headers, build_problem_response,
    catch_unwind_http, scope_problem_context,
};
use crate::secrets::{
    WebSecretImportRegistry, WebSecretImportRequest, execute_write_only_secret_import,
};
use crate::security::{
    AuthRateLimiter, IpWindowRateLimiter, PeerContext, apply_security_headers, extract_cookie,
    extract_csrf_header, format_clear_oidc_tx_cookie, format_clear_preauth_csrf_cookie,
    format_clear_session_cookie, format_oidc_tx_cookie, format_preauth_csrf_cookie,
    format_session_set_cookie, oidc_tx_cookie_name, preauth_csrf_cookie_name, resolve_peer_context,
    session_cookie_name, validate_host_header_for_mode, validate_origin_and_fetch_site_for_mode,
};
use crate::session::{
    MAX_ACTIVE_SESSIONS, SessionSnapshot, SessionStore, SharedSessionRegistryPort,
    constant_time_eq_str, default_pending_revocations_path, default_unix_clock,
    generate_random_token_256, sha256_digest,
};
use crate::skills_sync::{SkillsSyncConfig, SkillsSyncService, spawn_periodic_skills_sync_task};
use crate::sse::{
    DEFAULT_SSE_HEARTBEAT_INTERVAL, SseBody, SseEventSink, WorkspaceSseScope, parse_sse_request,
};
use crate::version::resolve_product_version_from_env;
use crate::workspace_files::{
    MAX_WORKSPACE_FILES_BODY_BYTES, WorkspaceFilesUploadRequest, compute_dir_bytes_bounded,
    import_workspace_files_blocking, list_workspace_files_blocking,
    validate_and_decode_upload_request,
};

/// Plafond de taille des requêtes d'authentification (`16 KiB`).
const MAX_AUTH_BODY_BYTES: usize = 16 * 1024;

/// Plafond de taille de requête pour `POST /api/v1/secrets/import-write-only` (`128 KiB`).
const MAX_SECRET_IMPORT_BODY_BYTES: usize = 128 * 1024;

/// Délai maximal pour le handshake TLS natif entrant.
const TLS_HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(10);

/// Délai maximal pour la lecture des en-têtes HTTP d'une requête.
const HTTP_HEADER_READ_TIMEOUT: Duration = Duration::from_secs(15);
const HTTP_DRAIN_TIMEOUT: Duration = Duration::from_secs(5);

/// Délai maximal par défaut pour la lecture du corps HTTP d'une requête (anti Slow POST).
const HTTP_BODY_READ_TIMEOUT: Duration = Duration::from_secs(15);

/// Plafond par défaut de connexions TCP simultanées acceptées par `unleash-web`.
const MAX_CONCURRENT_CONNECTIONS: usize = 512;

/// Plafond par défaut de démarrages OIDC (`GET /api/v1/auth/oidc/login`) par minute et par IP.
const DEFAULT_OIDC_LOGIN_PER_MIN_PER_IP: u32 = 30;

/// Plafond par défaut de créations d'auto-sessions sans cookie (modes `none` et `trusted_proxy`) par minute et par IP client.
const DEFAULT_AUTO_SESSION_PER_MIN_PER_IP: u32 = 60;

/// Plafond par défaut de requêtes `POST /api/v1/query/*` par minute et par IP (`AUD-P5-UNLEASH-014`).
const DEFAULT_QUERY_PER_MIN_PER_IP: u32 = 600;

/// Surcharges injectables de contexte workspace / modèles dynamiques / compétences AIFM
/// (`UX-26`, `UX-27`, utilisées notamment par les tests déterministes sans mutation d'environnement).
#[derive(Debug, Clone, Default)]
pub struct WorkspaceRuntimeOptions {
    /// Surcharge `WORKSPACE_DIR` / `UNLEASH_WORKSPACE_DIR`.
    pub workspace_dir: Option<PathBuf>,
    /// Surcharge `UNLEASH_WORKSPACE_STORAGE_MIB`.
    pub storage_limit_mib: Option<u64>,
    /// Surcharge `UNLEASH_SKILLS_DIR`.
    pub skills_dir: Option<PathBuf>,
    /// Surcharge `UNLEASH_MODELS_CATALOG_URL` / `UNLEASH_C14_RELAY_URL`.
    pub models_catalog_url: Option<String>,
    /// Surcharge `UNLEASH_AIFM_SKILLS_URL` (endpoint interne pull `/internal/v1/skills/published`).
    pub aifm_skills_internal_url: Option<String>,
    /// Surcharge URL publique Atelier Compétences AIFM (`https://aifm.<env>/skills`).
    pub aifm_skills_public_url: Option<String>,
    /// Surcharge URL publique AI-Guard `/providers` (`https://ai-guard.<env>/providers`).
    pub ai_guard_providers_url: Option<String>,
    /// Surcharge répertoire mTLS (`tls.crt`, `tls.key`, `ca.crt`).
    pub mtls_dir: Option<PathBuf>,
    /// Surcharge certificat CA PEM.
    pub ca_cert_file: Option<PathBuf>,
    /// Surcharge `UNLEASH_ENTERPRISE_POLICY_LOCKED`.
    pub enterprise_policy_locked: Option<bool>,
    /// Surcharge `UNLEASH_PLATFORM_SHARED_PROFILE_IDS` (profils plateforme sans secret
    /// autorisés en lecture seule sous session scopée par workspace, ex. Airgap).
    pub platform_shared_profile_ids: Option<Vec<uuid::Uuid>>,
}

/// Options d'exécution injectables de [`WebServer`] (notamment pour les tests déterministes).
#[derive(Clone)]
pub struct WebServerOptions {
    /// Intervalle entre deux commentaires SSE `: keepalive\n\n` (défaut : `15 s`).
    pub heartbeat_interval: Duration,
    /// Nombre d'échecs de login avant verrouillage temporaire `429` (défaut : `5`).
    pub rate_limit_max_failures: u32,
    /// Durée de base du verrouillage anti brute-force en secondes (défaut : `10 s`).
    pub rate_limit_base_lockout_secs: u64,
    /// Délai maximal de lecture du corps HTTP avant `408 Request Timeout` (défaut : `15 s`).
    pub body_read_timeout: Duration,
    /// Plafond maximal de connexions TCP simultanées acceptées (défaut : `512`).
    pub max_concurrent_connections: usize,
    /// Plafond maximal de sessions simultanées conservées en mémoire (défaut : [`MAX_ACTIVE_SESSIONS`]).
    pub max_active_sessions: usize,
    /// Plafond de requêtes `GET /api/v1/auth/oidc/login` par minute et par IP (défaut : `30`).
    pub oidc_login_max_per_min_per_ip: u32,
    /// Plafond de créations d'auto-sessions sans cookie par minute et par IP client
    /// (modes `none` et `trusted_proxy`, défaut : `60`).
    pub auto_session_max_per_min_per_ip: u32,
    /// Backend de coffre de secrets optionnel (par défaut : `OsNativeKeyring::detect_default()`).
    pub keyring: Option<Arc<dyn KeyringPort>>,
    /// Surcharges optionnelles du contexte workspace, modèles dynamiques et compétences AIFM.
    pub workspace_runtime: Option<WorkspaceRuntimeOptions>,
    /// Certificat CA PEM optionnel utilisé par le client HTTP de relais Standby → Leader (`HYP-UNL-009`).
    pub ha_relay_ca_pem: Option<Vec<u8>>,
    /// Surcharge optionnelle de `OVPT_SUITE_BRIDGE_TOKEN` (tests déterministes sans mutation env).
    pub suite_bridge_token: Option<Zeroizing<String>>,
    /// Configuration `MySQL` 8.4 TLS optionnelle du registre partagé de sessions (`HYP-UNL-009`).
    /// Lorsque omise et `session_revocation_backend = "mysql"`, résolue depuis `UNLEASH_MYSQL_*`.
    #[cfg(feature = "mysql")]
    pub mysql_session_config: Option<crate::session_mysql::MySqlWebSessionConfig>,
}

impl Default for WebServerOptions {
    fn default() -> Self {
        Self {
            heartbeat_interval: DEFAULT_SSE_HEARTBEAT_INTERVAL,
            rate_limit_max_failures: 5,
            rate_limit_base_lockout_secs: 10,
            body_read_timeout: HTTP_BODY_READ_TIMEOUT,
            max_concurrent_connections: MAX_CONCURRENT_CONNECTIONS,
            max_active_sessions: MAX_ACTIVE_SESSIONS,
            oidc_login_max_per_min_per_ip: DEFAULT_OIDC_LOGIN_PER_MIN_PER_IP,
            auto_session_max_per_min_per_ip: DEFAULT_AUTO_SESSION_PER_MIN_PER_IP,
            keyring: None,
            workspace_runtime: None,
            ha_relay_ca_pem: None,
            suite_bridge_token: None,
            #[cfg(feature = "mysql")]
            mysql_session_config: None,
        }
    }
}

impl fmt::Debug for WebServerOptions {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let mut s = f.debug_struct("WebServerOptions");
        s.field("heartbeat_interval", &self.heartbeat_interval)
            .field("rate_limit_max_failures", &self.rate_limit_max_failures)
            .field(
                "rate_limit_base_lockout_secs",
                &self.rate_limit_base_lockout_secs,
            )
            .field("body_read_timeout", &self.body_read_timeout)
            .field(
                "max_concurrent_connections",
                &self.max_concurrent_connections,
            )
            .field("max_active_sessions", &self.max_active_sessions)
            .field(
                "oidc_login_max_per_min_per_ip",
                &self.oidc_login_max_per_min_per_ip,
            )
            .field(
                "auto_session_max_per_min_per_ip",
                &self.auto_session_max_per_min_per_ip,
            )
            .field("custom_keyring", &self.keyring.is_some())
            .field("workspace_runtime", &self.workspace_runtime)
            .field("ha_relay_ca_configured", &self.ha_relay_ca_pem.is_some())
            .field(
                "suite_bridge_token_configured",
                &self.suite_bridge_token.is_some(),
            );
        #[cfg(feature = "mysql")]
        s.field("mysql_session_config", &self.mysql_session_config);
        s.finish()
    }
}

struct WebAppState {
    config: WebConfig,
    public_origin: Option<NormalizedOrigin>,
    base_path: Option<String>,
    remote_mode: bool,
    https_required: bool,
    is_native_tls: bool,
    bound_addr: SocketAddr,
    auth: AuthRuntime,
    sessions: Arc<SessionStore>,
    rate_limiter: AuthRateLimiter,
    oidc_login_limiter: IpWindowRateLimiter,
    auto_session_limiter: IpWindowRateLimiter,
    query_limiter: IpWindowRateLimiter,
    assets: StaticAssets,
    core: Arc<PresentationCore>,
    secret_registry: Arc<Mutex<WebSecretImportRegistry>>,
    /// Index serveur `project_id -> workspace_slug` pour l'isolation cross-workspace (`AUD-P5-UNLEASH-002`, `RBH-001`).
    workspace_projects: Arc<RwLock<HashMap<ProjectId, String>>>,
    /// Fichier partagé optionnel (HA multi-réplicas) dérivé du répertoire `session_revocation_file`.
    workspace_projects_file: Option<PathBuf>,
    /// Indique si `workspace_projects` a déjà été hydraté depuis `unleashd`/store partagé au boot.
    workspace_projects_hydrated: Arc<AtomicBool>,
    /// Indique si au moins un projet `SQLite` n'a pas de `workspace_slug` (CLI/seed/legacy) afin
    /// de supprimer les compteurs globaux non-scopés en mode fail-closed (`RBH-002` IMPORTANT-2).
    has_untagged_projects: Arc<AtomicBool>,
    /// Service de découverte dynamique des modèles (`GET /api/v1/models`, `UX-26`).
    models_catalog: Arc<ModelsCatalogService>,
    /// Allowlist explicite de profils plateforme sans secret partagés en lecture seule (Airgap).
    platform_shared_profile_ids: Vec<uuid::Uuid>,
    /// Surcharge optionnelle de `OVPT_SUITE_BRIDGE_TOKEN` (tests déterministes).
    suite_bridge_token_override: Option<Zeroizing<String>>,
    /// Service de lecture PVC et synchronisation pull des compétences AIFM (`UX-27`).
    skills_sync: Arc<SkillsSyncService>,
    /// Répertoire de travail persistant monté (`WORKSPACE_DIR` / `UNLEASH_WORKSPACE_DIR`, `UX-27`).
    workspace_dir: Option<PathBuf>,
    /// Limite de stockage PVC configurée en MiB (`UNLEASH_WORKSPACE_STORAGE_MIB`, `UX-27`).
    storage_limit_mib: Option<u64>,
    /// URL publique validée de la console fournisseurs AI-Guard (`UX-26`).
    ai_guard_providers_url: Option<String>,
    /// Cache court (`5 s`) de la mesure bornée d'utilisation disque de `workspace_dir`.
    storage_usage_cache: Arc<tokio::sync::RwLock<Option<(u64, Instant)>>>,
    /// Verrou de sérialisation des écritures fichiers dans `workspace_dir` (contrôle quota atomique).
    workspace_files_write_lock: Arc<tokio::sync::Mutex<()>>,
    /// Registre idempotent en mémoire des espaces provisionnés via `POST /api/v1/suite/workspaces/provision` (`R-02`).
    provisioned_workspaces:
        Arc<Mutex<HashMap<String, crate::suite::SuiteProvisionedWorkspaceRecord>>>,
    keyring: Arc<dyn KeyringPort>,
    /// Authentificateur HMAC-SHA256 du relais interne Standby → Leader (`HYP-UNL-009`).
    ha_relay_auth: Option<HaRelayAuth>,
    /// Pool borné de clients HTTPS dédié au relais Standby → Leader (`HYP-UNL-009`).
    ha_relay_client: Option<HaRelayClientPool>,
    heartbeat_interval: Duration,
    body_read_timeout: Duration,
    max_concurrent_connections: usize,
    shutdown_rx: watch::Receiver<bool>,
}

/// Poignée de contrôle léger d'une instance [`WebServer`] en cours d'exécution.
#[derive(Clone)]
pub struct WebServerControl {
    state: Arc<WebAppState>,
}

impl fmt::Debug for WebServerControl {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("WebServerControl")
            .field("bound_addr", &self.state.bound_addr)
            .field("auth_mode", &self.state.auth.mode())
            .finish()
    }
}

impl WebServerControl {
    /// Retourne l'adresse TCP effectivement liée.
    #[must_use]
    pub fn local_addr(&self) -> SocketAddr {
        self.state.bound_addr
    }

    /// Révoque immédiatement le code unique actif en mode `one_time_code`.
    pub fn revoke_one_time_code(&self) {
        if let AuthRuntime::OneTimeCode(ref otp) = self.state.auth {
            otp.revoke();
        }
    }

    /// Retourne une référence au [`PresentationCore`] partagé.
    #[must_use]
    pub fn presentation_core(&self) -> Arc<PresentationCore> {
        Arc::clone(&self.state.core)
    }
}

/// Instance prête à servir d'`unleash-web`, liée à son port TCP et son [`PresentationCore`].
pub struct WebServer {
    listener: TcpListener,
    tls_acceptor: Option<TlsAcceptor>,
    state: Arc<WebAppState>,
    shutdown_tx: watch::Sender<bool>,
    initial_one_time_code: Option<Zeroizing<String>>,
}

impl fmt::Debug for WebServer {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("WebServer")
            .field("bound_addr", &self.state.bound_addr)
            .field("auth_mode", &self.state.auth.mode())
            .field("is_native_tls", &self.state.is_native_tls)
            .field("has_initial_otp", &self.initial_one_time_code.is_some())
            .finish_non_exhaustive()
    }
}

impl WebServer {
    /// Valide la configuration en mode fail-closed, initialise TLS/Auth et lie le port TCP.
    ///
    /// # Errors
    /// Retourne [`WebError`] en cas d'échec de validation, chargement secret/TLS, auth ou bind TCP.
    pub async fn bind(
        config: WebConfig,
        client_config: ClientConfig,
        options: WebServerOptions,
    ) -> Result<Self, WebError> {
        let validated = config.validate()?;
        Self::bind_validated(validated, client_config, options).await
    }

    /// Variante à partir d'une [`ValidatedConfig`] déjà contrôlée.
    ///
    /// # Errors
    /// Retourne [`WebError`] si TLS, Auth ou le bind TCP échoue.
    #[expect(
        clippy::too_many_lines,
        reason = "Initialisation TLS, Auth, SessionStore partagé (file/MySQL) et relais HA"
    )]
    pub async fn bind_validated(
        validated: ValidatedConfig,
        client_config: ClientConfig,
        options: WebServerOptions,
    ) -> Result<Self, WebError> {
        let tls_acceptor = match &validated.tls_material {
            Some(material) => Some(build_tls_acceptor(material)?),
            None => None,
        };
        let is_native_tls = tls_acceptor.is_some();
        let (auth, initial_one_time_code) = AuthRuntime::from_validated(&validated)?;

        let listen_addr = validated.config.listen_addr;
        let listener = TcpListener::bind(listen_addr)
            .await
            .map_err(|source| WebError::Bind {
                addr: listen_addr,
                source,
            })?;
        let bound_addr = listener.local_addr().map_err(|source| WebError::Bind {
            addr: listen_addr,
            source,
        })?;

        let shared_session_registry: Option<Arc<dyn SharedSessionRegistryPort>> = if validated
            .config
            .session_revocation_backend
            .as_deref()
            == Some("mysql")
        {
            #[cfg(feature = "mysql")]
            {
                let mysql_cfg = match options.mysql_session_config.clone() {
                    Some(cfg) => cfg,
                    None => crate::session_mysql::MySqlWebSessionConfig::from_env()?,
                };
                let registry =
                    crate::session_mysql::MySqlSharedSessionRegistry::connect(mysql_cfg).await?;
                Some(Arc::new(registry) as Arc<dyn SharedSessionRegistryPort>)
            }
            #[cfg(not(feature = "mysql"))]
            {
                return Err(WebError::Config(String::from(
                    "session_revocation_backend='mysql' exige la feature `mysql` compilée dans unleash-web",
                )));
            }
        } else {
            None
        };

        let (ha_relay_auth, ha_relay_client) =
            if let Some(ref signing_key) = validated.session_signing_key {
                let relay_auth = HaRelayAuth::derive_from_signing_key(signing_key);
                let ca_pem = options
                    .ha_relay_ca_pem
                    .clone()
                    .or_else(|| validated.oidc_ca_pem.clone());
                let relay_client = HaRelayClientPool::new(ca_pem).map_err(WebError::Server)?;
                (Some(relay_auth), Some(relay_client))
            } else {
                (None, None)
            };

        let ttl = Duration::from_secs(validated.config.session_ttl_secs);
        let idle = Duration::from_secs(validated.config.session_idle_timeout_secs);
        let max_sessions = options.max_active_sessions;
        let signing_key_for_store = validated.session_signing_key.clone();
        let revocation_file_for_store = validated.config.session_revocation_file.clone();
        let sessions = tokio::task::spawn_blocking(move || {
            if let Some(port) = shared_session_registry {
                let pending_file = revocation_file_for_store.as_deref().map_or_else(
                    || {
                        std::env::temp_dir().join(format!(
                            "unleash-web-mysql-revocations-{}.pending.json",
                            std::process::id()
                        ))
                    },
                    default_pending_revocations_path,
                );
                Arc::new(SessionStore::with_shared_registry(
                    ttl,
                    idle,
                    max_sessions,
                    signing_key_for_store,
                    Some(port),
                    Some(pending_file),
                    default_unix_clock(),
                ))
            } else {
                Arc::new(SessionStore::with_capacity_signing_and_revocation(
                    ttl,
                    idle,
                    max_sessions,
                    signing_key_for_store,
                    revocation_file_for_store,
                ))
            }
        })
        .await
        .map_err(|_| WebError::Server(String::from("initialisation SessionStore interrompue")))?;

        let (shutdown_tx, shutdown_rx) = watch::channel(false);
        let state = build_web_app_state(
            validated,
            client_config,
            options,
            auth,
            sessions,
            ha_relay_auth,
            ha_relay_client,
            is_native_tls,
            bound_addr,
            shutdown_rx,
        );

        Ok(Self {
            listener,
            tls_acceptor,
            state,
            shutdown_tx,
            initial_one_time_code,
        })
    }

    /// Retourne l'adresse TCP effectivement liée (utile avec `127.0.0.1:0`).
    #[must_use]
    pub fn local_addr(&self) -> SocketAddr {
        self.state.bound_addr
    }

    /// Retourne le mode d'authentification actif.
    #[must_use]
    pub fn auth_mode(&self) -> AuthMode {
        self.state.auth.mode()
    }

    /// Indique si le mode `none` distant opt-in est actif.
    #[must_use]
    pub fn unauthenticated_remote_warning(&self) -> bool {
        self.state.auth.unauthenticated_remote_warning()
    }

    /// Indique si TLS natif est actif.
    #[must_use]
    pub fn is_native_tls(&self) -> bool {
        self.state.is_native_tls
    }

    /// Retourne l'unique exposition initiale du code OTP en mode `one_time_code` (jamais journalisée).
    #[must_use]
    pub fn initial_one_time_code(&self) -> Option<&Zeroizing<String>> {
        if self.state.auth.mode() == AuthMode::OneTimeCode {
            self.initial_one_time_code.as_ref()
        } else {
            None
        }
    }

    /// OPUS-024 : jeton de lancement du mode `none` loopback, à remettre une seule fois à l'opérateur.
    #[must_use]
    pub fn initial_launch_token(&self) -> Option<&Zeroizing<String>> {
        if self.state.auth.mode() == AuthMode::None {
            self.initial_one_time_code.as_ref()
        } else {
            None
        }
    }

    /// Révoque immédiatement le code unique actif en mode `one_time_code`.
    pub fn revoke_one_time_code(&self) {
        if let AuthRuntime::OneTimeCode(ref otp) = self.state.auth {
            otp.revoke();
        }
    }

    /// Retourne une poignée [`WebServerControl`] utilisable pendant `serve_until`.
    #[must_use]
    pub fn control(&self) -> WebServerControl {
        WebServerControl {
            state: Arc::clone(&self.state),
        }
    }

    /// Retourne une référence au [`PresentationCore`] partagé (notamment pour inspecter les flux actifs).
    #[must_use]
    pub fn presentation_core(&self) -> Arc<PresentationCore> {
        Arc::clone(&self.state.core)
    }

    /// Exécute la boucle serveur jusqu'à résolution de `shutdown`, puis ferme proprement les
    /// connexions et flux SSE sans jamais arrêter `unleashd` (`INV-032`).
    ///
    /// # Errors
    /// Retourne [`WebError`] en cas d'erreur critique de la boucle d'acceptation.
    pub async fn serve_until<F>(mut self, shutdown: F) -> Result<(), WebError>
    where
        F: Future<Output = ()>,
    {
        // Zéroïse le code initial dès l'entrée dans la boucle serveur (il a déjà été remis à l'opérateur).
        self.initial_one_time_code = None;
        let conn_semaphore = Arc::new(Semaphore::new(self.state.max_concurrent_connections));
        let mut connections = JoinSet::new();
        tokio::pin!(shutdown);

        tracing::info!(
            listen_addr = %self.state.bound_addr,
            auth_mode = %self.state.auth.mode(),
            tls = self.state.is_native_tls,
            remote_mode = self.state.remote_mode,
            max_concurrent_connections = self.state.max_concurrent_connections,
            "Hôte Web unleash-web démarré"
        );

        let pending_flush_handle = spawn_session_maintenance_task(
            Arc::clone(&self.state.sessions),
            Arc::clone(&self.state.core),
            !matches!(self.state.auth, AuthRuntime::PersistentConfinedUi(_)),
            self.state.shutdown_rx.clone(),
        );
        let skills_sync_handle = spawn_periodic_skills_sync_task(
            Arc::clone(&self.state.skills_sync),
            self.state.shutdown_rx.clone(),
        );

        loop {
            tokio::select! {
                biased;
                () = &mut shutdown => {
                    tracing::info!(
                        listen_addr = %self.state.bound_addr,
                        "Arrêt propre de unleash-web demandé (unleashd préservé)"
                    );
                    break;
                }
                accept_res = self.listener.accept() => {
                    match accept_res {
                        Ok((stream, peer_addr)) => {
                            if let Ok(permit) = Arc::clone(&conn_semaphore).try_acquire_owned() {
                                let state = Arc::clone(&self.state);
                                let tls = self.tls_acceptor.clone();
                                connections.spawn(async move {
                                    let _permit = permit;
                                    serve_single_connection(stream, peer_addr, tls, state).await;
                                });
                            } else {
                                tracing::warn!(
                                    error_code = "HTTP_CONNECTION_LIMIT_REACHED",
                                    peer_addr = %peer_addr,
                                    max_concurrent_connections = self.state.max_concurrent_connections,
                                    "Plafond de connexions TCP simultanées atteint : socket fermée"
                                );
                                drop(stream);
                            }
                        }
                        Err(err) => {
                            tracing::warn!(
                                error_code = "HTTP_ACCEPT_FAILED",
                                error = %err,
                                "Échec accept TCP sur unleash-web"
                            );
                        }
                    }
                }
                Some(_) = connections.join_next(), if !connections.is_empty() => {}
            }
        }

        drop(self.listener);
        let _ = self.shutdown_tx.send(true);
        pending_flush_handle.abort();
        skills_sync_handle.abort();
        let _ = pending_flush_handle.await;
        let _ = skills_sync_handle.await;
        self.state.core.stop_all_streams();
        if tokio::time::timeout(HTTP_DRAIN_TIMEOUT, async {
            while connections.join_next().await.is_some() {}
        })
        .await
        .is_err()
        {
            connections.shutdown().await;
        }
        Ok(())
    }
}

fn spawn_session_maintenance_task(
    sessions: Arc<SessionStore>,
    core: Arc<PresentationCore>,
    sweep_sse_sessions: bool,
    mut shutdown_rx: watch::Receiver<bool>,
) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        let mut tick = tokio::time::interval(Duration::from_secs(1));
        tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        loop {
            tokio::select! {
                biased;
                changed = shutdown_rx.changed() => {
                    if changed.is_err() || *shutdown_rx.borrow() {
                        break;
                    }
                }
                _ = tick.tick() => {
                    if sessions.pending_revocation_count() > 0 {
                        let sessions_for_blocking = Arc::clone(&sessions);
                        if let Ok(settled) = tokio::task::spawn_blocking(move || {
                            sessions_for_blocking.flush_pending_revocations()
                        })
                        .await
                            && settled > 0
                        {
                            tracing::info!(
                                settled,
                                "Obligations de révocation de session en attente propagées au registre partagé"
                            );
                        }
                    }
                    // AUD-P5-UNLEASH-005 : révoque immédiatement tout flux SSE dont la session
                    // a expiré (TTL absolu / inactivité) ou a été révoquée sur un autre réplica HA.
                    if sweep_sse_sessions {
                        let (_, per_session) = core.active_stream_counts();
                        if !per_session.is_empty() {
                            let sids: Vec<String> = per_session.into_keys().collect();
                            let sessions_for_check = Arc::clone(&sessions);
                            if let Ok(expired_sids) = tokio::task::spawn_blocking(move || {
                                let _ = sessions_for_check.purge_expired();
                                sids.into_iter()
                                    .filter(|sid| !sessions_for_check.is_session_id_active_checked(sid))
                                    .collect::<Vec<_>>()
                            })
                            .await
                            {
                                for sid in expired_sids {
                                    let cancelled = core.cancel_session_streams(&sid);
                                    if cancelled > 0 {
                                        tracing::info!(
                                            cancelled,
                                            "Flux SSE révoqués après expiration ou révocation HA de session"
                                        );
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
    })
}

fn build_tls_acceptor(material: &LoadedTlsMaterial) -> Result<TlsAcceptor, WebError> {
    let certs: Vec<CertificateDer<'static>> = CertificateDer::pem_slice_iter(&material.cert_pem)
        .collect::<Result<Vec<_>, _>>()
        .map_err(|err| WebError::Tls(format!("certificat PEM invalide : {err}")))?;
    if certs.is_empty() {
        return Err(WebError::Tls(String::from(
            "aucun certificat trouvé dans tls.cert_file",
        )));
    }
    let key = PrivateKeyDer::from_pem_slice(&material.key_pem)
        .map_err(|err| WebError::Tls(format!("clé privée PEM invalide : {err}")))?;

    let provider = Arc::new(tokio_rustls::rustls::crypto::aws_lc_rs::default_provider());
    let mut cfg = tokio_rustls::rustls::ServerConfig::builder_with_provider(provider)
        .with_protocol_versions(&[
            &tokio_rustls::rustls::version::TLS13,
            &tokio_rustls::rustls::version::TLS12,
        ])
        .map_err(|err| WebError::Tls(format!("versions TLS invalides : {err}")))?
        .with_no_client_auth()
        .with_single_cert(certs, key)
        .map_err(|err| WebError::Tls(format!("paire certificat/clé TLS invalide : {err}")))?;
    cfg.alpn_protocols = vec![b"http/1.1".to_vec()];
    Ok(TlsAcceptor::from(Arc::new(cfg)))
}

async fn serve_single_connection(
    tcp: tokio::net::TcpStream,
    peer_addr: SocketAddr,
    tls_acceptor: Option<TlsAcceptor>,
    state: Arc<WebAppState>,
) {
    let _ = tcp.set_nodelay(true);
    let shutdown = state.shutdown_rx.clone();
    let is_tls = tls_acceptor.is_some();
    let svc = service_fn(move |req: Request<Incoming>| {
        let st = Arc::clone(&state);
        async move {
            let fallback_id = generate_request_id();
            let resp = Box::pin(catch_unwind_http(
                handle_request(req, peer_addr, st),
                &fallback_id,
                None,
                is_tls,
            ))
            .await;
            Ok::<_, std::convert::Infallible>(resp)
        }
    });

    if let Some(acceptor) = tls_acceptor {
        let Ok(Ok(tls_stream)) =
            tokio::time::timeout(TLS_HANDSHAKE_TIMEOUT, acceptor.accept(tcp)).await
        else {
            return;
        };
        serve_http1(tls_stream, svc, shutdown).await;
    } else {
        serve_http1(tcp, svc, shutdown).await;
    }
}

async fn serve_http1<I, S, B>(stream: I, svc: S, mut shutdown: watch::Receiver<bool>)
where
    I: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin,
    S: Service<Request<Incoming>, Response = Response<B>, Error = std::convert::Infallible>,
    B: hyper::body::Body + 'static,
    B::Error: Into<Box<dyn std::error::Error + Send + Sync>>,
{
    let mut builder = http1::Builder::new();
    builder
        .timer(TokioTimer::new())
        .header_read_timeout(HTTP_HEADER_READ_TIMEOUT);
    let connection = builder.serve_connection(TokioIo::new(stream), svc);
    tokio::pin!(connection);
    tokio::select! {
        biased;
        _ = shutdown.wait_for(|stopped| *stopped) => connection.as_mut().graceful_shutdown(),
        _ = &mut connection => return,
    }
    let _ = connection.await;
}

const HEADER_X_REQUEST_ID: HeaderName = HeaderName::from_static("x-request-id");
const HEADER_TRACEPARENT: HeaderName = HeaderName::from_static("traceparent");

fn extract_incoming_data_workspace_id(headers: &HeaderMap, state: &WebAppState) -> Option<String> {
    match &state.auth {
        AuthRuntime::PersistentConfinedUi(proxy_auth) => headers
            .get(crate::auth::aiguard_proxy::HEADER_AIGUARD_DATA_WORKSPACE_ID)
            .and_then(|v| v.to_str().ok())
            .map(str::to_owned)
            .or_else(|| {
                proxy_auth
                    .config()
                    .data_workspace_id
                    .map(|id| id.hyphenated().to_string())
            }),
        _ => headers
            .get("x-unleash-workspace")
            .and_then(|v| v.to_str().ok())
            .map(str::to_owned),
    }
}

async fn handle_request(
    req: Request<Incoming>,
    peer_addr: SocketAddr,
    state: Arc<WebAppState>,
) -> Response<BoxBody<Bytes, std::io::Error>> {
    let started = Instant::now();
    let method_str = req.method().as_str().to_owned();
    let clean_path = strip_query_string(req.uri().path()).to_owned();
    let stripped_path = strip_configured_base_path(&clean_path, state.base_path.as_deref());

    let incoming_req_id = req
        .headers()
        .get(&HEADER_X_REQUEST_ID)
        .and_then(|v| v.to_str().ok())
        .map(str::to_owned);
    let incoming_traceparent = req
        .headers()
        .get(&HEADER_TRACEPARENT)
        .and_then(|v| v.to_str().ok())
        .map(str::to_owned);
    let is_kube_probe = req
        .headers()
        .get(USER_AGENT)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|ua| ua.starts_with("kube-probe/"));
    let incoming_tenant_id = match &state.auth {
        AuthRuntime::PersistentConfinedUi(_) => req
            .headers()
            .get("x-aiguard-tenant-id")
            .and_then(|v| v.to_str().ok())
            .map(str::to_owned),
        _ => None,
    };
    let incoming_data_workspace_id = extract_incoming_data_workspace_id(req.headers(), &state);
    let actor_type = resolve_http_actor_type(req.headers(), &state, is_kube_probe);

    let trace_ctx = TraceContext::from_incoming(
        incoming_req_id.as_deref(),
        incoming_traceparent.as_deref(),
        incoming_tenant_id.as_deref(),
    )
    .with_workspace_id(incoming_data_workspace_id.as_deref());
    let is_untraced_kube_probe_healthz = is_kube_probe
        && method_str == "GET"
        && is_health_or_ready_probe_path(&stripped_path)
        && incoming_req_id.is_none()
        && incoming_traceparent.is_none();

    let span = build_http_request_span(&trace_ctx);
    let is_tls_hint = state.config.tls.is_some();
    let problem_ctx = HttpRequestProblemContext {
        request_id: trace_ctx.request_id.clone(),
        instance: clean_path.clone(),
    };
    let mut response = Box::pin(scope_problem_context(
        problem_ctx,
        catch_unwind_http(
            async {
                if is_untraced_kube_probe_healthz {
                    handle_request_inner(req, peer_addr, state).await
                } else {
                    scope_trace_context(
                        trace_ctx.clone(),
                        handle_request_inner(req, peer_addr, state),
                    )
                    .await
                }
            },
            &trace_ctx.request_id,
            Some(&clean_path),
            is_tls_hint,
        )
        .instrument(span.clone()),
    ))
    .await;

    if let Ok(val) = HeaderValue::from_str(&trace_ctx.request_id) {
        response.headers_mut().insert(HEADER_X_REQUEST_ID, val);
    }
    if let Ok(val) = HeaderValue::from_str(&trace_ctx.traceparent()) {
        response.headers_mut().insert(HEADER_TRACEPARENT, val);
    }

    let status = response.status().as_u16();
    let duration_ms = u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX);
    span.in_scope(|| {
        emit_http_request_completed_log(
            &method_str,
            &clean_path,
            status,
            duration_ms,
            actor_type,
            is_untraced_kube_probe_healthz,
        );
    });

    response
}

fn build_http_request_span(trace_ctx: &TraceContext) -> tracing::Span {
    let span = tracing::info_span!(
        "http.request",
        request_id = trace_ctx.request_id.as_str(),
        trace_id = trace_ctx.trace_id.as_str(),
        span_id = trace_ctx.span_id.as_str(),
        parent_span_id = tracing::field::Empty,
        tenant_id = tracing::field::Empty,
        workspace_id = tracing::field::Empty,
    );
    if let Some(ref parent_span) = trace_ctx.parent_span_id {
        span.record("parent_span_id", parent_span.as_str());
    }
    if let Some(ref tenant_id) = trace_ctx.tenant_id {
        span.record("tenant_id", tenant_id.as_str());
    }
    if let Some(ref workspace_id) = trace_ctx.workspace_id {
        span.record("workspace_id", workspace_id.as_str());
    }
    span
}

fn parse_json_body<T: serde::de::DeserializeOwned>(
    body: &[u8],
    payload_kind: &'static str,
) -> Result<T, HttpApiError> {
    serde_json::from_slice(body).map_err(|err| {
        tracing::warn!(
            event = "http.json.invalid",
            error_code = "HTTP_BAD_REQUEST",
            payload_kind,
            reason = %err,
            "Charge utile JSON invalide"
        );
        HttpApiError::bad_request("Charge utile JSON invalide.")
    })
}

fn emit_http_request_completed_log(
    http_method: &str,
    http_path: &str,
    http_status: u16,
    duration_ms: u64,
    actor_type: &'static str,
    is_untraced_kube_probe_healthz: bool,
) {
    if http_status >= 500 {
        tracing::error!(
            event = "http.request.completed",
            http_method,
            http_path,
            http_status,
            duration_ms,
            actor_type,
            error_code = http_status_error_code(http_status),
            "http.request.completed"
        );
    } else if http_status >= 400 {
        tracing::warn!(
            event = "http.request.completed",
            http_method,
            http_path,
            http_status,
            duration_ms,
            actor_type,
            error_code = http_status_error_code(http_status),
            "http.request.completed"
        );
    } else if is_untraced_kube_probe_healthz {
        tracing::debug!(
            event = "http.request.completed",
            http_method,
            http_path,
            http_status,
            duration_ms,
            actor_type,
            "http.request.completed"
        );
    } else {
        tracing::info!(
            event = "http.request.completed",
            http_method,
            http_path,
            http_status,
            duration_ms,
            actor_type,
            "http.request.completed"
        );
    }
}

fn resolve_http_actor_type(
    headers: &HeaderMap,
    state: &WebAppState,
    is_kube_probe: bool,
) -> &'static str {
    if is_kube_probe {
        return "service";
    }
    match &state.auth {
        AuthRuntime::PersistentConfinedUi(_) => {
            if headers.contains_key("x-aiguard-owner-principal") {
                "user"
            } else {
                "anonymous"
            }
        }
        AuthRuntime::None { .. } => "user",
        _ => {
            let has_session_cookie = extract_cookie(headers, session_cookie_name(true)).is_some()
                || extract_cookie(headers, session_cookie_name(false)).is_some();
            if has_session_cookie {
                "user"
            } else {
                "anonymous"
            }
        }
    }
}

const fn http_status_error_code(status: u16) -> &'static str {
    match status {
        400 => "HTTP_BAD_REQUEST",
        401 => "HTTP_UNAUTHORIZED",
        403 => "HTTP_FORBIDDEN",
        404 => "HTTP_NOT_FOUND",
        405 => "HTTP_METHOD_NOT_ALLOWED",
        408 => "HTTP_REQUEST_TIMEOUT",
        409 => "HTTP_CONFLICT",
        413 => "HTTP_PAYLOAD_TOO_LARGE",
        421 => "HTTP_MISDIRECTED_REQUEST",
        422 => "HTTP_UNPROCESSABLE_ENTITY",
        426 => "HTTP_UPGRADE_REQUIRED",
        428 => "HTTP_PRECONDITION_REQUIRED",
        429 => "HTTP_TOO_MANY_REQUESTS",
        502 => "HTTP_BAD_GATEWAY",
        503 => "HTTP_SERVICE_UNAVAILABLE",
        504 => "HTTP_GATEWAY_TIMEOUT",
        507 => "HTTP_INSUFFICIENT_STORAGE",
        500..=599 => "HTTP_INTERNAL_ERROR",
        _ => "HTTP_CLIENT_ERROR",
    }
}

async fn handle_request_inner(
    req: Request<Incoming>,
    peer_addr: SocketAddr,
    state: Arc<WebAppState>,
) -> Response<BoxBody<Bytes, std::io::Error>> {
    let trusted_proxy_cfg = match &state.auth {
        AuthRuntime::TrustedProxy(tp) => Some(tp.config()),
        _ => state.config.auth.trusted_proxy.as_ref(),
    };
    let mut peer = resolve_peer_context(
        peer_addr,
        req.headers(),
        state.is_native_tls,
        &state.config.trusted_proxies,
        trusted_proxy_cfg,
    );

    let is_persistent_confined = matches!(state.auth, AuthRuntime::PersistentConfinedUi(_));
    let method = req.method().clone();
    let path = strip_configured_base_path(req.uri().path(), state.base_path.as_deref());
    let path_and_query = req
        .uri()
        .path_and_query()
        .map_or(req.uri().path(), http::uri::PathAndQuery::as_str)
        .to_owned();

    // 0. Relais interne authentifié Standby -> Leader (`HYP-UNL-009`) : toute requête portant
    //    `X-Unleash-HA-Hop` doit présenter une signature HMAC-SHA256 valide dérivée de
    //    `session_signing_key_file`, liée au corps et au nonce, sinon rejet fail-closed `403`.
    let (incoming_req, hop_web_req, verified_ha_relay_secure) =
        match verify_incoming_ha_relay_hop(req, &method, &path, &path_and_query, &mut peer, &state)
            .await
        {
            Ok(outcome) => outcome,
            Err(resp) => return resp,
        };

    let (request_headers, request_path) =
        extract_request_headers_and_path(incoming_req.as_ref(), hop_web_req.as_ref());

    // 1. Validation anti-DNS-rebinding (`Host`) avant toute authentification ou routage.
    if let Err(err) = validate_host_header_for_mode(
        &request_headers,
        state.public_origin.as_ref(),
        state.bound_addr,
        is_persistent_confined || verified_ha_relay_secure.is_some(),
    ) {
        tracing::warn!(
            error_code = "HOST_HEADER_REJECTED",
            client_ip = %peer.client_ip,
            path = %request_path,
            "Requête rejetée par garde Host anti-DNS-rebinding"
        );
        return build_error_response(&err, peer.is_secure);
    }

    // 1b. En mode `auth_mode = "none"` local (allow_unauthenticated_remote = false),
    //     refuser fail-closed toute requête hors loopback ou relayée par un reverse proxy distant.
    if is_local_none_off_loopback(&request_headers, &peer, &state) {
        tracing::warn!(
            error_code = "AUTH_LOOPBACK_REQUIRED",
            peer_ip = %peer.peer_addr.ip(),
            client_ip = %peer.client_ip,
            path = %request_path,
            "Requête refusée fail-closed : auth_mode=none strictement réservé au loopback direct"
        );
        return build_error_response(
            &HttpApiError::forbidden(
                "Accès refusé : auth_mode=none sans allow_unauthenticated_remote est réservé au loopback local direct.",
            ),
            peer.is_secure,
        );
    }

    // 1c. En mode `persistent_confined_ui`, vérifier la signature cryptographique AI-Guard v3
    //     (méthode + cible filaire + SHA-256 du corps + génération + nonce unique anti-rejeu)
    //     UNE SEULE FOIS sur toute requête hors sondes de santé/prêteté (`/healthz`, `/readyz`,
    //     `/api/v1/healthz`, `/api/v1/readyz`, `M310-07`) et métadonnée de version (`/api/version`).
    let req = match finalize_incoming_web_request(
        &method,
        &path,
        incoming_req,
        hop_web_req,
        &peer,
        &state,
    )
    .await
    {
        Ok(wrapped) => wrapped,
        Err(resp) => return resp,
    };

    // 2. Politique HTTPS obligatoire hors loopback / public_origin HTTPS.
    if state.https_required && !peer.is_secure {
        // Exception sondes de santé/prêteté kubelet/HAProxy : GET /healthz, /readyz,
        // /api/v1/healthz, /api/v1/readyz (ping daemon borné, `M310-07`)
        // et GET /api/v1/auth/status -> JSON sans Set-Cookie.
        if method == Method::GET && is_health_or_ready_probe_path(&path) {
            return handle_healthz(&state, false, req.uri().query()).await;
        }
        if method == Method::GET && is_version_path(&path) {
            return handle_version(false);
        }
        if method == Method::GET && path == "/api/v1/auth/status" {
            let status = build_auth_status(&state, false, None, None, None);
            return build_json_response(StatusCode::OK, &status, false, &[], false);
        }
        let err = HttpApiError::upgrade_required(
            "HTTPS requis pour accéder à unleash-web hors loopback.",
        );
        return build_error_response(&err, false);
    }

    // 3. Protection anti-CSRF (`Origin` + `Sec-Fetch-Site`) avant authentification sur tout POST et SSE.
    if let Some(resp) = enforce_csrf_origin_gate(&method, &path, req.headers(), &peer, &state) {
        return resp;
    }

    // 4. Routage fermé (aucun proxy générique).
    route_request(method, &path, req, &peer, &state).await
}

fn strip_configured_base_path(raw_path: &str, base_path: Option<&str>) -> String {
    let Some(prefix) = base_path.filter(|p| !p.is_empty() && *p != "/") else {
        return raw_path.to_owned();
    };
    if raw_path == prefix {
        return String::from("/");
    }
    if let Some(rest) = raw_path.strip_prefix(prefix)
        && rest.starts_with('/')
    {
        return rest.to_owned();
    }
    raw_path.to_owned()
}

type VerifiedHaRelayHopOutcome = (Option<Request<Incoming>>, Option<WebRequest>, Option<bool>);

async fn verify_incoming_ha_relay_hop(
    req: Request<Incoming>,
    method: &Method,
    path: &str,
    path_and_query: &str,
    peer: &mut PeerContext,
    state: &WebAppState,
) -> Result<VerifiedHaRelayHopOutcome, Response<BoxBody<Bytes, std::io::Error>>> {
    if !has_relay_hop_header(req.headers()) {
        return Ok((Some(req), None, None));
    }
    let Some(ref relay_auth) = state.ha_relay_auth else {
        return Err(build_error_response(
            &HttpApiError::forbidden("Relais HA interne non configuré sur cette instance."),
            peer.is_secure,
        ));
    };
    let (parts, incoming) = req.into_parts();
    let max_bytes = max_body_bytes_for_route(method, path);
    let body_bytes =
        read_bounded_incoming(&parts.headers, incoming, max_bytes, state.body_read_timeout)
            .await
            .map_err(|err| build_error_response(&err, peer.is_secure))?;
    match relay_auth.verify_hop(
        &parts.headers,
        method,
        path_and_query,
        chrono::Utc::now().timestamp(),
        &body_bytes,
    ) {
        Ok(relay_is_secure) => {
            if relay_is_secure {
                peer.is_secure = true;
            }
            Ok((
                None,
                Some(WebRequest {
                    parts,
                    body: RequestBody::Buffered(body_bytes),
                    verified_aiguard: None,
                }),
                Some(relay_is_secure),
            ))
        }
        Err(reason) => {
            tracing::warn!(
                event = "ha_relay.signature_rejected",
                error_code = "HA_RELAY_SIGNATURE_REJECTED",
                client_ip = %peer.client_ip,
                path = %path,
                reason,
                "Requête portant X-Unleash-HA-Hop rejetée (signature HMAC invalide, rejouée ou expirée)"
            );
            Err(build_error_response(
                &HttpApiError::forbidden("Signature de relais HA interne refusée."),
                peer.is_secure,
            ))
        }
    }
}

fn extract_request_headers_and_path(
    incoming_req: Option<&Request<Incoming>>,
    hop_web_req: Option<&WebRequest>,
) -> (HeaderMap, String) {
    if let Some(incoming) = incoming_req {
        (incoming.headers().clone(), incoming.uri().path().to_owned())
    } else if let Some(wrapped) = hop_web_req {
        (wrapped.headers().clone(), wrapped.uri().path().to_owned())
    } else {
        (HeaderMap::new(), String::from("/"))
    }
}

async fn finalize_incoming_web_request(
    method: &Method,
    path: &str,
    incoming_req: Option<Request<Incoming>>,
    hop_web_req: Option<WebRequest>,
    peer: &PeerContext,
    state: &WebAppState,
) -> Result<WebRequest, Response<BoxBody<Bytes, std::io::Error>>> {
    if let Some(mut hop_req) = hop_web_req {
        if let AuthRuntime::PersistentConfinedUi(ref proxy_auth) = state.auth {
            let body_bytes = match &hop_req.body {
                RequestBody::Buffered(bytes) => bytes.clone(),
                RequestBody::Incoming(_) => Vec::new(),
            };
            let target = hop_req
                .uri()
                .path_and_query()
                .map_or("/", http::uri::PathAndQuery::as_str)
                .to_owned();
            let verified = proxy_auth
                .verify_request(method, &target, hop_req.headers(), &body_bytes)
                .map_err(|err| build_error_response(&err, peer.is_secure))?;
            hop_req.verified_aiguard = Some(verified);
        }
        return Ok(hop_req);
    }
    let Some(incoming) = incoming_req else {
        return Err(build_error_response(
            &HttpApiError::forbidden("Relais HA interne : requête incomplète."),
            peer.is_secure,
        ));
    };
    authenticate_persistent_confined_request(method, path, incoming, peer, state).await
}

fn enforce_csrf_origin_gate(
    method: &Method,
    path: &str,
    headers: &HeaderMap,
    peer: &PeerContext,
    state: &WebAppState,
) -> Option<Response<BoxBody<Bytes, std::io::Error>>> {
    let require_origin = if *method == Method::POST {
        !is_health_or_ready_probe_path(path) && !is_version_path(path)
    } else if *method == Method::GET && path == "/api/v1/events" {
        false
    } else {
        return None;
    };
    let allow_confined_proxy_origin = matches!(state.auth, AuthRuntime::PersistentConfinedUi(_));
    if let Err(err) = validate_origin_and_fetch_site_for_mode(
        headers,
        state.public_origin.as_ref(),
        state.bound_addr,
        peer.is_secure,
        require_origin,
        allow_confined_proxy_origin,
    ) {
        tracing::warn!(
            error_code = "ORIGIN_CHECK_REJECTED",
            client_ip = %peer.client_ip,
            path = %path,
            "Requête rejetée par garde Origin/Sec-Fetch-Site"
        );
        return Some(build_error_response(&err, peer.is_secure));
    }
    None
}

enum RequestBody {
    Incoming(Incoming),
    Buffered(Vec<u8>),
}

struct WebRequest {
    parts: http::request::Parts,
    body: RequestBody,
    verified_aiguard: Option<crate::auth::aiguard_proxy::VerifiedAiGuardIdentity>,
}

impl WebRequest {
    fn headers(&self) -> &HeaderMap {
        &self.parts.headers
    }

    fn uri(&self) -> &http::Uri {
        &self.parts.uri
    }
}

fn is_websocket_upgrade_request(headers: &HeaderMap) -> bool {
    let upgrade_ws = headers
        .get(http::header::UPGRADE)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| v.trim().eq_ignore_ascii_case("websocket"));
    let conn_upgrade = headers
        .get_all(http::header::CONNECTION)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .any(|v| {
            v.split(',')
                .any(|tok| tok.trim().eq_ignore_ascii_case("upgrade"))
        });
    upgrade_ws && conn_upgrade
}

fn validate_empty_websocket_upgrade_body(headers: &HeaderMap) -> Result<(), HttpApiError> {
    if headers.contains_key(http::header::TRANSFER_ENCODING) {
        return Err(HttpApiError::unauthorized(
            "Requête WebSocket upgrade avec Transfer-Encoding refusée.",
        ));
    }
    if let Some(len) = headers.get(CONTENT_LENGTH) {
        let parsed = len
            .to_str()
            .ok()
            .and_then(|s| s.trim().parse::<usize>().ok());
        if parsed != Some(0) {
            return Err(HttpApiError::unauthorized(
                "Requête WebSocket upgrade avec corps non vide refusée.",
            ));
        }
    }
    Ok(())
}

fn max_body_bytes_for_route(method: &Method, path: &str) -> usize {
    if *method == Method::POST {
        if path == "/api/v1/auth/login" {
            return MAX_AUTH_BODY_BYTES;
        }
        if path == "/api/v1/secrets/import-write-only" {
            return MAX_SECRET_IMPORT_BODY_BYTES;
        }
        if path == "/api/v1/workspace/files" {
            return MAX_WORKSPACE_FILES_BODY_BYTES;
        }
        if path == "/api/v1/markdown"
            || path.starts_with("/api/v1/query/")
            || path.starts_with("/api/v1/command/")
        {
            return MAX_GUI_PAYLOAD_BYTES;
        }
    }
    MAX_AUTH_BODY_BYTES
}

async fn authenticate_persistent_confined_request(
    method: &Method,
    path: &str,
    req: Request<Incoming>,
    peer: &PeerContext,
    state: &WebAppState,
) -> Result<WebRequest, Response<BoxBody<Bytes, std::io::Error>>> {
    let (parts, incoming) = req.into_parts();
    let AuthRuntime::PersistentConfinedUi(ref proxy_auth) = state.auth else {
        return Ok(WebRequest {
            parts,
            body: RequestBody::Incoming(incoming),
            verified_aiguard: None,
        });
    };
    if *method == Method::GET && (is_health_or_ready_probe_path(path) || is_version_path(path)) {
        return Ok(WebRequest {
            parts,
            body: RequestBody::Incoming(incoming),
            verified_aiguard: None,
        });
    }

    let target = parts
        .uri
        .path_and_query()
        .map_or("/", http::uri::PathAndQuery::as_str)
        .to_owned();
    let (body, verified) = if is_websocket_upgrade_request(&parts.headers) {
        if let Err(err) = validate_empty_websocket_upgrade_body(&parts.headers) {
            return Err(build_error_response(&err, peer.is_secure));
        }
        let verified = match proxy_auth.verify_request(method, &target, &parts.headers, &[]) {
            Ok(v) => v,
            Err(err) => {
                tracing::warn!(
                    error_code = "AIGUARD_HMAC_REJECTED",
                    client_ip = %peer.client_ip,
                    path = %path,
                    status = err.status.as_u16(),
                    "Requête WebSocket persistent_confined_ui refusée par vérification HMAC AI-Guard v3"
                );
                return Err(build_error_response(&err, peer.is_secure));
            }
        };
        (RequestBody::Incoming(incoming), verified)
    } else {
        let max_bytes = max_body_bytes_for_route(method, path);
        let bytes = match read_bounded_incoming(
            &parts.headers,
            incoming,
            max_bytes,
            state.body_read_timeout,
        )
        .await
        {
            Ok(b) => b,
            Err(err) => return Err(build_error_response(&err, peer.is_secure)),
        };
        let verified = match proxy_auth.verify_request(method, &target, &parts.headers, &bytes) {
            Ok(v) => v,
            Err(err) => {
                tracing::warn!(
                    error_code = "AIGUARD_HMAC_REJECTED",
                    client_ip = %peer.client_ip,
                    path = %path,
                    status = err.status.as_u16(),
                    "Requête persistent_confined_ui refusée par vérification HMAC AI-Guard v3"
                );
                return Err(build_error_response(&err, peer.is_secure));
            }
        };
        (RequestBody::Buffered(bytes), verified)
    };

    Ok(WebRequest {
        parts,
        body,
        verified_aiguard: Some(verified),
    })
}

enum StandbyRelayOutcome {
    Responded(Response<BoxBody<Bytes, std::io::Error>>),
    DispatchLocally(Box<WebRequest>),
}

const STANDBY_RELAY_PROBE_TIMEOUT: Duration = Duration::from_millis(800);

async fn maybe_relay_standby_request(
    method: &Method,
    path: &str,
    req: WebRequest,
    peer: &PeerContext,
    state: &WebAppState,
) -> StandbyRelayOutcome {
    let (Some(relay_auth), Some(relay_client)) = (&state.ha_relay_auth, &state.ha_relay_client)
    else {
        return StandbyRelayOutcome::DispatchLocally(Box::new(req));
    };

    let Ok(status_val) = state
        .core
        .probe_daemon_status(STANDBY_RELAY_PROBE_TIMEOUT)
        .await
    else {
        return StandbyRelayOutcome::DispatchLocally(Box::new(req));
    };
    let ha = HaDaemonStatus::from_daemon_status(&status_val);
    if !ha.is_standby() {
        return StandbyRelayOutcome::DispatchLocally(Box::new(req));
    }

    if let Err(resp) = enforce_standby_relay_auth_gate(method, path, &req, peer, state).await {
        return StandbyRelayOutcome::Responded(resp);
    }

    let (parts, body_bytes, verified_aiguard) =
        match buffer_standby_relay_body(method, path, req, peer, state).await {
            Ok(buffered) => buffered,
            Err(resp) => return StandbyRelayOutcome::Responded(resp),
        };

    relay_to_leader_with_retry(
        method,
        path,
        parts,
        body_bytes,
        verified_aiguard,
        ha,
        relay_auth,
        relay_client,
        peer,
        state,
    )
    .await
}

async fn enforce_standby_relay_auth_gate(
    method: &Method,
    path: &str,
    req: &WebRequest,
    peer: &PeerContext,
    state: &WebAppState,
) -> Result<(), Response<BoxBody<Bytes, std::io::Error>>> {
    let is_suite_bridge_call = path.starts_with("/api/v1/suite/")
        && req
            .headers()
            .contains_key(crate::suite::SUITE_BRIDGE_TOKEN_HEADER);
    if is_suite_bridge_call {
        return Ok(());
    }
    let require_csrf = *method == Method::POST;
    let require_workspace = path != "/api/v1/operations";
    require_authenticated_session_with_workspace(
        req.headers(),
        req.verified_aiguard.as_ref(),
        None,
        peer,
        state,
        require_csrf,
        require_workspace,
    )
    .await
    .map(|_| ())
    .map_err(|err| build_error_response(&err, peer.is_secure))
}

async fn buffer_standby_relay_body(
    method: &Method,
    path: &str,
    req: WebRequest,
    peer: &PeerContext,
    state: &WebAppState,
) -> Result<
    (
        http::request::Parts,
        Vec<u8>,
        Option<crate::auth::aiguard_proxy::VerifiedAiGuardIdentity>,
    ),
    Response<BoxBody<Bytes, std::io::Error>>,
> {
    let max_bytes = max_body_bytes_for_route(method, path);
    let WebRequest {
        parts,
        body,
        verified_aiguard,
    } = req;
    let body_bytes = match body {
        RequestBody::Buffered(bytes) => {
            if bytes.len() > max_bytes {
                return Err(build_error_response(
                    &HttpApiError::payload_too_large(max_bytes),
                    peer.is_secure,
                ));
            }
            bytes
        }
        RequestBody::Incoming(incoming) => {
            read_bounded_incoming(&parts.headers, incoming, max_bytes, state.body_read_timeout)
                .await
                .map_err(|err| build_error_response(&err, peer.is_secure))?
        }
    };
    Ok((parts, body_bytes, verified_aiguard))
}

#[expect(
    clippy::too_many_arguments,
    reason = "Relais Standby -> Leader avec reprise bornée sur bascule active_lease"
)]
async fn relay_to_leader_with_retry(
    method: &Method,
    path: &str,
    parts: http::request::Parts,
    body_bytes: Vec<u8>,
    verified_aiguard: Option<crate::auth::aiguard_proxy::VerifiedAiGuardIdentity>,
    mut ha: HaDaemonStatus,
    relay_auth: &HaRelayAuth,
    relay_client: &HaRelayClientPool,
    peer: &PeerContext,
    state: &WebAppState,
) -> StandbyRelayOutcome {
    const MAX_RELAY_ATTEMPTS: usize = 4;
    const FAILOVER_RETRY_WAIT: Duration = Duration::from_millis(250);

    let path_and_query = parts
        .uri
        .path_and_query()
        .map_or(parts.uri.path(), http::uri::PathAndQuery::as_str)
        .to_owned();
    let public_origin = state.public_origin.as_ref().map(|o| o.serialized.as_str());

    for attempt in 0..MAX_RELAY_ATTEMPTS {
        if !ha.is_standby() {
            return StandbyRelayOutcome::DispatchLocally(Box::new(WebRequest {
                parts,
                body: RequestBody::Buffered(body_bytes),
                verified_aiguard,
            }));
        }
        if ha.ha_leader_healthy
            && let Some(ref leader_url) = ha.ha_leader_web_url
            && is_https_leader_web_url(leader_url)
        {
            match forward_to_leader(
                relay_client,
                leader_url,
                relay_auth,
                method,
                &path_and_query,
                &parts.headers,
                body_bytes.clone(),
                public_origin,
                peer.is_secure,
            )
            .await
            {
                Ok(relayed) if relayed.status != StatusCode::SERVICE_UNAVAILABLE => {
                    let mut resp = relayed.into_http_response();
                    apply_security_headers(resp.headers_mut(), peer.is_secure, false);
                    return StandbyRelayOutcome::Responded(resp);
                }
                Ok(_) => {
                    tracing::warn!(
                        event = "ha_relay.failover_retry",
                        attempt = attempt + 1,
                        path = %path,
                        "Leader relayé en bascule (503) : nouvelle sonde HA"
                    );
                }
                Err(err) => {
                    tracing::warn!(
                        event = "ha_relay.failover_retry",
                        attempt = attempt + 1,
                        path = %path,
                        error = %err,
                        "Échec relais Standby -> Leader : nouvelle sonde HA"
                    );
                }
            }
        }
        if attempt + 1 < MAX_RELAY_ATTEMPTS {
            tokio::time::sleep(FAILOVER_RETRY_WAIT).await;
            if let Ok(fresh_val) = state
                .core
                .probe_daemon_status(STANDBY_RELAY_PROBE_TIMEOUT)
                .await
            {
                ha = HaDaemonStatus::from_daemon_status(&fresh_val);
            }
        }
    }

    let mut resp = build_error_response(
        &HttpApiError::service_unavailable(
            "Bascule HA en cours : aucun leader actif joignable pour traiter la requête.",
        ),
        peer.is_secure,
    );
    resp.headers_mut()
        .insert(RETRY_AFTER, HeaderValue::from_static("1"));
    StandbyRelayOutcome::Responded(resp)
}

#[expect(
    clippy::too_many_lines,
    reason = "Table complète du routeur fermé unleash-web avec relais HA optionnel"
)]
async fn route_request(
    method: Method,
    path: &str,
    req: WebRequest,
    peer: &PeerContext,
    state: &WebAppState,
) -> Response<BoxBody<Bytes, std::io::Error>> {
    let req = if !has_relay_hop_header(req.headers())
        && is_leader_relayed_api_path(path)
        && state.ha_relay_auth.is_some()
    {
        match maybe_relay_standby_request(&method, path, req, peer, state).await {
            StandbyRelayOutcome::Responded(resp) => return resp,
            StandbyRelayOutcome::DispatchLocally(next_req) => *next_req,
        }
    } else {
        req
    };

    match (method, path) {
        (Method::GET, p) if is_health_or_ready_probe_path(p) => {
            handle_healthz(state, peer.is_secure, req.uri().query()).await
        }
        (Method::GET, p) if is_version_path(p) => handle_version(peer.is_secure),
        (Method::GET, "/api/v1/auth/status") => {
            handle_auth_status(req.headers(), req.verified_aiguard.as_ref(), peer, state).await
        }
        (Method::POST, "/api/v1/auth/login") => handle_auth_login(req, peer, state).await,
        (Method::GET, "/api/v1/auth/oidc/login") => {
            handle_oidc_login(req.uri().query(), peer, state).await
        }
        (Method::GET, "/api/v1/auth/oidc/callback") => {
            handle_oidc_callback(req.uri().query(), req.headers(), peer, state).await
        }
        (Method::POST, "/api/v1/auth/logout") => {
            handle_auth_logout(req.headers(), req.verified_aiguard.as_ref(), peer, state).await
        }
        (Method::GET, "/api/v1/models") => {
            handle_get_models(
                req.uri().query(),
                req.headers(),
                req.verified_aiguard.as_ref(),
                peer,
                state,
            )
            .await
        }
        (Method::GET, "/api/v1/skills/synced") => {
            handle_get_skills_synced(req.headers(), req.verified_aiguard.as_ref(), peer, state)
                .await
        }
        (Method::POST, "/api/v1/skills/sync") => {
            handle_post_skills_sync(req.headers(), req.verified_aiguard.as_ref(), peer, state).await
        }
        (Method::GET, "/api/v1/workspace/files") => {
            handle_get_workspace_files(req.headers(), req.verified_aiguard.as_ref(), peer, state)
                .await
        }
        (Method::POST, "/api/v1/workspace/files") => {
            handle_post_workspace_files(req, peer, state).await
        }
        (Method::GET, "/api/v1/operations") => {
            handle_list_operations(req.headers(), req.verified_aiguard.as_ref(), peer, state).await
        }
        (Method::GET, "/api/v1/suite/pending-summary") => {
            Box::pin(handle_suite_pending_summary(
                req.headers(),
                req.verified_aiguard.as_ref(),
                peer,
                state,
            ))
            .await
        }
        (Method::POST, "/api/v1/suite/emergency-revoke") => {
            Box::pin(handle_suite_emergency_revoke(req, peer, state)).await
        }
        (Method::POST, "/api/v1/suite/workspaces/provision") => {
            Box::pin(handle_suite_provision_workspace(req, peer, state)).await
        }
        (Method::POST, "/api/v1/command/PublishArtifactToDam") => {
            Box::pin(handle_publish_artifact_to_dam(req, peer, state)).await
        }
        (Method::POST, "/api/v1/command/PromoteSkillToAifm") => {
            Box::pin(handle_promote_skill_to_aifm(req, peer, state)).await
        }
        (Method::POST, "/api/v1/command/SendArtifactToHector") => {
            Box::pin(handle_send_artifact_to_hector(req, peer, state)).await
        }
        (Method::POST, "/api/v1/markdown") => handle_markdown(req, peer, state).await,
        (Method::GET, "/api/v1/events") => handle_sse_events(req, peer, state).await,
        (Method::POST, "/api/v1/secrets/import-write-only") => {
            handle_secret_import_write_only(req, peer, state).await
        }
        (Method::POST, p) if p.starts_with("/api/v1/query/") => {
            let op = p.strip_prefix("/api/v1/query/").unwrap_or("").to_owned();
            handle_query_operation(op, req, peer, state).await
        }
        (Method::POST, p) if p.starts_with("/api/v1/command/") => {
            let op = p.strip_prefix("/api/v1/command/").unwrap_or("").to_owned();
            handle_command_operation(op, req, peer, state).await
        }
        (_, p) if p.starts_with("/api/") => {
            let err = if let Some(allow) = allowed_methods_for_path(p) {
                HttpApiError::method_not_allowed_with_allow(allow)
            } else {
                HttpApiError::not_found("Route API introuvable.")
            };
            build_error_response(&err, peer.is_secure)
        }
        (_, p) if is_health_or_ready_probe_path(p) || is_version_path(p) => build_error_response(
            &HttpApiError::method_not_allowed_with_allow("GET"),
            peer.is_secure,
        ),
        (Method::GET, p) => handle_static_asset(p.to_owned(), peer.is_secure, state, false).await,
        (Method::HEAD, p) => handle_static_asset(p.to_owned(), peer.is_secure, state, true).await,
        _ => build_error_response(
            &HttpApiError::method_not_allowed_with_allow("GET, HEAD"),
            peer.is_secure,
        ),
    }
}

fn is_health_or_ready_probe_path(path: &str) -> bool {
    matches!(
        path,
        "/healthz" | "/readyz" | "/api/v1/healthz" | "/api/v1/readyz"
    )
}

fn is_version_path(path: &str) -> bool {
    matches!(
        path,
        "/version" | "/api/version" | "/api/v1/version" | "/version.json"
    )
}

fn allowed_methods_for_path(path: &str) -> Option<&'static str> {
    match path {
        "/version"
        | "/api/version"
        | "/api/v1/version"
        | "/version.json"
        | "/healthz"
        | "/readyz"
        | "/api/v1/healthz"
        | "/api/v1/readyz"
        | "/api/v1/auth/status"
        | "/api/v1/auth/oidc/login"
        | "/api/v1/auth/oidc/callback"
        | "/api/v1/models"
        | "/api/v1/skills/synced"
        | "/api/v1/operations"
        | "/api/v1/suite/pending-summary"
        | "/api/v1/events" => Some("GET"),
        "/api/v1/workspace/files" => Some("GET, POST"),
        "/api/v1/auth/login"
        | "/api/v1/auth/logout"
        | "/api/v1/skills/sync"
        | "/api/v1/suite/emergency-revoke"
        | "/api/v1/suite/workspaces/provision"
        | "/api/v1/markdown"
        | "/api/v1/secrets/import-write-only" => Some("POST"),
        p if p.starts_with("/api/v1/query/") || p.starts_with("/api/v1/command/") => Some("POST"),
        _ => None,
    }
}

fn handle_version(is_secure: bool) -> Response<BoxBody<Bytes, std::io::Error>> {
    let info = resolve_product_version_from_env();
    build_json_response(StatusCode::OK, &info, is_secure, &[], false)
}

fn query_requests_leader_only(query: Option<&str>) -> bool {
    query.is_some_and(|raw| {
        url::form_urlencoded::parse(raw.as_bytes()).any(|(k, v)| {
            k == "require_leader"
                && matches!(v.trim().to_ascii_lowercase().as_str(), "1" | "true" | "yes")
        })
    })
}

async fn handle_healthz(
    state: &WebAppState,
    is_secure: bool,
    query: Option<&str>,
) -> Response<BoxBody<Bytes, std::io::Error>> {
    const HEALTHZ_DAEMON_PROBE_TIMEOUT: Duration = Duration::from_millis(1_500);
    match state
        .core
        .probe_daemon_status(HEALTHZ_DAEMON_PROBE_TIMEOUT)
        .await
    {
        Ok(status_val) => {
            let ha = HaDaemonStatus::from_daemon_status(&status_val);
            if !ha.is_active_lease() {
                return build_json_response(
                    StatusCode::OK,
                    &serde_json::json!({
                        "status": "ok",
                        "daemon": "reachable",
                    }),
                    is_secure,
                    &[],
                    false,
                );
            }
            let require_leader = query_requests_leader_only(query);
            let is_standby = ha.is_standby();
            if !ha.ha_leader_healthy || (require_leader && is_standby) {
                let status_label = if ha.ha_leader_healthy {
                    "standby"
                } else {
                    "degraded"
                };
                return build_json_response(
                    StatusCode::SERVICE_UNAVAILABLE,
                    &serde_json::json!({
                        "status": status_label,
                        "daemon": "reachable",
                        "ha_mode": "active_lease",
                        "ha_role": ha.ha_role,
                        "ha_leader_id": ha.ha_leader_id,
                        "ha_fence": ha.ha_fence,
                        "ha_leader_healthy": ha.ha_leader_healthy,
                        "writable": false,
                    }),
                    is_secure,
                    &[],
                    false,
                );
            }
            build_json_response(
                StatusCode::OK,
                &serde_json::json!({
                    "status": "ok",
                    "daemon": "reachable",
                    "ha_mode": "active_lease",
                    "ha_role": ha.ha_role,
                    "ha_leader_id": ha.ha_leader_id,
                    "ha_fence": ha.ha_fence,
                    "ha_leader_healthy": ha.ha_leader_healthy,
                    "writable": !is_standby,
                }),
                is_secure,
                &[],
                false,
            )
        }
        Err(err) => {
            tracing::warn!(
                event = "probe.daemon_unavailable",
                error_code = "DAEMON_HEALTHZ_UNAVAILABLE",
                error = %err,
                "Sonde /api/v1/healthz en échec : daemon injoignable ou figé"
            );
            build_error_response(&HttpApiError::probe_daemon_unavailable(), is_secure)
        }
    }
}

fn is_local_none_off_loopback(
    headers: &HeaderMap,
    peer: &PeerContext,
    state: &WebAppState,
) -> bool {
    if !matches!(
        state.auth,
        AuthRuntime::None {
            unauthenticated_remote: false,
            ..
        }
    ) {
        return false;
    }
    if !peer.peer_addr.ip().to_canonical().is_loopback()
        || !peer.client_ip.to_canonical().is_loopback()
    {
        return true;
    }
    headers.contains_key("x-forwarded-for")
        || headers.contains_key("forwarded")
        || headers.contains_key("x-real-ip")
        || headers.contains_key("x-forwarded-host")
}

/// OPUS-024 : compare en temps constant l'empreinte du jeton `Authorization: Bearer` présenté.
fn presented_launch_token_matches(headers: &HeaderMap, expected_sha256: &[u8; 32]) -> bool {
    use subtle::ConstantTimeEq as _;
    headers
        .get(http::header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.strip_prefix("Bearer "))
        .is_some_and(|presented| {
            bool::from(sha256_digest(presented.trim().as_bytes()).ct_eq(expected_sha256))
        })
}

fn sanitize_human_display_name(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.chars().count() > 128 || trimmed.chars().any(char::is_control)
    {
        return None;
    }
    Some(trimmed.to_owned())
}

fn build_auth_status(
    state: &WebAppState,
    authenticated: bool,
    actor_label: Option<String>,
    display_name: Option<String>,
    csrf_token: Option<String>,
) -> WebAuthStatus {
    build_auth_status_with_storage(
        state,
        authenticated,
        actor_label,
        display_name,
        false,
        csrf_token,
        Vec::new(),
        None,
        None,
    )
}

#[expect(
    clippy::too_many_arguments,
    reason = "Assemble l'état WebAppState complet avec sessions partagées et relais HA"
)]
fn build_web_app_state(
    validated: ValidatedConfig,
    client_config: ClientConfig,
    options: WebServerOptions,
    auth: AuthRuntime,
    sessions: Arc<SessionStore>,
    ha_relay_auth: Option<HaRelayAuth>,
    ha_relay_client: Option<HaRelayClientPool>,
    is_native_tls: bool,
    bound_addr: SocketAddr,
    shutdown_rx: watch::Receiver<bool>,
) -> Arc<WebAppState> {
    let stream_limits = StreamLimits::new(
        validated.config.max_concurrent_sse_per_session,
        validated.config.max_concurrent_sse_global,
    );
    let core = Arc::new(PresentationCore::new(
        Some(client_config),
        CommandCorrelationQueue::in_memory(),
        stream_limits,
    ));
    let assets = StaticAssets::new(validated.dist_dir.as_deref());
    let keyring = options
        .keyring
        .unwrap_or_else(OsNativeKeyring::detect_default);
    let workspace_projects_file = validated
        .config
        .session_revocation_file
        .as_ref()
        .and_then(|p| p.parent().map(|dir| dir.join("workspace-projects.json")));
    let initial_workspace_projects = workspace_projects_file
        .as_deref()
        .map(load_workspace_projects_from_file)
        .unwrap_or_default();
    let is_persistent_confined = matches!(auth, AuthRuntime::PersistentConfinedUi(_));
    let runtime_ctx = init_workspace_runtime_context(
        options.workspace_runtime.unwrap_or_default(),
        validated
            .config
            .auth
            .persistent_confined_ui
            .as_ref()
            .and_then(|pc| pc.return_url.as_deref()),
        is_persistent_confined,
    );
    let platform_shared_profile_ids = runtime_ctx
        .models_catalog
        .platform_shared_profile_ids()
        .to_vec();
    Arc::new(WebAppState {
        config: validated.config,
        public_origin: validated.public_origin,
        base_path: validated.base_path,
        remote_mode: validated.remote_mode,
        https_required: validated.https_required,
        is_native_tls,
        bound_addr,
        auth,
        sessions,
        rate_limiter: AuthRateLimiter::new(
            options.rate_limit_max_failures,
            options.rate_limit_base_lockout_secs,
        ),
        oidc_login_limiter: IpWindowRateLimiter::new(
            options.oidc_login_max_per_min_per_ip,
            Duration::from_secs(60),
        ),
        auto_session_limiter: IpWindowRateLimiter::new(
            options.auto_session_max_per_min_per_ip,
            Duration::from_secs(60),
        ),
        query_limiter: IpWindowRateLimiter::new(
            DEFAULT_QUERY_PER_MIN_PER_IP,
            Duration::from_secs(60),
        ),
        assets,
        core,
        secret_registry: Arc::new(Mutex::new(WebSecretImportRegistry::default())),
        workspace_projects: Arc::new(RwLock::new(initial_workspace_projects)),
        workspace_projects_file,
        workspace_projects_hydrated: Arc::new(AtomicBool::new(false)),
        has_untagged_projects: Arc::new(AtomicBool::new(false)),
        models_catalog: runtime_ctx.models_catalog,
        platform_shared_profile_ids,
        suite_bridge_token_override: options.suite_bridge_token,
        skills_sync: runtime_ctx.skills_sync,
        workspace_dir: runtime_ctx.workspace_dir,
        storage_limit_mib: runtime_ctx.storage_limit_mib,
        ai_guard_providers_url: runtime_ctx.ai_guard_providers_url,
        storage_usage_cache: Arc::new(tokio::sync::RwLock::new(None)),
        workspace_files_write_lock: Arc::new(tokio::sync::Mutex::new(())),
        provisioned_workspaces: Arc::new(Mutex::new(HashMap::new())),
        keyring,
        ha_relay_auth,
        ha_relay_client,
        heartbeat_interval: options.heartbeat_interval,
        body_read_timeout: options.body_read_timeout.max(Duration::from_millis(50)),
        max_concurrent_connections: options.max_concurrent_connections.max(1),
        shutdown_rx,
    })
}

struct ResolvedWorkspaceRuntimeContext {
    models_catalog: Arc<ModelsCatalogService>,
    skills_sync: Arc<SkillsSyncService>,
    workspace_dir: Option<PathBuf>,
    storage_limit_mib: Option<u64>,
    ai_guard_providers_url: Option<String>,
}

fn init_workspace_runtime_context(
    ws_opts: WorkspaceRuntimeOptions,
    return_url: Option<&str>,
    is_persistent_confined: bool,
) -> ResolvedWorkspaceRuntimeContext {
    init_workspace_runtime_context_with_env(ws_opts, return_url, is_persistent_confined, |key| {
        std::env::var(key).ok()
    })
}

fn init_workspace_runtime_context_with_env<F>(
    ws_opts: WorkspaceRuntimeOptions,
    return_url: Option<&str>,
    is_persistent_confined: bool,
    lookup_env: F,
) -> ResolvedWorkspaceRuntimeContext
where
    F: Fn(&str) -> Option<String>,
{
    let workspace_dir = ws_opts
        .workspace_dir
        .filter(|p| !p.as_os_str().is_empty())
        .or_else(|| resolve_workspace_dir_from_lookup(&lookup_env));
    let storage_limit_mib = ws_opts
        .storage_limit_mib
        .or_else(|| resolve_storage_limit_mib_from_lookup(&lookup_env));
    let ai_guard_providers_url =
        resolve_ai_guard_providers_url(ws_opts.ai_guard_providers_url.as_deref(), return_url);
    let models_catalog = Arc::new(ModelsCatalogService::new(ModelsCatalogConfig::from_lookup(
        ws_opts.models_catalog_url,
        ws_opts.mtls_dir.clone(),
        ws_opts.ca_cert_file.clone(),
        ws_opts.enterprise_policy_locked,
        ws_opts.platform_shared_profile_ids,
        is_persistent_confined,
        &lookup_env,
    )));
    // AUI-3846 : préserver la priorité canonique `ws_opts.skills_dir` > `UNLEASH_SKILLS_DIR`
    // > `<workspace_dir>/.unleash/skills` (ne jamais promouvoir le dossier dérivé en surcharge).
    let skills_sync = Arc::new(SkillsSyncService::new(
        SkillsSyncConfig::from_lookup_with_workspace_dir(
            ws_opts.skills_dir,
            workspace_dir.as_deref(),
            ws_opts.aifm_skills_internal_url,
            ws_opts.aifm_skills_public_url,
            ws_opts.mtls_dir,
            ws_opts.ca_cert_file,
            is_persistent_confined,
            &lookup_env,
        ),
    ));
    ResolvedWorkspaceRuntimeContext {
        models_catalog,
        skills_sync,
        workspace_dir,
        storage_limit_mib,
        ai_guard_providers_url,
    }
}

fn resolve_persistent_workspace_label(workspace_label: Option<&str>) -> String {
    workspace_label
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map_or_else(|| String::from("Espace persistant"), ToOwned::to_owned)
}

fn build_persistent_workspace_status(
    state: &WebAppState,
    workspace_dir: Option<String>,
    storage_limit_mib: Option<u64>,
    storage_used_bytes: Option<u64>,
    skills_dir: Option<String>,
    skills_sync_status: Option<crate::skills_sync::SkillsSyncStatusSummary>,
) -> Option<PersistentWorkspaceStatus> {
    let AuthRuntime::PersistentConfinedUi(proxy_auth) = &state.auth else {
        return None;
    };
    let cfg = proxy_auth.config();
    let label = resolve_persistent_workspace_label(cfg.workspace_label.as_deref());
    Some(PersistentWorkspaceStatus {
        workspace_id: cfg.workspace_id.to_string(),
        tenant_id: cfg.tenant_id.to_string(),
        label,
        return_url: cfg.return_url.clone(),
        guardport_mode: String::from("required_fail_closed"),
        c14_relay_configured: cfg.c14_relay_configured,
        model_profile_id: cfg.model_profile_id.clone(),
        allow_local_api_keys: cfg.allow_local_api_keys,
        data_workspace_id: cfg.data_workspace_id.map(|id| id.to_string()),
        data_workspace_slug: cfg.data_workspace_slug.clone(),
        data_workspace_label: cfg.data_workspace_label.clone(),
        allow_public_workspace_read: cfg.allow_public_workspace_read,
        workspace_dir,
        storage_limit_mib,
        storage_used_bytes,
        skills_dir,
        skills_sync_status,
    })
}

#[expect(
    clippy::too_many_arguments,
    reason = "Construit le contrat JSON complet WebAuthStatus incluant data_workspace_scope et métadonnées workspace UX-26/UX-27"
)]
fn build_auth_status_with_storage(
    state: &WebAppState,
    authenticated: bool,
    actor_label: Option<String>,
    display_name: Option<String>,
    read_only: bool,
    csrf_token: Option<String>,
    authorized_workspaces: Vec<String>,
    requested_workspace: Option<&str>,
    storage_used_bytes: Option<u64>,
) -> WebAuthStatus {
    let is_persistent_confined = matches!(state.auth, AuthRuntime::PersistentConfinedUi(_));
    let workspace_dir_str = authenticated
        .then(|| {
            state
                .workspace_dir
                .as_ref()
                .map(|p| p.display().to_string())
        })
        .flatten();
    let skills_dir_str = authenticated
        .then(|| {
            state
                .skills_sync
                .skills_dir()
                .map(|p| p.display().to_string())
        })
        .flatten();
    let storage_limit_mib = authenticated.then_some(state.storage_limit_mib).flatten();
    let effective_storage_used = authenticated.then_some(storage_used_bytes).flatten();
    let aifm_skills_url = authenticated
        .then(|| {
            state
                .skills_sync
                .aifm_skills_public_url()
                .map(str::to_owned)
        })
        .flatten();
    let ai_guard_providers_url = authenticated
        .then(|| state.ai_guard_providers_url.clone())
        .flatten();
    let skills_sync_status = (authenticated
        && (skills_dir_str.is_some() || aifm_skills_url.is_some()))
    .then(|| state.skills_sync.cached_summary());
    let persistent_workspace = build_persistent_workspace_status(
        state,
        workspace_dir_str.clone(),
        storage_limit_mib,
        effective_storage_used,
        skills_dir_str.clone(),
        skills_sync_status,
    );
    let data_workspace_scope = build_data_workspace_scope_status(
        state,
        authenticated,
        authorized_workspaces,
        requested_workspace,
    );
    let scribe_public_url = if authenticated {
        std::env::var("OVPT_SCRIBE_PUBLIC_URL")
            .ok()
            .as_deref()
            .and_then(crate::auth::sanitize_scribe_public_url)
    } else {
        None
    };
    let enterprise_policy_locked = state.models_catalog.policy_locked();
    let k8s_managed_workspace = state.workspace_dir.is_some() || is_persistent_confined;
    WebAuthStatus {
        auth_mode: state.auth.mode(),
        authenticated,
        actor_label,
        display_name: if authenticated { display_name } else { None },
        read_only: authenticated && read_only,
        csrf_token,
        unauthenticated_remote_warning: state.auth.unauthenticated_remote_warning(),
        remote_mode: state.remote_mode,
        secure_context_required_for_clipboard: true,
        capabilities: WebCapabilities {
            secret_write_only: state.config.allow_web_secret_write_only && !read_only,
            remote_oauth: false,
            local_only_enforced: resolve_local_only_enforced(
                state,
                persistent_workspace
                    .as_ref()
                    .and_then(|pw| pw.return_url.as_deref()),
            ),
            openrouter_free_only: is_openrouter_free_only_env(),
        },
        persistent_workspace,
        scribe_public_url,
        data_workspace_scope,
        workspace_dir: workspace_dir_str,
        storage_limit_mib,
        storage_used_bytes: effective_storage_used,
        skills_dir: skills_dir_str,
        aifm_skills_url,
        ai_guard_providers_url,
        enterprise_policy_locked,
        k8s_managed_workspace,
    }
}

fn resolve_workspace_dir_from_lookup<F>(lookup_env: &F) -> Option<PathBuf>
where
    F: Fn(&str) -> Option<String>,
{
    for key in ["WORKSPACE_DIR", "UNLEASH_WORKSPACE_DIR"] {
        if let Some(raw) = lookup_env(key) {
            let trimmed = raw.trim();
            if !trimmed.is_empty() {
                return Some(PathBuf::from(trimmed));
            }
        }
    }
    None
}

fn resolve_storage_limit_mib_from_lookup<F>(lookup_env: &F) -> Option<u64>
where
    F: Fn(&str) -> Option<String>,
{
    lookup_env("UNLEASH_WORKSPACE_STORAGE_MIB")
        .and_then(|raw| raw.trim().parse::<u64>().ok())
        .filter(|&mib| mib > 0)
}

fn resolve_ai_guard_providers_url(
    override_url: Option<&str>,
    return_url: Option<&str>,
) -> Option<String> {
    if let Some(raw) = override_url {
        return crate::auth::sanitize_scribe_public_url(raw);
    }
    if let Ok(explicit) = std::env::var("UNLEASH_AIGUARD_PROVIDERS_URL")
        && let Some(clean) = crate::auth::sanitize_scribe_public_url(&explicit)
    {
        return Some(clean);
    }
    for key in ["UNLEASH_AIGUARD_PUBLIC_URL", "OVPT_AIGUARD_PUBLIC_URL"] {
        if let Ok(raw) = std::env::var(key)
            && let Some(clean) = crate::auth::sanitize_scribe_public_url(&raw)
        {
            return Some(if clean.ends_with("/providers") {
                clean
            } else {
                format!("{clean}/providers")
            });
        }
    }
    if let Some(ret) = return_url
        && let Ok(parsed) = Url::parse(ret)
        && parsed.scheme() == "https"
        && let Some(host) = parsed.host_str()
        && host.starts_with("ai-guard.")
    {
        let origin = match parsed.port() {
            Some(port) => format!("https://{host}:{port}"),
            None => format!("https://{host}"),
        };
        return crate::auth::sanitize_scribe_public_url(&format!("{origin}/providers"));
    }
    None
}

const STORAGE_USAGE_CACHE_TTL: Duration = Duration::from_secs(5);

async fn measure_workspace_storage_used_bytes(state: &WebAppState) -> Option<u64> {
    let dir = state.workspace_dir.clone()?;
    {
        let guard = state.storage_usage_cache.read().await;
        if let Some((bytes, measured_at)) = *guard
            && measured_at.elapsed() < STORAGE_USAGE_CACHE_TTL
        {
            return Some(bytes);
        }
    }
    let measured = tokio::task::spawn_blocking(move || compute_dir_bytes_bounded(&dir))
        .await
        .ok()??;
    {
        let mut guard = state.storage_usage_cache.write().await;
        *guard = Some((measured, Instant::now()));
    }
    Some(measured)
}

fn with_configured_base_path(base_path: Option<&str>, target: &str) -> String {
    let Some(prefix) = base_path.filter(|p| !p.is_empty() && *p != "/") else {
        return target.to_owned();
    };
    if target == prefix || target.starts_with(&format!("{prefix}/")) {
        return target.to_owned();
    }
    if target == "/" {
        return format!("{prefix}/");
    }
    format!("{prefix}{target}")
}

fn host_has_airgap_label(host: &str) -> bool {
    host.split('.').any(|label| {
        label
            .split(['-', '_'])
            .any(|token| token.eq_ignore_ascii_case("airgap"))
    })
}

fn url_host_is_airgap(raw: &str) -> bool {
    Url::parse(raw.trim())
        .ok()
        .and_then(|parsed| parsed.host_str().map(host_has_airgap_label))
        .unwrap_or(false)
}

fn is_local_only_enforced_from(
    ovpt_stack: Option<&str>,
    allow_external: Option<&str>,
    egress_cloud_allowed: Option<&str>,
    confined_urls: &[Option<&str>],
) -> bool {
    let airgap_stack = ovpt_stack.is_some_and(|raw| raw.trim().eq_ignore_ascii_case("airgap"));
    let flag_false = |raw: Option<&str>| {
        raw.is_some_and(|v| {
            matches!(
                v.trim().to_ascii_lowercase().as_str(),
                "false" | "0" | "no" | "off"
            )
        })
    };
    let airgap_endpoint = confined_urls
        .iter()
        .flatten()
        .any(|raw| url_host_is_airgap(raw));
    airgap_stack
        || flag_false(allow_external)
        || flag_false(egress_cloud_allowed)
        || airgap_endpoint
}

fn resolve_local_only_enforced(state: &WebAppState, return_url: Option<&str>) -> bool {
    let ovpt_stack = std::env::var("OVPT_STACK").ok();
    let allow_external = std::env::var("AIFM_ALLOW_EXTERNAL").ok();
    let egress_cloud_allowed = std::env::var("AIFM_EGRESS_CLOUD_ALLOWED").ok();
    let c14_relay_url = std::env::var("UNLEASH_C14_RELAY_URL").ok();
    let guard_url = std::env::var("UNLEASH_GUARD_URL").ok();
    let public_origin = state.public_origin.as_ref().map(|o| o.serialized.as_str());
    is_local_only_enforced_from(
        ovpt_stack.as_deref(),
        allow_external.as_deref(),
        egress_cloud_allowed.as_deref(),
        &[
            c14_relay_url.as_deref(),
            guard_url.as_deref(),
            return_url,
            public_origin,
        ],
    )
}

fn humanize_workspace_slug(slug: &str) -> String {
    let trimmed = slug.trim();
    if trimmed.eq_ignore_ascii_case("public") {
        return String::from("Commun");
    }
    if trimmed.is_empty() || uuid::Uuid::parse_str(trimmed).is_ok() {
        return String::from("Workspace actif");
    }
    let stripped = trimmed
        .strip_prefix("ws-")
        .or_else(|| trimmed.strip_prefix("ws_"))
        .unwrap_or(trimmed);
    let words: Vec<String> = stripped
        .split(['-', '_'])
        .filter(|part| !part.is_empty())
        .map(|part| {
            if part.len() <= 3 && part.chars().all(|c| c.is_ascii_alphabetic()) {
                part.to_ascii_uppercase()
            } else {
                let mut chars = part.chars();
                match chars.next() {
                    Some(first) => {
                        let mut out = first.to_uppercase().to_string();
                        out.push_str(chars.as_str());
                        out
                    }
                    None => String::new(),
                }
            }
        })
        .collect();
    if words.is_empty() {
        String::from("Workspace actif")
    } else {
        words.join(" ")
    }
}

fn persistent_confined_workspace_key(
    cfg: &crate::config::PersistentConfinedUiConfig,
) -> Option<String> {
    cfg.data_workspace_slug
        .as_deref()
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| !s.is_empty())
        .or_else(|| {
            cfg.data_workspace_id
                .map(|id| id.hyphenated().to_string().to_ascii_lowercase())
        })
}

fn build_data_workspace_scope_status(
    state: &WebAppState,
    authenticated: bool,
    authorized_workspaces: Vec<String>,
    requested_workspace: Option<&str>,
) -> Option<DataWorkspaceScopeStatus> {
    if !authenticated {
        return None;
    }
    if let AuthRuntime::PersistentConfinedUi(ref proxy_auth) = state.auth {
        let cfg = proxy_auth.config();
        if let Some(slug) = persistent_confined_workspace_key(cfg) {
            let label = cfg
                .data_workspace_label
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty() && uuid::Uuid::parse_str(s).is_err())
                .map_or_else(|| humanize_workspace_slug(&slug), ToOwned::to_owned);
            return Some(DataWorkspaceScopeStatus {
                workspace_id: cfg.data_workspace_id.map(|id| id.to_string()),
                slug,
                label,
                allow_public_workspace_read: cfg.allow_public_workspace_read,
                confined: true,
                authorized_workspaces: Vec::new(),
            });
        }
        return None;
    }

    if let Some(first_ws) = authorized_workspaces.first() {
        let active_slug = requested_workspace
            .map(|w| w.trim().to_ascii_lowercase())
            .filter(|w| authorized_workspaces.iter().any(|allowed| allowed == w))
            .unwrap_or_else(|| first_ws.clone());
        let label = humanize_workspace_slug(&active_slug);
        let allow_public = authorized_workspaces.iter().any(|w| w == "public");
        return Some(DataWorkspaceScopeStatus {
            workspace_id: None,
            slug: active_slug,
            label,
            allow_public_workspace_read: allow_public,
            confined: false,
            authorized_workspaces,
        });
    }
    None
}

fn effective_origin_for_request(state: &WebAppState, is_secure: bool) -> String {
    if let Some(ref origin) = state.public_origin {
        return origin.serialized.clone();
    }
    let scheme = if is_secure { "https" } else { "http" };
    format!("{scheme}://{}", state.bound_addr)
}

async fn run_sessions_blocking<T, F>(sessions: &Arc<SessionStore>, op: F) -> Result<T, HttpApiError>
where
    T: Send + 'static,
    F: FnOnce(&SessionStore) -> T + Send + 'static,
{
    let sessions_owned = Arc::clone(sessions);
    tokio::task::spawn_blocking(move || op(&sessions_owned))
        .await
        .map_err(|_| HttpApiError::internal("Tâche de registre de sessions interrompue."))
}

async fn resolve_active_session(
    headers: &HeaderMap,
    peer: &PeerContext,
    state: &WebAppState,
) -> Result<Option<(String, SessionSnapshot)>, HttpApiError> {
    if is_local_none_off_loopback(headers, peer, state) {
        return Ok(None);
    }
    let cookie_name = session_cookie_name(peer.is_secure);
    let Some(raw_token) = extract_cookie(headers, cookie_name) else {
        return Ok(None);
    };
    let lookup_token = raw_token.clone();
    let Some(snapshot) = run_sessions_blocking(&state.sessions, move |s| {
        s.get_and_touch_checked(&lookup_token)
    })
    .await?
    .map_err(|_| {
        tracing::warn!(
            error_code = "SESSION_REGISTRY_UNAVAILABLE",
            client_ip = %peer.client_ip,
            "Registre partagé de sessions indisponible : accès refusé fail-closed"
        );
        HttpApiError::service_unavailable("Registre partagé de sessions indisponible.")
    })?
    else {
        return Ok(None);
    };
    if let AuthRuntime::TrustedProxy(ref tp) = state.auth {
        match tp.authenticate(peer) {
            Ok(current_actor) if current_actor == snapshot.actor_label => {}
            _ => {
                let revoke_token = raw_token.clone();
                if let Some(revoked) =
                    run_sessions_blocking(&state.sessions, move |s| s.revoke(&revoke_token)).await?
                {
                    state.core.cancel_session_streams(&revoked.session_id);
                }
                return Ok(None);
            }
        }
    }
    Ok(Some((raw_token, snapshot)))
}

async fn resolve_session_for_logout(
    headers: &HeaderMap,
    peer: &PeerContext,
    state: &WebAppState,
) -> Result<Option<(String, SessionSnapshot)>, HttpApiError> {
    if is_local_none_off_loopback(headers, peer, state) {
        return Ok(None);
    }
    let cookie_name = session_cookie_name(peer.is_secure);
    let Some(raw_token) = extract_cookie(headers, cookie_name) else {
        return Ok(None);
    };
    let lookup_token = raw_token.clone();
    let Some(snapshot) = run_sessions_blocking(&state.sessions, move |s| {
        match s.get_and_touch_checked(&lookup_token) {
            Ok(found) => found,
            Err(_) => {
                // Registre partagé temporairement indisponible (`ASTRA-144`) : autorise la
                // résolution locale/signée en lecture seule afin que `POST /api/v1/auth/logout`
                // puisse révoquer localement et journaliser l'obligation durable au lieu de 503.
                s.resolve_for_logout(&lookup_token)
            }
        }
    })
    .await?
    else {
        return Ok(None);
    };
    if let AuthRuntime::TrustedProxy(ref tp) = state.auth {
        match tp.authenticate(peer) {
            Ok(current_actor) if current_actor == snapshot.actor_label => {}
            _ => {
                let revoke_token = raw_token.clone();
                if let Some(revoked) =
                    run_sessions_blocking(&state.sessions, move |s| s.revoke(&revoke_token)).await?
                {
                    state.core.cancel_session_streams(&revoked.session_id);
                }
                return Ok(None);
            }
        }
    }
    Ok(Some((raw_token, snapshot)))
}

fn is_openrouter_free_only_env() -> bool {
    std::env::var("OPENROUTER_FREE_ONLY").is_ok_and(|raw| {
        matches!(
            raw.trim().to_ascii_lowercase().as_str(),
            "1" | "true" | "yes" | "on"
        )
    })
}

fn enforce_provider_profile_web_guards(
    state: &WebAppState,
    payload: &serde_json::Map<String, serde_json::Value>,
    actor_label: &str,
) -> Result<(), HttpApiError> {
    enforce_provider_profile_web_guards_with_flags(
        payload,
        actor_label,
        resolve_local_only_enforced(state, None),
        is_openrouter_free_only_env(),
    )
}

fn enforce_provider_profile_web_guards_with_flags(
    payload: &serde_json::Map<String, serde_json::Value>,
    actor_label: &str,
    local_only_enforced: bool,
    openrouter_free_only: bool,
) -> Result<(), HttpApiError> {
    let provider_kind = payload
        .get("provider_kind")
        .and_then(serde_json::Value::as_str)
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    let placement_class = payload
        .get("placement_class")
        .and_then(serde_json::Value::as_str)
        .map(|s| s.trim().to_ascii_lowercase());
    let endpoint = payload
        .get("endpoint")
        .and_then(serde_json::Value::as_str)
        .unwrap_or("")
        .trim();
    let model = payload
        .get("model")
        .and_then(serde_json::Value::as_str)
        .unwrap_or("")
        .trim();

    let is_cloud_provider_kind = matches!(
        provider_kind.as_str(),
        "openai"
            | "anthropic"
            | "openrouter"
            | "google_gemini"
            | "google_vertex"
            | "azure_openai"
            | "bedrock"
            | "mistral"
            | "cohere"
            | "groq"
            | "together"
            | "xai"
            | "deepseek"
    );
    let require_loopback = placement_class.as_deref() == Some("local_loopback");
    let endpoint_forbidden_in_airgap =
        unleash_protocol::is_airgap_forbidden_provider_endpoint(endpoint, require_loopback);
    let is_external_cloud = placement_class.as_deref() == Some("external_cloud")
        || is_cloud_provider_kind
        || endpoint_forbidden_in_airgap;

    if local_only_enforced && is_external_cloud {
        tracing::warn!(
            error_code = "AIRGAP_EXTERNAL_CLOUD_FORBIDDEN",
            actor = %actor_label,
            provider_kind = %provider_kind,
            "SetProviderProfile cloud externe refusé en mode Airgap / local_only (AUD-P5-UNLEASH-001)"
        );
        return Err(HttpApiError::forbidden(
            "Mode Airgap / local_only actif : l'enregistrement d'un fournisseur Cloud externe est interdit.",
        ));
    }

    let endpoint_is_openrouter = Url::parse(endpoint)
        .ok()
        .and_then(|u| {
            u.host_str()
                .map(|h| h.trim().trim_end_matches('.').to_ascii_lowercase())
        })
        .is_some_and(|h| h == "openrouter.ai" || h.ends_with(".openrouter.ai"));
    if openrouter_free_only && (provider_kind == "openrouter" || endpoint_is_openrouter) {
        let is_free = !model.is_empty()
            && (model.ends_with(":free") || model.eq_ignore_ascii_case("openrouter/free"));
        if !is_free {
            tracing::warn!(
                error_code = "OPENROUTER_FREE_ONLY_VIOLATION",
                actor = %actor_label,
                model = %model,
                "SetProviderProfile OpenRouter non-:free refusé (OPENROUTER_FREE_ONLY=true, AUD-P5-UNLEASH-003)"
            );
            return Err(HttpApiError::forbidden(
                "Politique OPENROUTER_FREE_ONLY active : seuls les modèles OpenRouter `:free` (ou `openrouter/free`) sont autorisés.",
            ));
        }
    }
    Ok(())
}

fn verify_value_workspace_scope(
    value: &serde_json::Value,
    authorized_workspaces: &[String],
    actor_label: &str,
) -> Result<(), HttpApiError> {
    match value {
        serde_json::Value::Object(map) => {
            for (k, v) in map {
                if matches!(
                    k.as_str(),
                    "workspace" | "workspace_slug" | "data_workspace_slug"
                ) && let Some(raw) = v
                    .as_str()
                    .map(|s| s.trim().to_ascii_lowercase())
                    .filter(|s| !s.is_empty())
                    && !authorized_workspaces.iter().any(|ws| ws == &raw)
                {
                    tracing::warn!(
                        error_code = "WORKSPACE_SCOPE_FORBIDDEN",
                        actor = %actor_label,
                        payload_field = %k,
                        requested_workspace = %raw,
                        "Accès refusé : workspace dans le corps de requête hors périmètre OIDC (AUD-P5-UNLEASH-002)"
                    );
                    return Err(HttpApiError::forbidden(
                        "Accès refusé : workspace non autorisé pour votre session OIDC.",
                    ));
                }
                verify_value_workspace_scope(v, authorized_workspaces, actor_label)?;
            }
        }
        serde_json::Value::Array(items) => {
            for item in items {
                verify_value_workspace_scope(item, authorized_workspaces, actor_label)?;
            }
        }
        _ => {}
    }
    Ok(())
}

fn verify_payload_workspace_scope(
    payload: &serde_json::Map<String, serde_json::Value>,
    authorized_workspaces: &[String],
    actor_label: &str,
) -> Result<(), HttpApiError> {
    if authorized_workspaces.is_empty() {
        return Ok(());
    }
    for (k, v) in payload {
        if matches!(
            k.as_str(),
            "workspace" | "workspace_slug" | "data_workspace_slug"
        ) && let Some(raw) = v
            .as_str()
            .map(|s| s.trim().to_ascii_lowercase())
            .filter(|s| !s.is_empty())
            && !authorized_workspaces.iter().any(|ws| ws == &raw)
        {
            tracing::warn!(
                error_code = "WORKSPACE_SCOPE_FORBIDDEN",
                actor = %actor_label,
                payload_field = %k,
                requested_workspace = %raw,
                "Accès refusé : workspace dans le corps de requête hors périmètre OIDC (AUD-P5-UNLEASH-002)"
            );
            return Err(HttpApiError::forbidden(
                "Accès refusé : workspace non autorisé pour votre session OIDC.",
            ));
        }
        verify_value_workspace_scope(v, authorized_workspaces, actor_label)?;
    }
    Ok(())
}

fn verify_session_workspace_and_csrf(
    headers: &HeaderMap,
    query_workspace: Option<&str>,
    peer: &PeerContext,
    snapshot: &SessionSnapshot,
    confined_workspace_slug: Option<&str>,
    require_csrf: bool,
    require_workspace_when_scoped: bool,
) -> Result<Option<String>, HttpApiError> {
    let presented_ws = headers
        .get("x-unleash-workspace")
        .and_then(|v| v.to_str().ok())
        .or(query_workspace)
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| !s.is_empty());

    let mut active_workspace: Option<String> = None;

    if let Some(confined_slug) = confined_workspace_slug {
        let expected = confined_slug.trim().to_ascii_lowercase();
        if let Some(ref raw_ws) = presented_ws
            && raw_ws != &expected
        {
            tracing::warn!(
                error_code = "WORKSPACE_SCOPE_FORBIDDEN",
                actor = %snapshot.actor_label,
                expected_workspace = %expected,
                requested_workspace = %raw_ws,
                "Accès refusé : workspace demandé différent du workspace confiné AI-Guard (AUD-P5-UNLEASH-002)"
            );
            return Err(HttpApiError::forbidden(
                "Accès refusé : workspace non autorisé pour cet atelier confiné.",
            ));
        }
        if !expected.is_empty() {
            active_workspace = Some(expected);
        }
    }

    if active_workspace.is_none() && !snapshot.authorized_workspaces.is_empty() {
        match presented_ws {
            Some(raw_ws) => {
                let allowed = snapshot
                    .authorized_workspaces
                    .iter()
                    .any(|ws| ws == &raw_ws);
                if !allowed {
                    tracing::warn!(
                        error_code = "WORKSPACE_SCOPE_FORBIDDEN",
                        actor = %snapshot.actor_label,
                        requested_workspace = %raw_ws,
                        "Accès refusé : workspace OIDC non autorisé pour cette session"
                    );
                    return Err(HttpApiError::forbidden(
                        "Accès refusé : workspace non autorisé pour votre session OIDC.",
                    ));
                }
                active_workspace = Some(raw_ws);
            }
            None if require_workspace_when_scoped => {
                tracing::warn!(
                    error_code = "WORKSPACE_HEADER_REQUIRED",
                    actor = %snapshot.actor_label,
                    authorized_count = snapshot.authorized_workspaces.len(),
                    "Accès refusé : en-tête X-Unleash-Workspace obligatoire pour toute session scopée par workspace (AUD-P5-UNLEASH-002)"
                );
                return Err(HttpApiError::forbidden(
                    "En-tête X-Unleash-Workspace obligatoire pour une session scopée par workspace.",
                ));
            }
            None => {}
        }
    }
    if require_csrf {
        let Some(presented) = extract_csrf_header(headers) else {
            tracing::warn!(
                error_code = "CSRF_HEADER_MISSING",
                actor = %snapshot.actor_label,
                client_ip = %peer.client_ip,
                "En-tête X-Unleash-CSRF manquant"
            );
            return Err(HttpApiError::forbidden("En-tête X-Unleash-CSRF manquant."));
        };
        if !constant_time_eq_str(&presented, snapshot.csrf_token.as_str()) {
            tracing::warn!(
                error_code = "CSRF_TOKEN_INVALID",
                actor = %snapshot.actor_label,
                client_ip = %peer.client_ip,
                "Jeton X-Unleash-CSRF invalide"
            );
            return Err(HttpApiError::forbidden("Jeton X-Unleash-CSRF invalide."));
        }
    }
    Ok(active_workspace)
}

fn load_workspace_projects_from_file(path: &Path) -> HashMap<ProjectId, String> {
    let Ok(bytes) = std::fs::read(path) else {
        return HashMap::new();
    };
    let Ok(raw_map) = serde_json::from_slice::<HashMap<String, String>>(&bytes) else {
        return HashMap::new();
    };
    raw_map
        .into_iter()
        .filter_map(|(k, v)| {
            let pid = uuid::Uuid::parse_str(k.trim())
                .ok()
                .map(ProjectId::from_uuid)?;
            let slug = v.trim().to_ascii_lowercase();
            (!slug.is_empty()).then_some((pid, slug))
        })
        .collect()
}

fn persist_workspace_project_to_file(path: &Path, project_id: ProjectId, ws: &str) {
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let lock_path = path.with_extension("lock");
    let mut lock_opts = std::fs::OpenOptions::new();
    lock_opts.read(true).write(true).create(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt as _;
        lock_opts.mode(0o600);
    }
    let _lock_guard = lock_opts.open(&lock_path).ok().and_then(|file| {
        file.lock().ok()?;
        Some(file)
    });
    let mut merged = load_workspace_projects_from_file(path);
    merged.insert(project_id, ws.trim().to_ascii_lowercase());
    let serialized_map: HashMap<String, String> = merged
        .into_iter()
        .map(|(k, v)| (k.to_string(), v))
        .collect();
    let Ok(bytes) = serde_json::to_vec(&serialized_map) else {
        return;
    };
    let tmp_path = path.with_extension(format!("tmp.{}", uuid::Uuid::new_v4()));
    let mut opts = std::fs::OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt as _;
        opts.mode(0o600);
    }
    if let Ok(mut f) = opts.open(&tmp_path) {
        use std::io::Write as _;
        if f.write_all(&bytes).is_ok() && f.sync_all().is_ok() {
            drop(f);
            let _ = std::fs::rename(&tmp_path, path);
            return;
        }
        drop(f);
        let _ = std::fs::remove_file(&tmp_path);
    }
}

fn confined_default_workspace_owner(state: &WebAppState) -> Option<String> {
    match &state.auth {
        AuthRuntime::PersistentConfinedUi(proxy_auth) => {
            persistent_confined_workspace_key(proxy_auth.config())
        }
        _ => None,
    }
}

fn extract_workspace_owners_from_list_projects(
    value: &serde_json::Value,
    default_confined_owner: Option<&str>,
) -> (Vec<(ProjectId, String)>, bool) {
    let default_owner = default_confined_owner
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| !s.is_empty());
    let mut out = Vec::new();
    let mut has_untagged = false;
    let mut collect_slice = |items: &[serde_json::Value]| {
        for item in items {
            let Some(obj) = item.as_object() else {
                continue;
            };
            let Some(pid) = obj
                .get("project_id")
                .and_then(serde_json::Value::as_str)
                .and_then(|s| uuid::Uuid::parse_str(s.trim()).ok())
                .map(ProjectId::from_uuid)
            else {
                continue;
            };
            let ws_opt = obj
                .get("settings_json")
                .and_then(serde_json::Value::as_object)
                .and_then(|s| s.get("workspace_slug"))
                .and_then(serde_json::Value::as_str)
                .or_else(|| {
                    obj.get("workspace_slug")
                        .and_then(serde_json::Value::as_str)
                })
                .map(|s| s.trim().to_ascii_lowercase())
                .filter(|s| !s.is_empty());
            if let Some(ws) = ws_opt {
                out.push((pid, ws));
            } else if let Some(ref confined_ws) = default_owner {
                // Single-workspace `PersistentConfinedUi` pods auto-adopt `/workspace/work`
                // on boot before any user session attaches; bind that local PVC project to
                // the pod's pinned data-workspace scope while still enforcing explicit foreign tags.
                out.push((pid, confined_ws.clone()));
            } else {
                has_untagged = true;
            }
        }
    };
    match value {
        serde_json::Value::Array(items) => collect_slice(items),
        serde_json::Value::Object(map) => {
            for key in ["items", "projects"] {
                if let Some(serde_json::Value::Array(items)) = map.get(key) {
                    collect_slice(items);
                }
            }
        }
        _ => {}
    }
    (out, has_untagged)
}

fn merge_workspace_owners(
    state: &WebAppState,
    entries: impl IntoIterator<Item = (ProjectId, String)>,
) {
    let mut guard = state
        .workspace_projects
        .write()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    for (pid, ws) in entries {
        guard.insert(pid, ws);
    }
}

async fn sync_workspace_projects(state: &WebAppState, force_refresh: bool) {
    if !force_refresh && state.workspace_projects_hydrated.load(Ordering::Acquire) {
        return;
    }
    if let Some(path) = state.workspace_projects_file.clone()
        && let Ok(from_file) =
            tokio::task::spawn_blocking(move || load_workspace_projects_from_file(&path)).await
    {
        merge_workspace_owners(state, from_file);
    }
    let query_input = GuiQueryInput {
        project_id: None,
        payload: serde_json::Map::new(),
    };
    if let Ok(resp) = state
        .core
        .execute_query_as_operator(OperationName::ListProjects, query_input, None)
        .await
    {
        let confined_owner = confined_default_workspace_owner(state);
        let (owners, has_untagged) =
            extract_workspace_owners_from_list_projects(&resp.result, confined_owner.as_deref());
        merge_workspace_owners(state, owners);
        state
            .has_untagged_projects
            .store(has_untagged, Ordering::Release);
        state
            .workspace_projects_hydrated
            .store(true, Ordering::Release);
    }
}

/// Santé nœud et catalogues produit sans données tenant (`RBH-002`, `AUD-P5-UNLEASH-002`).
#[must_use]
const fn is_workspace_node_health_query(op: OperationName) -> bool {
    matches!(
        op,
        OperationName::GetDaemonStatus
            | OperationName::GetHealth
            | OperationName::GetClientCapabilities
            | OperationName::ListGuidedTemplates
    )
}

/// Catalogues / réglages d'instance historiquement traités comme globaux (`RBH-002`).
/// Ils exposent des données tenant dès qu'un même `unleashd` sert plusieurs entreprises.
#[must_use]
const fn is_instance_catalog_query(op: OperationName) -> bool {
    matches!(
        op,
        OperationName::InspectRecovery
            | OperationName::ReadGuardHealth
            | OperationName::ReadPolicySummary
            | OperationName::ReadSettings
            | OperationName::ListProviderProfiles
            | OperationName::GetProviderProfile
            | OperationName::ListConnectorAccounts
            | OperationName::GetConnectorAccount
            | OperationName::GetAccountConnection
            | OperationName::GetBackupManifest
    )
}

/// Requêtes d'instance sans prédicat projet/workspace côté store : un `project_id`
/// d'enveloppe ne les rend pas isolables (`AUD-P5-UNLEASH-002`).
#[must_use]
const fn is_unscopable_instance_query(op: OperationName) -> bool {
    matches!(
        op,
        OperationName::InspectRecovery
            | OperationName::ReadGuardHealth
            | OperationName::ReadPolicySummary
            | OperationName::ListConnectorAccounts
            | OperationName::GetConnectorAccount
            | OperationName::GetAccountConnection
            | OperationName::GetBackupManifest
    )
}

/// UI confinée d'atelier dédié : le store local appartient à un seul workspace.
#[must_use]
fn is_dedicated_confined_workspace(state: &WebAppState) -> bool {
    matches!(state.auth, AuthRuntime::PersistentConfinedUi(_))
}

/// Requêtes autorisées sans `project_id` sous session scopée par workspace.
#[must_use]
fn is_workspace_global_query(state: &WebAppState, op: OperationName) -> bool {
    is_workspace_node_health_query(op)
        || (is_dedicated_confined_workspace(state) && is_instance_catalog_query(op))
}

/// Autorise uniquement `GetProviderProfile(project_id: None)` pour un `profile_id` explicitement
/// listé dans `state.platform_shared_profile_ids` (profil plateforme sans secret Airgap).
#[must_use]
fn is_allowed_platform_shared_profile_get(
    state: &WebAppState,
    op: OperationName,
    input_project_id: Option<ProjectId>,
    payload: &serde_json::Map<String, serde_json::Value>,
) -> bool {
    if op != OperationName::GetProviderProfile
        || input_project_id.is_some()
        || state.platform_shared_profile_ids.is_empty()
    {
        return false;
    }
    payload
        .get("profile_id")
        .and_then(serde_json::Value::as_str)
        .and_then(|raw| uuid::Uuid::parse_str(raw.trim()).ok())
        .is_some_and(|pid| state.platform_shared_profile_ids.contains(&pid))
}

/// Contrôle défense en profondeur sur la réponse `GetProviderProfile(project_id: None)` :
/// le `profile_id` retourné doit appartenir à `state.platform_shared_profile_ids`.
#[must_use]
fn is_allowed_platform_shared_profile_response(
    state: &WebAppState,
    op: OperationName,
    scoped_project_id: Option<ProjectId>,
    result: &serde_json::Value,
) -> bool {
    if op != OperationName::GetProviderProfile
        || scoped_project_id.is_some()
        || state.platform_shared_profile_ids.is_empty()
    {
        return false;
    }
    result
        .get("profile_id")
        .and_then(serde_json::Value::as_str)
        .and_then(|raw| uuid::Uuid::parse_str(raw.trim()).ok())
        .is_some_and(|pid| state.platform_shared_profile_ids.contains(&pid))
}

/// Requêtes de registre mixtes (entrées globales/utilisateur/builtin + entrées scopées projet/dépôt)
/// filtrées par [`WorkspaceSseScope::filter_mixed_scope_value`] (`RBH-002` BLOCKER-1).
#[must_use]
const fn is_workspace_mixed_scope_query(op: OperationName) -> bool {
    matches!(
        op,
        OperationName::GetSecretReferenceStatus
            | OperationName::SearchRoles
            | OperationName::SearchSkills
            | OperationName::GetRoleVersion
            | OperationName::GetRoleDraft
            | OperationName::GetSkillVersion
            | OperationName::GetSkillDraft
    )
}

/// Requêtes multi-projets / listes légitimement appelables avec `project_id: None` sous
/// session scopée par workspace, filtrées en mode fail-closed élément par élément (`RBH-002`).
/// Toute requête de détail/lecture hors globales, mixtes et hors cette liste exige un `project_id`
/// appartenant au workspace actif (`403` fail-closed avant dispatch daemon).
#[must_use]
const fn is_workspace_multi_project_query(op: OperationName) -> bool {
    matches!(
        op,
        OperationName::ListProjects
            | OperationName::GetOverview
            | OperationName::GetStateSnapshot
            | OperationName::GetActivitySnapshot
            | OperationName::ListMissions
            | OperationName::ListAgents
            | OperationName::ListGoals
            | OperationName::ListDecisions
            | OperationName::ListAlerts
            | OperationName::ListConversations
            | OperationName::SearchConversations
            | OperationName::SearchEvents
            | OperationName::ListDependencies
            | OperationName::ListWorkspaces
            | OperationName::ListWorkflows
            | OperationName::ListRuns
            | OperationName::ListReports
            | OperationName::SearchKnowledge
            | OperationName::SearchAutomations
            | OperationName::ListInvocations
            | OperationName::ListProcesses
            | OperationName::DiscoverTerminals
            | OperationName::ListWorktrees
            | OperationName::ListAssignments
            | OperationName::ListVersionUsages
    )
}

/// Commandes système globales légitimes sans `project_id` (RBH-002).
///
/// En multi-tenant, seule `CreateProject` est autorisée ; les commandes d'administration
/// d'instance (`is_instance_admin_command`) restent réservées aux ateliers dédiés
/// (`PersistentConfinedUi`) ou aux sessions non scopées.
#[must_use]
fn is_workspace_global_command(state: &WebAppState, op: OperationName) -> bool {
    matches!(op, OperationName::CreateProject)
        || (is_dedicated_confined_workspace(state) && is_instance_admin_command(op))
}

/// Commandes qui mutent le ledger, la politique ou le processus partagés par
/// tous les workspaces d'un même nœud `unleashd`.
#[must_use]
const fn is_instance_admin_command(op: OperationName) -> bool {
    matches!(
        op,
        OperationName::SetSettings
            | OperationName::SetPolicy
            | OperationName::SetProviderProfile
            | OperationName::TestProviderProfile
            | OperationName::BeginSecretImport
            | OperationName::SetSecretReference
            | OperationName::RevokeSecretReference
            | OperationName::ConnectAccount
            | OperationName::CancelAccountConnection
            | OperationName::DisconnectAccount
            | OperationName::TestConnectorAccount
            | OperationName::ConfigureGuard
            | OperationName::SuspendSubject
            | OperationName::ResumeSubject
            | OperationName::RevokeSubject
            | OperationName::RequestBackup
            | OperationName::ValidateBackup
            | OperationName::RestoreBackup
            | OperationName::PurgeHistory
            | OperationName::RebuildIndex
            | OperationName::StopDaemon
    )
}

/// Autorise `SetSettings` uniquement lorsqu'il cible strictement un projet
/// (`scope_kind="project"`, `scope_id == pid`, `aggregate_id == pid`) — l'appartenance
/// de `pid` au workspace actif est ensuite contrôlée par `verify_command_workspace_access`.
#[must_use]
fn is_project_scoped_set_settings(op: OperationName, input: &GuiCommandInput) -> bool {
    if op != OperationName::SetSettings {
        return false;
    }
    let Some(pid) = input.project_id else {
        return false;
    };
    if input.aggregate_id != pid.as_uuid() {
        return false;
    }
    let scope_kind_ok = input
        .payload
        .get("scope_kind")
        .and_then(serde_json::Value::as_str)
        .is_some_and(|s| s.trim().eq_ignore_ascii_case("project"));
    let scope_id_ok = input
        .payload
        .get("scope_id")
        .and_then(serde_json::Value::as_str)
        .and_then(|s| uuid::Uuid::parse_str(s.trim()).ok())
        .is_some_and(|id| id == pid.as_uuid());
    scope_kind_ok && scope_id_ok
}

fn extract_payload_scoped_project_ids(
    payload: &serde_json::Map<String, serde_json::Value>,
) -> Vec<ProjectId> {
    ["project_id", "scope_id", "scope_owner_key"]
        .into_iter()
        .filter_map(|key| {
            payload
                .get(key)
                .and_then(serde_json::Value::as_str)
                .and_then(|raw| uuid::Uuid::parse_str(raw.trim()).ok())
                .map(ProjectId::from_uuid)
        })
        .collect()
}

fn verify_project_workspace_access(
    state: &WebAppState,
    active_workspace: &str,
    project_id: Option<ProjectId>,
    payload: &serde_json::Map<String, serde_json::Value>,
    actor_label: &str,
    is_create_project: bool,
    create_target_project: Option<ProjectId>,
) -> Result<(), HttpApiError> {
    let guard = state
        .workspace_projects
        .read()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    if is_create_project {
        if let Some(target_pid) = create_target_project
            && let Some(owner) = guard.get(&target_pid)
            && owner != active_workspace
        {
            tracing::warn!(
                error_code = "WORKSPACE_SCOPE_FORBIDDEN",
                actor = %actor_label,
                active_workspace = %active_workspace,
                project_id = %target_pid,
                "CreateProject refusé : project_id déjà rattaché à un autre workspace (AUD-P5-UNLEASH-002)"
            );
            return Err(HttpApiError::forbidden(
                "Accès refusé : ce projet appartient à un autre workspace.",
            ));
        }
        return Ok(());
    }
    let payload_scoped_pids = extract_payload_scoped_project_ids(payload);
    let scope_kind = payload
        .get("scope_kind")
        .and_then(serde_json::Value::as_str)
        .map(|s| s.trim().to_ascii_lowercase());
    if matches!(scope_kind.as_deref(), Some("project" | "repository")) {
        let has_owned = project_id
            .into_iter()
            .chain(payload_scoped_pids.iter().copied())
            .any(|pid| {
                guard
                    .get(&pid)
                    .is_some_and(|owner| owner == active_workspace)
            });
        if !has_owned {
            tracing::warn!(
                error_code = "WORKSPACE_SCOPE_FORBIDDEN",
                actor = %actor_label,
                active_workspace = %active_workspace,
                scope_kind = ?scope_kind,
                "Accès refusé : portée project/repository sans projet rattaché au workspace actif (RBH-002)"
            );
            return Err(HttpApiError::forbidden(
                "Accès refusé : portée projet/dépôt hors du périmètre de votre workspace actif.",
            ));
        }
    }
    for pid in project_id.into_iter().chain(payload_scoped_pids) {
        let allowed = guard
            .get(&pid)
            .is_some_and(|owner| owner == active_workspace);
        if !allowed {
            tracing::warn!(
                error_code = "WORKSPACE_SCOPE_FORBIDDEN",
                actor = %actor_label,
                active_workspace = %active_workspace,
                project_id = %pid,
                "Accès refusé : projet hors du workspace actif de la session (AUD-P5-UNLEASH-002)"
            );
            return Err(HttpApiError::forbidden(
                "Accès refusé : projet hors du périmètre de votre workspace actif.",
            ));
        }
    }
    Ok(())
}

fn verify_command_workspace_access(
    state: &WebAppState,
    active_workspace: &str,
    op: OperationName,
    project_id: Option<ProjectId>,
    aggregate_id: uuid::Uuid,
    payload: &serde_json::Map<String, serde_json::Value>,
    actor_label: &str,
) -> Result<(), HttpApiError> {
    let create_target_project = (op == OperationName::CreateProject)
        .then(|| project_id.unwrap_or_else(|| ProjectId::from_uuid(aggregate_id)));
    verify_project_workspace_access(
        state,
        active_workspace,
        project_id,
        payload,
        actor_label,
        op == OperationName::CreateProject,
        create_target_project,
    )?;
    if op == OperationName::CreateProject {
        return Ok(());
    }
    let agg_as_project = ProjectId::from_uuid(aggregate_id);
    let guard = state
        .workspace_projects
        .read()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    if let Some(owner) = guard.get(&agg_as_project)
        && owner != active_workspace
    {
        tracing::warn!(
            error_code = "WORKSPACE_SCOPE_FORBIDDEN",
            actor = %actor_label,
            operation = op.as_str(),
            active_workspace = %active_workspace,
            aggregate_id = %aggregate_id,
            "Commande refusée : aggregate_id appartient à un projet d'un autre workspace (RBH-002)"
        );
        return Err(HttpApiError::forbidden(
            "Accès refusé : ressource cible hors du périmètre de votre workspace actif.",
        ));
    }
    let has_explicit_project = project_id.is_some();
    if !has_explicit_project && !is_workspace_global_command(state, op) {
        let aggregate_owned = guard
            .get(&agg_as_project)
            .is_some_and(|owner| owner == active_workspace);
        if !aggregate_owned {
            tracing::warn!(
                error_code = "WORKSPACE_SCOPE_FORBIDDEN",
                actor = %actor_label,
                operation = op.as_str(),
                active_workspace = %active_workspace,
                aggregate_id = %aggregate_id,
                "Commande scopée projet sans project_id refusée en mode fail-closed (RBH-002)"
            );
            return Err(HttpApiError::forbidden(
                "Accès refusé : project_id appartenant à votre workspace actif obligatoire pour cette commande.",
            ));
        }
    }
    Ok(())
}

async fn require_authenticated_session(
    headers: &HeaderMap,
    verified_aiguard: Option<&crate::auth::aiguard_proxy::VerifiedAiGuardIdentity>,
    peer: &PeerContext,
    state: &WebAppState,
    require_csrf: bool,
) -> Result<(String, SessionSnapshot, Option<String>), HttpApiError> {
    require_authenticated_session_with_workspace(
        headers,
        verified_aiguard,
        None,
        peer,
        state,
        require_csrf,
        true,
    )
    .await
}

async fn require_authenticated_session_with_workspace(
    headers: &HeaderMap,
    verified_aiguard: Option<&crate::auth::aiguard_proxy::VerifiedAiGuardIdentity>,
    query_workspace: Option<&str>,
    peer: &PeerContext,
    state: &WebAppState,
    require_csrf: bool,
    require_workspace_when_scoped: bool,
) -> Result<(String, SessionSnapshot, Option<String>), HttpApiError> {
    let (raw_token, snapshot, confined_slug) =
        if let AuthRuntime::PersistentConfinedUi(proxy_auth) = &state.auth {
            let verified = verified_aiguard.cloned().ok_or_else(|| {
                HttpApiError::unauthorized("Identité cryptographique AI-Guard non vérifiée.")
            })?;
            let confined_slug = persistent_confined_workspace_key(proxy_auth.config());
            let authorized_workspaces = confined_slug.iter().cloned().collect();
            (
                String::new(),
                SessionSnapshot {
                    session_id: verified.session_id,
                    actor_label: verified.actor_label,
                    display_name: verified.display_name,
                    read_only: false,
                    csrf_token: verified.csrf_token,
                    authorized_workspaces,
                },
                confined_slug,
            )
        } else {
            let (tok, snap) = resolve_active_session(headers, peer, state)
                .await?
                .ok_or_else(|| HttpApiError::unauthorized("Authentification requise."))?;
            (tok, snap, None)
        };
    let active_ws = verify_session_workspace_and_csrf(
        headers,
        query_workspace,
        peer,
        &snapshot,
        confined_slug.as_deref(),
        require_csrf,
        require_workspace_when_scoped,
    )?;
    Ok((raw_token, snapshot, active_ws))
}

async fn require_authenticated_session_for_logout(
    headers: &HeaderMap,
    verified_aiguard: Option<&crate::auth::aiguard_proxy::VerifiedAiGuardIdentity>,
    peer: &PeerContext,
    state: &WebAppState,
    require_csrf: bool,
) -> Result<(String, SessionSnapshot), HttpApiError> {
    let (raw_token, snapshot, confined_slug) =
        if let AuthRuntime::PersistentConfinedUi(proxy_auth) = &state.auth {
            let verified = verified_aiguard.cloned().ok_or_else(|| {
                HttpApiError::unauthorized("Identité cryptographique AI-Guard non vérifiée.")
            })?;
            let confined_slug = persistent_confined_workspace_key(proxy_auth.config());
            let authorized_workspaces = confined_slug.iter().cloned().collect();
            (
                String::new(),
                SessionSnapshot {
                    session_id: verified.session_id,
                    actor_label: verified.actor_label,
                    display_name: verified.display_name,
                    read_only: false,
                    csrf_token: verified.csrf_token,
                    authorized_workspaces,
                },
                confined_slug,
            )
        } else {
            let (tok, snap) = resolve_session_for_logout(headers, peer, state)
                .await?
                .ok_or_else(|| HttpApiError::unauthorized("Authentification requise."))?;
            (tok, snap, None)
        };
    let _ = verify_session_workspace_and_csrf(
        headers,
        None,
        peer,
        &snapshot,
        confined_slug.as_deref(),
        require_csrf,
        false,
    )?;
    Ok((raw_token, snapshot))
}

#[expect(
    clippy::too_many_lines,
    reason = "Gestion complète des 6 modes d'authentification sur /api/v1/auth/status"
)]
async fn handle_auth_status(
    headers: &HeaderMap,
    verified_aiguard: Option<&crate::auth::aiguard_proxy::VerifiedAiGuardIdentity>,
    peer: &PeerContext,
    state: &WebAppState,
) -> Response<BoxBody<Bytes, std::io::Error>> {
    if matches!(state.auth, AuthRuntime::PersistentConfinedUi(_)) {
        return match verified_aiguard {
            Some(verified) => {
                let storage_used = measure_workspace_storage_used_bytes(state).await;
                let status = build_auth_status_with_storage(
                    state,
                    true,
                    Some(verified.actor_label.clone()),
                    verified.display_name.clone(),
                    false,
                    Some(verified.csrf_token.as_str().to_owned()),
                    Vec::new(),
                    None,
                    storage_used,
                );
                build_json_response(StatusCode::OK, &status, peer.is_secure, &[], false)
            }
            None => build_error_response(
                &HttpApiError::unauthorized("Identité cryptographique AI-Guard non vérifiée."),
                peer.is_secure,
            ),
        };
    }

    match resolve_active_session(headers, peer, state).await {
        Ok(Some((_, session))) => {
            let requested_ws = headers
                .get("x-unleash-workspace")
                .and_then(|v| v.to_str().ok());
            let storage_used = measure_workspace_storage_used_bytes(state).await;
            let status = build_auth_status_with_storage(
                state,
                true,
                Some(session.actor_label),
                session.display_name,
                session.read_only,
                Some(session.csrf_token.as_str().to_owned()),
                session.authorized_workspaces,
                requested_ws,
                storage_used,
            );
            return build_json_response(StatusCode::OK, &status, peer.is_secure, &[], false);
        }
        Ok(None) => {}
        Err(err) => return build_error_response(&err, peer.is_secure),
    }

    match &state.auth {
        AuthRuntime::None {
            unauthenticated_remote,
            launch_token_sha256,
        } => {
            if let Some(expected) = launch_token_sha256
                && !presented_launch_token_matches(headers, expected)
            {
                let status = build_auth_status(state, false, None, None, None);
                return build_json_response(StatusCode::OK, &status, peer.is_secure, &[], false);
            }
            let actor = if *unauthenticated_remote {
                "remote:none"
            } else {
                "local:none"
            };
            issue_auto_session_status(state, peer, actor, None).await
        }
        AuthRuntime::TrustedProxy(tp) => match tp.authenticate(peer) {
            Ok(actor) => {
                let display_name = peer
                    .trusted_proxy_user
                    .as_deref()
                    .and_then(sanitize_human_display_name);
                let response = issue_auto_session_status(state, peer, &actor, display_name).await;
                if response.status() == StatusCode::OK {
                    tracing::info!(
                        actor = %actor,
                        auth_mode = "trusted_proxy",
                        client_ip = %peer.client_ip,
                        "Session web créée via trusted_proxy"
                    );
                }
                response
            }
            Err(reason) => {
                tracing::warn!(
                    error_code = "TRUSTED_PROXY_UNAUTHENTICATED",
                    client_ip = %peer.client_ip,
                    reason,
                    "Accès trusted_proxy non authentifié"
                );
                let status = build_auth_status(state, false, None, None, None);
                build_json_response(StatusCode::OK, &status, peer.is_secure, &[], false)
            }
        },
        AuthRuntime::Password(_) | AuthRuntime::OneTimeCode(_) => {
            issue_preauth_csrf_status(headers, peer, state)
        }
        AuthRuntime::Oidc(_) | AuthRuntime::PersistentConfinedUi(_) => {
            let status = build_auth_status(state, false, None, None, None);
            build_json_response(StatusCode::OK, &status, peer.is_secure, &[], false)
        }
    }
}

async fn issue_auto_session_status(
    state: &WebAppState,
    peer: &PeerContext,
    actor: &str,
    display_name: Option<String>,
) -> Response<BoxBody<Bytes, std::io::Error>> {
    if let Err(retry_after) = state.auto_session_limiter.check_and_record(peer.client_ip) {
        tracing::warn!(
            error_code = "SESSION_RATE_LIMITED",
            client_ip = %peer.client_ip,
            retry_after_secs = retry_after,
            "Création d'auto-sessions sans cookie limitée par IP (anti-churn)"
        );
        return build_error_response(
            &HttpApiError::too_many_requests(
                "Trop de créations de sessions sans cookie depuis cette adresse IP.",
                retry_after,
            ),
            peer.is_secure,
        );
    }
    let actor_owned = actor.to_owned();
    match run_sessions_blocking(&state.sessions, move |s| {
        s.create_or_rotate_with_display_name(None, actor_owned, display_name, None)
    })
    .await
    {
        Ok(Ok(outcome)) => {
            cancel_session_outcome_streams(state, &outcome);
            let created = outcome.created;
            let cookie = format_session_set_cookie(
                created.cookie_token.as_str(),
                peer.is_secure,
                state.sessions.ttl_secs(),
            );
            let storage_used = measure_workspace_storage_used_bytes(state).await;
            let status = build_auth_status_with_storage(
                state,
                true,
                Some(created.snapshot.actor_label),
                created.snapshot.display_name,
                false,
                Some(created.snapshot.csrf_token.as_str().to_owned()),
                Vec::new(),
                None,
                storage_used,
            );
            build_json_response(StatusCode::OK, &status, peer.is_secure, &[cookie], false)
        }
        Ok(Err(_)) | Err(_) => build_error_response(
            &HttpApiError::internal("Création de session impossible."),
            peer.is_secure,
        ),
    }
}

fn cancel_session_outcome_streams(
    state: &WebAppState,
    outcome: &crate::session::SessionCreateOutcome,
) {
    if let Some(ref old_sid) = outcome.replaced_session_id {
        state.core.cancel_session_streams(old_sid);
    }
    if let Some(ref evicted_sid) = outcome.evicted_session_id {
        state.core.cancel_session_streams(evicted_sid);
    }
}

fn is_valid_preauth_csrf_token(token: &str) -> bool {
    (32..=128).contains(&token.len())
        && token
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

fn issue_preauth_csrf_status(
    headers: &HeaderMap,
    peer: &PeerContext,
    state: &WebAppState,
) -> Response<BoxBody<Bytes, std::io::Error>> {
    let preauth_name = preauth_csrf_cookie_name(peer.is_secure);
    if let Some(existing) = extract_cookie(headers, preauth_name)
        && is_valid_preauth_csrf_token(&existing)
    {
        let status = build_auth_status(state, false, None, None, Some(existing));
        return build_json_response(StatusCode::OK, &status, peer.is_secure, &[], false);
    }
    if let Ok(token) = generate_random_token_256() {
        let cookie = format_preauth_csrf_cookie(token.as_str(), peer.is_secure);
        let status = build_auth_status(state, false, None, None, Some(token.as_str().to_owned()));
        build_json_response(StatusCode::OK, &status, peer.is_secure, &[cookie], false)
    } else {
        let status = build_auth_status(state, false, None, None, None);
        build_json_response(StatusCode::OK, &status, peer.is_secure, &[], false)
    }
}

async fn handle_auth_login(
    req: WebRequest,
    peer: &PeerContext,
    state: &WebAppState,
) -> Response<BoxBody<Bytes, std::io::Error>> {
    if let Err(err) = validate_login_request_headers(req.headers(), peer) {
        return build_error_response(&err, peer.is_secure);
    }
    let previous_session_cookie =
        extract_cookie(req.headers(), session_cookie_name(peer.is_secure));

    let body_bytes =
        match read_bounded_body(req, MAX_AUTH_BODY_BYTES, state.body_read_timeout).await {
            Ok(b) => Zeroizing::new(b),
            Err(err) => return build_error_response(&err, peer.is_secure),
        };
    let payload: WebLoginPayload = match serde_json::from_slice(&body_bytes) {
        Ok(p) => p,
        Err(_) => {
            return build_error_response(
                &HttpApiError::bad_request("Charge utile JSON de connexion invalide."),
                peer.is_secure,
            );
        }
    };
    drop(body_bytes);

    match (&state.auth, payload) {
        (AuthRuntime::Password(pw_auth), WebLoginPayload::Password(creds)) => {
            handle_password_login(
                pw_auth,
                creds,
                previous_session_cookie.as_deref(),
                peer,
                state,
            )
            .await
        }
        (AuthRuntime::OneTimeCode(otp_auth), WebLoginPayload::OneTimeCode(otp_in)) => {
            handle_otp_login(
                otp_auth,
                otp_in,
                previous_session_cookie.as_deref(),
                peer,
                state,
            )
            .await
        }
        _ => build_error_response(
            &HttpApiError::bad_request(
                "Type de connexion incompatible avec le mode d'authentification configuré.",
            ),
            peer.is_secure,
        ),
    }
}

fn validate_login_request_headers(
    headers: &HeaderMap,
    peer: &PeerContext,
) -> Result<(), HttpApiError> {
    let content_type_ok = headers
        .get(CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|ct| {
            ct.split(';')
                .next()
                .is_some_and(|mime| mime.trim().eq_ignore_ascii_case("application/json"))
        });
    if !content_type_ok {
        return Err(HttpApiError::bad_request(
            "Content-Type: application/json requis.",
        ));
    }
    if let Some(preauth_cookie) = extract_cookie(headers, preauth_csrf_cookie_name(peer.is_secure))
    {
        let presented = extract_csrf_header(headers);
        let valid = presented
            .as_deref()
            .is_some_and(|hdr| constant_time_eq_str(hdr, &preauth_cookie));
        if !valid {
            tracing::warn!(
                error_code = "CSRF_PREAUTH_INVALID",
                client_ip = %peer.client_ip,
                "Requête login rejetée : X-Unleash-CSRF pré-auth absent ou invalide"
            );
            return Err(HttpApiError::forbidden(
                "Jeton X-Unleash-CSRF pré-authentification invalide.",
            ));
        }
    }
    Ok(())
}

async fn handle_password_login(
    pw_auth: &crate::auth::password::PasswordAuthenticator,
    creds: crate::auth::PasswordLoginPayload,
    previous_session_cookie: Option<&str>,
    peer: &PeerContext,
    state: &WebAppState,
) -> Response<BoxBody<Bytes, std::io::Error>> {
    let account_key = format!("password:{}", creds.username.trim());
    if let Err(retry_after) = state.rate_limiter.check(peer.client_ip, &account_key) {
        tracing::warn!(
            error_code = "AUTH_RATE_LIMITED",
            client_ip = %peer.client_ip,
            auth_mode = "password",
            retry_after_secs = retry_after,
            "Tentative de connexion bloquée par rate-limiting"
        );
        return build_error_response(
            &HttpApiError::too_many_requests(
                "Trop de tentatives de connexion échouées. Réessayez ultérieurement.",
                retry_after,
            ),
            peer.is_secure,
        );
    }
    let human_username = sanitize_human_display_name(&creds.username);
    match pw_auth
        .verify(creds.username, creds.password.into_zeroizing())
        .await
    {
        Ok(Some(actor_label)) => {
            state
                .rate_limiter
                .record_success(peer.client_ip, &account_key);
            finish_interactive_login(
                state,
                peer,
                previous_session_cookie,
                &actor_label,
                human_username,
            )
            .await
        }
        Ok(None) => {
            let locked = state
                .rate_limiter
                .record_failure(peer.client_ip, &account_key);
            tracing::warn!(
                error_code = "AUTH_PASSWORD_FAILED",
                client_ip = %peer.client_ip,
                auth_mode = "password",
                locked_secs = ?locked,
                "Échec d'authentification par mot de passe"
            );
            let err = match locked {
                Some(secs) => HttpApiError::too_many_requests(
                    "Trop de tentatives de connexion échouées. Compte temporairement verrouillé.",
                    secs,
                ),
                None => HttpApiError::unauthorized("Identifiants invalides."),
            };
            build_error_response(&err, peer.is_secure)
        }
        Err(WebError::RateLimited(_)) => build_error_response(
            &HttpApiError::too_many_requests(
                "Trop de vérifications d'authentification simultanées. Réessayez ultérieurement.",
                2,
            ),
            peer.is_secure,
        ),
        Err(_) => build_error_response(
            &HttpApiError::internal("Erreur interne de vérification d'authentification."),
            peer.is_secure,
        ),
    }
}

async fn handle_otp_login(
    otp_auth: &crate::auth::otp::OtpAuthenticator,
    otp_in: crate::auth::OtpLoginPayload,
    previous_session_cookie: Option<&str>,
    peer: &PeerContext,
    state: &WebAppState,
) -> Response<BoxBody<Bytes, std::io::Error>> {
    let account_key = "otp:global";
    if let Err(retry_after) = state.rate_limiter.check(peer.client_ip, account_key) {
        tracing::warn!(
            error_code = "AUTH_RATE_LIMITED",
            client_ip = %peer.client_ip,
            auth_mode = "one_time_code",
            retry_after_secs = retry_after,
            "Tentative OTP bloquée par rate-limiting"
        );
        return build_error_response(
            &HttpApiError::too_many_requests(
                "Trop de tentatives de code unique. Réessayez ultérieurement.",
                retry_after,
            ),
            peer.is_secure,
        );
    }
    let candidate = otp_in.code.into_zeroizing();
    let res = otp_auth.verify_and_consume(candidate.as_str());
    drop(candidate);
    match res {
        Ok(actor_label) => {
            state
                .rate_limiter
                .record_success(peer.client_ip, account_key);
            finish_interactive_login(state, peer, previous_session_cookie, &actor_label, None).await
        }
        Err(reason) => {
            let locked = state
                .rate_limiter
                .record_failure(peer.client_ip, account_key);
            tracing::warn!(
                error_code = "AUTH_OTP_FAILED",
                client_ip = %peer.client_ip,
                auth_mode = "one_time_code",
                reason = ?reason,
                locked_secs = ?locked,
                "Échec d'authentification par code unique"
            );
            let err = match locked {
                Some(secs) => HttpApiError::too_many_requests(
                    "Trop de tentatives de code unique. Verrouillage temporaire actif.",
                    secs,
                ),
                None => {
                    HttpApiError::unauthorized("Code unique invalide, expiré ou déjà consommé.")
                }
            };
            build_error_response(&err, peer.is_secure)
        }
    }
}

async fn finish_interactive_login(
    state: &WebAppState,
    peer: &PeerContext,
    previous_cookie: Option<&str>,
    actor_label: &str,
    display_name: Option<String>,
) -> Response<BoxBody<Bytes, std::io::Error>> {
    let prev_owned = previous_cookie.map(str::to_owned);
    let actor_owned = actor_label.to_owned();
    match run_sessions_blocking(&state.sessions, move |s| {
        s.create_or_rotate_with_display_name(prev_owned.as_deref(), actor_owned, display_name, None)
    })
    .await
    {
        Ok(Ok(outcome)) => {
            cancel_session_outcome_streams(state, &outcome);
            let created = outcome.created;
            tracing::info!(
                actor = %actor_label,
                auth_mode = %state.auth.mode(),
                client_ip = %peer.client_ip,
                "Authentification web réussie"
            );
            let cookies = vec![
                format_session_set_cookie(
                    created.cookie_token.as_str(),
                    peer.is_secure,
                    state.sessions.ttl_secs(),
                ),
                format_clear_preauth_csrf_cookie(peer.is_secure),
            ];
            let storage_used = measure_workspace_storage_used_bytes(state).await;
            let status = build_auth_status_with_storage(
                state,
                true,
                Some(created.snapshot.actor_label),
                created.snapshot.display_name,
                false,
                Some(created.snapshot.csrf_token.as_str().to_owned()),
                Vec::new(),
                None,
                storage_used,
            );
            build_json_response(StatusCode::OK, &status, peer.is_secure, &cookies, false)
        }
        Ok(Err(_)) | Err(_) => build_error_response(
            &HttpApiError::internal("Impossible de créer la session authentifiée."),
            peer.is_secure,
        ),
    }
}

async fn handle_oidc_login(
    query: Option<&str>,
    peer: &PeerContext,
    state: &WebAppState,
) -> Response<BoxBody<Bytes, std::io::Error>> {
    let AuthRuntime::Oidc(ref oidc) = state.auth else {
        return build_error_response(
            &HttpApiError::not_found("Le profil OIDC n'est pas actif sur cette instance."),
            peer.is_secure,
        );
    };
    let options = match crate::auth::oidc::parse_oidc_login_query(query) {
        Ok(opts) => opts,
        Err(err) => {
            tracing::warn!(
                error_code = "OIDC_INVALID_RETURN_TO",
                client_ip = %peer.client_ip,
                "Paramètre return_to OIDC invalide refusé (anti Open-Redirect)"
            );
            return build_error_response(&err, peer.is_secure);
        }
    };
    if let Err(retry_after) = state.oidc_login_limiter.check_and_record(peer.client_ip) {
        tracing::warn!(
            error_code = "OIDC_START_RATE_LIMITED",
            client_ip = %peer.client_ip,
            retry_after_secs = retry_after,
            "Démarrage OIDC limité par IP (anti-DoS)"
        );
        return build_error_response(
            &HttpApiError::too_many_requests(
                "Trop de démarrages OIDC depuis cette adresse IP. Réessayez ultérieurement.",
                retry_after,
            ),
            peer.is_secure,
        );
    }
    let callback_origin = effective_origin_for_request(state, peer.is_secure);
    match oidc.begin_login(&callback_origin, options).await {
        Ok(redirect) => {
            let tx_cookie = format_oidc_tx_cookie(
                redirect.binding_cookie_value.as_str(),
                peer.is_secure,
                redirect.max_age_secs,
            );
            build_redirect_response(&redirect.authorization_url, peer.is_secure, &[tx_cookie])
        }
        Err(err) => build_error_response(&err, peer.is_secure),
    }
}

async fn handle_oidc_callback(
    query: Option<&str>,
    headers: &HeaderMap,
    peer: &PeerContext,
    state: &WebAppState,
) -> Response<BoxBody<Bytes, std::io::Error>> {
    let AuthRuntime::Oidc(ref oidc) = state.auth else {
        return build_error_response(
            &HttpApiError::not_found("Le profil OIDC n'est pas actif sur cette instance."),
            peer.is_secure,
        );
    };

    let binding_cookie = extract_cookie(headers, oidc_tx_cookie_name(peer.is_secure));
    let clear_tx_cookie = format_clear_oidc_tx_cookie(peer.is_secure);
    let previous_session_cookie = extract_cookie(headers, session_cookie_name(peer.is_secure));

    match oidc
        .complete_callback(query, binding_cookie.as_deref())
        .await
    {
        Ok(crate::auth::oidc::OidcCallbackOutcome::SilentSsoRequired { redirect_to }) => {
            let target = with_configured_base_path(state.base_path.as_deref(), &redirect_to);
            build_redirect_response(&target, peer.is_secure, &[clear_tx_cookie])
        }
        Ok(crate::auth::oidc::OidcCallbackOutcome::Authenticated(user)) => {
            let actor_label_for_log = user.actor_label.clone();
            let read_only_for_log = user.read_only;
            let redirect_target =
                with_configured_base_path(state.base_path.as_deref(), &user.return_to);
            let prev_owned = previous_session_cookie.clone();
            match run_sessions_blocking(&state.sessions, move |s| {
                s.create_or_rotate_with_access_and_workspaces(
                    prev_owned.as_deref(),
                    user.actor_label,
                    user.display_name,
                    user.read_only,
                    user.end_session_endpoint,
                    user.authorized_workspaces,
                )
            })
            .await
            {
                Ok(Ok(outcome)) => {
                    cancel_session_outcome_streams(state, &outcome);
                    let created = outcome.created;
                    tracing::info!(
                        actor = %actor_label_for_log,
                        auth_mode = "oidc",
                        read_only = read_only_for_log,
                        client_ip = %peer.client_ip,
                        "Authentification SSO OIDC réussie"
                    );
                    let session_cookie = format_session_set_cookie(
                        created.cookie_token.as_str(),
                        peer.is_secure,
                        state.sessions.ttl_secs(),
                    );
                    build_redirect_response(
                        &redirect_target,
                        peer.is_secure,
                        &[session_cookie, clear_tx_cookie],
                    )
                }
                Ok(Err(_)) | Err(_) => build_oidc_callback_error_response(
                    headers,
                    &HttpApiError::internal("Impossible de créer la session OIDC."),
                    peer.is_secure,
                    &[clear_tx_cookie],
                    state.base_path.as_deref(),
                ),
            }
        }
        Err(err) => {
            tracing::warn!(
                error_code = "OIDC_CALLBACK_FAILED",
                client_ip = %peer.client_ip,
                status = err.status.as_u16(),
                "Échec du callback OIDC"
            );
            build_oidc_callback_error_response(
                headers,
                &err,
                peer.is_secure,
                &[clear_tx_cookie],
                state.base_path.as_deref(),
            )
        }
    }
}

async fn handle_get_models(
    query: Option<&str>,
    headers: &HeaderMap,
    verified_aiguard: Option<&crate::auth::aiguard_proxy::VerifiedAiGuardIdentity>,
    peer: &PeerContext,
    state: &WebAppState,
) -> Response<BoxBody<Bytes, std::io::Error>> {
    // `fetchDynamicModels` n'envoie pas `X-Unleash-Workspace` : conserver le contrat GET
    // historique (`require_workspace_when_scoped = false`) tout en isolant le repli profils.
    let (session, active_ws) = match require_authenticated_session_with_workspace(
        headers,
        verified_aiguard,
        None,
        peer,
        state,
        false,
        false,
    )
    .await
    {
        Ok((_, session, active_ws)) => (session, active_ws),
        Err(err) => return build_error_response(&err, peer.is_secure),
    };
    let force_refresh = query.is_some_and(|q| {
        url::form_urlencoded::parse(q.as_bytes()).any(|(k, v)| {
            k == "refresh"
                && matches!(
                    v.trim().to_ascii_lowercase().as_str(),
                    "1" | "true" | "yes" | ""
                )
        })
    });
    let session_workspace_scoped = active_ws.is_some() || !session.authorized_workspaces.is_empty();
    let allow_unscoped_profile_fallback =
        !session_workspace_scoped || is_dedicated_confined_workspace(state);
    let catalog = state
        .models_catalog
        .get_catalog_with_fallback(&state.core, force_refresh, allow_unscoped_profile_fallback)
        .await;
    build_json_response(StatusCode::OK, &catalog, peer.is_secure, &[], false)
}

async fn handle_get_skills_synced(
    headers: &HeaderMap,
    verified_aiguard: Option<&crate::auth::aiguard_proxy::VerifiedAiGuardIdentity>,
    peer: &PeerContext,
    state: &WebAppState,
) -> Response<BoxBody<Bytes, std::io::Error>> {
    if let Err(err) = require_authenticated_session_with_workspace(
        headers,
        verified_aiguard,
        None,
        peer,
        state,
        false,
        false,
    )
    .await
    {
        return build_error_response(&err, peer.is_secure);
    }
    let catalog = state.skills_sync.read_synced_catalog().await;
    build_json_response(StatusCode::OK, &catalog, peer.is_secure, &[], false)
}

async fn handle_post_skills_sync(
    headers: &HeaderMap,
    verified_aiguard: Option<&crate::auth::aiguard_proxy::VerifiedAiGuardIdentity>,
    peer: &PeerContext,
    state: &WebAppState,
) -> Response<BoxBody<Bytes, std::io::Error>> {
    let (_, session, _) = match require_authenticated_session_with_workspace(
        headers,
        verified_aiguard,
        None,
        peer,
        state,
        true,
        false,
    )
    .await
    {
        Ok(triple) => triple,
        Err(err) => return build_error_response(&err, peer.is_secure),
    };
    if session.read_only {
        return build_error_response(
            &HttpApiError::forbidden(
                "Accès lecture seule (rôle viewer) : synchronisation manuelle interdite.",
            ),
            peer.is_secure,
        );
    }
    let catalog = state.skills_sync.sync_now().await;
    build_json_response(StatusCode::OK, &catalog, peer.is_secure, &[], false)
}

async fn handle_get_workspace_files(
    headers: &HeaderMap,
    verified_aiguard: Option<&crate::auth::aiguard_proxy::VerifiedAiGuardIdentity>,
    peer: &PeerContext,
    state: &WebAppState,
) -> Response<BoxBody<Bytes, std::io::Error>> {
    if let Err(err) = require_authenticated_session_with_workspace(
        headers,
        verified_aiguard,
        None,
        peer,
        state,
        false,
        false,
    )
    .await
    {
        return build_error_response(&err, peer.is_secure);
    }
    let Some(workspace_dir) = state.workspace_dir.clone() else {
        return build_error_response(
            &HttpApiError::service_unavailable(
                "Aucun répertoire de travail persistant configuré sur cette instance.",
            ),
            peer.is_secure,
        );
    };
    let storage_limit_mib = state.storage_limit_mib;
    let listed = tokio::task::spawn_blocking(move || {
        list_workspace_files_blocking(&workspace_dir, storage_limit_mib)
    })
    .await;
    match listed {
        Ok(Ok(resp)) => {
            {
                let mut guard = state.storage_usage_cache.write().await;
                *guard = Some((resp.storage_used_bytes, Instant::now()));
            }
            build_json_response(StatusCode::OK, &resp, peer.is_secure, &[], false)
        }
        Ok(Err(err)) => {
            {
                let mut guard = state.storage_usage_cache.write().await;
                *guard = None;
            }
            build_error_response(&err, peer.is_secure)
        }
        Err(_) => build_error_response(
            &HttpApiError::internal(
                "Tâche de lecture des fichiers de l'espace de travail interrompue.",
            ),
            peer.is_secure,
        ),
    }
}

async fn handle_post_workspace_files(
    req: WebRequest,
    peer: &PeerContext,
    state: &WebAppState,
) -> Response<BoxBody<Bytes, std::io::Error>> {
    let (_, session, _) = match require_authenticated_session_with_workspace(
        req.headers(),
        req.verified_aiguard.as_ref(),
        None,
        peer,
        state,
        true,
        false,
    )
    .await
    {
        Ok(triple) => triple,
        Err(err) => return build_error_response(&err, peer.is_secure),
    };
    if session.read_only {
        tracing::warn!(
            error_code = "VIEWER_WORKSPACE_FILE_IMPORT_FORBIDDEN",
            actor = %session.actor_label,
            "Import de fichiers workspace refusé : session Web en lecture seule (viewer)"
        );
        return build_error_response(
            &HttpApiError::forbidden(
                "Accès lecture seule (rôle viewer) : l'import de fichiers dans l'espace de travail est interdit.",
            ),
            peer.is_secure,
        );
    }
    let Some(workspace_dir) = state.workspace_dir.clone() else {
        return build_error_response(
            &HttpApiError::service_unavailable(
                "Aucun répertoire de travail persistant configuré sur cette instance.",
            ),
            peer.is_secure,
        );
    };
    let body = match read_bounded_body(req, MAX_WORKSPACE_FILES_BODY_BYTES, state.body_read_timeout)
        .await
    {
        Ok(b) => b,
        Err(err) => return build_error_response(&err, peer.is_secure),
    };
    let upload_req: WorkspaceFilesUploadRequest = match serde_json::from_slice(&body) {
        Ok(p) => p,
        Err(_) => {
            return build_error_response(
                &HttpApiError::bad_request("Charge utile JSON d'import de fichiers invalide."),
                peer.is_secure,
            );
        }
    };
    let decoded_files = match validate_and_decode_upload_request(upload_req) {
        Ok(d) => d,
        Err(err) => return build_error_response(&err, peer.is_secure),
    };

    let _write_guard = state.workspace_files_write_lock.lock().await;
    let storage_limit_mib = state.storage_limit_mib;
    let imported = tokio::task::spawn_blocking(move || {
        import_workspace_files_blocking(&workspace_dir, storage_limit_mib, decoded_files)
    })
    .await;
    match imported {
        Ok(Ok(resp)) => {
            {
                let mut guard = state.storage_usage_cache.write().await;
                *guard = Some((resp.storage_used_bytes, Instant::now()));
            }
            tracing::info!(
                event = "workspace_files.imported",
                actor = %session.actor_label,
                imported_count = resp.imported.len(),
                storage_used_bytes = resp.storage_used_bytes,
                "Fichiers importés dans l'espace de travail persistant"
            );
            build_json_response(StatusCode::OK, &resp, peer.is_secure, &[], false)
        }
        Ok(Err(err)) => {
            {
                let mut guard = state.storage_usage_cache.write().await;
                *guard = None;
            }
            build_error_response(&err, peer.is_secure)
        }
        Err(_) => {
            {
                let mut guard = state.storage_usage_cache.write().await;
                *guard = None;
            }
            build_error_response(
                &HttpApiError::internal(
                    "Tâche d'écriture des fichiers de l'espace de travail interrompue.",
                ),
                peer.is_secure,
            )
        }
    }
}

async fn handle_auth_logout(
    headers: &HeaderMap,
    verified_aiguard: Option<&crate::auth::aiguard_proxy::VerifiedAiGuardIdentity>,
    peer: &PeerContext,
    state: &WebAppState,
) -> Response<BoxBody<Bytes, std::io::Error>> {
    let (raw_token, snapshot) = match require_authenticated_session_for_logout(
        headers,
        verified_aiguard,
        peer,
        state,
        true,
    )
    .await
    {
        Ok(pair) => pair,
        Err(err) => return build_error_response(&err, peer.is_secure),
    };
    if matches!(state.auth, AuthRuntime::PersistentConfinedUi(_)) {
        state.core.cancel_session_streams(&snapshot.session_id);
        let result = WebLogoutResult {
            logged_out: true,
            end_session_url: None,
            revocation_propagation: crate::session::RevocationPropagation::LocalOnly,
        };
        return build_json_response(StatusCode::OK, &result, peer.is_secure, &[], false);
    }

    let revoke_outcome = match run_sessions_blocking(&state.sessions, move |s| {
        s.revoke_with_propagation(&raw_token)
    })
    .await
    {
        Ok(outcome) => outcome,
        Err(err) => return build_error_response(&err, peer.is_secure),
    };
    let Some(revoked) = revoke_outcome.session else {
        return build_error_response(
            &HttpApiError::unauthorized("Session déjà révoquée."),
            peer.is_secure,
        );
    };

    let cancelled_streams = state.core.cancel_session_streams(&revoked.session_id);
    tracing::info!(
        actor = %revoked.actor_label,
        cancelled_streams,
        revocation_propagation = ?revoke_outcome.propagation,
        client_ip = %peer.client_ip,
        "Déconnexion web effectuée"
    );

    // URI racine canonique avec `/` final conforme à Keycloak 26.8+ (`post.logout.redirect.uris`
    // exact sans joker, cf. `deploy/web/README.md`).
    let post_logout_uri = format!(
        "{}/",
        effective_origin_for_request(state, peer.is_secure).trim_end_matches('/')
    );
    let end_session_url = match &state.auth {
        AuthRuntime::Oidc(oidc) => oidc.build_end_session_url(
            revoked.oidc_end_session_endpoint.as_deref(),
            &post_logout_uri,
        ),
        _ => None,
    };

    let result = WebLogoutResult {
        logged_out: true,
        end_session_url,
        revocation_propagation: revoke_outcome.propagation,
    };
    let clear_cookie = format_clear_session_cookie(peer.is_secure);
    build_json_response(
        StatusCode::OK,
        &result,
        peer.is_secure,
        &[clear_cookie],
        true,
    )
}

async fn handle_list_operations(
    headers: &HeaderMap,
    verified_aiguard: Option<&crate::auth::aiguard_proxy::VerifiedAiGuardIdentity>,
    peer: &PeerContext,
    state: &WebAppState,
) -> Response<BoxBody<Bytes, std::io::Error>> {
    if let Err(err) = require_authenticated_session_with_workspace(
        headers,
        verified_aiguard,
        None,
        peer,
        state,
        false,
        false,
    )
    .await
    {
        return build_error_response(&err, peer.is_secure);
    }
    let ops: Vec<&'static str> = exposed_gui_operations()
        .into_iter()
        .map(|op| op.as_str())
        .collect();
    build_json_response(StatusCode::OK, &ops, peer.is_secure, &[], false)
}

const SUITE_SUMMARY_QUERY_TIMEOUT: Duration = Duration::from_millis(1_200);

fn effective_suite_bridge_token(state: &WebAppState) -> Option<String> {
    state
        .suite_bridge_token_override
        .as_deref()
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty())
        .or_else(crate::suite::read_suite_bridge_token_from_env)
}

async fn fetch_suite_pending_values(
    state: &WebAppState,
    op_actor: Option<&str>,
    include_recovery: bool,
) -> (
    Option<serde_json::Value>,
    Option<serde_json::Value>,
    Option<serde_json::Value>,
) {
    let empty_input = || GuiQueryInput {
        project_id: None,
        payload: serde_json::Map::new(),
    };
    let recovery_fut = async {
        if include_recovery {
            tokio::time::timeout(
                SUITE_SUMMARY_QUERY_TIMEOUT,
                state.core.execute_query_as_operator(
                    OperationName::InspectRecovery,
                    empty_input(),
                    op_actor,
                ),
            )
            .await
            .ok()
            .and_then(Result::ok)
            .map(|r| r.result)
        } else {
            None
        }
    };
    let (recovery_val, alerts_res, missions_res) = tokio::join!(
        recovery_fut,
        tokio::time::timeout(
            SUITE_SUMMARY_QUERY_TIMEOUT,
            state.core.execute_query_as_operator(
                OperationName::ListAlerts,
                empty_input(),
                op_actor,
            ),
        ),
        tokio::time::timeout(
            SUITE_SUMMARY_QUERY_TIMEOUT,
            state.core.execute_query_as_operator(
                OperationName::ListMissions,
                empty_input(),
                op_actor,
            ),
        ),
    );
    let alerts_val = alerts_res.ok().and_then(Result::ok).map(|r| r.result);
    let missions_val = missions_res.ok().and_then(Result::ok).map(|r| r.result);
    (recovery_val, alerts_val, missions_val)
}

async fn handle_suite_pending_summary(
    headers: &HeaderMap,
    verified_aiguard: Option<&crate::auth::aiguard_proxy::VerifiedAiGuardIdentity>,
    peer: &PeerContext,
    state: &WebAppState,
) -> Response<BoxBody<Bytes, std::io::Error>> {
    let (actor_label, active_ws, session_workspace_scoped) =
        if headers.contains_key(crate::suite::SUITE_BRIDGE_TOKEN_HEADER) {
            let expected = effective_suite_bridge_token(state);
            match crate::suite::verify_suite_bridge_headers(headers, expected.as_deref()) {
                Ok(actor_sub) => (actor_sub, None, false),
                Err(err) => return build_error_response(&err, peer.is_secure),
            }
        } else {
            match require_authenticated_session_with_workspace(
                headers,
                verified_aiguard,
                None,
                peer,
                state,
                false,
                true,
            )
            .await
            {
                Ok((_, session, active_ws)) => {
                    let scoped = active_ws.is_some() || !session.authorized_workspaces.is_empty();
                    (session.actor_label, active_ws, scoped)
                }
                Err(err) => return build_error_response(&err, peer.is_secure),
            }
        };

    let op_actor = ipc_operator_actor_for_session(&actor_label);
    let include_recovery = !session_workspace_scoped || is_dedicated_confined_workspace(state);
    let (mut recovery_val, mut alerts_val, mut missions_val) =
        fetch_suite_pending_values(state, op_actor.as_deref(), include_recovery).await;

    if let Some(ref ws) = active_ws {
        sync_workspace_projects(state, false).await;
        for (op, slot) in [
            (OperationName::InspectRecovery, &mut recovery_val),
            (OperationName::ListAlerts, &mut alerts_val),
            (OperationName::ListMissions, &mut missions_val),
        ] {
            if let Some(v) = slot.as_mut()
                && let Err(err) = filter_query_response_for_workspace(
                    state,
                    ws.clone(),
                    op,
                    None,
                    &actor_label,
                    v,
                )
            {
                return build_error_response(&err, peer.is_secure);
            }
        }
    }

    let default_ws = active_ws.as_deref().unwrap_or("default");
    let summary = crate::suite::build_pending_summary_from_values(
        recovery_val.as_ref(),
        alerts_val.as_ref(),
        missions_val.as_ref(),
        default_ws,
        &actor_label,
    );
    build_json_response(StatusCode::OK, &summary, peer.is_secure, &[], false)
}

async fn authorize_emergency_revoke_actor(
    req: &WebRequest,
    peer: &PeerContext,
    state: &WebAppState,
) -> Result<(String, bool), Response<BoxBody<Bytes, std::io::Error>>> {
    if req
        .headers()
        .contains_key(crate::suite::SUITE_BRIDGE_TOKEN_HEADER)
    {
        let expected = effective_suite_bridge_token(state);
        return crate::suite::verify_suite_bridge_headers(req.headers(), expected.as_deref())
            .map(|actor| (actor, true))
            .map_err(|err| build_error_response(&err, peer.is_secure));
    }
    let (_, session, _) = require_authenticated_session(
        req.headers(),
        req.verified_aiguard.as_ref(),
        peer,
        state,
        true,
    )
    .await
    .map_err(|err| build_error_response(&err, peer.is_secure))?;
    if session.read_only {
        return Err(build_error_response(
            &HttpApiError::forbidden(
                "Accès lecture seule (rôle viewer) : révocation d'urgence interdite.",
            ),
            peer.is_secure,
        ));
    }
    crate::suite::authorize_mfa_step_up(req.headers())
        .map_err(|err| build_error_response(&err, peer.is_secure))?;
    Ok((session.actor_label, false))
}

async fn handle_suite_emergency_revoke(
    req: WebRequest,
    peer: &PeerContext,
    state: &WebAppState,
) -> Response<BoxBody<Bytes, std::io::Error>> {
    let (actor_sub, via_suite_bridge) =
        match authorize_emergency_revoke_actor(&req, peer, state).await {
            Ok(actor) => actor,
            Err(resp) => return resp,
        };

    let body = match read_bounded_body(req, MAX_GUI_PAYLOAD_BYTES, state.body_read_timeout).await {
        Ok(b) => b,
        Err(err) => return build_error_response(&err, peer.is_secure),
    };
    let payload: crate::suite::SuiteEmergencyRevokeRequest =
        match parse_json_body(&body, "SuiteEmergencyRevoke") {
            Ok(p) => p,
            Err(err) => return build_error_response(&err, peer.is_secure),
        };
    let (subject, reason, revocation_receipt_id, correlation_id) =
        match crate::suite::validate_emergency_revoke_request(&payload) {
            Ok(v) => v,
            Err(err) => return build_error_response(&err, peer.is_secure),
        };
    if !via_suite_bridge
        && !crate::suite::emergency_revoke_subject_matches_actor(&actor_sub, &subject)
    {
        return build_error_response(
            &HttpApiError::forbidden(
                "Révocation d'urgence limitée au sujet de l'appelant ; les révocations croisées exigent le jeton suite-bridge.",
            ),
            peer.is_secure,
        );
    }

    let subject_for_revoke = subject.clone();
    let revoked_sessions = match run_sessions_blocking(&state.sessions, move |store| {
        store.revoke_by_subject(&subject_for_revoke)
    })
    .await
    {
        Ok(list) => list,
        Err(err) => return build_error_response(&err, peer.is_secure),
    };
    let mut cancelled_streams = 0usize;
    for revoked in &revoked_sessions {
        cancelled_streams = cancelled_streams
            .saturating_add(state.core.cancel_session_streams(&revoked.session_id));
    }

    tracing::warn!(
        audit_event = "suite_emergency_revoke",
        actor_sub = %actor_sub,
        target_subject = %subject,
        sessions_revoked = revoked_sessions.len(),
        cancelled_streams,
        reason = %reason,
        revocation_receipt_id = %revocation_receipt_id,
        correlation_id = %correlation_id,
        "Révocation d'urgence multi-apps exécutée sur Unleash"
    );

    let resp = crate::suite::SuiteEmergencyRevokeResponse {
        app: String::from("unleash"),
        status: String::from("revoked"),
        subject,
        sessions_revoked: revoked_sessions.len(),
        revocation_receipt_id,
        actor_sub,
        correlation_id,
        audited_at: chrono::Utc::now().to_rfc3339(),
    };
    build_json_response(StatusCode::OK, &resp, peer.is_secure, &[], false)
}

async fn authorize_suite_provision_actor(
    req: &WebRequest,
    peer: &PeerContext,
    state: &WebAppState,
) -> Result<String, Response<BoxBody<Bytes, std::io::Error>>> {
    if req
        .headers()
        .contains_key(crate::suite::SUITE_BRIDGE_TOKEN_HEADER)
    {
        let expected = effective_suite_bridge_token(state);
        return crate::suite::verify_suite_bridge_headers(req.headers(), expected.as_deref())
            .map_err(|err| build_error_response(&err, peer.is_secure));
    }
    let (_, session, _) = require_authenticated_session(
        req.headers(),
        req.verified_aiguard.as_ref(),
        peer,
        state,
        true,
    )
    .await
    .map_err(|err| build_error_response(&err, peer.is_secure))?;
    if session.read_only {
        return Err(build_error_response(
            &HttpApiError::forbidden(
                "Accès lecture seule (rôle viewer) : provisionnement d'espace interdit.",
            ),
            peer.is_secure,
        ));
    }
    Ok(session.actor_label)
}

async fn handle_suite_provision_workspace(
    req: WebRequest,
    peer: &PeerContext,
    state: &WebAppState,
) -> Response<BoxBody<Bytes, std::io::Error>> {
    let actor_sub = match authorize_suite_provision_actor(&req, peer, state).await {
        Ok(actor) => actor,
        Err(resp) => return resp,
    };
    let correlation_id = req
        .headers()
        .get("x-ovpt-correlation-id")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty() && s.len() <= 128 && !s.chars().any(char::is_control))
        .map_or_else(|| uuid::Uuid::new_v4().to_string(), str::to_owned);

    let body = match read_bounded_body(req, MAX_GUI_PAYLOAD_BYTES, state.body_read_timeout).await {
        Ok(b) => b,
        Err(err) => return build_error_response(&err, peer.is_secure),
    };
    let payload: crate::suite::SuiteProvisionWorkspaceRequest =
        match parse_json_body(&body, "SuiteProvisionWorkspace") {
            Ok(p) => p,
            Err(err) => return build_error_response(&err, peer.is_secure),
        };
    let validated = match crate::suite::validate_provision_workspace_request(&payload) {
        Ok(v) => v,
        Err(err) => return build_error_response(&err, peer.is_secure),
    };

    let active_ws_matches = match &state.auth {
        AuthRuntime::PersistentConfinedUi(proxy_auth) => proxy_auth
            .config()
            .data_workspace_slug
            .as_deref()
            .is_some_and(|slug| slug.eq_ignore_ascii_case(&validated.slug)),
        _ => false,
    };

    let (http_status, status_label, record) = {
        let mut guard = state
            .provisioned_workspaces
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if let Some(existing) = guard.get(&validated.slug) {
            (StatusCode::OK, "already_exists", existing.clone())
        } else {
            let new_record = crate::suite::SuiteProvisionedWorkspaceRecord {
                display_name: validated.display_name.clone(),
                idp_group: validated.idp_group.clone(),
                security_profile: validated.security_profile.clone(),
                idempotency_key: validated.idempotency_key.clone(),
            };
            guard.insert(validated.slug.clone(), new_record.clone());
            if active_ws_matches {
                (StatusCode::OK, "already_exists", new_record)
            } else {
                (StatusCode::CREATED, "created", new_record)
            }
        }
    };

    tracing::info!(
        audit_event = "suite_provision_workspace",
        actor_sub = %actor_sub,
        slug = %validated.slug,
        status = %status_label,
        idempotency_key = %record.idempotency_key,
        correlation_id = %correlation_id,
        "Provisionnement d'espace multi-apps exécuté sur Unleash"
    );

    let resp = crate::suite::SuiteProvisionWorkspaceResponse {
        app: String::from("unleash"),
        status: String::from(status_label),
        slug: validated.slug,
        display_name: record.display_name,
        idp_group: record.idp_group,
        security_profile: record.security_profile,
        idempotency_key: record.idempotency_key,
        actor_sub,
        correlation_id,
        audited_at: chrono::Utc::now().to_rfc3339(),
    };
    build_json_response(http_status, &resp, peer.is_secure, &[], false)
}

fn read_first_non_empty_env(vars: &[&str]) -> Option<String> {
    vars.iter().find_map(|name| {
        std::env::var(name)
            .ok()
            .map(|s| s.trim().to_owned())
            .filter(|s| !s.is_empty())
    })
}

async fn post_suite_bridge_json(
    bridge_env_vars: &[&str],
    relative_path: &str,
    serialized_body: Vec<u8>,
    actor_label: &str,
    correlation_id: &str,
    blocked_error_code: &str,
    state: &WebAppState,
) -> Result<Option<Option<serde_json::Value>>, HttpApiError> {
    let Some(raw_bridge) = read_first_non_empty_env(bridge_env_vars) else {
        return Ok(None);
    };
    let Some(bridge_token) = effective_suite_bridge_token(state) else {
        return Ok(None);
    };
    let airgap_enforced = resolve_local_only_enforced(state, None);
    let allowlist = crate::suite::read_suite_bridge_allowlist_from_env();
    let base_url =
        crate::suite::validate_suite_bridge_url(&raw_bridge, airgap_enforced, &allowlist).map_err(
            |reason| {
                tracing::warn!(
                    error_code = blocked_error_code,
                    actor = %actor_label,
                    reason = %reason,
                    "URL bridge Suite rejetée par politique anti-SSRF / Airgap"
                );
                HttpApiError::forbidden(reason)
            },
        )?;
    let Ok(target_url) = base_url.join(relative_path) else {
        return Ok(None);
    };
    post_suite_bridge_to_url(
        target_url,
        &bridge_token,
        serialized_body,
        actor_label,
        correlation_id,
    )
    .await
}

async fn post_suite_bridge_to_url(
    target_url: reqwest::Url,
    bridge_token: &str,
    serialized_body: Vec<u8>,
    actor_label: &str,
    correlation_id: &str,
) -> Result<Option<Option<serde_json::Value>>, HttpApiError> {
    let Ok(client) = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(2))
        .read_timeout(Duration::from_secs(5))
        .timeout(Duration::from_secs(5))
        .redirect(reqwest::redirect::Policy::none())
        .no_proxy()
        .build()
    else {
        return Ok(None);
    };
    let req_builder = attach_outbound_trace_headers(
        client
            .post(target_url)
            .header(CONTENT_TYPE, "application/json")
            .header(crate::suite::SUITE_BRIDGE_TOKEN_HEADER, bridge_token)
            .header(crate::suite::SUITE_ACTOR_SUB_HEADER, actor_label)
            .header("X-OVPT-Correlation-Id", correlation_id)
            .header("X-OVPT-Source-App", "unleash")
            .body(serialized_body),
    );
    let Ok(resp) = req_builder.send().await else {
        return Ok(None);
    };
    if resp.status() == reqwest::StatusCode::CONFLICT {
        let upstream_detail = resp
            .bytes()
            .await
            .ok()
            .and_then(|bytes| serde_json::from_slice::<serde_json::Value>(&bytes).ok())
            .and_then(|v| {
                v.get("detail")
                    .or_else(|| v.get("message"))
                    .or_else(|| v.get("error"))
                    .and_then(serde_json::Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty() && s.len() <= 300)
                    .map(str::to_owned)
            })
            .unwrap_or_else(|| {
                String::from(
                    "Conflit de publication détecté côté service cible (HTTP 409) : réconciliation requise.",
                )
            });
        tracing::warn!(
            actor = %actor_label,
            correlation_id = %correlation_id,
            upstream_status = 409,
            "Bridge Suite a retourné HTTP 409 Conflict (aucun repli deep_link_fallback)"
        );
        return Err(HttpApiError::conflict(upstream_detail));
    }
    if !resp.status().is_success() {
        return Ok(None);
    }
    let parsed_json = resp
        .bytes()
        .await
        .ok()
        .and_then(|bytes| serde_json::from_slice::<serde_json::Value>(&bytes).ok());
    Ok(Some(parsed_json))
}

async fn handle_publish_artifact_to_dam(
    req: WebRequest,
    peer: &PeerContext,
    state: &WebAppState,
) -> Response<BoxBody<Bytes, std::io::Error>> {
    let (_, session, active_ws) = match require_authenticated_session(
        req.headers(),
        req.verified_aiguard.as_ref(),
        peer,
        state,
        true,
    )
    .await
    {
        Ok(triple) => triple,
        Err(err) => return build_error_response(&err, peer.is_secure),
    };
    if session.read_only {
        return build_error_response(
            &HttpApiError::forbidden(
                "Accès lecture seule (rôle viewer) : publication d'artefact DAM interdite.",
            ),
            peer.is_secure,
        );
    }

    let body = match read_bounded_body(req, MAX_GUI_PAYLOAD_BYTES, state.body_read_timeout).await {
        Ok(b) => b,
        Err(err) => return build_error_response(&err, peer.is_secure),
    };
    let payload: crate::suite::PublishArtifactToDamRequest =
        match parse_json_body(&body, "PublishArtifactToDam") {
            Ok(p) => p,
            Err(err) => return build_error_response(&err, peer.is_secure),
        };
    if let Err(err) = crate::suite::validate_publish_artifact_request(&payload) {
        return build_error_response(&err, peer.is_secure);
    }
    if let Some(ref ws) = active_ws
        && ws != payload.dam_workspace_id.trim()
        && !session
            .authorized_workspaces
            .iter()
            .any(|allowed| allowed == payload.dam_workspace_id.trim())
    {
        return build_error_response(
            &HttpApiError::forbidden(
                "Espace DAM cible hors périmètre autorisé pour la session active.",
            ),
            peer.is_secure,
        );
    }

    let fallback = crate::suite::build_publish_artifact_fallback(&payload);
    let target_path = format!(
        "v1/workspaces/{}/artifacts/ingest",
        payload.dam_workspace_id.trim()
    );
    if let Ok(serialized_body) = serde_json::to_vec(&payload) {
        match post_suite_bridge_json(
            &["UNLEASH_DAM_BRIDGE_URL", "DAM_BRIDGE_BASE_URL"],
            &target_path,
            serialized_body,
            &session.actor_label,
            &fallback.correlation_id,
            "DAM_BRIDGE_URL_BLOCKED",
            state,
        )
        .await
        {
            Err(err) => return build_error_response(&err, peer.is_secure),
            Ok(Some(json_opt)) => {
                let asset_id = json_opt.and_then(|v| {
                    v.get("asset_id")
                        .and_then(serde_json::Value::as_str)
                        .map(str::to_owned)
                });
                let published = crate::suite::PublishArtifactToDamResponse {
                    status: String::from("published"),
                    mode: String::from("server_bridge"),
                    asset_id,
                    ..fallback
                };
                tracing::info!(
                    actor = %session.actor_label,
                    correlation_id = %published.correlation_id,
                    workspace = %published.dam_workspace_id,
                    "PublishArtifactToDam exécuté via bridge serveur"
                );
                return build_json_response(StatusCode::OK, &published, peer.is_secure, &[], false);
            }
            Ok(None) => {}
        }
    }

    tracing::info!(
        actor = %session.actor_label,
        correlation_id = %fallback.correlation_id,
        workspace = %fallback.dam_workspace_id,
        "PublishArtifactToDam servi en mode repli structuré Scribe"
    );
    build_json_response(StatusCode::OK, &fallback, peer.is_secure, &[], false)
}

async fn handle_promote_skill_to_aifm(
    req: WebRequest,
    peer: &PeerContext,
    state: &WebAppState,
) -> Response<BoxBody<Bytes, std::io::Error>> {
    let (_, session, _) = match require_authenticated_session(
        req.headers(),
        req.verified_aiguard.as_ref(),
        peer,
        state,
        true,
    )
    .await
    {
        Ok(triple) => triple,
        Err(err) => return build_error_response(&err, peer.is_secure),
    };
    if session.read_only {
        return build_error_response(
            &HttpApiError::forbidden(
                "Accès lecture seule (rôle viewer) : promotion de compétence vers AIFM interdite.",
            ),
            peer.is_secure,
        );
    }

    let body = match read_bounded_body(req, MAX_GUI_PAYLOAD_BYTES, state.body_read_timeout).await {
        Ok(b) => b,
        Err(err) => return build_error_response(&err, peer.is_secure),
    };
    let payload: crate::suite::PromoteSkillToAifmRequest =
        match parse_json_body(&body, "PromoteSkillToAifm") {
            Ok(p) => p,
            Err(err) => return build_error_response(&err, peer.is_secure),
        };
    let contract = match crate::suite::validate_promote_skill_request(&payload) {
        Ok(c) => c,
        Err(err) => return build_error_response(&err, peer.is_secure),
    };
    let fallback =
        crate::suite::build_promote_skill_fallback(contract, payload.correlation_id.as_deref());

    if let Ok(serialized_body) = serde_json::to_vec(&fallback.contract) {
        match post_suite_bridge_json(
            &["UNLEASH_AIFM_BRIDGE_URL", "AIFM_BRIDGE_BASE_URL"],
            "api/v1/console/skills/promote",
            serialized_body,
            &session.actor_label,
            &fallback.correlation_id,
            "AIFM_BRIDGE_URL_BLOCKED",
            state,
        )
        .await
        {
            Err(err) => return build_error_response(&err, peer.is_secure),
            Ok(Some(_)) => {
                let promoted = crate::suite::PromoteSkillToAifmResponse {
                    status: String::from("promoted"),
                    mode: String::from("server_bridge"),
                    ..fallback
                };
                tracing::info!(
                    actor = %session.actor_label,
                    correlation_id = %promoted.correlation_id,
                    skill_slug = %promoted.contract.skill_slug,
                    "PromoteSkillToAifm exécuté via bridge serveur"
                );
                return build_json_response(StatusCode::OK, &promoted, peer.is_secure, &[], false);
            }
            Ok(None) => {}
        }
    }

    tracing::info!(
        actor = %session.actor_label,
        correlation_id = %fallback.correlation_id,
        skill_slug = %fallback.contract.skill_slug,
        "PromoteSkillToAifm servi en mode repli structuré AIFM"
    );
    build_json_response(StatusCode::OK, &fallback, peer.is_secure, &[], false)
}

async fn handle_send_artifact_to_hector(
    req: WebRequest,
    peer: &PeerContext,
    state: &WebAppState,
) -> Response<BoxBody<Bytes, std::io::Error>> {
    let (_, session, _) = match require_authenticated_session(
        req.headers(),
        req.verified_aiguard.as_ref(),
        peer,
        state,
        true,
    )
    .await
    {
        Ok(triple) => triple,
        Err(err) => return build_error_response(&err, peer.is_secure),
    };
    if session.read_only {
        return build_error_response(
            &HttpApiError::forbidden(
                "Accès lecture seule (rôle viewer) : remontée d'artefact vers Hector interdite.",
            ),
            peer.is_secure,
        );
    }

    let body = match read_bounded_body(req, MAX_GUI_PAYLOAD_BYTES, state.body_read_timeout).await {
        Ok(b) => b,
        Err(err) => return build_error_response(&err, peer.is_secure),
    };
    let payload: crate::suite::SendArtifactToHectorRequest =
        match parse_json_body(&body, "SendArtifactToHector") {
            Ok(p) => p,
            Err(err) => return build_error_response(&err, peer.is_secure),
        };
    if let Err(err) = crate::suite::validate_send_artifact_to_hector_request(&payload) {
        return build_error_response(&err, peer.is_secure);
    }

    let fallback = crate::suite::build_send_artifact_to_hector_fallback(&payload);
    let target_path = format!("v1/missions/{}/artifacts/ingest", payload.mission_id.trim());
    let ingest_body =
        crate::suite::build_hector_mission_artifact_ingest_payload(&payload, &fallback);
    if let Ok(serialized_body) = serde_json::to_vec(&ingest_body) {
        match post_suite_bridge_json(
            &["UNLEASH_HECTOR_BRIDGE_URL", "HECTOR_BRIDGE_BASE_URL"],
            &target_path,
            serialized_body,
            &session.actor_label,
            &fallback.correlation_id,
            "HECTOR_BRIDGE_URL_BLOCKED",
            state,
        )
        .await
        {
            Err(err) => return build_error_response(&err, peer.is_secure),
            Ok(Some(json_opt)) => {
                let artifact_id = json_opt.and_then(|v| {
                    v.get("artifact_id")
                        .or_else(|| v.get("id"))
                        .and_then(serde_json::Value::as_str)
                        .map(str::to_owned)
                });
                let ingested = crate::suite::SendArtifactToHectorResponse {
                    status: String::from("ingested"),
                    mode: String::from("server_bridge"),
                    artifact_id,
                    ..fallback
                };
                tracing::info!(
                    actor = %session.actor_label,
                    correlation_id = %ingested.correlation_id,
                    mission_id = %ingested.mission_id,
                    "SendArtifactToHector exécuté via bridge serveur"
                );
                return build_json_response(StatusCode::OK, &ingested, peer.is_secure, &[], false);
            }
            Ok(None) => {}
        }
    }

    tracing::info!(
        actor = %session.actor_label,
        correlation_id = %fallback.correlation_id,
        mission_id = %fallback.mission_id,
        "SendArtifactToHector servi en mode repli structuré Hector"
    );
    build_json_response(StatusCode::OK, &fallback, peer.is_secure, &[], false)
}

async fn authorize_query_workspace(
    state: &WebAppState,
    ws: &str,
    op: OperationName,
    input: &GuiQueryInput,
    actor_label: &str,
) -> Result<Option<ProjectId>, HttpApiError> {
    let needs_refresh = matches!(
        op,
        OperationName::GetOverview
            | OperationName::GetSnapshot
            | OperationName::GetStateSnapshot
            | OperationName::GetActivitySnapshot
    );
    sync_workspace_projects(state, needs_refresh).await;
    if verify_project_workspace_access(
        state,
        ws,
        input.project_id,
        &input.payload,
        actor_label,
        false,
        None,
    )
    .is_err()
    {
        sync_workspace_projects(state, true).await;
        verify_project_workspace_access(
            state,
            ws,
            input.project_id,
            &input.payload,
            actor_label,
            false,
            None,
        )?;
    }
    // Seule l'enveloppe `input.project_id` est réellement appliquée par `unleashd` (`RBH-002`).
    let scoped_project_id = input.project_id;
    if is_unscopable_instance_query(op) && !is_workspace_global_query(state, op) {
        tracing::warn!(
            error_code = "WORKSPACE_SCOPE_FORBIDDEN",
            actor = %actor_label,
            operation = op.as_str(),
            active_workspace = %ws,
            "Requête d'instance non isolable refusée en mode fail-closed (AUD-P5-UNLEASH-002)"
        );
        return Err(HttpApiError::forbidden(
            "Accès refusé : cette lecture d'instance n'est pas disponible sous isolation workspace.",
        ));
    }
    if scoped_project_id.is_none()
        && !is_workspace_global_query(state, op)
        && !is_workspace_mixed_scope_query(op)
        && !is_workspace_multi_project_query(op)
        && !is_allowed_platform_shared_profile_get(state, op, input.project_id, &input.payload)
    {
        tracing::warn!(
            error_code = "WORKSPACE_SCOPE_FORBIDDEN",
            actor = %actor_label,
            operation = op.as_str(),
            active_workspace = %ws,
            "Requête scopée projet sans project_id refusée en mode fail-closed (RBH-002)"
        );
        return Err(HttpApiError::forbidden(
            "Accès refusé : project_id appartenant à votre workspace actif obligatoire pour cette requête.",
        ));
    }
    Ok(scoped_project_id)
}

fn sanitize_unscoped_workspace_counters(
    scope: &WorkspaceSseScope,
    has_untagged_projects: bool,
    op: OperationName,
    result: &mut serde_json::Value,
) {
    let Some(map) = result.as_object_mut() else {
        return;
    };
    let owned_projects = scope.count_owned_projects();
    let suppress_global_counts =
        owned_projects == 0 || scope.has_foreign_projects() || has_untagged_projects;
    match op {
        OperationName::GetOverview => {
            if map.contains_key("projects_count") {
                map.insert(
                    String::from("projects_count"),
                    serde_json::Value::from(owned_projects),
                );
            }
            if suppress_global_counts {
                for key in [
                    "active_goals_count",
                    "active_missions_count",
                    "active_runs_count",
                ] {
                    if map.contains_key(key) {
                        map.insert(String::from(key), serde_json::Value::from(0_u64));
                    }
                }
            }
        }
        OperationName::GetActivitySnapshot => {
            if suppress_global_counts {
                for key in ["active_runs", "active_terminals", "unknown_outcome_actions"] {
                    if map.contains_key(key) {
                        map.insert(String::from(key), serde_json::Value::from(0_u64));
                    }
                }
            }
        }
        _ => {}
    }
}

fn filter_query_response_for_workspace(
    state: &WebAppState,
    ws: String,
    op: OperationName,
    scoped_project_id: Option<ProjectId>,
    actor_label: &str,
    result: &mut serde_json::Value,
) -> Result<(), HttpApiError> {
    if op == OperationName::ListProjects {
        let confined_owner = confined_default_workspace_owner(state);
        let (owners, has_untagged) =
            extract_workspace_owners_from_list_projects(result, confined_owner.as_deref());
        merge_workspace_owners(state, owners);
        state
            .has_untagged_projects
            .store(has_untagged, Ordering::Release);
        state
            .workspace_projects_hydrated
            .store(true, Ordering::Release);
    }
    let scope = WorkspaceSseScope {
        active_workspace: ws,
        project_workspaces: Arc::clone(&state.workspace_projects),
    };
    if scope.is_foreign_project_object(result) {
        tracing::warn!(
            error_code = "WORKSPACE_SCOPE_FORBIDDEN",
            actor = %actor_label,
            operation = op.as_str(),
            active_workspace = %scope.active_workspace,
            "Réponse requête ciblant un projet hors workspace refusée en mode fail-closed (RBH-002)"
        );
        return Err(HttpApiError::forbidden(
            "Accès refusé : ressource hors du périmètre de votre workspace actif.",
        ));
    }
    if is_workspace_global_query(state, op) {
        scope.strip_foreign_project_items(result);
        return Ok(());
    }
    if is_allowed_platform_shared_profile_response(state, op, scoped_project_id, result) {
        return Ok(());
    }
    if (is_unscopable_instance_query(op)
        || (is_instance_catalog_query(op) && scoped_project_id.is_none()))
        && !is_workspace_global_query(state, op)
    {
        tracing::warn!(
            error_code = "WORKSPACE_SCOPE_FORBIDDEN",
            actor = %actor_label,
            operation = op.as_str(),
            active_workspace = %scope.active_workspace,
            "Catalogue tenant non scopé refusé en mode fail-closed (AUD-P5-UNLEASH-002)"
        );
        return Err(HttpApiError::forbidden(
            "Accès refusé : catalogue ou réglage d'instance hors du périmètre de votre workspace actif.",
        ));
    }
    if is_workspace_mixed_scope_query(op) {
        if !scope.filter_mixed_scope_value(result) {
            tracing::warn!(
                error_code = "WORKSPACE_SCOPE_FORBIDDEN",
                actor = %actor_label,
                operation = op.as_str(),
                active_workspace = %scope.active_workspace,
                "Réponse registre mixte ciblant un projet hors workspace refusée en mode fail-closed (RBH-002)"
            );
            return Err(HttpApiError::forbidden(
                "Accès refusé : entrée de registre hors du périmètre de votre workspace actif.",
            ));
        }
        return Ok(());
    }
    if scoped_project_id.is_some() {
        // Requête déjà validée sur un `project_id` appartenant au workspace actif :
        // préserver les projections projet sans champ `project_id` par item (`ListWorkflows`,
        // `ListRuns`, `ListReports`, `GetOverview.tasks/alerts`, etc.) tout en retirant toute
        // référence imbriquée explicitement étrangère (`RBH-002`).
        scope.strip_foreign_project_items(result);
    } else {
        scope.filter_projects_value(result);
        sanitize_unscoped_workspace_counters(
            &scope,
            state.has_untagged_projects.load(Ordering::Acquire),
            op,
            result,
        );
    }
    Ok(())
}

async fn authorize_command_workspace(
    state: &WebAppState,
    ws: &str,
    op: OperationName,
    input: &mut GuiCommandInput,
    actor_label: &str,
) -> Result<(), HttpApiError> {
    if is_instance_admin_command(op)
        && !is_dedicated_confined_workspace(state)
        && !is_project_scoped_set_settings(op, input)
    {
        tracing::warn!(
            error_code = "WORKSPACE_SCOPE_FORBIDDEN",
            actor = %actor_label,
            operation = op.as_str(),
            active_workspace = %ws,
            "Commande d'administration d'instance refusée pour une session scopée par workspace"
        );
        return Err(HttpApiError::forbidden(
            "Accès refusé : cette commande d'administration d'instance est interdite pour une session scopée par workspace.",
        ));
    }
    sync_workspace_projects(state, false).await;
    if verify_command_workspace_access(
        state,
        ws,
        op,
        input.project_id,
        input.aggregate_id,
        &input.payload,
        actor_label,
    )
    .is_err()
    {
        sync_workspace_projects(state, true).await;
        verify_command_workspace_access(
            state,
            ws,
            op,
            input.project_id,
            input.aggregate_id,
            &input.payload,
            actor_label,
        )?;
    }
    if op == OperationName::CreateProject {
        input.payload.insert(
            String::from("workspace_slug"),
            serde_json::Value::String(ws.to_owned()),
        );
    }
    Ok(())
}

async fn authorize_sse_workspace(
    state: &WebAppState,
    active_ws: Option<String>,
    project_id: Option<ProjectId>,
    actor_label: &str,
) -> Result<Option<WorkspaceSseScope>, HttpApiError> {
    let Some(ws) = active_ws else {
        return Ok(None);
    };
    sync_workspace_projects(state, false).await;
    let scope = WorkspaceSseScope {
        active_workspace: ws,
        project_workspaces: Arc::clone(&state.workspace_projects),
    };
    if let Some(pid) = project_id
        && !scope.allows_project(pid)
    {
        sync_workspace_projects(state, true).await;
        if !scope.allows_project(pid) {
            tracing::warn!(
                error_code = "WORKSPACE_SCOPE_FORBIDDEN",
                actor = %actor_label,
                active_workspace = %scope.active_workspace,
                project_id = %pid,
                "Abonnement SSE refusé : project_id hors du workspace actif (AUD-P5-UNLEASH-002)"
            );
            return Err(HttpApiError::forbidden(
                "Accès refusé : abonnement SSE interdit pour un projet hors de votre workspace actif.",
            ));
        }
    }
    Ok(Some(scope))
}

async fn handle_query_operation(
    op_name: String,
    req: WebRequest,
    peer: &PeerContext,
    state: &WebAppState,
) -> Response<BoxBody<Bytes, std::io::Error>> {
    if let Err(retry_after) = state.query_limiter.check_and_record(peer.client_ip) {
        tracing::warn!(
            error_code = "QUERY_RATE_LIMITED",
            client_ip = %peer.client_ip,
            operation = op_name.as_str(),
            retry_after_secs = retry_after,
            "Rafale de requêtes /api/v1/query limitée par IP (AUD-P5-UNLEASH-014)"
        );
        return build_error_response(
            &HttpApiError::too_many_requests(
                "Trop de requêtes de lecture simultanées depuis cette adresse IP.",
                retry_after,
            ),
            peer.is_secure,
        );
    }
    let (_, session, active_ws) = match require_authenticated_session(
        req.headers(),
        req.verified_aiguard.as_ref(),
        peer,
        state,
        true,
    )
    .await
    {
        Ok(triple) => triple,
        Err(err) => return build_error_response(&err, peer.is_secure),
    };
    let op = match resolve_web_operation(&op_name, OperationKind::Query) {
        Ok(op) => op,
        Err(err) => return build_error_response(&err, peer.is_secure),
    };
    let body = match read_bounded_body(req, MAX_GUI_PAYLOAD_BYTES, state.body_read_timeout).await {
        Ok(b) => b,
        Err(err) => return build_error_response(&err, peer.is_secure),
    };
    let input: GuiQueryInput = match parse_json_body(&body, "GuiQueryInput") {
        Ok(i) => i,
        Err(err) => return build_error_response(&err, peer.is_secure),
    };
    let allowed_payload_workspaces = active_ws.as_ref().map_or(
        session.authorized_workspaces.as_slice(),
        std::slice::from_ref,
    );
    if let Err(err) = verify_payload_workspace_scope(
        &input.payload,
        allowed_payload_workspaces,
        &session.actor_label,
    ) {
        return build_error_response(&err, peer.is_secure);
    }
    let scoped_project_id = if let Some(ref ws) = active_ws {
        match authorize_query_workspace(state, ws, op, &input, &session.actor_label).await {
            Ok(pid) => pid,
            Err(err) => return build_error_response(&err, peer.is_secure),
        }
    } else {
        None
    };
    let op_actor = ipc_operator_actor_for_session(&session.actor_label);
    match state
        .core
        .execute_query_as_operator(op, input, op_actor.as_deref())
        .await
    {
        Ok(mut resp) => {
            if let Some(ws) = active_ws {
                if let Err(err) = filter_query_response_for_workspace(
                    state,
                    ws,
                    op,
                    scoped_project_id,
                    &session.actor_label,
                    &mut resp.result,
                ) {
                    return build_error_response(&err, peer.is_secure);
                }
                if op == OperationName::ListProviderProfiles
                    && scoped_project_id.is_some()
                    && !state.platform_shared_profile_ids.is_empty()
                    && !is_dedicated_confined_workspace(state)
                {
                    merge_platform_shared_provider_profiles(
                        state,
                        op_actor.as_deref(),
                        &mut resp.result,
                    )
                    .await;
                }
            }
            build_json_response(StatusCode::OK, &resp, peer.is_secure, &[], false)
        }
        Err(err) => build_error_response(&HttpApiError::from_presentation(&err), peer.is_secure),
    }
}

/// Fusionne (sans doublon) uniquement les profils actifs de `ListProviderProfiles(None)` dont
/// le `profile_id` figure dans `state.platform_shared_profile_ids` (Airgap).
/// Aucun autre profil `user/default` créé par un tenant ne peut être inclus.
async fn merge_platform_shared_provider_profiles(
    state: &WebAppState,
    op_actor: Option<&str>,
    target_result: &mut serde_json::Value,
) {
    let query_input = GuiQueryInput {
        project_id: None,
        payload: serde_json::Map::new(),
    };
    let Ok(Ok(global_resp)) = tokio::time::timeout(
        Duration::from_secs(2),
        state.core.execute_query_as_operator(
            OperationName::ListProviderProfiles,
            query_input,
            op_actor,
        ),
    )
    .await
    else {
        return;
    };
    let Some(global_items) = global_resp
        .result
        .get("profiles")
        .and_then(serde_json::Value::as_array)
        .or_else(|| {
            global_resp
                .result
                .get("items")
                .and_then(serde_json::Value::as_array)
        })
    else {
        return;
    };
    let allowed_entries: Vec<serde_json::Value> = global_items
        .iter()
        .filter(|entry| {
            let Some(obj) = entry.as_object() else {
                return false;
            };
            if !crate::models_catalog::is_provider_profile_object_active(obj) {
                return false;
            }
            obj.get("profile_id")
                .and_then(serde_json::Value::as_str)
                .and_then(|raw| uuid::Uuid::parse_str(raw.trim()).ok())
                .is_some_and(|pid| state.platform_shared_profile_ids.contains(&pid))
        })
        .cloned()
        .collect();
    if allowed_entries.is_empty() {
        return;
    }
    let Some(target_obj) = target_result.as_object_mut() else {
        return;
    };
    let profiles_key = if target_obj.contains_key("profiles") {
        "profiles"
    } else if target_obj.contains_key("items") {
        "items"
    } else {
        target_obj.insert(
            String::from("profiles"),
            serde_json::Value::Array(Vec::new()),
        );
        "profiles"
    };
    let Some(arr) = target_obj
        .get_mut(profiles_key)
        .and_then(serde_json::Value::as_array_mut)
    else {
        return;
    };
    let mut existing_ids: std::collections::HashSet<uuid::Uuid> = arr
        .iter()
        .filter_map(|item| {
            item.get("profile_id")
                .and_then(serde_json::Value::as_str)
                .and_then(|raw| uuid::Uuid::parse_str(raw.trim()).ok())
        })
        .collect();
    for entry in allowed_entries {
        if let Some(pid) = entry
            .get("profile_id")
            .and_then(serde_json::Value::as_str)
            .and_then(|raw| uuid::Uuid::parse_str(raw.trim()).ok())
            && existing_ids.insert(pid)
        {
            arr.push(entry);
        }
    }
}

fn ipc_operator_actor_for_session(actor_label: &str) -> Option<String> {
    let trimmed = actor_label.trim();
    let (prefix, rest) = if let Some(s) = trimmed.strip_prefix("oidc:") {
        ("oidc:", s)
    } else if let Some(s) = trimmed.strip_prefix("password:") {
        ("password:", s)
    } else if let Some(s) = trimmed.strip_prefix("otp:") {
        ("otp:", s)
    } else if let Some(s) = trimmed.strip_prefix("proxy:") {
        ("proxy:", s)
    } else if let Some(s) = trimmed.strip_prefix("aiguard:") {
        ("aiguard:", s)
    } else {
        return None;
    };
    if rest.is_empty() {
        return None;
    }
    if trimmed.len() <= 108 && !trimmed.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return Some(trimmed.to_owned());
    }
    let digest = sha256_digest(trimmed.as_bytes());
    let short_hex = hex::encode(digest.get(..16).unwrap_or(&digest));
    Some(format!("{prefix}sha256:{short_hex}"))
}

async fn record_command_post_effects(
    state: &WebAppState,
    actor_label: &str,
    active_ws: Option<&str>,
    create_target_project: Option<ProjectId>,
    receipt: &unleash_protocol::CommandReceipt,
    maybe_secret_meta: Option<unleash_gui_core::BeginSecretImportMeta>,
) {
    if let (Some(ws), Some(created_pid)) = (active_ws, create_target_project) {
        {
            let mut guard = state
                .workspace_projects
                .write()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            guard.insert(created_pid, ws.to_owned());
        }
        if let Some(path) = state.workspace_projects_file.clone() {
            let ws_owned = ws.to_owned();
            let _ = tokio::task::spawn_blocking(move || {
                persist_workspace_project_to_file(&path, created_pid, &ws_owned);
            })
            .await;
        }
    }
    if state.config.allow_web_secret_write_only
        && let Some(meta) = maybe_secret_meta
    {
        let accepted_at_ms = u64::try_from(receipt.accepted_at.timestamp_millis()).ok();
        let mut reg = state
            .secret_registry
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if let Err(err) = reg.register(actor_label, &meta, accepted_at_ms) {
            tracing::warn!(
                error_code = "SECRET_IMPORT_SESSION_REJECTED",
                actor = %actor_label,
                error = %err.payload.message,
                "Enregistrement session BeginSecretImport refusé"
            );
        }
    }
}

async fn handle_command_operation(
    op_name: String,
    req: WebRequest,
    peer: &PeerContext,
    state: &WebAppState,
) -> Response<BoxBody<Bytes, std::io::Error>> {
    let (_, session, active_ws) = match require_authenticated_session(
        req.headers(),
        req.verified_aiguard.as_ref(),
        peer,
        state,
        true,
    )
    .await
    {
        Ok(triple) => triple,
        Err(err) => return build_error_response(&err, peer.is_secure),
    };
    if session.read_only {
        tracing::warn!(
            error_code = "VIEWER_MUTATION_FORBIDDEN",
            actor = %session.actor_label,
            operation = op_name.as_str(),
            "Commande de mutation refusée : session Web en lecture seule (viewer, CDX-UNL-008)"
        );
        return build_error_response(
            &HttpApiError::forbidden(
                "Accès lecture seule (rôle viewer) : toute commande de mutation est interdite.",
            ),
            peer.is_secure,
        );
    }
    let op = match resolve_web_operation(&op_name, OperationKind::Command) {
        Ok(op) => op,
        Err(err) => return build_error_response(&err, peer.is_secure),
    };
    let body = match read_bounded_body(req, MAX_GUI_PAYLOAD_BYTES, state.body_read_timeout).await {
        Ok(b) => b,
        Err(err) => return build_error_response(&err, peer.is_secure),
    };
    let mut input: GuiCommandInput = match parse_json_body(&body, "GuiCommandInput") {
        Ok(i) => i,
        Err(err) => return build_error_response(&err, peer.is_secure),
    };
    let allowed_payload_workspaces = active_ws.as_ref().map_or(
        session.authorized_workspaces.as_slice(),
        std::slice::from_ref,
    );
    if let Err(err) = verify_payload_workspace_scope(
        &input.payload,
        allowed_payload_workspaces,
        &session.actor_label,
    ) {
        return build_error_response(&err, peer.is_secure);
    }
    let create_target_project = (op == OperationName::CreateProject).then(|| {
        input
            .project_id
            .unwrap_or_else(|| ProjectId::from_uuid(input.aggregate_id))
    });
    if let Some(ref ws) = active_ws
        && let Err(err) =
            authorize_command_workspace(state, ws, op, &mut input, &session.actor_label).await
    {
        return build_error_response(&err, peer.is_secure);
    }
    if op == OperationName::SetProviderProfile
        && let Err(err) =
            enforce_provider_profile_web_guards(state, &input.payload, &session.actor_label)
    {
        return build_error_response(&err, peer.is_secure);
    }
    let command_id = input.command_id;
    let op_actor = ipc_operator_actor_for_session(&session.actor_label);
    match state
        .core
        .submit_command_as_operator(op, input, op_actor.as_deref())
        .await
    {
        Ok((receipt, maybe_secret_meta)) => {
            tracing::info!(
                actor = %session.actor_label,
                operation = op.as_str(),
                command_id = %command_id,
                receipt_state = ?receipt.state,
                "Commande web exécutée"
            );
            record_command_post_effects(
                state,
                &session.actor_label,
                active_ws.as_deref(),
                create_target_project,
                &receipt,
                maybe_secret_meta,
            )
            .await;
            build_json_response(StatusCode::OK, &receipt, peer.is_secure, &[], false)
        }
        Err(err) => build_error_response(&HttpApiError::from_presentation(&err), peer.is_secure),
    }
}

async fn handle_markdown(
    req: WebRequest,
    peer: &PeerContext,
    state: &WebAppState,
) -> Response<BoxBody<Bytes, std::io::Error>> {
    if let Err(err) = require_authenticated_session(
        req.headers(),
        req.verified_aiguard.as_ref(),
        peer,
        state,
        true,
    )
    .await
    {
        return build_error_response(&err, peer.is_secure);
    }
    let body = match read_bounded_body(req, MAX_GUI_PAYLOAD_BYTES, state.body_read_timeout).await {
        Ok(b) => b,
        Err(err) => return build_error_response(&err, peer.is_secure),
    };
    let input: GuiMarkdownInput = match parse_json_body(&body, "GuiMarkdownInput") {
        Ok(i) => i,
        Err(err) => return build_error_response(&err, peer.is_secure),
    };
    match parse_markdown_ast(&input.markdown) {
        Ok(ast) => build_json_response(StatusCode::OK, &ast, peer.is_secure, &[], false),
        Err(err) => build_error_response(&HttpApiError::from_presentation(&err), peer.is_secure),
    }
}

async fn handle_sse_events(
    req: WebRequest,
    peer: &PeerContext,
    state: &WebAppState,
) -> Response<BoxBody<Bytes, std::io::Error>> {
    let query_ws = req.uri().query().and_then(|q| {
        url::form_urlencoded::parse(q.as_bytes()).find_map(|(k, v)| {
            let trimmed = v.trim();
            if k == "workspace" && !trimmed.is_empty() {
                Some(trimmed.to_owned())
            } else {
                None
            }
        })
    });
    let (_, session, active_ws) = match require_authenticated_session_with_workspace(
        req.headers(),
        req.verified_aiguard.as_ref(),
        query_ws.as_deref(),
        peer,
        state,
        true,
        true,
    )
    .await
    {
        Ok(triple) => triple,
        Err(err) => return build_error_response(&err, peer.is_secure),
    };
    let parsed = match parse_sse_request(req.uri().query(), req.headers()) {
        Ok(p) => p,
        Err(err) => return build_error_response(&err, peer.is_secure),
    };
    let sse_scope = match authorize_sse_workspace(
        state,
        active_ws,
        parsed.subscribe_input.project_id,
        &session.actor_label,
    )
    .await
    {
        Ok(scope) => scope,
        Err(err) => return build_error_response(&err, peer.is_secure),
    };

    let (sink, rx) = SseEventSink::pair_scoped(sse_scope);
    let (_cursor, lease) = match state
        .core
        .subscribe_events_with_sink(
            session.session_id.clone(),
            parsed.subscribe_input,
            parsed.resume_cursor,
            sink,
        )
        .await
    {
        Ok(res) => res,
        Err(PresentationError::StreamCancelled) => {
            let err = if state.sessions.contains_session_id(&session.session_id) {
                HttpApiError::service_unavailable("Abonnement SSE interrompu avant ouverture.")
            } else {
                HttpApiError::unauthorized("Session révoquée ou expirée.")
            };
            return build_error_response(&err, peer.is_secure);
        }
        Err(err) => {
            return build_error_response(&HttpApiError::from_presentation(&err), peer.is_secure);
        }
    };

    let session_live: Box<dyn Fn() -> bool + Send + Sync> =
        if matches!(state.auth, AuthRuntime::PersistentConfinedUi(_)) {
            Box::new(|| true)
        } else {
            let sessions = Arc::clone(&state.sessions);
            let session_id = session.session_id.clone();
            Box::new(move || sessions.contains_session_id(&session_id))
        };
    let body = SseBody::into_boxed(
        rx,
        lease,
        state.heartbeat_interval,
        state.shutdown_rx.clone(),
        session_live,
    );
    let mut response = Response::new(body);
    *response.status_mut() = StatusCode::OK;
    let headers = response.headers_mut();
    headers.insert(
        CONTENT_TYPE,
        HeaderValue::from_static("text/event-stream; charset=utf-8"),
    );
    headers.insert(
        CACHE_CONTROL,
        HeaderValue::from_static("no-cache, no-transform"),
    );
    headers.insert(
        HeaderName::from_static("x-accel-buffering"),
        HeaderValue::from_static("no"),
    );
    apply_security_headers(headers, peer.is_secure, false);
    response
}

#[cfg(test)]
mod cldb_404_tests;

#[cfg(test)]
mod m314_security_audit_tests;

#[cfg(test)]
mod m321_suite_tests;

async fn handle_secret_import_write_only(
    req: WebRequest,
    peer: &PeerContext,
    state: &WebAppState,
) -> Response<BoxBody<Bytes, std::io::Error>> {
    if !state.config.allow_web_secret_write_only {
        return build_error_response(
            &HttpApiError::not_found("Route d'import de secrets write-only désactivée."),
            peer.is_secure,
        );
    }
    if !peer.is_secure {
        return build_error_response(
            &HttpApiError::upgrade_required(
                "HTTPS strict requis pour l'import de secrets write-only.",
            ),
            false,
        );
    }
    let (_, session, _) = match require_authenticated_session(
        req.headers(),
        req.verified_aiguard.as_ref(),
        peer,
        state,
        true,
    )
    .await
    {
        Ok(triple) => triple,
        Err(err) => return build_error_response(&err, peer.is_secure),
    };
    if session.read_only {
        tracing::warn!(
            error_code = "VIEWER_SECRET_IMPORT_FORBIDDEN",
            actor = %session.actor_label,
            "Import de secret refusé : session Web en lecture seule (viewer, CDX-UNL-008)"
        );
        return build_error_response(
            &HttpApiError::forbidden(
                "Accès lecture seule (rôle viewer) : l'import de secrets est interdit.",
            ),
            peer.is_secure,
        );
    }
    let body =
        match read_bounded_body(req, MAX_SECRET_IMPORT_BODY_BYTES, state.body_read_timeout).await {
            Ok(b) => Zeroizing::new(b),
            Err(err) => return build_error_response(&err, peer.is_secure),
        };
    let payload: WebSecretImportRequest = match serde_json::from_slice(&body) {
        Ok(p) => p,
        Err(_) => {
            return build_error_response(
                &HttpApiError::bad_request("Charge utile JSON d'import secret invalide."),
                peer.is_secure,
            );
        }
    };
    drop(body);

    match execute_write_only_secret_import(
        &state.secret_registry,
        &state.keyring,
        &session.actor_label,
        payload,
    )
    .await
    {
        Ok(outcome) => build_json_response(StatusCode::OK, &outcome, peer.is_secure, &[], false),
        Err(err) => build_error_response(&err, peer.is_secure),
    }
}

async fn handle_static_asset(
    path: String,
    is_secure: bool,
    state: &WebAppState,
    head_only: bool,
) -> Response<BoxBody<Bytes, std::io::Error>> {
    let assets = state.assets.clone();
    let base_path = state.base_path.clone();
    let resolved = match tokio::task::spawn_blocking(move || {
        assets.resolve_with_base_path(&path, base_path.as_deref())
    })
    .await
    {
        Ok(res) => res,
        Err(_) => Err(HttpApiError::internal(
            "Tâche de lecture d'asset statique interrompue.",
        )),
    };
    match resolved {
        Ok(asset) => {
            let len = asset.bytes.len();
            let body = if head_only {
                full_body(Bytes::new())
            } else {
                full_body(Bytes::from(asset.bytes))
            };
            let mut resp = Response::new(body);
            *resp.status_mut() = StatusCode::OK;
            let headers = resp.headers_mut();
            headers.insert(CONTENT_TYPE, HeaderValue::from_static(asset.content_type));
            headers.insert(CACHE_CONTROL, HeaderValue::from_static(asset.cache_control));
            if let Ok(len_val) = HeaderValue::from_str(&len.to_string()) {
                headers.insert(CONTENT_LENGTH, len_val);
            }
            apply_security_headers(headers, is_secure, false);
            resp
        }
        Err(err) => build_error_response(&err, is_secure),
    }
}

fn resolve_web_operation(
    raw_name: &str,
    expected_kind: OperationKind,
) -> Result<OperationName, HttpApiError> {
    let Ok(op) = raw_name.parse::<OperationName>() else {
        return Err(HttpApiError::not_found("Opération inconnue."));
    };
    if !op.is_exposed_to_gui() || FORBIDDEN_GUI_OPERATIONS.contains(&op) {
        return Err(HttpApiError::forbidden(format!(
            "Opération interdite sur l'interface Web : {}",
            op.as_str()
        )));
    }
    ensure_operation_kind(op, expected_kind)
        .map_err(|err| HttpApiError::from_presentation(&err))?;
    Ok(op)
}

async fn read_bounded_incoming(
    headers: &HeaderMap,
    mut body: Incoming,
    max_bytes: usize,
    read_timeout: Duration,
) -> Result<Vec<u8>, HttpApiError> {
    if let Some(len_hdr) = headers.get(CONTENT_LENGTH)
        && let Ok(len_str) = len_hdr.to_str()
        && let Ok(declared) = len_str.trim().parse::<usize>()
        && declared > max_bytes
    {
        return Err(HttpApiError::payload_too_large(max_bytes));
    }

    let read_fut = async {
        let mut out = Vec::new();
        while let Some(frame_res) = body.frame().await {
            let frame = frame_res.map_err(|_| {
                HttpApiError::bad_request("Lecture du corps de requête interrompue.")
            })?;
            if let Some(data) = frame.data_ref() {
                if out.len().saturating_add(data.len()) > max_bytes {
                    return Err(HttpApiError::payload_too_large(max_bytes));
                }
                out.extend_from_slice(data);
            }
        }
        Ok(out)
    };
    tokio::time::timeout(read_timeout, read_fut)
        .await
        .map_err(|_| {
            HttpApiError::request_timeout(
                "Délai maximal de lecture du corps de requête HTTP dépassé.",
            )
        })?
}

async fn read_bounded_body(
    req: WebRequest,
    max_bytes: usize,
    read_timeout: Duration,
) -> Result<Vec<u8>, HttpApiError> {
    match req.body {
        RequestBody::Buffered(bytes) => {
            if bytes.len() > max_bytes {
                return Err(HttpApiError::payload_too_large(max_bytes));
            }
            Ok(bytes)
        }
        RequestBody::Incoming(incoming) => {
            read_bounded_incoming(&req.parts.headers, incoming, max_bytes, read_timeout).await
        }
    }
}

fn full_body(bytes: Bytes) -> BoxBody<Bytes, std::io::Error> {
    Full::new(bytes).map_err(|never| match never {}).boxed()
}

fn build_json_response<T: serde::Serialize>(
    status: StatusCode,
    value: &T,
    is_secure: bool,
    set_cookies: &[String],
    clear_site_data: bool,
) -> Response<BoxBody<Bytes, std::io::Error>> {
    let bytes = serde_json::to_vec(value)
        .unwrap_or_else(|_| b"{\"code\":\"InternalFailure\",\"reason_code\":null,\"retry_class\":\"never\",\"message\":\"Erreur JSON\"}".to_vec());
    let mut resp = Response::new(full_body(Bytes::from(bytes)));
    *resp.status_mut() = status;
    let headers = resp.headers_mut();
    headers.insert(
        CONTENT_TYPE,
        HeaderValue::from_static("application/json; charset=utf-8"),
    );
    headers.insert(CACHE_CONTROL, HeaderValue::from_static("no-store"));
    append_set_cookies(headers, set_cookies);
    apply_security_headers(headers, is_secure, clear_site_data);
    resp
}

fn build_redirect_response(
    location: &str,
    is_secure: bool,
    set_cookies: &[String],
) -> Response<BoxBody<Bytes, std::io::Error>> {
    let mut resp = Response::new(full_body(Bytes::new()));
    *resp.status_mut() = StatusCode::FOUND;
    let headers = resp.headers_mut();
    if let Ok(loc_val) = HeaderValue::from_str(location) {
        headers.insert(LOCATION, loc_val);
    }
    headers.insert(CACHE_CONTROL, HeaderValue::from_static("no-store"));
    append_set_cookies(headers, set_cookies);
    apply_security_headers(headers, is_secure, false);
    resp
}

fn build_error_response(
    err: &HttpApiError,
    is_secure: bool,
) -> Response<BoxBody<Bytes, std::io::Error>> {
    build_error_response_with_cookies(err, is_secure, &[])
}

fn build_error_response_with_cookies(
    err: &HttpApiError,
    is_secure: bool,
    set_cookies: &[String],
) -> Response<BoxBody<Bytes, std::io::Error>> {
    build_problem_response(err, is_secure, set_cookies)
}

const OIDC_ERROR_PAGE_CSS: &str = "\
:root{color-scheme:light dark;--bg:#F8FAFC;--card:#FFFFFF;--border:#E2E8F0;--fg:#0F172A;--muted:#475569;--accent:#0F172A;--accent-hover:#1E293B;--accent-fg:#FFFFFF;--volt:#E2FA66;--focus:#0F172A;--focus-ring:rgba(226,250,102,.65);--badge-bg:#FEF2F2;--badge-fg:#B91C1C;--badge-bd:#DC2626}\
@media (prefers-color-scheme:dark){:root{--bg:#0B0F14;--card:#131A24;--border:#253244;--fg:#F8FAFC;--muted:#94A3B8;--accent:#E2FA66;--accent-hover:#C5DE3B;--accent-fg:#090D16;--volt:#E2FA66;--focus:#E2FA66;--focus-ring:rgba(226,250,102,.34);--badge-bg:#35121B;--badge-fg:#FCA5A5;--badge-bd:#F87171}}\
*{box-sizing:border-box}body{margin:0;min-height:100vh;display:grid;place-items:center;padding:24px;background:var(--bg);color:var(--fg);font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Inter,Roboto,sans-serif;line-height:1.5}\
main{position:relative;overflow:hidden;width:100%;max-width:460px;background:var(--card);border:1px solid var(--border);border-radius:10px;padding:32px;box-shadow:none}\
main::before{content:'';position:absolute;inset:0 0 auto 0;height:4px;background:var(--volt)}\
.brand{display:flex;align-items:center;gap:10px;font-weight:700;font-size:15px;letter-spacing:.02em;color:var(--fg);margin-bottom:20px}\
.dot{width:10px;height:10px;border-radius:2px;background:var(--volt);display:inline-block}\
.badge{display:inline-flex;align-items:center;padding:4px 10px;border-radius:999px;font-size:12px;font-weight:600;background:var(--badge-bg);color:var(--badge-fg);border:1px solid var(--badge-bd);margin-bottom:14px}\
h1{margin:0 0 10px;font-size:21px;line-height:1.3;font-weight:700}\
p{margin:0 0 24px;color:var(--muted);font-size:14.5px}\
.actions{display:flex;gap:12px;flex-wrap:wrap}\
a.btn{display:inline-flex;align-items:center;justify-content:center;padding:10px 18px;border-radius:8px;background:var(--accent);color:var(--accent-fg);text-decoration:none;font-weight:600;font-size:14px}\
a.btn:hover{background:var(--accent-hover);box-shadow:0 0 0 2px var(--volt)}\
a.btn:focus-visible{outline:2px solid var(--focus);outline-offset:2px;box-shadow:0 0 0 4px var(--focus-ring)}";

fn accept_prefers_html(headers: &HeaderMap) -> bool {
    let mut html_q: f32 = 0.0;
    let mut json_q: f32 = 0.0;
    for val in headers.get_all(ACCEPT) {
        let Ok(raw) = val.to_str() else {
            continue;
        };
        for item in raw.split(',') {
            let mut parts = item.split(';');
            let Some(media) = parts.next().map(str::trim) else {
                continue;
            };
            let mut q: f32 = 1.0;
            for param in parts {
                let trimmed = param.trim();
                if let Some(q_val) = trimmed
                    .strip_prefix("q=")
                    .or_else(|| trimmed.strip_prefix("Q="))
                    && let Ok(parsed) = q_val.trim().parse::<f32>()
                    && (0.0..=1.0).contains(&parsed)
                {
                    q = parsed;
                }
            }
            if media.eq_ignore_ascii_case("text/html") && q > html_q {
                html_q = q;
            } else if (media.eq_ignore_ascii_case("application/json")
                || media.eq_ignore_ascii_case("application/problem+json"))
                && q > json_q
            {
                json_q = q;
            }
        }
    }
    html_q > 0.0 && html_q >= json_q
}

fn build_oidc_callback_error_response(
    req_headers: &HeaderMap,
    err: &HttpApiError,
    is_secure: bool,
    set_cookies: &[String],
    base_path: Option<&str>,
) -> Response<BoxBody<Bytes, std::io::Error>> {
    if !accept_prefers_html(req_headers) {
        return build_error_response_with_cookies(err, is_secure, set_cookies);
    }

    let (badge, title, detail) = match err.status {
        StatusCode::FORBIDDEN => (
            "403 · Accès refusé",
            "Autorisation requise pour cet espace Unleash",
            "Votre compte SSO a bien été authentifié, mais il ne dispose pas du rôle ou de l'autorisation requise pour accéder à cette instance. Contactez votre administrateur ou utilisez un compte habilité.",
        ),
        StatusCode::UNAUTHORIZED => (
            "401 · Session SSO invalide",
            "Authentification SSO interrompue",
            "La transaction de connexion SSO est expirée, déjà utilisée ou invalide. Relancez la connexion depuis la page d'accueil Unleash.",
        ),
        _ => (
            "Erreur SSO",
            "Connexion SSO momentanément indisponible",
            "L'authentification auprès du fournisseur d'identité n'a pas pu aboutir. Réessayez depuis la page d'accueil Unleash.",
        ),
    };

    let login_href = with_configured_base_path(base_path, "/");
    let html = format!(
        "<!doctype html><html lang=\"fr\"><head><meta charset=\"utf-8\">\
         <meta name=\"viewport\" content=\"width=device-width,initial-scale=1\">\
         <title>{title} — OVPT Unleash</title>\
         <style>{OIDC_ERROR_PAGE_CSS}</style></head>\
         <body><main role=\"alert\" data-testid=\"oidc-error-page\">\
         <div class=\"brand\"><span class=\"dot\" aria-hidden=\"true\"></span><span>OVPT Unleash</span></div>\
         <div class=\"badge\" data-testid=\"oidc-error-badge\">{badge}</div>\
         <h1>{title}</h1>\
         <p>{detail}</p>\
         <div class=\"actions\"><a class=\"btn\" href=\"{login_href}\" data-testid=\"oidc-error-return-link\">Retour à la connexion</a></div>\
         </main></body></html>"
    );

    let style_hash = BASE64_STANDARD.encode(sha256_digest(OIDC_ERROR_PAGE_CSS.as_bytes()));
    let strict_html_csp = format!(
        "default-src 'none'; style-src 'sha256-{style_hash}'; img-src 'self' data:; base-uri 'none'; frame-ancestors 'none'; object-src 'none'; form-action 'self'"
    );

    let mut resp = Response::new(full_body(Bytes::from(html)));
    *resp.status_mut() = err.status;
    let headers = resp.headers_mut();
    headers.insert(
        CONTENT_TYPE,
        HeaderValue::from_static("text/html; charset=utf-8"),
    );
    headers.insert(CACHE_CONTROL, HeaderValue::from_static("no-store"));
    append_set_cookies(headers, set_cookies);
    apply_security_headers(headers, is_secure, false);
    if let Ok(csp_val) = HeaderValue::from_str(&strict_html_csp) {
        headers.insert(CONTENT_SECURITY_POLICY, csp_val);
    }
    if let Some(secs) = err.retry_after_secs
        && let Ok(val) = HeaderValue::from_str(&secs.to_string())
    {
        headers.insert(RETRY_AFTER, val);
    }
    resp
}

fn append_set_cookies(headers: &mut HeaderMap, cookies: &[String]) {
    for cookie in cookies {
        if let Ok(val) = HeaderValue::from_str(cookie) {
            headers.append(SET_COOKIE, val);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};
    use tokio::sync::oneshot;

    #[tokio::test]
    async fn astra_134_serve_http1_drains_inflight_response_on_shutdown() {
        let (mut client, server_stream) = tokio::io::duplex(4096);
        let (shutdown_tx, shutdown_rx) = watch::channel(false);
        let (entered_tx, entered_rx) = oneshot::channel::<()>();
        let (release_tx, release_rx) = oneshot::channel::<()>();
        let entered_slot = Arc::new(Mutex::new(Some(entered_tx)));
        let release_slot = Arc::new(Mutex::new(Some(release_rx)));

        let server_task = tokio::spawn(async move {
            let svc = service_fn(move |_req: Request<Incoming>| {
                let entered_slot = Arc::clone(&entered_slot);
                let release_slot = Arc::clone(&release_slot);
                async move {
                    let entered_tx = entered_slot.lock().expect("entered lock").take();
                    if let Some(tx) = entered_tx {
                        let _ = tx.send(());
                    }
                    let release_rx = release_slot.lock().expect("release lock").take();
                    if let Some(rx) = release_rx {
                        let _ = rx.await;
                    }
                    Ok::<_, std::convert::Infallible>(Response::new(full_body(Bytes::from_static(
                        b"drained-ok",
                    ))))
                }
            });
            serve_http1(server_stream, svc, shutdown_rx).await;
        });

        client
            .write_all(b"GET /api/v1/healthz HTTP/1.1\r\nHost: localhost\r\nConnection: keep-alive\r\n\r\n")
            .await
            .expect("write request");

        // Wait until the handler is actively processing the request, then trigger shutdown.
        entered_rx.await.expect("handler entered");
        shutdown_tx.send(true).expect("signal shutdown");
        tokio::task::yield_now().await;
        assert!(
            !server_task.is_finished(),
            "serve_http1 must not abort while an HTTP response is still in flight"
        );

        // Release the handler and verify the complete HTTP response is delivered before close.
        release_tx.send(()).expect("release handler");
        let mut response = Vec::new();
        tokio::time::timeout(Duration::from_secs(2), client.read_to_end(&mut response))
            .await
            .expect("client must observe response + clean EOF")
            .expect("read response");
        let response_text = String::from_utf8(response).expect("utf8 response");
        assert!(
            response_text.starts_with("HTTP/1.1 200 OK\r\n"),
            "unexpected status line: {response_text}"
        );
        assert!(
            response_text.ends_with("drained-ok"),
            "in-flight body must be fully drained: {response_text}"
        );
        tokio::time::timeout(Duration::from_secs(2), server_task)
            .await
            .expect("server task finishes cleanly")
            .expect("no panic");
    }

    #[tokio::test]
    async fn astra_134_serve_http1_closes_idle_keepalive_on_shutdown() {
        let (mut client, server_stream) = tokio::io::duplex(4096);
        let (shutdown_tx, shutdown_rx) = watch::channel(false);

        let server_task = tokio::spawn(async move {
            let svc = service_fn(|_req: Request<Incoming>| async move {
                Ok::<_, std::convert::Infallible>(Response::new(full_body(Bytes::from_static(
                    b"pong",
                ))))
            });
            serve_http1(server_stream, svc, shutdown_rx).await;
        });

        client
            .write_all(b"GET /ping HTTP/1.1\r\nHost: localhost\r\nConnection: keep-alive\r\n\r\n")
            .await
            .expect("write ping");
        let mut buf = [0_u8; 512];
        let n = tokio::time::timeout(Duration::from_secs(2), client.read(&mut buf))
            .await
            .expect("read ping response")
            .expect("read ok");
        assert!(
            String::from_utf8_lossy(buf.get(..n).unwrap_or_default()).ends_with("pong"),
            "keep-alive response expected"
        );

        // Connection is now idle keep-alive: signaling shutdown must close it immediately.
        shutdown_tx.send(true).expect("signal shutdown");
        let mut tail = Vec::new();
        let eof = tokio::time::timeout(Duration::from_secs(2), client.read_to_end(&mut tail))
            .await
            .expect("idle keep-alive must close promptly on shutdown")
            .expect("eof");
        assert_eq!(eof, 0);
        tokio::time::timeout(Duration::from_secs(2), server_task)
            .await
            .expect("server task exits")
            .expect("no panic");
    }

    #[test]
    fn m132_local_only_enforced_detects_airgap_env_flags() {
        assert!(!is_local_only_enforced_from(None, None, None, &[]));
        assert!(!is_local_only_enforced_from(
            Some("cloud"),
            Some("true"),
            Some("true"),
            &[]
        ));
        assert!(is_local_only_enforced_from(Some("airgap"), None, None, &[]));
        assert!(is_local_only_enforced_from(Some("AIRGAP"), None, None, &[]));
        assert!(is_local_only_enforced_from(None, Some("false"), None, &[]));
        assert!(is_local_only_enforced_from(None, Some("0"), None, &[]));
        assert!(is_local_only_enforced_from(None, None, Some("false"), &[]));
        assert!(is_local_only_enforced_from(None, None, Some("no"), &[]));
    }

    #[test]
    fn m139_local_only_enforced_detects_confined_airgap_endpoints() {
        // Endpoints Cloud ou chemin contenant "airgap" : jamais classés Airgap
        assert!(!is_local_only_enforced_from(
            None,
            None,
            None,
            &[
                Some("https://engine-v1.ovpt-aifm.svc.cluster.local:8447"),
                Some("https://gateway.ai-guard.svc.cluster.local:8443"),
                Some("https://aifm.dev.k8s.home.arpa/airgap-docs"),
                Some("https://myairgap.example.com"),
            ]
        ));
        // Endpoints confinés Airgap (C14, GuardPort, return_url ou public_origin)
        assert!(is_local_only_enforced_from(
            None,
            None,
            None,
            &[Some(
                "https://engine-v1.ovpt-aifm-airgap.svc.cluster.local:8447"
            )]
        ));
        assert!(is_local_only_enforced_from(
            None,
            None,
            None,
            &[Some(
                "https://gateway.ai-guard-airgap.svc.cluster.local:8443"
            )]
        ));
        assert!(is_local_only_enforced_from(
            None,
            None,
            None,
            &[Some("https://aifm-airgap.qa.k8s.home.arpa/")]
        ));
        assert!(is_local_only_enforced_from(
            None,
            None,
            None,
            &[Some("https://ws-ai-guard-airgap.dev.k8s.home.arpa")]
        ));
    }

    #[test]
    fn obs_m76_05_oidc_error_page_uses_canonical_ovpt_palette() {
        let css = OIDC_ERROR_PAGE_CSS.to_ascii_lowercase();
        for forbidden in [
            "#0f766e", "#14b8a6", "#151713", "#161714", "#1c1f19", "#272b23", "#e2f471", "#d6ea56",
            "#c8de44", "#efffa1", "#171b07", "#2563eb", "#3b82f6", "#1d4ed8", "#60a5fa", "#5555ff",
            "#8a8aff",
        ] {
            assert!(
                !css.contains(forbidden),
                "couleur héritée/interdite ({forbidden}) détectée dans OIDC_ERROR_PAGE_CSS"
            );
        }
        assert!(
            css.contains("#f8fafc")
                && css.contains("#0f172a")
                && css.contains("#ffffff")
                && css.contains("#e2fa66"),
            "tokens Light Encre Noire + Volt OVPT v2.1 attendus dans OIDC_ERROR_PAGE_CSS"
        );
        assert!(
            css.contains("#0b0f14")
                && css.contains("#131a24")
                && css.contains("#090d16")
                && css.contains("box-shadow:none"),
            "mode sombre OVPT v2.1 (#0B0F14/#131A24/#E2FA66/#090D16) et box-shadow:none attendus"
        );
    }

    #[test]
    fn aui_3835_persistent_workspace_fallback_label_uses_french_and_preserves_custom() {
        assert_eq!(
            resolve_persistent_workspace_label(None),
            "Espace persistant"
        );
        assert_eq!(
            resolve_persistent_workspace_label(Some("")),
            "Espace persistant"
        );
        assert_eq!(
            resolve_persistent_workspace_label(Some("   \t  ")),
            "Espace persistant"
        );
        assert_eq!(
            resolve_persistent_workspace_label(Some("  Atelier Comptabilité  ")),
            "Atelier Comptabilité"
        );
    }

    #[tokio::test]
    async fn aui_3846_env_skills_dir_beats_workspace_dir_and_loads_catalog() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let env_skills_dir = tmp.path().join("env-skills");
        let env_ws_dir = tmp.path().join("env-workspace");
        let ws_derived_skills_dir = env_ws_dir.join(".unleash/skills");

        std::fs::create_dir_all(env_skills_dir.join("from-env-skills-dir")).expect("mkdir");
        std::fs::write(
            env_skills_dir.join("from-env-skills-dir/SKILL.md"),
            "# From UNLEASH_SKILLS_DIR\n",
        )
        .expect("write env skill");
        std::fs::create_dir_all(ws_derived_skills_dir.join("from-workspace-dir")).expect("mkdir");
        std::fs::write(
            ws_derived_skills_dir.join("from-workspace-dir/SKILL.md"),
            "# From WORKSPACE_DIR\n",
        )
        .expect("write ws skill");

        let env_skills_str = env_skills_dir.display().to_string();
        let env_ws_str = env_ws_dir.display().to_string();

        // 1. Les deux variables ensemble + options par défaut : UNLEASH_SKILLS_DIR prime sur WORKSPACE_DIR.
        let ctx_both = init_workspace_runtime_context_with_env(
            WorkspaceRuntimeOptions::default(),
            None,
            true,
            |key| match key {
                "UNLEASH_SKILLS_DIR" => Some(env_skills_str.clone()),
                "WORKSPACE_DIR" => Some(env_ws_str.clone()),
                _ => None,
            },
        );
        assert_eq!(
            ctx_both.workspace_dir.as_deref(),
            Some(env_ws_dir.as_path())
        );
        assert_eq!(
            ctx_both.skills_sync.skills_dir(),
            Some(env_skills_dir.as_path())
        );
        let catalog = ctx_both.skills_sync.read_synced_catalog().await;
        assert_eq!(
            catalog.skills.first().map(|s| s.id.as_str()),
            Some("from-env-skills-dir"),
            "le catalogue doit lire UNLEASH_SKILLS_DIR plutôt que WORKSPACE_DIR/.unleash/skills"
        );

        // 2. WORKSPACE_DIR isolée -> repli <WORKSPACE_DIR>/.unleash/skills.
        let ctx_ws_only = init_workspace_runtime_context_with_env(
            WorkspaceRuntimeOptions::default(),
            None,
            true,
            |key| (key == "WORKSPACE_DIR").then(|| env_ws_str.clone()),
        );
        assert_eq!(
            ctx_ws_only.skills_sync.skills_dir(),
            Some(ws_derived_skills_dir.as_path())
        );
        let derived_catalog = ctx_ws_only.skills_sync.read_synced_catalog().await;
        assert_eq!(
            derived_catalog.skills.first().map(|s| s.id.as_str()),
            Some("from-workspace-dir")
        );
    }

    #[test]
    fn aui_3846_explicit_overrides_and_isolated_env_variables() {
        let env_skills = PathBuf::from("/env/skills");
        let env_ws = PathBuf::from("/env/workspace");
        let explicit_skills = PathBuf::from("/explicit/skills");
        let explicit_ws = PathBuf::from("/explicit/workspace");

        // 1. UNLEASH_SKILLS_DIR isolée.
        let ctx_skills_only = init_workspace_runtime_context_with_env(
            WorkspaceRuntimeOptions::default(),
            None,
            true,
            |key| (key == "UNLEASH_SKILLS_DIR").then(|| env_skills.display().to_string()),
        );
        assert_eq!(ctx_skills_only.workspace_dir, None);
        assert_eq!(
            ctx_skills_only.skills_sync.skills_dir(),
            Some(env_skills.as_path())
        );

        // 2. Surcharge explicite ws_opts.skills_dir -> prime sur UNLEASH_SKILLS_DIR et workspace_dir.
        let ctx_explicit_skills = init_workspace_runtime_context_with_env(
            WorkspaceRuntimeOptions {
                skills_dir: Some(explicit_skills.clone()),
                workspace_dir: Some(explicit_ws.clone()),
                ..WorkspaceRuntimeOptions::default()
            },
            None,
            true,
            |key| match key {
                "UNLEASH_SKILLS_DIR" => Some(env_skills.display().to_string()),
                "WORKSPACE_DIR" => Some(env_ws.display().to_string()),
                _ => None,
            },
        );
        assert_eq!(
            ctx_explicit_skills.skills_sync.skills_dir(),
            Some(explicit_skills.as_path())
        );

        // 3. ws_opts.workspace_dir explicite sans ws_opts.skills_dir :
        //    - avec UNLEASH_SKILLS_DIR -> UNLEASH_SKILLS_DIR prime ;
        //    - sans UNLEASH_SKILLS_DIR -> ws_opts.workspace_dir/.unleash/skills prime sur env WORKSPACE_DIR.
        let ctx_ws_with_env_skills = init_workspace_runtime_context_with_env(
            WorkspaceRuntimeOptions {
                workspace_dir: Some(explicit_ws.clone()),
                ..WorkspaceRuntimeOptions::default()
            },
            None,
            true,
            |key| match key {
                "UNLEASH_SKILLS_DIR" => Some(env_skills.display().to_string()),
                "WORKSPACE_DIR" => Some(env_ws.display().to_string()),
                _ => None,
            },
        );
        assert_eq!(
            ctx_ws_with_env_skills.skills_sync.skills_dir(),
            Some(env_skills.as_path())
        );

        let ctx_ws_no_env_skills = init_workspace_runtime_context_with_env(
            WorkspaceRuntimeOptions {
                workspace_dir: Some(explicit_ws.clone()),
                ..WorkspaceRuntimeOptions::default()
            },
            None,
            true,
            |key| (key == "WORKSPACE_DIR").then(|| env_ws.display().to_string()),
        );
        assert_eq!(
            ctx_ws_no_env_skills.skills_sync.skills_dir(),
            Some(explicit_ws.join(".unleash/skills").as_path())
        );
    }

    async fn read_ipc_frame(stream: &mut tokio::net::UnixStream) -> Option<String> {
        let mut hdr = [0_u8; 4];
        if stream.read_exact(&mut hdr).await.is_err() {
            return None;
        }
        let len = u32::from_be_bytes(hdr) as usize;
        if len > unleash_protocol::MAX_FRAME_BYTES {
            return None;
        }
        let mut buf = vec![0_u8; len];
        if stream.read_exact(&mut buf).await.is_err() {
            return None;
        }
        String::from_utf8(buf).ok()
    }

    fn spawn_minimal_health_daemon() -> (tempfile::TempDir, PathBuf, tokio::task::JoinHandle<()>) {
        use tokio::net::UnixListener;
        use unleash_domain::{
            AuthorityGeneration, DaemonEpoch, DaemonInstanceId, Sequence, StreamId,
        };
        use unleash_platform::{
            bind_private_unix_listener, ensure_private_rendezvous_dir, verify_same_uid_peer,
        };
        use unleash_protocol::{
            EventCursor, HelloRequest, HelloResponse, MAX_FRAME_BYTES, ProtocolVersion,
            QueryEnvelope, QueryResponse, from_json_str_strict,
        };

        let sandbox = unleash_testkit::local_test_dir("web-probe-daemon").expect("local sandbox");
        let rdv = sandbox.path().join("rdv");
        ensure_private_rendezvous_dir(&rdv).expect("rdv");
        let socket_path = rdv.join("daemon.sock");
        let std_listener = bind_private_unix_listener(&socket_path).expect("bind unix");
        std_listener.set_nonblocking(true).expect("nonblocking");
        let listener = UnixListener::from_std(std_listener).expect("tokio unix listener");

        let handle = tokio::spawn(async move {
            let stream_id = StreamId::from_u128(0x0310_0007);
            while let Ok((mut stream, _)) = listener.accept().await {
                tokio::spawn(async move {
                    if verify_same_uid_peer(&stream).is_err() {
                        return;
                    }
                    let Some(hello_raw) = read_ipc_frame(&mut stream).await else {
                        return;
                    };
                    if from_json_str_strict::<HelloRequest>(&hello_raw).is_err() {
                        return;
                    }
                    let hello_resp = HelloResponse {
                        protocol_version: ProtocolVersion,
                        authority_generation: AuthorityGeneration::from_u128(0x0310_0001),
                        daemon_epoch: DaemonEpoch::new(1),
                        daemon_instance_id: DaemonInstanceId::from_u128(0x0310_0002),
                        stream_id,
                        max_frame_bytes: u32::try_from(MAX_FRAME_BYTES).expect("u32"),
                        suggested_segment_bytes: 32 * 1024,
                        idempotency_retention_seconds: 604_800,
                        capabilities: vec![String::from("core_v2")],
                    };
                    let Ok(bytes) = serde_json::to_vec(&hello_resp) else {
                        return;
                    };
                    let Ok(len) = u32::try_from(bytes.len()) else {
                        return;
                    };
                    if stream.write_all(&len.to_be_bytes()).await.is_err()
                        || stream.write_all(&bytes).await.is_err()
                    {
                        return;
                    }
                    while let Some(raw) = read_ipc_frame(&mut stream).await {
                        let Ok(query) = from_json_str_strict::<QueryEnvelope>(&raw) else {
                            break;
                        };
                        let resp = QueryResponse {
                            request_id: query.request_id,
                            watermark: Some(EventCursor::new(stream_id, Sequence::new(1))),
                            result: serde_json::json!({
                                "query_type": query.query_type,
                                "mode": "ready",
                                "snapshot_seq": 1,
                            }),
                        };
                        let Ok(out) = serde_json::to_vec(&resp) else {
                            break;
                        };
                        let Ok(out_len) = u32::try_from(out.len()) else {
                            break;
                        };
                        if stream.write_all(&out_len.to_be_bytes()).await.is_err()
                            || stream.write_all(&out).await.is_err()
                        {
                            break;
                        }
                    }
                });
            }
        });
        (sandbox, socket_path, handle)
    }

    async fn assert_probe_200_json(http: &reqwest::Client, url: &str) {
        let resp = http
            .get(url)
            .header("user-agent", "kube-probe/1.31")
            .send()
            .await
            .expect("GET probe");
        assert_eq!(resp.status().as_u16(), 200, "GET {url} doit répondre 200");
        let ct = resp
            .headers()
            .get(reqwest::header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .to_owned();
        assert!(
            ct.starts_with("application/json"),
            "GET {url} doit renvoyer application/json, reçu {ct}"
        );
        let text = resp.text().await.expect("body");
        assert!(
            !text.contains("SPA-SENTINEL") && !text.contains("<!doctype html>"),
            "GET {url} ne doit jamais renvoyer index.html : {text}"
        );
        let json: serde_json::Value = serde_json::from_str(&text).expect("valid json");
        assert_eq!(
            json.get("status").and_then(serde_json::Value::as_str),
            Some("ok")
        );
        assert_eq!(
            json.get("daemon").and_then(serde_json::Value::as_str),
            Some("reachable")
        );
    }

    #[tokio::test]
    #[allow(clippy::too_many_lines)]
    async fn m310_07_readyz_and_healthz_probes_return_json_and_never_spa_fallback() {
        let (_daemon_sandbox, socket_path, daemon_handle) = spawn_minimal_health_daemon();
        let dist = unleash_testkit::local_test_dir("web-m310-07-dist").expect("dist");
        std::fs::write(
            dist.path().join("index.html"),
            "<!doctype html><html><body>SPA-SENTINEL</body></html>",
        )
        .expect("write index");

        let cfg = WebConfig {
            listen_addr: "127.0.0.1:0".parse().expect("addr"),
            auth_mode: AuthMode::None,
            dist_dir: Some(dist.path().to_path_buf()),
            ..WebConfig::default()
        };
        let client_cfg = ClientConfig::new(
            socket_path.clone(),
            unleash_protocol::ClientKind::Gui,
            "1.0.0",
        );
        let server = WebServer::bind(cfg, client_cfg, WebServerOptions::default())
            .await
            .expect("bind");
        let addr = server.local_addr();
        let (stop_tx, stop_rx) = oneshot::channel::<()>();
        let srv_task = tokio::spawn(async move {
            let _ = server
                .serve_until(async {
                    let _ = stop_rx.await;
                })
                .await;
        });

        let http = reqwest::Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .expect("http client");

        for probe_path in ["/readyz", "/healthz", "/api/v1/readyz", "/api/v1/healthz"] {
            assert_probe_200_json(&http, &format!("http://{addr}{probe_path}")).await;

            for with_origin in [false, true] {
                let mut req = http.post(format!("http://{addr}{probe_path}"));
                if with_origin {
                    req = req.header("origin", format!("http://{addr}"));
                }
                let resp = req.send().await.expect("POST probe");
                assert_eq!(
                    resp.status().as_u16(),
                    405,
                    "POST {probe_path} (with_origin={with_origin}) doit renvoyer 405"
                );
                let ct = resp
                    .headers()
                    .get(reqwest::header::CONTENT_TYPE)
                    .and_then(|v| v.to_str().ok())
                    .unwrap_or("")
                    .to_owned();
                assert!(
                    ct.starts_with("application/problem+json"),
                    "POST {probe_path} doit renvoyer application/problem+json, reçu {ct}"
                );
                assert_eq!(
                    resp.headers()
                        .get(reqwest::header::ALLOW)
                        .and_then(|v| v.to_str().ok()),
                    Some("GET")
                );
                assert!(
                    !resp
                        .text()
                        .await
                        .expect("post body")
                        .contains("SPA-SENTINEL")
                );
            }

            let evil_origin_resp = http
                .post(format!("http://{addr}{probe_path}"))
                .header("origin", "https://evil.example")
                .send()
                .await
                .expect("POST probe evil origin");
            assert_eq!(evil_origin_resp.status().as_u16(), 403);

            let head_resp = http
                .head(format!("http://{addr}{probe_path}"))
                .send()
                .await
                .expect("HEAD probe");
            assert_eq!(head_resp.status().as_u16(), 405);
            let ct = head_resp
                .headers()
                .get(reqwest::header::CONTENT_TYPE)
                .and_then(|v| v.to_str().ok())
                .unwrap_or("");
            assert!(ct.starts_with("application/problem+json"));
            assert_eq!(
                head_resp
                    .headers()
                    .get(reqwest::header::ALLOW)
                    .and_then(|v| v.to_str().ok()),
                Some("GET")
            );
        }

        // Une route SPA ordinaire continue de renvoyer index.html.
        let spa_resp = http
            .get(format!("http://{addr}/chat"))
            .send()
            .await
            .expect("GET /chat");
        assert_eq!(spa_resp.status().as_u16(), 200);
        assert!(spa_resp.text().await.expect("spa").contains("SPA-SENTINEL"));

        let _ = stop_tx.send(());
        let _ = srv_task.await;
        daemon_handle.abort();
    }

    async fn assert_confined_auth_status_label(
        http: &reqwest::Client,
        addr: SocketAddr,
        base_path: &str,
        hmac_key: &[u8],
        tenant_id: uuid::Uuid,
        ws_id: uuid::Uuid,
        expected_label: &str,
    ) {
        use crate::auth::aiguard_proxy as ap;

        let now_ts = chrono::Utc::now().timestamp();
        let target = format!("{base_path}/api/v1/auth/status");
        let nonce = uuid::Uuid::new_v4().simple().to_string();
        let sig = hex::encode(
            ap::compute_aiguard_request_hmac_v3(
                hmac_key,
                &ap::AiGuardRequestSignatureInput {
                    tenant_id,
                    owner_principal_id: "probe-owner",
                    owner_display_name: "Probe Owner",
                    workspace_id: ws_id,
                    data_workspace_id: None,
                    generation: 1,
                    ts_unix: now_ts,
                    nonce: &nonce,
                    method_upper: "GET",
                    target: &target,
                    body_sha256: ap::EMPTY_BODY_SHA256_HEX,
                },
            )
            .as_ref(),
        );
        let auth_resp = http
            .get(format!("http://{addr}{target}"))
            .header(ap::HEADER_AIGUARD_AUTH_VERSION, ap::AIGUARD_AUTH_VERSION_V3)
            .header(ap::HEADER_AIGUARD_TENANT_ID, tenant_id.to_string())
            .header(ap::HEADER_AIGUARD_OWNER_PRINCIPAL, "probe-owner")
            .header(ap::HEADER_AIGUARD_OWNER_DISPLAY_NAME, "Probe Owner")
            .header(ap::HEADER_AIGUARD_WORKSPACE_ID, ws_id.to_string())
            .header(ap::HEADER_AIGUARD_GENERATION, "1")
            .header(ap::HEADER_AIGUARD_AUTH_TS, now_ts.to_string())
            .header(ap::HEADER_AIGUARD_NONCE, &nonce)
            .header(ap::HEADER_AIGUARD_BODY_SHA256, ap::EMPTY_BODY_SHA256_HEX)
            .header(ap::HEADER_AIGUARD_AUTH_SIG, sig)
            .send()
            .await
            .expect("GET auth status");
        assert_eq!(auth_resp.status().as_u16(), 200);
        let auth_json: serde_json::Value =
            serde_json::from_str(&auth_resp.text().await.expect("auth body")).expect("auth json");
        assert_eq!(
            auth_json
                .get("persistent_workspace")
                .and_then(|pw| pw.get("label"))
                .and_then(serde_json::Value::as_str),
            Some(expected_label)
        );
    }

    #[tokio::test]
    async fn m310_07_confined_base_path_probes_and_aui_3835_fallback_label() {
        use std::os::unix::fs::PermissionsExt as _;

        let (_daemon_sandbox, socket_path, daemon_handle) = spawn_minimal_health_daemon();
        let dist = unleash_testkit::local_test_dir("web-m310-07-confined-dist").expect("dist");
        std::fs::write(
            dist.path().join("index.html"),
            "<!doctype html><html><body>SPA-SENTINEL</body></html>",
        )
        .expect("write index");
        let secret_dir = unleash_testkit::local_test_dir("web-m310-07-secret").expect("secret");
        let hmac_key = [0x42_u8; 32];
        let key_path = secret_dir.path().join("hmac.key");
        std::fs::write(&key_path, hex::encode(hmac_key)).expect("write key");
        std::fs::set_permissions(&key_path, std::fs::Permissions::from_mode(0o400))
            .expect("chmod 400");

        let ws_id = uuid::Uuid::from_u128(0xaaaa_bbbb_cccc_dddd_eeee_ffff_0310_0007);
        let tenant_id = uuid::Uuid::from_u128(0x1111_2222_3333_4444_5555_6666_0310_0007);
        let base_path = format!("/ui-proxy/workspaces/{ws_id}");
        let confined_cfg = WebConfig {
            listen_addr: "127.0.0.1:0".parse().expect("addr"),
            public_origin: Some(String::from("https://w-0310.ws.ai-guard.qa.k8s.home.arpa")),
            base_path: Some(base_path.clone()),
            dist_dir: Some(dist.path().to_path_buf()),
            auth_mode: AuthMode::PersistentConfinedUi,
            auth: crate::config::WebAuthConfig {
                persistent_confined_ui: Some(crate::config::PersistentConfinedUiConfig {
                    workspace_id: ws_id,
                    tenant_id,
                    owner_principal_id: String::from("probe-owner"),
                    proxy_auth_key_file: key_path,
                    workspace_label: None,
                    return_url: None,
                    model_profile_id: None,
                    c14_relay_configured: true,
                    allow_local_api_keys: false,
                    max_clock_skew_secs: 60,
                    expected_generation: Some(1),
                    data_workspace_id: None,
                    data_workspace_slug: None,
                    data_workspace_label: None,
                    allow_public_workspace_read: false,
                }),
                ..crate::config::WebAuthConfig::default()
            },
            ..WebConfig::default()
        };
        let confined_client =
            ClientConfig::new(socket_path, unleash_protocol::ClientKind::Gui, "1.0.0");
        let confined_srv =
            WebServer::bind(confined_cfg, confined_client, WebServerOptions::default())
                .await
                .expect("bind confined");
        let confined_addr = confined_srv.local_addr();
        let (c_stop_tx, c_stop_rx) = oneshot::channel::<()>();
        let c_task = tokio::spawn(async move {
            let _ = confined_srv
                .serve_until(async {
                    let _ = c_stop_rx.await;
                })
                .await;
        });

        let http = reqwest::Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .expect("http client");

        for probe_path in [
            String::from("/readyz"),
            String::from("/healthz"),
            String::from("/api/v1/readyz"),
            String::from("/api/v1/healthz"),
            format!("{base_path}/readyz"),
            format!("{base_path}/healthz"),
            format!("{base_path}/api/v1/readyz"),
            format!("{base_path}/api/v1/healthz"),
        ] {
            assert_probe_200_json(&http, &format!("http://{confined_addr}{probe_path}")).await;
        }

        // Vérifie AUI-3835 de bout en bout sur /api/v1/auth/status lorsque workspace_label = None.
        assert_confined_auth_status_label(
            &http,
            confined_addr,
            &base_path,
            &hmac_key,
            tenant_id,
            ws_id,
            "Espace persistant",
        )
        .await;

        let _ = c_stop_tx.send(());
        let _ = c_task.await;
        daemon_handle.abort();
    }

    #[tokio::test]
    async fn m310_07_unavailable_daemon_probes_return_503_json() {
        let dist = unleash_testkit::local_test_dir("web-m310-07-down-dist").expect("dist");
        std::fs::write(
            dist.path().join("index.html"),
            "<!doctype html><html><body>SPA-SENTINEL</body></html>",
        )
        .expect("write index");

        let down_cfg = WebConfig {
            listen_addr: "127.0.0.1:0".parse().expect("addr"),
            auth_mode: AuthMode::None,
            dist_dir: Some(dist.path().to_path_buf()),
            ..WebConfig::default()
        };
        let down_client = ClientConfig::new(
            dist.path().join("missing-daemon.sock"),
            unleash_protocol::ClientKind::Gui,
            "1.0.0",
        );
        let down_srv = WebServer::bind(down_cfg, down_client, WebServerOptions::default())
            .await
            .expect("bind down");
        let down_addr = down_srv.local_addr();
        let (d_stop_tx, d_stop_rx) = oneshot::channel::<()>();
        let d_task = tokio::spawn(async move {
            let _ = down_srv
                .serve_until(async {
                    let _ = d_stop_rx.await;
                })
                .await;
        });

        let http = reqwest::Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .expect("http client");

        for probe_path in ["/readyz", "/healthz", "/api/v1/readyz", "/api/v1/healthz"] {
            let resp = http
                .get(format!("http://{down_addr}{probe_path}"))
                .send()
                .await
                .expect("GET probe down");
            assert_eq!(resp.status().as_u16(), 503);
            let ct = resp
                .headers()
                .get(reqwest::header::CONTENT_TYPE)
                .and_then(|v| v.to_str().ok())
                .unwrap_or("")
                .to_owned();
            assert!(ct.starts_with("application/problem+json"));
            let req_id_hdr = resp
                .headers()
                .get("x-request-id")
                .and_then(|v| v.to_str().ok())
                .map(str::to_owned)
                .expect("x-request-id header on 503");
            let body = resp.text().await.expect("down body");
            assert!(!body.contains("SPA-SENTINEL"));
            let json: serde_json::Value = serde_json::from_str(&body).expect("json 503");
            assert_eq!(
                json.get("status").and_then(serde_json::Value::as_u64),
                Some(503)
            );
            assert_eq!(
                json.get("health_status")
                    .and_then(serde_json::Value::as_str),
                Some("degraded")
            );
            assert_eq!(
                json.get("daemon").and_then(serde_json::Value::as_str),
                Some("unavailable")
            );
            assert_eq!(
                json.get("request_id").and_then(serde_json::Value::as_str),
                Some(req_id_hdr.as_str())
            );
        }

        let _ = d_stop_tx.send(());
        let _ = d_task.await;
    }

    async fn assert_version_200_json(http: &reqwest::Client, url: &str) {
        let resp = http.get(url).send().await.expect("GET version");
        assert_eq!(resp.status().as_u16(), 200, "GET {url} doit retourner 200");
        assert_eq!(
            resp.headers()
                .get(reqwest::header::CACHE_CONTROL)
                .and_then(|v| v.to_str().ok()),
            Some("no-store"),
            "GET {url} doit imposer Cache-Control: no-store"
        );
        let ct = resp
            .headers()
            .get(reqwest::header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .to_owned();
        assert!(ct.starts_with("application/json"));
        let body = resp.text().await.expect("body");
        assert!(!body.contains("SPA-SENTINEL"));
        let json: serde_json::Value = serde_json::from_str(&body).expect("valid json");
        let obj = json.as_object().expect("json object");
        assert_eq!(
            obj.len(),
            4,
            "OVPT-VERSION-1 ne doit exposer que les 4 champs publics (zéro secret/infra)"
        );
        assert_eq!(
            obj.get("product").and_then(serde_json::Value::as_str),
            Some("unleash")
        );
        let release = obj
            .get("release")
            .and_then(serde_json::Value::as_str)
            .expect("release");
        let version = obj
            .get("version")
            .and_then(serde_json::Value::as_str)
            .expect("version");
        let revision = obj
            .get("revision")
            .and_then(serde_json::Value::as_str)
            .expect("revision");
        assert!(
            release.starts_with('v'),
            "release doit commencer par v : {release}"
        );
        assert_eq!(release.strip_prefix('v'), Some(version));
        assert_ne!(version, "1.0.0");
        assert_ne!(version, "0.1.0");
        assert!(!revision.is_empty());
    }

    #[tokio::test]
    async fn ovpt_version_1_api_version_returns_json_no_store_and_zero_secrets() {
        let (_daemon_sandbox, socket_path, daemon_handle) = spawn_minimal_health_daemon();
        let dist = unleash_testkit::local_test_dir("web-ovpt-version-1-dist").expect("dist");
        std::fs::write(
            dist.path().join("index.html"),
            "<!doctype html><html><body>SPA-SENTINEL</body></html>",
        )
        .expect("write index");

        let base_path = "/w/ws-version-test";
        let cfg = WebConfig {
            listen_addr: "127.0.0.1:0".parse().expect("addr"),
            auth_mode: AuthMode::None,
            dist_dir: Some(dist.path().to_path_buf()),
            base_path: Some(String::from(base_path)),
            ..WebConfig::default()
        };
        let client_cfg = ClientConfig::new(
            socket_path.clone(),
            unleash_protocol::ClientKind::Gui,
            env!("CARGO_PKG_VERSION"),
        );
        let server = WebServer::bind(cfg, client_cfg, WebServerOptions::default())
            .await
            .expect("bind");
        let addr = server.local_addr();
        let (stop_tx, stop_rx) = oneshot::channel::<()>();
        let srv_task = tokio::spawn(async move {
            let _ = server
                .serve_until(async {
                    let _ = stop_rx.await;
                })
                .await;
        });

        let http = reqwest::Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .expect("http client");

        for path in [
            String::from("/version"),
            String::from("/api/version"),
            String::from("/api/v1/version"),
            String::from("/version.json"),
            format!("{base_path}/version"),
            format!("{base_path}/api/version"),
            format!("{base_path}/api/v1/version"),
            format!("{base_path}/version.json"),
        ] {
            assert_version_200_json(&http, &format!("http://{addr}{path}")).await;
        }

        // POST/HEAD /version et /api/version doivent être refusés en 405 + Allow: GET (jamais SPA).
        for path in ["/version", "/api/version", "/version.json"] {
            let post_resp = http
                .post(format!("http://{addr}{path}"))
                .header("Origin", format!("http://{addr}"))
                .send()
                .await
                .expect("POST version");
            assert_eq!(post_resp.status().as_u16(), 405);
            assert_eq!(
                post_resp
                    .headers()
                    .get(reqwest::header::ALLOW)
                    .and_then(|v| v.to_str().ok()),
                Some("GET")
            );
            let head_resp = http
                .head(format!("http://{addr}{path}"))
                .send()
                .await
                .expect("HEAD version");
            assert_eq!(head_resp.status().as_u16(), 405);
            assert_eq!(
                head_resp
                    .headers()
                    .get(reqwest::header::ALLOW)
                    .and_then(|v| v.to_str().ok()),
                Some("GET")
            );
        }

        let _ = stop_tx.send(());
        let _ = srv_task.await;
        daemon_handle.abort();
    }

    #[test]
    fn persistent_confined_ui_adopts_untagged_local_project_without_weakening_foreign_isolation() {
        let adopted_id = uuid::Uuid::new_v4();
        let foreign_id = uuid::Uuid::new_v4();
        let list_payload = serde_json::json!([
            {
                "project_id": adopted_id.to_string(),
                "name": "workspace",
                "settings_json": {}
            },
            {
                "project_id": foreign_id.to_string(),
                "name": "other-ws-project",
                "settings_json": { "workspace_slug": "other-workspace" }
            }
        ]);

        // 1. Multi-workspace mode (no default confined owner): untagged project stays rejected (RBH-002)
        let (multi_owners, multi_untagged) =
            extract_workspace_owners_from_list_projects(&list_payload, None);
        assert!(multi_untagged);
        assert_eq!(
            multi_owners,
            vec![(
                ProjectId::from_uuid(foreign_id),
                String::from("other-workspace")
            )]
        );

        // 2. Single-workspace PersistentConfinedUi pod: untagged adopted project binds to pod scope,
        // while an explicitly tagged foreign project NEVER gets reassigned to the confined workspace.
        let confined_ws = "38071bd0-d509-4968-a847-9c1255da5489";
        let (confined_owners, confined_untagged) =
            extract_workspace_owners_from_list_projects(&list_payload, Some(confined_ws));
        assert!(!confined_untagged);
        assert_eq!(
            confined_owners,
            vec![
                (ProjectId::from_uuid(adopted_id), String::from(confined_ws)),
                (
                    ProjectId::from_uuid(foreign_id),
                    String::from("other-workspace")
                ),
            ]
        );
    }

    #[test]
    fn workspace_files_route_metadata_allow_and_body_limit() {
        assert_eq!(
            allowed_methods_for_path("/api/v1/workspace/files"),
            Some("GET, POST")
        );
        assert_eq!(
            max_body_bytes_for_route(&Method::POST, "/api/v1/workspace/files"),
            MAX_WORKSPACE_FILES_BODY_BYTES
        );
    }

    #[tokio::test]
    async fn workspace_files_read_only_and_workspace_scope_guards() {
        let dir = tempfile::Builder::new()
            .prefix("ws-files-ro")
            .tempdir()
            .expect("tempdir");
        let ws_dir = dir.path().join("work");
        std::fs::create_dir_all(&ws_dir).expect("mkdir work");
        std::fs::write(ws_dir.join("seed.txt"), b"seed").expect("write seed");

        let cfg = WebConfig {
            listen_addr: "127.0.0.1:0".parse().expect("addr"),
            auth_mode: AuthMode::None,
            ..WebConfig::default()
        };
        let client_cfg = ClientConfig::new(
            dir.path().join("daemon.sock"),
            unleash_protocol::ClientKind::Gui,
            "1.0.0",
        );
        let opts = WebServerOptions {
            workspace_runtime: Some(WorkspaceRuntimeOptions {
                workspace_dir: Some(ws_dir.clone()),
                storage_limit_mib: Some(4),
                ..WorkspaceRuntimeOptions::default()
            }),
            ..WebServerOptions::default()
        };
        let server = WebServer::bind(cfg, client_cfg, opts).await.expect("bind");
        let state = server.control().state;

        let created = state
            .sessions
            .create_or_rotate_with_access_and_workspaces(
                None,
                String::from("oidc:viewer"),
                Some(String::from("Viewer")),
                true,
                None,
                vec![String::from("ws-alpha")],
            )
            .expect("create viewer session")
            .created;
        let peer = PeerContext {
            peer_addr: "127.0.0.1:50000".parse().expect("peer"),
            from_trusted_proxy: false,
            client_ip: std::net::IpAddr::V4(std::net::Ipv4Addr::LOCALHOST),
            is_secure: false,
            trusted_proxy_user: None,
            trusted_proxy_groups: Vec::new(),
        };
        let cookie_hdr = format!(
            "{}={}",
            crate::LOCAL_SESSION_COOKIE_NAME,
            created.cookie_token.as_str()
        );

        // 1. Viewer (read_only=true) peut lister les fichiers via GET -> 200 OK.
        let mut get_headers = HeaderMap::new();
        get_headers.insert(
            http::header::COOKIE,
            HeaderValue::from_str(&cookie_hdr).expect("cookie"),
        );
        get_headers.insert("x-unleash-workspace", HeaderValue::from_static("ws-alpha"));
        assert_eq!(
            handle_get_workspace_files(&get_headers, None, &peer, &state)
                .await
                .status(),
            StatusCode::OK
        );

        // 2. X-Unleash-Workspace non autorisé -> 403 Forbidden sur GET.
        let mut bad_ws_headers = get_headers.clone();
        bad_ws_headers.insert("x-unleash-workspace", HeaderValue::from_static("ws-beta"));
        assert_eq!(
            handle_get_workspace_files(&bad_ws_headers, None, &peer, &state)
                .await
                .status(),
            StatusCode::FORBIDDEN
        );

        // 3. Viewer (read_only=true) avec CSRF valide -> 403 Forbidden sur POST sans écriture.
        let (parts, ()) = Request::builder()
            .method(Method::POST)
            .uri("/api/v1/workspace/files")
            .header(http::header::COOKIE, &cookie_hdr)
            .header(
                crate::CSRF_HEADER_NAME,
                created.snapshot.csrf_token.as_str(),
            )
            .header("x-unleash-workspace", "ws-alpha")
            .body(())
            .expect("req")
            .into_parts();
        let web_req = WebRequest {
            parts,
            body: RequestBody::Buffered(
                br#"{"files":[{"name":"ro.txt","content_base64":"b2s="}]}"#.to_vec(),
            ),
            verified_aiguard: None,
        };
        assert_eq!(
            handle_post_workspace_files(web_req, &peer, &state)
                .await
                .status(),
            StatusCode::FORBIDDEN
        );
        assert!(!ws_dir.join("ro.txt").exists());
    }
}

#[cfg(test)]
mod cldut_013_tests;
