// SPDX-License-Identifier: Apache-2.0
#![allow(clippy::too_many_lines)]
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
    BackupRetentionTier, PrepareBackupRequest, StoreConfig, SubjectKind, SubjectStatus,
    UnleashStore, WriteCriticality,
};

#[test]
fn cldb_393_restore_conserve_suspension_post_backup_et_plafond_abaisse() {
    let src_dir = tempfile::tempdir().expect("src tempdir");
    let dst_dir = tempfile::tempdir().expect("dst tempdir");
    let ids = Arc::new(unleash_testkit::DeterministicIdGenerator::new(0xC1D8_0393));
    let mut src_cfg = StoreConfig::new(src_dir.path());
    src_cfg.id_generator = ids.clone();
    let store = UnleashStore::open(src_cfg.clone()).expect("open store");
    let auth = store.active_authority_generation().expect("auth");

    // État avant sauvegarde : plafond 500M (sera abaissé à 5M), plafond 100M (sera relevé à 250M),
    // et un agent déjà suspendu qui sera repris après la sauvegarde.
    store
        .execute_in_writer_tx(WriteCriticality::Normal, |tx, now| {
            tx.execute(
                "INSERT INTO budget_accounts
                 (account_id, scope_type, scope_id, currency, limit_micros, spent_micros, reserved_micros, revision)
                 VALUES
                 ('acct-down', 'global', 'global', 'USD', 500000000, 0, 0, 1),
                 ('acct-up', 'project', 'proj-393', 'USD', 100000000, 0, 0, 1)",
                [],
            )?;
            tx.execute(
                "INSERT INTO subject_suspensions
                 (suspension_id, subject_kind, subject_id, scope_kind, scope_id, status, reason,
                  guard_propagation_state, acted_by_actor, revision, created_at_ms, updated_at_ms)
                 VALUES ('susp-pre-1', 'agent', 'agent-resumed', 'global', 'global', 'suspended',
                         'incident initial', 'local_only', 'user:admin', 1, ?1, ?1)",
                [now.as_i64()],
            )?;
            Ok(())
        })
        .expect("seed pre-backup");

    let bkp_dir = src_dir.path().join("backup-393");
    let _ = store
        .prepare_backup(PrepareBackupRequest {
            destination_dir: bkp_dir.clone(),
            retention_tier: BackupRetentionTier::Manual,
            coverage: "db_and_objects".to_owned(),
        })
        .expect("prepare backup");

    // Décisions prises APRÈS la sauvegarde :
    // 1) suspension de agent-susp, 2) révocation de agent-rev (témoin),
    // 3) levée de suspension de agent-resumed, 4) baisse de acct-down à 5M, 5) hausse de acct-up à 250M.
    store
        .execute_in_writer_tx(WriteCriticality::Normal, |tx, now| {
            tx.execute(
                "INSERT INTO subject_suspensions
                 (suspension_id, subject_kind, subject_id, scope_kind, scope_id, status, reason,
                  guard_propagation_state, acted_by_actor, revision, created_at_ms, updated_at_ms)
                 VALUES
                 ('susp-post-1', 'agent', 'agent-susp', 'global', 'global', 'suspended',
                  'suspension post-backup', 'local_only', 'user:admin', 1, ?1, ?1),
                 ('susp-post-2', 'agent', 'agent-rev', 'global', 'global', 'revoked',
                  'revocation post-backup', 'local_only', 'user:admin', 1, ?1, ?1)",
                [now.as_i64()],
            )?;
            tx.execute(
                "UPDATE subject_suspensions
                 SET status = 'active', reason = 'suspension levee', revision = 2, updated_at_ms = ?1
                 WHERE suspension_id = 'susp-pre-1'",
                [now.as_i64()],
            )?;
            tx.execute(
                "UPDATE budget_accounts SET limit_micros = 5000000, revision = 2 WHERE account_id = 'acct-down'",
                [],
            )?;
            tx.execute(
                "UPDATE budget_accounts SET limit_micros = 250000000, revision = 2 WHERE account_id = 'acct-up'",
                [],
            )?;
            Ok(())
        })
        .expect("post-backup decisions");

    let mut dst_cfg = StoreConfig::new(dst_dir.path());
    dst_cfg.id_generator = ids.clone();
    let result = execute_restore_backup(
        &RestoreBackupRequest {
            backup_dir: bkp_dir,
            target_data_root: dst_dir.path().to_path_buf(),
            command_id: ids.new_command_id(),
            actor_id: "user:admin".to_owned(),
            command_digest: Sha256Digest::from_bytes(b"cldb-393-restore"),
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
    let capsule: RestoreCapsule = serde_json::from_slice(
        &restored
            .read_verified_object_bytes(result.capsule_object_hash)
            .expect("read capsule"),
    )
    .expect("parse capsule");

    let susp_row = restored
        .get_subject_suspension(SubjectKind::Agent, "agent-susp", "global", "global")
        .expect("query susp");
    assert_eq!(
        susp_row.map(|r| r.status),
        Some(SubjectStatus::Suspended),
        "la suspension post-sauvegarde doit etre reportee avec son statut reel 'suspended'"
    );

    let rev_row = restored
        .get_subject_suspension(SubjectKind::Agent, "agent-rev", "global", "global")
        .expect("query rev");
    assert_eq!(
        rev_row.map(|r| r.status),
        Some(SubjectStatus::Revoked),
        "temoin: la revocation post-sauvegarde doit rester 'revoked'"
    );

    let resumed_row = restored
        .get_subject_suspension(SubjectKind::Agent, "agent-resumed", "global", "global")
        .expect("query resumed");
    assert_eq!(
        resumed_row.map(|r| r.status),
        Some(SubjectStatus::Active),
        "une suspension levee apres la sauvegarde ne doit pas reapparaitre"
    );

    let (down_limit, up_limit): (i64, i64) = restored
        .read_snapshot(|conn, _| {
            let d: i64 = conn.query_row(
                "SELECT limit_micros FROM budget_accounts WHERE account_id = 'acct-down'",
                [],
                |r| r.get(0),
            )?;
            let u: i64 = conn.query_row(
                "SELECT limit_micros FROM budget_accounts WHERE account_id = 'acct-up'",
                [],
                |r| r.get(0),
            )?;
            Ok((d, u))
        })
        .expect("read budgets");
    assert_eq!(
        down_limit, 5_000_000,
        "le plafond abaisse apres la sauvegarde (5000000) ne doit pas remonter a l'ancien (500000000)"
    );
    assert_eq!(
        up_limit, 250_000_000,
        "temoin: un plafond releve apres la sauvegarde doit etre conserve"
    );

    assert!(
        capsule.tombstones.iter().any(|t| {
            t.kind == CapsuleTombstoneKind::SubjectRevocation
                && t.entity_id == "agent:agent-susp"
                && t.status == "suspended"
        }),
        "la capsule doit consigner la suspension reportee avec status='suspended'"
    );
}
