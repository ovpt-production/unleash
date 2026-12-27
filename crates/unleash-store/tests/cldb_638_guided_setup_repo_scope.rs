// SPDX-License-Identifier: Apache-2.0
//! CLDB-638 : le prerequis registered_repository de la preparation guidee doit etre evalue
//! sur le projet cible du brouillon (et rester manquant pour un nouveau projet), jamais satisfait
//! par le depot d un autre projet.

#![expect(
    clippy::unwrap_used,
    clippy::expect_used,
    reason = "Tests de regression CLDB-638 sur guided_setup"
)]

use rusqlite::params;
use serde_json::json;
use unleash_domain::{ActorId, CommandId, ProjectId, RequestId, Revision};
use unleash_store::conversations::CompletionPolicy;
use unleash_store::guided_setup::{
    CreateGuidedSetupDraftRequest, GuidedModelPolicy, GuidedSetupDocument, GuidedValidationStatus,
    ValidateGuidedSetupRequest,
};
use unleash_store::{StoreConfig, UnleashStore, WriteCriticality};
use uuid::Uuid;

fn dev_doc() -> GuidedSetupDocument {
    GuidedSetupDocument {
        goal_title: String::from("Livrer une fonctionnalite"),
        goal_criteria: vec![String::from("Tests verts")],
        sources: vec![String::from("repo:main")],
        parameters: json!({}),
        model_policy: GuidedModelPolicy::Forbidden,
        completion_policy: CompletionPolicy::Mechanical,
        provider_profile_ref: None,
        budget_limit_micros: None,
        policy_refs: vec![String::from("policy:default")],
        source_draft_id: None,
        universal_llm_judge_requested: false,
    }
}

#[test]
fn cldb_638_prerequis_depot_est_restreint_au_projet_cible() {
    let dir = tempfile::tempdir().expect("tempdir");
    let store = UnleashStore::open(StoreConfig::new(dir.path())).expect("open store");
    let auth = store.active_authority_generation().expect("auth");
    let actor = ActorId::new(format!("uid:{}", store.config().owner_uid)).expect("actor");

    let proj_with_repo = ProjectId::from_u128(0x6380_0001);
    let proj_without_repo = ProjectId::from_u128(0x6380_0002);
    let repos_json = json!([{"repo_id": "r1", "root_path": "/tmp/r1"}]).to_string();
    store
        .execute_in_writer_tx(WriteCriticality::Normal, move |tx, now| {
            let ts = now.as_i64();
            tx.execute(
                "INSERT INTO projects(project_id, name, weight, state, revision, created_at_ms, repositories_json, updated_at_ms)
                 VALUES(?1, 'Avec Depot', 1, 'active', 1, ?2, ?3, ?2)",
                params![proj_with_repo.to_string(), ts, repos_json],
            )?;
            tx.execute(
                "INSERT INTO projects(project_id, name, weight, state, revision, created_at_ms, repositories_json, updated_at_ms)
                 VALUES(?1, 'Sans Depot', 1, 'active', 1, ?2, '[]', ?2)",
                params![proj_without_repo.to_string(), ts],
            )?;
            Ok(())
        })
        .expect("seed projects");

    let d_new = store
        .create_guided_setup_draft(CreateGuidedSetupDraftRequest {
            actor_id: actor.clone(),
            command_id: CommandId::from_u128(0x6381_0001),
            request_id: RequestId::from_uuid(Uuid::from_u128(0x6381_0001)),
            authority_generation: auth,
            draft_id: None,
            name: String::from("Nouveau projet dev"),
            project_id: None,
            template_version_id: String::from("template.dev-merge-only@1"),
            document: dev_doc(),
        })
        .expect("create new draft");
    let v_new = store
        .validate_guided_setup(ValidateGuidedSetupRequest {
            actor_id: actor.clone(),
            command_id: CommandId::from_u128(0x6381_0002),
            request_id: RequestId::from_uuid(Uuid::from_u128(0x6381_0002)),
            authority_generation: auth,
            draft_id: d_new.draft.draft_id,
            expected_revision: Revision::new(1),
        })
        .expect("validate new draft");
    assert_eq!(
        v_new.validation.status,
        GuidedValidationStatus::NeedsPrerequisites,
        "CLDB-638 : un nouveau projet sans depot doit exiger NeedsPrerequisites (obtenu: {:?})",
        v_new.validation
    );
    assert!(
        v_new
            .validation
            .missing_prerequisites
            .iter()
            .any(|p| p == "registered_repository"),
        "CLDB-638 : registered_repository doit manquer pour un nouveau projet (obtenu: {:?})",
        v_new.validation.missing_prerequisites
    );

    let d_empty = store
        .create_guided_setup_draft(CreateGuidedSetupDraftRequest {
            actor_id: actor.clone(),
            command_id: CommandId::from_u128(0x6381_0003),
            request_id: RequestId::from_uuid(Uuid::from_u128(0x6381_0003)),
            authority_generation: auth,
            draft_id: None,
            name: String::from("Projet vide"),
            project_id: Some(proj_without_repo),
            template_version_id: String::from("template.dev-merge-only@1"),
            document: dev_doc(),
        })
        .expect("create empty draft");
    let v_empty = store
        .validate_guided_setup(ValidateGuidedSetupRequest {
            actor_id: actor.clone(),
            command_id: CommandId::from_u128(0x6381_0004),
            request_id: RequestId::from_uuid(Uuid::from_u128(0x6381_0004)),
            authority_generation: auth,
            draft_id: d_empty.draft.draft_id,
            expected_revision: Revision::new(1),
        })
        .expect("validate empty draft");
    assert!(
        v_empty
            .validation
            .missing_prerequisites
            .iter()
            .any(|p| p == "registered_repository"),
        "CLDB-638 : registered_repository doit manquer pour un projet existant sans depot (obtenu: {:?})",
        v_empty.validation.missing_prerequisites
    );

    let d_ok = store
        .create_guided_setup_draft(CreateGuidedSetupDraftRequest {
            actor_id: actor.clone(),
            command_id: CommandId::from_u128(0x6381_0005),
            request_id: RequestId::from_uuid(Uuid::from_u128(0x6381_0005)),
            authority_generation: auth,
            draft_id: None,
            name: String::from("Projet equipe"),
            project_id: Some(proj_with_repo),
            template_version_id: String::from("template.dev-merge-only@1"),
            document: dev_doc(),
        })
        .expect("create ok draft");
    let v_ok = store
        .validate_guided_setup(ValidateGuidedSetupRequest {
            actor_id: actor,
            command_id: CommandId::from_u128(0x6381_0006),
            request_id: RequestId::from_uuid(Uuid::from_u128(0x6381_0006)),
            authority_generation: auth,
            draft_id: d_ok.draft.draft_id,
            expected_revision: Revision::new(1),
        })
        .expect("validate ok draft");
    assert!(
        !v_ok
            .validation
            .missing_prerequisites
            .iter()
            .any(|p| p == "registered_repository"),
        "temoin : le projet equipe d un depot doit satisfaire registered_repository (obtenu: {:?})",
        v_ok.validation.missing_prerequisites
    );
}
