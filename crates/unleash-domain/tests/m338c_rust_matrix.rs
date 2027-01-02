// SPDX-License-Identifier: Apache-2.0
//! Exhaustive functional event matrices over actual state machines, independent of IO.
#![allow(
    dead_code,
    unreachable_pub,
    unused_imports,
    clippy::indexing_slicing,
    clippy::panic,
    clippy::too_many_lines,
    clippy::trivially_copy_pass_by_ref,
    clippy::unwrap_used,
    clippy::wildcard_imports
)]
// Only the constructor signatures of the domain errors and unused ActionOrigin
// identifiers are required. The state transition implementation is the production file.
mod ids {
    pub type ActorId = String;
    pub type AttemptId = String;
    pub type InvocationId = String;
    pub type ReplayWorkerId = String;
}
mod errors {
    #[derive(Debug, PartialEq, Eq)]
    pub enum DomainTransitionError {
        TerminalImmutable {
            entity: &'static str,
            state: String,
        },
        InvalidTransition {
            entity: &'static str,
            from: String,
            to: String,
            reason: String,
        },
        AttemptIrreversible {
            state: String,
        },
        PredecessorNotTerminal {
            state: String,
        },
        PolicyViolation {
            reason: String,
        },
        GuardUnavailableFailClosed,
        CannotRetryOutcomeUnknown,
    }
}
#[path = "../src/states/mod.rs"]
mod states;
use errors::DomainTransitionError as Error;
use states::*;

fn table<T: Copy + PartialEq + std::fmt::Display + std::fmt::Debug>(
    labels: &[T],
    rows: &[&str],
    transition: fn(T, T) -> Result<T, Error>,
) {
    assert_eq!(labels.len(), rows.len());
    for (i, &before) in labels.iter().enumerate() {
        let row = rows[i].as_bytes();
        assert_eq!(row.len(), labels.len());
        for (j, &after) in labels.iter().enumerate() {
            let actual = transition(before, after);
            match row[j] {
                b'+' => assert_eq!(actual, Ok(after), "{before} → {after}"),
                b'-' => assert!(
                    matches!(actual,Err(Error::InvalidTransition{ref from,ref to,..}) if from==&before.to_string()&&to==&after.to_string()),
                    "{before} → {after}: {actual:?}"
                ),
                b'T' => assert!(
                    matches!(actual,Err(Error::TerminalImmutable{ref state,..}) if state==&before.to_string()),
                    "{before} → {after}: {actual:?}"
                ),
                b'X' => assert!(
                    matches!(actual,Err(Error::AttemptIrreversible{ref state}) if state==&before.to_string()),
                    "{before} → {after}: {actual:?}"
                ),
                _ => panic!("missing expectation {before} → {after}"),
            }
        }
    }
}

