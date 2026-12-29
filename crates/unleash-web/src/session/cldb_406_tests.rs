// SPDX-License-Identifier: Apache-2.0
#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing
)]

use std::sync::atomic::{AtomicI64, Ordering};

use super::*;

#[test]
fn cldb_406_replica_registre_partage_applique_sa_propre_duree_session() {
    let dir = tempfile::tempdir().expect("tempdir");
    let reg_path = dir.path().join("shared-sessions.json");
    let registry: Arc<dyn SharedSessionRegistryPort> =
        Arc::new(FileSharedSessionRegistry::new(reg_path));

    let key = Zeroizing::new(
        generate_random_token_256()
            .expect("key")
            .as_bytes()
            .to_vec(),
    );
    let clock_unix = Arc::new(AtomicI64::new(1_770_020_000));
    let clock: SharedUnixClock = {
        let c = Arc::clone(&clock_unix);
        Arc::new(move || c.load(Ordering::SeqCst))
    };

    // Émetteur : TTL absolue de 600 s, inactivité 600 s.
    let emitter = SessionStore::with_shared_registry(
        Duration::from_secs(600),
        Duration::from_secs(600),
        16,
        Some(key.clone()),
        Some(Arc::clone(&registry)),
        None,
        Arc::clone(&clock),
    );
    // Réplica : TTL absolue raccourcie à 300 s, inactivité 600 s.
    let replica = SessionStore::with_shared_registry(
        Duration::from_secs(300),
        Duration::from_secs(600),
        16,
        Some(key),
        Some(Arc::clone(&registry)),
        None,
        Arc::clone(&clock),
    );

    let created = emitter
        .create_or_rotate(None, String::from("oidc:alice"), None)
        .expect("create session")
        .created;

    // À t + 100 s : le réplica importe la session (durée restante locale = 200 s).
    let base_instant = Instant::now();
    clock_unix.store(1_770_020_100, Ordering::SeqCst);
    assert!(
        replica
            .get_and_touch_at_checked(&created.cookie_token, base_instant)
            .expect("registry ok")
            .is_some(),
        "le replica doit importer la session valide a t+100s"
    );

    // Témoin nominal : à t + 299 s (199 s après import), encore sous le plafond de 300 s.
    clock_unix.store(1_770_020_299, Ordering::SeqCst);
    assert!(
        replica
            .get_and_touch_at_checked(
                &created.cookie_token,
                base_instant + Duration::from_secs(199),
            )
            .expect("registry ok")
            .is_some(),
        "le replica doit admettre la session a t+299s avant son plafond de 300s"
    );

    // À t + 300 s (200 s après import) : plafond du réplica atteint, même si signed_expiry = t + 600 s.
    clock_unix.store(1_770_020_300, Ordering::SeqCst);
    assert!(
        replica
            .get_and_touch_at_checked(
                &created.cookie_token,
                base_instant + Duration::from_secs(200),
            )
            .expect("registry ok")
            .is_none(),
        "le replica doit refuser la session deja importee des son propre plafond (300s)"
    );

    // Un second appel juste après ne doit pas réimporter la session expirée pour ce réplica.
    clock_unix.store(1_770_020_301, Ordering::SeqCst);
    assert!(
        replica
            .get_and_touch_at_checked(
                &created.cookie_token,
                base_instant + Duration::from_secs(201),
            )
            .expect("registry ok")
            .is_none(),
        "le replica ne doit pas reimporter la session apres depassement de son plafond"
    );

    // L'émetteur (plafond 600 s) doit conserver la session active sans révocation globale abusive.
    assert!(
        emitter
            .get_and_touch_at_checked(
                &created.cookie_token,
                base_instant + Duration::from_secs(201),
            )
            .expect("registry ok")
            .is_some(),
        "l'expiration locale sur le replica court ne doit pas revoquer la session sur l'emetteur"
    );
}

#[test]
fn cldb_406_purge_registre_partage_evince_entree_au_plafond_replica_sans_revoquer() {
    let dir = tempfile::tempdir().expect("tempdir");
    let reg_path = dir.path().join("shared-purge.json");
    let registry: Arc<dyn SharedSessionRegistryPort> =
        Arc::new(FileSharedSessionRegistry::new(reg_path));

    let key = Zeroizing::new(
        generate_random_token_256()
            .expect("key")
            .as_bytes()
            .to_vec(),
    );
    let clock_unix = Arc::new(AtomicI64::new(1_770_030_000));
    let clock: SharedUnixClock = {
        let c = Arc::clone(&clock_unix);
        Arc::new(move || c.load(Ordering::SeqCst))
    };

    let emitter = SessionStore::with_shared_registry(
        Duration::from_secs(600),
        Duration::from_secs(600),
        16,
        Some(key.clone()),
        Some(Arc::clone(&registry)),
        None,
        Arc::clone(&clock),
    );
    let replica = SessionStore::with_shared_registry(
        Duration::from_secs(300),
        Duration::from_secs(600),
        16,
        Some(key),
        Some(Arc::clone(&registry)),
        None,
        Arc::clone(&clock),
    );

    let created = emitter
        .create_or_rotate(None, String::from("oidc:bob"), None)
        .expect("create session")
        .created;

    let base_instant = Instant::now();
    clock_unix.store(1_770_030_100, Ordering::SeqCst);
    assert!(
        replica
            .get_and_touch_at_checked(&created.cookie_token, base_instant)
            .expect("registry ok")
            .is_some()
    );

    // À t + 300 s : purge_expired_at doit évincer l'entrée locale expirée sur le réplica,
    // sans révoquer la session dans le registre partagé (signed_expiry = t + 600 s).
    clock_unix.store(1_770_030_300, Ordering::SeqCst);
    let removed = replica.purge_expired_at(base_instant + Duration::from_secs(200));
    assert_eq!(
        removed, 1,
        "purge_expired_at doit evincer l'entree ayant atteint entry.lifetime"
    );
    assert!(
        emitter
            .get_and_touch_at_checked(
                &created.cookie_token,
                base_instant + Duration::from_secs(200),
            )
            .expect("registry ok")
            .is_some(),
        "purge_expired_at sur le replica court ne doit pas revoquer globalement la session"
    );
}
