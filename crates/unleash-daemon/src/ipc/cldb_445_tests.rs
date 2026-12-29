// SPDX-License-Identifier: Apache-2.0
#![allow(clippy::too_many_lines)]
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use rusqlite::params;
use serde_json::json;
use unleash_domain::{ActorId, CommandId, RequestId, Revision};
use unleash_store::conversations::CompletionPolicy;
use unleash_store::guided_setup::{
    ApplyGuidedSetupRequest, CreateGuidedSetupDraftRequest, GuidedModelPolicy, GuidedSetupDocument,
    GuidedValidationStatus, ListGuidedTemplatesQuery, ValidateGuidedSetupRequest,
};
use unleash_store::{StoreConfig, UnleashStore, WriteCriticality};

use super::project_setup_preview;

#[test]
fn cldb_445_guided_setup_validates_policy_refs_and_applies_budget_cap() {
    let dir = tempfile::Builder::new()
        .prefix("c445")
        .rand_bytes(3)
        .tempdir()
        .unwrap();
    let store = UnleashStore::open(StoreConfig::new(dir.path())).unwrap();
    let auth = store.daemon_state().unwrap().authority_generation;
    let actor = ActorId::new("user:cldb445").unwrap();
    store
        .register_principal("user:cldb445", "user", "user:cldb445")
        .unwrap();
    // Creer une politique connue dans security_policies.
    store
        .execute_in_writer_tx(WriteCriticality::Normal, |tx, now| {
            let now_i = now.as_i64();
            tx.execute(
                "INSERT INTO security_policies(scope_kind, scope_id, isolation_mode, policy_version, policy_digest, reason, updated_by_actor, revision, created_at_ms, updated_at_ms)
                 VALUES('global', 'global', 'standard', 'policy.known.v1', 'sha256:0123456789abcdef', 'fixture', 'user:cldb445', 1, ?1, ?1)",
                params![now_i],
            )?;
            Ok(())
        })
        .unwrap();

    let templates = store
        .list_guided_templates(ListGuidedTemplatesQuery {
            model_policy: Some(GuidedModelPolicy::Forbidden),
            limit: Some(20),
            offset: Some(0),
        })
        .unwrap();
    let tmpl = templates
        .value
        .items
        .iter()
        .find(|t| !t.requires_repository && !t.requires_browser_runtime && !t.requires_provider)
        .unwrap()
        .template_version_id
        .clone();

    // 1. Brouillon avec policy_ref inexistante -> validation doit etre Invalid + UNKNOWN_POLICY_REF
    // et l'apercu doit la signaler dans unknown_or_stale_items (jamais covered_permissions).
    let bad_draft = store
        .create_guided_setup_draft(CreateGuidedSetupDraftRequest {
            actor_id: actor.clone(),
            command_id: CommandId::from_u128(0x4450_0001),
            request_id: RequestId::from_u128(0x4450_0002),
            authority_generation: auth,
            draft_id: None,
            name: "Projet mauvaise politique".to_owned(),
            project_id: None,
            template_version_id: tmpl.clone(),
            document: GuidedSetupDocument {
                goal_title: "Objectif 445".to_owned(),
                goal_criteria: vec!["critere ok".to_owned()],
                sources: vec![],
                parameters: json!({}),
                model_policy: GuidedModelPolicy::Forbidden,
                completion_policy: CompletionPolicy::Human,
                provider_profile_ref: None,
                budget_limit_micros: Some(500_000),
                policy_refs: vec![
                    "policy.ghost.v99".to_owned(),
                    " policy.ghost.padded ".to_owned(),
                    "   ".to_owned(),
                ],
                universal_llm_judge_requested: false,
                source_draft_id: None,
            },
        })
        .unwrap();
    let bad_val = store
        .validate_guided_setup(ValidateGuidedSetupRequest {
            actor_id: actor.clone(),
            command_id: CommandId::from_u128(0x4450_0003),
            request_id: RequestId::from_u128(0x4450_0004),
            authority_generation: auth,
            draft_id: bad_draft.draft.draft_id,
            expected_revision: Revision::new(1),
        })
        .unwrap();
    assert_eq!(
        bad_val.validation.status,
        GuidedValidationStatus::Invalid,
        "CLDB-445: une policy_ref inexistante doit rendre la validation Invalid, recu {:?}",
        bad_val.validation.status
    );
    assert!(
        bad_val
            .validation
            .diagnostics
            .iter()
            .any(|d| d.code == "UNKNOWN_POLICY_REF"),
        "CLDB-445: diagnostic UNKNOWN_POLICY_REF attendu, recu {:?}",
        bad_val.validation.diagnostics
    );
    let bad_detail = store
        .get_guided_setup_draft(bad_draft.draft.draft_id)
        .unwrap();
    let bad_preview = store.get_setup_preview(bad_draft.draft.draft_id).unwrap();
    let proj_preview = project_setup_preview(&bad_detail.value, bad_preview.value);
    assert!(
        proj_preview
            .unknown_or_stale_items
            .iter()
            .any(|x| x.contains("policy.ghost.v99")),
        "CLDB-445: l'apercu doit signaler policy.ghost.v99 dans unknown_or_stale_items, recu {:?}",
        proj_preview.unknown_or_stale_items
    );
    assert!(
        !proj_preview
            .covered_permissions
            .iter()
            .any(|x| x.contains("policy.ghost") || x.trim().is_empty()),
        "CLDB-445: une politique inexistante (meme entouree d'espaces) ou vide ne doit pas figurer dans covered_permissions, recu {:?}",
        proj_preview.covered_permissions
    );

    // 2. Brouillon valide avec politique connue + budget_limit_micros = 750_000 ->
    // ApplyGuidedSetup doit creer le compte budget projet USD de 750_000 micros dans la meme tx.
    let ok_draft = store
        .create_guided_setup_draft(CreateGuidedSetupDraftRequest {
            actor_id: actor.clone(),
            command_id: CommandId::from_u128(0x4450_0011),
            request_id: RequestId::from_u128(0x4450_0012),
            authority_generation: auth,
            draft_id: None,
            name: "Projet avec plafond".to_owned(),
            project_id: None,
            template_version_id: tmpl,
            document: GuidedSetupDocument {
                goal_title: "Objectif budget 445".to_owned(),
                goal_criteria: vec!["critere ok".to_owned()],
                sources: vec![],
                parameters: json!({}),
                model_policy: GuidedModelPolicy::Forbidden,
                completion_policy: CompletionPolicy::Human,
                provider_profile_ref: None,
                budget_limit_micros: Some(750_000),
                policy_refs: vec!["policy.known.v1".to_owned()],
                universal_llm_judge_requested: false,
                source_draft_id: None,
            },
        })
        .unwrap();
    let ok_val = store
        .validate_guided_setup(ValidateGuidedSetupRequest {
            actor_id: actor.clone(),
            command_id: CommandId::from_u128(0x4450_0013),
            request_id: RequestId::from_u128(0x4450_0014),
            authority_generation: auth,
            draft_id: ok_draft.draft.draft_id,
            expected_revision: Revision::new(1),
        })
        .unwrap();
    assert_eq!(ok_val.validation.status, GuidedValidationStatus::Valid);
    let applied = store
        .apply_guided_setup(ApplyGuidedSetupRequest {
            actor_id: actor,
            command_id: CommandId::from_u128(0x4450_0015),
            request_id: RequestId::from_u128(0x4450_0016),
            authority_generation: auth,
            draft_id: ok_draft.draft.draft_id,
            expected_revision: Revision::new(1),
            validation_id: ok_val.validation.validation_id,
            preview_digest: ok_val.validation.preview_digest,
            applied_by_principal_id: "user:cldb445".to_owned(),
        })
        .unwrap();
    let proj_id = applied.application.project_id.expect("project_id");
    let limit_opt: Option<i64> = store
        .read_snapshot(|conn, _| {
            use rusqlite::OptionalExtension;
            Ok(conn
                .query_row(
                    "SELECT limit_micros FROM budget_accounts WHERE scope_type = 'project' AND scope_id = ?1 AND currency = 'USD'",
                    [proj_id.to_string()],
                    |r| r.get(0),
                )
                .optional()?)
        })
        .unwrap();
    assert_eq!(
        limit_opt,
        Some(750_000),
        "CLDB-445: ApplyGuidedSetup doit creer le plafond budgetaire projet USD saisi (750000 micros), recu {limit_opt:?}"
    );
    store.shutdown().unwrap();
}