#[test]
fn m338c_daemon_restart_and_drain() {
    use DaemonMode::*;
    table(
        &[
            Starting,
            Recovering,
            Ready,
            Degraded,
            ReadOnlyRecovery,
            Draining,
            Stopped,
        ],
        &[
            "-+-----", "--++++-", "---+++-", "--+-++-", "-----++", "------+", "+------",
        ],
        transition_daemon_mode,
    );
}
#[test]
fn m338c_goal_state_matrix() {
    use GoalState::*;
    table(
        &[Draft, Active, Blocked, Achieved, Cancelled],
        &["-+--+", "--+++", "-+--+", "TTTTT", "TTTTT"],
        transition_goal_state,
    );
}
#[test]
fn m338c_mission_state_matrix() {
    use MissionState::*;
    table(
        &[
            Proposed, Ready, Active, Paused, Blocked, Succeeded, Failed, Cancelled,
        ],
        &[
            "-+-----+", "--+----+", "---+++++", "--+----+", "--+---++", "TTTTTTTT", "TTTTTTTT",
            "TTTTTTTT",
        ],
        transition_mission_state,
    );
}
#[test]
fn m338c_publication_state_matrix() {
    use PublicationState::*;
    let states = [Draft, Validated, Published, Deprecated, Revoked];
    table(
        &states,
        &["++---", "+-+--", "---++", "----+", "-----"],
        transition_publication_state,
    );
    for state in states {
        assert_eq!(state.is_usable_for_new_runs(), state == Published);
        assert_eq!(state.is_revoked(), state == Revoked);
    }
}
#[test]
fn m338c_agent_retirement_is_final() {
    use AgentState::*;
    table(
        &[Dormant, Eligible, Active, Blocked, Paused, Retired],
        &["-++--+", "+-+--+", "+--+++", "+-+--+", "+-+--+", "TTTTTT"],
        transition_agent_state,
    );
}
#[test]
fn m338c_steps_pause_resume_and_completion() {
    use StepState::*;
    table(
        &[
            Ready,
            Queued,
            Running,
            WaitingEvidence,
            AwaitingDecision,
            Blocked,
            Succeeded,
            Failed,
            Cancelled,
        ],
        &[
            "-++-----+",
            "--+--+--+",
            "---++++++",
            "--+--+--+",
            "--+--+--+",
            "+++----++",
            "TTTTTTTTT",
            "TTTTTTTTT",
            "TTTTTTTTT",
        ],
        transition_step,
    );
}
#[test]
fn m338c_attempts_remain_terminal() {
    use AttemptState::*;
    let states = [
        Admitted,
        Running,
        Checkpointing,
        Reconciling,
        Ended,
        Failed,
        Fenced,
    ];
    table(
        &states,
        &[
            "-+---++", "-++++++", "-++++++", "----+++", "XXXXXXX", "XXXXXXX", "XXXXXXX",
        ],
        transition_attempt,
    );
    for (i, x) in states.iter().enumerate() {
        assert_eq!(x.is_terminal(), i >= 4);
        assert_eq!(x.is_active(), i < 4);
    }
}
#[test]
fn m338c_invocations_slot_release_and_recovery() {
    use InvocationState::*;
    let states = [
        Queued,
        Admitted,
        Running,
        Checkpointing,
        WaitingDurable,
        Reconciling,
        Completed,
        Failed,
        Cancelled,
    ];
    table(
        &states,
        &[
            "-+------+",
            "--+--+--+",
            "--+++++++",
            "--+++++++",
            "++------+",
            "++--+--++",
            "TTTTTTTTT",
            "TTTTTTTTT",
            "TTTTTTTTT",
        ],
        transition_invocation_state,
    );
    for (state, held, after_neutralization) in [
        (Queued, false, false),
        (Admitted, true, true),
        (Running, true, true),
        (Checkpointing, true, true),
        (WaitingDurable, false, false),
        (Reconciling, true, false),
        (Completed, false, false),
        (Failed, false, false),
        (Cancelled, false, false),
    ] {
        assert_eq!(state.owns_slot(false), held);
        assert_eq!(state.owns_slot(true), after_neutralization);
    }
}
#[test]
fn m338c_evaluation_policy_matrix() {
    for policy in [
        CompletionPolicy::Mechanical,
        CompletionPolicy::Human,
        CompletionPolicy::OwnerAgent,
    ] {
        assert_eq!(
            policy.validate_with_model_policy(ModelPolicy::AllowedBounded),
            Ok(())
        );
        assert_eq!(
            policy
                .validate_with_model_policy(ModelPolicy::Forbidden)
                .is_ok(),
            policy != CompletionPolicy::OwnerAgent
        );
    }
}
#[test]
fn m338c_all_run_states_events_guards_and_pause_intentions() {
    use RunEvent::*;
    use RunState::*;
    let states = [
        Prepared, Running, Paused, Blocked, Cancelling, Succeeded, Failed, Cancelled,
    ];
    let mut cases = vec![
        (StartRun, vec![(Prepared, Running)]),
        (ResumeRun, vec![(Paused, Running)]),
        (NeedEvidence, vec![(Running, Blocked)]),
        (NeedAuthorization, vec![(Running, Blocked)]),
        (EffectUnknown, vec![(Running, Blocked)]),
        (
            CancelRun,
            vec![
                (Prepared, Cancelling),
                (Running, Cancelling),
                (Paused, Cancelling),
                (Blocked, Cancelling),
            ],
        ),
        (CancellationReconciled, vec![(Cancelling, Cancelled)]),
        (ObservationRecorded, vec![(Blocked, Blocked)]),
        (DiagnosticAdmitted, vec![(Blocked, Blocked)]),
    ];
    for done in [GuardTruth::True, GuardTruth::False, GuardTruth::Unknown] {
        let final_state = match done {
            GuardTruth::True => Succeeded,
            GuardTruth::False => Failed,
            GuardTruth::Unknown => Blocked,
        };
        cases.push((BodyClosed { done }, vec![(Running, final_state)]));
        for pause_requested in [false, true] {
            cases.push((
                ResolveBlock {
                    resolved_guard: Some(done),
                    pause_requested,
                },
                vec![(Blocked, final_state)],
            ));
        }
    }
    for (reconciled, paused, failure) in [(true, Paused, Failed), (false, Blocked, Blocked)] {
        cases.push((
            PauseRun {
                activities_reconciled: reconciled,
            },
            vec![(Running, paused)],
        ));
        for e in [
            DeadlineExceeded {
                activities_closed: reconciled,
            },
            BudgetExhausted {
                activities_closed: reconciled,
            },
            UnhandledFailure {
                activities_closed: reconciled,
            },
        ] {
            cases.push((e, vec![(Running, failure), (Blocked, failure)]));
        }
    }
    for (pause_requested, target) in [(false, Running), (true, Paused)] {
        cases.push((
            ResolveBlock {
                resolved_guard: None,
                pause_requested,
            },
            vec![(Blocked, target)],
        ));
        for (all_barriers_cleared, after) in [(true, target), (false, Blocked)] {
            cases.push((
                EffectOutcomeResolved {
                    all_barriers_cleared,
                    pause_requested,
                },
                vec![(Blocked, after)],
            ));
        }
    }
    assert_eq!(cases.len(), 32);
    for state in states {
        assert_eq!(
            validate_predecessor_run(state).is_ok(),
            matches!(state, Succeeded | Failed | Cancelled)
        );
        for (event, accepted) in &cases {
            let result = transition_run(state, event.clone());
            if let Some((_, target)) = accepted.iter().find(|(from, _)| *from == state) {
                assert_eq!(result, Ok(*target), "{state} {event:?}");
            } else if matches!(state, Succeeded | Failed | Cancelled) {
                assert!(
                    matches!(result, Err(Error::TerminalImmutable { .. })),
                    "{state} {event:?}"
                );
            } else {
                assert!(
                    matches!(result, Err(Error::InvalidTransition { .. })),
                    "{state} {event:?}"
                );
            }
        }
    }
}
#[test]
fn m338c_reconciliation_preserves_the_request_to_cancel_after_inconclusive_poll() {
    use ActionEvent::*;
    use ActionState::*;
    use ReconcileOutcome::*;
    let pending = transition_action(InFlight, CancelAction).unwrap();
    let mut states = Vec::new();
    for interim in [StillRunning, Conflict, Unknown] {
        let polled = transition_action(pending, ApplyReconciliation(interim)).unwrap();
        states.push(
            transition_action(polled, ApplyReconciliation(ConfirmedFailureNoEffect)).unwrap(),
        );
    }
    assert_eq!(states, [Cancelled, Cancelled, Cancelled]);
}
#[test]
fn m338c_dispatch_reconciliation_and_ambiguity_matrix() {
    use ActionEvent::*;
    use ActionState::*;
    use ReconcileOutcome::*;
    for (outcome, normal, cancel) in [
        (ConfirmedSuccess, ObservedSuccess, ObservedSuccess),
        (ConfirmedFailureNoEffect, ObservedFailure, Cancelled),
        (StillRunning, InFlight, CancelRequested),
        (Conflict, OutcomeUnknown, CancelRequested),
        (Unknown, OutcomeUnknown, CancelRequested),
    ] {
        for s in [Dispatching, InFlight, OutcomeUnknown] {
            assert_eq!(
                transition_action(s, ApplyReconciliation(outcome)),
                Ok(normal)
            );
        }
        assert_eq!(
            transition_action(CancelRequested, ApplyReconciliation(outcome)),
            Ok(cancel)
        );
    }
    for s in [Prepared, Authorizing, ApprovalRequired, Authorized] {
        assert_eq!(transition_action(s, CancelAction), Ok(Cancelled));
    }
    for s in [Dispatching, InFlight] {
        assert_eq!(transition_action(s, CancelAction), Ok(CancelRequested));
        assert_eq!(
            transition_action(s, ObserveResult { success: false }),
            Ok(ObservedFailure)
        );
        assert_eq!(
            transition_action(s, ObserveResult { success: true }),
            Ok(ObservedSuccess)
        );
        assert_eq!(
            transition_action(s, ObserveDepartureImpossibleToExclude),
            Ok(OutcomeUnknown)
        );
    }
    for s in [Denied, ObservedSuccess, Cancelled] {
        assert!(matches!(
            transition_action(s, CancelAction),
            Err(Error::TerminalImmutable { .. })
        ));
    }
    for strategy_allows_retry in [true, false] {
        for authorization_still_valid in [true, false] {
            let event = RetryAfterObservedFailure {
                strategy_allows_retry,
                authorization_still_valid,
            };
            assert_eq!(
                transition_action(OutcomeUnknown, event.clone()),
                Err(Error::CannotRetryOutcomeUnknown)
            );
            let retry = transition_action(ObservedFailure, event);
            match (strategy_allows_retry, authorization_still_valid) {
                (true, true) => assert_eq!(retry, Ok(Dispatching)),
                (true, false) => assert_eq!(retry, Ok(Authorizing)),
                (false, _) => assert!(matches!(retry, Err(Error::InvalidTransition { .. }))),
            }
        }
    }
    assert!(matches!(
        transition_action(Prepared, ObserveResult { success: true }),
        Err(Error::InvalidTransition { .. })
    ));
}

#[test]
fn m338c_approval_and_dispatch_lifecycle() {
    use ActionEvent::*;
    use ActionState::*;
    let review = transition_action(Prepared, SubmitToBroker).unwrap();
    assert_eq!(review, Authorizing);
    let waiting = transition_action(review, GuardRequireApproval).unwrap();
    assert_eq!(waiting, ApprovalRequired);
    assert_eq!(
        transition_action(waiting, HumanApprovalDecision { approved: false }),
        Ok(Denied)
    );
    let approved = transition_action(waiting, HumanApprovalDecision { approved: true }).unwrap();
    assert_eq!(approved, Authorized);
    assert_eq!(
        transition_action(approved, ReevaluateAuthorized { revoked: true }),
        Ok(Denied)
    );
    assert_eq!(
        transition_action(approved, ReevaluateAuthorized { revoked: false }),
        Ok(Authorizing)
    );
    let sent = transition_action(approved, CommitDispatchMarker).unwrap();
    assert_eq!(sent, Dispatching);
    assert_eq!(
        transition_action(sent, ConfirmDispatchDeparture),
        Ok(InFlight)
    );
}
