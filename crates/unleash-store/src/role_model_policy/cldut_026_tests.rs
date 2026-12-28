// SPDX-License-Identifier: Apache-2.0
#![allow(
    clippy::too_many_lines,
    clippy::indexing_slicing,
    clippy::cloned_ref_to_slice_refs,
    clippy::similar_names,
    clippy::too_many_arguments
)]
#![allow(clippy::unwrap_used)]

use rusqlite::params;
use serde_json::{Value, json};
use tempfile::tempdir;
use unleash_domain::{ActorId, AgentId, AuthorityGeneration, ProjectId, ReceiptId, Sha256Digest};
use unleash_protocol::{MAX_WIRE_REVISION, ReasonCode, canonical_sha256};
use uuid::Uuid;

use super::*;
use crate::{
    PrepareObjectRequest, ProviderProfileConfiguration, ProviderProfileQualification,
    PublishObjectReferenceRequest, StoreConfig, UnleashStore, WriteCriticality,
    model_policy_versions,
};

fn make_profile(
    id: u128,
    version: u64,
    locality: &str,
    endpoint: &str,
    provider_kind: &str,
    capabilities: &[&str],
    gen_timeout_ms: u64,
    project_id: Option<ProjectId>,
) -> ConfiguredProviderProfile {
    let auth = if locality == "approved_remote" {
        json!({"kind": "secret_ref", "secret_ref": "unleash:vault:cloud:1"})
    } else {
        json!({"kind": "none"})
    };
    let pricing = if locality == "approved_remote" {
        json!({
            "kind": "user_declared",
            "entry": {
                "currency": "USD",
                "input_micros_per_million": 1000,
                "cached_input_micros_per_million": null,
                "cache_write_micros_per_million": null,
                "output_micros_per_million": 2000,
                "observed_at_ms": 1_700_000_000_000_u64,
                "valid_until_ms": 1_800_000_000_000_u64,
                "source_url": null
            },
            "stale_policy": "block"
        })
    } else {
        json!({"kind": "none_local"})
    };
    let configuration = ProviderProfileConfiguration {
        schema_version: 1,
        profile_id: Uuid::from_u128(id),
        profile_version: version,
        project_id,
        payload: serde_json::from_value(json!({
            "provider_kind": provider_kind,
            "dialect": {"kind": if provider_kind == "openai" { "openai_responses" } else { "openai_chat_completions" }, "version": 1},
            "endpoint": endpoint,
            "model": "shared-model-alias",
            "locality": locality,
            "server_management": "user_managed",
            "auth": auth,
            "pricing": pricing,
            "limits": {
                "max_inflight": 1,
                "connect_timeout_ms": 2_000,
                "queue_timeout_ms": 1_000,
                "load_timeout_ms": 180_000,
                "first_token_timeout_ms": 60_000,
                "generation_timeout_ms": gen_timeout_ms
            },
            "declared_capabilities": capabilities,
        }))
        .unwrap(),
        secret_binding: None,
        catalog_binding: None,
    };
    ConfiguredProviderProfile {
        profile_version_ref: format!("profile:{id}:{version}"),
        configuration_digest: canonical_sha256(&configuration).unwrap(),
        configuration,
        principal_id: ActorId::new("uid:501").unwrap(),
        actor_id: ActorId::new("uid:501").unwrap(),
        receipt_id: ReceiptId::from_u128(id),
        qualification: ProviderProfileQualification::Required,
    }
}

fn local_profile(id: u128, caps: &[&str]) -> ConfiguredProviderProfile {
    make_profile(
        id,
        1,
        "local_only",
        "http://127.0.0.1:1234/v1",
        "lmstudio",
        caps,
        300_000,
        None,
    )
}

fn build_published_version(
    policy_id: &str,
    version: u64,
    allowed_profiles: &[PreferredProfileRef],
    allowed_capabilities: &[&str],
    fallback_profiles: &[PreferredProfileRef],
) -> (ModelPolicyVersion, Value) {
    let pid = ModelPolicyId::new(policy_id).unwrap();
    let doc = json!({
        "policy_id": pid,
        "version": version,
        "allowed_profiles": allowed_profiles,
        "allowed_capabilities": allowed_capabilities,
        "fallback_profiles": fallback_profiles,
        "limits": {
            "max_llm_calls": 8,
            "max_output_tokens": 256,
            "max_cost_microusd": 20_000,
            "max_duration_seconds": 60
        },
        "principal_id": "uid:501",
        "command_receipt_id": ReceiptId::from_u128(0xA001),
    });
    let fact = json!({
        "kind": "published",
        "digest": canonical_sha256(&doc).unwrap(),
        "document": doc,
    });
    let parsed = model_policy_versions::parse(&json!([fact]).to_string())
        .unwrap()
        .pop()
        .unwrap();
    (parsed, fact)
}

