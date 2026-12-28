// SPDX-License-Identifier: Apache-2.0
#![allow(clippy::too_many_lines, clippy::similar_names)]
#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing
)]

use std::sync::Arc;

use unleash_domain::IdGeneratorPort as _;

use super::*;
use crate::{
    BackupRetentionTier, PrepareBackupRequest, PrepareObjectDeletionRequest, PrepareObjectRequest,
    PublishObjectReferenceRequest, StoreConfig, UnleashStore,
};

fn publish_blob(store: &UnleashStore, owner_id: &str, bytes: &[u8]) -> (Sha256Digest, i64) {
    let hash = Sha256Digest::from_bytes(bytes);
    let h = store
        .prepare_object(PrepareObjectRequest {
            object_hash: hash,
            byte_length: u64::try_from(bytes.len()).expect("len"),
            media_type: "application/octet-stream".to_owned(),
            owner_kind: "temp".to_owned(),
            owner_id: owner_id.to_owned(),
        })
        .expect("prepare object");
    store
        .write_prepared_object_bytes(&h, bytes)
        .expect("write object");
    store
        .publish_object_reference(PublishObjectReferenceRequest {
            pin_id: h.pin_id,
            object_hash: hash,
            object_generation: h.object_generation,
            owner_kind: "temp".to_owned(),
            owner_id: owner_id.to_owned(),
            source_field: "blob".to_owned(),
        })
        .expect("publish ref");
    (hash, h.object_generation)
}

#[test]
fn cldb_400_restore_ne_detruit_pas_objet_recree_a_generation_superieure() {
    let src_dir = tempfile::tempdir().expect("src tempdir");
    let dst_dir = tempfile::tempdir().expect("dst tempdir");
    let ids = Arc::new(unleash_testkit::DeterministicIdGenerator::new(0xC1D8_0400));
    let mut src_cfg = StoreConfig::new(src_dir.path());
    src_cfg.id_generator = ids.clone();
    let store = UnleashStore::open(src_cfg.clone()).expect("open store");
    let auth = store.active_authority_generation().expect("auth");

    // 1) Objet A publié (génération 1), purgé complètement, puis recréé à l'identique (génération 2).
    let recreated_bytes = b"document-recree-identique-cldb-400";
    let (hash_a, gen_a1) = publish_blob(&store, "doc-a-1", recreated_bytes);
    store
        .tombstone_object_references(hash_a, "purge gen 1")
        .expect("tombstone a1");
    let del_a1 = store
        .prepare_object_deletion(PrepareObjectDeletionRequest {
            object_hash: hash_a,
            expected_generation: gen_a1,
            reason: "purge gen 1".to_owned(),
            decision_receipt_id: None,
        })
        .expect("prepare del a1");
    store
        .execute_and_finalize_object_deletion(&del_a1)
        .expect("finalize del a1");

    let (hash_a2, gen_a2) = publish_blob(&store, "doc-a-2", recreated_bytes);
    assert_eq!(hash_a, hash_a2);
    assert!(
        gen_a2 > gen_a1,
        "la recreation doit incrementer object_generation"
    );

    // 2) Témoin B : publié avant sauvegarde, puis supprimé APRÈS sauvegarde (jamais recréé).
    let deleted_bytes = b"document-supprime-definitivement-cldb-400";
    let (hash_b, gen_b1) = publish_blob(&store, "doc-b-1", deleted_bytes);

    let bkp_dir = src_dir.path().join("backup-400");
    let _ = store
        .prepare_backup(PrepareBackupRequest {
            destination_dir: bkp_dir.clone(),
            retention_tier: BackupRetentionTier::Manual,
            coverage: "db_and_objects".to_owned(),
        })
        .expect("prepare backup");

    // Suppression post-sauvegarde du témoin B.
    store
        .tombstone_object_references(hash_b, "purge post-backup")
        .expect("tombstone b");
    let del_b = store
        .prepare_object_deletion(PrepareObjectDeletionRequest {
            object_hash: hash_b,
            expected_generation: gen_b1,
            reason: "purge post-backup".to_owned(),
            decision_receipt_id: None,
        })
        .expect("prepare del b");
    store
        .execute_and_finalize_object_deletion(&del_b)
        .expect("finalize del b");

    let mut dst_cfg = StoreConfig::new(dst_dir.path());
    dst_cfg.id_generator = ids.clone();
    let _ = execute_restore_backup(
        &RestoreBackupRequest {
            backup_dir: bkp_dir,
            target_data_root: dst_dir.path().to_path_buf(),
            command_id: ids.new_command_id(),
            actor_id: "user:admin".to_owned(),
            command_digest: Sha256Digest::from_bytes(b"cldb-400-restore"),
            source_authority_generation: auth,
            source_db_unreadable: false,
            source_db_path: Some(src_cfg.db_path.clone()),
            source_artifacts_dir: Some(src_cfg.artifacts_dir.clone()),
            neutralizer: Arc::new(EmptyExecutorNeutralizer),
        },
        &dst_cfg,
    )
    .expect("restore backup");

    let restored = UnleashStore::open(dst_cfg).expect("open restored");

    // L'objet A recréé (génération 2 > génération supprimée 1) doit rester vivant, lisible et référencé.
    let read_a = restored.read_verified_object_bytes(hash_a);
    assert_eq!(
        read_a.expect("l'objet recree en generation 2 doit rester lisible apres restauration"),
        recreated_bytes
    );
    let (ref_a2_state, rec_b_state): (String, String) = restored
        .read_snapshot(|conn, _| {
            let ref_a2: String = conn.query_row(
                "SELECT state FROM object_references WHERE object_hash = ?1 AND owner_id = 'doc-a-2'",
                [hash_a.as_prefixed_str()],
                |r| r.get(0),
            )?;
            let rec_b: String = conn.query_row(
                "SELECT state FROM object_records WHERE object_hash = ?1",
                [hash_b.as_prefixed_str()],
                |r| r.get(0),
            )?;
            Ok((ref_a2, rec_b))
        })
        .expect("read restored states");
    assert_eq!(
        ref_a2_state, "live",
        "la reference de la generation 2 recreee ne doit pas etre tombstonee"
    );

    // Témoin : l'objet B supprimé en génération 1 après la sauvegarde doit rester tombstoné.
    assert_eq!(
        rec_b_state, "tombstone",
        "temoin: l'enregistrement d'objet supprime a meme generation doit etre tombstone"
    );
    let read_b = restored.read_verified_object_bytes(hash_b);
    assert!(
        matches!(read_b, Err(StoreError::EvidenceUnavailable(_))),
        "temoin: l'objet supprime apres sauvegarde sans recreation doit rester tombstone, recu: {read_b:?}"
    );
}
