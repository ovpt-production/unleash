// SPDX-License-Identifier: Apache-2.0
//! CLDB-639 : une erreur de lecture du depot avant update-ref doit echouer en ResourceBusy
//! reessayable et liberer le bail, sans jamais passer en outcome_unknown.

#![allow(
    clippy::doc_markdown,
    clippy::too_many_lines,
    clippy::uninlined_format_args
)]
use std::path::Path;
use std::process::Command;
use std::sync::Arc;

use rusqlite::params;
use serde_json::{Value, json};
use unleash_domain::{ActorId, CommandId, ProjectId, RequestId, Revision};
use unleash_protocol::dto::PublishIntegrationPayload;
use unleash_protocol::{
    CommandEnvelope, ErrorCode, GitObjectFormat, GitObjectId, ProtocolVersion, ReasonCode,
    RetryClass,
};
use unleash_store::{
    DirectIntegrationTarget, IntegrationTargetPrecondition, PreparedIntegrationCandidateInput,
    ProjectRepositorySpec, StoreConfig, StoreError, UnleashStore, WriteCriticality,
};

use super::integration_publish::{
    execute_ref_cas_with_observer, finalize_integration_publish,
    prepare_and_record_integration_intent_tx, reobserve_post_cas_real,
};
use super::primitives::compute_wire_digest;
use crate::git_inspector;

fn git_cmd(repo: &Path, args: &[&str]) -> String {
    let out = Command::new("git")
        .arg("-C")
        .arg(repo)
        .env("GIT_AUTHOR_NAME", "Test")
        .env("GIT_AUTHOR_EMAIL", "t@example.com")
        .env("GIT_COMMITTER_NAME", "Test")
        .env("GIT_COMMITTER_EMAIL", "t@example.com")
        .args(args)
        .output()
        .expect("run git");
    assert!(out.status.success(), "git {:?} failed", args);
    String::from_utf8_lossy(&out.stdout).trim().to_owned()
}