fn store_json_in_cas(
    store: &UnleashStore,
    doc: &Value,
    owner_kind: &str,
    owner_id: &str,
) -> Sha256Digest {
    let bytes = serde_json::to_vec(doc).unwrap();
    let hash = Sha256Digest::from_bytes(&bytes);
    let handle = store
        .prepare_object(PrepareObjectRequest {
            object_hash: hash,
            byte_length: bytes.len() as u64,
            media_type: "application/json".to_owned(),
            owner_kind: owner_kind.to_owned(),
            owner_id: owner_id.to_owned(),
        })
        .unwrap();
    store.write_prepared_object_bytes(&handle, &bytes).unwrap();
    store
        .publish_object_reference(PublishObjectReferenceRequest {
            object_hash: hash,
            pin_id: handle.pin_id,
            object_generation: handle.object_generation,
            owner_kind: owner_kind.to_owned(),
            owner_id: owner_id.to_owned(),
            source_field: "content_hash".to_owned(),
        })
        .unwrap();
    hash
}

fn seed_settings_policy(
    tx: &rusqlite::Transaction<'_>,
    scope_kind: &str,
    scope_id: &str,
    facts: &Value,
) {
    tx.execute(
        "INSERT INTO settings
         (scope_kind, scope_id, revision, execution_pool_json, retention_policy_json,
          updated_at_ms, updated_by_actor, model_policy_history_json)
         VALUES (?1, ?2, 1, '{}', '{}', 1700000000000, 'uid:501', ?3)
         ON CONFLICT(scope_kind, scope_id) DO UPDATE SET model_policy_history_json = excluded.model_policy_history_json",
        params![scope_kind, scope_id, facts.to_string()],
    )
    .unwrap();
}

fn seed_provider_profile_row(
    tx: &rusqlite::Transaction<'_>,
    authority: AuthorityGeneration,
    profile: &ConfiguredProviderProfile,
) {
    let (scope_kind, scope_owner) = match profile.configuration.project_id {
        Some(pid) => ("project", pid.to_string()),
        None => ("user", "default".to_owned()),
    };
    let config_json = serde_json::to_string(&profile.configuration).unwrap();
    let provider_str = serde_json::to_value(profile.configuration.payload.provider_kind())
        .unwrap()
        .as_str()
        .unwrap()
        .to_owned();
    let locality_str = serde_json::to_value(profile.configuration.payload.locality())
        .unwrap()
        .as_str()
        .unwrap()
        .to_owned();
    let (pricing_version, price_until, source_kind, stale_policy) =
        match profile.configuration.payload.pricing() {
            unleash_protocol::ProviderPricing::UserDeclared { entry, .. } => (
                canonical_sha256(entry).unwrap().to_string(),
                Some(i64::try_from(entry.valid_until_ms).unwrap()),
                "user_declared",
                "block",
            ),
            _ => ("none_local".to_owned(), None, "user_declared", "block"),
        };
    let digest = profile.configuration_digest.to_string();

    tx.execute(
        "INSERT OR IGNORE INTO principals(principal_id, principal_kind, actor_id, state, created_at_ms)
         VALUES('uid:501', 'user', 'uid:501', 'active', 1700000000000)",
        [],
    )
    .unwrap();
    tx.execute(
        "INSERT OR IGNORE INTO command_receipts
         (actor_id, command_id, authority_generation, receipt_id, request_id, command_type,
          command_digest, aggregate_id, state, response_state, response_json,
          response_retained_until_ms, committed_at_ms)
         VALUES ('uid:501', ?2, ?4, ?1, ?2, 'SetProviderProfile',
                 ?5, ?3, 'completed', 'full', '{}', 1700000000000, 1700000000000)",
        params![
            profile.receipt_id.to_string(),
            Uuid::from_u128(profile.configuration.profile_id.as_u128() ^ 0xF000).to_string(),
            profile.configuration.profile_id.to_string(),
            authority.to_string(),
            digest,
        ],
    )
    .unwrap();
    tx.execute(
        "INSERT OR IGNORE INTO object_records(object_hash, object_generation, relative_path, byte_length, media_type, state, created_at_ms)
         VALUES (?1, 1, ?2, 10, 'application/json', 'live', 1700000000000)",
        params![&digest, format!("objects/{}", &digest)],
    )
    .unwrap();
    tx.execute(
        "INSERT OR IGNORE INTO object_references
         (reference_id, object_hash, owner_kind, owner_id, source_field, state)
         VALUES (?1, ?2, 'provider_profile', ?3, 'configuration', 'live')",
        params![
            format!("ref-{}", profile.profile_version_ref),
            &digest,
            &profile.profile_version_ref
        ],
    )
    .unwrap();
    tx.execute(
        "INSERT INTO provider_profiles
         (profile_version_ref, profile_id, profile_version, config_json, config_digest,
          config_object_hash, preparation_digest, scope_kind, scope_owner_key, principal_id,
          actor_id, receipt_id, provider_id, locality, pricing_version, price_valid_until_ms,
          source_kind, pricing_stale_policy, created_at_ms)
         VALUES (?1, ?2, ?3, ?4, ?5, ?5, ?5, ?6, ?7, 'uid:501', 'uid:501', ?8, ?9, ?10, ?11, ?12, ?13, ?14, 1700000000000)",
        params![
            &profile.profile_version_ref,
            profile.configuration.profile_id.to_string(),
            i64::try_from(profile.configuration.profile_version).unwrap(),
            config_json,
            &digest,
            scope_kind,
            scope_owner,
            profile.receipt_id.to_string(),
            provider_str,
            locality_str,
            pricing_version,
            price_until,
            source_kind,
            stale_policy,
        ],
    )
    .unwrap();
}

