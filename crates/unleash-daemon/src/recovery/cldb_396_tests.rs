// SPDX-License-Identifier: Apache-2.0
#![allow(clippy::too_many_lines)]
#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing
)]

use std::sync::Arc;

use rusqlite::params;
use serde_json::{Value, json};
use unleash_domain::{ActorId, IdGeneratorPort as _, RequestId, Sha256Digest};
use unleash_store::{
    BackupRetentionTier, EmptyExecutorNeutralizer, PrepareBackupRequest, RestoreBackupRequest,
    StoreConfig, UnleashStore, WriteCriticality, registry_studio::ChangeVersionStateRequest,
};

#[test]
fn cldb_396_restore_reapplique_revocations_registre_et_politiques_modele() {
    let src_dir = tempfile::tempdir().expect("src tempdir");
    let dst_dir = tempfile::tempdir().expect("dst tempdir");
    let ids = Arc::new(unleash_testkit::DeterministicIdGenerator::new(0xC1D8_0396));
    let mut src_cfg = StoreConfig::new(src_dir.path());
    src_cfg.id_generator = ids.clone();
    let store = UnleashStore::open(src_cfg.clone()).expect("open src store");
    store
        .register_principal("p-admin", "user", "user:admin")
        .expect("register principal");
    let auth = store.active_authority_generation().expect("auth");
    let admin = ActorId::new("user:admin").expect("actor");

    let role_ver = "role:global:global:relecteur@1";
    let skill_ver = "skill:global:global:analyse@1";
    let witness_role_ver = "role:global:global:temoin@1";
    let content_hash = Sha256Digest::from_bytes(b"cldb-396-registry").as_prefixed_str();
    let policy_digest_a = Sha256Digest::from_bytes(b"cldb-396-policy-a").as_prefixed_str();
    let policy_digest_b = Sha256Digest::from_bytes(b"cldb-396-policy-b").as_prefixed_str();
    let pub_rcpt_id = ids.new_uuid().to_string();
    let rev_rcpt_id = ids.new_uuid().to_string();

    let initial_history = json!([
        {
            "kind": "published",
            "document": {
                "policy_id": "policy-396",
                "version": 1,
                "allowed_profiles": [],
                "allowed_capabilities": [],
                "fallback_profiles": [],
                "limits": {
                    "max_llm_calls": 10,
                    "max_output_tokens": 1000,
                    "max_cost_microusd": 1000,
                    "max_duration_seconds": 60
                },
                "principal_id": "user:admin",
                "command_receipt_id": pub_rcpt_id
            },
            "digest": policy_digest_a
        },
        {
            "kind": "published",
            "document": {
                "policy_id": "policy-396-ok",
                "version": 1,
                "allowed_profiles": [],
                "allowed_capabilities": [],
                "fallback_profiles": [],
                "limits": {
                    "max_llm_calls": 10,
                    "max_output_tokens": 1000,
                    "max_cost_microusd": 1000,
                    "max_duration_seconds": 60
                },
                "principal_id": "user:admin",
                "command_receipt_id": pub_rcpt_id
            },
            "digest": policy_digest_b
        }
    ]);

    store
        .execute_in_writer_tx(WriteCriticality::Critical, {
            let content_hash = content_hash.clone();
            let hist = initial_history.to_string();
            let auth_s = auth.to_string();
            move |tx, now| {
                let ts = now.as_i64();
                tx.execute(
                    "INSERT INTO discovery_receipts (discovery_receipt_id, authority_generation, decision, content_hash, created_at_ms)
                     VALUES ('00000000-0000-0000-0000-000000000396', ?1, 'approved', ?2, ?3)",
                    params![auth_s, content_hash, ts],
                )?;
                tx.execute(
                    "INSERT INTO evaluation_reports (evaluation_report_id, subject_kind, subject_id, required_checks, judge_policy, result, content_hash, created_at_ms)
                     VALUES ('00000000-0000-0000-0000-000000001396', 'role', 'relecteur', '[]', 'default', 'passed', ?1, ?2)",
                    params![content_hash, ts],
                )?;
                for (kind, entry_id, ver_id) in [
                    ("role", "relecteur", role_ver),
                    ("skill", "analyse", skill_ver),
                    ("role", "temoin", witness_role_ver),
                ] {
                    tx.execute(
                        "INSERT INTO registry_entries (entry_kind, scope_kind, scope_owner_key, entry_id, state, revision)
                         VALUES (?1, 'global', 'global', ?2, 'active', 1)",
                        params![kind, entry_id],
                    )?;
                    tx.execute(
                        "INSERT INTO registry_versions
                         (registry_version_id, entry_kind, scope_kind, scope_owner_key, entry_id, version, schema_version, content_hash, publication_state, author_principal_id, discovery_receipt_id, evaluation_report_id, published_at_ms)
                         VALUES (?1, ?2, 'global', 'global', ?3, 1, 1, ?4, 'published', 'p-admin', '00000000-0000-0000-0000-000000000396', '00000000-0000-0000-0000-000000001396', ?5)",
                        params![ver_id, kind, entry_id, content_hash, ts],
                    )?;
                }
                let default_retention =
                    serde_json::to_string(&unleash_store::RetentionPolicySettings::default())
                        .expect("serialize default retention policy");
                tx.execute(
                    "INSERT INTO settings (scope_kind, scope_id, revision, execution_pool_json, retention_policy_json, updated_at_ms, updated_by_actor, model_policy_history_json)
                     VALUES ('user', 'default', 1, '{}', ?3, ?2, 'user:admin', ?1)
                     ON CONFLICT(scope_kind, scope_id) DO UPDATE SET
                       model_policy_history_json = excluded.model_policy_history_json,
                       retention_policy_json = excluded.retention_policy_json,
                       revision = settings.revision + 1,
                       updated_at_ms = excluded.updated_at_ms",
                    params![hist, ts, default_retention],
                )?;
                Ok(())
            }
        })
        .expect("seed registry & model policy");

    // Sauvegarde prise AVANT les révocations.
    let bkp_dir = src_dir.path().join("bkp-396");
    let _ = store
        .prepare_backup(PrepareBackupRequest {
            destination_dir: bkp_dir.clone(),
            retention_tier: BackupRetentionTier::Manual,
            coverage: "db_and_objects".to_owned(),
        })
        .expect("prepare backup");

    // Révocations post-sauvegarde : rôle, compétence et politique de modèle.
    let _ = store
        .revoke_role_version(ChangeVersionStateRequest {
            actor_id: admin.clone(),
            command_id: ids.new_command_id(),
            request_id: RequestId::from_uuid(ids.new_uuid()),
            authority_generation: auth,
            project_id: None,
            registry_version_id: role_ver.to_owned(),
            reason: "rôle compromis cldb-396".to_owned(),
        })
        .expect("revoke role");
    let _ = store
        .revoke_skill_version(ChangeVersionStateRequest {
            actor_id: admin,
            command_id: ids.new_command_id(),
            request_id: RequestId::from_uuid(ids.new_uuid()),
            authority_generation: auth,
            project_id: None,
            registry_version_id: skill_ver.to_owned(),
            reason: "skill compromis cldb-396".to_owned(),
        })
        .expect("revoke skill");

    let mut revoked_history = initial_history.as_array().expect("arr").clone();
    revoked_history.push(json!({
        "kind": "revoked",
        "policy_id": "policy-396",
        "version": 1,
        "revocation": {
            "principal_id": "user:admin",
            "command_receipt_id": rev_rcpt_id
        }
    }));
    store
        .execute_in_writer_tx(WriteCriticality::Critical, {
            let hist = Value::Array(revoked_history).to_string();
            move |tx, now| {
                tx.execute(
                    "UPDATE settings SET model_policy_history_json = ?1, revision = revision + 1, updated_at_ms = ?2
                     WHERE scope_kind = 'user' AND scope_id = 'default'",
                    params![hist, now.as_i64()],
                )?;
                Ok(())
            }
        })
        .expect("revoke model policy");

    let mut dst_cfg = StoreConfig::new(dst_dir.path());
    dst_cfg.id_generator = ids.clone();
    let activation = UnleashStore::restore_backup(
        RestoreBackupRequest {
            backup_dir: bkp_dir,
            target_data_root: dst_dir.path().to_path_buf(),
            command_id: ids.new_command_id(),
            actor_id: "user:admin".to_owned(),
            command_digest: Sha256Digest::from_bytes(b"cldb-396-restore"),
            source_authority_generation: auth,
            source_db_unreadable: false,
            source_db_path: Some(src_cfg.db_path.clone()),
            source_artifacts_dir: Some(src_cfg.artifacts_dir.clone()),
            neutralizer: Arc::new(EmptyExecutorNeutralizer),
        },
        dst_cfg.clone(),
    )
    .expect("restore backup");

    let restored = UnleashStore::open(dst_cfg).expect("open restored");
    let (restored_role, restored_skill, restored_witness, restored_hist): (
        String,
        String,
        String,
        String,
    ) = restored
        .read_snapshot(|conn, _| {
            let r1: String = conn.query_row(
                "SELECT publication_state FROM registry_versions WHERE registry_version_id = ?1",
                [role_ver],
                |r| r.get(0),
            )?;
            let r2: String = conn.query_row(
                "SELECT publication_state FROM registry_versions WHERE registry_version_id = ?1",
                [skill_ver],
                |r| r.get(0),
            )?;
            let rw: String = conn.query_row(
                "SELECT publication_state FROM registry_versions WHERE registry_version_id = ?1",
                [witness_role_ver],
                |r| r.get(0),
            )?;
            let h: String = conn.query_row(
                "SELECT model_policy_history_json FROM settings WHERE scope_kind = 'user' AND scope_id = 'default'",
                [],
                |r| r.get(0),
            )?;
            Ok((r1, r2, rw, h))
        })
        .expect("read restored");

    assert_eq!(
        restored_role, "revoked",
        "la version de rôle révoquée après sauvegarde doit rester révoquée après restauration"
    );
    assert_eq!(
        restored_skill, "revoked",
        "la version de compétence révoquée après sauvegarde doit rester révoquée après restauration"
    );
    assert_eq!(
        restored_witness, "published",
        "témoin : la version de rôle non révoquée doit rester publiée"
    );

    let facts: Vec<Value> = serde_json::from_str(&restored_hist).expect("parse restored history");
    let has_revoked_a = facts.iter().any(|f| {
        f.get("kind").and_then(Value::as_str) == Some("revoked")
            && f.get("policy_id").and_then(Value::as_str) == Some("policy-396")
            && f.get("version").and_then(Value::as_u64) == Some(1)
    });
    let has_revoked_b = facts.iter().any(|f| {
        f.get("kind").and_then(Value::as_str) == Some("revoked")
            && f.get("policy_id").and_then(Value::as_str) == Some("policy-396-ok")
    });
    assert!(
        has_revoked_a,
        "la révocation de politique de modèle policy-396@1 doit être réappliquée après restauration"
    );
    assert!(
        !has_revoked_b,
        "témoin : la politique non révoquée policy-396-ok ne doit pas être révoquée"
    );
    let capsule_bytes = restored
        .read_verified_object_bytes(activation.capsule_object_hash)
        .expect("read capsule");
    let capsule_json = String::from_utf8(capsule_bytes).expect("capsule utf8");
    assert!(
        capsule_json.contains(&format!("registry_version:{role_ver}")),
        "la capsule de restauration doit journaliser la révocation du rôle"
    );
}
