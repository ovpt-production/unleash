// SPDX-License-Identifier: Apache-2.0
//! Boucle de supervision du leader actif HA : renouvellement périodique du bail, synchronisation
//! fencée des instantanés `SQLite`, auto-démotion anti-split-brain et arrêt gracieux `SIGTERM`.

use std::path::Path;
use std::process::ExitCode;
use std::sync::Arc;
use std::time::{Duration, Instant};

use tokio::signal::unix::Signal;
use unleash_store::StoreError;
use unleash_store::ha_mysql::{HaLeaseSnapshot, MySqlHaCoordinator};
use unleash_store::persist_sync::{LocalDataFingerprint, local_data_fingerprint};

use crate::daemon::DaemonHandle;
use crate::ha_leader::{HaActiveConfig, HaLeaseGuard};

use super::wait_sigterm;

const SNAPSHOT_SYNC_MAX_INTERVAL: Duration = Duration::from_millis(500);

pub(super) enum LeaderOutcome {
    Demoted,
    Exit(ExitCode),
}

enum LeaderEvent {
    DaemonStopped,
    Signal(&'static str),
    Tick,
}

#[expect(
    clippy::too_many_arguments,
    reason = "Boucle de supervision leader actif : renouvellement bail, sync instantanés et arrêt"
)]
pub(super) async fn run_active_leader_loop(
    ha_cfg: &HaActiveConfig,
    data_root: &Path,
    coordinator: &MySqlHaCoordinator,
    ha_guard: &Arc<HaLeaseGuard>,
    handle: DaemonHandle,
    active_fence: u64,
    current_snap: &mut HaLeaseSnapshot,
    sigterm: &mut Option<Signal>,
) -> LeaderOutcome {
    let mut last_published_fp =
        publish_initial_snapshot(ha_cfg, data_root, coordinator, active_fence).await;

    let retry_period = ha_cfg.timing.retry_period();
    let renew_deadline = Duration::from_millis(ha_cfg.timing.renew_deadline_ms);
    let tick_interval = retry_period.min(SNAPSHOT_SYNC_MAX_INTERVAL);
    let mut last_renew_ok = Instant::now();
    let mut last_renew_attempt = Instant::now();

    loop {
        let event = tokio::select! {
            biased;
            _ = handle.wait_stopped() => LeaderEvent::DaemonStopped,
            _ = tokio::signal::ctrl_c() => LeaderEvent::Signal("SIGINT"),
            () = wait_sigterm(sigterm) => LeaderEvent::Signal("SIGTERM"),
            () = tokio::time::sleep(tick_interval) => LeaderEvent::Tick,
        };

        match event {
            LeaderEvent::DaemonStopped => {
                publish_and_release_after_stop(ha_cfg, data_root, coordinator, active_fence).await;
                return LeaderOutcome::Exit(ExitCode::SUCCESS);
            }
            LeaderEvent::Signal(sig_name) => {
                shutdown_leader_on_signal(
                    ha_cfg,
                    data_root,
                    coordinator,
                    &handle,
                    active_fence,
                    sig_name,
                )
                .await;
                return LeaderOutcome::Exit(ExitCode::SUCCESS);
            }
            LeaderEvent::Tick => {
                if last_renew_attempt.elapsed() >= retry_period {
                    last_renew_attempt = Instant::now();
                    if !renew_leader_lease(
                        ha_cfg,
                        coordinator,
                        ha_guard,
                        &handle,
                        active_fence,
                        renew_deadline,
                        &mut last_renew_ok,
                        current_snap,
                    )
                    .await
                    {
                        return LeaderOutcome::Demoted;
                    }
                }
                if !sync_snapshot_if_changed(
                    ha_cfg,
                    data_root,
                    coordinator,
                    ha_guard,
                    &handle,
                    active_fence,
                    &mut last_published_fp,
                    current_snap,
                )
                .await
                {
                    return LeaderOutcome::Demoted;
                }
            }
        }
    }
}

async fn publish_initial_snapshot(
    ha_cfg: &HaActiveConfig,
    data_root: &Path,
    coordinator: &MySqlHaCoordinator,
    active_fence: u64,
) -> Option<LocalDataFingerprint> {
    let fp = local_data_fingerprint(data_root).ok().flatten();
    if let Err(err) = coordinator
        .publish_fenced_sqlite_snapshot(
            &ha_cfg.lease_name,
            &ha_cfg.holder_identity,
            active_fence,
            data_root,
            None,
        )
        .await
    {
        tracing::warn!(
            error_code = "HA_INITIAL_SNAPSHOT_PUBLISH_FAILED",
            error = %err,
            fence = active_fence,
            "Publication initiale d'instantané HA en échec"
        );
        return None;
    }
    fp
}

async fn publish_and_release_after_stop(
    ha_cfg: &HaActiveConfig,
    data_root: &Path,
    coordinator: &MySqlHaCoordinator,
    active_fence: u64,
) {
    let _ = coordinator
        .publish_fenced_sqlite_snapshot(
            &ha_cfg.lease_name,
            &ha_cfg.holder_identity,
            active_fence,
            data_root,
            None,
        )
        .await;
    let _ = coordinator
        .release(&ha_cfg.lease_name, &ha_cfg.holder_identity, None)
        .await;
}