#[test]
fn cldut_026_declaration_role_ambigue_ou_hors_bornes_refusee() {
    let policy_val = json!({
        "policy_ref": {"id": "policy.role", "version": 2},
        "required_capabilities": ["text"],
        "fallback_allowed": false
    });
    let other_policy = json!({
        "policy_ref": {"id": "policy.role", "version": 3},
        "required_capabilities": ["text"],
        "fallback_allowed": true
    });

    // Externe seul -> projete.
    let outer_only = json!({"model_policy": policy_val});
    let proj = project_declared_role_policy(&outer_only).unwrap();
    assert_eq!(proj.policy_ref.id, "policy.role");
    assert_eq!(proj.policy_ref.version, 2);

    // Interne seul (instructions_markdown JSON) -> projete.
    let inner_only = json!({
        "instructions_markdown": json!({"model_policy": policy_val}).to_string()
    });
    assert!(project_declared_role_policy(&inner_only).is_some());

    // Identiques externe + interne -> admis.
    let same_both = json!({
        "model_policy": policy_val,
        "instructions_markdown": json!({"model_policy": policy_val}).to_string()
    });
    assert!(declared_role_policy(&same_both).unwrap().is_some());

    // Divergents externe vs interne -> conflit d'ambiguite.
    let ambiguous = json!({
        "model_policy": policy_val,
        "instructions_markdown": json!({"model_policy": other_policy}).to_string()
    });
    assert!(matches!(
        declared_role_policy(&ambiguous),
        Err(StoreError::ContractViolation {
            reason: Some(ReasonCode::ModelConfigurationConflict),
            ..
        })
    ));
    assert!(project_declared_role_policy(&ambiguous).is_none());

    // instructions_markdown non JSON -> conflit.
    let bad_md = json!({"instructions_markdown": "{pas du json"});
    assert!(declared_role_policy(&bad_md).is_err());

    // Version 0 ou > MAX_WIRE_REVISION -> project_declared_role_policy renvoie None.
    for bad_ver in [0_u64, MAX_WIRE_REVISION + 1] {
        let doc = json!({
            "model_policy": {
                "policy_ref": {"id": "policy.role", "version": bad_ver},
                "required_capabilities": ["text"],
                "fallback_allowed": false
            }
        });
        assert!(project_declared_role_policy(&doc).is_none());
    }
}

#[test]
fn cldut_026_politique_modele_non_contournable_par_alias_ou_capacite() {
    let p_allowed = local_profile(0x1001, &["text", "tools"]);
    let pref_allowed = PreferredProfileRef::from_configured(&p_allowed);

    // Alias : meme nom de modele ("shared-model-alias"), meme fournisseur, meme endpoint,
    // mais profile_id ou profile_version ou digest different -> JAMAIS admis.
    let p_alias_other_id = local_profile(0x1002, &["text", "tools"]);
    let p_alias_other_ver = make_profile(
        0x1001,
        2,
        "local_only",
        "http://127.0.0.1:1234/v1",
        "lmstudio",
        &["text", "tools"],
        300_000,
        None,
    );
    let mut p_alias_tampered_digest = p_allowed.clone();
    p_alias_tampered_digest.configuration_digest = Sha256Digest::from_bytes(b"forged-digest");

    let (published, _) =
        build_published_version("policy.strict", 1, &[pref_allowed], &["text"], &[]);
    let policy = PinnedRolePolicy {
        scope: SettingsScopeKind::User,
        scope_id: "default".to_owned(),
        rule: RolePolicy {
            policy_ref: PolicyRef {
                id: ModelPolicyId::new("policy.strict").unwrap(),
                version: 1,
            },
            required_capabilities: vec!["text".to_owned()],
            fallback_allowed: false,
        },
        published,
    };

    assert!(policy.allows_profile(&p_allowed));
    assert!(!policy.allows_profile(&p_alias_other_id));
    assert!(!policy.allows_profile(&p_alias_other_ver));
    assert!(!policy.allows_profile(&p_alias_tampered_digest));

    // Capacite exigee par le role mais absente de allowed_capabilities de la politique -> refusee.
    let mut policy_cap_not_allowed = PinnedRolePolicy {
        rule: RolePolicy {
            policy_ref: PolicyRef {
                id: ModelPolicyId::new("policy.strict").unwrap(),
                version: 1,
            },
            required_capabilities: vec!["text".to_owned(), "tools".to_owned()],
            fallback_allowed: false,
        },
        ..policy
    };
    assert!(!policy_cap_not_allowed.allows_profile(&p_allowed));

    // Capacite dans allowed_capabilities mais non declaree par le profil -> refusee.
    let p_no_vision = local_profile(0x1001, &["text"]);
    let (pub_vis, _) = build_published_version(
        "policy.strict",
        1,
        &[PreferredProfileRef::from_configured(&p_no_vision)],
        &["text", "vision"],
        &[],
    );
    policy_cap_not_allowed.published = pub_vis;
    policy_cap_not_allowed.rule.required_capabilities =
        vec!["text".to_owned(), "vision".to_owned()];
    assert!(!policy_cap_not_allowed.allows_profile(&p_no_vision));
}

