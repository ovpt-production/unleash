// SPDX-License-Identifier: Apache-2.0
//! Registre partagé ACID des révocations et de l'activité des sessions `unleash-web` sur
//! `MySQL` 8.4 `InnoDB` TLS (`HYP-UNL-009` / `HYP-UNL-037` / `ASTRA-143` / `ASTRA-144`).
//!
//! Implémente [`SharedSessionRegistryPort`] sans accès au ledger métier `SQLite` : seule la
//! table dédiée `unleash_ha_web_sessions` (identifiants `session_id` non secrets et horodatages
//! d'expiration/révocation/activité) est manipulée.

use std::collections::{HashMap, HashSet};
use std::ffi::OsString;
use std::fmt;
use std::fs::{self, File};
use std::io::Read as _;
#[cfg(unix)]
use std::os::unix::fs::PermissionsExt as _;
use std::path::{Path, PathBuf};
use std::time::Duration;

use chrono::Utc;
use sqlx::mysql::{MySqlConnectOptions, MySqlPoolOptions, MySqlSslMode};
use sqlx::{ConnectOptions as _, MySql, MySqlPool, Transaction};
use tokio::time::timeout;
use zeroize::Zeroizing;

use crate::error::WebError;
use crate::session::{SharedActivityRecord, SharedSessionRegistryPort, SharedSessionRegistryState};

const MYSQL_SESSION_IO_BUDGET: Duration = Duration::from_secs(5);

const CREATE_WEB_SESSIONS_TABLE_SQL: &str = "
CREATE TABLE IF NOT EXISTS unleash_ha_web_sessions (
    session_id VARCHAR(128) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
    revoked_until_unix BIGINT NULL,
    last_activity_unix BIGINT NULL,
    expires_at_unix BIGINT NOT NULL,
    updated_at_ms BIGINT NOT NULL,
    KEY idx_ha_web_sess_exp (expires_at_unix)
) ENGINE = InnoDB DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin
";

/// Politique TLS stricte pour le registre partagé `MySQL` des sessions Web.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum MySqlWebTlsMode {
    /// Vérification stricte CA + identité hôte (`VERIFY_IDENTITY`, défaut).
    #[default]
    VerifyIdentity,
    /// Vérification stricte de la chaîne CA (`VERIFY_CA`).
    VerifyCa,
}

impl MySqlWebTlsMode {
    fn parse(raw: &str) -> Result<Self, WebError> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "" | "verify_identity" => Ok(Self::VerifyIdentity),
            "verify_ca" => Ok(Self::VerifyCa),
            other => Err(WebError::Config(format!(
                "UNLEASH_MYSQL_TLS_MODE='{other}' refusé pour unleash-web (attendu 'verify_identity' ou 'verify_ca')"
            ))),
        }
    }

    const fn to_sqlx(self) -> MySqlSslMode {
        match self {
            Self::VerifyIdentity => MySqlSslMode::VerifyIdentity,
            Self::VerifyCa => MySqlSslMode::VerifyCa,
        }
    }
}

/// Configuration TLS stricte du registre partagé `MySQL` pour `unleash-web`.
#[derive(Clone)]
pub struct MySqlWebSessionConfig {
    /// Hôte `MySQL` 8.4.
    pub host: String,
    /// Port TCP `MySQL` (défaut `3306`).
    pub port: u16,
    /// Nom de base dédié (`[a-z0-9_]{1,64}`).
    pub database: String,
    /// Utilisateur SQL dédié.
    pub username: String,
    /// Mot de passe en mémoire protégée (`Zeroizing`, jamais journalisé).
    pub password: Zeroizing<String>,
    /// Fichier PEM de la CA TLS (`UNLEASH_MYSQL_TLS_CA_FILE`).
    pub tls_ca_file: PathBuf,
    /// Mode de vérification TLS (`verify_identity` par défaut).
    pub tls_mode: MySqlWebTlsMode,
}

