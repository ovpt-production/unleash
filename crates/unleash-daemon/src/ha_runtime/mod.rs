// SPDX-License-Identifier: Apache-2.0
//! Superviseur d'exécution `HA-Active` (`UNLEASH_HA_MODE=active_lease`, `HYP-UNL-009`).
//!
//! - Maintient une boucle actif-passif adossée à `MySqlHaCoordinator` (`unleash_ha_leases` +
//!   `unleash_ha_authority_snapshots`).
//! - En état **Standby** (`standby_ipc`), expose uniquement un socket Unix `0600` (`SO_PEERCRED`,
//!   `INV-032`) répondant à `Hello` et `GetDaemonStatus` et refusant toute écriture avec
//!   `ReasonCode::StaleEpoch` sans ouvrir de base `SQLite` RW locale.
//! - À la promotion **Leader** (`leader_loop`), libère le socket standby, hydrate le dernier
//!   instantané vérifié depuis `MySQL`, démarre l'autorité [`UnleashDaemon`] protégée par
//!   [`HaLeaseGuard`], renouvelle le bail, publie les instantanés fencés et draine sur `SIGTERM`.

mod leader_loop;
mod standby_ipc;

use std::io::Write as _;
use std::path::{Path, PathBuf};
use std::process::ExitCode;
use std::sync::Arc;

use serde_json::{Value, json};
use tokio::signal::unix::{Signal, SignalKind, signal};
use unleash_platform::PlatformPaths;
use unleash_store::ha_mysql::{HaHydrationOutcome, HaLeaseSnapshot, MySqlHaCoordinator};

use crate::config::DaemonConfig;
use crate::daemon::{DaemonStartOutcome, UnleashDaemon};
use crate::ha_leader::{HaActiveConfig, HaLeaseGuard};

use leader_loop::{LeaderOutcome, run_active_leader_loop};
use standby_ipc::StandbySocketHandle;

/// Exécute la boucle complète actif-passif `UNLEASH_HA_MODE=active_lease` pour `unleashd`.
///
/// Ne retourne qu'en cas d'erreur fatale de configuration/connexion initiale ou sur arrêt propre
/// (`SIGTERM`/`SIGINT` / `StopDaemon`).
pub async fn run_active_lease_daemon(
    base_cfg: DaemonConfig,
    ha_cfg: HaActiveConfig,
    ready_json: bool,
) -> ExitCode {
    let Some(data_root) = resolve_ha_data_root(&base_cfg) else {
        return ExitCode::FAILURE;
    };
    let Some((coordinator, mut current_snap)) = connect_and_acquire_initial(&ha_cfg).await else {
        return ExitCode::FAILURE;
    };

    let ha_guard = Arc::new(HaLeaseGuard::from_mysql(
        &ha_cfg.lease_name,
        &ha_cfg.holder_identity,
        coordinator.clone(),
        &current_snap,
    ));
    let mut sigterm = signal(SignalKind::terminate()).ok();
    let mut ready_emitted = false;
    let mut standby_socket: Option<StandbySocketHandle> = None;

    loop {
        if !current_snap.is_held_by(&ha_cfg.holder_identity) {
            match run_standby_tick(
                &base_cfg,
                &ha_cfg,
                &data_root,
                &coordinator,
                &ha_guard,
                &mut current_snap,
                &mut standby_socket,
                &mut sigterm,
                ready_json,
                &mut ready_emitted,
            )
            .await
            {
                StandbyTickOutcome::Continue => continue,
                StandbyTickOutcome::Exit(code) => {
                    coordinator.close().await;
                    return code;
                }
            }
        }

        if let Some(sb) = standby_socket.take() {
            sb.shutdown().await;
        }
        ha_guard.update_from_mysql_snapshot(&current_snap);

        match promote_and_serve_leader(
            &base_cfg,
            &ha_cfg,
            &data_root,
            &coordinator,
            &ha_guard,
            &mut current_snap,
            &mut sigterm,
            ready_json,
            &mut ready_emitted,
        )
        .await
        {
            LeaderOutcome::Demoted => {}
            LeaderOutcome::Exit(code) => {
                coordinator.close().await;
                return code;
            }
        }
    }
}

