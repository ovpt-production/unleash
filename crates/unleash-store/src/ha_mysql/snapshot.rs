// SPDX-License-Identifier: Apache-2.0
//! Réplication fencée d'instantanés chauds `SQLite` (`rusqlite::backup::Backup`, SHA-256,
//! `PRAGMA integrity_check`) et hydratation atomique `0600` depuis `MySQL` 8.4 `InnoDB`.

use std::fs;
use std::io::Write as _;
#[cfg(unix)]
use std::os::unix::fs::OpenOptionsExt as _;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use rusqlite::backup::Backup;
use rusqlite::{Connection, OpenFlags};
use sha2::{Digest as _, Sha256};
use sqlx::{MySql, Transaction};
use tokio::time::timeout;

use crate::error::StoreError;
use crate::fs_sync::{set_dir_permissions_0700, sync_dir};
use crate::persist_sync::AUTHORITY_DB_FILENAME;

use super::{
    HaHydrationOutcome, MAX_HA_SNAPSHOT_BYTES, MySqlHaCoordinator, PublishedHaSnapshot,
    invalid_arg, resolve_tx_now_ms, unavailable, validate_lease_identity,
};

/// Nombre d'instantanés récents conservés par `lease_name` dans `MySQL`.
const RETAINED_SNAPSHOT_GENERATIONS: u64 = 3;

static TMP_SNAP_COUNTER: AtomicU64 = AtomicU64::new(1);

type PrevSnapshotRow = (u64, u64, String, u64, u64, String);
type FullSnapshotRow = (u64, u64, String, u64, u64, String, u64, Vec<u8>);

struct CapturedSqliteSnapshot {
    authority_generation: String,
    daemon_epoch: u64,
    last_event_sequence: u64,
    db_sha256: String,
    payload: Vec<u8>,
}

impl MySqlHaCoordinator {
    /// Capture à chaud un instantané intègre du ledger `SQLite` local (`rusqlite::backup::Backup`,
    /// `PRAGMA integrity_check`, SHA-256) et le publie **atomiquement sous garde de la clôture HA
    /// `fence` (`SELECT ... FOR UPDATE` sur `unleash_ha_leases`)**.
    ///
    /// Un ancien leader ralenti dont le bail a expiré ou été repris est strictement rejeté avec
    /// [`StoreError::StaleFence`] sans modifier `unleash_ha_authority_snapshots`.
    ///
    /// # Errors
    /// Retourne [`StoreError::StaleFence`] si le jeton de clôture est périmé ou si la séquence
    /// régresse, [`StoreError::StorageUnavailable`] sur panne `MySQL`, ou [`StoreError::Io`] /
    /// [`StoreError::EvidenceUnavailable`] si la base locale est illisible ou corrompue.
    pub async fn publish_fenced_sqlite_snapshot(
        &self,
        lease_name: &str,
        holder_id: &str,
        fence: u64,
        data_root: &Path,
        now_ms_override: Option<i64>,
    ) -> Result<PublishedHaSnapshot, StoreError> {
        validate_lease_identity(lease_name, holder_id)?;
        let root = data_root.to_path_buf();
        let captured = tokio::task::spawn_blocking(move || capture_sqlite_snapshot_bytes(&root))
            .await
            .map_err(|err| {
                unavailable(&format!("tâche capture instantané interrompue ({err})"))
            })??;
        let db_bytes = u64::try_from(captured.payload.len())
            .map_err(|_| invalid_arg("taille d'instantané hors borne".to_owned()))?;

        timeout(Duration::from_secs(15), async {
            let mut conn = self
                .pool
                .acquire()
                .await
                .map_err(|_| unavailable("connexion publication instantané"))?;
            sqlx::query("SET SESSION TRANSACTION ISOLATION LEVEL REPEATABLE READ")
                .execute(&mut *conn)
                .await
                .map_err(|_| unavailable("isolation publication instantané"))?;
            let mut tx = sqlx::Connection::begin(&mut *conn)
                .await
                .map_err(|_| unavailable("ouverture transaction publication instantané"))?;
            let now_ms = resolve_tx_now_ms(&mut *tx, now_ms_override).await?;

            verify_fenced_lease_in_tx(&mut tx, lease_name, holder_id, fence, now_ms).await?;
            if let Some(unchanged) =
                check_snapshot_monotonicity(&mut tx, lease_name, fence, &captured, db_bytes).await?
            {
                tx.commit()
                    .await
                    .map_err(|_| unavailable("commit publication inchangée"))?;
                return Ok(unchanged);
            }

            let snapshot_seq = insert_snapshot_and_prune(
                &mut tx, lease_name, holder_id, fence, &captured, db_bytes, now_ms,
            )
            .await?;
            tx.commit()
                .await
                .map_err(|_| unavailable("commit instantané HA"))?;

            Ok(PublishedHaSnapshot {
                snapshot_seq,
                lease_fence: fence,
                authority_generation: captured.authority_generation,
                daemon_epoch: captured.daemon_epoch,
                last_event_sequence: captured.last_event_sequence,
                db_sha256: captured.db_sha256,
                db_bytes,
                unchanged: false,
            })
        })
        .await
        .map_err(|_| unavailable("délai publication instantané HA dépassé"))?
    }