impl MySqlWebSessionConfig {
    /// Lit et valide la configuration `MySQL` TLS depuis l'environnement du processus.
    ///
    /// # Errors
    /// Retourne [`WebError::Config`] si un paramètre obligatoire manque ou est invalide.
    pub fn from_env() -> Result<Self, WebError> {
        Self::from_env_vars(std::env::vars_os())
    }

    /// Lit et valide la configuration `MySQL` TLS depuis un itérateur de variables.
    ///
    /// # Errors
    /// Retourne [`WebError::Config`] sur toute configuration incomplète ou non sécurisée.
    pub fn from_env_vars(
        vars: impl IntoIterator<Item = (OsString, OsString)>,
    ) -> Result<Self, WebError> {
        let env_map = collect_mysql_env_map(vars)?;
        let host = require_env(&env_map, "UNLEASH_MYSQL_HOST")?;
        let port = parse_optional_port(env_map.get("UNLEASH_MYSQL_PORT").map(String::as_str))?;
        let database = require_valid_database(&env_map)?;
        let username = require_env(&env_map, "UNLEASH_MYSQL_USER")?;
        let password = resolve_session_password(&env_map)?;
        let tls_ca_file = require_valid_ca_file(&env_map)?;
        let tls_mode = match env_map.get("UNLEASH_MYSQL_TLS_MODE") {
            Some(mode) => MySqlWebTlsMode::parse(mode)?,
            None => MySqlWebTlsMode::VerifyIdentity,
        };
        Ok(Self {
            host,
            port,
            database,
            username,
            password,
            tls_ca_file,
            tls_mode,
        })
    }

    fn to_connect_options(&self) -> MySqlConnectOptions {
        MySqlConnectOptions::new()
            .host(&self.host)
            .port(self.port)
            .database(&self.database)
            .username(&self.username)
            .password(&self.password)
            .ssl_ca(&self.tls_ca_file)
            .ssl_mode(self.tls_mode.to_sqlx())
            .disable_statement_logging()
    }
}

fn collect_mysql_env_map(
    vars: impl IntoIterator<Item = (OsString, OsString)>,
) -> Result<HashMap<String, String>, WebError> {
    let mut map = HashMap::new();
    for (k, v) in vars {
        let Some(key) = k.to_str() else { continue };
        if !key.starts_with("UNLEASH_MYSQL_") {
            continue;
        }
        let val = v
            .to_str()
            .ok_or_else(|| WebError::Config(format!("{key} non UTF-8")))?;
        let stored = if key == "UNLEASH_MYSQL_PASSWORD" {
            val.to_owned()
        } else {
            val.trim().to_owned()
        };
        if !stored.trim().is_empty() {
            let _ = map.insert(key.to_owned(), stored);
        }
    }
    Ok(map)
}

fn require_env(map: &HashMap<String, String>, key: &str) -> Result<String, WebError> {
    map.get(key).cloned().ok_or_else(|| {
        WebError::Config(format!(
            "{key} requis pour session_revocation_backend='mysql'"
        ))
    })
}

fn parse_optional_port(raw: Option<&str>) -> Result<u16, WebError> {
    let Some(s) = raw else { return Ok(3306) };
    let port = s
        .parse::<u16>()
        .map_err(|_| WebError::Config("UNLEASH_MYSQL_PORT invalide".to_owned()))?;
    if port == 0 {
        return Err(WebError::Config(
            "UNLEASH_MYSQL_PORT doit être >= 1".to_owned(),
        ));
    }
    Ok(port)
}

fn require_valid_database(map: &HashMap<String, String>) -> Result<String, WebError> {
    let db = require_env(map, "UNLEASH_MYSQL_DATABASE")?;
    let valid = !db.is_empty()
        && db.len() <= 64
        && db
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_');
    if !valid {
        return Err(WebError::Config(format!(
            "UNLEASH_MYSQL_DATABASE='{db}' invalide"
        )));
    }
    Ok(db)
}