enum StandbyTickOutcome {
    Continue,
    Exit(ExitCode),
}

fn resolve_ha_data_root(base_cfg: &DaemonConfig) -> Option<PathBuf> {
    if let Some(path) = base_cfg.data_root.clone() {
        return Some(path);
    }
    match PlatformPaths::resolve() {
        Ok(paths) => Some(paths.data_dir),
        Err(err) => {
            tracing::error!(
                error_code = "HA_DATA_ROOT_RESOLVE_FAILED",
                error = %err,
                "Impossible de résoudre data_root en mode active_lease"
            );
            None
        }
    }
}

async fn connect_and_acquire_initial(
    ha_cfg: &HaActiveConfig,
) -> Option<(MySqlHaCoordinator, HaLeaseSnapshot)> {
    let coordinator = match MySqlHaCoordinator::connect(ha_cfg.mysql.clone()).await {
        Ok(coord) => coord,
        Err(err) => {
            tracing::error!(
                error_code = "HA_COORDINATOR_UNAVAILABLE",
                error = %err,
                lease_name = %ha_cfg.lease_name,
                holder_id = %ha_cfg.holder_identity,
                "Connexion au coordinateur MySQL HA impossible au démarrage (fail-closed)"
            );
            return None;
        }
    };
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
        Ok(snap) => Some((coordinator, snap)),
        Err(err) => {
            tracing::error!(
                error_code = "HA_LEASE_ACQUIRE_FAILED",
                error = %err,
                lease_name = %ha_cfg.lease_name,
                "Échec d'acquisition initiale du bail HA"
            );
            coordinator.close().await;
            None
        }
    }
}

#[expect(
    clippy::too_many_arguments,
    reason = "Tick complet de veille Standby (socket UDS, signal arrêt, sondage bail MySQL)"
)]
async fn run_standby_tick(
    base_cfg: &DaemonConfig,
    ha_cfg: &HaActiveConfig,
    data_root: &Path,
    coordinator: &MySqlHaCoordinator,
    ha_guard: &Arc<HaLeaseGuard>,
    current_snap: &mut HaLeaseSnapshot,
    standby_socket: &mut Option<StandbySocketHandle>,
    sigterm: &mut Option<Signal>,
    ready_json: bool,
    ready_emitted: &mut bool,
) -> StandbyTickOutcome {
    ha_guard.update_from_mysql_snapshot(current_snap);
    if standby_socket.is_none() {
        match StandbySocketHandle::start(
            data_root.to_path_buf(),
            base_cfg.rendezvous_dir.clone(),
            base_cfg.runtime_root.clone(),
            Arc::clone(&base_cfg.auth_verifier),
            Arc::clone(ha_guard),
        )
        .await
        {
            Ok(handle) => {
                log_standby_ready(
                    ha_cfg,
                    current_snap,
                    handle.socket_path(),
                    ready_json,
                    ready_emitted,
                );
                *standby_socket = Some(handle);
            }
            Err(err) => {
                tracing::error!(
                    error_code = "HA_STANDBY_SOCKET_FAILED",
                    error = %err,
                    "Échec d'ouverture du socket UDS standby"
                );
                return StandbyTickOutcome::Exit(ExitCode::FAILURE);
            }
        }
    }

    let retry_period = ha_cfg.timing.retry_period();
    let shutdown_requested = tokio::select! {
        biased;
        _ = tokio::signal::ctrl_c() => true,
        () = wait_sigterm(sigterm) => true,
        () = tokio::time::sleep(retry_period) => false,
    };
    if shutdown_requested {
        if let Some(sb) = standby_socket.take() {
            sb.shutdown().await;
        }
        tracing::info!(
            holder_id = %ha_cfg.holder_identity,
            "Daemon OVPT Unleash standby arrêté proprement"
        );
        return StandbyTickOutcome::Exit(ExitCode::SUCCESS);
    }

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
        Ok(next) => *current_snap = next,
        Err(err) => {
            tracing::warn!(
                error_code = "HA_LEASE_POLL_UNAVAILABLE",
                error = %err,
                "Coordinateur MySQL HA temporairement indisponible en standby"
            );
            ha_guard.mark_demoted(String::new(), None, current_snap.lease_transitions, false);
        }
    }
    StandbyTickOutcome::Continue
}

