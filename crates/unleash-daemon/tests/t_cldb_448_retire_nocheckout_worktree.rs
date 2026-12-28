// SPDX-License-Identifier: Apache-2.0
//! CLDB-448 : un worktree créé avec --no-checkout par PrepareIntegration doit pouvoir être retiré.
#![allow(clippy::doc_markdown, clippy::similar_names, clippy::too_many_lines)]
#![allow(
    clippy::unwrap_used,
    clippy::panic,
    reason = "Harnais d'intégration IPC isolé CLDB-448"
)]

#[allow(
    dead_code,
    reason = "Fixture partagée avec t_f010_prepare_integration_ipc"
)]
#[path = "support/cldb_448_fx.rs"]
mod fixture;
#[allow(dead_code, reason = "Fixture partagée de workflow")]
#[path = "../../unleash-store/tests/support/workflow_run.rs"]
mod workflow_run;

use std::path::Path;

use serde_json::json;
use unleash_client::ClientError;
use unleash_domain::{CommandId, RequestId, Revision};
use unleash_protocol::{CommandEnvelope, ProtocolVersion, ReasonCode, ReceiptState};
use uuid::Uuid;

use fixture::{IntegrationFixture, REPO_ID, TARGET_REF, TestResult};

#[tokio::test]
async fn cldb_448_retire_worktree_nocheckout_prepare_et_publie_puis_refuse_copie_modifiee()
-> TestResult {
    // 1. Cas nominal : PrepareIntegration -> PublishIntegration -> RetireWorktree réussit
    //    sur le worktree --no-checkout jamais matérialisé (contenant uniquement .git).
    let fx = IntegrationFixture::new().await?;
    let (daemon, mut client) = fx.start().await?;
    let (prepare_cmd, _) = fx.prepare_command(&mut client).await?;
    let project_id = prepare_cmd.project_id;
    let prep_receipt = client.send_command(&prepare_cmd).await?;
    assert_eq!(prep_receipt.state, ReceiptState::Completed);

    let cand_id = prep_receipt
        .result_ref
        .as_deref()
        .and_then(|r| r.strip_prefix("integration-candidate:"))
        .expect("result_ref candidat attendu");
    let cand_uuid = Uuid::parse_str(cand_id)?;

    let pub_cmd = CommandEnvelope {
        protocol_version: ProtocolVersion,
        request_id: RequestId::from_u128(0x4480_0001),
        command_id: CommandId::from_u128(0x4480_0001),
        authority_generation: client.hello().authority_generation,
        actor_ref: None,
        project_id,
        aggregate_id: cand_uuid,
        expected_revision: Revision::INITIAL,
        command_type: "PublishIntegration".to_owned(),
        payload: serde_json::from_value(json!({
            "target_ref": TARGET_REF,
            "candidate_id": cand_uuid.to_string(),
            "candidate_revision": 0,
            "repo_id": REPO_ID,
        }))?,
    };
    let pub_receipt = client.send_command(&pub_cmd).await?;
    assert_eq!(pub_receipt.state, ReceiptState::Completed);

    let wt = fx.managed_worktree(&mut client).await?;
    let wt_path = Path::new(&wt.path);
    let entries: Vec<String> = std::fs::read_dir(wt_path)?
        .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
        .collect();
    assert_eq!(entries, vec![".git"]);

    let wt_uuid = Uuid::parse_str(
        wt_path
            .file_name()
            .and_then(|n| n.to_str())
            .expect("nom de répertoire worktree UUID"),
    )?;
    let retire_cmd = CommandEnvelope {
        protocol_version: ProtocolVersion,
        request_id: RequestId::from_u128(0x4480_0002),
        command_id: CommandId::from_u128(0x4480_0002),
        authority_generation: client.hello().authority_generation,
        actor_ref: None,
        project_id,
        aggregate_id: wt_uuid,
        expected_revision: Revision::new(2),
        command_type: "RetireWorktree".to_owned(),
        payload: serde_json::from_value(json!({
            "worktree_id": wt_uuid.to_string(),
            "path": wt.path,
            "reason": "retrait après publication CLDB-448",
            "retention_policy": "keep_branch",
        }))?,
    };
    let retire_receipt = client.send_command(&retire_cmd).await.map_err(|err| {
        format!("CLDB-448: RetireWorktree doit réussir sur une copie --no-checkout intacte, reçu {err:?}")
    })?;
    assert_eq!(retire_receipt.state, ReceiptState::Completed);
    assert!(
        !wt_path.exists(),
        "CLDB-448: le dossier du worktree retiré doit être supprimé du disque"
    );
    drop(client);
    daemon.shutdown_graceful("CLDB-448 ok").await?;

    // 2. Témoin négatif : une copie --no-checkout dans laquelle un fichier a été écrit
    //    doit rester refusée en DirtyWorktree.
    let fx2 = IntegrationFixture::new().await?;
    let (daemon2, mut client2) = fx2.start().await?;
    let (prepare_cmd2, _) = fx2.prepare_command(&mut client2).await?;
    let project_id2 = prepare_cmd2.project_id;
    let prep2 = client2.send_command(&prepare_cmd2).await?;
    assert_eq!(prep2.state, ReceiptState::Completed);
    let wt2 = fx2.managed_worktree(&mut client2).await?;
    let wt2_path = Path::new(&wt2.path);
    std::fs::write(wt2_path.join("untracked_work.txt"), b"travail local")?;

    let wt2_uuid = Uuid::parse_str(
        wt2_path
            .file_name()
            .and_then(|n| n.to_str())
            .expect("nom de répertoire worktree UUID"),
    )?;
    let retire_dirty = CommandEnvelope {
        protocol_version: ProtocolVersion,
        request_id: RequestId::from_u128(0x4480_0003),
        command_id: CommandId::from_u128(0x4480_0003),
        authority_generation: client2.hello().authority_generation,
        actor_ref: None,
        project_id: project_id2,
        aggregate_id: wt2_uuid,
        expected_revision: Revision::new(2),
        command_type: "RetireWorktree".to_owned(),
        payload: serde_json::from_value(json!({
            "worktree_id": wt2_uuid.to_string(),
            "path": wt2.path,
            "reason": "test refus copie modifiée",
            "retention_policy": "keep_branch",
        }))?,
    };
    match client2.send_command(&retire_dirty).await {
        Err(ClientError::Remote(err)) => {
            assert_eq!(
                err.reason_code,
                Some(ReasonCode::DirtyWorktree),
                "CLDB-448: une copie contenant un fichier non committé doit être refusée en DirtyWorktree"
            );
        }
        other => panic!("CLDB-448: DirtyWorktree attendu pour copie modifiée, reçu {other:?}"),
    }
    assert!(wt2_path.exists());

    // 3. Témoin négatif index privé : même si seul .git est dans le dossier, un fichier index
    //    privé dans gitdir doit rester refusé en DirtyWorktree.
    std::fs::remove_file(wt2_path.join("untracked_work.txt"))?;
    let rt_status = tokio::process::Command::new("git")
        .current_dir(wt2_path)
        .args(["read-tree", "HEAD"])
        .status()
        .await?;
    assert!(rt_status.success());
    let retire_idx = CommandEnvelope {
        protocol_version: ProtocolVersion,
        request_id: RequestId::from_u128(0x4480_0004),
        command_id: CommandId::from_u128(0x4480_0004),
        authority_generation: client2.hello().authority_generation,
        actor_ref: None,
        project_id: project_id2,
        aggregate_id: wt2_uuid,
        expected_revision: Revision::new(2),
        command_type: "RetireWorktree".to_owned(),
        payload: serde_json::from_value(json!({
            "worktree_id": wt2_uuid.to_string(),
            "path": wt2.path,
            "reason": "test refus index privé présent",
            "retention_policy": "keep_branch",
        }))?,
    };
    match client2.send_command(&retire_idx).await {
        Err(ClientError::Remote(err)) => {
            assert_eq!(
                err.reason_code,
                Some(ReasonCode::DirtyWorktree),
                "CLDB-448: un worktree avec index privé présent doit rester refusé en DirtyWorktree"
            );
        }
        other => panic!("CLDB-448: DirtyWorktree attendu avec index privé, reçu {other:?}"),
    }

    // 4. Témoin négatif dépôt principal (.git répertoire) : supprimer tracked.txt et .git/index
    //    ne doit jamais classer le checkout principal comme Clean.
    let main_repo = std::path::PathBuf::from(fx2.repository_path()?);
    std::fs::remove_file(main_repo.join("tracked.txt"))?;
    std::fs::remove_file(main_repo.join(".git/index"))?;
    let inv: unleash_protocol::ListWorktreesResult = serde_json::from_value(
        client2
            .query(&unleash_protocol::QueryEnvelope {
                protocol_version: ProtocolVersion,
                request_id: RequestId::from_u128(0x4480_0005),
                project_id: project_id2,
                query_type: "ListWorktrees".to_owned(),
                payload: serde_json::Map::from_iter([("repo_id".to_owned(), json!(REPO_ID))]),
            })
            .await?
            .result,
    )?;
    let main_item = inv
        .items
        .iter()
        .find(|it| it.path == fx2.repository_path().unwrap())
        .expect("checkout principal attendu dans ListWorktrees");
    assert_eq!(
        main_item.dirty,
        unleash_protocol::WorktreeDirty::Dirty,
        "CLDB-448: le checkout principal (.git répertoire) vidé ne doit pas être classé Clean"
    );

    drop(client2);
    daemon2.shutdown_graceful("CLDB-448 dirty control").await?;
    Ok(())
}