fn resolve_session_password(map: &HashMap<String, String>) -> Result<Zeroizing<String>, WebError> {
    let pw = if let Some(path) = map.get("UNLEASH_MYSQL_PASSWORD_FILE") {
        read_confined_password_file(Path::new(path))?
    } else if let Some(raw) = map.get("UNLEASH_MYSQL_PASSWORD") {
        Zeroizing::new(raw.clone())
    } else {
        return Err(WebError::Config(
            "UNLEASH_MYSQL_PASSWORD_FILE ou UNLEASH_MYSQL_PASSWORD requis".to_owned(),
        ));
    };
    if pw.is_empty() {
        return Err(WebError::Config(
            "mot de passe MySQL vide refusé".to_owned(),
        ));
    }
    Ok(pw)
}

fn require_valid_ca_file(map: &HashMap<String, String>) -> Result<PathBuf, WebError> {
    let path = PathBuf::from(map.get("UNLEASH_MYSQL_TLS_CA_FILE").ok_or_else(|| {
        WebError::Config("UNLEASH_MYSQL_TLS_CA_FILE requis (TLS strict)".to_owned())
    })?);
    let ca_meta = fs::metadata(&path).map_err(|_| {
        WebError::Config(format!(
            "UNLEASH_MYSQL_TLS_CA_FILE introuvable : {}",
            path.display()
        ))
    })?;
    if !ca_meta.is_file() || ca_meta.len() == 0 || ca_meta.len() > 1024 * 1024 {
        return Err(WebError::Config(
            "UNLEASH_MYSQL_TLS_CA_FILE invalide".to_owned(),
        ));
    }
    Ok(path)
}

fn read_confined_password_file(path: &Path) -> Result<Zeroizing<String>, WebError> {
    let meta = fs::metadata(path).map_err(|_| WebError::SecretFile {
        field: "UNLEASH_MYSQL_PASSWORD_FILE",
        reason: String::from("fichier introuvable"),
    })?;
    if !meta.is_file() || meta.len() > 4096 {
        return Err(WebError::SecretFile {
            field: "UNLEASH_MYSQL_PASSWORD_FILE",
            reason: String::from("fichier régulier <= 4 KiB requis"),
        });
    }
    #[cfg(unix)]
    {
        let mode = meta.permissions().mode() & 0o777;
        if mode & 0o027 != 0 {
            return Err(WebError::SecretFile {
                field: "UNLEASH_MYSQL_PASSWORD_FILE",
                reason: format!("permissions trop larges ({mode:04o})"),
            });
        }
    }
    let mut raw = Zeroizing::new(String::new());
    let mut f = File::open(path).map_err(|_| WebError::SecretFile {
        field: "UNLEASH_MYSQL_PASSWORD_FILE",
        reason: String::from("lecture impossible"),
    })?;
    f.read_to_string(&mut raw)
        .map_err(|_| WebError::SecretFile {
            field: "UNLEASH_MYSQL_PASSWORD_FILE",
            reason: String::from("contenu non UTF-8"),
        })?;
    Ok(Zeroizing::new(
        raw.trim_end_matches(['\r', '\n']).to_owned(),
    ))
}

/// Implémentation `MySQL` 8.4 `InnoDB` TLS de [`SharedSessionRegistryPort`].
///
/// Toute déconnexion (`POST /api/v1/auth/logout`) sur le Pod A est immédiatement visible par
/// le Pod B lors de sa prochaine transaction `FOR UPDATE` sans verrou fichier NFS.
#[derive(Clone)]
pub struct MySqlSharedSessionRegistry {
    pool: MySqlPool,
    runtime: tokio::runtime::Handle,
    database: String,
}

