// SPDX-License-Identifier: Apache-2.0
//! T-F003-005 / AC-F003-005 / REQ-AGENT-005 — horloges indépendantes à pleine charge.

use std::{collections::BTreeMap, time::Duration};

use unleash_domain::{InvocationId, ProjectId, ReservationId, TimestampMs};
use unleash_scheduler::{
    ActiveExecution, AdmissionSnapshot, CapacityWait, CheckpointEligibility, CheckpointRequest,
    Decision, ExecutionUnit, ObservedCheckpoint, ProjectFairness, QueuedExecution, SchedulingError,
    SchedulingSettings, decide,
};

const A: Option<ProjectId> = Some(ProjectId::from_u128(1));
const B: Option<ProjectId> = Some(ProjectId::from_u128(2));
type Resultat = Result<(), SchedulingError>;

fn control(id: u128) -> ExecutionUnit {
    ExecutionUnit::Control(InvocationId::from_u128(id))
}

fn job(id: u128) -> ExecutionUnit {
    ExecutionUnit::AgentWork(InvocationId::from_u128(id))
}

fn active() -> [ActiveExecution; 5] {
    [101_u16, 102, 103, 104, 105].map(|n| ActiveExecution {
        reservation_id: ReservationId::from_u128(n.into()),
        unit: job(n.into()),
        project_id: A,
        admitted_at: TimestampMs::new(n.into()),
        checkpoint: CheckpointEligibility::Cooperative,
    })
}

fn queued(id: u128, project_id: Option<ProjectId>, ms: i64) -> QueuedExecution {
    QueuedExecution {
        unit: control(id),
        project_id,
        queued_at: TimestampMs::new(ms),
        urgent: true,
    }
}

fn request(id: u128, target: u128) -> CheckpointRequest {
    CheckpointRequest {
        waiting_control: InvocationId::from_u128(id),
        target: ReservationId::from_u128(target),
    }
}

fn waiting(id: u128, target: u128, ms: Option<u64>) -> ObservedCheckpoint {
    ObservedCheckpoint {
        request: request(id, target),
        elapsed: ms.map(Duration::from_millis),
        pending: true,
    }
}

fn full<'a>(
    active: &'a [ActiveExecution],
    eligible: &'a [QueuedExecution],
    checkpoints: &'a [ObservedCheckpoint],
    projects: &'a BTreeMap<Option<ProjectId>, ProjectFairness>,
) -> AdmissionSnapshot<'a> {
    AdmissionSnapshot {
        settings: SchedulingSettings::default(),
        active,
        eligible,
        checkpoints,
        projects,
        admissions_frozen: false,
        consecutive_controls_with_work: 0,
    }
}

fn check(
    snapshot: &AdmissionSnapshot<'_>,
    unit: ExecutionUnit,
    checkpoint: Option<CheckpointRequest>,
) -> Resultat {
    let actual = decide(snapshot)?;
    assert_eq!(
        actual,
        Decision::Wait {
            unit,
            reason: CapacityWait::GlobalCapacity,
            checkpoint,
        },
        "R41 échéance indépendante, observations = {:?}",
        snapshot.checkpoints
    );
    Ok(())
}

#[test]
fn the_earlier_request_reaches_its_own_deadline_despite_a_higher_weight_arrival() -> Resultat {
    let active = active();
    let projects = BTreeMap::from([(
        A,
        ProjectFairness {
            weight: 3,
            deficit: 0,
        },
    )]);
    let first = queued(12, B, 1_000);
    let queue = [first, queued(11, A, 21_000)];
    let mut sent = Vec::new();
    // Les instants sont relatifs à la première demande. La seconde a 20 s de retard.
    for (now, expected) in [
        (0_u64, Some(request(12, 105))),
        (20_000, Some(request(11, 104))),
        (59_999, None),
        (60_000, Some(request(12, 103))),
        (79_999, None),
        (80_000, Some(request(11, 102))),
        (119_999, None),
        (120_000, Some(request(12, 101))),
        (140_000, None),
    ] {
        let history: Vec<_> = sent
            .iter()
            .map(|&(at, request)| ObservedCheckpoint {
                request,
                elapsed: Some(Duration::from_millis(now - at)),
                pending: true,
            })
            .collect();
        let (eligible, next) = if now == 0 {
            (&queue[..1], control(12))
        } else {
            (&queue[..], control(11))
        };
        let snapshot = full(&active, eligible, &history, &projects);
        check(&snapshot, next, expected)?;
        if let Some(request) = expected {
            sent.push((now, request));
        }
    }
    assert_eq!(sent.len(), 5);
    let released = full(&active[..4], &queue, &[], &projects);
    assert!(matches!(decide(&released)?, Decision::Admit(plan) if plan.unit == control(11)));
    Ok(())
}