#[test]
fn cldb_639_depot_illisible_avant_update_ref_echoue_sans_verrouiller_bail() {
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    let repo_dir = tempfile::tempdir().unwrap();
    let repo = repo_dir.path().to_path_buf();
    git_cmd(&repo, &["init", "--object-format=sha1", "-b", "main"]);
    std::fs::write(
        repo.join("a.txt"),
        b"v1
",
    )
    .unwrap();
    git_cmd(&repo, &["add", "a.txt"]);
    git_cmd(&repo, &["commit", "-m", "base"]);
    let old_oid = GitObjectId::parse(
        GitObjectFormat::Sha1,
        &git_cmd(&repo, &["rev-parse", "HEAD"]),
    )
    .unwrap();
    let target_pre = "refs/heads/cldb639-pre";
    let target_post = "refs/heads/cldb639-post";
    git_cmd(&repo, &["update-ref", target_pre, &old_oid.hex]);
    git_cmd(&repo, &["update-ref", target_post, &old_oid.hex]);
    std::fs::write(
        repo.join("a.txt"),
        b"v2
",
    )
    .unwrap();
    git_cmd(&repo, &["add", "a.txt"]);
    git_cmd(&repo, &["commit", "-m", "v2"]);
    let new_oid = GitObjectId::parse(
        GitObjectFormat::Sha1,
        &git_cmd(&repo, &["rev-parse", "HEAD"]),
    )
    .unwrap();

    let data_dir = tempfile::tempdir().unwrap();
    let store = Arc::new(UnleashStore::open(StoreConfig::new(data_dir.path())).unwrap());
    store.initialize_daemon_principals().unwrap();
    let auth = store.daemon_state().unwrap().authority_generation;
    let actor_str = "user:cldb639";
    let actor_id = ActorId::new(actor_str).unwrap();
    let project_id = ProjectId::from_u128(0x6390_0001);
    store
        .register_principal(actor_str, "user", actor_str)
        .unwrap();
    let repos_json = serde_json::to_string(&vec![ProjectRepositorySpec {
        repo_id: String::from("repo-639"),
        root_path: repo.to_string_lossy().into_owned(),
        default_branch: None,
    }])
    .unwrap();
    store
        .execute_in_writer_tx(WriteCriticality::Normal, move |tx, now| {
            tx.execute(
                "INSERT INTO projects(project_id, name, state, repositories_json, created_at_ms, revision)
                 VALUES(?1, 'CLDB639', 'active', ?2, ?3, 1)",
                params![project_id.to_string(), repos_json, now.as_i64()],
            )?;
            Ok(())
        })
        .unwrap();
    let base_inv = rt.block_on(git_inspector::collect(&repo, None)).unwrap();

    let rec_pre = store
        .record_prepared_integration_candidate(PreparedIntegrationCandidateInput {
            project_id,
            expected_project_revision: Revision::new(1),
            repo_id: String::from("repo-639"),
            target: DirectIntegrationTarget {
                ref_name: target_pre.to_owned(),
                precondition: IntegrationTargetPrecondition::ObservedOid(old_oid.clone()),
                git_profile_digest: base_inv.git_profile_digest,
            },
            source_oid: old_oid.clone(),
            new_oid: new_oid.clone(),
        })
        .unwrap();
    let rec_post = store
        .record_prepared_integration_candidate(PreparedIntegrationCandidateInput {
            project_id,
            expected_project_revision: Revision::new(1),
            repo_id: String::from("repo-639"),
            target: DirectIntegrationTarget {
                ref_name: target_post.to_owned(),
                precondition: IntegrationTargetPrecondition::ObservedOid(old_oid.clone()),
                git_profile_digest: base_inv.git_profile_digest,
            },
            source_oid: old_oid.clone(),
            new_oid: new_oid.clone(),
        })
        .unwrap();

    let cmd_pre = CommandEnvelope {
        protocol_version: ProtocolVersion,
        request_id: RequestId::from_u128(0x6391_0001),
        command_id: CommandId::from_u128(0x6391_0001),
        authority_generation: auth,
        actor_ref: Some(actor_str.to_owned()),
        project_id: Some(project_id),
        aggregate_id: rec_pre.candidate_id.as_uuid(),
        expected_revision: Revision::INITIAL,
        command_type: String::from("PublishIntegration"),
        payload: json!({
            "candidate_id": rec_pre.candidate_id.to_string(),
            "target_ref": target_pre,
            "repo_id": "repo-639",
            "expected_target_oid": old_oid
        })
        .as_object()
        .cloned()
        .unwrap(),
    };
    let payload_pre: PublishIntegrationPayload =
        serde_json::from_value(Value::Object(cmd_pre.payload.clone())).unwrap();
    let digest_pre = compute_wire_digest(&cmd_pre).unwrap();
    let prep_pre = prepare_and_record_integration_intent_tx(
        &store,
        &cmd_pre,
        &actor_id,
        actor_str,
        digest_pre,
        &payload_pre,
        rec_pre.candidate_id,
        None,
    )
    .unwrap()
    .unwrap();

    let git_dir = repo.join(".git");
    let hidden_git = repo.join(".git-hidden-639");
    std::fs::rename(&git_dir, &hidden_git).unwrap();
    let outcome_pre = rt.block_on(execute_ref_cas_with_observer(
        &repo,
        target_pre,
        Some(&old_oid),
        &new_oid,
        reobserve_post_cas_real,
    ));
    std::fs::rename(&hidden_git, &git_dir).unwrap();

    let err_pre = finalize_integration_publish(
        &store,
        &cmd_pre,
        &actor_id,
        actor_str,
        digest_pre,
        &prep_pre,
        outcome_pre,
    )
    .unwrap_err()
    .0;
    assert_eq!(
        err_pre.code,
        ErrorCode::ResourceBusy,
        "CLDB-639 : une erreur de lecture pre-update-ref doit renvoyer ResourceBusy (obtenu: {err_pre:?})"
    );
    assert_eq!(
        err_pre.retry_class,
        RetryClass::AfterRefresh,
        "CLDB-639 : l erreur pre-update-ref doit etre reessayable AfterRefresh"
    );
    let (pub_st, lease_st): (String, String) = store
        .read_snapshot(|conn, _| {
            conn.query_row(
                "SELECT p.state, l.state
                   FROM integration_publications p
                   JOIN resource_leases l ON l.lease_id = p.lease_id
                  WHERE p.publication_id = ?1",
                [&prep_pre.publication_id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .map_err(StoreError::from_rusqlite)
        })
        .unwrap();
    assert_eq!(
        pub_st, "failed",
        "CLDB-639 : l essai pre-update-ref doit passer a failed (obtenu: {pub_st})"
    );
    assert_eq!(
        lease_st, "released",
        "CLDB-639 : le bail doit etre libere apres echec de lecture pre-update-ref (obtenu: {lease_st})"
    );

    let cmd_post = CommandEnvelope {
        protocol_version: ProtocolVersion,
        request_id: RequestId::from_u128(0x6391_0002),
        command_id: CommandId::from_u128(0x6391_0002),
        authority_generation: auth,
        actor_ref: Some(actor_str.to_owned()),
        project_id: Some(project_id),
        aggregate_id: rec_post.candidate_id.as_uuid(),
        expected_revision: Revision::INITIAL,
        command_type: String::from("PublishIntegration"),
        payload: json!({
            "candidate_id": rec_post.candidate_id.to_string(),
            "target_ref": target_post,
            "repo_id": "repo-639",
            "expected_target_oid": old_oid
        })
        .as_object()
        .cloned()
        .unwrap(),
    };
    let payload_post: PublishIntegrationPayload =
        serde_json::from_value(Value::Object(cmd_post.payload.clone())).unwrap();
    let digest_post = compute_wire_digest(&cmd_post).unwrap();
    let prep_post = prepare_and_record_integration_intent_tx(
        &store,
        &cmd_post,
        &actor_id,
        actor_str,
        digest_post,
        &payload_post,
        rec_post.candidate_id,
        None,
    )
    .unwrap()
    .unwrap();
    let outcome_post = rt.block_on(execute_ref_cas_with_observer(
        &repo,
        target_post,
        Some(&old_oid),
        &new_oid,
        |_, _, _| async { Err(String::from("reobservation indisponible")) },
    ));
    let err_post = finalize_integration_publish(
        &store,
        &cmd_post,
        &actor_id,
        actor_str,
        digest_post,
        &prep_post,
        outcome_post,
    )
    .unwrap_err()
    .0;
    assert_eq!(err_post.code, ErrorCode::OutcomeUnknown);
    assert_eq!(err_post.reason_code, Some(ReasonCode::GitOutcomeUnknown));
    let (pub_st2, lease_st2): (String, String) = store
        .read_snapshot(|conn, _| {
            conn.query_row(
                "SELECT p.state, l.state
                   FROM integration_publications p
                   JOIN resource_leases l ON l.lease_id = p.lease_id
                  WHERE p.publication_id = ?1",
                [&prep_post.publication_id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .map_err(StoreError::from_rusqlite)
        })
        .unwrap();
    assert_eq!(pub_st2, "outcome_unknown");
    assert_eq!(lease_st2, "held");
}