impl MySqlSharedSessionRegistry {
    /// Connecte le pool TLS strict et garantit la présence de `unleash_ha_web_sessions`.
    ///
    /// # Errors
    /// Retourne [`WebError::Server`] si `MySQL` est indisponible ou refuse la connexion TLS.
    pub async fn connect(config: MySqlWebSessionConfig) -> Result<Self, WebError> {
        let opts = config.to_connect_options();
        let database = config.database.clone();
        let pool = timeout(
            MYSQL_SESSION_IO_BUDGET,
            MySqlPoolOptions::new()
                .max_connections(4)
                .min_connections(1)
                .acquire_timeout(MYSQL_SESSION_IO_BUDGET)
                .connect_with(opts),
        )
        .await
        .map_err(|_| WebError::Server(String::from("délai de connexion MySQL sessions dépassé")))?
        .map_err(|err| WebError::Server(format!("connexion MySQL sessions impossible : {err}")))?;

        timeout(MYSQL_SESSION_IO_BUDGET, async {
            let mut conn = pool.acquire().await.map_err(|_| {
                WebError::Server(String::from("acquisition connexion MySQL sessions"))
            })?;
            sqlx::query(CREATE_WEB_SESSIONS_TABLE_SQL)
                .execute(&mut *conn)
                .await
                .map_err(|err| {
                    WebError::Server(format!(
                        "initialisation table unleash_ha_web_sessions : {err}"
                    ))
                })?;
            Ok::<_, WebError>(())
        })
        .await
        .map_err(|_| WebError::Server(String::from("délai init table sessions dépassé")))??;

        Ok(Self {
            pool,
            runtime: tokio::runtime::Handle::current(),
            database,
        })
    }

    async fn transact_async(
        &self,
        mutate: &mut dyn FnMut(&mut SharedSessionRegistryState) -> bool,
    ) -> Result<(), String> {
        for attempt in 0..4_u8 {
            match self.transact_once(mutate).await {
                Ok(()) => return Ok(()),
                Err(SessionTxError::TransientContention) if attempt < 3 => {
                    tokio::time::sleep(Duration::from_millis(20 * u64::from(attempt + 1))).await;
                }
                Err(SessionTxError::TransientContention) => {
                    return Err(String::from("contention transaction sessions MySQL"));
                }
                Err(SessionTxError::Fatal(msg)) => return Err(msg),
            }
        }
        Err(String::from("échec transaction sessions MySQL"))
    }

    async fn transact_once(
        &self,
        mutate: &mut dyn FnMut(&mut SharedSessionRegistryState) -> bool,
    ) -> Result<(), SessionTxError> {
        timeout(MYSQL_SESSION_IO_BUDGET, async {
            let mut conn = self.pool.acquire().await.map_err(|_| {
                SessionTxError::Fatal(String::from("pool MySQL sessions indisponible"))
            })?;
            sqlx::query("SET SESSION TRANSACTION ISOLATION LEVEL REPEATABLE READ")
                .execute(&mut *conn)
                .await
                .map_err(|_| {
                    SessionTxError::Fatal(String::from(
                        "isolation transaction sessions indisponible",
                    ))
                })?;
            let mut tx = sqlx::Connection::begin(&mut *conn).await.map_err(|_| {
                SessionTxError::Fatal(String::from("ouverture transaction sessions impossible"))
            })?;

            let (existing_ids, mut state) = load_session_registry_for_update(&mut tx).await?;
            if mutate(&mut state) {
                persist_session_registry_diff(&mut tx, &existing_ids, &state).await?;
            }
            tx.commit().await.map_err(|e| {
                classify_session_tx_err(&e, "commit transaction sessions MySQL impossible")
            })?;
            Ok(())
        })
        .await
        .map_err(|_| {
            SessionTxError::Fatal(String::from("délai transaction sessions MySQL dépassé"))
        })?
    }
}

async fn load_session_registry_for_update(
    tx: &mut Transaction<'_, MySql>,
) -> Result<(HashSet<String>, SharedSessionRegistryState), SessionTxError> {
    let rows: Vec<(String, Option<i64>, Option<i64>, i64)> = sqlx::query_as(
        "SELECT session_id, revoked_until_unix, last_activity_unix, expires_at_unix
         FROM unleash_ha_web_sessions
         FOR UPDATE",
    )
    .fetch_all(&mut **tx)
    .await
    .map_err(|e| classify_session_tx_err(&e, "lecture table unleash_ha_web_sessions impossible"))?;

    let mut existing_ids = HashSet::with_capacity(rows.len());
    let mut revocations = HashMap::new();
    let mut last_activity = HashMap::new();
    for (sid, revoked_until, last_act, exp) in rows {
        let _ = existing_ids.insert(sid.clone());
        if let Some(rev) = revoked_until {
            let _ = revocations.insert(sid.clone(), rev);
        }
        if let Some(act) = last_act {
            let _ = last_activity.insert(
                sid,
                SharedActivityRecord {
                    last_activity_unix: act,
                    expires_at_unix: exp,
                },
            );
        }
    }
    Ok((
        existing_ids,
        SharedSessionRegistryState {
            version: 2,
            revocations,
            last_activity,
        },
    ))
}

