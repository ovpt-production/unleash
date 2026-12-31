// SPDX-License-Identifier: Apache-2.0
//! Coordinateur de bail atomique `MySQL` 8.4 `InnoDB` (`unleash_ha_leases`) et qualification schéma.

use std::fmt;
use std::time::Duration;

use sqlx::mysql::MySqlPoolOptions;
use sqlx::{MySql, MySqlPool, Transaction};
use tokio::time::timeout;

use crate::error::StoreError;

use super::{
    HA_IO_BUDGET, HaLeaseSnapshot, MySqlHaConfig, invalid_arg, resolve_tx_now_ms, unavailable,
    validate_leader_web_url, validate_lease_identity,
};

const CREATE_LEASES_TABLE_SQL: &str = "
CREATE TABLE IF NOT EXISTS unleash_ha_leases (
    lease_name VARCHAR(128) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
    holder_identity VARCHAR(255) NOT NULL,
    leader_web_url VARCHAR(512) NULL,
    lease_transitions BIGINT UNSIGNED NOT NULL,
    renew_time_ms BIGINT NOT NULL,
    expires_at_ms BIGINT NOT NULL,
    released TINYINT(1) NOT NULL DEFAULT 0,
    updated_at_ms BIGINT NOT NULL,
    CONSTRAINT unleash_ha_lease_transitions_pos CHECK (lease_transitions >= 1),
    CONSTRAINT unleash_ha_lease_expiry_order CHECK (expires_at_ms >= renew_time_ms)
) ENGINE = InnoDB DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin
";

const CREATE_SNAPSHOTS_TABLE_SQL: &str = "
CREATE TABLE IF NOT EXISTS unleash_ha_authority_snapshots (
    snapshot_seq BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    lease_name VARCHAR(128) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    holder_identity VARCHAR(255) NOT NULL,
    lease_fence BIGINT UNSIGNED NOT NULL,
    authority_generation CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    daemon_epoch BIGINT UNSIGNED NOT NULL,
    last_event_sequence BIGINT UNSIGNED NOT NULL,
    db_sha256 CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    db_bytes BIGINT UNSIGNED NOT NULL,
    db_payload LONGBLOB NOT NULL,
    created_at_ms BIGINT NOT NULL,
    KEY idx_ha_snap_lease_seq (lease_name, snapshot_seq),
    CONSTRAINT unleash_ha_snap_fence_pos CHECK (lease_fence >= 1),
    CONSTRAINT unleash_ha_snap_bytes_pos CHECK (db_bytes > 0)
) ENGINE = InnoDB DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin
";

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

type LeaseRow = (String, Option<String>, u64, i64, i64, i8);

enum AcquireOnceError {
    TransientContention,
    Store(StoreError),
}

struct LeaseTransitionRequest<'a> {
    lease_name: &'a str,
    holder_id: &'a str,
    leader_web_url: Option<&'a str>,
    now_ms: i64,
    expires_at_ms: i64,
}

/// Coordinateur HA multi-Pod sur `MySQL` 8.4 `InnoDB` TLS.
#[derive(Clone)]
pub struct MySqlHaCoordinator {
    pub(super) pool: MySqlPool,
    database: String,
}

impl MySqlHaCoordinator {
    /// Connecte le pool TLS strict vers `MySQL` 8.4, qualifie la durabilité `InnoDB` et assure le
    /// schéma consolidé HA (`unleash_ha_leases`, `unleash_ha_authority_snapshots`,
    /// `unleash_ha_web_sessions`).
    ///
    /// # Errors
    /// Retourne [`StoreError::StorageUnavailable`] si le serveur est injoignable ou non qualifié.
    pub async fn connect(config: MySqlHaConfig) -> Result<Self, StoreError> {
        let options = config.to_connect_options()?;
        let database = config.database.clone();
        let pool = timeout(
            HA_IO_BUDGET,
            MySqlPoolOptions::new()
                .max_connections(4)
                .min_connections(1)
                .acquire_timeout(HA_IO_BUDGET)
                .connect_with(options),
        )
        .await
        .map_err(|_| unavailable("délai de connexion TLS dépassé"))?
        .map_err(|err| unavailable(&format!("connexion TLS impossible ({err})")))?;

        let coordinator = Self { pool, database };
        coordinator.qualify_and_init_schema().await?;
        Ok(coordinator)
    }

    /// Expose un accès clonable au pool qualifié (pour les tests ou adaptateurs internes).
    #[must_use]
    pub fn pool(&self) -> &MySqlPool {
        &self.pool
    }

