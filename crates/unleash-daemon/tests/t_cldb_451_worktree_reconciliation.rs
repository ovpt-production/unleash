// SPDX-License-Identifier: Apache-2.0
//! CLDB-451 : un échec de lecture pré-retrait ne doit pas condamner un worktree en
//! needs_reconciliation, et un worktree en needs_reconciliation (présent ou perdu) doit
//! pouvoir être clôturé par RetireWorktree.
#![allow(
    clippy::doc_markdown,
    clippy::expect_used,
    clippy::items_after_statements,
    clippy::similar_names,
    clippy::too_many_lines
)]
#![allow(
    clippy::unwrap_used,
    clippy::panic,
    reason = "Harnais d'intégration IPC isolé CLDB-451"
)]

#[allow(
    dead_code,
    reason = "Fixture partagée avec t_f010_prepare_integration_ipc"
)]
#[path = "support/cldb_451_fx.rs"]
mod fixture;
#[allow(dead_code, reason = "Fixture partagée de workflow")]
#[path = "../../unleash-store/tests/support/workflow_run.rs"]
mod workflow_run;

use std::path::Path;
use std::process::Command;

use serde_json::{Map, json};
use unleash_client::ClientError;
use unleash_domain::{CommandId, RequestId, Revision};
use unleash_protocol::{CommandEnvelope, ProtocolVersion, QueryEnvelope, ReasonCode, ReceiptState};
use uuid::Uuid;

use fixture::{IntegrationFixture, TestResult};

fn run_git(cwd: &Path, args: &[&str]) {
    let out = Command::new("git")
        .current_dir(cwd)
        .args(args)
        .output()
        .expect("git command");
    assert!(
        out.status.success(),
        "git {args:?} failed: {}",
        String::from_utf8_lossy(&out.stderr)
    );
}