async fn persist_session_registry_diff(
    tx: &mut Transaction<'_, MySql>,
    existing_ids: &HashSet<String>,
    state: &SharedSessionRegistryState,
) -> Result<(), SessionTxError> {
    let mut active_ids = HashSet::new();
    for sid in state.revocations.keys().chain(state.last_activity.keys()) {
        let _ = active_ids.insert(sid.clone());
    }
    for removed in existing_ids.difference(&active_ids) {
        sqlx::query("DELETE FROM unleash_ha_web_sessions WHERE session_id = ?")
            .bind(removed)
            .execute(&mut **tx)
            .await
            .map_err(|e| classify_session_tx_err(&e, "purge session expirée MySQL impossible"))?;
    }
    let now_ms = Utc::now().timestamp_millis();
    for sid in &active_ids {
        let revoked_until = state.revocations.get(sid).copied();
        let activity = state.last_activity.get(sid).copied();
        let expires_at = activity
            .map(|a| a.expires_at_unix)
            .or(revoked_until)
            .unwrap_or(0);
        let last_act = activity.map(|a| a.last_activity_unix);
        sqlx::query(
            "INSERT INTO unleash_ha_web_sessions
             (session_id, revoked_until_unix, last_activity_unix, expires_at_unix, updated_at_ms)
             VALUES (?, ?, ?, ?, ?)
             ON DUPLICATE KEY UPDATE
                 revoked_until_unix = VALUES(revoked_until_unix),
                 last_activity_unix = VALUES(last_activity_unix),
                 expires_at_unix = VALUES(expires_at_unix),
                 updated_at_ms = VALUES(updated_at_ms)",
        )
        .bind(sid)
        .bind(revoked_until)
        .bind(last_act)
        .bind(expires_at)
        .bind(now_ms)
        .execute(&mut **tx)
        .await
        .map_err(|e| {
            classify_session_tx_err(&e, "écriture table unleash_ha_web_sessions impossible")
        })?;
    }
    Ok(())
}

enum SessionTxError {
    TransientContention,
    Fatal(String),
}

fn classify_session_tx_err(err: &sqlx::Error, msg: &str) -> SessionTxError {
    if err.as_database_error().is_some_and(|db_err| {
        db_err.is_unique_violation()
            || matches!(
                db_err.code().as_deref(),
                Some("1062" | "1205" | "1213" | "40001")
            )
    }) {
        SessionTxError::TransientContention
    } else {
        SessionTxError::Fatal(msg.to_owned())
    }
}

impl SharedSessionRegistryPort for MySqlSharedSessionRegistry {
    fn transact(
        &self,
        mutate: &mut dyn FnMut(&mut SharedSessionRegistryState) -> bool,
    ) -> Result<(), String> {
        let handle = self.runtime.clone();
        match handle.runtime_flavor() {
            tokio::runtime::RuntimeFlavor::MultiThread => {
                tokio::task::block_in_place(|| handle.block_on(self.transact_async(mutate)))
            }
            _ => handle.block_on(self.transact_async(mutate)),
        }
    }
}

impl fmt::Debug for MySqlWebSessionConfig {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("MySqlWebSessionConfig")
            .field("host", &self.host)
            .field("port", &self.port)
            .field("database", &self.database)
            .field("username", &self.username)
            .field("password", &"<REDACTED>")
            .field("tls_ca_file", &self.tls_ca_file)
            .field("tls_mode", &self.tls_mode)
            .finish()
    }
}

impl fmt::Debug for MySqlSharedSessionRegistry {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("MySqlSharedSessionRegistry")
            .field("database", &self.database)
            .finish_non_exhaustive()
    }
}
