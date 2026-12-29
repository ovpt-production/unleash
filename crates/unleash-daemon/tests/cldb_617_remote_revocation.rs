// SPDX-License-Identifier: Apache-2.0
//! CLDB-617 : demander `revocation = "local_and_remote"` sur `DisconnectAccount` ou
//! `RevokeSecretReference` ne doit jamais enregistrer un état `pending` éternel sans appel distant,
//! ni masquer l'absence de révocation distante dans le reçu.

#![allow(clippy::indexing_slicing, clippy::panic, clippy::too_many_lines)]
#![allow(clippy::expect_used)]

use std::os::unix::fs::PermissionsExt;
use std::path::Path;
use std::sync::Arc;

use secrecy::SecretString;
use serde_json::{Value, json};
use unleash_client::{ClientConfig, UnleashClient};
use unleash_daemon::{DaemonConfig, DaemonHandle, DaemonStartOutcome, UnleashDaemon};
use unleash_domain::{CommandId, ProjectId, RequestId, Revision, SecretRef};
use unleash_platform::{KeyringPort, LocalSecureKeyring, SecretStatus, effective_uid};
use unleash_protocol::dto::{
    GetSecretReferenceStatusResponse, RemoteRevocationState, SecretReferenceState,
};
use unleash_protocol::{ClientKind, CommandEnvelope, ProtocolVersion, QueryEnvelope};
use unleash_store::{StoreConfig, UnleashStore, WriteCriticality};
use uuid::Uuid;

fn build_cmd(
    client: &UnleashClient,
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
        authority_generation: client.hello().authority_generation,
        actor_ref: None,
        project_id,
        aggregate_id,
        expected_revision,
        command_type: command_type.to_owned(),
        payload: serde_json::from_value(payload).expect("payload map"),
    }
}

async fn start_daemon(data: &Path, rdv: &Path, keyring: Arc<dyn KeyringPort>) -> DaemonHandle {
    std::fs::set_permissions(rdv, std::fs::Permissions::from_mode(0o700)).expect("chmod rdv");
    let cfg = DaemonConfig {
        data_root: Some(data.to_path_buf()),
        rendezvous_dir: Some(rdv.to_path_buf()),
        provider_keyring: keyring,
        ..DaemonConfig::default()
    };
    let DaemonStartOutcome::Started(handle) =
        UnleashDaemon::start(cfg).await.expect("daemon start")
    else {
        panic!("expected DaemonStartOutcome::Started");
    };
    handle
}

async fn seed_connector_account(
    data_root: &Path,
    acc_id: Uuid,
    provider: &str,
    sec_id: &str,
    opaque: &str,
) {
    let mut sc = StoreConfig::new(data_root);
    sc.owner_uid = effective_uid();
    let aid = acc_id.to_string();
    let prov = provider.to_owned();
    let sid = sec_id.to_owned();
    let op = opaque.to_owned();
    tokio::task::spawn_blocking(move || {
        let store = UnleashStore::open(sc).expect("open store");
        store
            .execute_in_writer_tx(WriteCriticality::Normal, move |tx, now| {
                let binding_payload = json!({
                    "provider_kind": prov,
                    "principal_issuer": "https://api.notion.com",
                    "principal_subject_type": "integration",
                    "principal_subject_id": format!("bot-{aid}"),
                    "tenant_or_workspace_id": "ws-617",
                });
                let digest = unleash_protocol::canonical_sha256(&binding_payload)
                    .expect("binding digest")
                    .as_prefixed_str();
                tx.execute(
                    "INSERT INTO secret_references(
                        secret_ref_id, opaque_secret_ref, namespace, purpose, secret_kind,
                        target_kind, target_id, scope_kind, scope_id, backend_kind,
                        status, revision, created_at_ms, updated_at_ms
                     ) VALUES(?1, ?2, 'connectors', 'connector_auth', 'api_token',
                              'connector', ?3, 'user', 'default', 'local_keyring',
                              'active', 1, ?4, ?4)",
                    rusqlite::params![sid, op, aid, now.as_i64()],
                )?;
                tx.execute(
                    "INSERT INTO connector_accounts(
                        connector_account_id, provider_kind, client_profile, profile_ref,
                        principal_issuer, principal_subject_type, principal_subject_id,
                        tenant_or_workspace_id, binding_digest, auth_generation, secret_ref_id,
                        consented_scopes_json, state, revision, created_at_ms, updated_at_ms
                     ) VALUES(?1, ?2, 'internal_token', NULL,
                              'https://api.notion.com', 'integration', ?3,
                              'ws-617', ?4, 1, ?5, '[\"read_content\"]',
                              'active', 1, ?6, ?6)",
                    rusqlite::params![aid, prov, format!("bot-{aid}"), digest, sid, now.as_i64()],
                )?;
                Ok(())
            })
            .expect("seed connector account");
        store.shutdown().expect("shutdown store");
    })
    .await
    .expect("join seed");
}

