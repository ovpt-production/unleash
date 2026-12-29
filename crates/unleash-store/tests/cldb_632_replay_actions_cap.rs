// SPDX-License-Identifier: Apache-2.0
//! CLDB-632 : `GetRun` (`load_replay_run_projection_details`) doit plafonner `replay_actions`
//! à `MAX_RUN_STEP_PROJECTIONS` (1 000 actions les plus récentes, avec total et drapeau de troncature)
//! et charger leurs sorties `outputs` en lot plutôt qu'une requête par action.

#![allow(clippy::indexing_slicing)]
#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    reason = "Tests d'intégration CLDB-632 sur unleash-store::get_run"
)]

use rusqlite::params;
use unleash_domain::{ProjectId, RunId};
use unleash_protocol::workflow_step::MAX_RUN_STEP_PROJECTIONS;
use unleash_store::{StoreConfig, UnleashStore, WriteCriticality};
use uuid::Uuid;

fn seed_run_with_replay_actions(
    store: &UnleashStore,
    project: ProjectId,
    run: RunId,
    count: usize,
) {
    let hash = format!("sha256:{}", "b".repeat(64));
    let auth = store
        .active_authority_generation()
        .expect("auth")
        .to_string();
    let proj_s = project.to_string();
    let run_s = run.to_string();
    let mission_s = Uuid::from_u128(run.as_uuid().as_u128() ^ 0x1111).to_string();
    let wfv_s = format!("wf.cldb632.{}@1", run.as_uuid().simple());
    let step_s = Uuid::from_u128(run.as_uuid().as_u128() ^ 0x2222).to_string();
    let stream_s = Uuid::from_u128(0x6320_9999).to_string();

    store
        .execute_in_writer_tx(WriteCriticality::Normal, move |tx, now| {
            let t = now.as_i64();
            tx.execute(
                "INSERT OR IGNORE INTO projects(project_id,name,weight,state,revision,created_at_ms,updated_at_ms)
                 VALUES(?1,'Proj 632',1,'active',1,?2,?2)",
                params![proj_s, t],
            )?;
            tx.execute(
                "INSERT OR IGNORE INTO principals(principal_id, principal_kind, actor_id, state, created_at_ms) VALUES('user:cldb632', 'user', 'uid:1000', 'active', ?1)",
                params![t],
            )?;
            tx.execute(
                "INSERT INTO missions(mission_id,project_id,owner_kind,owner_user_id,completion_policy,state,revision)
                 VALUES(?1,?2,'user','user:cldb632','mechanical','active',1)",
                params![mission_s, proj_s],
            )?;
            tx.execute(
                "INSERT INTO workflow_versions(workflow_version_id,schema_version,visibility,content_hash,created_at_ms,publication_project_id)
                 VALUES(?1,1,'published',?2,?3,?4)",
                params![wfv_s, hash, t, proj_s],
            )?;
            tx.execute(
                "INSERT INTO workflow_runs(run_id,mission_id,workflow_version_id,purpose,selection_reason,effective_bundle_hash,state,revision,started_at_ms)
                 VALUES(?1,?2,?3,'operational','cldb-632',?4,'succeeded',1,?5)",
                params![run_s, mission_s, wfv_s, hash, t],
            )?;
            tx.execute(
                "INSERT INTO step_instances(step_id,run_id,definition_node_id,iteration_vector,step_attempt,state,revision)
                 VALUES(?1,?2,'node_batch','[]',1,'succeeded',1)",
                params![step_s, run_s],
            )?;

            Ok(())
        })
        .expect("seed run metadata");
    let _ = (auth, stream_s);
    let base_id = run.as_uuid().as_u128() & 0xffff_ffff_0000_0000_0000_0000_0000_0000;
    for chunk_start in (1..=count).step_by(250) {
        let chunk_end = (chunk_start + 249).min(count);
        let run_c = run.to_string();
        let step_c = Uuid::from_u128(run.as_uuid().as_u128() ^ 0x2222).to_string();
        let proj_c = project.to_string();
        let hash_c = format!("sha256:{}", "b".repeat(64));
        let auth_c = store
            .active_authority_generation()
            .expect("auth")
            .to_string();
        let stream_c = Uuid::from_u128(0x6320_9999).to_string();
        store
            .execute_in_writer_tx(WriteCriticality::Normal, move |tx, now| {
                let t = now.as_i64();
                let mut act_stmt = tx.prepare(
                    "INSERT INTO actions(
                        action_id, origin_kind, run_id, step_id, replay_worker_id, action_type,
                        payload_hash, policy_revision, authority_generation, daemon_epoch, fence,
                        state, reconcile_strategy, revision, created_at_ms, project_id, updated_at_ms
                     ) VALUES(?1,'replay',?2,?3,'rw-632','csv.reconcile',?4,1,?5,1,1,'observed_success','observe_then_decide',2,?6,?7,?6)",
                )?;
                let mut ev_stmt = tx.prepare(
                    "INSERT INTO events(
                        event_id, stream_id, aggregate_type, aggregate_id, aggregate_revision,
                        event_ordinal, event_type, schema_version, project_id, actor_ref, actor_id,
                        occurred_at_ms, recorded_at_ms, payload_json, payload_state, payload_hash,
                        sensitivity, causation_kind, causation_id, causation_receipt_id, correlation_id
                     ) VALUES(?1,?2,'action',?3,2,0,'ActionObservedSuccess',1,?4,'harness','user:cldb632',?5,?5,?6,'full',?7,'project','action',?3,NULL,?3)",
                )?;
                for i in chunk_start..=chunk_end {
                    let act_id = Uuid::from_u128(base_id + 0x10_0000 + u128::try_from(i).unwrap()).to_string();
                    let ev_id = Uuid::from_u128(base_id + 0x20_0000 + u128::try_from(i).unwrap()).to_string();
                    act_stmt.execute(params![act_id, run_c, step_c, hash_c, auth_c, t, proj_c])?;
                    let payload = format!(
                        r#"{{"run_id":"{run_c}","step_id":"{step_c}","state":"observed_success","outputs":{{"row_index":{i},"status":"matched"}}}}"#
                    );
                    ev_stmt.execute(params![ev_id, stream_c, act_id, proj_c, t, payload, hash_c])?;
                }
                Ok(())
            })
            .expect("seed replay actions chunk");
    }
}

