// SPDX-License-Identifier: Apache-2.0
//! Preuve CLDB-196 (UNL-F-1) : après restauration d'une sauvegarde, les périmètres gelés
//! (projet ou `__global__`) doivent pouvoir être levés via la commande IPC `DisposeRecoveryScope`
//! réservée à un administrateur global, afin que le daemon redevienne inscriptible.
#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    clippy::too_many_lines
)]

use std::collections::HashSet;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use serde_json::{Value, json};
use unleash_client::{ClientConfig, ClientError, UnleashClient};
use unleash_daemon::{
    AuthVerifierPort, AuthenticatedSession, DaemonConfig, DaemonHandle, DaemonStartOutcome,
    PeerUidAuthVerifier, UnleashDaemon,
};
use unleash_domain::{
    AuthorityGeneration, BackupId, CommandId, MissionId, ProjectId, RequestId, RestoreId, Revision,
    Sha256Digest,
};
use unleash_platform::{PeerCredentials, effective_uid};
use unleash_protocol::{
    ClientKind, CommandEnvelope, CommandReceipt, ErrorCode, HelloRequest, IpcError,
    ProtocolVersion, QueryEnvelope, ReasonCode, ReceiptState,
};
use unleash_store::{EmptyExecutorNeutralizer, RestoreBackupRequest, StoreConfig, UnleashStore};
use uuid::Uuid;

fn test_dir(prefix: &str) -> tempfile::TempDir {
    tempfile::Builder::new()
        .prefix(prefix)
        .rand_bytes(4)
        .tempdir()
        .unwrap()
}

struct OptionalScopedVerifier {
    scoped_project: ProjectId,
}

impl AuthVerifierPort for OptionalScopedVerifier {
    fn authenticate_peer(
        &self,
        peer: PeerCredentials,
        hello: &HelloRequest,
    ) -> Result<AuthenticatedSession, IpcError> {
        let mut session = PeerUidAuthVerifier.authenticate_peer(peer, hello)?;
        if hello.capabilities.iter().any(|c| c == "test:scoped") {
            let mut allowed = HashSet::new();
            allowed.insert(self.scoped_project);
            session.allowed_projects = Some(allowed);
        }
        Ok(session)
    }
}

fn cmd_env(
    auth: AuthorityGeneration,
    id: u128,
    project_id: Option<ProjectId>,
    aggregate_id: Uuid,
    expected_revision: Revision,
    command_type: &str,
    payload: Value,
) -> CommandEnvelope {
    CommandEnvelope {
        protocol_version: ProtocolVersion,
        request_id: RequestId::from_u128(id),
        command_id: CommandId::from_u128(id),
        authority_generation: auth,
        actor_ref: None,
        project_id,
        aggregate_id,
        expected_revision,
        command_type: command_type.to_owned(),
        payload: serde_json::from_value(payload).unwrap(),
    }
}

fn query_env(
    id: u128,
    project_id: Option<ProjectId>,
    query_type: &str,
    payload: Value,
) -> QueryEnvelope {
    QueryEnvelope {
        protocol_version: ProtocolVersion,
        request_id: RequestId::from_u128(id),
        query_type: query_type.to_owned(),
        project_id,
        payload: serde_json::from_value(payload).unwrap(),
    }
}

async fn start_daemon(data_root: &Path, rdv_dir: &Path, scoped_project: ProjectId) -> DaemonHandle {
    std::fs::set_permissions(rdv_dir, std::fs::Permissions::from_mode(0o700)).unwrap();
    let cfg = DaemonConfig {
        data_root: Some(data_root.to_path_buf()),
        rendezvous_dir: Some(rdv_dir.to_path_buf()),
        auth_verifier: Arc::new(OptionalScopedVerifier { scoped_project }),
        ..DaemonConfig::default()
    };
    let DaemonStartOutcome::Started(handle) = UnleashDaemon::start(cfg).await.unwrap() else {
        panic!("le daemon devait démarrer");
    };
    handle
}

async fn assign_mission(
    cli: &mut UnleashClient,
    id: u128,
    project_id: ProjectId,
    mission_id: MissionId,
) -> Result<CommandReceipt, ClientError> {
    let env = cmd_env(
        cli.hello().authority_generation,
        id,
        Some(project_id),
        mission_id.as_uuid(),
        Revision::INITIAL,
        "AssignMission",
        json!({
            "completion_policy": "mechanical",
            "scopes": { "implementation": { "kind": "project", "revision": 1 } }
        }),
    );
    cli.send_command(&env).await
}