#[tokio::test]
async fn cldb_617_disconnect_account_local_and_remote_enregistre_unsupported_et_le_signale() {
    let data = tempfile::Builder::new()
        .prefix("c7d")
        .rand_bytes(3)
        .tempdir()
        .expect("data dir");
    let rdv = tempfile::Builder::new()
        .prefix("r7d")
        .rand_bytes(3)
        .tempdir()
        .expect("rdv dir");
    let keyring = Arc::new(LocalSecureKeyring::new());

    let acc_remote = Uuid::from_u128(0x6170_0001);
    let ref_remote = SecretRef::new("keychain://ovpt/test/cldb617-remote").expect("ref remote");
    keyring
        .store(
            &ref_remote,
            SecretString::new(format!("test-val-{}", "617-remote").into()),
        )
        .expect("store remote");
    seed_connector_account(
        data.path(),
        acc_remote,
        "notion",
        "sec-617-remote",
        ref_remote.as_opaque_str(),
    )
    .await;

    let acc_local = Uuid::from_u128(0x6170_0002);
    let ref_local = SecretRef::new("keychain://ovpt/test/cldb617-local").expect("ref local");
    keyring
        .store(
            &ref_local,
            SecretString::new(format!("test-val-{}", "617-local").into()),
        )
        .expect("store local");
    seed_connector_account(
        data.path(),
        acc_local,
        "notion",
        "sec-617-local",
        ref_local.as_opaque_str(),
    )
    .await;

    let handle = start_daemon(
        data.path(),
        rdv.path(),
        Arc::clone(&keyring) as Arc<dyn KeyringPort>,
    )
    .await;
    let mut cli = UnleashClient::connect(ClientConfig::new(
        handle.socket_path().to_path_buf(),
        ClientKind::Cli,
        "cldb-617",
    ))
    .await
    .expect("connect cli");

    let rcpt_remote = cli
        .send_command(&build_cmd(
            &cli,
            0x6171_0001,
            None,
            acc_remote,
            Revision::new(1),
            "DisconnectAccount",
            json!({
                "connector_account_id": acc_remote.to_string(),
                "revocation": "local_and_remote",
                "reason": "test CLDB-617"
            }),
        ))
        .await
        .expect("DisconnectAccount local_and_remote");

    let rcpt_local = cli
        .send_command(&build_cmd(
            &cli,
            0x6171_0002,
            None,
            acc_local,
            Revision::new(1),
            "DisconnectAccount",
            json!({
                "connector_account_id": acc_local.to_string(),
                "revocation": "local_only",
                "reason": "test temoin CLDB-617"
            }),
        ))
        .await
        .expect("DisconnectAccount local_only");

    drop(cli);
    handle
        .shutdown_graceful("cldb-617-disc")
        .await
        .expect("shutdown");

    let mut sc = StoreConfig::new(data.path());
    sc.owner_uid = effective_uid();
    let (remote_row, local_row) = tokio::task::spawn_blocking(move || {
        let store = UnleashStore::open(sc).expect("open store");
        let rows = store
            .read_snapshot(|conn, _| {
                let r1: (String, String) = conn.query_row(
                    "SELECT status, remote_revocation_state FROM secret_references WHERE secret_ref_id = 'sec-617-remote'",
                    [],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )?;
                let r2: (String, String) = conn.query_row(
                    "SELECT status, remote_revocation_state FROM secret_references WHERE secret_ref_id = 'sec-617-local'",
                    [],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )?;
                Ok((r1, r2))
            })
            .expect("query secret_references");
        store.shutdown().expect("shutdown store");
        rows
    })
    .await
    .expect("join query");

    assert_eq!(remote_row.0, "revoked_local");
    assert_eq!(
        remote_row.1, "unsupported",
        "CLDB-617 : DisconnectAccount(local_and_remote) ne doit pas laisser remote_revocation_state='pending' sans appel distant"
    );
    assert_ne!(remote_row.1, "confirmed");
    assert_eq!(
        rcpt_remote.result_ref.as_deref(),
        Some(format!("connector-account:{acc_remote}:remote-revocation-unsupported").as_str()),
        "CLDB-617 : le reçu DisconnectAccount doit signaler que la révocation distante n'est pas prise en charge"
    );
    assert_eq!(
        keyring.status(&ref_remote).expect("status remote"),
        SecretStatus::Missing
    );

    assert_eq!(local_row.0, "revoked_local");
    assert_eq!(local_row.1, "not_applicable");
    assert_eq!(
        rcpt_local.result_ref.as_deref(),
        Some(format!("connector-account:{acc_local}").as_str())
    );
}

