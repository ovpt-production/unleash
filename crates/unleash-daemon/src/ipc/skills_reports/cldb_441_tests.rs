// SPDX-License-Identifier: Apache-2.0
#![allow(clippy::too_many_lines)]
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use rusqlite::params;
use serde_json::json;
use unleash_domain::{ActorId, CommandId, DiscoveryReceiptId, ProjectId, RequestId, Sha256Digest};
use unleash_protocol::ReasonCode;
use unleash_store::registry_studio::{
    CreateRegistryDraftRequest, PublishRegistryVersionRequest, RegistryScopeKind,
    SaveRegistryDraftRequest, ValidateRegistryDraftRequest,
};
use unleash_store::{
    PrepareObjectRequest, PublishObjectReferenceRequest, StoreConfig, StoreError, UnleashStore,
    WriteCriticality,
};

use super::super::studio_helpers::package_role_bundle_document;

#[test]
fn cldb_441_studio_published_role_is_usable_and_enforces_capability_expansion_and_diff() {
    let dir = tempfile::Builder::new()
        .prefix("c441")
        .rand_bytes(3)
        .tempdir()
        .unwrap();
    let store = UnleashStore::open(StoreConfig::new(dir.path())).unwrap();
    let auth = store.daemon_state().unwrap().authority_generation;
    let actor = ActorId::new("user:cldb441").unwrap();
    let proj = ProjectId::from_u128(0x4410_0001);
    let disc = DiscoveryReceiptId::from_u128(0x4410_0002);

    store
        .register_principal("user:cldb441", "user", "user:cldb441")
        .unwrap();
    let dummy_bytes = b"{}";
    let dummy_hash = Sha256Digest::from_bytes(dummy_bytes);
    let prep = store
        .prepare_object(PrepareObjectRequest {
            object_hash: dummy_hash,
            byte_length: dummy_bytes.len() as u64,
            media_type: "application/json".to_owned(),
            owner_kind: "evidence".to_owned(),
            owner_id: "cldb-441".to_owned(),
        })
        .unwrap();
    store
        .write_prepared_object_bytes(&prep, dummy_bytes)
        .unwrap();
    store
        .publish_object_reference(PublishObjectReferenceRequest {
            pin_id: prep.pin_id,
            object_hash: dummy_hash,
            object_generation: prep.object_generation,
            owner_kind: "evidence".to_owned(),
            owner_id: "cldb-441".to_owned(),
            source_field: "fixture".to_owned(),
        })
        .unwrap();
    store
        .execute_in_writer_tx(WriteCriticality::Critical, move |tx, now| {
            let now_i = now.as_i64();
            let hs = dummy_hash.as_prefixed_str();
            tx.execute(
                "INSERT INTO projects(project_id, name, weight, state, revision, created_at_ms)
                 VALUES(?1, 'p441', 1, 'active', 1, ?2)",
                params![proj.to_string(), now_i],
            )?;
            tx.execute(
                "INSERT INTO discovery_receipts(discovery_receipt_id, authority_generation, decision, content_hash, created_at_ms)
                 VALUES(?1, ?2, 'create_new', ?3, ?4)",
                params![disc.to_string(), auth.to_string(), hs, now_i],
            )?;
            Ok(())
        })
        .unwrap();

    let canonical_v1 = json!({
        "schema_version": "unleash.role.v1",
        "role_id": "role.studio.dev",
        "version": 1,
        "name": "Dev Studio",
        "scope": {"kind": "project", "owner_id": proj.to_string()},
        "entry_skill": {"id": "skill.s1", "version": 1},
        "skills": [{"id": "skill.s1", "version": 1}],
        "contracts": [{"id": "contract.c1", "version": 1}],
        "requested_capabilities": ["fs.read"]
    })
    .to_string();
    let doc_v1 = package_role_bundle_document(
        "role.studio.dev",
        Some(&canonical_v1),
        &[],
        None,
        Some(disc),
    );
    let created = store
        .create_role_draft(CreateRegistryDraftRequest {
            actor_id: actor.clone(),
            command_id: CommandId::from_u128(0x4410_1001),
            request_id: RequestId::from_u128(0x4410_1002),
            authority_generation: auth,
            draft_id: None,
            project_id: Some(proj),
            scope_kind: RegistryScopeKind::Project,
            scope_owner_key: proj.to_string(),
            entry_id: "role.studio.dev".to_owned(),
            document: doc_v1,
        })
        .unwrap();
    let val1 = store
        .validate_role(ValidateRegistryDraftRequest {
            actor_id: actor.clone(),
            command_id: CommandId::from_u128(0x4410_1003),
            request_id: RequestId::from_u128(0x4410_1004),
            authority_generation: auth,
            project_id: Some(proj),
            draft_id: created.draft.draft_id,
            expected_revision: created.draft.revision,
        })
        .unwrap();
    let v1 = store
        .publish_role_version(PublishRegistryVersionRequest {
            actor_id: actor.clone(),
            command_id: CommandId::from_u128(0x4410_1005),
            request_id: RequestId::from_u128(0x4410_1006),
            authority_generation: auth,
            project_id: Some(proj),
            draft_id: created.draft.draft_id,
            expected_draft_revision: created.draft.revision,
            expected_content_hash: created.draft.content_hash,
            expected_previous_version: 0,
            author_principal_id: "user:cldb441".to_owned(),
            discovery_receipt_id: disc,
            evaluation_report_id: val1.report.evaluation_report_id,
            allow_permission_expansion: false,
        })
        .unwrap();

    // 1. Le catalogue de validation de workflow doit lire le document canonique unleash.role.v1 publie par le Studio.
    let entries = store
        .read_workflow_validation_registry_entries(proj)
        .unwrap();
    let entry = entries
        .iter()
        .find(|e| e.registry_version_id.as_str() == v1.version.registry_version_id)
        .expect("version publiee absente du catalogue");
    let catalog_doc =
        crate::workflow_validation_catalogue::read_registry_document_for_test(&store, entry);
    assert!(
        catalog_doc.is_ok(),
        "CLDB-441: un role publie par le Studio doit etre lisible comme document canonique unleash.role.v1, recu {catalog_doc:?}"
    );

    // 2. Sauver une v2 qui ajoute "fs.write" dans requested_capabilities (permissions d'enveloppe toujours vides).
    let canonical_v2 = json!({
        "schema_version": "unleash.role.v1",
        "role_id": "role.studio.dev",
        "version": 2,
        "name": "Dev Studio v2",
        "scope": {"kind": "project", "owner_id": proj.to_string()},
        "entry_skill": {"id": "skill.s1", "version": 1},
        "skills": [{"id": "skill.s1", "version": 1}],
        "contracts": [{"id": "contract.c1", "version": 1}],
        "requested_capabilities": ["fs.read", "fs.write"]
    })
    .to_string();
    let doc_v2 = package_role_bundle_document(
        "role.studio.dev",
        Some(&canonical_v2),
        &[],
        None,
        Some(disc),
    );
    let saved = store
        .save_role_draft(SaveRegistryDraftRequest {
            actor_id: actor.clone(),
            command_id: CommandId::from_u128(0x4410_1011),
            request_id: RequestId::from_u128(0x4410_1012),
            authority_generation: auth,
            project_id: Some(proj),
            draft_id: created.draft.draft_id,
            expected_revision: created.draft.revision,
            document: doc_v2,
        })
        .unwrap();
    let val2 = store
        .validate_role(ValidateRegistryDraftRequest {
            actor_id: actor.clone(),
            command_id: CommandId::from_u128(0x4410_1013),
            request_id: RequestId::from_u128(0x4410_1014),
            authority_generation: auth,
            project_id: Some(proj),
            draft_id: saved.draft.draft_id,
            expected_revision: saved.draft.revision,
        })
        .unwrap();
    let denied = store.publish_role_version(PublishRegistryVersionRequest {
        actor_id: actor.clone(),
        command_id: CommandId::from_u128(0x4410_1015),
        request_id: RequestId::from_u128(0x4410_1016),
        authority_generation: auth,
        project_id: Some(proj),
        draft_id: saved.draft.draft_id,
        expected_draft_revision: saved.draft.revision,
        expected_content_hash: saved.draft.content_hash,
        expected_previous_version: 1,
        author_principal_id: "user:cldb441".to_owned(),
        discovery_receipt_id: disc,
        evaluation_report_id: val2.report.evaluation_report_id,
        allow_permission_expansion: false,
    });
    assert!(
        matches!(
            denied,
            Err(StoreError::CapabilityDenied {
                reason: ReasonCode::PermissionExpansionDenied,
                ..
            })
        ),
        "CLDB-441: ajouter une capacite dans requested_capabilities sans mandat doit renvoyer PermissionExpansionDenied, recu {denied:?}"
    );

    // 3. Avec mandat explicite, publier v2 puis verifier que get_version_diff rapporte l'ajout de fs.write et requested_capabilities.
    let v2 = store
        .publish_role_version(PublishRegistryVersionRequest {
            actor_id: actor,
            command_id: CommandId::from_u128(0x4410_1025),
            request_id: RequestId::from_u128(0x4410_1026),
            authority_generation: auth,
            project_id: Some(proj),
            draft_id: saved.draft.draft_id,
            expected_draft_revision: saved.draft.revision,
            expected_content_hash: saved.draft.content_hash,
            expected_previous_version: 1,
            author_principal_id: "user:cldb441".to_owned(),
            discovery_receipt_id: disc,
            evaluation_report_id: val2.report.evaluation_report_id,
            allow_permission_expansion: true,
        })
        .unwrap();
    let diff = store
        .get_version_diff(
            v1.version.registry_version_id,
            v2.version.registry_version_id,
        )
        .unwrap();
    assert!(
        diff.value.added_permissions.iter().any(|p| p == "fs.write"),
        "CLDB-441: la comparaison doit rapporter la capacite ajoutee fs.write dans added_permissions, recu {:?}",
        diff.value.added_permissions
    );
    assert!(
        diff.value
            .component_diffs
            .iter()
            .any(|c| c.component == "requested_capabilities" && !c.equal),
        "CLDB-441: la comparaison doit exposer le composant requested_capabilities modifie"
    );
    store.shutdown().unwrap();
}