fn log_standby_ready(
    ha_cfg: &HaActiveConfig,
    snap: &HaLeaseSnapshot,
    socket_path: &Path,
    ready_json: bool,
    ready_emitted: &mut bool,
) {
    tracing::info!(
        lease_name = %ha_cfg.lease_name,
        holder_id = %ha_cfg.holder_identity,
        leader_id = snap.holder_identity.as_deref().unwrap_or(""),
        fence = snap.lease_transitions,
        socket_path = %socket_path.display(),
        "Daemon OVPT Unleash en veille HA (standby)"
    );
    if ready_json && !*ready_emitted {
        emit_ready_json_line(&json!({
            "status": "standby",
            "ha_mode": "active_lease",
            "ha_role": "standby",
            "ha_lease_name": ha_cfg.lease_name,
            "ha_holder_id": ha_cfg.holder_identity,
            "ha_leader_id": snap.holder_identity.as_deref().unwrap_or(""),
            "ha_fence": snap.lease_transitions,
            "socket_path": socket_path.display().to_string(),
        }));
        *ready_emitted = true;
    }
}

#[expect(
    clippy::too_many_arguments,
    reason = "Promotion complète leader : hydratation, démarrage autorité, boucle active"
)]
async fn promote_and_serve_leader(
    base_cfg: &DaemonConfig,
    ha_cfg: &HaActiveConfig,
    data_root: &Path,
    coordinator: &MySqlHaCoordinator,
    ha_guard: &Arc<HaLeaseGuard>,
    current_snap: &mut HaLeaseSnapshot,
    sigterm: &mut Option<Signal>,
    ready_json: bool,
    ready_emitted: &mut bool,
) -> LeaderOutcome {
    let active_fence = current_snap.lease_transitions;
    if !hydrate_before_leader_open(ha_cfg, data_root, coordinator, ha_guard, current_snap).await {
        return LeaderOutcome::Demoted;
    }

    let mut leader_cfg = base_cfg.clone();
    leader_cfg.data_root = Some(data_root.to_path_buf());
    leader_cfg.restore_activation_supported = false;
    leader_cfg.ha_lease = Some(Arc::clone(ha_guard));

    let handle = match UnleashDaemon::start(leader_cfg).await {
        Ok(DaemonStartOutcome::Started(handle)) => handle,
        Ok(_) => {
            tracing::error!(
                error_code = "HA_LEADER_UNEXPECTED_START_OUTCOME",
                "Issue inattendue au démarrage du leader HA"
            );
            let _ = coordinator
                .release(&ha_cfg.lease_name, &ha_cfg.holder_identity, None)
                .await;
            return LeaderOutcome::Exit(ExitCode::FAILURE);
        }
        Err(err) => {
            tracing::error!(
                error_code = "HA_LEADER_START_FAILED",
                error = %err,
                "Échec démarrage autorité leader HA"
            );
            let _ = coordinator
                .release(&ha_cfg.lease_name, &ha_cfg.holder_identity, None)
                .await;
            return LeaderOutcome::Exit(ExitCode::FAILURE);
        }
    };

    if let Ok(executable) = std::env::current_exe() {
        let _ = handle.select_packaged_worker(executable.with_file_name("unleash-agent-worker"));
    }
    log_leader_promoted(ha_cfg, active_fence, &handle, ready_json, ready_emitted);

    run_active_leader_loop(
        ha_cfg,
        data_root,
        coordinator,
        ha_guard,
        handle,
        active_fence,
        current_snap,
        sigterm,
    )
    .await
}

