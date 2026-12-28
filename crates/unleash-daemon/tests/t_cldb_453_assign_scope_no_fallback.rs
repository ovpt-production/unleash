// SPDX-License-Identifier: Apache-2.0
//! CLDB-453 : le daemon ne doit jamais retomber silencieusement sur un autre compte actif
//! lorsqu'un autre compte non déconnecté (ex. `auth_required`) existe et que `connector_account_id` est omis.
#![allow(clippy::too_many_lines)]
#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    reason = "Test d integration daemon CLDB-453"
)]

use std::os::unix::fs::PermissionsExt;

use serde_json::json;
use unleash_client::{ClientConfig, ClientError, UnleashClient};
use unleash_daemon::{DaemonConfig, DaemonStartOutcome, UnleashDaemon};
use unleash_domain::{CommandId, ProjectId, RequestId, Revision};
use unleash_platform::effective_uid;
use unleash_protocol::{ClientKind, CommandEnvelope, ErrorCode, ProtocolVersion, ReceiptState};
use unleash_store::{StoreConfig, UnleashStore, WriteCriticality};
use uuid::Uuid;

#[tokio::test]
async fn cldb_453_daemon_refuse_repli_silencieux_vers_un_autre_compte_actif() {
    let data = tempfile::Builder::new()
        .prefix("d")
        .rand_bytes(3)
        .tempdir()
        .unwrap();
    let rdv = tempfile::Builder::new()
        .prefix("r")
        .rand_bytes(3)
        .tempdir()
        .unwrap();
    std::fs::set_permissions(rdv.path(), std::fs::Permissions::from_mode(0o700)).unwrap();

    let proj_id = ProjectId::from_u128(0x0000_0000_0000_4000_8000_0000_0000_4530);
    let google_id = Uuid::from_u128(0x0000_0000_0000_4000_8000_0000_0000_4531).to_string();
    let notion_id = Uuid::from_u128(0x0000_0000_0000_4000_8000_0000_0000_4532).to_string();

    // Amorcer deux comptes connecteurs : Google en auth_required et Notion en active.
    {
        let mut cfg = StoreConfig::new(data.path());
        cfg.owner_uid = effective_uid();
        let g = google_id.clone();
        let n = notion_id.clone();
        tokio::task::spawn_blocking(move || {
            let store = UnleashStore::open(cfg).unwrap();
            store
                .execute_in_writer_tx(WriteCriticality::Normal, move |tx, now| {
                    let ts = now.as_i64();
                    tx.execute(
                        "INSERT INTO connector_accounts(
                            connector_account_id, provider_kind, client_profile, profile_ref,
                            principal_issuer, principal_subject_type, principal_subject_id,
                            tenant_or_workspace_id, binding_digest, auth_generation, secret_ref_id,
                            consented_scopes_json, state, revision, created_at_ms, updated_at_ms
                         ) VALUES(?1, 'google_drive', 'ovpt_official', NULL,
                                  'https://accounts.google.com', 'user', 'sub-g',
                                  NULL, 'sha256:11', 1, NULL,
                                  '[\"drive.readonly\"]', 'auth_required', 1, ?2, ?2)",
                        rusqlite::params![g, ts],
                    )?;
                    tx.execute(
                        "INSERT INTO connector_accounts(
                            connector_account_id, provider_kind, client_profile, profile_ref,
                            principal_issuer, principal_subject_type, principal_subject_id,
                            tenant_or_workspace_id, binding_digest, auth_generation, secret_ref_id,
                            consented_scopes_json, state, revision, created_at_ms, updated_at_ms
                         ) VALUES(?1, 'notion', 'internal_token', NULL,
                                  'https://api.notion.com', 'integration', 'bot-n',
                                  'ws-n', 'sha256:22', 1, NULL,
                                  '[\"read_content\"]', 'active', 1, ?2, ?2)",
                        rusqlite::params![n, ts + 1],
                    )?;
                    Ok(())
                })
                .unwrap();
            store.shutdown().unwrap();
        })
        .await
        .unwrap();
    }

    let cfg = DaemonConfig {
        data_root: Some(data.path().to_path_buf()),
        rendezvous_dir: Some(rdv.path().to_path_buf()),
        ..DaemonConfig::default()
    };
    let DaemonStartOutcome::Started(handle) = UnleashDaemon::start(cfg).await.unwrap() else {
        panic!("daemon attendu démarré");
    };
    let mut cli = UnleashClient::connect(ClientConfig::new(
        handle.socket_path().to_path_buf(),
        ClientKind::Cli,
        "t_cldb_453",
    ))
    .await
    .unwrap();

    // Créer le projet cible.
    let create_proj = CommandEnvelope {
        protocol_version: ProtocolVersion,
        request_id: RequestId::from_u128(0x4530_0001),
        command_id: CommandId::from_u128(0x4530_0001),
        authority_generation: cli.hello().authority_generation,
        actor_ref: None,
        project_id: Some(proj_id),
        aggregate_id: proj_id.as_uuid(),
        expected_revision: Revision::INITIAL,
        command_type: "CreateProject".to_owned(),
        payload: serde_json::from_value(json!({"name": "P453", "weight": 1})).unwrap(),
    };
    assert_eq!(
        cli.send_command(&create_proj).await.unwrap().state,
        ReceiptState::Completed
    );

    // 1. Sans connector_account_id alors que Google (auth_required) + Notion (active) coexistent :
    //    doit échouer avec InvalidArgument au lieu d affecter silencieusement le dossier sur Notion.
    let omit_cmd = CommandEnvelope {
        protocol_version: ProtocolVersion,
        request_id: RequestId::from_u128(0x4530_0002),
        command_id: CommandId::from_u128(0x4530_0002),
        authority_generation: cli.hello().authority_generation,
        actor_ref: None,
        project_id: Some(proj_id),
        aggregate_id: Uuid::from_u128(0x4530_0010),
        expected_revision: Revision::INITIAL,
        command_type: "AssignDocumentScope".to_owned(),
        payload: serde_json::from_value(json!({
            "root": "/Contrats RH",
            "access_mode": "read_only"
        }))
        .unwrap(),
    };
    match cli.send_command(&omit_cmd).await {
        Err(ClientError::Remote(err)) => {
            assert_eq!(
                err.code,
                ErrorCode::InvalidArgument,
                "CLDB-453: erreur InvalidArgument attendue sans connector_account_id quand plusieurs comptes existent, reçu {err:?}"
            );
        }
        other => panic!(
            "CLDB-453: AssignDocumentScope sans connector_account_id ne doit pas retomber silencieusement sur Notion, reçu {other:?}"
        ),
    }

    // 2. Avec connector_account_id explicite visant Notion (actif) : doit réussir.
    let explicit_cmd = CommandEnvelope {
        protocol_version: ProtocolVersion,
        request_id: RequestId::from_u128(0x4530_0003),
        command_id: CommandId::from_u128(0x4530_0003),
        authority_generation: cli.hello().authority_generation,
        actor_ref: None,
        project_id: Some(proj_id),
        aggregate_id: Uuid::from_u128(0x4530_0011),
        expected_revision: Revision::INITIAL,
        command_type: "AssignDocumentScope".to_owned(),
        payload: serde_json::from_value(json!({
            "connector_account_id": notion_id,
            "root": "/Contrats RH",
            "access_mode": "read_only"
        }))
        .unwrap(),
    };
    assert_eq!(
        cli.send_command(&explicit_cmd).await.unwrap().state,
        ReceiptState::Completed
    );

    drop(cli);
    handle.shutdown_graceful("CLDB-453 done").await.unwrap();
}
