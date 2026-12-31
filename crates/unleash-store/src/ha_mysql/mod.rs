// SPDX-License-Identifier: Apache-2.0
//! Coordination HA multi-Pod (`HYP-UNL-009` / `active_lease`) et réplication d'instantanés
//! d'autorité fencés sur `MySQL` 8.4 `InnoDB` TLS.
//!
//! Ce module est volontairement distinct du harnais expérimental `crate::mysql` (10 tables
//! `unleash_f002_*` à empreinte de catalogue figée) afin de préserver intégralement les tests
//! `t_f002_mysql_*` tout en offrant la coordination distribuée atomique pour le ledger complet
//! `UnleashStore` (138 tables) et le registre partagé des sessions Web.

mod config;
mod coordinator;
mod snapshot;

pub use config::{MySqlHaConfig, MySqlHaTlsMode};
pub use coordinator::MySqlHaCoordinator;

use std::time::Duration;

use crate::error::StoreError;

/// Durée maximale d'une opération I/O `MySQL` HA avant échec borné.
pub(super) const HA_IO_BUDGET: Duration = Duration::from_secs(5);

/// Taille maximale d'un instantané `SQLite` répliqué via `unleash_ha_authority_snapshots` (64 MiB).
pub const MAX_HA_SNAPSHOT_BYTES: usize = 64 * 1024 * 1024;

/// Instantané durable d'un bail HA observé dans `unleash_ha_leases`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HaLeaseSnapshot {
    /// Nom du bail (ex. `unleash-scheduler-leader`).
    pub lease_name: String,
    /// Identité du titulaire (`None` si libéré volontairement).
    pub holder_identity: Option<String>,
    /// URL interne optionnelle de la façade `unleash-web` du leader actif (relais Standby → Leader).
    pub leader_web_url: Option<String>,
    /// Jeton de clôture monotone (incrémenté à chaque changement/reprise de leadership).
    pub lease_transitions: u64,
    /// Instant Unix (ms, horloge serveur `MySQL`) du dernier renouvellement.
    pub renew_time_ms: i64,
    /// Instant Unix (ms, horloge serveur `MySQL`) d'expiration du bail.
    pub expires_at_ms: i64,
    /// Instant Unix (ms, horloge serveur `MySQL`) observé pendant la transaction.
    pub observed_now_ms: i64,
}

impl HaLeaseSnapshot {
    /// Indique si ce bail est détenu activement par `holder_id` à `observed_now_ms`.
    #[must_use]
    pub fn is_held_by(&self, holder_id: &str) -> bool {
        self.holder_identity.as_deref() == Some(holder_id)
            && self.observed_now_ms < self.expires_at_ms
    }

    /// Indique si le bail est expiré ou explicitement libéré à `observed_now_ms`.
    #[must_use]
    pub const fn is_expired(&self) -> bool {
        self.holder_identity.is_none() || self.observed_now_ms >= self.expires_at_ms
    }
}

/// Résultat d'une publication fencée d'instantané `SQLite` dans `MySQL`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PublishedHaSnapshot {
    /// Numéro séquentiel monotone de l'instantané publié (ou du dernier identique).
    pub snapshot_seq: u64,
    /// Clôture HA sous laquelle la publication a été validée atomiquement.
    pub lease_fence: u64,
    /// Lignée d'autorité du ledger `SQLite`.
    pub authority_generation: String,
    /// Époque daemon observée dans la base publiée.
    pub daemon_epoch: u64,
    /// Dernière séquence d'événement engagée dans le flux principal.
    pub last_event_sequence: u64,
    /// Empreinte SHA-256 hexadécimale de `unleash-authority.db`.
    pub db_sha256: String,
    /// Taille exacte en octets de la base sauvegardée.
    pub db_bytes: u64,
    /// `true` si la base locale était strictement identique au dernier instantané déjà publié.
    pub unchanged: bool,
}

/// Issue de l'hydratation d'un réplica promu leader depuis `unleash_ha_authority_snapshots`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum HaHydrationOutcome {
    /// Aucun instantané antérieur présent dans `MySQL` : premier démarrage vierge autorisé.
    FreshEmpty,
    /// Instantané vérifié (SHA-256 + `PRAGMA integrity_check`) installé atomiquement en local.
    Restored {
        /// Numéro séquentiel de l'instantané restauré.
        snapshot_seq: u64,
        /// Clôture HA qui avait publié cet instantané.
        lease_fence: u64,
        /// Lignée d'autorité restaurée.
        authority_generation: String,
        /// Époque daemon restaurée.
        daemon_epoch: u64,
        /// Dernière séquence d'événement restaurée.
        last_event_sequence: u64,
        /// Empreinte SHA-256 vérifiée.
        db_sha256: String,
        /// Taille exacte restaurée en octets.
        db_bytes: u64,
    },
}

pub(super) async fn resolve_tx_now_ms<'e, E>(
    executor: E,
    now_ms_override: Option<i64>,
) -> Result<i64, StoreError>
where
    E: sqlx::Executor<'e, Database = sqlx::MySql>,
{
    if let Some(ts) = now_ms_override {
        return Ok(ts);
    }
    sqlx::query_scalar("SELECT CAST(FLOOR(UNIX_TIMESTAMP(NOW(3)) * 1000) AS SIGNED)")
        .fetch_one(executor)
        .await
        .map_err(|_| unavailable("lecture horloge serveur MySQL"))
}

pub(super) fn validate_lease_identity(lease_name: &str, holder_id: &str) -> Result<(), StoreError> {
    if lease_name.trim().is_empty()
        || lease_name.len() > 128
        || !lease_name.bytes().all(|b| {
            b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'-' | b'_' | b'.')
        })
    {
        return Err(invalid_arg(format!(
            "lease_name '{lease_name}' invalide (1..=128 ASCII [a-z0-9._-])"
        )));
    }
    if holder_id.trim().is_empty()
        || holder_id.len() > 255
        || holder_id.chars().any(char::is_control)
    {
        return Err(invalid_arg(
            "holder_identity invalide (1..=255 caractères sans contrôle)".to_owned(),
        ));
    }
    Ok(())
}

pub(super) fn validate_leader_web_url(url: &str) -> Result<(), StoreError> {
    let trimmed = url.trim();
    if trimmed.is_empty()
        || trimmed.len() > 512
        || trimmed.chars().any(|c| c.is_control() || c.is_whitespace())
        || !(trimmed.starts_with("http://") || trimmed.starts_with("https://"))
    {
        return Err(invalid_arg(
            "UNLEASH_HA_ADVERTISE_WEB_URL invalide (http:// ou https:// sans espace ni contrôle, <= 512 octets)"
                .to_owned(),
        ));
    }
    Ok(())
}

pub(super) fn invalid_arg(message: String) -> StoreError {
    StoreError::InvalidArgument {
        reason: None,
        message,
    }
}

pub(super) fn unavailable(operation: &str) -> StoreError {
    StoreError::StorageUnavailable(format!("MySQL HA {operation}"))
}