fn find_backup_dir(backups_root: &Path) -> PathBuf {
    let mut stack = vec![backups_root.to_path_buf()];
    while let Some(dir) = stack.pop() {
        if dir.join("db.sqlite").is_file() {
            return dir;
        }
        if let Ok(entries) = std::fs::read_dir(&dir) {
            for entry in entries.flatten() {
                if entry.path().is_dir() {
                    stack.push(entry.path());
                }
            }
        }
    }
    panic!("sauvegarde introuvable sous {}", backups_root.display());
}

async fn create_and_restore_project(
    project_id: ProjectId,
) -> (tempfile::TempDir, PathBuf, PathBuf, AuthorityGeneration) {
    let data = test_dir("d");
    let rdv = test_dir("r");
    let handle = start_daemon(data.path(), rdv.path(), project_id).await;
    let mut cli = UnleashClient::connect(ClientConfig::new(
        handle.socket_path().to_path_buf(),
        ClientKind::Cli,
        "cldb-196-setup",
    ))
    .await
    .unwrap();
    let source_auth = cli.hello().authority_generation;

    let create_proj = cmd_env(
        source_auth,
        10,
        Some(project_id),
        project_id.as_uuid(),
        Revision::INITIAL,
        "CreateProject",
        json!({ "name": "Projet restauré", "weight": 1 }),
    );
    cli.send_command(&create_proj).await.unwrap();
    assign_mission(&mut cli, 11, project_id, MissionId::from_u128(0x1960_1001))
        .await
        .unwrap();

    let backup_id = BackupId::from_u128(0x1960_B001);
    cli.send_command(&cmd_env(
        source_auth,
        20,
        None,
        backup_id.as_uuid(),
        Revision::INITIAL,
        "RequestBackup",
        json!({}),
    ))
    .await
    .unwrap();

    let mut poll_seq = 30_u128;
    let manifest_digest: Sha256Digest = tokio::time::timeout(Duration::from_secs(60), async {
        loop {
            poll_seq += 1;
            let res = cli
                .query(&query_env(
                    poll_seq,
                    None,
                    "GetBackupManifest",
                    json!({ "backup_id": backup_id }),
                ))
                .await
                .unwrap()
                .result;
            if res["state"] == "completed" {
                break res["manifest_digest"].as_str().unwrap().parse().unwrap();
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    })
    .await
    .unwrap();

    cli.send_command(&cmd_env(
        source_auth,
        200,
        None,
        backup_id.as_uuid(),
        Revision::INITIAL,
        "ValidateBackup",
        json!({ "backup_id": backup_id, "expected_manifest_digest": manifest_digest }),
    ))
    .await
    .unwrap();

    // Activité post-snapshot sur le projet : la capsule de restauration gèle ce périmètre.
    assign_mission(&mut cli, 205, project_id, MissionId::from_u128(0x1960_1002))
        .await
        .unwrap();

    let restore_cmd_id = 201_u128;
    cli.send_command(&cmd_env(
        source_auth,
        restore_cmd_id,
        None,
        backup_id.as_uuid(),
        Revision::INITIAL,
        "RestoreBackup",
        json!({
            "backup_id": backup_id,
            "expected_manifest_digest": manifest_digest,
            "confirm_exclusive_recovery": true,
            "reason": "restauration de test cldb-196"
        }),
    ))
    .await
    .unwrap();

    drop(cli);
    handle.shutdown_graceful("source shutdown").await.unwrap();

    let restored_root = data
        .path()
        .join("restored")
        .join(CommandId::from_u128(restore_cmd_id).to_string());
    let backup_dir = find_backup_dir(&data.path().join("backups"));
    (data, restored_root, backup_dir, source_auth)
}

#[tokio::test]
async fn cldb_196_leve_le_gel_projet_et_global_apres_restauration() {
    let project_id = ProjectId::from_u128(0x1960_0001);
    let (_data_guard, restored_root, backup_dir, source_auth) =
        create_and_restore_project(project_id).await;

    // 1. Deux démarrages sur la base restaurée : le projet reste gelé entre redémarrages.
    for boot in 1..=2_u128 {
        let rdv = test_dir("b");
        let handle = start_daemon(&restored_root, rdv.path(), project_id).await;
        let mut cli = UnleashClient::connect(ClientConfig::new(
            handle.socket_path().to_path_buf(),
            ClientKind::Cli,
            "cldb-196-admin",
        ))
        .await
        .unwrap();

        let frozen_err = assign_mission(
            &mut cli,
            1_000 * boot + 1,
            project_id,
            MissionId::from_u128(0x1960_2000 + boot),
        )
        .await
        .expect_err("le projet restauré doit être gelé tant qu'aucune disposition n'est prise");
        assert!(
            matches!(
                &frozen_err,
                ClientError::Remote(e) if e.reason_code == Some(ReasonCode::RecoveryInProgress)
            ),
            "attendu RecoveryInProgress au démarrage {boot}, obtenu : {frozen_err:?}"
        );

        if boot == 2 {
            let report = cli
                .query(&query_env(
                    1_000 * boot + 2,
                    None,
                    "InspectRecovery",
                    json!({}),
                ))
                .await
                .unwrap()
                .result;
            let frozen = report["frozen_scopes"]
                .as_array()
                .unwrap()
                .iter()
                .find(|s| s["scope_id"].as_str() == Some(project_id.to_string().as_str()))
                .expect("InspectRecovery doit exposer le périmètre projet gelé");
            assert_eq!(frozen["state"].as_str(), Some("frozen"));
            let restore_id: RestoreId = frozen["restore_id"].as_str().unwrap().parse().unwrap();

            let dispose_cmd = cmd_env(
                cli.hello().authority_generation,
                2_100,
                None,
                restore_id.as_uuid(),
                Revision::INITIAL,
                "DisposeRecoveryScope",
                json!({
                    "scope_id": project_id.to_string(),
                    "restore_id": restore_id,
                    "reason": "capsule vérifiée, poursuite distincte autorisée",
                    "policy_scope_kind": "global",
                    "policy_scope_id": "global",
                    "policy_revision": 0,
                    "evidence_digests": [],
                    "dependency_budget_impact": "coûts historiques conservés"
                }),
            );
            let receipt = cli
                .send_command(&dispose_cmd)
                .await
                .expect("DisposeRecoveryScope doit lever le gel post-restauration sur le projet");
            assert_eq!(receipt.state, ReceiptState::Completed);
            assert_eq!(
                receipt.result_ref.as_deref(),
                Some(format!("recovery-scope:{project_id}").as_str())
            );

            // Rejeu idempotent sur le même command_id : retourne le même reçu.
            let replay = cli
                .send_command(&dispose_cmd)
                .await
                .expect("le rejeu idempotent de DisposeRecoveryScope doit réussir");
            assert_eq!(replay.receipt_id, receipt.receipt_id);

            // InspectRecovery reflète désormais la disposition enregistrée.
            let after = cli
                .query(&query_env(2_105, None, "InspectRecovery", json!({})))
                .await
                .unwrap()
                .result;
            let disposed = after["frozen_scopes"]
                .as_array()
                .unwrap()
                .iter()
                .find(|s| s["scope_id"].as_str() == Some(project_id.to_string().as_str()))
                .unwrap();
            assert_eq!(disposed["state"].as_str(), Some("disposed"));
            assert!(disposed["disposition"].is_object());

            // L'écriture sur le projet dégelé redevient possible.
            assign_mission(
                &mut cli,
                2_110,
                project_id,
                MissionId::from_u128(0x1960_3001),
            )
            .await
            .expect("AssignMission doit réussir une fois le gel du projet levé");
        }

        drop(cli);
        handle.shutdown_graceful("boot done").await.unwrap();
    }

    // 2. Variante gel global (`source_db_unreadable = true`) : levée explicite sur chaque portée gelée.
    let global_dir = test_dir("g");
    let global_root = global_dir.path().join("restored");
    let global_root_clone = global_root.clone();
    let act = tokio::task::spawn_blocking(move || {
        UnleashStore::restore_backup(
            RestoreBackupRequest {
                backup_dir,
                target_data_root: global_root_clone.clone(),
                command_id: CommandId::from_u128(0x1960_C001),
                actor_id: format!("uid:{}", effective_uid()),
                command_digest: Sha256Digest::from_bytes(b"cldb-196-global"),
                source_authority_generation: source_auth,
                source_db_unreadable: true,
                source_db_path: None,
                source_artifacts_dir: None,
                neutralizer: Arc::new(EmptyExecutorNeutralizer),
            },
            StoreConfig::new(&global_root_clone),
        )
    })
    .await
    .unwrap()
    .unwrap();
    assert!(act.global_freeze_active);

    // Premier démarrage (sortie read_only_recovery) puis second démarrage en mode ready sous gel global.
    let rdv_g1 = test_dir("rg");
    let handle_g1 = start_daemon(&global_root, rdv_g1.path(), project_id).await;
    handle_g1.shutdown_graceful("global boot 1").await.unwrap();

    let rdv_g = test_dir("rg");
    let handle_g = start_daemon(&global_root, rdv_g.path(), project_id).await;
    let mut cli_g = UnleashClient::connect(ClientConfig::new(
        handle_g.socket_path().to_path_buf(),
        ClientKind::Cli,
        "cldb-196-global-admin",
    ))
    .await
    .unwrap();
    let status_g = cli_g
        .query(&query_env(5_000, None, "GetDaemonStatus", json!({})))
        .await
        .unwrap()
        .result;
    assert_eq!(status_g["mode"].as_str(), Some("ready"));

    let new_proj = ProjectId::from_u128(0x1960_9999);
    cli_g
        .send_command(&cmd_env(
            cli_g.hello().authority_generation,
            5_001,
            Some(new_proj),
            new_proj.as_uuid(),
            Revision::INITIAL,
            "CreateProject",
            json!({ "name": "Projet neuf sous gel global", "weight": 1 }),
        ))
        .await
        .unwrap();
    let blocked = assign_mission(
        &mut cli_g,
        5_002,
        new_proj,
        MissionId::from_u128(0x1960_9991),
    )
    .await
    .expect_err("AssignMission sur un projet neuf doit être bloqué sous gel global");
    assert!(matches!(
        blocked,
        ClientError::Remote(ref e) if e.reason_code == Some(ReasonCode::RecoveryInProgress)
    ));

    let rep_g = cli_g
        .query(&query_env(5_003, None, "InspectRecovery", json!({})))
        .await
        .unwrap()
        .result;
    let scopes_g = rep_g["frozen_scopes"].as_array().unwrap();
    assert!(!scopes_g.is_empty());
    let first_scope_id = scopes_g[0]["scope_id"].as_str().unwrap();
    let first_rid: RestoreId = scopes_g[0]["restore_id"].as_str().unwrap().parse().unwrap();
    let err_proj_pol = cli_g
        .send_command(&cmd_env(
            cli_g.hello().authority_generation,
            5_005,
            None,
            first_rid.as_uuid(),
            Revision::INITIAL,
            "DisposeRecoveryScope",
            json!({
                "scope_id": first_scope_id,
                "restore_id": first_rid,
                "reason": "contournement politique projet sur gel global",
                "policy_scope_kind": "project",
                "policy_scope_id": first_scope_id,
                "policy_revision": 0,
                "evidence_digests": [],
                "dependency_budget_impact": "test contournement"
            }),
        ))
        .await
        .expect_err("un gel global ne doit jamais être levé avec policy_scope_kind=project");
    assert!(
        matches!(&err_proj_pol, ClientError::Remote(e) if e.code == ErrorCode::CapabilityDenied),
        "politique projet sur gel global attendu CapabilityDenied, obtenu : {err_proj_pol:?}"
    );

    for (idx, sc) in scopes_g.iter().enumerate() {
        let scope_id = sc["scope_id"].as_str().unwrap();
        let rid: RestoreId = sc["restore_id"].as_str().unwrap().parse().unwrap();
        cli_g
            .send_command(&cmd_env(
                cli_g.hello().authority_generation,
                5_100 + u128::try_from(idx).unwrap(),
                None,
                rid.as_uuid(),
                Revision::INITIAL,
                "DisposeRecoveryScope",
                json!({
                    "scope_id": scope_id,
                    "restore_id": rid,
                    "reason": "levée explicite du gel global après inspection",
                    "policy_scope_kind": "global",
                    "policy_scope_id": "global",
                    "policy_revision": 0,
                    "evidence_digests": [],
                    "dependency_budget_impact": "aucune reprise automatique"
                }),
            ))
            .await
            .expect("DisposeRecoveryScope doit lever chaque portée du gel global");
    }

    assign_mission(
        &mut cli_g,
        5_200,
        new_proj,
        MissionId::from_u128(0x1960_9992),
    )
    .await
    .expect("AssignMission sur le projet neuf doit réussir après levée du gel global");

    drop(cli_g);
    handle_g.shutdown_graceful("global done").await.unwrap();
}

#[tokio::test]
async fn cldb_196_controle_droits_autorite_et_portee_dispose_recovery_scope() {
    let project_id = ProjectId::from_u128(0x1960_0002);
    let (_data_guard, restored_root, _backup_dir, stale_source_auth) =
        create_and_restore_project(project_id).await;

    let rdv = test_dir("ra");
    let handle = start_daemon(&restored_root, rdv.path(), project_id).await;
    let socket = handle.socket_path().to_path_buf();

    let mut admin = UnleashClient::connect(ClientConfig::new(
        socket.clone(),
        ClientKind::Cli,
        "cldb-196-admin",
    ))
    .await
    .unwrap();
    let active_auth = admin.hello().authority_generation;
    assert_ne!(active_auth, stale_source_auth);

    let report = admin
        .query(&query_env(6_001, None, "InspectRecovery", json!({})))
        .await
        .unwrap()
        .result;
    let frozen = report["frozen_scopes"]
        .as_array()
        .unwrap()
        .iter()
        .find(|s| s["scope_id"].as_str() == Some(project_id.to_string().as_str()))
        .unwrap();
    let restore_id: RestoreId = frozen["restore_id"].as_str().unwrap().parse().unwrap();

    let valid_payload = || {
        json!({
            "scope_id": project_id.to_string(),
            "restore_id": restore_id,
            "reason": "audit droits cldb-196",
            "policy_scope_kind": "global",
            "policy_scope_id": "global",
            "policy_revision": 0,
            "evidence_digests": [],
            "dependency_budget_impact": "coûts conservés"
        })
    };

    // 1. Worker refusé par CapabilityDenied (et non commande inconnue).
    let mut worker = UnleashClient::connect(ClientConfig::new(
        socket.clone(),
        ClientKind::Worker,
        "cldb-196-worker",
    ))
    .await
    .unwrap();
    let err_worker = worker
        .send_command(&cmd_env(
            active_auth,
            6_010,
            None,
            restore_id.as_uuid(),
            Revision::INITIAL,
            "DisposeRecoveryScope",
            valid_payload(),
        ))
        .await
        .expect_err("un worker ne doit jamais lever un gel");
    assert!(
        matches!(&err_worker, ClientError::Remote(e) if e.code == ErrorCode::CapabilityDenied),
        "worker attendu CapabilityDenied, obtenu : {err_worker:?}"
    );

    // 2. Client CLI sans preuve admin refusé par CapabilityDenied.
    let mut no_proof = UnleashClient::connect(
        ClientConfig::new(socket.clone(), ClientKind::Cli, "cldb-196-noproof")
            .without_admin_credential(),
    )
    .await
    .unwrap();
    let err_noproof = no_proof
        .send_command(&cmd_env(
            active_auth,
            6_011,
            None,
            restore_id.as_uuid(),
            Revision::INITIAL,
            "DisposeRecoveryScope",
            valid_payload(),
        ))
        .await
        .expect_err("un client sans preuve admin doit être refusé");
    assert!(
        matches!(&err_noproof, ClientError::Remote(e) if e.code == ErrorCode::CapabilityDenied),
        "no_proof attendu CapabilityDenied, obtenu : {err_noproof:?}"
    );

    // 3. Session restreinte à un projet refusée par ScopeDenied.
    let mut scoped_cfg = ClientConfig::new(socket.clone(), ClientKind::Cli, "cldb-196-scoped");
    scoped_cfg.requested_capabilities = vec!["test:scoped".to_owned()];
    let mut scoped = UnleashClient::connect(scoped_cfg).await.unwrap();
    let err_scoped = scoped
        .send_command(&cmd_env(
            active_auth,
            6_012,
            Some(project_id),
            restore_id.as_uuid(),
            Revision::INITIAL,
            "DisposeRecoveryScope",
            valid_payload(),
        ))
        .await
        .expect_err("une session restreinte par projet ne doit pas lever un gel");
    assert!(
        matches!(&err_scoped, ClientError::Remote(e) if e.code == ErrorCode::ScopeDenied),
        "scoped attendu ScopeDenied, obtenu : {err_scoped:?}"
    );

    // 3b. project_id interdit sur commande globale (InvalidArgument).
    let err_proj = admin
        .send_command(&cmd_env(
            active_auth,
            6_016,
            Some(project_id),
            restore_id.as_uuid(),
            Revision::INITIAL,
            "DisposeRecoveryScope",
            valid_payload(),
        ))
        .await
        .expect_err("project_id doit être refusé sur DisposeRecoveryScope");
    assert!(
        matches!(&err_proj, ClientError::Remote(e) if e.code == ErrorCode::InvalidArgument),
        "project_id attendu InvalidArgument, obtenu : {err_proj:?}"
    );

    // 4. Lignée d'autorité obsolète refusée (E1 : StaleFence / StaleAuthorityGeneration).
    let err_stale = admin
        .send_command(&cmd_env(
            stale_source_auth,
            6_013,
            None,
            restore_id.as_uuid(),
            Revision::INITIAL,
            "DisposeRecoveryScope",
            valid_payload(),
        ))
        .await
        .expect_err("une authority_generation obsolète doit être refusée");
    assert!(
        matches!(
            &err_stale,
            ClientError::Remote(e)
                if e.code == ErrorCode::StaleFence
                    && e.reason_code == Some(ReasonCode::StaleAuthorityGeneration)
        ),
        "stale auth attendu StaleFence/StaleAuthorityGeneration, obtenu : {err_stale:?}"
    );

    // 5. aggregate_id différent de restore_id refusé (InvalidArgument).
    let err_agg = admin
        .send_command(&cmd_env(
            active_auth,
            6_014,
            None,
            Uuid::from_u128(0xDEAD_BEEF),
            Revision::INITIAL,
            "DisposeRecoveryScope",
            valid_payload(),
        ))
        .await
        .expect_err("aggregate_id != restore_id doit être refusé");
    assert!(
        matches!(&err_agg, ClientError::Remote(e) if e.code == ErrorCode::InvalidArgument),
        "aggregate mismatch attendu InvalidArgument, obtenu : {err_agg:?}"
    );

    // 6. Révision de politique fausse refusée.
    let mut bad_pol = valid_payload();
    bad_pol["policy_revision"] = json!(99);
    let err_pol = admin
        .send_command(&cmd_env(
            active_auth,
            6_015,
            None,
            restore_id.as_uuid(),
            Revision::INITIAL,
            "DisposeRecoveryScope",
            bad_pol,
        ))
        .await
        .expect_err("une révision de politique fausse doit être refusée");
    assert!(
        matches!(&err_pol, ClientError::Remote(e) if e.code == ErrorCode::CapabilityDenied),
        "policy mismatch attendu CapabilityDenied, obtenu : {err_pol:?}"
    );

    // 7. Commande valide acceptée, puis rejeu sur le même command_id avec un autre motif refusé.
    admin
        .send_command(&cmd_env(
            active_auth,
            6_020,
            None,
            restore_id.as_uuid(),
            Revision::INITIAL,
            "DisposeRecoveryScope",
            valid_payload(),
        ))
        .await
        .expect("admin global doit pouvoir lever le gel");

    let mut divergent = valid_payload();
    divergent["reason"] = json!("motif divergent sur même command_id");
    let err_div = admin
        .send_command(&cmd_env(
            active_auth,
            6_020,
            None,
            restore_id.as_uuid(),
            Revision::INITIAL,
            "DisposeRecoveryScope",
            divergent,
        ))
        .await
        .expect_err("rejeu divergent sur même command_id doit être refusé");
    assert!(matches!(err_div, ClientError::Remote(_)));

    drop(worker);
    drop(no_proof);
    drop(scoped);
    drop(admin);
    handle.shutdown_graceful("auth done").await.unwrap();
}
