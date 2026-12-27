// SPDX-License-Identifier: Apache-2.0
#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing
)]

use std::sync::Arc;

use rusqlite::Connection;
use unleash_domain::IdGeneratorPort as _;

use super::*;
use crate::restore::{EmptyExecutorNeutralizer, RestoreBackupRequest, execute_restore_backup};
use crate::{StoreConfig, UnleashStore, WriteCriticality};

#[test]
fn cldb_392_validate_et_restore_refusent_db_sqlite_modifiee_apres_sauvegarde() {
    let src_dir = tempfile::tempdir().expect("src tempdir");
    let dst_dir = tempfile::tempdir().expect("dst tempdir");
    let ids = Arc::new(unleash_testkit::DeterministicIdGenerator::new(0xC1D8_0392));
    let mut cfg = StoreConfig::new(src_dir.path());
    cfg.id_generator = ids.clone();
    let store = UnleashStore::open(cfg.clone()).expect("open store");
    let auth = store.active_authority_generation().expect("auth");

    store
        .execute_in_writer_tx(WriteCriticality::Normal, |tx, _| {
            tx.execute(
                "INSERT INTO budget_accounts
                 (account_id, scope_type, scope_id, currency, limit_micros, spent_micros, reserved_micros, revision)
                 VALUES ('acct-392', 'global', 'global', 'USD', 100000, 0, 0, 1)",
                [],
            )?;
            Ok(())
        })
        .expect("seed budget");

    let bkp_dir = src_dir.path().join("backup-392");
    let _manifest = store
        .prepare_backup(PrepareBackupRequest {
            destination_dir: bkp_dir.clone(),
            retention_tier: BackupRetentionTier::Manual,
            coverage: "db_and_objects".to_owned(),
        })
        .expect("prepare backup");

    // Témoin nominal : la sauvegarde intacte est validée.
    assert!(
        validate_backup_dir(&bkp_dir, &cfg).is_ok(),
        "une sauvegarde intacte doit passer validate_backup_dir"
    );

    // Falsification hors d'Unleash de db.sqlite sans casser le schéma ni PRAGMA integrity_check.
    {
        let tamper = Connection::open(bkp_dir.join("db.sqlite")).expect("open backup db");
        tamper
            .execute(
                "UPDATE budget_accounts SET limit_micros = 999000000 WHERE account_id = 'acct-392'",
                [],
            )
            .expect("tamper budget");
    }

    let val_res = validate_backup_dir(&bkp_dir, &cfg);
    assert!(
        matches!(val_res, Err(StoreError::StorageCorrupt(_))),
        "validate_backup_dir doit refuser db.sqlite modifiee avec StorageCorrupt, recu: {val_res:?}"
    );

    let mut target_cfg = StoreConfig::new(dst_dir.path());
    target_cfg.id_generator = ids.clone();
    let restore_res = execute_restore_backup(
        &RestoreBackupRequest {
            backup_dir: bkp_dir,
            target_data_root: dst_dir.path().to_path_buf(),
            command_id: ids.new_command_id(),
            actor_id: "user:admin".to_owned(),
            command_digest: Sha256Digest::from_bytes(b"cldb-392-restore"),
            source_authority_generation: auth,
            source_db_unreadable: false,
            source_db_path: Some(cfg.db_path.clone()),
            source_artifacts_dir: Some(cfg.artifacts_dir.clone()),
            neutralizer: Arc::new(EmptyExecutorNeutralizer),
        },
        &target_cfg,
    );
    assert!(
        matches!(restore_res, Err(StoreError::StorageCorrupt(_))),
        "restore_backup doit refuser db.sqlite modifiee avec StorageCorrupt, recu: {restore_res:?}"
    );
}

#[test]
fn cldb_392_validate_verifie_taille_db_et_accepte_manifeste_ancien() {
    let src_dir = tempfile::tempdir().expect("src tempdir");
    let cfg = StoreConfig::new(src_dir.path());
    let store = UnleashStore::open(cfg.clone()).expect("open store");
    let bkp_dir = src_dir.path().join("backup-392-len");
    let _ = store
        .prepare_backup(PrepareBackupRequest {
            destination_dir: bkp_dir.clone(),
            retention_tier: BackupRetentionTier::Manual,
            coverage: "db_and_objects".to_owned(),
        })
        .expect("prepare backup");

    let manifest_path = bkp_dir.join("manifest.json");
    let raw = fs::read_to_string(&manifest_path).expect("read manifest");
    let mut json_val: serde_json::Value = serde_json::from_str(&raw).expect("parse manifest");
    assert!(
        json_val.get("db_sha256").is_some() && json_val.get("db_byte_length").is_some(),
        "manifest.json doit embarquer db_sha256 et db_byte_length"
    );

    // Taille falsifiée tout en gardant db_sha256 valide : doit échouer StorageCorrupt.
    let mut wrong_len = json_val.clone();
    wrong_len["db_byte_length"] = serde_json::json!(1u64);
    fs::write(
        &manifest_path,
        serde_json::to_vec_pretty(&wrong_len).expect("ser"),
    )
    .expect("write wrong_len");
    let err = validate_backup_dir(&bkp_dir, &cfg);
    assert!(
        matches!(err, Err(StoreError::StorageCorrupt(_))),
        "validate_backup_dir doit rejeter une taille db_byte_length divergente, recu: {err:?}"
    );

    // Ancien manifeste sans les deux champs optionnels : reste accepté pour rétrocompatibilité.
    let obj = json_val.as_object_mut().expect("manifest object");
    obj.remove("db_sha256");
    obj.remove("db_byte_length");
    fs::write(
        &manifest_path,
        serde_json::to_vec_pretty(&json_val).expect("ser"),
    )
    .expect("write legacy");
    assert!(
        validate_backup_dir(&bkp_dir, &cfg).is_ok(),
        "un ancien manifeste sans db_sha256 ni db_byte_length doit rester compatible"
    );
}
