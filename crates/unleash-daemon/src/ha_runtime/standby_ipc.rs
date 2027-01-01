// SPDX-License-Identifier: Apache-2.0
//! Socket Unix `0600` (`SO_PEERCRED`, `INV-032`) exposé par un réplica `unleashd` en veille Standby.

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use serde_json::{Value, json};
use tokio::net::{UnixListener, UnixStream};
use tokio::sync::{Semaphore, watch};
use tokio::task::JoinSet;
use unleash_domain::{AuthorityGeneration, DaemonEpoch, DaemonInstanceId, StreamId};
use unleash_platform::{AuthorityLock, bind_private_unix_listener, verify_same_uid_peer};
use unleash_protocol::{
    AdminProof, ErrorCode, HelloRequest, HelloResponse, IpcError, MAX_FRAME_BYTES, ProtocolVersion,
    QueryEnvelope, QueryResponse, ReasonCode, RetryClass, from_json_str_strict,
};

use crate::auth::{AdministrativeAuthVerifier, AuthVerifierPort, Capability};
use crate::daemon::{
    install_admin_proof, remove_owned_admin_proof, resolve_paths_and_acquire_lock_blocking,
};
use crate::error::{DaemonError, platform_error_to_ipc_error};
use crate::ha_leader::HaLeaseGuard;
use crate::ipc::{read_raw_frame_timeout, write_json_frame_timeout};

const STANDBY_IO_TIMEOUT: Duration = Duration::from_secs(5);

struct StandbyPending {
    lock: Option<AuthorityLock>,
    rendezvous_dir: PathBuf,
    proof: AdminProof,
    socket_path: Option<PathBuf>,
    listener: Option<std::os::unix::net::UnixListener>,
}

impl Drop for StandbyPending {
    fn drop(&mut self) {
        if let Some(ref sock) = self.socket_path {
            let _ = std::fs::remove_file(sock);
        }
        remove_owned_admin_proof(&self.rendezvous_dir, &self.proof);
        if let Some(mut lock) = self.lock.take() {
            let _ = lock.release();
        }
    }
}

pub(super) struct StandbySocketHandle {
    socket_path: PathBuf,
    stop: watch::Sender<bool>,
    stopped: watch::Receiver<bool>,
}

impl StandbySocketHandle {
    pub(super) async fn start(
        data_root: PathBuf,
        rendezvous_dir: Option<PathBuf>,
        runtime_root: Option<PathBuf>,
        inner_verifier: Arc<dyn AuthVerifierPort>,
        ha_guard: Arc<HaLeaseGuard>,
    ) -> Result<Self, DaemonError> {
        let mut pending = tokio::task::spawn_blocking(move || {
            bind_standby_socket_blocking(data_root, rendezvous_dir, runtime_root)
        })
        .await
        .map_err(|err| DaemonError::InvalidConfiguration(format!("Démarrage standby : {err}")))??;

        let std_listener = pending
            .listener
            .take()
            .ok_or_else(|| DaemonError::InvalidConfiguration("Socket standby absent".into()))?;
        let listener = UnixListener::from_std(std_listener)?;
        let socket_path = pending.socket_path.clone().ok_or_else(|| {
            DaemonError::InvalidConfiguration("Chemin socket standby absent".into())
        })?;
        let verifier: Arc<dyn AuthVerifierPort> = Arc::new(AdministrativeAuthVerifier {
            inner: inner_verifier,
            expected: pending.proof.clone(),
        });
        let (stop, stop_rx) = watch::channel(false);
        let (stopped_tx, stopped) = watch::channel(false);

        tokio::spawn(run_standby_accept_loop(
            listener, verifier, ha_guard, pending, stop_rx, stopped_tx,
        ));

        Ok(Self {
            socket_path,
            stop,
            stopped,
        })
    }

    pub(super) fn socket_path(&self) -> &Path {
        &self.socket_path
    }

    pub(super) async fn shutdown(self) {
        self.stop.send_replace(true);
        let mut stopped = self.stopped.clone();
        while !*stopped.borrow_and_update() {
            if stopped.changed().await.is_err() {
                break;
            }
        }
    }
}

fn bind_standby_socket_blocking(
    data_root: PathBuf,
    rendezvous_dir: Option<PathBuf>,
    runtime_root: Option<PathBuf>,
) -> Result<StandbyPending, DaemonError> {
    let (_, _, rdv_dir, lock_res) =
        resolve_paths_and_acquire_lock_blocking(Some(data_root), rendezvous_dir, runtime_root)?;
    let lock = lock_res?;
    let proof = install_admin_proof(&rdv_dir)?;
    let mut pending = StandbyPending {
        lock: Some(lock),
        rendezvous_dir: rdv_dir,
        proof,
        socket_path: None,
        listener: None,
    };
    let socket_path = pending
        .lock
        .as_ref()
        .ok_or_else(|| DaemonError::InvalidConfiguration("Verrou standby absent".into()))?
        .socket_path()
        .to_path_buf();
    let listener = bind_private_unix_listener(&socket_path)?;
    listener.set_nonblocking(true)?;
    pending.socket_path = Some(socket_path);
    pending.listener = Some(listener);
    Ok(pending)
}

