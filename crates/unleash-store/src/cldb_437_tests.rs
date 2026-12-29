// SPDX-License-Identifier: Apache-2.0
#![allow(clippy::too_many_lines, clippy::cast_possible_wrap)]
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use rusqlite::params;
use unleash_domain::{ActorId, CommandId, RequestId, Revision, Sha256Digest};

use crate::connectors::{
    AssignResourceRequest, ConnectorAccessMode, ConnectorCommandContext, ConnectorOwnerType,
    ConnectorRevisionPolicy,
};
use crate::{
    PrepareObjectDeletionRequest, PrepareObjectRequest, PublishObjectReferenceRequest, StoreConfig,
    StoreError, UnleashStore, WriteCriticality,
};

#[test]
fn cldb_437_deleting_document_rejects_assignment_and_recovers_if_already_reassigned() {
    let dir = tempfile::Builder::new()
        .prefix("c437")
        .rand_bytes(3)
        .tempdir()
        .unwrap();
    let store = UnleashStore::open(StoreConfig::new(dir.path())).unwrap();
    let auth = store.daemon_state().unwrap().authority_generation;
    let bytes = b"cldb-437-document-bytes";
    let obj_hash = Sha256Digest::from_bytes(bytes);

    let prep = store
        .prepare_object(PrepareObjectRequest {
            object_hash: obj_hash,
            byte_length: bytes.len() as u64,
            media_type: "text/plain".to_owned(),
            owner_kind: "connector_snapshot".to_owned(),
            owner_id: "snap-437".to_owned(),
        })
        .unwrap();
    store.write_prepared_object_bytes(&prep, bytes).unwrap();
    store
        .publish_object_reference(PublishObjectReferenceRequest {
            pin_id: prep.pin_id,
            object_hash: obj_hash,
            object_generation: prep.object_generation,
            owner_kind: "connector_snapshot".to_owned(),
            owner_id: "snap-437".to_owned(),
            source_field: "content_hash".to_owned(),
        })
        .unwrap();
    store
        .register_principal("user:cldb437", "user", "user:cldb437")
        .unwrap();
    store
        .execute_in_writer_tx(WriteCriticality::Critical, move |tx, now| {
            let now_i = now.as_i64();
            tx.execute(
                "INSERT INTO connector_accounts(connector_account_id, provider_kind, client_profile, principal_issuer, principal_subject_type, principal_subject_id, binding_digest, auth_generation, consented_scopes_json, state, revision, created_at_ms, updated_at_ms)
                 VALUES('acc-437', 'google_drive', 'internal_token', 'iss', 'user', 'sub-437', ?1, 1, '[]', 'active', 1, ?2, ?2)",
                params![obj_hash.as_prefixed_str(), now_i],
            )?;
            tx.execute(
                "INSERT INTO connector_resources(resource_id, connector_account_id, provider_kind, resource_kind, provider_object_id, title, access_state, permissions_observed_at_ms, updated_at_ms)
                 VALUES('res-437', 'acc-437', 'google_drive', 'document', 'doc-437', 'Doc 437', 'accessible', ?1, ?1)",
                params![now_i],
            )?;
            tx.execute(
                "INSERT INTO connector_resource_snapshots(snapshot_id, resource_id, connector_account_id, auth_generation, revision_ref, content_hash, extraction_version, capture_consistency, byte_count, observed_at_ms)
                 VALUES('snap-437', 'res-437', 'acc-437', 1, 'rev-1', ?1, 'v1', 'immutable_version_coherent', ?2, ?3)",
                params![obj_hash.as_prefixed_str(), bytes.len() as i64, now_i],
            )?;
            Ok(())
        })
        .unwrap();

    // Purge interrompue apres intention : objet passe en 'deleting' avec fichier toujours present.
    store
        .tombstone_object_references(obj_hash, "retention_purge")
        .unwrap();
    let intent = store
        .prepare_object_deletion(PrepareObjectDeletionRequest {
            object_hash: obj_hash,
            expected_generation: prep.object_generation,
            reason: "retention_purge".to_owned(),
            decision_receipt_id: None,
        })
        .unwrap();

    // 1. Affecter une ressource dont un snapshot est en cours de suppression doit etre refuse.
    let assign_res = store.assign_resource(AssignResourceRequest {
        command: ConnectorCommandContext {
            actor_id: ActorId::new("user:cldb437").unwrap(),
            command_id: CommandId::from_u128(0x4370_0001),
            request_id: RequestId::from_u128(0x4370_0002),
            authority_generation: auth,
        },
        assignment_id: "asgn-437".to_owned(),
        connector_account_id: "acc-437".to_owned(),
        resource_id: "res-437".to_owned(),
        owner_type: ConnectorOwnerType::Project,
        owner_id: "proj-437".to_owned(),
        access_mode: ConnectorAccessMode::ReadSnapshotPinned,
        revision_policy: ConnectorRevisionPolicy::PinnedRevision,
        pinned_snapshot_id: Some("snap-437".to_owned()),
        expected_revision: Revision::INITIAL,
    });
    assert!(
        matches!(assign_res, Err(StoreError::ContractViolation { .. })),
        "CLDB-437: affecter un document en cours de suppression doit etre refuse, recu {assign_res:?}"
    );

    // 2. Si une base existante contient deja une affectation active sur cet objet en deleting,
    // la purge normale doit toujours refuser (InvariantViolation), mais la reprise au demarrage
    // doit abandonner l'intention et restaurer l'objet en live sans bloquer le demarrage.
    store
        .execute_in_writer_tx(WriteCriticality::Critical, |tx, now| {
            let now_i = now.as_i64();
            tx.execute(
                "INSERT INTO connector_assignments(assignment_id, connector_account_id, target_kind, resource_id, owner_type, owner_id, access_mode, revision_policy, pinned_snapshot_id, state, revision, created_at_ms, updated_at_ms)
                 VALUES('asgn-existing-437', 'acc-437', 'resource', 'res-437', 'project', 'proj-437', 'read_snapshot_pinned', 'pinned_revision', 'snap-437', 'active', 1, ?1, ?1)",
                params![now_i],
            )?;
            Ok(())
        })
        .unwrap();

    let normal_purge = store.execute_and_finalize_object_deletion(&intent);
    assert!(
        matches!(normal_purge, Err(StoreError::InvariantViolation(_))),
        "temoin: la purge normale doit conserver InvariantViolation, recu {normal_purge:?}"
    );

    let report = store.reconcile_objects_and_deletions().expect(
        "CLDB-437: la reprise au demarrage doit abandonner une suppression reaffectee au lieu d'echouer",
    );
    assert_eq!(report.deletions_finalized, 0);

    let (obj_state, del_op, pending_dels): (String, Option<String>, i64) = store
        .read_snapshot(|conn, _| {
            let (st, op): (String, Option<String>) = conn.query_row(
                "SELECT state, delete_operation_id FROM object_records WHERE object_hash = ?1",
                [obj_hash.as_prefixed_str()],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )?;
            let cnt: i64 = conn.query_row(
                "SELECT COUNT(*) FROM object_deletions WHERE object_hash = ?1",
                [obj_hash.as_prefixed_str()],
                |r| r.get(0),
            )?;
            Ok((st, op, cnt))
        })
        .unwrap();
    assert_eq!(obj_state, "live");
    assert_eq!(del_op, None);
    assert_eq!(pending_dels, 0);

    let read_back = store.read_verified_object_bytes(obj_hash).unwrap();
    assert_eq!(read_back, bytes);

    let reopened = store.restart_same_lineage().unwrap();
    reopened.shutdown().unwrap();
}