#[tokio::test]
async fn cldb_617_revoke_secret_reference_local_and_remote_enregistre_unsupported_et_le_signale() {
    let data = tempfile::Builder::new()
        .prefix("c7r")
        .rand_bytes(3)
        .tempdir()
        .expect("data dir");
    let rdv = tempfile::Builder::new()
        .prefix("r7r")
        .rand_bytes(3)
        .tempdir()
        .expect("rdv dir");
    let keyring = Arc::new(LocalSecureKeyring::new());
    let proj_a = ProjectId::from_u128(0x6172_0001);

    let ref_remote = SecretRef::new("keychain://ovpt/test/cldb617-sref-rem").expect("ref rem");
    let ref_local = SecretRef::new("keychain://ovpt/test/cldb617-sref-loc").expect("ref loc");
    keyring
        .store(
            &ref_remote,
            SecretString::new(format!("test-val-{}", "617-sref-rem").into()),
        )
        .expect("store rem");
    keyring
        .store(
            &ref_local,
            SecretString::new(format!("test-val-{}", "617-sref-loc").into()),
        )
        .expect("store loc");

    let handle = start_daemon(
        data.path(),
        rdv.path(),
        Arc::clone(&keyring) as Arc<dyn KeyringPort>,
    )
    .await;
    let mut cli = UnleashClient::connect(ClientConfig::new(
        handle.socket_path().to_path_buf(),
        ClientKind::Cli,
        "cldb-617",
    ))
    .await
    .expect("connect cli");

    cli.send_command(&build_cmd(
        &cli,
        0x6173_0001,
        Some(proj_a),
        proj_a.as_uuid(),
        Revision::INITIAL,
        "CreateProject",
        json!({"name": "Projet 617", "weight": 1}),
    ))
    .await
    .expect("CreateProject");

    let sref_rem_id = Uuid::from_u128(0x6174_0001);
    let sref_loc_id = Uuid::from_u128(0x6174_0002);
    for (idx, (uid, opaque)) in [
        (sref_rem_id, ref_remote.as_opaque_str()),
        (sref_loc_id, ref_local.as_opaque_str()),
    ]
    .into_iter()
    .enumerate()
    {
        cli.send_command(&build_cmd(
            &cli,
            0x6173_0010 + u128::try_from(idx).expect("idx"),
            Some(proj_a),
            uid,
            Revision::INITIAL,
            "SetSecretReference",
            json!({
                "opaque_secret_ref": opaque,
                "target_kind": "provider_profile",
                "target_id": format!("prof-617-{idx}"),
                "scope_kind": "project",
                "scope_id": proj_a.to_string(),
                "reason": "test CLDB-617"
            }),
        ))
        .await
        .expect("SetSecretReference");
    }

    let rcpt_rem = cli
        .send_command(&build_cmd(
            &cli,
            0x6173_0020,
            Some(proj_a),
            sref_rem_id,
            Revision::new(1),
            "RevokeSecretReference",
            json!({
                "secret_ref_id": sref_rem_id.to_string(),
                "revocation": "local_and_remote",
                "reason": "rotation CLDB-617"
            }),
        ))
        .await
        .expect("RevokeSecretReference local_and_remote");

    let rcpt_loc = cli
        .send_command(&build_cmd(
            &cli,
            0x6173_0021,
            Some(proj_a),
            sref_loc_id,
            Revision::new(1),
            "RevokeSecretReference",
            json!({
                "secret_ref_id": sref_loc_id.to_string(),
                "revocation": "local_only",
                "reason": "rotation temoin CLDB-617"
            }),
        ))
        .await
        .expect("RevokeSecretReference local_only");

    let status_resp = cli
        .query(&QueryEnvelope {
            protocol_version: ProtocolVersion,
            request_id: RequestId::from_u128(0x6173_0030),
            project_id: Some(proj_a),
            query_type: String::from("GetSecretReferenceStatus"),
            payload: serde_json::from_value(json!({ "secret_ref_id": sref_rem_id.to_string() }))
                .expect("payload"),
        })
        .await
        .expect("GetSecretReferenceStatus");
    let typed: GetSecretReferenceStatusResponse =
        serde_json::from_value(status_resp.result).expect("decode status");

    drop(cli);
    handle
        .shutdown_graceful("cldb-617-rev")
        .await
        .expect("shutdown");

    assert_eq!(typed.items.len(), 1);
    assert_eq!(typed.items[0].status, SecretReferenceState::RevokedLocal);
    assert_eq!(
        typed.items[0].remote_revocation_state,
        RemoteRevocationState::Unsupported,
        "CLDB-617 : RevokeSecretReference(local_and_remote) ne doit pas enregistrer Pending sans révocation distante réelle"
    );
    assert_ne!(
        typed.items[0].remote_revocation_state,
        RemoteRevocationState::Confirmed
    );
    assert_eq!(
        rcpt_rem.result_ref.as_deref(),
        Some(format!("secret-reference:{sref_rem_id}:remote-revocation-unsupported").as_str()),
        "CLDB-617 : le reçu RevokeSecretReference doit signaler que la révocation distante n'est pas prise en charge"
    );
    assert_eq!(
        rcpt_loc.result_ref.as_deref(),
        Some(format!("secret-reference:{sref_loc_id}").as_str())
    );
    assert_eq!(
        keyring.status(&ref_remote).expect("status rem"),
        SecretStatus::Missing
    );
}