    /// Ferme proprement le pool de connexions `MySQL` HA.
    pub async fn close(&self) {
        self.pool.close().await;
    }

    async fn qualify_and_init_schema(&self) -> Result<(), StoreError> {
        timeout(HA_IO_BUDGET, async {
            let mut conn = self
                .pool
                .acquire()
                .await
                .map_err(|_| unavailable("acquisition de connexion"))?;
            let version: Option<String> = sqlx::query_scalar(
                "SELECT VERSION() FROM DUAL
                 WHERE CAST(DATABASE() AS BINARY) = CAST(? AS BINARY)
                   AND @@GLOBAL.innodb_flush_log_at_trx_commit = 1
                   AND @@GLOBAL.read_only = 0
                   AND @@GLOBAL.foreign_key_checks = 1
                   AND @@SESSION.foreign_key_checks = 1",
            )
            .bind(&self.database)
            .fetch_optional(&mut *conn)
            .await
            .map_err(|_| unavailable("qualification du serveur MySQL HA"))?;
            if !version.is_some_and(|v| v.starts_with("8.4.")) {
                return Err(unavailable(
                    "serveur MySQL 8.4 InnoDB durable (flush_log=1, read_only=0) requis",
                ));
            }
            for ddl in [
                CREATE_LEASES_TABLE_SQL,
                CREATE_SNAPSHOTS_TABLE_SQL,
                CREATE_WEB_SESSIONS_TABLE_SQL,
            ] {
                sqlx::query(ddl)
                    .execute(&mut *conn)
                    .await
                    .map_err(|err| unavailable(&format!("initialisation schéma HA ({err})")))?;
            }
            Ok(())
        })
        .await
        .map_err(|_| unavailable("délai de qualification schéma HA dépassé"))?
    }

    /// Acquiert ou renouvelle atomiquement le bail `lease_name` pour `holder_id`.
    ///
    /// Lorsque `now_ms_override` vaut `None`, l'horloge serveur UTC de `MySQL` est utilisée afin
    /// d'éliminer tout risque de split-brain par dérive d'horloge entre nœuds.
    ///
    /// # Errors
    /// Retourne [`StoreError::InvalidArgument`] si les paramètres sont invalides, ou
    /// [`StoreError::StorageUnavailable`] si le serveur `MySQL` est indisponible.
    pub async fn acquire_or_renew(
        &self,
        lease_name: &str,
        holder_id: &str,
        leader_web_url: Option<&str>,
        lease_duration_ms: u64,
        now_ms_override: Option<i64>,
    ) -> Result<HaLeaseSnapshot, StoreError> {
        validate_lease_identity(lease_name, holder_id)?;
        if let Some(url) = leader_web_url {
            validate_leader_web_url(url)?;
        }
        let dur_i64 = i64::try_from(lease_duration_ms)
            .map_err(|_| invalid_arg("lease_duration_ms hors plage".to_owned()))?;
        if dur_i64 <= 0 {
            return Err(invalid_arg(
                "lease_duration_ms doit être strictement positif".to_owned(),
            ));
        }

        for attempt in 0..4_u8 {
            let outcome = timeout(
                HA_IO_BUDGET,
                self.acquire_or_renew_once(
                    lease_name,
                    holder_id,
                    leader_web_url,
                    dur_i64,
                    now_ms_override,
                ),
            )
            .await
            .map_err(|_| unavailable("délai acquire_or_renew dépassé"))?;
            match outcome {
                Ok(snap) => return Ok(snap),
                Err(AcquireOnceError::TransientContention) if attempt < 3 => {
                    tokio::time::sleep(Duration::from_millis(25 * u64::from(attempt + 1))).await;
                }
                Err(AcquireOnceError::TransientContention) => {
                    return Err(unavailable("contention d'acquisition du bail"));
                }
                Err(AcquireOnceError::Store(err)) => return Err(err),
            }
        }
        Err(unavailable("échec d'acquisition du bail"))
    }

