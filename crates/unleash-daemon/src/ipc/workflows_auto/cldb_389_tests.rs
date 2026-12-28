// SPDX-License-Identifier: Apache-2.0
#![allow(clippy::too_many_lines)]
#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing
)]

use rusqlite::params;
use unleash_domain::{
    ActorId, CommandId, Fence, LeaseId, MissionId, ProjectId, ReplayWorkerId, RequestId, Revision,
    RunId, RunState, Sha256Digest, StepId,
};
use unleash_protocol::ReasonCode;
use unleash_store::automations::RevokeAutomationVersionRequest;
use unleash_store::mechanical_replay::BeginMechanicalActionRequest;
use unleash_store::workflow_simulations::ResumeRunRequest;
use unleash_store::{StoreConfig, StoreError, UnleashStore, WriteCriticality};

fn seed_automation_fixture(
    store: &UnleashStore,
    project_id: ProjectId,
    mission_id: MissionId,
    actor_id: &ActorId,
    suffix: &str,
    run_paused: RunId,
    run_running: Option<(RunId, StepId, ReplayWorkerId, LeaseId)>,
) {
    let auth_gen = store.active_authority_generation().unwrap();
    let auth_gen_str = auth_gen.to_string();
    let actor_str = actor_id.as_str().to_owned();
    let proj_str = project_id.to_string();
    let mission_str = mission_id.to_string();
    let entry_id = format!("auto-{suffix}");
    let rv_id = format!("rv-{suffix}");
    let av_id = format!("av-{suffix}");
    let wv_id = format!("wv-auto-{suffix}-replay");
    let dr_id = format!("dr-{suffix}");
    let sb_id = format!("sb-{suffix}");
    let disc_id = format!("disc-{suffix}");
    let eval_id = format!("eval-{suffix}");
    let receipt_id = format!("rcpt-{suffix}");
    let hash_str = Sha256Digest::from_bytes(format!("blob-{suffix}").as_bytes()).to_string();
    let run_paused_str = run_paused.to_string();
    let suffix = suffix.to_owned();

    store
        .execute_in_writer_tx(WriteCriticality::Normal, move |tx, now| {
            let now_ms = now.as_i64();
            tx.execute(
                "INSERT INTO object_records(
                    object_hash, media_type, byte_length, relative_path, state, created_at_ms, object_generation
                 ) VALUES (?1, 'application/json', 16, ?2, 'live', ?3, 1)",
                params![hash_str, format!("blobs/{suffix}.json"), now_ms],
            )?;
            tx.execute(
                "INSERT INTO command_receipts(
                    actor_id, command_id, authority_generation, receipt_id, request_id,
                    command_type, command_digest, aggregate_id, state, response_state,
                    response_retained_until_ms, committed_at_ms
                 ) VALUES (?1, ?2, ?3, ?4, ?5, 'SeedFixture', ?6, ?7, 'completed', 'tombstone', ?8, ?9)",
                params![
                    actor_str,
                    format!("cmd-{suffix}"),
                    auth_gen_str,
                    receipt_id,
                    format!("req-{suffix}"),
                    hash_str,
                    proj_str,
                    now_ms + 86_400_000,
                    now_ms
                ],
            )?;
            tx.execute(
                "INSERT INTO discovery_receipts(
                    discovery_receipt_id, authority_generation, decision, content_hash, created_at_ms
                 ) VALUES (?1, ?2, 'approved', ?3, ?4)",
                params![disc_id, auth_gen_str, hash_str, now_ms],
            )?;
            tx.execute(
                "INSERT INTO evaluation_reports(
                    evaluation_report_id, subject_kind, subject_id, required_checks,
                    judge_policy, result, content_hash, created_at_ms
                 ) VALUES (?1, 'automation', ?2, '[]', 'deterministic', 'pass', ?3, ?4)",
                params![eval_id, entry_id, hash_str, now_ms],
            )?;
            tx.execute(
                "INSERT INTO registry_entries(
                    entry_kind, scope_kind, scope_owner_key, entry_id, state, revision
                 ) VALUES ('automation', 'project', ?1, ?2, 'active', 1)",
                params![proj_str, entry_id],
            )?;
            tx.execute(
                "INSERT INTO registry_versions(
                    registry_version_id, entry_kind, scope_kind, scope_owner_key, entry_id,
                    version, schema_version, content_hash, publication_state,
                    author_principal_id, discovery_receipt_id, evaluation_report_id, published_at_ms
                 ) VALUES (?1, 'automation', 'project', ?2, ?3, 1, 1, ?4, 'published', ?5, ?6, ?7, ?8)",
                params![rv_id, proj_str, entry_id, hash_str, actor_str, disc_id, eval_id, now_ms],
            )?;
            tx.execute(
                "INSERT INTO workflow_versions(
                    workflow_version_id, registry_version_id, schema_version, visibility,
                    content_hash, created_at_ms, publication_project_id
                 ) VALUES (?1, ?2, 1, 'published', ?3, ?4, ?5)",
                params![wv_id, rv_id, hash_str, now_ms, proj_str],
            )?;
            tx.execute(
                "INSERT INTO automation_versions(
                    automation_version_id, registry_version_id, parameter_schema_hash, content_hash
                 ) VALUES (?1, ?2, ?3, ?3)",
                params![av_id, rv_id, hash_str],
            )?;
            tx.execute(
                "INSERT INTO automation_version_modes(
                    automation_version_id, automation_mode, workflow_version_id, model_policy,
                    driver_manifest_hash, contract_manifest_hash
                 ) VALUES (?1, 'replay', ?2, 'forbidden', ?3, ?3)",
                params![av_id, wv_id, hash_str],
            )?;
            tx.execute(
                "INSERT INTO source_bindings(
                    source_binding_id, project_id, kind, target_ref, state, revision, created_at_ms
                 ) VALUES (?1, ?2, 'file', 'fixture://input.csv', 'active', 1, ?3)",
                params![sb_id, proj_str, now_ms],
            )?;
            tx.execute(
                "INSERT INTO automation_data_revisions(
                    data_revision_id, source_binding_id, schema_hash, parser_profile_hash,
                    content_hash, row_count, validation_receipt_id, created_at_ms
                 ) VALUES (?1, ?2, ?3, ?3, ?3, 1, ?4, ?5)",
                params![dr_id, sb_id, hash_str, receipt_id, now_ms],
            )?;
            tx.execute(
                "INSERT INTO workflow_runs(
                    run_id, mission_id, workflow_version_id, purpose, selection_reason,
                    effective_bundle_hash, state, revision, started_at_ms,
                    max_step_activations, step_activations_used
                 ) VALUES (?1, ?2, ?3, 'operational', 'cldb_389', ?4, 'paused', 1, ?5, 10, 0)",
                params![run_paused_str, mission_str, wv_id, hash_str, now_ms],
            )?;
            tx.execute(
                "INSERT INTO automation_runs(
                    run_id, automation_version_id, data_revision_id, automation_mode,
                    model_policy, driver_manifest_hash
                 ) VALUES (?1, ?2, ?3, 'replay', 'forbidden', ?4)",
                params![run_paused_str, av_id, dr_id, hash_str],
            )?;

            if let Some((run_r, step_r, worker_r, lease_r)) = run_running {
                let run_r_str = run_r.to_string();
                let step_r_str = step_r.to_string();
                let worker_r_str = worker_r.to_string();
                let lease_r_str = lease_r.to_string();
                tx.execute(
                    "INSERT INTO workflow_runs(
                        run_id, mission_id, workflow_version_id, purpose, selection_reason,
                        effective_bundle_hash, state, revision, started_at_ms,
                        max_step_activations, step_activations_used
                     ) VALUES (?1, ?2, ?3, 'operational', 'cldb_389_running', ?4, 'running', 1, ?5, 10, 0)",
                    params![run_r_str, mission_str, wv_id, hash_str, now_ms],
                )?;
                tx.execute(
                    "INSERT INTO automation_runs(
                        run_id, automation_version_id, data_revision_id, automation_mode,
                        model_policy, driver_manifest_hash
                     ) VALUES (?1, ?2, ?3, 'replay', 'forbidden', ?4)",
                    params![run_r_str, av_id, dr_id, hash_str],
                )?;
                tx.execute(
                    "INSERT INTO step_instances(
                        step_id, run_id, definition_node_id, iteration_vector, step_attempt, state, revision
                     ) VALUES (?1, ?2, 'leaf-1', '[]', 1, 'running', 1)",
                    params![step_r_str, run_r_str],
                )?;
                tx.execute(
                    "INSERT INTO replay_workers(
                        replay_worker_id, run_id, step_id, attempt_ordinal, authority_generation,
                        daemon_epoch, fence, state, admission_class, revision
                     ) VALUES (?1, ?2, ?3, 1, ?4, 1, 1, 'running', 'work', 1)",
                    params![worker_r_str, run_r_str, step_r_str, auth_gen_str],
                )?;
                tx.execute(
                    "INSERT INTO resource_fences(
                        authority_generation, resource_kind, resource_key, last_fence
                     ) VALUES (?1, 'replay_worker', ?2, 1)",
                    params![auth_gen_str, worker_r_str],
                )?;
                tx.execute(
                    "INSERT INTO resource_leases(
                        lease_id, authority_generation, resource_kind, resource_key, owner_type,
                        owner_id, daemon_epoch, fence, boot_identity, ttl_ms,
                        last_heartbeat_seq, expires_at_ms, state
                     ) VALUES (?1, ?2, 'replay_worker', ?3, 'replay_worker', ?3, 1, 1, 'boot-389', 60000, 1, ?4, 'held')",
                    params![lease_r_str, auth_gen_str, worker_r_str, now_ms + 60_000],
                )?;
            }
            Ok(())
        })
        .unwrap();
}