#[test]
fn cldut_026_replis_ordre_doublons_et_contraintes_placement_local_vers_cloud() {
    let dir = tempdir().unwrap();
    let store = UnleashStore::open(StoreConfig::new(dir.path())).unwrap();
    let primary = local_profile(0x2001, &["text", "tools"]);
    let fb_local_ok = local_profile(0x2002, &["text", "tools"]);
    let fb_local_missing_cap = local_profile(0x2003, &["text"]);
    let fb_cloud = make_profile(
        0x2004,
        1,
        "approved_remote",
        "https://api.openai.com/v1",
        "openai",
        &["text", "tools"],
        300_000,
        None,
    );

    let pref_primary = PreferredProfileRef::from_configured(&primary);
    let pref_fb_ok = PreferredProfileRef::from_configured(&fb_local_ok);
    let pref_fb_nocap = PreferredProfileRef::from_configured(&fb_local_missing_cap);
    let pref_fb_cloud = PreferredProfileRef::from_configured(&fb_cloud);

    // Verification directe de authorized_fallbacks (ordre, doublon, non-objet, absent).
    let permitted = vec![pref_fb_ok.clone(), pref_fb_nocap.clone()];
    assert!(!authorized_fallbacks(&json!({}), &permitted));
    assert!(!authorized_fallbacks(
        &json!({"fallback_profiles": ["pas-un-objet"]}),
        &permitted
    ));
    assert!(authorized_fallbacks(
        &json!({"fallback_profiles": []}),
        &permitted
    ));
    assert!(authorized_fallbacks(
        &json!({"fallback_profiles": [&pref_fb_ok, &pref_fb_nocap]}),
        &permitted
    ));
    // Reordonnancement et doublon interdits.
    assert!(!authorized_fallbacks(
        &json!({"fallback_profiles": [&pref_fb_nocap, &pref_fb_ok]}),
        &permitted
    ));
    assert!(!authorized_fallbacks(
        &json!({"fallback_profiles": [&pref_fb_ok, &pref_fb_ok]}),
        &permitted
    ));

    let project = ProjectId::from_u128(0x2099);
    let workflow = json!({
        "schema_version": "unleash.workflow.v1",
        "budget": {
            "max_llm_calls": 6,
            "max_output_tokens": 200,
            "max_cost_microusd": 15_000,
            "max_duration_seconds": 50
        },
        "body": {"kind": "task", "id": "t1", "max_attempts": 1, "timeout_seconds": 30}
    });

    let (published, _) = build_published_version(
        "policy.fb",
        1,
        &[
            pref_primary.clone(),
            pref_fb_ok.clone(),
            pref_fb_nocap.clone(),
            pref_fb_cloud.clone(),
        ],
        &["text", "tools"],
        &[pref_fb_ok.clone(), pref_fb_nocap, pref_fb_cloud],
    );

    let p_clone = primary.clone();
    let fb1 = fb_local_ok.clone();
    let fb2 = fb_local_missing_cap.clone();
    let fb3 = fb_cloud.clone();
    let pub_clone = published.clone();
    let (no_fb_fallbacks, outsider_rejected, filtered_fallbacks) = store
        .execute_in_writer_tx(WriteCriticality::Normal, move |tx, _| {
            let auth = crate::commands::read_daemon_state_tx(tx)?.authority_generation;
            for p in [&p_clone, &fb1, &fb2, &fb3] {
                seed_provider_profile_row(tx, auth, p);
            }

            // fallback_allowed = false -> aucun repli retenu.
            let no_fb_policy = PinnedRolePolicy {
                scope: SettingsScopeKind::User,
                scope_id: "default".to_owned(),
                rule: RolePolicy {
                    policy_ref: PolicyRef {
                        id: ModelPolicyId::new("policy.fb")?,
                        version: 1,
                    },
                    required_capabilities: vec!["text".to_owned(), "tools".to_owned()],
                    fallback_allowed: false,
                },
                published: pub_clone.clone(),
            };
            let c_none =
                no_fb_policy.constraints(tx, (auth, project), &p_clone, &workflow, ("t1", 1))?;

            // Profil primaire non autorise -> ModelConfigurationConflict.
            let outsider = local_profile(0x2999, &["text", "tools"]);
            let outsider_err = no_fb_policy
                .constraints(tx, (auth, project), &outsider, &workflow, ("t1", 1))
                .is_err();

            // fallback_allowed = true : seul fb_local_ok survit (fb_local_missing_cap manque 'tools',
            // fb_cloud est interdit en repli d'un primaire local_only).
            let with_fb_policy = PinnedRolePolicy {
                rule: RolePolicy {
                    fallback_allowed: true,
                    ..no_fb_policy.rule
                },
                ..no_fb_policy
            };
            let c_filtered =
                with_fb_policy.constraints(tx, (auth, project), &p_clone, &workflow, ("t1", 1))?;
            Ok((c_none.fallbacks, outsider_err, c_filtered.fallbacks))
        })
        .unwrap();
    store.shutdown().unwrap();

    assert!(no_fb_fallbacks.is_empty());
    assert!(outsider_rejected);
    assert_eq!(filtered_fallbacks, vec![pref_fb_ok]);
}