    async fn acquire_or_renew_once(
        &self,
        lease_name: &str,
        holder_id: &str,
        leader_web_url: Option<&str>,
        dur_i64: i64,
        now_ms_override: Option<i64>,
    ) -> Result<HaLeaseSnapshot, AcquireOnceError> {
        let mut conn = self
            .pool
            .acquire()
            .await
            .map_err(|_| AcquireOnceError::Store(unavailable("acquisition connexion bail")))?;
        seed_lease_row_idempotent(&mut conn, lease_name).await?;

        sqlx::query("SET SESSION TRANSACTION ISOLATION LEVEL REPEATABLE READ")
            .execute(&mut *conn)
            .await
            .map_err(|_| AcquireOnceError::Store(unavailable("isolation transaction bail")))?;
        let mut tx = sqlx::Connection::begin(&mut *conn)
            .await
            .map_err(|_| AcquireOnceError::Store(unavailable("ouverture transaction bail")))?;

        let now_ms = resolve_tx_now_ms(&mut *tx, now_ms_override)
            .await
            .map_err(AcquireOnceError::Store)?;
        let req = LeaseTransitionRequest {
            lease_name,
            holder_id,
            leader_web_url,
            now_ms,
            expires_at_ms: now_ms.saturating_add(dur_i64),
        };
        let existing = lock_lease_row(&mut tx, lease_name).await?;
        let snapshot = match existing {
            Some(row) => apply_existing_lease_transition(&mut tx, &req, row).await?,
            None => insert_initial_lease_row(&mut tx, &req).await?,
        };
        tx.commit()
            .await
            .map_err(|_| AcquireOnceError::Store(unavailable("engagement transaction bail")))?;
        Ok(snapshot)
    }

    /// Vérifie atomiquement que `holder_id` détient toujours la clôture `fence` active et non expirée.
    ///
    /// # Errors
    /// Retourne [`StoreError::StaleFence`] si le bail a changé de titulaire, a été libéré ou a expiré,
    /// ou [`StoreError::StorageUnavailable`] si le serveur `MySQL` est indisponible.
    pub async fn verify_active_fence(
        &self,
        lease_name: &str,
        holder_id: &str,
        fence: u64,
        now_ms_override: Option<i64>,
    ) -> Result<(), StoreError> {
        validate_lease_identity(lease_name, holder_id)?;
        timeout(HA_IO_BUDGET, async {
            let mut conn = self
                .pool
                .acquire()
                .await
                .map_err(|_| unavailable("connexion verify_active_fence"))?;
            let now_ms = resolve_tx_now_ms(&mut *conn, now_ms_override).await?;
            let row: Option<(String, u64, i64, i8)> = sqlx::query_as(
                "SELECT holder_identity, lease_transitions, expires_at_ms, released
                 FROM unleash_ha_leases WHERE lease_name = ?",
            )
            .bind(lease_name)
            .fetch_optional(&mut *conn)
            .await
            .map_err(|_| unavailable("lecture verify_active_fence"))?;
            let Some((cur_holder, cur_fence, cur_expires, cur_released)) = row else {
                return Err(StoreError::StaleFence {
                    message: format!("bail HA '{lease_name}' absent (clôture {fence} périmée)"),
                });
            };
            if cur_released == 0
                && cur_holder == holder_id
                && cur_fence == fence
                && now_ms < cur_expires
            {
                Ok(())
            } else {
                Err(StoreError::StaleFence {
                    message: format!(
                        "clôture HA périmée pour '{lease_name}' (fournie {fence}, courante {cur_fence}, titulaire '{cur_holder}', released={cur_released})"
                    ),
                })
            }
        })
        .await
        .map_err(|_| unavailable("délai verify_active_fence dépassé"))?
    }

    /// Libère volontairement le bail si et seulement s'il est encore détenu par `holder_id` (`SIGTERM`).
    ///
    /// # Errors
    /// Retourne [`StoreError::StorageUnavailable`] si le serveur `MySQL` est indisponible.
    pub async fn release(
        &self,
        lease_name: &str,
        holder_id: &str,
        now_ms_override: Option<i64>,
    ) -> Result<bool, StoreError> {
        validate_lease_identity(lease_name, holder_id)?;
        timeout(HA_IO_BUDGET, async {
            let mut conn = self
                .pool
                .acquire()
                .await
                .map_err(|_| unavailable("connexion release bail"))?;
            let mut tx = sqlx::Connection::begin(&mut *conn)
                .await
                .map_err(|_| unavailable("transaction release bail"))?;
            let now_ms = resolve_tx_now_ms(&mut *tx, now_ms_override).await?;
            let row: Option<(String, i8)> = sqlx::query_as(
                "SELECT holder_identity, released FROM unleash_ha_leases WHERE lease_name = ? FOR UPDATE",
            )
            .bind(lease_name)
            .fetch_optional(&mut *tx)
            .await
            .map_err(|_| unavailable("lecture release bail"))?;
            let released = if let Some((cur_holder, cur_released)) = row
                && cur_released == 0
                && cur_holder == holder_id
            {
                sqlx::query(
                    "UPDATE unleash_ha_leases
                     SET released = 1, expires_at_ms = ?, updated_at_ms = ?
                     WHERE lease_name = ?",
                )
                .bind(now_ms)
                .bind(now_ms)
                .bind(lease_name)
                .execute(&mut *tx)
                .await
                .map_err(|_| unavailable("mise à jour release bail"))?;
                true
            } else {
                false
            };
            tx.commit()
                .await
                .map_err(|_| unavailable("commit release bail"))?;
            Ok(released)
        })
        .await
        .map_err(|_| unavailable("délai release bail dépassé"))?
    }

