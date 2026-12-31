// SPDX-License-Identifier: Apache-2.0
//! Configuration TLS stricte (`VERIFY_IDENTITY` / `VERIFY_CA`) du coordinateur `MySQL` 8.4 HA.

use std::ffi::OsString;
use std::fmt;
use std::fs::{self, File};
#[cfg(unix)]
use std::os::unix::fs::PermissionsExt as _;
use std::path::{Path, PathBuf};

use sqlx::ConnectOptions as _;
use sqlx::mysql::{MySqlConnectOptions, MySqlSslMode};
use zeroize::Zeroizing;

use crate::error::StoreError;

use super::invalid_arg;

/// Politique TLS stricte exigée pour la connexion `MySQL` HA (jamais de texte clair).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum MySqlHaTlsMode {
    /// Vérification stricte de la chaîne CA et de l'identité hôte/SAN (`VERIFY_IDENTITY`).
    #[default]
    VerifyIdentity,
    /// Vérification stricte de la chaîne CA (`VERIFY_CA`).
    VerifyCa,
}

impl MySqlHaTlsMode {
    /// Analyse la valeur textuelle de `UNLEASH_MYSQL_TLS_MODE` en mode fail-closed.
    ///
    /// # Errors
    /// Refuse tout mode non vérifié (`disabled`, `preferred`, `required`) ou inconnu.
    pub fn parse(raw: &str) -> Result<Self, StoreError> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "" | "verify_identity" => Ok(Self::VerifyIdentity),
            "verify_ca" => Ok(Self::VerifyCa),
            other => Err(invalid_arg(format!(
                "UNLEASH_MYSQL_TLS_MODE='{other}' refusé (attendu 'verify_identity' ou 'verify_ca')"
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

/// Paramètres de connexion TLS stricts vers le serveur `MySQL` 8.4 partagé HA.
#[derive(Clone)]
pub struct MySqlHaConfig {
    /// Hôte DNS ou IP du serveur `MySQL` 8.4.
    pub host: String,
    /// Port TCP `MySQL` (défaut `3306`).
    pub port: u16,
    /// Nom du schéma/base dédié (`[a-z0-9_]{1,64}`).
    pub database: String,
    /// Compte SQL applicatif dédié.
    pub username: String,
    /// Mot de passe en mémoire protégée (`Zeroizing`, jamais journalisé).
    pub password: Zeroizing<String>,
    /// Chemin du bundle PEM de l'autorité de certification TLS (`UNLEASH_MYSQL_TLS_CA_FILE`).
    pub tls_ca_file: PathBuf,
    /// Mode de vérification TLS (`VerifyIdentity` par défaut).
    pub tls_mode: MySqlHaTlsMode,
}

#[derive(Default)]
struct RawMySqlHaEnv {
    host: Option<String>,
    port: Option<u16>,
    database: Option<String>,
    username: Option<String>,
    password_file: Option<PathBuf>,
    password_env: Option<Zeroizing<String>>,
    tls_ca_file: Option<PathBuf>,
    tls_mode: MySqlHaTlsMode,
}

impl MySqlHaConfig {
    /// Construit et valide la configuration `MySQL` HA depuis l'environnement du processus.
    ///
    /// # Errors
    /// Retourne [`StoreError::InvalidArgument`] si un paramètre obligatoire manque, est invalide
    /// ou si la politique TLS stricte n'est pas satisfaite.
    pub fn from_env() -> Result<Self, StoreError> {
        Self::from_env_vars(std::env::vars_os())
    }

    /// Construit et valide la configuration `MySQL` HA depuis un itérateur de variables.
    ///
    /// # Errors
    /// Retourne [`StoreError::InvalidArgument`] sur toute configuration incomplète ou non sécurisée.
    pub fn from_env_vars(
        vars: impl IntoIterator<Item = (OsString, OsString)>,
    ) -> Result<Self, StoreError> {
        let raw = collect_raw_mysql_env(vars)?;
        finalize_mysql_ha_config(raw)
    }

    /// Construit les options de connexion `sqlx` avec TLS strict et journalisation SQL désactivée.
    ///
    /// # Errors
    /// Retourne [`StoreError::InvalidArgument`] si le nom de base ou le certificat CA est invalide.
    pub fn to_connect_options(&self) -> Result<MySqlConnectOptions, StoreError> {
        validate_mysql_database_name(&self.database)?;
        validate_ca_file(&self.tls_ca_file)?;
        Ok(MySqlConnectOptions::new()
            .host(&self.host)
            .port(self.port)
            .database(&self.database)
            .username(&self.username)
            .password(&self.password)
            .ssl_ca(&self.tls_ca_file)
            .ssl_mode(self.tls_mode.to_sqlx())
            .disable_statement_logging())
    }
}

fn collect_raw_mysql_env(
    vars: impl IntoIterator<Item = (OsString, OsString)>,
) -> Result<RawMySqlHaEnv, StoreError> {
    let mut raw = RawMySqlHaEnv::default();
    for (k, v) in vars {
        let Some(key) = k.to_str() else { continue };
        let Some(val) = v.to_str() else {
            if key.starts_with("UNLEASH_MYSQL_") {
                return Err(invalid_arg(format!("{key} contient des octets non UTF-8")));
            }
            continue;
        };
        let trimmed = val.trim();
        if trimmed.is_empty() {
            continue;
        }
        match key {
            "UNLEASH_MYSQL_HOST" => raw.host = Some(trimmed.to_owned()),
            "UNLEASH_MYSQL_PORT" => raw.port = Some(parse_mysql_port(trimmed)?),
            "UNLEASH_MYSQL_DATABASE" => raw.database = Some(trimmed.to_owned()),
            "UNLEASH_MYSQL_USER" => raw.username = Some(trimmed.to_owned()),
            "UNLEASH_MYSQL_PASSWORD_FILE" => raw.password_file = Some(PathBuf::from(trimmed)),
            "UNLEASH_MYSQL_PASSWORD" => raw.password_env = Some(Zeroizing::new(val.to_owned())),
            "UNLEASH_MYSQL_TLS_CA_FILE" => raw.tls_ca_file = Some(PathBuf::from(trimmed)),
            "UNLEASH_MYSQL_TLS_MODE" => raw.tls_mode = MySqlHaTlsMode::parse(trimmed)?,
            _ => {}
        }
    }
    Ok(raw)
}

fn parse_mysql_port(trimmed: &str) -> Result<u16, StoreError> {
    let parsed = trimmed
        .parse::<u16>()
        .map_err(|_| invalid_arg("UNLEASH_MYSQL_PORT invalide".to_owned()))?;
    if parsed == 0 {
        return Err(invalid_arg("UNLEASH_MYSQL_PORT doit être >= 1".to_owned()));
    }
    Ok(parsed)
}

fn finalize_mysql_ha_config(raw: RawMySqlHaEnv) -> Result<MySqlHaConfig, StoreError> {
    let host = raw.host.ok_or_else(|| {
        invalid_arg("UNLEASH_MYSQL_HOST requis pour la coordination HA MySQL".to_owned())
    })?;
    let database = raw.database.ok_or_else(|| {
        invalid_arg("UNLEASH_MYSQL_DATABASE requis pour la coordination HA MySQL".to_owned())
    })?;
    validate_mysql_database_name(&database)?;
    let username = raw.username.ok_or_else(|| {
        invalid_arg("UNLEASH_MYSQL_USER requis pour la coordination HA MySQL".to_owned())
    })?;
    let password = resolve_mysql_password(raw.password_file, raw.password_env)?;
    let tls_ca_file = raw.tls_ca_file.ok_or_else(|| {
        invalid_arg("UNLEASH_MYSQL_TLS_CA_FILE requis (TLS vérifié obligatoire)".to_owned())
    })?;
    validate_ca_file(&tls_ca_file)?;

    Ok(MySqlHaConfig {
        host,
        port: raw.port.unwrap_or(3306),
        database,
        username,
        password,
        tls_ca_file,
        tls_mode: raw.tls_mode,
    })
}

fn resolve_mysql_password(
    password_file: Option<PathBuf>,
    password_env: Option<Zeroizing<String>>,
) -> Result<Zeroizing<String>, StoreError> {
    let password = match (password_file, password_env) {
        (Some(path), _) => read_confined_password_file(&path)?,
        (None, Some(raw)) => raw,
        (None, None) => {
            return Err(invalid_arg(
                "UNLEASH_MYSQL_PASSWORD_FILE ou UNLEASH_MYSQL_PASSWORD requis pour la coordination HA MySQL"
                    .to_owned(),
            ));
        }
    };
    if password.is_empty() {
        return Err(invalid_arg(
            "mot de passe MySQL HA vide refusé (fail-closed)".to_owned(),
        ));
    }
    Ok(password)
}

fn validate_mysql_database_name(database: &str) -> Result<(), StoreError> {
    if database.is_empty()
        || database.len() > 64
        || !database
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_')
    {
        return Err(invalid_arg(format!(
            "UNLEASH_MYSQL_DATABASE='{database}' invalide (attendu 1..=64 caractères [a-z0-9_])"
        )));
    }
    Ok(())
}

fn validate_ca_file(path: &Path) -> Result<(), StoreError> {
    let meta = fs::metadata(path).map_err(|_| {
        invalid_arg(format!(
            "UNLEASH_MYSQL_TLS_CA_FILE introuvable ou illisible : {}",
            path.display()
        ))
    })?;
    if !meta.is_file() || meta.len() == 0 || meta.len() > 1024 * 1024 {
        return Err(invalid_arg(format!(
            "UNLEASH_MYSQL_TLS_CA_FILE invalide : {}",
            path.display()
        )));
    }
    Ok(())
}

fn read_confined_password_file(path: &Path) -> Result<Zeroizing<String>, StoreError> {
    let meta = fs::metadata(path).map_err(|_| {
        invalid_arg(format!(
            "UNLEASH_MYSQL_PASSWORD_FILE introuvable : {}",
            path.display()
        ))
    })?;
    if !meta.is_file() || meta.len() > 4096 {
        return Err(invalid_arg(
            "UNLEASH_MYSQL_PASSWORD_FILE doit être un fichier régulier <= 4 KiB".to_owned(),
        ));
    }
    #[cfg(unix)]
    {
        let mode = meta.permissions().mode() & 0o777;
        if mode & 0o027 != 0 {
            return Err(invalid_arg(format!(
                "UNLEASH_MYSQL_PASSWORD_FILE permissions trop larges ({mode:04o}, attendu 0400/0440/0600)"
            )));
        }
    }
    let mut raw = Zeroizing::new(String::new());
    let mut file = File::open(path).map_err(|_| {
        invalid_arg(format!(
            "lecture impossible de UNLEASH_MYSQL_PASSWORD_FILE : {}",
            path.display()
        ))
    })?;
    std::io::Read::read_to_string(&mut file, &mut raw)
        .map_err(|_| invalid_arg("UNLEASH_MYSQL_PASSWORD_FILE non UTF-8".to_owned()))?;
    let trimmed = raw.trim_end_matches(['\r', '\n']).to_owned();
    Ok(Zeroizing::new(trimmed))
}

impl fmt::Debug for MySqlHaConfig {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("MySqlHaConfig")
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tls_mode_rejects_unverified_modes_fail_closed() {
        assert_eq!(
            MySqlHaTlsMode::parse("verify_identity").ok(),
            Some(MySqlHaTlsMode::VerifyIdentity)
        );
        assert_eq!(
            MySqlHaTlsMode::parse("verify_ca").ok(),
            Some(MySqlHaTlsMode::VerifyCa)
        );
        for bad in ["disabled", "preferred", "required", "none", "off"] {
            assert!(
                MySqlHaTlsMode::parse(bad).is_err(),
                "mode TLS non vérifié '{bad}' doit être refusé"
            );
        }
    }

    #[test]
    fn config_parsing_enforces_tls_ca_password_permissions_and_redacts_debug() {
        let dir = tempfile::tempdir().ok();
        let Some(dir) = dir else {
            return;
        };
        let ca_path = dir.path().join("ca.pem");
        let pw_path = dir.path().join("mysql.pwd");
        assert!(
            fs::write(
                &ca_path,
                "-----BEGIN CERTIFICATE-----\nTEST\n-----END CERTIFICATE-----\n"
            )
            .is_ok()
        );
        assert!(fs::write(&pw_path, "s3cr3t-ha-pwd\n").is_ok());
        #[cfg(unix)]
        assert!(fs::set_permissions(&pw_path, fs::Permissions::from_mode(0o600)).is_ok());

        let base_vars = |extra: Vec<(&str, String)>| {
            let mut vars: Vec<(OsString, OsString)> = vec![
                ("UNLEASH_MYSQL_HOST".into(), "127.0.0.1".into()),
                ("UNLEASH_MYSQL_PORT".into(), "3306".into()),
                ("UNLEASH_MYSQL_DATABASE".into(), "unleash_ha".into()),
                ("UNLEASH_MYSQL_USER".into(), "unleash".into()),
                (
                    "UNLEASH_MYSQL_PASSWORD_FILE".into(),
                    pw_path.display().to_string().into(),
                ),
                (
                    "UNLEASH_MYSQL_TLS_CA_FILE".into(),
                    ca_path.display().to_string().into(),
                ),
            ];
            for (k, v) in extra {
                vars.push((k.into(), v.into()));
            }
            vars
        };

        let cfg = MySqlHaConfig::from_env_vars(base_vars(vec![]));
        assert!(cfg.is_ok(), "config valide attendue: {cfg:?}");
        if let Ok(cfg) = cfg {
            assert_eq!(cfg.password.as_str(), "s3cr3t-ha-pwd");
            let dbg = format!("{cfg:?}");
            assert!(
                !dbg.contains("s3cr3t-ha-pwd"),
                "mot de passe fui dans Debug"
            );
            assert!(dbg.contains("<REDACTED>"));
        }

        // Database name with SQL injection characters refused.
        let bad_db = MySqlHaConfig::from_env_vars(base_vars(vec![(
            "UNLEASH_MYSQL_DATABASE",
            "unleash;DROP TABLE x".into(),
        )]));
        assert!(bad_db.is_err());

        // Loose password file permissions refused fail-closed on Unix.
        #[cfg(unix)]
        {
            assert!(fs::set_permissions(&pw_path, fs::Permissions::from_mode(0o644)).is_ok());
            let bad_perm = MySqlHaConfig::from_env_vars(base_vars(vec![]));
            assert!(bad_perm.is_err());
        }
    }
}
