// SPDX-License-Identifier: Apache-2.0
//! # unleash-web
//!
//! Responsabilité exclusive : Hôte Web distant opt-in d'OVPT Unleash (`ADR-27`,
//! `.claude/specs/remote-web-ui.md`).
//!
//! ## Frontières architecturales et invariants
//! - `#![forbid(unsafe_code)]` et `#![deny(missing_docs)]`.
//! - **Mode strictement opt-in** : aucune dépendance vers `unleash-web` depuis `unleash-daemon`,
//!   `unleash-client`, `unleash-tui`, `unleash-gui` ou `unleash-gui-core`.
//! - **Zéro accès au ledger métier** : aucune dépendance sur `rusqlite`, `unleash-store`,
//!   `unleash-daemon` ou `tauri` ; toute opération métier passe par [`unleash_gui_core::PresentationCore`]
//!   et `unleash-client` (socket Unix `0600`). L'adaptateur opt-in `feature = "mysql"` ne gère
//!   exclusivement que la table partagée de révocations/activité de sessions (`unleash_ha_web_sessions`).
//! - **Zéro lecture/écriture sous `.claude/`** (`INV-046`).
//! - **Zéro secret dans les logs, erreurs ou `Debug`** (`secrecy` / `zeroize`, `INV-052`).
//! - **Surface API fermée** : exactement les 200 opérations `PAR-*`, 5 profils d'authentification
//!   (`none`, `one_time_code`, `password` Argon2id, `oidc` PKCE/JWKS, `trusted_proxy`), flux SSE
//!   `/api/v1/events` borné, durcissement CSRF/Origin/Host/CSP/HSTS et assets statiques confinés.

#![forbid(unsafe_code)]
#![deny(missing_docs)]

pub mod assets;
pub mod auth;
pub mod config;
pub mod error;
pub mod ha_relay;
pub mod models_catalog;
pub mod problem;
pub mod secrets;
pub mod security;
pub mod server;
pub mod session;
#[cfg(feature = "mysql")]
pub mod session_mysql;
pub mod skills_sync;
pub mod sse;
pub mod suite;
pub mod version;
pub mod workspace_files;

pub use auth::{
    AuthRuntime, DataWorkspaceScopeStatus, PersistentWorkspaceStatus, WebAuthStatus,
    WebCapabilities, WebLoginPayload, WebLogoutResult,
};
pub use config::{
    AuthMode, DEFAULT_AIGUARD_PROXY_MAX_CLOCK_SKEW_SECS, DEFAULT_LISTEN_ADDR,
    DEFAULT_MAX_CONCURRENT_SSE_GLOBAL, DEFAULT_MAX_CONCURRENT_SSE_PER_SESSION,
    DEFAULT_ONE_TIME_CODE_TTL_SECS, DEFAULT_SESSION_IDLE_TIMEOUT_SECS, DEFAULT_SESSION_TTL_SECS,
    ENV_AIGUARD_WORKSPACE_GENERATION, ENV_OIDC_CLIENT_ID, ENV_OIDC_CLIENT_SECRET_FILE,
    ENV_UNLEASH_OIDC_CLIENT_ID, ENV_UNLEASH_OIDC_CLIENT_SECRET_FILE, LoadedTlsMaterial,
    MAX_AIGUARD_PROXY_CLOCK_SKEW_SECS, MAX_CONFIG_FILE_BYTES, MAX_PUBLIC_PEM_FILE_BYTES,
    MAX_SECRET_FILE_BYTES, NormalizedOrigin, OidcAuthConfig, OneTimeCodeConfig, PasswordAuthConfig,
    PersistentConfinedUiConfig, TrustedProxyConfig, ValidatedConfig, WebAuthConfig, WebConfig,
    WebConfigFile, WebTlsConfig, default_oidc_workspace_claim_paths,
    enforce_web_airgap_zero_cloud_llm_env, read_confined_secret_bytes, read_confined_secret_string,
    resolve_aiguard_workspace_generation_from_lookup, resolve_oidc_client_id_from_lookup,
    resolve_oidc_client_secret_file_from_lookup, validate_https_return_url, validate_web_base_path,
};
pub use error::WebError;
pub use models_catalog::{
    DEFAULT_AIRGAP_PLATFORM_SHARED_PROFILE_ID, DynamicModelCatalogResponse, DynamicModelEntry,
    MAX_MODELS_CATALOG_BYTES, MODELS_CATALOG_CACHE_TTL, ModelsCatalogConfig, ModelsCatalogService,
    resolve_platform_shared_profile_ids_from_lookup,
};
pub use secrets::{
    RedactedSecretInput, WebSecretImportOutcome, WebSecretImportRequest, WebSecretImportState,
};
pub use security::{
    AuthRateLimiter, CSRF_HEADER_NAME, LOCAL_OIDC_TX_COOKIE_NAME, LOCAL_PREAUTH_CSRF_COOKIE_NAME,
    LOCAL_SESSION_COOKIE_NAME, PeerContext, SEC_FETCH_SITE_HEADER, SECURE_OIDC_TX_COOKIE_NAME,
    SECURE_PREAUTH_CSRF_COOKIE_NAME, SECURE_SESSION_COOKIE_NAME, STRICT_CSP,
    apply_security_headers, resolve_peer_context,
};
pub use server::{WebServer, WebServerControl, WebServerOptions, WorkspaceRuntimeOptions};
pub use session::{
    CreatedSession, FileSharedSessionRegistry, MAX_ACTIVE_SESSIONS, RevocationPropagation,
    RevokeOutcome, RevokedSession, SessionCreateOutcome, SessionSnapshot, SessionStore,
    SharedActivityRecord, SharedSessionRegistryPort, SharedSessionRegistryState,
    SharedSessionRegistryUnavailable, SharedUnixClock, constant_time_eq_str,
    generate_random_token_256,
};
pub use skills_sync::{
    DEFAULT_SKILLS_SYNC_INTERVAL, SkillsSyncConfig, SkillsSyncService, SkillsSyncStatusSummary,
    SyncedSkillEntry, SyncedSkillsCatalog,
};
pub use sse::DEFAULT_SSE_HEARTBEAT_INTERVAL;
pub use version::{
    PRODUCT_NAME, ProductVersionInfo, UNKNOWN_REVISION, VersionSources, resolve_product_version,
    resolve_product_version_from_env,
};
pub use workspace_files::{
    MAX_WORKSPACE_FILE_BYTES, MAX_WORKSPACE_FILE_NAME_BYTES, MAX_WORKSPACE_FILES_BODY_BYTES,
    MAX_WORKSPACE_IMPORT_FILES, MAX_WORKSPACE_IMPORT_TOTAL_BYTES, WorkspaceFileEntry,
    WorkspaceFileUploadItem, WorkspaceFilesImportResponse, WorkspaceFilesListResponse,
    WorkspaceFilesUploadRequest,
};

#[cfg(test)]
mod cldb_405_tests;