    /// Inspecte l'état courant du bail HA sans le modifier.
    ///
    /// # Errors
    /// Retourne [`StoreError::StorageUnavailable`] si le serveur `MySQL` est indisponible.
    pub async fn inspect(
        &self,
        lease_name: &str,
        now_ms_override: Option<i64>,
    ) -> Result<Option<HaLeaseSnapshot>, StoreError> {
        if lease_name.trim().is_empty() || lease_name.len() > 128 {
            return Err(invalid_arg("lease_name invalide".to_owned()));
        }
        timeout(HA_IO_BUDGET, async {
            let mut conn = self
                .pool
                .acquire()
                .await
                .map_err(|_| unavailable("connexion inspect bail"))?;
            let now_ms = resolve_tx_now_ms(&mut *conn, now_ms_override).await?;
            let row: Option<LeaseRow> = sqlx::query_as(
                "SELECT holder_identity, leader_web_url, lease_transitions, renew_time_ms,
                        expires_at_ms, released
                 FROM unleash_ha_leases WHERE lease_name = ?",
            )
            .bind(lease_name)
            .fetch_optional(&mut *conn)
            .await
            .map_err(|_| unavailable("lecture inspect bail"))?;
            Ok(row.map(
                |(holder, leader_web_url, transitions, renew, expires, released)| HaLeaseSnapshot {
                    lease_name: lease_name.to_owned(),
                    holder_identity: (released == 0).then_some(holder),
                    leader_web_url: (released == 0).then_some(leader_web_url).flatten(),
                    lease_transitions: transitions,
                    renew_time_ms: renew,
                    expires_at_ms: expires,
                    observed_now_ms: now_ms,
                },
            ))
        })
        .await
        .map_err(|_| unavailable("délai inspect bail dépassé"))?
    }
}

async fn seed_lease_row_idempotent(
    conn: &mut sqlx::pool::PoolConnection<MySql>,
    lease_name: &str,
) -> Result<(), AcquireOnceError> {
    // Amorçage idempotent hors transaction : garantit l'existence de la ligne avant
    // `SELECT ... FOR UPDATE`, éliminant les interblocages gap-lock InnoDB (1213).
    if let Err(err) = sqlx::query(
        "INSERT IGNORE INTO unleash_ha_leases
         (lease_name, holder_identity, leader_web_url, lease_transitions,
          renew_time_ms, expires_at_ms, released, updated_at_ms)
         VALUES (?, '', NULL, 0, 0, 0, 1, 0)",
    )
    .bind(lease_name)
    .execute(&mut **conn)
    .await
    {
        if is_retryable_mysql_contention(&err) {
            return Err(AcquireOnceError::TransientContention);
        }
        return Err(AcquireOnceError::Store(unavailable(
            "amorçage initial du bail",
        )));
    }
    Ok(())
}

async fn lock_lease_row(
    tx: &mut Transaction<'_, MySql>,
    lease_name: &str,
) -> Result<Option<LeaseRow>, AcquireOnceError> {
    sqlx::query_as(
        "SELECT holder_identity, leader_web_url, lease_transitions, renew_time_ms,
                expires_at_ms, released
         FROM unleash_ha_leases
         WHERE lease_name = ? FOR UPDATE",
    )
    .bind(lease_name)
    .fetch_optional(&mut **tx)
    .await
    .map_err(|err| {
        if is_retryable_mysql_contention(&err) {
            AcquireOnceError::TransientContention
        } else {
            AcquireOnceError::Store(unavailable("lecture bail FOR UPDATE"))
        }
    })
}