#[test]
fn cldut_026_verify_bundle_et_task_limits_rejettent_duree_nulle_et_alterations() {
    let profile = local_profile(0x3001, &["text"]);
    let pref = PreferredProfileRef::from_configured(&profile);
    let (published, _) = build_published_version("policy.v", 1, &[pref.clone()], &["text"], &[]);
    let policy = PinnedRolePolicy {
        scope: SettingsScopeKind::User,
        scope_id: "default".to_owned(),
        rule: RolePolicy {
            policy_ref: PolicyRef {
                id: ModelPolicyId::new("policy.v").unwrap(),
                version: 1,
            },
            required_capabilities: vec!["text".to_owned()],
            fallback_allowed: false,
        },
        published,
    };

    // task_limits : generation_timeout_ms < 1000 tronque a 0s -> refuse.
    let workflow = json!({
        "schema_version": "unleash.workflow.v1",
        "budget": {
            "max_llm_calls": 4,
            "max_output_tokens": 128,
            "max_cost_microusd": 10_000,
            "max_duration_seconds": 30
        },
        "body": {"kind": "task", "id": "n1", "max_attempts": 1, "timeout_seconds": 20}
    });
    assert!(task_limits(&workflow, ("n1", 1), policy.published.limits(), 999).is_err());

    let ceiling = task_limits(&workflow, ("n1", 1), policy.published.limits(), 60_000).unwrap();
    let constraints = ModelConstraints {
        limits: ceiling,
        fallbacks: vec![],
    };

    // Bundle valide de reference.
    let effective = json!({
        "preferred_profile_ref": pref,
        "required_capabilities": ["text"],
        "fallback_profiles": [],
        "limits": ceiling,
        "role_model_policy": policy.snapshot(),
    });
    let valid_bundle = json!({
        "role_model_policy": policy.snapshot(),
        "allowed_model_policy_hash": canonical_sha256(&effective).unwrap(),
        "effective_model_policy": effective,
        "limits": ceiling,
    });
    policy
        .verify_bundle(&profile, &valid_bundle, &constraints)
        .unwrap();

    // Profil non autorise par la politique -> refuse meme avec bundle intact.
    let other_profile = local_profile(0x3002, &["text"]);
    assert!(
        policy
            .verify_bundle(&other_profile, &valid_bundle, &constraints)
            .is_err()
    );

    // Alteration de role_model_policy dans le bundle.
    let mut bad_snap = valid_bundle.clone();
    bad_snap["role_model_policy"]["scope_id"] = json!("autre");
    assert!(
        policy
            .verify_bundle(&profile, &bad_snap, &constraints)
            .is_err()
    );

    // Divergence entre effective.limits et bundle.limits.
    let mut bad_eff_limits = valid_bundle.clone();
    bad_eff_limits["effective_model_policy"]["limits"]["max_llm_calls"] = json!(1);
    bad_eff_limits["allowed_model_policy_hash"] =
        json!(canonical_sha256(&bad_eff_limits["effective_model_policy"]).unwrap());
    assert!(
        policy
            .verify_bundle(&profile, &bad_eff_limits, &constraints)
            .is_err()
    );

    // Divergence de effective.role_model_policy.
    let mut bad_eff_role = valid_bundle.clone();
    bad_eff_role["effective_model_policy"]["role_model_policy"]["scope_id"] = json!("pirate");
    bad_eff_role["allowed_model_policy_hash"] =
        json!(canonical_sha256(&bad_eff_role["effective_model_policy"]).unwrap());
    assert!(
        policy
            .verify_bundle(&profile, &bad_eff_role, &constraints)
            .is_err()
    );

    // Divergence de effective.preferred_profile_ref.
    let mut bad_eff_pref = valid_bundle.clone();
    bad_eff_pref["effective_model_policy"]["preferred_profile_ref"] =
        json!(PreferredProfileRef::from_configured(&other_profile));
    bad_eff_pref["allowed_model_policy_hash"] =
        json!(canonical_sha256(&bad_eff_pref["effective_model_policy"]).unwrap());
    assert!(
        policy
            .verify_bundle(&profile, &bad_eff_pref, &constraints)
            .is_err()
    );

    // Hash allowed_model_policy_hash falsifie.
    let mut bad_hash = valid_bundle.clone();
    bad_hash["allowed_model_policy_hash"] = json!(Sha256Digest::from_bytes(b"mauvais-hash"));
    assert!(
        policy
            .verify_bundle(&profile, &bad_hash, &constraints)
            .is_err()
    );

    // Duree effective 0 interdite.
    let zero_dur = ModelPolicyLimits {
        max_duration_seconds: 0,
        ..ceiling
    };
    let eff_zero = json!({
        "preferred_profile_ref": pref,
        "required_capabilities": ["text"],
        "fallback_profiles": [],
        "limits": zero_dur,
        "role_model_policy": policy.snapshot(),
    });
    let bundle_zero = json!({
        "role_model_policy": policy.snapshot(),
        "allowed_model_policy_hash": canonical_sha256(&eff_zero).unwrap(),
        "effective_model_policy": eff_zero,
        "limits": zero_dur,
    });
    assert!(
        policy
            .verify_bundle(&profile, &bundle_zero, &constraints)
            .is_err()
    );
}