    /// Hydrate localement `data_root/unleash-authority.db` depuis le dernier instantané vérifié
    /// dans `unleash_ha_authority_snapshots` avant la prise de leadership.
    ///
    /// # Errors
    /// Échoue en mode fail-closed si le SHA-256 ou `PRAGMA integrity_check` échoue, ou si `MySQL`
    /// est indisponible.
    pub async fn hydrate_latest_sqlite_snapshot(
        &self,
        lease_name: &str,
        data_root: &Path,
    ) -> Result<HaHydrationOutcome, StoreError> {
        if lease_name.trim().is_empty() || lease_name.len() > 128 {
            return Err(invalid_arg("lease_name invalide".to_owned()));
        }
        let row: Option<FullSnapshotRow> = timeout(Duration::from_secs(15), async {
            let mut conn = self
                .pool
                .acquire()
                .await
                .map_err(|_| unavailable("connexion hydratation HA"))?;
            sqlx::query_as(
                "SELECT snapshot_seq, lease_fence, authority_generation, daemon_epoch,
                            last_event_sequence, db_sha256, db_bytes, db_payload
                     FROM unleash_ha_authority_snapshots
                     WHERE lease_name = ?
                     ORDER BY snapshot_seq DESC
                     LIMIT 1",
            )
            .bind(lease_name)
            .fetch_optional(&mut *conn)
            .await
            .map_err(|_| unavailable("lecture dernier instantané HA"))
        })
        .await
        .map_err(|_| unavailable("délai hydratation instantané HA dépassé"))??;

        let Some((
            snapshot_seq,
            lease_fence,
            authority_generation,
            daemon_epoch,
            last_event_sequence,
            db_sha256,
            db_bytes,
            payload,
        )) = row
        else {
            return Ok(HaHydrationOutcome::FreshEmpty);
        };

        verify_snapshot_digest(&payload, db_bytes, &db_sha256)?;
        let root = data_root.to_path_buf();
        tokio::task::spawn_blocking(move || install_verified_sqlite_bytes(&root, &payload))
            .await
            .map_err(|err| unavailable(&format!("tâche installation instantané ({err})")))??;

        Ok(HaHydrationOutcome::Restored {
            snapshot_seq,
            lease_fence,
            authority_generation,
            daemon_epoch,
            last_event_sequence,
            db_sha256,
            db_bytes,
        })
    }
}

async fn verify_fenced_lease_in_tx(
    tx: &mut Transaction<'_, MySql>,
    lease_name: &str,
    holder_id: &str,
    fence: u64,
    now_ms: i64,
) -> Result<(), StoreError> {
    let lease_row: Option<(String, u64, i64, i8)> = sqlx::query_as(
        "SELECT holder_identity, lease_transitions, expires_at_ms, released
         FROM unleash_ha_leases WHERE lease_name = ? FOR UPDATE",
    )
    .bind(lease_name)
    .fetch_optional(&mut **tx)
    .await
    .map_err(|_| unavailable("lecture bail lors de la publication"))?;
    let Some((cur_holder, cur_fence, cur_expires, cur_released)) = lease_row else {
        return Err(StoreError::StaleFence {
            message: format!("bail HA '{lease_name}' absent à la publication"),
        });
    };
    if cur_released != 0 || cur_holder != holder_id || cur_fence != fence || now_ms >= cur_expires {
        return Err(StoreError::StaleFence {
            message: format!(
                "publication refusée : clôture HA périmée (attendue {cur_fence}, fournie {fence}, titulaire '{cur_holder}')"
            ),
        });
    }
    Ok(())
}

