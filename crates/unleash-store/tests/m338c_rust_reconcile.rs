// SPDX-License-Identifier: Apache-2.0
//! Native Rust port of `crates/unleash-store/tests/m338c_rust_reconcile.py` (`M338-UNL-R002`).
//! Cross-checks `unleash_domain::transition_action` against real `SQLite` `ReconcileAction`
//! transitions executed through `UnleashStore::commit_command`.

use std::error::Error;

use serde_json::Map;
use unleash_domain::{
    ActionEvent, ActionId, ActionState, ActorId, AuthorityGeneration, IdGeneratorPort, ProjectId,
    ReconcileOutcome, RequestId, Revision, Sha256Digest, transition_action,
};
use unleash_protocol::{CommandEnvelope, ProtocolVersion, ReceiptState};
use unleash_store::{
    AggregateKind, CallerAuthority, CallerRole, CommandMutation, CommitCommandRequest,
    CommitOutcome, StoreConfig, UnleashStore, WriteCriticality,
};
use unleash_testkit::{DeterministicIdGenerator, local_test_dir};

type TestResult = Result<(), Box<dyn Error>>;

fn open_store() -> Result<
    (
        tempfile::TempDir,
        UnleashStore,
        AuthorityGeneration,
        ActorId,
    ),
    Box<dyn Error>,
> {
    let dir = local_test_dir("m338c-rust-reconcile")?;
    let store = UnleashStore::open(StoreConfig::new(dir.path()))?;
    let actor = ActorId::new("user:m338c-reconciler")?;
    store.register_principal("p-m338c-reconciler", "user", actor.as_str())?;
    let auth = store.active_authority_generation()?;
    Ok((dir, store, auth, actor))
}

fn seed_action(
    store: &UnleashStore,
    auth: AuthorityGeneration,
    action_id: ActionId,
    initial_state: ActionState,
) -> TestResult {
    let action_id_s = action_id.to_string();
    let auth_s = auth.to_string();
    let state_s = initial_state.to_string();
    let payload_hash = Sha256Digest::from_bytes(b"m338c-reconcile-payload").as_prefixed_str();
    store.execute_in_writer_tx(WriteCriticality::Normal, move |tx, now| {
        let ts = now.as_i64();
        tx.execute(
            "INSERT INTO actions(
                action_id, origin_kind, control_principal_id, action_type, payload_hash,
                policy_revision, authority_generation, daemon_epoch, fence,
                state, reconcile_strategy, revision, created_at_ms, updated_at_ms
             ) VALUES(
                ?1, 'control_plane', 'p-m338c-reconciler', 'demo.reconcile', ?2,
                1, ?3, 1, 1, ?4, 'observe_then_decide', 1, ?5, ?5
             )",
            rusqlite::params![action_id_s, payload_hash, auth_s, state_s, ts],
        )?;
        Ok(())
    })?;
    Ok(())
}

fn read_action_state_and_rev(
    store: &UnleashStore,
    action_id: ActionId,
) -> Result<(String, i64), Box<dyn Error>> {
    let id_s = action_id.to_string();
    let pair = store.read_snapshot(move |conn, _| {
        conn.query_row(
            "SELECT state, revision FROM actions WHERE action_id = ?1",
            [id_s],
            |row| Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?)),
        )
        .map_err(Into::into)
    })?;
    Ok(pair)
}

fn run_chain(
    start: ActionState,
    outcomes: &[ReconcileOutcome],
) -> Result<(ActionState, String), Box<dyn Error>> {
    let (_dir, store, auth, actor) = open_store()?;
    let ids = DeterministicIdGenerator::new(0x0338_0002);
    let action_id = ids.new_action_id();
    seed_action(&store, auth, action_id, start)?;

    let caller = CallerAuthority {
        actor_id: actor.clone(),
        role: CallerRole::HumanOperator,
    };
    let mut domain = start;
    let mut expected_rev = Revision::new(1);

    for (idx, &outcome) in outcomes.iter().enumerate() {
        domain = transition_action(domain, ActionEvent::ApplyReconciliation(outcome))?;
        let evidence = (outcome == ReconcileOutcome::ConfirmedSuccess)
            .then(|| Sha256Digest::from_bytes(format!("proof-{idx}").as_bytes()));
        let receipt_hash = (outcome == ReconcileOutcome::ConfirmedSuccess)
            .then(|| Sha256Digest::from_bytes(format!("rcpt-{idx}").as_bytes()));

        let commit = store.commit_command(CommitCommandRequest {
            actor_id: actor.clone(),
            envelope: CommandEnvelope {
                protocol_version: ProtocolVersion,
                request_id: RequestId::from_uuid(ids.new_uuid()),
                command_id: ids.new_command_id(),
                authority_generation: auth,
                actor_ref: None,
                project_id: Option::<ProjectId>::None,
                aggregate_id: action_id.as_uuid(),
                expected_revision: expected_rev,
                command_type: String::from("ReconcileAction"),
                payload: Map::new(),
            },
            target_aggregate: AggregateKind::Action,
            operation_id: None,
            receipt_state: ReceiptState::Completed,
            result_ref: None,
            retention_days_override: None,
            fence_assertion: None,
            mutation: CommandMutation::ReconcileAction {
                action_id,
                caller: caller.clone(),
                outcome,
                evidence_digest: evidence,
                receipt_hash,
                reason: format!("m338c step {idx}"),
                expected_source_epoch: None,
                expected_source_fence: None,
            },
            events: vec![],
            capacity_reservations: vec![],
            budget_reservations: vec![],
        })?;
        assert!(matches!(commit, CommitOutcome::Committed(_)));
        expected_rev = Revision::new(expected_rev.as_u64().saturating_add(1));
    }

    let (stored_state, stored_rev) = read_action_state_and_rev(&store, action_id)?;
    assert_eq!(stored_rev, i64::try_from(outcomes.len() + 1)?);
    Ok((domain, stored_state))
}