#[test]
fn cldut_026_file_attente_rejet_revocation_portee_et_snapshot_falsifie() {
    let dir = tempdir().unwrap();
    let store = UnleashStore::open(StoreConfig::new(dir.path())).unwrap();
    let profile = local_profile(0x4001, &["text"]);
    let pref = PreferredProfileRef::from_configured(&profile);
    let project = ProjectId::from_u128(0x4010);
    let other_project = ProjectId::from_u128(0x4011);

    let (pub_user, fact_user) =
        build_published_version("policy.q.user", 1, &[pref.clone()], &["text"], &[]);
    let (pub_proj, fact_proj) =
        build_published_version("policy.q.proj", 1, &[pref], &["text"], &[]);

    let user_snap = serde_json::to_value(PolicySnapshot {
        scope_kind: "user",
        scope_id: "default",
        version: &pub_user,
    })
    .unwrap();
    let proj_snap = serde_json::to_value(PolicySnapshot {
        scope_kind: "project",
        scope_id: &project.to_string(),
        version: &pub_proj,
    })
    .unwrap();

    let bundle_user = json!({"role_model_policy": user_snap});
    let bundle_proj = json!({"role_model_policy": proj_snap});
    let hash_user = store_json_in_cas(&store, &bundle_user, "bundle", "b-user");
    let hash_proj = store_json_in_cas(&store, &bundle_proj, "bundle", "b-proj");
    let hash_missing = Sha256Digest::from_bytes(b"objet-absent-du-cas");

    let cfg = store.config().clone();
    let checks = store
        .execute_in_writer_tx(WriteCriticality::Normal, move |tx, _| {
            seed_settings_policy(tx, "user", "default", &json!([fact_user]));
            seed_settings_policy(tx, "project", &project.to_string(), &json!([fact_proj]));

            let mut cache = QueuedRolePolicies::default();
            let bad_digest = cache.allows_admission(tx, &cfg, "pas-un-digest", None)?;
            let missing_cas =
                cache.allows_admission(tx, &cfg, &hash_missing.as_prefixed_str(), None)?;
            let empty_bundle = cache.retained_bundle_is_active(tx, &json!({}), None)?;
            let bad_shape = cache.retained_bundle_is_active(
                tx,
                &json!({"role_model_policy": "invalide"}),
                None,
            )?;

            let mut wrong_user_scope = bundle_user.clone();
            wrong_user_scope["role_model_policy"]["scope_id"] = json!("autre");
            let wrong_user = cache.retained_bundle_is_active(tx, &wrong_user_scope, None)?;

            let mut repo_scope = bundle_user.clone();
            repo_scope["role_model_policy"]["scope_kind"] = json!("repository");
            let repo_res = cache.retained_bundle_is_active(tx, &repo_scope, Some(project))?;

            let wrong_proj = cache.allows_admission(
                tx,
                &cfg,
                &hash_proj.as_prefixed_str(),
                Some(other_project),
            )?;

            let ok_user_1 = cache.allows_admission(tx, &cfg, &hash_user.as_prefixed_str(), None)?;
            let ok_user_2 = cache.allows_admission(tx, &cfg, &hash_user.as_prefixed_str(), None)?;
            let ok_proj =
                cache.allows_admission(tx, &cfg, &hash_proj.as_prefixed_str(), Some(project))?;

            let mut tampered = bundle_user.clone();
            tampered["role_model_policy"]["limits"]["max_llm_calls"] = json!(999);
            let tampered_res = cache.retained_bundle_is_active(tx, &tampered, None)?;

            let revoked_history = json!([
                fact_user,
                {
                    "kind": "revoked",
                    "policy_id": "policy.q.user",
                    "version": 1,
                    "revocation": {
                        "principal_id": "uid:501",
                        "command_receipt_id": ReceiptId::from_u128(0xA002)
                    }
                }
            ]);
            seed_settings_policy(tx, "user", "default", &revoked_history);
            let mut fresh = QueuedRolePolicies::default();
            let after_revoke =
                fresh.allows_admission(tx, &cfg, &hash_user.as_prefixed_str(), None)?;

            Ok([
                bad_digest,
                missing_cas,
                empty_bundle,
                bad_shape,
                wrong_user,
                repo_res,
                wrong_proj,
                ok_user_1,
                ok_user_2,
                ok_proj,
                tampered_res,
                after_revoke,
            ])
        })
        .unwrap();
    store.shutdown().unwrap();

    assert_eq!(
        checks,
        [
            false, false, false, false, false, false, false, true, true, true, false, false
        ]
    );
}

