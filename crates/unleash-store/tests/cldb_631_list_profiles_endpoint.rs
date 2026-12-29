// SPDX-License-Identifier: Apache-2.0
//! CLDB-631 : ListProviderProfiles doit exposer le champ endpoint du profil.

#![allow(clippy::doc_markdown, clippy::indexing_slicing)]
#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    reason = "Test d integration CLDB-631 sur unleash-store::list_provider_profiles_snapshot"
)]

use unleash_store::{StoreConfig, UnleashStore};

#[allow(dead_code, reason = "Fixture partagee de profil fournisseur")]
#[path = "common/provider_probe.rs"]
mod probe_bench;
use probe_bench::generation as profile;

#[test]
fn cldb_631_list_provider_profiles_expose_endpoint() {
    let dir = tempfile::tempdir().expect("tempdir");
    let store = UnleashStore::open(StoreConfig::new(dir.path())).expect("open store");
    store
        .register_principal("profile-user", "user", profile::actor().as_str())
        .expect("register principal");

    let prepared = profile::prepare(&store, 1, None, "sovereign-c14-default");
    let expected_endpoint = serde_json::to_value(&prepared.configuration.payload)
        .expect("to_value")
        .get("endpoint")
        .and_then(serde_json::Value::as_str)
        .expect("fixture endpoint")
        .to_owned();
    store
        .commit_command(profile::request(&store, prepared, 0x6312_0001))
        .expect("commit profile");

    let page = store
        .list_provider_profiles_snapshot(None, None, 20)
        .expect("list_provider_profiles_snapshot");
    let serialized = serde_json::to_value(&page.value).expect("serialize page");
    let items = serialized
        .get("profiles")
        .and_then(serde_json::Value::as_array)
        .expect("profiles array");
    assert_eq!(items.len(), 1);
    assert_eq!(
        items[0].get("endpoint").and_then(serde_json::Value::as_str),
        Some(expected_endpoint.as_str()),
        "CLDB-631 : ListProviderProfiles doit exposer le champ endpoint (reçu: {:?})",
        items[0]
    );
}