#[test]
fn cldb_389_revoked_automation_blocks_resume_action_and_derived_workflow() {
    let dir = tempfile::tempdir().unwrap();
    let store = UnleashStore::open(StoreConfig::new(dir.path())).unwrap();
    let actor = ActorId::new("user:cldb389").unwrap();
    store
        .register_principal(actor.as_str(), "user", actor.as_str())
        .unwrap();

    let project_id = ProjectId::from_u128(0x3890_0001);
    let mission_id = MissionId::from_u128(0x3890_0002);
    let actor_str = actor.as_str().to_owned();
    store
        .execute_in_writer_tx(WriteCriticality::Normal, move |tx, now| {
            tx.execute(
                "INSERT INTO projects(project_id, name, state, revision, created_at_ms)
                 VALUES (?1, 'p-389', 'active', 1, ?2)",
                params![project_id.to_string(), now.as_i64()],
            )?;
            tx.execute(
                "INSERT INTO missions(
                    mission_id, project_id, owner_kind, owner_user_id,
                    completion_policy, state, revision
                 ) VALUES (?1, ?2, 'user', ?3, 'mechanical', 'active', 1)",
                params![mission_id.to_string(), project_id.to_string(), actor_str],
            )?;
            Ok(())
        })
        .unwrap();

    let run_paused = RunId::from_u128(0x3890_0010);
    let run_running = RunId::from_u128(0x3890_0011);
    let step_running = StepId::from_u128(0x3890_0012);
    let worker_running = ReplayWorkerId::from_u128(0x3890_0013);
    let lease_running = LeaseId::from_u128(0x3890_0014);
    let run_witness_paused = RunId::from_u128(0x3890_0020);
    let run_direct_wf = RunId::from_u128(0x3890_0030);

    seed_automation_fixture(
        &store,
        project_id,
        mission_id,
        &actor,
        "389-target",
        run_paused,
        Some((run_running, step_running, worker_running, lease_running)),
    );
    seed_automation_fixture(
        &store,
        project_id,
        mission_id,
        &actor,
        "389-witness",
        run_witness_paused,
        None,
    );

    let direct_hash = Sha256Digest::from_bytes(b"blob-389-target").to_string();
    store
        .execute_in_writer_tx(WriteCriticality::Normal, move |tx, now| {
            tx.execute(
                "INSERT INTO workflow_runs(
                    run_id, mission_id, workflow_version_id, purpose, selection_reason,
                    effective_bundle_hash, state, revision, started_at_ms,
                    max_step_activations, step_activations_used
                 ) VALUES (?1, ?2, 'wv-auto-389-target-replay', 'operational', 'cldb_389_direct', ?3, 'paused', 1, ?4, 10, 0)",
                params![run_direct_wf.to_string(), mission_id.to_string(), direct_hash, now.as_i64()],
            )?;
            Ok(())
        })
        .unwrap();

    let auth_gen = store.active_authority_generation().unwrap();
    store
        .revoke_automation_version(RevokeAutomationVersionRequest {
            command_id: CommandId::from_u128(0x3890_0100),
            request_id: RequestId::from_u128(0x3890_0100),
            authority_generation: auth_gen,
            actor_id: actor.clone(),
            automation_version_id: "av-389-target".to_owned(),
            expected_registry_revision: Revision::new(1),
            reason: "faille critique detectee".to_owned(),
        })
        .unwrap();

    let (target_vis, witness_vis): (String, String) = store
        .read_snapshot(|conn, _| {
            let t: String = conn.query_row(
                "SELECT visibility FROM workflow_versions WHERE workflow_version_id = ?1",
                ["wv-auto-389-target-replay"],
                |r| r.get(0),
            )?;
            let w: String = conn.query_row(
                "SELECT visibility FROM workflow_versions WHERE workflow_version_id = ?1",
                ["wv-auto-389-witness-replay"],
                |r| r.get(0),
            )?;
            Ok((t, w))
        })
        .unwrap();
    assert_eq!(
        target_vis, "revoked",
        "CLDB-389: la version de workflow derivee doit passer a visibility=revoked"
    );
    assert_eq!(
        witness_vis, "published",
        "temoin: une automatisation non revoquee garde sa version de workflow published"
    );

    let resume_err = store
        .resume_run(ResumeRunRequest {
            command_id: CommandId::from_u128(0x3890_0101),
            request_id: RequestId::from_u128(0x3890_0101),
            actor_id: actor.clone(),
            authority_generation: auth_gen,
            run_id: run_paused,
            expected_revision: Revision::new(1),
            reason: "tentative reprise apres revocation".to_owned(),
        })
        .expect_err("CLDB-389: ResumeRun doit refuser une automatisation revoquee");
    assert!(
        matches!(
            resume_err,
            StoreError::CapabilityDenied {
                reason: ReasonCode::DefinitionRevoked,
                ..
            }
        ),
        "CLDB-389: attendu CapabilityDenied(DefinitionRevoked) sur ResumeRun, obtenu: {resume_err:?}"
    );

    let witness_resumed = store
        .resume_run(ResumeRunRequest {
            command_id: CommandId::from_u128(0x3890_0102),
            request_id: RequestId::from_u128(0x3890_0102),
            actor_id: actor,
            authority_generation: auth_gen,
            run_id: run_witness_paused,
            expected_revision: Revision::new(1),
            reason: "reprise temoin".to_owned(),
        })
        .expect("temoin: ResumeRun doit reussir sur une automatisation non revoquee");
    assert_eq!(witness_resumed.state, RunState::Running);

    let action_err = store
        .begin_mechanical_replay_action(BeginMechanicalActionRequest {
            definition_node_id: Some("leaf-1".to_owned()),
            run_id: run_running,
            step_id: step_running,
            replay_worker_id: worker_running,
            lease_id: lease_running,
            fence: Fence::new(1),
            action_type: "demo.data.write".to_owned(),
            scope_key: "scope-389".to_owned(),
            provider_idempotency_key: "idem-389-1".to_owned(),
            payload_hash: Sha256Digest::from_bytes(b"payload-389"),
        })
        .expect_err("CLDB-389: begin_mechanical_action doit refuser une automatisation revoquee");
    assert!(
        matches!(
            action_err,
            StoreError::CapabilityDenied {
                reason: ReasonCode::DefinitionRevoked,
                ..
            }
        ),
        "CLDB-389: attendu CapabilityDenied(DefinitionRevoked) sur begin_mechanical_action, obtenu: {action_err:?}"
    );

    let direct_err = store
        .resume_run(ResumeRunRequest {
            command_id: CommandId::from_u128(0x3890_0103),
            request_id: RequestId::from_u128(0x3890_0103),
            actor_id: ActorId::new("user:cldb389").unwrap(),
            authority_generation: auth_gen,
            run_id: run_direct_wf,
            expected_revision: Revision::new(1),
            reason: "reprise directe sur workflow derive revoque".to_owned(),
        })
        .expect_err("CLDB-389: ResumeRun doit refuser un run direct sur version de workflow derivee revoquee");
    assert!(
        matches!(
            direct_err,
            StoreError::CapabilityDenied {
                reason: ReasonCode::DefinitionRevoked,
                ..
            }
        ),
        "CLDB-389: attendu DefinitionRevoked sur run direct derive, obtenu: {direct_err:?}"
    );

    store.shutdown().unwrap();
}
