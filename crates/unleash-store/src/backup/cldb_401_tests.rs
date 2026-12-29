// SPDX-License-Identifier: Apache-2.0
#![allow(clippy::too_many_lines, clippy::similar_names)]
#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing
)]

use std::os::unix::fs::PermissionsExt as _;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use unleash_domain::{DaemonInstanceId, IdGeneratorPort as _};

use super::*;
use crate::store::ScheduledBackupDeferralReason;
use crate::{
    PrepareObjectDeletionRequest, PrepareObjectRequest, PublishObjectReferenceRequest, StoreConfig,
    UnleashStore,
};

struct FailOnceC11a {
    armed: AtomicBool,
}

impl CutpointObserver for FailOnceC11a {
    fn hit(&self, point: StoreCutpoint) -> Result<(), StoreError> {
        if point == StoreCutpoint::C11aAfterBackupBarrier
            && self.armed.swap(false, Ordering::SeqCst)
        {
            return Err(StoreError::CutpointInjected {
                cutpoint: "C11a".to_owned(),
                message: "crash simule apres barriere".to_owned(),
            });
        }
        Ok(())
    }
}

#[test]
fn cldb_401_erreur_sauvegarde_libere_barriere_et_debloque_planification_et_objets() {
    let dir = tempfile::tempdir().expect("tempdir");
    let clock = Arc::new(unleash_testkit::ManualClock::default());
    let mut cfg = StoreConfig::new(dir.path());
    cfg.clock = clock.clone();
    let store = UnleashStore::open(cfg).expect("open store");
    clock.advance(Duration::from_secs(25 * 3600));

    // Prépare un objet sans référence active prêt à être supprimé.
    let bytes = b"objet-nettoyable-cldb-401";
    let hash = Sha256Digest::from_bytes(bytes);
    let h = store
        .prepare_object(PrepareObjectRequest {
            object_hash: hash,
            byte_length: u64::try_from(bytes.len()).expect("len"),
            media_type: "application/octet-stream".to_owned(),
            owner_kind: "temp".to_owned(),
            owner_id: "obj-401".to_owned(),
        })
        .expect("prepare obj");
    store
        .write_prepared_object_bytes(&h, bytes)
        .expect("write obj");
    store
        .publish_object_reference(PublishObjectReferenceRequest {
            pin_id: h.pin_id,
            object_hash: hash,
            object_generation: h.object_generation,
            owner_kind: "temp".to_owned(),
            owner_id: "obj-401".to_owned(),
            source_field: "blob".to_owned(),
        })
        .expect("publish ref");
    store
        .tombstone_object_references(hash, "nettoyage cldb-401")
        .expect("tombstone ref");

    // Rend le parent cible non inscriptible pour provoquer une erreur réelle après pose de barrière.
    let ro_parent = dir.path().join("ro-backups");
    fs::create_dir_all(&ro_parent).expect("create ro_parent");
    fs::set_permissions(&ro_parent, fs::Permissions::from_mode(0o500)).expect("chmod 0500");

    let fail_res = store.prepare_backup(PrepareBackupRequest {
        destination_dir: ro_parent.join("bkp-fail"),
        retention_tier: BackupRetentionTier::Daily,
        coverage: "db_and_objects".to_owned(),
    });
    fs::set_permissions(&ro_parent, fs::Permissions::from_mode(0o700)).expect("restore chmod 0700");
    assert!(
        fail_res.is_err(),
        "la sauvegarde vers un dossier non inscriptible doit echouer"
    );

    // Une fois la panne passagère résolue, la barrière doit être levée :
    // 1) les sauvegardes planifiées ne doivent plus être différées sur ActiveRestoreBarrier ;
    let plan = store.evaluate_scheduled_backup_plan().expect("plan");
    assert_eq!(plan.due_tier, Some(BackupRetentionTier::Daily));
    assert_eq!(
        plan.deferral, None,
        "apres echec d'ecriture de sauvegarde, les sauvegardes planifiees ne doivent pas rester bloquees sur ActiveRestoreBarrier"
    );

    // 2) la suppression d'objet ne doit plus être bloquée par un pin backup_barrier orphelin ;
    let del_handle = store
        .prepare_object_deletion(PrepareObjectDeletionRequest {
            object_hash: hash,
            expected_generation: h.object_generation,
            reason: "nettoyage apres echec backup".to_owned(),
            decision_receipt_id: None,
        })
        .expect("la suppression d'objet ne doit pas rester bloquee apres echec d'une sauvegarde");
    store
        .execute_and_finalize_object_deletion(&del_handle)
        .expect("finalize object deletion");

    // 3) la sauvegarde suivante réussit normalement.
    let ok_res = store.prepare_backup(PrepareBackupRequest {
        destination_dir: ro_parent.join("bkp-ok"),
        retention_tier: BackupRetentionTier::Daily,
        coverage: "db_and_objects".to_owned(),
    });
    assert!(
        ok_res.is_ok(),
        "une sauvegarde ulterieure doit reussir apres retablissement des droits: {ok_res:?}"
    );
}