async fn shutdown_leader_on_signal(
    ha_cfg: &HaActiveConfig,
    data_root: &Path,
    coordinator: &MySqlHaCoordinator,
    handle: &DaemonHandle,
    active_fence: u64,
    sig_name: &'static str,
) {
    tracing::info!(
        signal = sig_name,
        holder_id = %ha_cfg.holder_identity,
        fence = active_fence,
        "Arrêt gracieux leader HA demandé : drainage, instantané final et libération du bail"
    );
    let _ = handle.shutdown_graceful(sig_name).await;
    if let Err(err) = coordinator
        .publish_fenced_sqlite_snapshot(
            &ha_cfg.lease_name,
            &ha_cfg.holder_identity,
            active_fence,
            data_root,
            None,
        )
        .await
    {
        tracing::error!(
            error_code = "HA_FINAL_SNAPSHOT_FAILED",
            error = %err,
            fence = active_fence,
            "Échec publication instantané final HA à l'arrêt"
        );
    }
    let released = coordinator
        .release(&ha_cfg.lease_name, &ha_cfg.holder_identity, None)
        .await;
    tracing::info!(
        holder_id = %ha_cfg.holder_identity,
        fence = active_fence,
        lease_released = ?released,
        "Bail HA libéré après arrêt gracieux"
    );
}

#[expect(
    clippy::too_many_arguments,
    reason = "Renouvellement bail leader avec détection perte leadership et renew_deadline_ms"
)]
async fn renew_leader_lease(
    ha_cfg: &HaActiveConfig,
    coordinator: &MySqlHaCoordinator,
    ha_guard: &Arc<HaLeaseGuard>,
    handle: &DaemonHandle,
    active_fence: u64,
    renew_deadline: Duration,
    last_renew_ok: &mut Instant,
    current_snap: &mut HaLeaseSnapshot,
) -> bool {
    match coordinator
        .acquire_or_renew(
            &ha_cfg.lease_name,
            &ha_cfg.holder_identity,
            ha_cfg.advertise_web_url.as_deref(),
            ha_cfg.timing.lease_duration_ms,
            None,
        )
        .await
    {
        Ok(next)
            if next.is_held_by(&ha_cfg.holder_identity)
                && next.lease_transitions == active_fence =>
        {
            *last_renew_ok = Instant::now();
            ha_guard.update_from_mysql_snapshot(&next);
            *current_snap = next;
            true
        }
        Ok(next) => {
            tracing::warn!(
                error_code = "HA_LEADERSHIP_LOST",
                holder_id = %ha_cfg.holder_identity,
                new_leader = next.holder_identity.as_deref().unwrap_or(""),
                old_fence = active_fence,
                new_fence = next.lease_transitions,
                "Leadership HA perdu : auto-démotion immédiate en standby"
            );
            ha_guard.update_from_mysql_snapshot(&next);
            *current_snap = next;
            let _ = handle.shutdown_graceful("ha_lease_lost").await;
            false
        }
        Err(err) => {
            tracing::warn!(
                error_code = "HA_LEASE_RENEW_FAILED",
                error = %err,
                elapsed_ms = u64::try_from(last_renew_ok.elapsed().as_millis()).unwrap_or(u64::MAX),
                "Échec transitoire de renouvellement du bail HA"
            );
            if last_renew_ok.elapsed() >= renew_deadline {
                tracing::error!(
                    error_code = "HA_RENEW_DEADLINE_EXCEEDED",
                    holder_id = %ha_cfg.holder_identity,
                    fence = active_fence,
                    "Délai renew_deadline_ms dépassé : auto-démotion fail-closed anti-split-brain"
                );
                ha_guard.mark_demoted(String::new(), None, active_fence, false);
                let _ = handle.shutdown_graceful("ha_renew_deadline_exceeded").await;
                current_snap.holder_identity = None;
                return false;
            }
            true
        }
    }
}

#[expect(
    clippy::too_many_arguments,
    reason = "Synchronisation fencée incrémentale de SQLite vers MySQL avec auto-démotion StaleFence"
)]
async fn sync_snapshot_if_changed(
    ha_cfg: &HaActiveConfig,
    data_root: &Path,
    coordinator: &MySqlHaCoordinator,
    ha_guard: &Arc<HaLeaseGuard>,
    handle: &DaemonHandle,
    active_fence: u64,
    last_published_fp: &mut Option<LocalDataFingerprint>,
    current_snap: &mut HaLeaseSnapshot,
) -> bool {
    let cur_fp = local_data_fingerprint(data_root).ok().flatten();
    if cur_fp.is_none() || cur_fp == *last_published_fp {
        return true;
    }
    match coordinator
        .publish_fenced_sqlite_snapshot(
            &ha_cfg.lease_name,
            &ha_cfg.holder_identity,
            active_fence,
            data_root,
            None,
        )
        .await
    {
        Ok(_) => {
            *last_published_fp = cur_fp;
            true
        }
        Err(StoreError::StaleFence { message }) => {
            tracing::error!(
                error_code = "HA_SNAPSHOT_STALE_FENCE",
                %message,
                fence = active_fence,
                "Clôture HA périmée lors de la publication d'instantané : auto-démotion immédiate"
            );
            ha_guard.mark_demoted(String::new(), None, active_fence.saturating_add(1), false);
            let _ = handle.shutdown_graceful("ha_stale_fence").await;
            current_snap.holder_identity = None;
            false
        }
        Err(err) => {
            tracing::warn!(
                error_code = "HA_SNAPSHOT_PUBLISH_TRANSIENT",
                error = %err,
                "Publication périodique d'instantané HA différée"
            );
            true
        }
    }
}