async fn check_snapshot_monotonicity(
    tx: &mut Transaction<'_, MySql>,
    lease_name: &str,
    fence: u64,
    captured: &CapturedSqliteSnapshot,
    db_bytes: u64,
) -> Result<Option<PublishedHaSnapshot>, StoreError> {
    let prev: Option<PrevSnapshotRow> = sqlx::query_as(
        "SELECT snapshot_seq, lease_fence, authority_generation, daemon_epoch,
                last_event_sequence, db_sha256
         FROM unleash_ha_authority_snapshots
         WHERE lease_name = ?
         ORDER BY snapshot_seq DESC
         LIMIT 1
         FOR UPDATE",
    )
    .bind(lease_name)
    .fetch_optional(&mut **tx)
    .await
    .map_err(|_| unavailable("lecture dernier instantané HA"))?;

    let Some((prev_seq, prev_fence, prev_auth, prev_epoch, prev_ev_seq, prev_sha)) = prev else {
        return Ok(None);
    };
    if fence < prev_fence {
        return Err(StoreError::StaleFence {
            message: format!(
                "clôture {fence} antérieure au dernier instantané publié ({prev_fence})"
            ),
        });
    }
    if prev_auth != captured.authority_generation {
        return Ok(None);
    }
    if (captured.daemon_epoch, captured.last_event_sequence) < (prev_epoch, prev_ev_seq) {
        return Err(StoreError::StaleFence {
            message: format!(
                "régression de position ledger refusée (local=({}, {}) < publié=({}, {}))",
                captured.daemon_epoch, captured.last_event_sequence, prev_epoch, prev_ev_seq
            ),
        });
    }
    if prev_epoch == captured.daemon_epoch
        && prev_ev_seq == captured.last_event_sequence
        && prev_sha == captured.db_sha256
    {
        return Ok(Some(PublishedHaSnapshot {
            snapshot_seq: prev_seq,
            lease_fence: fence,
            authority_generation: captured.authority_generation.clone(),
            daemon_epoch: captured.daemon_epoch,
            last_event_sequence: captured.last_event_sequence,
            db_sha256: captured.db_sha256.clone(),
            db_bytes,
            unchanged: true,
        }));
    }
    Ok(None)
}

