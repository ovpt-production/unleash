// SPDX-License-Identifier: Apache-2.0
//! CLDB-454 : un dépôt propre contenant un sous-module engagé ne doit pas bloquer
//! `PrepareIntegration` ni `PublishIntegration`, tandis qu'un rebase en cours doit toujours bloquer.
#![allow(
    clippy::unwrap_used,
    clippy::panic,
    reason = "Harnais d integration IPC isole CLDB-454"
)]

#[allow(dead_code, reason = "Fixture partagée CLDB-454")]
#[path = "support/cldb_454_fx.rs"]
mod fixture;
#[allow(dead_code, reason = "Fixture partagée de workflow")]
#[path = "../../unleash-store/tests/support/workflow_run.rs"]
mod workflow_run;

use std::path::Path;

use serde_json::json;
use unleash_client::ClientError;
use unleash_domain::{CommandId, RequestId, Revision};
use unleash_protocol::{CommandEnvelope, ErrorCode, ProtocolVersion, ReceiptState};
use uuid::Uuid;

use fixture::{IntegrationFixture, REPO_ID, TARGET_REF, TestResult};

#[tokio::test]
async fn cldb_454_submodule_allows_prepare_and_publish_while_rebase_still_blocks() -> TestResult {
    // 1. Dépôt propre avec sous-module engagé : PrepareIntegration puis PublishIntegration réussissent.
    let fx = IntegrationFixture::new().await?;
    let (daemon, mut client) = fx.start().await?;
    let (prepare_cmd, _) = fx.prepare_command(&mut client).await?;
    let project_id = prepare_cmd.project_id;
    let prep = client.send_command(&prepare_cmd).await.map_err(|err| {
        format!("CLDB-454: PrepareIntegration doit réussir sur un dépôt propre contenant un sous-module, reçu {err:?}")
    })?;
    assert_eq!(prep.state, ReceiptState::Completed);

    let cand_id = prep
        .result_ref
        .as_deref()
        .and_then(|r| r.strip_prefix("integration-candidate:"))
        .expect("result_ref candidat attendu");
    let cand_uuid = Uuid::parse_str(cand_id)?;

    let pub_cmd = CommandEnvelope {
        protocol_version: ProtocolVersion,
        request_id: RequestId::from_u128(0x4540_0001),
        command_id: CommandId::from_u128(0x4540_0001),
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
    let pub_receipt = client.send_command(&pub_cmd).await.map_err(|err| {
        format!("CLDB-454: PublishIntegration doit réussir sur un dépôt propre contenant un sous-module, reçu {err:?}")
    })?;
    assert_eq!(pub_receipt.state, ReceiptState::Completed);
    drop(client);
    daemon.shutdown_graceful("CLDB-454 part 1 ok").await?;

    // 2. Témoin négatif : avec un rebase en cours (.git/rebase-merge), les branches réservées
    //    sont incertaines -> PrepareIntegration doit rester refusé en ResourceBusy.
    let fx2 = IntegrationFixture::new().await?;
    std::fs::create_dir(Path::new(&fx2.repository_path()?).join(".git/rebase-merge"))?;
    let (daemon2, mut client2) = fx2.start().await?;
    let (prepare_cmd2, _) = fx2.prepare_command(&mut client2).await?;
    match client2.send_command(&prepare_cmd2).await {
        Err(ClientError::Remote(err)) => {
            assert_eq!(
                err.code,
                ErrorCode::ResourceBusy,
                "CLDB-454: un rebase en cours doit toujours bloquer PrepareIntegration en ResourceBusy, reçu {err:?}"
            );
        }
        other => panic!(
            "CLDB-454: PrepareIntegration doit refuser quand un rebase est en cours, reçu {other:?}"
        ),
    }
    drop(client2);
    daemon2.shutdown_graceful("CLDB-454 part 2 ok").await?;

    // 3. Témoin négatif : .git/REVERT_HEAD rend operations_complete=false (hors rebase/bisect)
    //    -> PrepareIntegration doit rester refusé en ResourceBusy.
    let fx3 = IntegrationFixture::new().await?;
    std::fs::write(
        Path::new(&fx3.repository_path()?).join(".git/REVERT_HEAD"),
        b"0000000000000000000000000000000000000000\n",
    )?;
    let (daemon3, mut client3) = fx3.start().await?;
    let (prepare_cmd3, _) = fx3.prepare_command(&mut client3).await?;
    match client3.send_command(&prepare_cmd3).await {
        Err(ClientError::Remote(err)) => {
            assert_eq!(
                err.code,
                ErrorCode::ResourceBusy,
                "CLDB-454: un REVERT_HEAD en cours doit toujours bloquer PrepareIntegration en ResourceBusy, reçu {err:?}"
            );
        }
        other => panic!(
            "CLDB-454: PrepareIntegration doit refuser quand operations_complete est faux (REVERT_HEAD), reçu {other:?}"
        ),
    }
    drop(client3);
    daemon3.shutdown_graceful("CLDB-454 part 3 ok").await?;
    Ok(())
}