async fn run_standby_accept_loop(
    listener: UnixListener,
    verifier: Arc<dyn AuthVerifierPort>,
    ha_guard: Arc<HaLeaseGuard>,
    pending: StandbyPending,
    mut stop_rx: watch::Receiver<bool>,
    stopped_tx: watch::Sender<bool>,
) {
    let permits = Arc::new(Semaphore::new(32));
    let mut clients = JoinSet::new();
    loop {
        tokio::select! {
            biased;
            changed = stop_rx.changed() => {
                if changed.is_err() || *stop_rx.borrow() {
                    break;
                }
            }
            accepted = listener.accept() => {
                let Ok((stream, _)) = accepted else { break; };
                let Ok(permit) = Arc::clone(&permits).try_acquire_owned() else { continue; };
                let verifier = Arc::clone(&verifier);
                let ha_guard = Arc::clone(&ha_guard);
                clients.spawn(async move {
                    let _permit = permit;
                    serve_standby_client(stream, verifier, ha_guard).await;
                });
            }
            Some(_) = clients.join_next(), if !clients.is_empty() => {}
        }
    }
    clients.abort_all();
    while clients.join_next().await.is_some() {}
    drop(listener);
    let _ = tokio::task::spawn_blocking(move || drop(pending)).await;
    stopped_tx.send_replace(true);
}

async fn serve_standby_client(
    mut stream: UnixStream,
    verifier: Arc<dyn AuthVerifierPort>,
    ha_guard: Arc<HaLeaseGuard>,
) {
    if !perform_standby_handshake(&mut stream, &verifier).await {
        return;
    }
    while let Ok(Some(frame)) =
        read_raw_frame_timeout(&mut stream, MAX_FRAME_BYTES, STANDBY_IO_TIMEOUT).await
    {
        let Ok(text) = std::str::from_utf8(&frame) else {
            return;
        };
        if !handle_standby_frame(&mut stream, text, &ha_guard).await {
            return;
        }
    }
}

async fn perform_standby_handshake(
    stream: &mut UnixStream,
    verifier: &Arc<dyn AuthVerifierPort>,
) -> bool {
    let peer = match verify_same_uid_peer(&*stream) {
        Ok(peer) => peer,
        Err(error) => {
            let _ = write_json_frame_timeout(
                stream,
                &platform_error_to_ipc_error(&error),
                STANDBY_IO_TIMEOUT,
            )
            .await;
            return false;
        }
    };
    let raw = match read_raw_frame_timeout(stream, MAX_FRAME_BYTES, STANDBY_IO_TIMEOUT).await {
        Ok(Some(raw)) => zeroize::Zeroizing::new(raw),
        _ => return false,
    };
    let Some(hello) = std::str::from_utf8(&raw)
        .ok()
        .and_then(|s| from_json_str_strict::<HelloRequest>(s).ok())
    else {
        let _ = write_json_frame_timeout(
            stream,
            &IpcError::new(
                ErrorCode::InvalidArgument,
                None,
                "Handshake Hello invalide",
                RetryClass::Never,
            ),
            STANDBY_IO_TIMEOUT,
        )
        .await;
        return false;
    };
    let session = match verifier.authenticate_peer(peer, &hello) {
        Ok(session) => session,
        Err(error) => {
            let _ = write_json_frame_timeout(stream, &error, STANDBY_IO_TIMEOUT).await;
            return false;
        }
    };

    let mut capabilities = Vec::new();
    if session.capabilities.contains(&Capability::Administer) {
        capabilities.push(String::from("administer"));
    }
    if session
        .capabilities
        .contains(&Capability::QueryDaemonDiagnostic)
    {
        capabilities.push(String::from("query_daemon_diagnostic"));
    }
    if session.capabilities.contains(&Capability::QueryState) {
        capabilities.push(String::from("query_state"));
    }
    capabilities.sort();

    let hello_resp = HelloResponse {
        protocol_version: ProtocolVersion,
        authority_generation: AuthorityGeneration::from_u128(0),
        daemon_epoch: DaemonEpoch::new(0),
        daemon_instance_id: DaemonInstanceId::from_u128(0),
        stream_id: StreamId::from_u128(0),
        max_frame_bytes: u32::try_from(MAX_FRAME_BYTES).unwrap_or(u32::MAX),
        suggested_segment_bytes: 1_048_576,
        idempotency_retention_seconds: 7 * 86_400,
        capabilities,
    };
    write_json_frame_timeout(stream, &hello_resp, STANDBY_IO_TIMEOUT)
        .await
        .is_ok()
}

async fn handle_standby_frame(
    stream: &mut UnixStream,
    text: &str,
    ha_guard: &Arc<HaLeaseGuard>,
) -> bool {
    if let Ok(query) = from_json_str_strict::<QueryEnvelope>(text) {
        if query.query_type == "GetDaemonStatus"
            && query.project_id.is_none()
            && query.payload.is_empty()
        {
            let mut result = json!({ "mode": "standby" });
            if let (Some(dst), Some(src)) =
                (result.as_object_mut(), ha_guard.status_json().as_object())
            {
                for (k, v) in src {
                    let _ = dst.insert(k.clone(), v.clone());
                }
            }
            let response = QueryResponse {
                request_id: query.request_id,
                watermark: None,
                result,
            };
            return write_json_frame_timeout(stream, &response, STANDBY_IO_TIMEOUT)
                .await
                .is_ok();
        }
        let err = IpcError::from_reason(
            ReasonCode::StaleEpoch,
            format!(
                "Requête '{}' refusée sur réplica standby (active_lease) : seul GetDaemonStatus est servi localement",
                query.query_type
            ),
        );
        return write_json_frame_timeout(stream, &err, STANDBY_IO_TIMEOUT)
            .await
            .is_ok();
    }

    if let Ok(val) = serde_json::from_str::<Value>(text)
        && val.get("trace_id").is_some()
        && val.get("command_type").is_none()
        && val.get("query_type").is_none()
    {
        return true;
    }
    let err = IpcError::from_reason(
        ReasonCode::StaleEpoch,
        "Réplica standby (active_lease) : écritures et mutations réservées au leader actif",
    );
    write_json_frame_timeout(stream, &err, STANDBY_IO_TIMEOUT)
        .await
        .is_ok()
}