#[test]
fn cldb_632_get_run_plafonne_replay_actions_et_charge_sorties_en_lot() {
    let dir = tempfile::tempdir().expect("tempdir");
    let store = UnleashStore::open(StoreConfig::new(dir.path())).expect("open store");
    let project = ProjectId::from_u128(0x6321_0001);
    let run = RunId::from_u128(0x6321_0002);
    let total_actions = usize::from(MAX_RUN_STEP_PROJECTIONS) + 500;
    seed_run_with_replay_actions(&store, project, run, total_actions);

    let proj = store
        .get_run_snapshot(run, project, None)
        .expect("get_run")
        .value;
    let cap = usize::from(MAX_RUN_STEP_PROJECTIONS);
    assert!(
        proj.replay_actions.len() <= cap,
        "CLDB-632 : GetRun doit plafonner replay_actions à {cap} (observé: {})",
        proj.replay_actions.len()
    );
    assert_eq!(proj.replay_actions.len(), cap);

    let serialized = serde_json::to_value(&proj).expect("serialize projection");
    assert_eq!(
        serialized
            .get("replay_actions_truncated")
            .and_then(serde_json::Value::as_bool),
        Some(true),
        "CLDB-632 : replay_actions_truncated doit être true lorsque le run dépasse {cap} actions"
    );
    assert_eq!(
        serialized
            .get("replay_actions_total")
            .and_then(serde_json::Value::as_u64),
        Some(u64::try_from(total_actions).unwrap()),
        "CLDB-632 : replay_actions_total doit indiquer le nombre total d'actions ({total_actions})"
    );
    // Les 1 000 actions les plus récentes (501..=1500) sont conservées en ordre chronologique avec leurs sorties.
    assert_eq!(
        proj.replay_actions
            .first()
            .and_then(|a| a.outputs.as_ref())
            .and_then(|o| o.get("row_index"))
            .and_then(serde_json::Value::as_u64),
        Some(501),
        "CLDB-632 : la première action retenue doit être la 501e (fenêtre des 1000 plus récentes en ordre chronologique)"
    );
    assert_eq!(
        proj.replay_actions
            .last()
            .and_then(|a| a.outputs.as_ref())
            .and_then(|o| o.get("row_index"))
            .and_then(serde_json::Value::as_u64),
        Some(u64::try_from(total_actions).unwrap()),
        "CLDB-632 : la dernière action retenue doit porter sa sortie chargée en lot"
    );
}

#[test]
fn cldb_632_temoin_petit_run_conserve_toutes_les_actions_sans_troncature() {
    let dir = tempfile::tempdir().expect("tempdir");
    let store = UnleashStore::open(StoreConfig::new(dir.path())).expect("open store");
    let project = ProjectId::from_u128(0x6322_0001);
    let run = RunId::from_u128(0x6322_0002);
    seed_run_with_replay_actions(&store, project, run, 5);

    let proj = store
        .get_run_snapshot(run, project, None)
        .expect("get_run")
        .value;
    assert_eq!(proj.replay_actions.len(), 5);
    let serialized = serde_json::to_value(&proj).expect("serialize projection");
    assert_ne!(
        serialized
            .get("replay_actions_truncated")
            .and_then(serde_json::Value::as_bool),
        Some(true),
        "témoin : un run de 5 actions ne doit pas être marqué tronqué"
    );
    assert_eq!(
        proj.replay_actions[4]
            .outputs
            .as_ref()
            .and_then(|o| o.get("row_index"))
            .and_then(serde_json::Value::as_u64),
        Some(5),
        "témoin : les sorties du petit run doivent toutes être présentes"
    );
}
