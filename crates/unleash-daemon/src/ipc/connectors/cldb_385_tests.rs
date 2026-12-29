// SPDX-License-Identifier: Apache-2.0
#![allow(clippy::too_many_lines, clippy::field_reassign_with_default)]
#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing
)]

use rusqlite::params;
use serde_json::json;
use unleash_client::{ClientConfig, UnleashClient};
use unleash_domain::{
    ActorId, CommandId, MissionId, ProjectId, RequestId, Revision, RunId, Sha256Digest, TimestampMs,
};
use unleash_platform::effective_uid;
use unleash_protocol::{
    ClientKind, CommandEnvelope, ProtocolVersion, ReasonCode, canonicalize_to_vec,
};
use unleash_store::connectors::BrowseResourcesQuery;
use unleash_store::{
    CallerAuthority, CallerRole, PrepareObjectRequest, PublishObjectReferenceRequest, StoreConfig,
    StoreError, UnleashStore, WriteCriticality,
};
use uuid::Uuid;

use crate::{DaemonConfig, DaemonStartOutcome, UnleashDaemon};

fn publish_cas(
    store: &UnleashStore,
    bytes: &[u8],
    owner_kind: &str,
    owner_id: &str,
    field: &str,
) -> Sha256Digest {
    let hash = Sha256Digest::from_bytes(bytes);
    let handle = store
        .prepare_object(PrepareObjectRequest {
            object_hash: hash,
            byte_length: bytes.len() as u64,
            media_type: "application/json".into(),
            owner_kind: owner_kind.into(),
            owner_id: owner_id.into(),
        })
        .unwrap();
    store.write_prepared_object_bytes(&handle, bytes).unwrap();
    store
        .publish_owned_object_reference(PublishObjectReferenceRequest {
            pin_id: handle.pin_id,
            object_hash: hash,
            object_generation: handle.object_generation,
            owner_kind: owner_kind.into(),
            owner_id: owner_id.into(),
            source_field: field.into(),
        })
        .unwrap();
    hash
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn cldb_385_subject_suspensions_enforced_for_connector_skill_workflow_and_unsupported_rejected()
 {
    let root = tempfile::Builder::new()
        .prefix("c")
        .rand_bytes(3)
        .tempdir()
        .unwrap();
    let data_dir = root.path().join("d");
    let rdv_dir = root.path().join("r");
    std::fs::create_dir_all(&data_dir).unwrap();
    std::fs::create_dir_all(&rdv_dir).unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&data_dir, std::fs::Permissions::from_mode(0o700)).unwrap();
        std::fs::set_permissions(&rdv_dir, std::fs::Permissions::from_mode(0o700)).unwrap();
    }

    let data_seed = data_dir.clone();
    tokio::task::spawn_blocking(move || {
        let store = UnleashStore::open(StoreConfig::new(&data_seed)).unwrap();
        let actor = ActorId::new(format!("uid:{}", effective_uid())).unwrap();
        store
            .register_principal(actor.as_str(), "user", actor.as_str())
            .unwrap();

        let project_id = ProjectId::from_u128(0x3850_0001);
        let mission_id = MissionId::from_u128(0x3850_0002);
        let actor_s = actor.as_str().to_owned();
        store
            .execute_in_writer_tx(WriteCriticality::Normal, move |tx, now| {
                let now_ms = now.as_i64();
                tx.execute(
                    "INSERT INTO projects(project_id, name, state, revision, created_at_ms)
                     VALUES (?1, 'p-385', 'active', 1, ?2)",
                    params![project_id.to_string(), now_ms],
                )?;
                tx.execute(
                    "INSERT INTO missions(mission_id, project_id, owner_kind, owner_user_id, completion_policy, state, revision)
                     VALUES (?1, ?2, 'user', ?3, 'mechanical', 'active', 1)",
                    params![mission_id.to_string(), project_id.to_string(), actor_s],
                )?;
                for (acc, watch) in [("acc-385-revoked", "watch-385-revoked"), ("acc-385-ok", "watch-385-ok")] {
                    tx.execute(
                        "INSERT INTO connector_accounts(
                            connector_account_id, provider_kind, client_profile,
                            principal_issuer, principal_subject_type, principal_subject_id,
                            binding_digest, auth_generation, consented_scopes_json,
                            state, revision, created_at_ms, updated_at_ms
                         ) VALUES (?1, 'google_drive', 'bring_your_own', 'https://accounts.google.com', 'user', ?1, 'sha256:0000000000000000000000000000000000000000000000000000000000000000', 1, '[]', 'active', 1, ?2, ?2)",
                        params![acc, now_ms],
                    )?;
                    tx.execute(
                        "INSERT INTO connector_watches(
                            watch_id, connector_account_id, scope_json, poll_interval_s,
                            state, revision, updated_at_ms
                         ) VALUES (?1, ?2, '{}', 60, 'active', 1, ?3)",
                        params![watch, acc, now_ms],
                    )?;
                }
                // Revoquer acc-385-revoked, suspendre skill sk-385, revoquer workflow wv-385-revoked.
                tx.execute(
                    "INSERT INTO subject_suspensions(
                        suspension_id, subject_kind, subject_id, scope_kind, scope_id,
                        status, reason, acted_by_actor, revision, created_at_ms, updated_at_ms
                     ) VALUES
                     ('susp-acc', 'connector_account', 'acc-385-revoked', 'global', 'global', 'revoked', 'compromis', ?1, 1, ?2, ?2),
                     ('susp-sk', 'skill', 'sk-385', 'global', 'global', 'suspended', 'audit', ?1, 1, ?2, ?2),
                     ('susp-wf', 'workflow', 'wv-385-revoked', 'project', ?3, 'revoked', 'revoque', ?1, 1, ?2, ?2)",
                    params![actor_s, now_ms, project_id.to_string()],
                )?;
                // Compte connecteur revoque en portee projet (doit aussi bloquer browse_resources et ensure_active_account_sql).
                tx.execute(
                    "INSERT INTO connector_accounts(
                        connector_account_id, provider_kind, client_profile,
                        principal_issuer, principal_subject_type, principal_subject_id,
                        binding_digest, auth_generation, consented_scopes_json,
                        state, revision, created_at_ms, updated_at_ms
                     ) VALUES ('acc-385-proj-rev', 'google_drive', 'bring_your_own', 'https://accounts.google.com', 'user', 'acc-385-proj-rev', 'sha256:0000000000000000000000000000000000000000000000000000000000000000', 1, '[]', 'active', 1, ?1, ?1)",
                    params![now_ms],
                )?;
                tx.execute(
                    "INSERT INTO subject_suspensions(
                        suspension_id, subject_kind, subject_id, scope_kind, scope_id,
                        status, reason, acted_by_actor, revision, created_at_ms, updated_at_ms
                     ) VALUES ('susp-acc-proj', 'connector_account', 'acc-385-proj-rev', 'project', ?1, 'revoked', 'rev-proj', ?2, 1, ?3, ?3)",
                    params![project_id.to_string(), actor_s, now_ms],
                )?;
                Ok(())
            })
            .unwrap();

        // 1. Compte connecteur revoque : exclu des watches dues, refuse en browse_resources et ensure_active_account_sql.
        let due = store
            .list_due_connector_watches(TimestampMs::new(i64::MAX / 2))
            .unwrap();
        let due_ids: Vec<&str> = due.iter().map(|w| w.watch_id.as_str()).collect();
        assert!(
            !due_ids.contains(&"watch-385-revoked"),
            "CLDB-385: un compte connecteur revoque ne doit plus apparaitre dans list_due_connector_watches"
        );
        assert!(
            due_ids.contains(&"watch-385-ok"),
            "temoin: un compte connecteur non revoque reste dans list_due_connector_watches"
        );

        let browse_err = store
            .browse_resources(BrowseResourcesQuery {
                connector_account_id: "acc-385-revoked".to_owned(),
                container_id: None,
                parent_ref: None,
                limit: Some(10),
                opaque_cursor: None,
            })
            .expect_err("CLDB-385: browse_resources doit refuser un compte connecteur revoque");
        assert!(
            matches!(
                browse_err,
                StoreError::CapabilityDenied {
                    reason: ReasonCode::SubjectRevoked,
                    ..
                }
            ),
            "CLDB-385: attendu SubjectRevoked sur browse_resources, obtenu: {browse_err:?}"
        );

        let daemon_sql_err = store
            .read_snapshot(|conn, _| super::ensure_active_account_sql(conn, "acc-385-revoked"))
            .expect_err("CLDB-385: ensure_active_account_sql doit refuser un compte connecteur revoque");
        assert!(
            matches!(
                daemon_sql_err,
                StoreError::CapabilityDenied {
                    reason: ReasonCode::SubjectRevoked,
                    ..
                }
            ),
            "CLDB-385: attendu SubjectRevoked sur ensure_active_account_sql, obtenu: {daemon_sql_err:?}"
        );
        store
            .read_snapshot(|conn, _| super::ensure_active_account_sql(conn, "acc-385-ok"))
            .expect("temoin: acc-385-ok doit rester actif");
        let proj_browse_err = store
            .browse_resources(BrowseResourcesQuery {
                connector_account_id: "acc-385-proj-rev".to_owned(),
                container_id: None,
                parent_ref: None,
                limit: Some(10),
                opaque_cursor: None,
            })
            .expect_err("CLDB-385: browse_resources doit refuser un compte connecteur revoque en portee projet");
        assert!(matches!(
            proj_browse_err,
            StoreError::CapabilityDenied {
                reason: ReasonCode::SubjectRevoked,
                ..
            }
        ));
        let proj_sql_err = store
            .read_snapshot(|conn, _| super::ensure_active_account_sql(conn, "acc-385-proj-rev"))
            .expect_err("CLDB-385: ensure_active_account_sql doit refuser un compte connecteur revoque en portee projet");
        assert!(matches!(
            proj_sql_err,
            StoreError::CapabilityDenied {
                reason: ReasonCode::SubjectRevoked,
                ..
            }
        ));

        // 2. Skill suspendu par id de base doit bloquer le courtier sur skill:id@version.
        let gov = store
            .read_broker_governance_state(&["skill:sk-385@1".to_owned()], None)
            .unwrap();
        assert!(
            gov.blocked_subject.is_some(),
            "CLDB-385: la suspension de skill 'sk-385' doit bloquer 'skill:sk-385@1' dans le courtier"
        );
        let gov_ok = store
            .read_broker_governance_state(&["skill:sk-autre@1".to_owned()], None)
            .unwrap();
        assert!(
            gov_ok.blocked_subject.is_none(),
            "temoin: un skill non suspendu ne doit pas etre bloque"
        );

        // 3. Version de workflow revoquee dans subject_suspensions doit bloquer CreateRun et StartRun.
        let mut wf: serde_json::Value = serde_json::from_str(include_str!(
            "../../../../../.claude/examples/merge-only-workflow.json"
        ))
        .unwrap();
        wf.as_object_mut().unwrap().insert("bindings".into(), json!({}));
        wf.as_object_mut().unwrap().insert(
            "body".into(),
            json!({"kind": "fail", "id": "fail-1", "code": "TEST_FAIL", "message": "stop"}),
        );
        let wf_bytes = canonicalize_to_vec(&wf).unwrap();
        let scope_doc = json!({
            "schema_version": 1,
            "mission_id": mission_id,
            "mission_revision": 1,
            "scopes": {}
        });
        let scope_bytes = canonicalize_to_vec(&scope_doc).unwrap();
        let scope_hash = publish_cas(&store, &scope_bytes, "mission", &mission_id.to_string(), "scope_manifest:1");
        for wv in ["wv-385-revoked", "wv-385-ok"] {
            let h = publish_cas(&store, &wf_bytes, "workflow_version", wv, "content_hash");
            store.register_workflow_version(wv, "published", h).unwrap();
        }
        let caller = CallerAuthority {
            actor_id: actor.clone(),
            role: CallerRole::HumanOperator,
        };
        let auth_gen = store.active_authority_generation().unwrap();
        let mk_create = |cmd_num: u128, run_id: RunId, wv: &str| CommandEnvelope {
            protocol_version: ProtocolVersion,
            request_id: RequestId::from_u128(cmd_num),
            command_id: CommandId::from_u128(cmd_num),
            authority_generation: auth_gen,
            actor_ref: Some(actor.to_string()),
            project_id: Some(project_id),
            aggregate_id: run_id.as_uuid(),
            expected_revision: Revision::INITIAL,
            command_type: "CreateRun".to_owned(),
            payload: json!({
                "mission_id": mission_id,
                "mission_revision": 1,
                "workflow_version_id": wv,
                "scope_manifest_hash": scope_hash,
                "predecessor_run_id": null,
                "selection_reason": "cldb-385"
            })
            .as_object()
            .cloned()
            .unwrap(),
        };
        let create_err = store
            .create_prepared_workflow_run(
                mk_create(0x3850_0101, RunId::from_u128(0x3850_0201), "wv-385-revoked"),
                caller.clone(),
            )
            .expect_err("CLDB-385: CreateRun doit refuser une version de workflow revoquee");
        assert!(
            matches!(
                create_err,
                StoreError::CapabilityDenied {
                    reason: ReasonCode::SubjectRevoked,
                    ..
                }
            ),
            "CLDB-385: attendu SubjectRevoked sur CreateRun, obtenu: {create_err:?}"
        );

        // Creer sur wv-385-ok puis revoquer wv-385-ok avant StartRun -> StartRun doit refuser.
        let run_ok = RunId::from_u128(0x3850_0202);
        store
            .create_prepared_workflow_run(mk_create(0x3850_0102, run_ok, "wv-385-ok"), caller.clone())
            .expect("temoin: CreateRun doit reussir sur workflow non revoque");
        let actor_s2 = actor.as_str().to_owned();
        store
            .execute_in_writer_tx(WriteCriticality::Normal, move |tx, now| {
                let now_ms = now.as_i64();
                tx.execute(
                    "INSERT INTO subject_suspensions(
                        suspension_id, subject_kind, subject_id, scope_kind, scope_id,
                        status, reason, acted_by_actor, revision, created_at_ms, updated_at_ms
                     ) VALUES ('susp-wf-ok', 'workflow', 'wv-385-ok', 'project', ?1, 'revoked', 'tardif', ?2, 1, ?3, ?3)",
                    params![project_id.to_string(), actor_s2, now_ms],
                )?;
                Ok(())
            })
            .unwrap();
        let start_err = store
            .start_prepared_workflow_run(
                CommandEnvelope {
                    protocol_version: ProtocolVersion,
                    request_id: RequestId::from_u128(0x3850_0103),
                    command_id: CommandId::from_u128(0x3850_0103),
                    authority_generation: auth_gen,
                    actor_ref: Some(actor.to_string()),
                    project_id: Some(project_id),
                    aggregate_id: run_ok.as_uuid(),
                    expected_revision: Revision::new(1),
                    command_type: "StartRun".to_owned(),
                    payload: serde_json::Map::new(),
                },
                caller,
            )
            .expect_err("CLDB-385: StartRun doit refuser une version de workflow revoquee");
        assert!(
            matches!(
                start_err,
                StoreError::CapabilityDenied {
                    reason: ReasonCode::SubjectRevoked,
                    ..
                }
            ),
            "CLDB-385: attendu SubjectRevoked sur StartRun, obtenu: {start_err:?}"
        );
        store.shutdown().unwrap();
    })
    .await
    .unwrap();

    // 4. SuspendSubject avec subject_kind non relu ('automation', 'client') doit etre refuse.
    let mut cfg = DaemonConfig::default();
    cfg.data_root = Some(data_dir);
    cfg.rendezvous_dir = Some(rdv_dir);
    let DaemonStartOutcome::Started(handle) = UnleashDaemon::start(cfg).await.unwrap() else {
        panic!("daemon doit demarrer");
    };
    let auth = handle.authority_generation();
    let mut cli = UnleashClient::connect(ClientConfig::new(
        handle.socket_path().to_path_buf(),
        ClientKind::Cli,
        "0.1.0",
    ))
    .await
    .unwrap();
    for (idx, kind) in [
        (0x3850_0301_u128, "automation"),
        (0x3850_0302_u128, "client"),
    ] {
        let cmd = CommandEnvelope {
            protocol_version: ProtocolVersion,
            request_id: RequestId::from_u128(idx),
            command_id: CommandId::from_u128(idx),
            authority_generation: auth,
            actor_ref: None,
            project_id: None,
            aggregate_id: Uuid::from_u128(idx),
            expected_revision: Revision::INITIAL,
            command_type: "SuspendSubject".to_owned(),
            payload: json!({
                "subject_kind": kind,
                "subject_id": "subj-385",
                "reason": "test"
            })
            .as_object()
            .cloned()
            .unwrap(),
        };
        cli.send_command(&cmd).await.expect_err(&format!(
            "CLDB-385: SuspendSubject({kind}) ne doit pas repondre Completed sans controle effectif"
        ));
    }
    handle.shutdown_graceful("cldb-385").await.unwrap();
}
