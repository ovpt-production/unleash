// SPDX-License-Identifier: Apache-2.0
//! CLDB-066 : la purge Q-12 garde ce dont une tâche prête a besoin, et retire ce qui est terminé.
#![expect(
    clippy::unwrap_used,
    reason = "Banc Store local et assertions de contrat"
)]

#[path = "support/workflow_task.rs"]
mod workflow_task;

use std::{sync::Arc, time::Duration};

use unleash_domain::ActorId;
use unleash_protocol::CommandEnvelope;
use unleash_store::{
    CallerAuthority, CommitOutcome, RetentionPurgeRequest, StoreConfig, UnleashStore,
    WriteCriticality,
};
use unleash_testkit::ManualClock;
use workflow_task::Fixture;

struct Bench {
    fixture: Fixture,
    clock: Arc<ManualClock>,
    assign: CommandEnvelope,
    caller: CallerAuthority,
    _directory: tempfile::TempDir,
}

impl Bench {
    /// Mission ouverte, agent éligible, profil de modèle configuré, contexte et lot publiés : il ne
    /// reste qu'à affecter la tâche.
    fn ready_task() -> Self {
        let directory = tempfile::tempdir().unwrap();
        let clock = Arc::new(ManualClock::default());
        let mut config = StoreConfig::new(directory.path());
        config.clock = clock.clone();
        let fixture = Fixture::on_store(
            UnleashStore::open(config).unwrap(),
            "fixture-owner",
            ActorId::new("user:fixture-owner").unwrap(),
            true,
        );
        let (assign, caller, _) = fixture.prepared_assignment();
        let bench = Self {
            fixture,
            clock,
            assign,
            caller,
            _directory: directory,
        };
        // Le banc retient une copie du profil sous une sorte de test que le produit n'écrit pas.
        bench.sql("UPDATE object_references SET state='tombstone' WHERE owner_kind='f012_fixture'");
        bench
    }

    fn sql(&self, statements: &'static str) {
        self.fixture
            .store
            .execute_in_writer_tx(WriteCriticality::Normal, move |tx, _| {
                tx.execute_batch(statements)?;
                Ok(())
            })
            .unwrap();
    }

    fn wait_a_month(&self) {
        // CLDB-397 classe `context_manifest` en `model_payloads` (90 j par défaut).
        self.clock.advance(Duration::from_secs(91 * 86_400));
    }

    /// Même appel que la commande `PurgeHistory` ; rend les sortes dont un contenu a été détruit.
    fn purge(&self) -> Vec<String> {
        self.fixture
            .store
            .execute_retention_purge(RetentionPurgeRequest {
                scope_kind: "user".to_owned(),
                scope_id: "default".to_owned(),
                requested_by_actor: "user:fixture-owner".to_owned(),
                reason: "Purge manuelle sous politique unleash.retention.default.v1".to_owned(),
                older_than_override_ms: None,
                is_automatic_sweep: false,
            })
            .unwrap();
        self.fixture
            .store
            .read_snapshot(|db, _| {
                let mut statement = db.prepare(
                    "SELECT DISTINCT r.owner_kind FROM object_references r
                     JOIN object_records o ON o.object_hash = r.object_hash
                     WHERE o.state = 'tombstone' AND r.owner_kind != 'f012_fixture' ORDER BY 1",
                )?;
                let kinds = statement
                    .query_map([], |row| row.get(0))?
                    .collect::<Result<_, _>>()?;
                Ok(kinds)
            })
            .unwrap()
    }
}

#[test]
fn cldb_066_une_tache_prete_demarre_encore_apres_la_purge() {
    for purged in [false, true] {
        let bench = Bench::ready_task();
        bench.wait_a_month();
        let destroyed = if purged { bench.purge() } else { vec![] };
        let started = bench
            .fixture
            .store
            .assign_published_task(bench.assign, bench.caller);
        assert!(
            matches!(started, Ok(CommitOutcome::Committed(_))),
            "purge={purged} : la tâche prête ne démarre plus ({:?}) ; contenus détruits alors que \
             leur propriétaire est actif : {destroyed:?}",
            started.err()
        );
        assert!(destroyed.is_empty(), "contenus détruits : {destroyed:?}");
    }
}

#[test]
fn cldb_066_le_contenu_d_une_mission_terminee_est_toujours_purge() {
    let bench = Bench::ready_task();
    bench.sql(
        "UPDATE missions SET state='cancelled';
         UPDATE agents SET state='retired';",
    );
    assert!(
        bench.purge().is_empty(),
        "rien n'a encore atteint son échéance"
    );
    bench.wait_a_month();
    let destroyed = bench.purge();
    for kind in ["context_manifest", "effective_bundle", "task"] {
        assert!(
            destroyed.iter().any(|purged| purged == kind),
            "{kind} : propriétaire terminé, contenu encore gardé ; détruits : {destroyed:?}"
        );
    }
}
