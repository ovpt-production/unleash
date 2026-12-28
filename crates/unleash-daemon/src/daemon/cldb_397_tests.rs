// SPDX-License-Identifier: Apache-2.0
#![allow(
    clippy::too_many_lines,
    clippy::field_reassign_with_default,
    clippy::similar_names
)]
#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing
)]

use std::sync::Arc;
use std::sync::atomic::Ordering;
use std::time::Duration;

use unleash_domain::Sha256Digest;
use unleash_store::{PrepareObjectRequest, PublishObjectReferenceRequest, UnleashStore};

use crate::{DaemonConfig, DaemonStartOutcome, StoreOverrides, UnleashDaemon};

async fn publish_owned_object_async(
    store: &Arc<UnleashStore>,
    owner_kind: &'static str,
    owner_id: &'static str,
    bytes: &'static [u8],
) -> Sha256Digest {
    let s = Arc::clone(store);
    tokio::task::spawn_blocking(move || publish_owned_object(&s, owner_kind, owner_id, bytes))
        .await
        .expect("join")
}

fn publish_owned_object(
    store: &UnleashStore,
    owner_kind: &str,
    owner_id: &str,
    bytes: &[u8],
) -> Sha256Digest {
    let hash = Sha256Digest::from_bytes(bytes);
    let h = store
        .prepare_object(PrepareObjectRequest {
            object_hash: hash,
            byte_length: u64::try_from(bytes.len()).expect("len"),
            media_type: "application/octet-stream".to_owned(),
            owner_kind: owner_kind.to_owned(),
            owner_id: owner_id.to_owned(),
        })
        .expect("prepare object");
    store
        .write_prepared_object_bytes(&h, bytes)
        .expect("write object");
    store
        .publish_object_reference(PublishObjectReferenceRequest {
            pin_id: h.pin_id,
            object_hash: hash,
            object_generation: h.object_generation,
            owner_kind: owner_kind.to_owned(),
            owner_id: owner_id.to_owned(),
            source_field: "content_hash".to_owned(),
        })
        .expect("publish ref");
    hash
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn cldb_397_balayage_quotidien_automatique_et_classes_retention() {
    let dir = tempfile::Builder::new()
        .prefix("c")
        .rand_bytes(3)
        .tempdir()
        .expect("tempdir");
    let clock = Arc::new(unleash_testkit::ManualClock::new(1_767_225_600_000));
    let mut store_overrides = StoreOverrides::default();
    store_overrides.clock = Some(clock.clone());
    let cfg = DaemonConfig {
        data_root: Some(dir.path().join("d")),
        rendezvous_dir: Some(dir.path().join("r")),
        shutdown_drain_timeout: Duration::from_secs(5),
        store_overrides,
        ..DaemonConfig::default()
    };
    let DaemonStartOutcome::Started(handle) =
        UnleashDaemon::start(cfg).await.expect("start daemon")
    else {
        panic!("daemon frais attendu");
    };
    handle.wait_ready().await.expect("wait ready");

    let state = handle.test_runtime_state();
    let store = Arc::clone(&state.store);

    // 1) Vérifie que les producteurs attribuent automatiquement leur classe de rétention Q-12.
    let doc_hash =
        publish_owned_object_async(&store, "connector_snapshot", "doc-397", b"copie-doc-397").await;
    let auto_hash = publish_owned_object_async(
        &store,
        "automation_data_revision",
        "auto-397",
        b"donnee-auto-397",
    )
    .await;
    let turn_hash = publish_owned_object_async(
        &store,
        "conversation_turn",
        "turn-397",
        b"charge-modele-397",
    )
    .await;

    let (doc_cls, auto_cls, turn_cls): (String, String, String) = store
        .read_snapshot(|conn, _| {
            let c1: String = conn.query_row(
                "SELECT retention_class FROM object_records WHERE object_hash = ?1",
                [doc_hash.as_prefixed_str()],
                |r| r.get(0),
            )?;
            let c2: String = conn.query_row(
                "SELECT retention_class FROM object_records WHERE object_hash = ?1",
                [auto_hash.as_prefixed_str()],
                |r| r.get(0),
            )?;
            let c3: String = conn.query_row(
                "SELECT retention_class FROM object_records WHERE object_hash = ?1",
                [turn_hash.as_prefixed_str()],
                |r| r.get(0),
            )?;
            Ok((c1, c2, c3))
        })
        .expect("read classes");
    assert_eq!(
        doc_cls, "document_copies",
        "connector_snapshot doit recevoir la classe document_copies"
    );
    assert_eq!(
        auto_cls, "automation_data",
        "automation_data_revision doit recevoir la classe automation_data"
    );
    assert_eq!(
        turn_cls, "model_payloads",
        "conversation_turn doit recevoir la classe model_payloads"
    );

    // 1b) Recréation d'un objet tombstoné avec un autre owner_kind doit mettre à jour retention_class.
    {
        let st = Arc::clone(&store);
        let recre_cls: String = tokio::task::spawn_blocking(move || {
            let b = b"recreated-doc-397-class";
            let h1 = publish_owned_object(&st, "temp", "tmp-397", b);
            st.tombstone_object_references(h1, "del-397").unwrap();
            let d = st
                .prepare_object_deletion(unleash_store::PrepareObjectDeletionRequest {
                    object_hash: h1,
                    expected_generation: 1,
                    reason: "del-397".to_owned(),
                    decision_receipt_id: None,
                })
                .unwrap();
            st.execute_and_finalize_object_deletion(&d).unwrap();
            let h2 = publish_owned_object(&st, "connector_snapshot", "doc-397-re", b);
            st.read_snapshot(|conn, _| {
                Ok(conn.query_row(
                    "SELECT retention_class FROM object_records WHERE object_hash = ?1",
                    [h2.as_prefixed_str()],
                    |r| r.get(0),
                )?)
            })
            .unwrap()
        })
        .await
        .expect("join");
        assert_eq!(
            recre_cls, "document_copies",
            "CLDB-397: un objet recree apres tombstone en connector_snapshot doit recevoir document_copies"
        );
    }

    // 2) Avance de 31 jours (> 30 j document_copies, < 90 j automation_data/model_payloads).
    clock.advance(Duration::from_secs(31 * 86_400));

    let mut swept = false;
    for _ in 0..45 {
        let count: i64 = store
            .read_snapshot(|conn, _| {
                Ok(conn.query_row(
                    "SELECT COUNT(*) FROM retention_purges WHERE requested_by_actor = 'control_plane' AND wal_checkpoint_truncated = 1",
                    [],
                    |r| r.get(0),
                )?)
            })
            .expect("count purges");
        if count > 0 {
            swept = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    assert!(
        swept,
        "le balayage quotidien automatique du daemon doit s'executer et journaliser un passage control_plane"
    );

    let (doc_state, auto_state, cp_receipts): (String, String, i64) = store
        .read_snapshot(|conn, _| {
            let ds: String = conn.query_row(
                "SELECT state FROM object_records WHERE object_hash = ?1",
                [doc_hash.as_prefixed_str()],
                |r| r.get(0),
            )?;
            let as_: String = conn.query_row(
                "SELECT state FROM object_records WHERE object_hash = ?1",
                [auto_hash.as_prefixed_str()],
                |r| r.get(0),
            )?;
            let rc: i64 = conn.query_row(
                "SELECT COUNT(*) FROM retention_purges p
                 JOIN command_receipts r ON r.receipt_id = p.command_receipt_id
                 WHERE p.requested_by_actor = 'control_plane' AND r.actor_id = 'control_plane'",
                [],
                |r| r.get(0),
            )?;
            Ok((ds, as_, rc))
        })
        .expect("read after sweep");
    assert_eq!(
        doc_state, "tombstone",
        "la copie documentaire de 31 jours doit etre purgee automatiquement"
    );
    assert_eq!(
        auto_state, "live",
        "temoin : automation_data (90 jours) ne doit pas etre purge a 31 jours"
    );
    assert_eq!(
        cp_receipts, 1,
        "le balayage quotidien doit laisser un recu de commande durable control_plane"
    );

    // 3) Limite <= 1 balayage par 24 h : avancer d'une heure ne relance pas la purge.
    clock.advance(Duration::from_secs(3600));
    tokio::time::sleep(Duration::from_millis(1800)).await;
    let count_after_1h: i64 = store
        .read_snapshot(|conn, _| {
            Ok(conn.query_row(
                "SELECT COUNT(*) FROM retention_purges WHERE requested_by_actor = 'control_plane'",
                [],
                |r| r.get(0),
            )?)
        })
        .expect("count after 1h");
    assert_eq!(
        count_after_1h, 1,
        "le balayage automatique ne doit pas s'executer plus d'une fois par 24 h"
    );

    // 4) Horloge incertaine : suspend le balayage automatique (is_automatic_sweep = true).
    let doc2 = publish_owned_object_async(
        &store,
        "connector_snapshot",
        "doc-397-unc",
        b"copie-doc-397-2",
    )
    .await;
    store
        .config()
        .clock_uncertain
        .store(true, Ordering::Release);
    clock.advance(Duration::from_secs(31 * 86_400));
    tokio::time::sleep(Duration::from_millis(1800)).await;
    let doc2_state: String = store
        .read_snapshot(|conn, _| {
            Ok(conn.query_row(
                "SELECT state FROM object_records WHERE object_hash = ?1",
                [doc2.as_prefixed_str()],
                |r| r.get(0),
            )?)
        })
        .expect("read doc2");
    assert_eq!(
        doc2_state, "live",
        "le balayage automatique doit se suspendre lorsque clock_uncertain est actif"
    );

    drop(store);
    drop(state);
    handle
        .shutdown_graceful("cldb-397 done")
        .await
        .expect("shutdown");
}