async fn insert_snapshot_and_prune(
    tx: &mut Transaction<'_, MySql>,
    lease_name: &str,
    holder_id: &str,
    fence: u64,
    captured: &CapturedSqliteSnapshot,
    db_bytes: u64,
    now_ms: i64,
) -> Result<u64, StoreError> {
    let res = sqlx::query(
        "INSERT INTO unleash_ha_authority_snapshots
         (lease_name, holder_identity, lease_fence, authority_generation, daemon_epoch,
          last_event_sequence, db_sha256, db_bytes, db_payload, created_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(lease_name)
    .bind(holder_id)
    .bind(fence)
    .bind(&captured.authority_generation)
    .bind(captured.daemon_epoch)
    .bind(captured.last_event_sequence)
    .bind(&captured.db_sha256)
    .bind(db_bytes)
    .bind(captured.payload.as_slice())
    .bind(now_ms)
    .execute(&mut **tx)
    .await
    .map_err(|err| unavailable(&format!("insertion instantané HA ({err})")))?;
    let snapshot_seq = res.last_insert_id();

    let keep_cutoff: Option<u64> = sqlx::query_scalar(
        "SELECT snapshot_seq FROM unleash_ha_authority_snapshots
         WHERE lease_name = ?
         ORDER BY snapshot_seq DESC
         LIMIT 1 OFFSET ?",
    )
    .bind(lease_name)
    .bind(RETAINED_SNAPSHOT_GENERATIONS.saturating_sub(1))
    .fetch_optional(&mut **tx)
    .await
    .map_err(|_| unavailable("calcul rétention instantanés HA"))?;
    if let Some(cutoff) = keep_cutoff {
        let _ = sqlx::query(
            "DELETE FROM unleash_ha_authority_snapshots
             WHERE lease_name = ? AND snapshot_seq < ?",
        )
        .bind(lease_name)
        .bind(cutoff)
        .execute(&mut **tx)
        .await;
    }
    Ok(snapshot_seq)
}

fn verify_snapshot_digest(
    payload: &[u8],
    expected_bytes: u64,
    expected_sha: &str,
) -> Result<(), StoreError> {
    let actual_len = u64::try_from(payload.len())
        .map_err(|_| StoreError::StorageCorrupt("taille d'instantané HA hors borne".into()))?;
    if actual_len != expected_bytes {
        return Err(StoreError::StorageCorrupt(format!(
            "taille d'instantané HA divergente ({actual_len} != {expected_bytes})"
        )));
    }
    let actual_sha = hex::encode(Sha256::digest(payload));
    if actual_sha != expected_sha {
        return Err(StoreError::StorageCorrupt(format!(
            "SHA-256 instantané HA divergent ({actual_sha} != {expected_sha})"
        )));
    }
    Ok(())
}

fn capture_sqlite_snapshot_bytes(data_root: &Path) -> Result<CapturedSqliteSnapshot, StoreError> {
    let src_db = data_root.join(AUTHORITY_DB_FILENAME);
    if !src_db.is_file() {
        return Err(StoreError::NotFound(format!(
            "base SQLite locale absente : {}",
            src_db.display()
        )));
    }
    let counter = TMP_SNAP_COUNTER.fetch_add(1, Ordering::Relaxed);
    let tmp_path = data_root.join(format!(".ha-snap.tmp.{}.{counter}", std::process::id()));
    let _cleanup = TempFileCleanup(tmp_path.clone());

    let src_conn = Connection::open_with_flags(
        &src_db,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )?;
    src_conn.busy_timeout(Duration::from_secs(5))?;

    let mut dst_conn = Connection::open_with_flags(
        &tmp_path,
        OpenFlags::SQLITE_OPEN_READ_WRITE
            | OpenFlags::SQLITE_OPEN_CREATE
            | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )?;
    dst_conn.busy_timeout(Duration::from_secs(5))?;
    dst_conn.execute_batch("PRAGMA journal_mode = DELETE; PRAGMA synchronous = FULL;")?;
    {
        let backup = Backup::new(&src_conn, &mut dst_conn)?;
        backup.run_to_completion(256, Duration::from_millis(5), None)?;
    }
    drop(src_conn);

    verify_integrity_conn(&dst_conn)?;
    let (authority_generation, daemon_epoch_i64, stream_id): (String, i64, String) = dst_conn
        .query_row(
            "SELECT authority_generation, daemon_epoch, stream_id FROM daemon_state WHERE singleton = 1",
            [],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )?;
    let last_seq_i64: i64 = dst_conn.query_row(
        "SELECT COALESCE(MAX(sequence), 0) FROM events WHERE stream_id = ?1",
        [&stream_id],
        |r| r.get(0),
    )?;
    drop(dst_conn);

    let daemon_epoch = u64::try_from(daemon_epoch_i64)
        .map_err(|_| StoreError::InvariantViolation("daemon_epoch négatif".into()))?;
    let last_event_sequence = u64::try_from(last_seq_i64)
        .map_err(|_| StoreError::InvariantViolation("last_event_sequence négatif".into()))?;

    let payload = fs::read(&tmp_path)?;
    if payload.is_empty() || payload.len() > MAX_HA_SNAPSHOT_BYTES {
        return Err(StoreError::EvidenceUnavailable(format!(
            "taille d'instantané HA hors bornes ({} octets, max {MAX_HA_SNAPSHOT_BYTES})",
            payload.len()
        )));
    }
    let db_sha256 = hex::encode(Sha256::digest(&payload));

    Ok(CapturedSqliteSnapshot {
        authority_generation,
        daemon_epoch,
        last_event_sequence,
        db_sha256,
        payload,
    })
}

fn install_verified_sqlite_bytes(data_root: &Path, payload: &[u8]) -> Result<(), StoreError> {
    fs::create_dir_all(data_root)?;
    set_dir_permissions_0700(data_root)?;
    let counter = TMP_SNAP_COUNTER.fetch_add(1, Ordering::Relaxed);
    let tmp_path = data_root.join(format!(".ha-hydrate.tmp.{}.{counter}", std::process::id()));
    let cleanup = TempFileCleanup(tmp_path.clone());

    {
        let mut opts = fs::OpenOptions::new();
        opts.create_new(true).write(true);
        #[cfg(unix)]
        opts.mode(0o600);
        let mut f = opts.open(&tmp_path)?;
        f.write_all(payload)?;
        f.sync_all()?;
    }

    let check_conn = Connection::open_with_flags(
        &tmp_path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )?;
    verify_integrity_conn(&check_conn)?;
    drop(check_conn);

    for suffix in ["-wal", "-shm", "-journal"] {
        let sidecar = data_root.join(format!("{AUTHORITY_DB_FILENAME}{suffix}"));
        if sidecar.exists() {
            fs::remove_file(&sidecar)?;
        }
    }

    let dst_db = data_root.join(AUTHORITY_DB_FILENAME);
    fs::rename(&tmp_path, &dst_db)?;
    std::mem::forget(cleanup);
    fs::create_dir_all(data_root.join("artifacts"))?;
    fs::create_dir_all(data_root.join("maintenance"))?;
    sync_dir(data_root)?;
    Ok(())
}

fn verify_integrity_conn(conn: &Connection) -> Result<(), StoreError> {
    let mut stmt = conn.prepare("PRAGMA integrity_check")?;
    let rows = stmt.query_map([], |r| r.get::<_, String>(0))?;
    let mut results = Vec::new();
    for row in rows {
        results.push(row?);
    }
    if results.len() == 1
        && results
            .first()
            .is_some_and(|v| v.eq_ignore_ascii_case("ok"))
    {
        Ok(())
    } else {
        Err(StoreError::StorageCorrupt(format!(
            "PRAGMA integrity_check instantané HA en échec : {}",
            results.join("; ")
        )))
    }
}

struct TempFileCleanup(PathBuf);

impl Drop for TempFileCleanup {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.0);
    }
}