#[test]
fn compare_all_four_timer_states_per_control_and_reverse_every_input() -> Resultat {
    let projects = BTreeMap::new();
    let mut active = active();
    let mut queue = [queued(11, A, 1_000), queued(12, A, 2_000)];
    for seconds in [10_u16, 60, 600] {
        let limit = u64::from(seconds) * 1_000;
        let states = [
            (None, false),
            (Some(limit - 1), false),
            (Some(limit), true),
            (Some(limit + 1), true),
        ];
        for (elapsed_a, open_a) in states {
            for (elapsed_b, open_b) in states {
                let mut history = [waiting(11, 105, elapsed_a), waiting(12, 104, elapsed_b)];
                let due = match (open_a, open_b) {
                    (true, _) => Some(request(11, 103)),
                    (false, true) => Some(request(12, 103)),
                    (false, false) => None,
                };
                for _ in 0..2 {
                    let mut view = full(&active, &queue, &history, &projects);
                    view.settings.checkpoint_escalation_s = seconds;
                    check(&view, control(11), due)?;
                    history.reverse();
                    active.reverse();
                    queue.reverse();
                }
            }
        }
    }
    Ok(())
}

#[test]
fn a_forced_work_turn_preserves_the_other_urgent_request() -> Resultat {
    let jobs = active();
    let projects = BTreeMap::new();
    let queue = [
        queued(11, A, 1_000),
        queued(12, A, 2_000),
        QueuedExecution {
            unit: job(13),
            project_id: A,
            queued_at: TimestampMs::new(700),
            urgent: false,
        },
    ];
    let history = [waiting(11, 105, Some(1_000))];
    let mut view = full(&jobs, &queue, &history, &projects);
    view.consecutive_controls_with_work = 2;
    check(&view, job(13), Some(request(12, 104)))?;
    view.active = &jobs[..4];
    assert!(matches!(decide(&view)?, Decision::Admit(plan)
        if plan.unit == job(13) && plan.consecutive_controls_with_work == 0));
    Ok(())
}

#[test]
fn keep_ordinary_controls_out_and_do_not_repeat_a_pending_request() -> Resultat {
    let jobs = active();
    let projects = BTreeMap::new();
    let mut queue = [queued(11, A, 1_000), queued(12, B, 2_000)];
    queue[1].urgent = false;
    for elapsed in [None, Some(59_999)] {
        let history = [waiting(11, 105, elapsed)];
        check(&full(&jobs, &queue, &history, &projects), control(11), None)?;
    }
    let history = [waiting(11, 105, Some(60_000))];
    check(
        &full(&jobs, &queue, &history, &projects),
        control(11),
        Some(request(11, 104)),
    )
}

#[test]
fn a_fresh_request_after_escalation_holds_only_its_owner() -> Resultat {
    let jobs = active();
    let projects = BTreeMap::new();
    let queue = [queued(11, A, 1_000), queued(12, A, 2_000)];
    let history = [
        waiting(11, 105, Some(90_000)),
        waiting(11, 104, Some(30_000)),
        waiting(12, 103, Some(61_000)),
    ];
    check(
        &full(&jobs, &queue, &history, &projects),
        control(11),
        Some(request(12, 102)),
    )
}
