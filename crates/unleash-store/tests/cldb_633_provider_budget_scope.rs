// SPDX-License-Identifier: Apache-2.0
//! CLDB-633 : SetSettings doit rejeter les noms de fournisseur non canoniques pour un compte
//! budgétaire provider (casse, tirets, faute de frappe) et accepter les identifiants canoniques
//! ProviderKind.

#![expect(
    clippy::unwrap_used,
    clippy::expect_used,
    reason = "Tests de régression CLDB-633 sur BudgetAccountSettingsPatch et SetSettings"
)]

use serde_json::{Map, json};
use unleash_domain::{ActorId, CommandId, RequestId, Revision};
use unleash_protocol::{CommandEnvelope, ProtocolVersion, ReceiptState};
use unleash_store::{
    AggregateKind, BudgetAccountSettingsPatch, BudgetScopeType, CallerAuthority, CallerRole,
    CommandMutation, CommitCommandRequest, SettingsPatch, SettingsScopeKind, StoreConfig,
    StoreError, UnleashStore,
};
use uuid::Uuid;

fn commit_provider_budget(
    store: &UnleashStore,
    seq: u128,
    expected_rev: Revision,
    provider_scope_id: &str,
) -> Result<(), StoreError> {
    let auth = store.active_authority_generation()?;
    let actor = ActorId::new(format!("uid:{}", store.config().owner_uid))?;
    let mut extra = Map::new();
    extra.insert(
        String::from("budget_account"),
        json!({
            "scope_type": "provider",
            "scope_id": provider_scope_id,
            "currency": "USD",
            "limit_micros": 100
        }),
    );
    store
        .commit_command(CommitCommandRequest {
            actor_id: actor.clone(),
            envelope: CommandEnvelope {
                protocol_version: ProtocolVersion,
                request_id: RequestId::from_u128(0x6330_0000 + seq),
                command_id: CommandId::from_u128(0x6330_0000 + seq),
                authority_generation: auth,
                actor_ref: None,
                project_id: None,
                aggregate_id: Uuid::from_u128(0x6331_0001),
                expected_revision: expected_rev,
                command_type: String::from("SetSettings"),
                payload: Map::new(),
            },
            target_aggregate: AggregateKind::Settings,
            operation_id: None,
            receipt_state: ReceiptState::Completed,
            result_ref: None,
            retention_days_override: None,
            fence_assertion: None,
            mutation: CommandMutation::SetSettings {
                scope_kind: SettingsScopeKind::User,
                scope_id: String::from("default"),
                caller: CallerAuthority {
                    actor_id: actor,
                    role: CallerRole::PolicyAdmin,
                },
                patch: SettingsPatch {
                    extra_typed: Some(extra),
                    ..SettingsPatch::default()
                },
            },
            events: Vec::new(),
            capacity_reservations: Vec::new(),
            budget_reservations: Vec::new(),
        })
        .map(|_| ())
}

#[test]
fn cldb_633_rejette_fournisseur_non_canonique_et_accepte_canonique() {
    let dir = tempfile::tempdir().expect("tempdir");
    let store = UnleashStore::open(StoreConfig::new(dir.path())).expect("open store");

    for invalid in [
        "OpenAI_Compatible",
        "openai-compatible",
        "fournisseur_inconnu",
    ] {
        let patch = BudgetAccountSettingsPatch {
            account_id: None,
            scope_type: BudgetScopeType::Provider,
            scope_id: invalid.to_owned(),
            currency: String::from("USD"),
            limit_micros: 100,
        };
        let vres = patch.validate(SettingsScopeKind::User, "default");
        assert!(
            matches!(vres, Err(StoreError::InvalidArgument { .. })),
            "CLDB-633 : validate doit refuser {invalid} avec InvalidArgument (obtenu: {vres:?})"
        );
    }

    let bad_case = commit_provider_budget(&store, 1, Revision::INITIAL, "OpenAI_Compatible");
    assert!(
        matches!(bad_case, Err(StoreError::InvalidArgument { .. })),
        "CLDB-633 : SetSettings doit refuser OpenAI_Compatible (obtenu: {bad_case:?})"
    );
    let bad_typo = commit_provider_budget(&store, 2, Revision::INITIAL, "fournisseur_inconnu");
    assert!(
        matches!(bad_typo, Err(StoreError::InvalidArgument { .. })),
        "CLDB-633 : SetSettings doit refuser fournisseur_inconnu (obtenu: {bad_typo:?})"
    );

    // Témoin : identifiant canonique snake_case accepté et persisté tel quel.
    commit_provider_budget(&store, 3, Revision::INITIAL, "openai_compatible")
        .expect("témoin : SetSettings doit accepter openai_compatible");
    let count: i64 = store
        .read_snapshot(|conn, _| {
            conn.query_row(
                "SELECT COUNT(*) FROM budget_accounts WHERE scope_type = 'provider' AND scope_id = 'openai_compatible'",
                [],
                |r| r.get(0),
            )
            .map_err(StoreError::from_rusqlite)
        })
        .expect("query count");
    assert_eq!(
        count, 1,
        "le compte canonique openai_compatible doit être persisté"
    );

    let bad_count: i64 = store
        .read_snapshot(|conn, _| {
            conn.query_row(
                "SELECT COUNT(*) FROM budget_accounts WHERE scope_type = 'provider' AND scope_id != 'openai_compatible'",
                [],
                |r| r.get(0),
            )
            .map_err(StoreError::from_rusqlite)
        })
        .expect("query bad count");
    assert_eq!(
        bad_count, 0,
        "aucun compte fournisseur non canonique ne doit exister"
    );
}