#[test]
fn cldb_401_reprise_demarrage_abandonne_sauvegarde_interrompue() {
    let dir = tempfile::tempdir().expect("tempdir");
    let clock = Arc::new(unleash_testkit::ManualClock::default());
    let ids = Arc::new(unleash_testkit::DeterministicIdGenerator::new(0xC1D8_0401));
    let mut cfg = StoreConfig::new(dir.path());
    cfg.clock = clock.clone();
    cfg.id_generator = ids.clone();
    cfg.cutpoints = Arc::new(FailOnceC11a {
        armed: AtomicBool::new(true),
    });
    let store = UnleashStore::open(cfg).expect("open store");
    clock.advance(Duration::from_secs(25 * 3600));

    // Simule un arrêt brutal du daemon juste après la pose de la barrière (C11a).
    let crash_err = store
        .prepare_backup(PrepareBackupRequest {
            destination_dir: dir.path().join("bkp-crash"),
            retention_tier: BackupRetentionTier::Daily,
            coverage: "db_and_objects".to_owned(),
        })
        .expect_err("crash C11a attendu");
    assert!(matches!(crash_err, StoreError::CutpointInjected { .. }));

    // Avant reprise daemon, la barrière est bien tenue (comportement C11 attendu).
    let before = store.evaluate_scheduled_backup_plan().expect("plan before");
    assert_eq!(before.due_tier, Some(BackupRetentionTier::Daily));
    assert_eq!(
        before.deferral,
        Some(ScheduledBackupDeferralReason::ActiveRestoreBarrier)
    );

    // Au redémarrage, la reprise d'autorité du daemon abandonne le travail interrompu.
    let (_, prev_mode, started) = store
        .enter_daemon_recovery("boot-401", DaemonInstanceId::from_uuid(ids.new_uuid()))
        .expect("enter recovery");
    let _ = store
        .finish_daemon_recovery(prev_mode, started.event_id, Vec::new())
        .expect("finish recovery");

    let after = store.evaluate_scheduled_backup_plan().expect("plan after");
    assert_eq!(
        after.deferral, None,
        "au demarrage apres crash, la reprise doit abandonner le job interrompu et lever ActiveRestoreBarrier"
    );

    // Couvre aussi un crash pendant RequestBackup (state=executing) et en phase verifying.
    store
        .register_principal("p-401", "user", "user:admin")
        .expect("principal");
    let auth_s = store
        .active_authority_generation()
        .expect("auth")
        .to_string();
    let bkp_exec = BackupId::from_uuid(ids.new_uuid()).to_string();
    let bkp_ver = BackupId::from_uuid(ids.new_uuid()).to_string();
    let (rcpt_id, act_id, disp_id, pin1, pin2) = (
        ids.new_uuid().to_string(),
        ids.new_uuid().to_string(),
        ids.new_uuid().to_string(),
        ids.new_uuid().to_string(),
        ids.new_uuid().to_string(),
    );
    let dig = Sha256Digest::from_bytes(b"cldb-401-exec-ver").as_prefixed_str();
    let (be_c, bv_c) = (bkp_exec.clone(), bkp_ver.clone());
    store
        .execute_in_writer_tx(crate::WriteCriticality::Normal, move |tx, now| {
            let t = now.as_i64();
            tx.execute(
                "INSERT INTO command_receipts(actor_id, command_id, authority_generation, receipt_id, request_id, command_type, command_digest, aggregate_id, state, response_state, response_retained_until_ms, committed_at_ms)
                 VALUES ('user:admin', 'cmd-401-e', ?1, ?2, 'req-401-e', 'RequestBackup', ?3, ?4, 'accepted', 'tombstone', ?5, ?6)",
                rusqlite::params![auth_s, rcpt_id, dig, bkp_exec, t + 86_400_000, t],
            )?;
            tx.execute(
                "INSERT INTO actions(action_id, origin_kind, control_principal_id, action_type, payload_hash, policy_revision, authority_generation, daemon_epoch, fence, state, reconcile_strategy, revision, created_at_ms, updated_at_ms)
                 VALUES (?1, 'control_plane', 'p-401', 'RequestBackup', ?2, 0, ?3, 0, 0, 'in_flight', 'manual_reconciliation', 1, ?4, ?4)",
                rusqlite::params![act_id, dig, auth_s, t],
            )?;
            tx.execute(
                "INSERT INTO action_dispatches(dispatch_id, action_id, ordinal, adapter_id, request_hash, started_at_ms, transport_state)
                 VALUES (?1, ?2, 1, 'backup', ?3, ?4, 'dispatched')",
                rusqlite::params![disp_id, act_id, dig, t],
            )?;
            tx.execute(
                "INSERT INTO object_pins(pin_id, pin_kind, object_hash, object_generation, owner_kind, owner_id, authority_generation, state, created_at_ms, released_at_ms)
                 VALUES (?1, 'backup_barrier', NULL, NULL, 'backup_job', ?2, ?3, 'held', ?4, NULL)",
                rusqlite::params![pin1, bkp_exec, auth_s, t],
            )?;
            tx.execute(
                "INSERT INTO backup_jobs(backup_id, source_authority_generation, destination_path, coverage, retention_tier, state, revision, created_at_ms)
                 VALUES (?1, ?2, '/tmp/b401e', 'db_and_objects', 'manual', 'copying', 1, ?3)",
                rusqlite::params![bkp_exec, auth_s, t],
            )?;
            tx.execute(
                "INSERT INTO backup_requests(backup_id, receipt_id, action_id, actor_id, principal_id, authority_generation, daemon_epoch, scope_revision, policy_revision, destination_path, payload_digest, state, revision, dispatch_id, barrier_pin_id, created_at_ms)
                 VALUES (?1, ?2, ?3, 'user:admin', 'p-401', ?4, 0, 0, 0, '/tmp/b401e', ?5, 'executing', 2, ?6, ?7, ?8)",
                rusqlite::params![bkp_exec, rcpt_id, act_id, auth_s, dig, disp_id, pin1, t],
            )?;
            tx.execute(
                "INSERT INTO object_pins(pin_id, pin_kind, object_hash, object_generation, owner_kind, owner_id, authority_generation, state, created_at_ms, released_at_ms)
                 VALUES (?1, 'backup_barrier', NULL, NULL, 'backup_job', ?2, ?3, 'held', ?4, NULL)",
                rusqlite::params![pin2, bkp_ver, auth_s, t],
            )?;
            tx.execute(
                "INSERT INTO backup_jobs(backup_id, source_authority_generation, destination_path, coverage, retention_tier, state, revision, created_at_ms)
                 VALUES (?1, ?2, '/tmp/b401v', 'db_and_objects', 'manual', 'verifying', 1, ?3)",
                rusqlite::params![bkp_ver, auth_s, t],
            )?;
            Ok(())
        })
        .expect("seed interrupted executing + verifying");
    let (_, pm2, st2) = store
        .enter_daemon_recovery("boot-401-2", DaemonInstanceId::from_uuid(ids.new_uuid()))
        .expect("enter recovery 2");
    let _ = store
        .finish_daemon_recovery(pm2, st2.event_id, Vec::new())
        .expect("finish recovery 2");
    let after2 = store
        .evaluate_scheduled_backup_plan()
        .expect("plan after 2");
    assert_eq!(
        after2.deferral, None,
        "CLDB-401: reprise demarrage doit aussi abandonner executing et verifying"
    );
    let (st_exec, st_req, st_ver): (String, String, String) = store
        .read_snapshot(move |c, _| {
            Ok((
                c.query_row(
                    "SELECT state FROM backup_jobs WHERE backup_id = ?1",
                    [&be_c],
                    |r| r.get(0),
                )?,
                c.query_row(
                    "SELECT state FROM backup_requests WHERE backup_id = ?1",
                    [&be_c],
                    |r| r.get(0),
                )?,
                c.query_row(
                    "SELECT state FROM backup_jobs WHERE backup_id = ?1",
                    [&bv_c],
                    |r| r.get(0),
                )?,
            ))
        })
        .expect("read states");
    assert_eq!(st_exec, "aborted");
    assert_eq!(st_req, "blocked");
    assert_eq!(st_ver, "aborted");
}