#[test]
fn m338c_control_direct_cancel() -> TestResult {
    let (domain, stored) = run_chain(
        ActionState::CancelRequested,
        &[ReconcileOutcome::ConfirmedFailureNoEffect],
    )?;
    assert_eq!(
        (domain.to_string(), stored),
        ("cancelled".into(), "cancelled".into())
    );
    Ok(())
}

#[test]
fn m338c_control_success_after_cancel() -> TestResult {
    let (domain, stored) = run_chain(
        ActionState::CancelRequested,
        &[
            ReconcileOutcome::StillRunning,
            ReconcileOutcome::ConfirmedSuccess,
        ],
    )?;
    assert_eq!(
        (domain.to_string(), stored),
        ("observed_success".into(), "observed_success".into())
    );
    Ok(())
}

#[test]
fn m338c_control_in_flight_without_cancel() -> TestResult {
    let (domain, stored) = run_chain(
        ActionState::InFlight,
        &[
            ReconcileOutcome::StillRunning,
            ReconcileOutcome::ConfirmedFailureNoEffect,
        ],
    )?;
    assert_eq!(
        (domain.to_string(), stored),
        ("observed_failure".into(), "observed_failure".into())
    );
    Ok(())
}

#[test]
fn m338c_running_poll_must_preserve_cancel_intent() -> TestResult {
    let (domain, stored) = run_chain(
        ActionState::CancelRequested,
        &[ReconcileOutcome::StillRunning],
    )?;
    assert_eq!(
        (domain.to_string(), stored),
        ("cancel_requested".into(), "cancel_requested".into())
    );
    Ok(())
}

#[test]
fn m338c_confirmed_no_effect_after_two_polls() -> TestResult {
    let (domain, stored) = run_chain(
        ActionState::CancelRequested,
        &[
            ReconcileOutcome::StillRunning,
            ReconcileOutcome::StillRunning,
            ReconcileOutcome::ConfirmedFailureNoEffect,
        ],
    )?;
    assert_eq!(
        (domain.to_string(), stored),
        ("cancelled".into(), "cancelled".into())
    );
    Ok(())
}

#[test]
fn m338c_inconclusive_conflict_and_unknown_preserve_cancel_intent() -> TestResult {
    for interim in [ReconcileOutcome::Conflict, ReconcileOutcome::Unknown] {
        let (domain, stored) = run_chain(
            ActionState::CancelRequested,
            &[interim, ReconcileOutcome::ConfirmedFailureNoEffect],
        )?;
        assert_eq!(
            (domain.to_string(), stored),
            ("cancelled".into(), "cancelled".into()),
            "interim={interim}"
        );
    }
    Ok(())
}

#[test]
fn m338c_all_ordinary_reconciliation_pairs() -> TestResult {
    let mut mismatches = Vec::new();
    for state in [
        ActionState::Dispatching,
        ActionState::InFlight,
        ActionState::OutcomeUnknown,
        ActionState::CancelRequested,
    ] {
        for outcome in [
            ReconcileOutcome::StillRunning,
            ReconcileOutcome::ConfirmedFailureNoEffect,
            ReconcileOutcome::ConfirmedSuccess,
            ReconcileOutcome::Conflict,
            ReconcileOutcome::Unknown,
        ] {
            let (domain, stored) = run_chain(state, &[outcome])?;
            let expected = domain.to_string();
            if expected != stored {
                mismatches.push((state.to_string(), outcome.to_string(), expected, stored));
            }
        }
    }
    assert!(mismatches.is_empty(), "mismatches: {mismatches:?}");
    Ok(())
}