#[test]
fn cldut_026_resolution_role_epingle_et_source_conversation_portees() {
    let dir = tempdir().unwrap();
    let store = UnleashStore::open(StoreConfig::new(dir.path())).unwrap();
    let profile_ok = local_profile(0x5001, &["text"]);
    let profile_ko = local_profile(0x5002, &["text"]);
    let pref_ok = PreferredProfileRef::from_configured(&profile_ok);
    let project = ProjectId::from_u128(0x5010);
    let other_project = ProjectId::from_u128(0x5011);
    let assign_global = Uuid::from_u128(0x5020);
    let assign_proj = Uuid::from_u128(0x5021);
    let assign_bad_pol = Uuid::from_u128(0x5022);
    let agent_global = AgentId::from_u128(0x5030);
    let agent_proj = AgentId::from_u128(0x5031);
    let agent_none = AgentId::from_u128(0x5032);

    let (_, fact_user) =
        build_published_version("policy.res.user", 1, &[pref_ok.clone()], &["text"], &[]);
    let (_, fact_proj) = build_published_version("policy.res.proj", 1, &[pref_ok], &["text"], &[]);

    let role_global_doc = json!({
        "model_policy": {
            "policy_ref": {"id": "policy.res.user", "version": 1},
            "required_capabilities": ["text"],
            "fallback_allowed": false
        }
    });
    let role_proj_doc = json!({
        "model_policy": {
            "policy_ref": {"id": "policy.res.proj", "version": 1},
            "required_capabilities": ["text"],
            "fallback_allowed": false
        }
    });
    let role_bad_ref_doc = json!({
        "model_policy": {
            "policy_ref": "pas-un-objet",
            "required_capabilities": ["text"],
            "fallback_allowed": false
        }
    });

    let h_global = store_json_in_cas(&store, &role_global_doc, "registry_version", "rv-global");
    let h_proj = store_json_in_cas(&store, &role_proj_doc, "registry_version", "rv-proj");
    let h_bad = store_json_in_cas(&store, &role_bad_ref_doc, "registry_version", "rv-bad");

    let cfg = store.config().clone();
    let res = store
        .execute_in_writer_tx(WriteCriticality::Normal, move |tx, now| {
            let ts = now.as_i64();
            let auth = crate::commands::read_daemon_state_tx(tx)?.authority_generation;
            tx.execute(
                "INSERT INTO principals(principal_id, principal_kind, actor_id, state, created_at_ms)
                 VALUES('uid:501', 'user', 'uid:501', 'active', ?1)",
                [ts],
            )?;
            tx.execute(
                "INSERT INTO projects(project_id, name, weight, state, revision, created_at_ms, updated_at_ms)
                 VALUES(?1, 'Proj Role Policy', 1, 'active', 1, ?2, ?2)",
                params![project.to_string(), ts],
            )?;
            tx.execute(
                "INSERT INTO discovery_receipts(discovery_receipt_id, authority_generation, decision, content_hash, created_at_ms)
                 VALUES('dr-1', ?1, 'accepted', ?2, ?3)",
                params![auth.to_string(), h_global.as_prefixed_str(), ts],
            )?;
            tx.execute(
                "INSERT INTO evaluation_reports(evaluation_report_id, subject_kind, subject_id, required_checks, judge_policy, result, content_hash, created_at_ms)
                 VALUES('er-1', 'role', 'rv-global', '[]', 'strict', 'passed', ?1, ?2)",
                params![h_global.as_prefixed_str(), ts],
            )?;
            seed_settings_policy(tx, "user", "default", &json!([fact_user]));
            seed_settings_policy(tx, "project", &project.to_string(), &json!([fact_proj]));

            for (rv_id, scope_kind, owner, hash, assign_id) in [
                ("rv-global", "global", "global", h_global, assign_global),
                (
                    "rv-proj",
                    "project",
                    &project.to_string(),
                    h_proj,
                    assign_proj,
                ),
                ("rv-bad", "global", "global", h_bad, assign_bad_pol),
            ] {
                tx.execute(
                    "INSERT INTO registry_entries(entry_kind, scope_kind, scope_owner_key, entry_id, state, revision)
                     VALUES('role', ?1, ?2, ?3, 'active', 1)",
                    params![scope_kind, owner, rv_id],
                )?;
                tx.execute(
                    "INSERT INTO registry_versions
                     (registry_version_id, entry_kind, scope_kind, scope_owner_key, entry_id, version,
                      schema_version, content_hash, publication_state, author_principal_id,
                      discovery_receipt_id, evaluation_report_id, published_at_ms)
                     VALUES (?1, 'role', ?2, ?3, ?1, 1, 1, ?4, 'published', 'uid:501', 'dr-1', 'er-1', ?5)",
                    params![rv_id, scope_kind, owner, hash.as_prefixed_str(), ts],
                )?;
                tx.execute(
                    "INSERT INTO object_references
                     (reference_id, object_hash, owner_kind, owner_id, source_field, state)
                     VALUES (?1, ?2, 'mission_assignment', ?3, 'role_version_id', 'live')",
                    params![
                        format!("ma-ref-{rv_id}"),
                        hash.as_prefixed_str(),
                        assign_id.to_string()
                    ],
                )?;
            }

            let p_g_scope =
                PinnedRolePolicy::resolve(tx, &cfg, ("rv-global", assign_global), project)?.scope;
            let p_p_scope =
                PinnedRolePolicy::resolve(tx, &cfg, ("rv-proj", assign_proj), project)?.scope;
            let cross_proj_err =
                PinnedRolePolicy::resolve(tx, &cfg, ("rv-proj", assign_proj), other_project)
                    .is_err();
            let bad_ref_err =
                PinnedRolePolicy::resolve(tx, &cfg, ("rv-bad", assign_bad_pol), project).is_err();

            // Conversation role source : attacher deux agents par mission_assignments actifs.
            tx.execute(
                "INSERT INTO agents(agent_id, level, project_id, state, revision)
                 VALUES(?1, 'N', ?3, 'active', 1), (?2, 'N', ?3, 'active', 1)",
                params![agent_global.to_string(), agent_proj.to_string(), project.to_string()],
            )?;
            tx.execute(
                "INSERT INTO missions(mission_id, project_id, owner_kind, owner_user_id, completion_policy, state, revision)
                 VALUES('m1', ?1, 'user', 'uid:501', 'human', 'active', 1),
                       ('m2', ?1, 'user', 'uid:501', 'human', 'active', 1)",
                [project.to_string()],
            )?;
            tx.execute(
                "INSERT INTO mission_assignments(assignment_id, mission_id, agent_id, role_version_id, scope_id, scope_revision, assignment_epoch, state, revision)
                 VALUES ('a1', 'm1', ?1, 'rv-global', 'scope-1', 1, 1, 'active', 1),
                        ('a2', 'm2', ?2, 'rv-proj', 'scope-2', 1, 1, 'active', 1)",
                params![agent_global.to_string(), agent_proj.to_string()],
            )?;

            let no_role_err =
                resolve_conversation_role_source(tx, &cfg, agent_none, None, &profile_ok).is_err();
            let conv_g =
                resolve_conversation_role_source(tx, &cfg, agent_global, None, &profile_ok)?;
            let bad_prof_err =
                resolve_conversation_role_source(tx, &cfg, agent_global, None, &profile_ko)
                    .is_err();
            let conv_p =
                resolve_conversation_role_source(tx, &cfg, agent_proj, Some(project), &profile_ok)?;
            let wrong_conv_proj_err = resolve_conversation_role_source(
                tx,
                &cfg,
                agent_proj,
                Some(other_project),
                &profile_ok,
            )
            .is_err();

            Ok((
                p_g_scope,
                p_p_scope,
                cross_proj_err,
                bad_ref_err,
                no_role_err,
                conv_g,
                bad_prof_err,
                conv_p,
                wrong_conv_proj_err,
            ))
        })
        .unwrap();
    store.shutdown().unwrap();

    assert_eq!(res.0, SettingsScopeKind::User);
    assert_eq!(res.1, SettingsScopeKind::Project);
    assert!(res.2);
    assert!(res.3);
    assert!(res.4);
    assert_eq!(res.5["kind"], "conversation_role_source");
    assert_eq!(res.5["role_version_id"], "rv-global");
    assert!(res.6);
    assert_eq!(res.7["role_version_id"], "rv-proj");
    assert!(res.8);
}