#[tokio::test]
async fn cldb_451_echec_lecture_ne_condamne_pas_le_worktree_et_needs_reconciliation_a_une_sortie()
-> TestResult {
    // 1. Absence transitoire d'un worktree actif : le premier retrait échoue sans basculer
    //    l'état en needs_reconciliation ; au retour du dossier, le retrait réussit.
    let fx = IntegrationFixture::new().await?;
    let (daemon, mut client) = fx.start().await?;
    let (prepare_cmd, _) = fx.prepare_command(&mut client).await?;
    let project_id = prepare_cmd.project_id;
    let prep = client.send_command(&prepare_cmd).await?;
    assert_eq!(prep.state, ReceiptState::Completed);

    let wt = fx.managed_worktree(&mut client).await?;
    let wt_path = Path::new(&wt.path);
    // Matérialiser la copie pour isoler CLDB-451 du comportement --no-checkout.
    run_git(wt_path, &["reset", "--hard", "HEAD"]);
    let wt_uuid = Uuid::parse_str(
        wt_path
            .file_name()
            .and_then(|n| n.to_str())
            .expect("UUID worktree"),
    )?;

    let backup = wt_path.with_extension("moved-away");
    std::fs::rename(wt_path, &backup)?;

    let retire_absent = CommandEnvelope {
        protocol_version: ProtocolVersion,
        request_id: RequestId::from_u128(0x4510_0001),
        command_id: CommandId::from_u128(0x4510_0001),
        authority_generation: client.hello().authority_generation,
        actor_ref: None,
        project_id,
        aggregate_id: wt_uuid,
        expected_revision: Revision::new(2),
        command_type: "RetireWorktree".to_owned(),
        payload: serde_json::from_value(json!({
            "worktree_id": wt_uuid.to_string(),
            "path": wt.path,
            "reason": "essai pendant absence transitoire",
            "retention_policy": "keep_branch",
        }))?,
    };
    match client.send_command(&retire_absent).await {
        Err(ClientError::Remote(err)) => {
            assert_eq!(err.reason_code, Some(ReasonCode::GitOutcomeUnknown));
        }
        other => panic!("GitOutcomeUnknown attendu pendant absence transitoire, reçu {other:?}"),
    }

    let wt_after_err = client
        .query(&QueryEnvelope {
            protocol_version: ProtocolVersion,
            request_id: RequestId::from_u128(0x4510_0002),
            project_id,
            query_type: "GetWorktree".to_owned(),
            payload: Map::from_iter([("worktree_id".to_owned(), json!(wt_uuid.to_string()))]),
        })
        .await?;
    assert_eq!(
        wt_after_err.result.pointer("/state"),
        Some(&json!("active")),
        "CLDB-451: un refus de lecture avant tout effet ne doit pas écrire needs_reconciliation"
    );
    assert_eq!(
        wt_after_err.result.pointer("/revision"),
        Some(&json!(2)),
        "CLDB-451: la révision du worktree ne doit pas changer sur un refus de lecture"
    );

    // Le dossier revient : le retrait suivant à la même révision doit réussir.
    std::fs::rename(&backup, wt_path)?;
    let retire_ok = CommandEnvelope {
        protocol_version: ProtocolVersion,
        request_id: RequestId::from_u128(0x4510_0003),
        command_id: CommandId::from_u128(0x4510_0003),
        authority_generation: client.hello().authority_generation,
        actor_ref: None,
        project_id,
        aggregate_id: wt_uuid,
        expected_revision: Revision::new(2),
        command_type: "RetireWorktree".to_owned(),
        payload: serde_json::from_value(json!({
            "worktree_id": wt_uuid.to_string(),
            "path": wt.path,
            "reason": "retrait après retour du dossier",
            "retention_policy": "keep_branch",
        }))?,
    };
    let receipt = client
        .send_command(&retire_ok)
        .await
        .map_err(|e| format!("CLDB-451: le retrait après retour du dossier doit réussir: {e:?}"))?;
    assert_eq!(receipt.state, ReceiptState::Completed);
    assert!(!wt_path.exists());
    drop(client);
    daemon.shutdown_graceful("CLDB-451 part 1 ok").await?;

    // 2. Voie de sortie depuis needs_reconciliation sur une copie définitivement perdue :
    //    RetireWorktree doit déverrouiller/élaguer cette seule entrée et passer à retired.
    let fx2 = IntegrationFixture::new().await?;
    let (daemon2, mut client2) = fx2.start().await?;
    let (prepare_cmd2, _) = fx2.prepare_command(&mut client2).await?;
    let project_id2 = prepare_cmd2.project_id;
    let prep2 = client2.send_command(&prepare_cmd2).await?;
    assert_eq!(prep2.state, ReceiptState::Completed);

    let wt2 = fx2.managed_worktree(&mut client2).await?;
    let wt2_path = Path::new(&wt2.path);
    let wt2_uuid = Uuid::parse_str(
        wt2_path
            .file_name()
            .and_then(|n| n.to_str())
            .expect("UUID worktree 2"),
    )?;
    // Simuler une copie perdue déjà placée en needs_reconciliation (révision 2).
    std::fs::remove_dir_all(wt2_path)?;
    drop(client2);
    daemon2.shutdown_graceful("CLDB-451 seed needs_rec").await?;
    {
        let db_path = wt2_path
            .parent()
            .unwrap()
            .parent()
            .unwrap()
            .join("unleash-authority.db");
        let conn = rusqlite::Connection::open(&db_path)?;
        let changed = conn.execute(
            "UPDATE worktrees SET state = 'needs_reconciliation', revision = 3 WHERE worktree_id = ?1",
            [wt2_uuid.to_string()],
        )?;
        assert_eq!(changed, 1);
    }

    let (daemon3, mut client3) = fx2.start().await?;
    let retire_lost = CommandEnvelope {
        protocol_version: ProtocolVersion,
        request_id: RequestId::from_u128(0x4510_0004),
        command_id: CommandId::from_u128(0x4510_0004),
        authority_generation: client3.hello().authority_generation,
        actor_ref: None,
        project_id: project_id2,
        aggregate_id: wt2_uuid,
        expected_revision: Revision::new(3),
        command_type: "RetireWorktree".to_owned(),
        payload: serde_json::from_value(json!({
            "worktree_id": wt2_uuid.to_string(),
            "path": wt2.path,
            "reason": "clôture d'une copie perdue en needs_reconciliation",
            "retention_policy": "keep_branch",
        }))?,
    };
    let lost_receipt = client3.send_command(&retire_lost).await.map_err(|e| {
        format!("CLDB-451: RetireWorktree doit pouvoir clôturer une copie perdue en needs_reconciliation: {e:?}")
    })?;
    assert_eq!(lost_receipt.state, ReceiptState::Completed);

    let wt2_final = client3
        .query(&QueryEnvelope {
            protocol_version: ProtocolVersion,
            request_id: RequestId::from_u128(0x4510_0005),
            project_id: project_id2,
            query_type: "GetWorktree".to_owned(),
            payload: Map::from_iter([("worktree_id".to_owned(), json!(wt2_uuid.to_string()))]),
        })
        .await?;
    assert_eq!(wt2_final.result.pointer("/state"), Some(&json!("retired")));
    // L'entrée Git orpheline doit avoir été retirée de .git/worktrees.
    let admin_entries: Vec<_> = std::fs::read_dir(fx2.git_worktrees_path())
        .into_iter()
        .flatten()
        .flatten()
        .collect();
    assert!(
        admin_entries.is_empty(),
        "CLDB-451: l'entrée .git/worktrees de la copie perdue doit être élaguée, restant: {admin_entries:?}"
    );
    drop(client3);
    daemon3.shutdown_graceful("CLDB-451 part 2 ok").await?;

    // 3. Durcissement EACCES : un worktree sale en needs_reconciliation dont le répertoire parent
    //    est temporairement inaccessible (chmod 000 -> PermissionDenied) ne doit jamais être traité
    //    comme absent ni déverrouillé/élagué.
    struct RestoreMode(std::path::PathBuf, u32);
    impl Drop for RestoreMode {
        fn drop(&mut self) {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(&self.0, std::fs::Permissions::from_mode(self.1));
        }
    }
    let fx3 = IntegrationFixture::new().await?;
    let (daemon4, mut client4) = fx3.start().await?;
    let (prepare_cmd3, _) = fx3.prepare_command(&mut client4).await?;
    let project_id3 = prepare_cmd3.project_id;
    let prep3 = client4.send_command(&prepare_cmd3).await?;
    assert_eq!(prep3.state, ReceiptState::Completed);

    let wt3 = fx3.managed_worktree(&mut client4).await?;
    let wt3_path = Path::new(&wt3.path);
    run_git(wt3_path, &["reset", "--hard", "HEAD"]);
    std::fs::write(wt3_path.join("uncommitted_cldb451.txt"), b"travail local\n")?;
    let wt3_uuid = Uuid::parse_str(
        wt3_path
            .file_name()
            .and_then(|n| n.to_str())
            .expect("UUID worktree 3"),
    )?;
    drop(client4);
    daemon4.shutdown_graceful("CLDB-451 seed eacces").await?;
    {
        let db3 = wt3_path
            .parent()
            .unwrap()
            .parent()
            .unwrap()
            .join("unleash-authority.db");
        let conn3 = rusqlite::Connection::open(&db3)?;
        let changed = conn3.execute(
            "UPDATE worktrees SET state = 'needs_reconciliation', revision = 3 WHERE worktree_id = ?1",
            [wt3_uuid.to_string()],
        )?;
        assert_eq!(changed, 1);
    }

    let (daemon5, mut client5) = fx3.start().await?;
    let parent3 = wt3_path.parent().unwrap().to_path_buf();
    let orig_mode = {
        use std::os::unix::fs::PermissionsExt;
        std::fs::metadata(&parent3)?.permissions().mode() & 0o777
    };
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&parent3, std::fs::Permissions::from_mode(0o000))?;
    }
    let guard3 = RestoreMode(parent3.clone(), orig_mode);
    let retire_eacces = CommandEnvelope {
        protocol_version: ProtocolVersion,
        request_id: RequestId::from_u128(0x4510_0006),
        command_id: CommandId::from_u128(0x4510_0006),
        authority_generation: client5.hello().authority_generation,
        actor_ref: None,
        project_id: project_id3,
        aggregate_id: wt3_uuid,
        expected_revision: Revision::new(3),
        command_type: "RetireWorktree".to_owned(),
        payload: serde_json::from_value(json!({
            "worktree_id": wt3_uuid.to_string(),
            "path": wt3.path,
            "reason": "retrait pendant parent dir EACCES",
            "retention_policy": "keep_branch",
        }))?,
    };
    let eacces_res = client5.send_command(&retire_eacces).await;
    drop(guard3);
    assert!(
        matches!(eacces_res, Err(ClientError::Remote(ref err)) if err.reason_code == Some(ReasonCode::GitOutcomeUnknown)),
        "CLDB-451: un EACCES sur le répertoire parent doit rester un refus GitOutcomeUnknown, reçu {eacces_res:?}"
    );
    let wt3_after = client5
        .query(&QueryEnvelope {
            protocol_version: ProtocolVersion,
            request_id: RequestId::from_u128(0x4510_0007),
            project_id: project_id3,
            query_type: "GetWorktree".to_owned(),
            payload: Map::from_iter([("worktree_id".to_owned(), json!(wt3_uuid.to_string()))]),
        })
        .await?;
    assert_eq!(
        wt3_after.result.pointer("/revision"),
        Some(&json!(3)),
        "CLDB-451: un EACCES ne doit jamais créer d'intention de retrait ni modifier la révision"
    );
    let locked_still_present = std::fs::read_dir(fx3.git_worktrees_path())
        .into_iter()
        .flatten()
        .flatten()
        .any(|entry| entry.path().join("locked").exists());
    assert!(
        locked_still_present,
        "CLDB-451: un EACCES ne doit jamais déverrouiller ni élaguer .git/worktrees d'une copie existante"
    );
    assert!(wt3_path.join("uncommitted_cldb451.txt").exists());
    drop(client5);
    daemon5.shutdown_graceful("CLDB-451 done").await?;
    Ok(())
}