async fn hydrate_before_leader_open(
    ha_cfg: &HaActiveConfig,
    data_root: &Path,
    coordinator: &MySqlHaCoordinator,
    ha_guard: &Arc<HaLeaseGuard>,
    current_snap: &mut HaLeaseSnapshot,
) -> bool {
    let active_fence = current_snap.lease_transitions;
    match coordinator
        .hydrate_latest_sqlite_snapshot(&ha_cfg.lease_name, data_root)
        .await
    {
        Ok(HaHydrationOutcome::FreshEmpty) => {
            tracing::info!(
                lease_name = %ha_cfg.lease_name,
                holder_id = %ha_cfg.holder_identity,
                fence = active_fence,
                "Aucun instantané HA antérieur : démarrage initial vierge du leader"
            );
            true
        }
        Ok(HaHydrationOutcome::Restored {
            snapshot_seq,
            lease_fence,
            authority_generation,
            daemon_epoch,
            last_event_sequence,
            db_sha256,
            db_bytes,
        }) => {
            tracing::info!(
                lease_name = %ha_cfg.lease_name,
                holder_id = %ha_cfg.holder_identity,
                fence = active_fence,
                restored_snapshot_seq = snapshot_seq,
                restored_from_fence = lease_fence,
                %authority_generation,
                daemon_epoch,
                last_event_sequence,
                %db_sha256,
                db_bytes,
                "Instantané HA vérifié hydraté avant ouverture du leader"
            );
            true
        }
        Err(err) => {
            tracing::error!(
                error_code = "HA_HYDRATION_FAILED",
                error = %err,
                fence = active_fence,
                "Échec d'hydratation HA fail-closed : libération du bail et repli standby"
            );
            ha_guard.mark_demoted(String::new(), None, active_fence, false);
            let _ = coordinator
                .release(&ha_cfg.lease_name, &ha_cfg.holder_identity, None)
                .await;
            tokio::time::sleep(ha_cfg.timing.retry_period()).await;
            if let Ok(next) = coordinator
                .acquire_or_renew(
                    &ha_cfg.lease_name,
                    &ha_cfg.holder_identity,
                    ha_cfg.advertise_web_url.as_deref(),
                    ha_cfg.timing.lease_duration_ms,
                    None,
                )
                .await
            {
                *current_snap = next;
            }
            false
        }
    }
}

fn log_leader_promoted(
    ha_cfg: &HaActiveConfig,
    active_fence: u64,
    handle: &crate::daemon::DaemonHandle,
    ready_json: bool,
    ready_emitted: &mut bool,
) {
    tracing::info!(
        lease_name = %ha_cfg.lease_name,
        holder_id = %ha_cfg.holder_identity,
        fence = active_fence,
        authority_generation = %handle.authority_generation(),
        daemon_epoch = handle.daemon_epoch().as_u64(),
        socket_path = %handle.socket_path().display(),
        "Daemon OVPT Unleash promu leader HA actif"
    );
    if ready_json && !*ready_emitted {
        emit_ready_json_line(&json!({
            "status": "ready",
            "ha_mode": "active_lease",
            "ha_role": "leader",
            "ha_lease_name": ha_cfg.lease_name,
            "ha_holder_id": ha_cfg.holder_identity,
            "ha_fence": active_fence,
            "authority_generation": handle.authority_generation(),
            "daemon_epoch": handle.daemon_epoch().as_u64(),
            "daemon_instance_id": handle.daemon_instance_id(),
            "stream_id": handle.stream_id(),
            "socket_path": handle.socket_path().display().to_string(),
        }));
        *ready_emitted = true;
    }
}

pub(super) async fn wait_sigterm(sig: &mut Option<Signal>) {
    match sig {
        Some(s) => {
            let _ = s.recv().await;
        }
        None => std::future::pending::<()>().await,
    }
}

fn emit_ready_json_line(line: &Value) {
    let mut out = std::io::stdout().lock();
    let _ = writeln!(out, "{line}");
    let _ = out.flush();
}