async fn apply_existing_lease_transition(
    tx: &mut Transaction<'_, MySql>,
    req: &LeaseTransitionRequest<'_>,
    row: LeaseRow,
) -> Result<HaLeaseSnapshot, AcquireOnceError> {
    let (cur_holder, cur_url, cur_transitions, cur_renew, cur_expires, cur_released) = row;
    let is_released = cur_released != 0;
    if !is_released && cur_holder == req.holder_id && req.now_ms < cur_expires {
        let next_url = req.leader_web_url.map(str::to_owned).or(cur_url);
        sqlx::query(
            "UPDATE unleash_ha_leases
             SET leader_web_url = ?, renew_time_ms = ?, expires_at_ms = ?, updated_at_ms = ?
             WHERE lease_name = ?",
        )
        .bind(&next_url)
        .bind(req.now_ms)
        .bind(req.expires_at_ms)
        .bind(req.now_ms)
        .bind(req.lease_name)
        .execute(&mut **tx)
        .await
        .map_err(|_| AcquireOnceError::Store(unavailable("renouvellement bail")))?;
        return Ok(HaLeaseSnapshot {
            lease_name: req.lease_name.to_owned(),
            holder_identity: Some(req.holder_id.to_owned()),
            leader_web_url: next_url,
            lease_transitions: cur_transitions,
            renew_time_ms: req.now_ms,
            expires_at_ms: req.expires_at_ms,
            observed_now_ms: req.now_ms,
        });
    }
    if is_released || req.now_ms >= cur_expires {
        let next_fence = cur_transitions.saturating_add(1);
        let next_url = req.leader_web_url.map(str::to_owned);
        sqlx::query(
            "UPDATE unleash_ha_leases
             SET holder_identity = ?, leader_web_url = ?, lease_transitions = ?,
                 renew_time_ms = ?, expires_at_ms = ?, released = 0, updated_at_ms = ?
             WHERE lease_name = ?",
        )
        .bind(req.holder_id)
        .bind(&next_url)
        .bind(next_fence)
        .bind(req.now_ms)
        .bind(req.expires_at_ms)
        .bind(req.now_ms)
        .bind(req.lease_name)
        .execute(&mut **tx)
        .await
        .map_err(|_| AcquireOnceError::Store(unavailable("prise de relais bail")))?;
        return Ok(HaLeaseSnapshot {
            lease_name: req.lease_name.to_owned(),
            holder_identity: Some(req.holder_id.to_owned()),
            leader_web_url: next_url,
            lease_transitions: next_fence,
            renew_time_ms: req.now_ms,
            expires_at_ms: req.expires_at_ms,
            observed_now_ms: req.now_ms,
        });
    }
    Ok(HaLeaseSnapshot {
        lease_name: req.lease_name.to_owned(),
        holder_identity: Some(cur_holder),
        leader_web_url: cur_url,
        lease_transitions: cur_transitions,
        renew_time_ms: cur_renew,
        expires_at_ms: cur_expires,
        observed_now_ms: req.now_ms,
    })
}

async fn insert_initial_lease_row(
    tx: &mut Transaction<'_, MySql>,
    req: &LeaseTransitionRequest<'_>,
) -> Result<HaLeaseSnapshot, AcquireOnceError> {
    let next_url = req.leader_web_url.map(str::to_owned);
    let inserted = sqlx::query(
        "INSERT INTO unleash_ha_leases
         (lease_name, holder_identity, leader_web_url, lease_transitions,
          renew_time_ms, expires_at_ms, released, updated_at_ms)
         VALUES (?, ?, ?, 1, ?, ?, 0, ?)",
    )
    .bind(req.lease_name)
    .bind(req.holder_id)
    .bind(&next_url)
    .bind(req.now_ms)
    .bind(req.expires_at_ms)
    .bind(req.now_ms)
    .execute(&mut **tx)
    .await;
    if let Err(err) = inserted {
        if is_retryable_mysql_contention(&err) {
            return Err(AcquireOnceError::TransientContention);
        }
        return Err(AcquireOnceError::Store(unavailable(
            "insertion initiale du bail",
        )));
    }
    Ok(HaLeaseSnapshot {
        lease_name: req.lease_name.to_owned(),
        holder_identity: Some(req.holder_id.to_owned()),
        leader_web_url: next_url,
        lease_transitions: 1,
        renew_time_ms: req.now_ms,
        expires_at_ms: req.expires_at_ms,
        observed_now_ms: req.now_ms,
    })
}

fn is_retryable_mysql_contention(err: &sqlx::Error) -> bool {
    err.as_database_error().is_some_and(|db_err| {
        if db_err.is_unique_violation() {
            return true;
        }
        matches!(
            db_err.code().as_deref(),
            Some("1062" | "1205" | "1213" | "40001")
        )
    })
}

impl fmt::Debug for MySqlHaCoordinator {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("MySqlHaCoordinator")
            .field("database", &self.database)
            .finish_non_exhaustive()
    }
}
