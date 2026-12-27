// SPDX-License-Identifier: Apache-2.0
//! T-F003-005 / AC-F003-005 / REQ-AGENT-005 — bornes, cycles et continuité des calculs.

use std::{collections::BTreeMap, time::Duration};

use unleash_domain::{
    InvocationId, ProjectId, ProviderProbeId, ReplayWorkerId, ReservationId, TimestampMs,
};
use unleash_scheduler::{
    ActiveExecution, AdmissionPlan, AdmissionSnapshot, CapacityWait, CheckpointEligibility,
    CheckpointRequest, ControlReserveMode, Decision, ExecutionUnit, ObservedCheckpoint,
    ProjectFairness, QueuedExecution, SchedulingError, SchedulingSettings, decide,
};

type Projects = BTreeMap<Option<ProjectId>, ProjectFairness>;
type Resultat = Result<(), Box<dyn std::error::Error>>;
const A: Option<ProjectId> = Some(ProjectId::from_u128(1));
const B: Option<ProjectId> = Some(ProjectId::from_u128(2));
const C: Option<ProjectId> = Some(ProjectId::from_u128(3));

fn control(id: u128) -> ExecutionUnit {
    ExecutionUnit::Control(InvocationId::from_u128(id))
}

fn job(id: u128) -> ExecutionUnit {
    ExecutionUnit::AgentWork(InvocationId::from_u128(id))
}

fn entry(unit: ExecutionUnit, project_id: Option<ProjectId>, queued_at: i64) -> QueuedExecution {
    QueuedExecution {
        unit,
        project_id,
        queued_at: TimestampMs::new(queued_at),
        urgent: matches!(unit, ExecutionUnit::Control(_)),
    }
}

fn slots(n: u8) -> Vec<ActiveExecution> {
    (1..=n)
        .map(|k| ActiveExecution {
            reservation_id: ReservationId::from_u128(k.into()),
            unit: job(k.into()),
            project_id: A,
            admitted_at: TimestampMs::new(1_000 + i64::from(k)),
            checkpoint: CheckpointEligibility::Cooperative,
        })
        .collect()
}

fn view<'a>(
    active: &'a [ActiveExecution],
    eligible: &'a [QueuedExecution],
    projects: &'a Projects,
) -> AdmissionSnapshot<'a> {
    AdmissionSnapshot {
        settings: SchedulingSettings::default(),
        active,
        eligible,
        checkpoints: &[],
        projects,
        admissions_frozen: false,
        consecutive_controls_with_work: 0,
    }
}

fn admit(v: &AdmissionSnapshot<'_>) -> Result<AdmissionPlan, Box<dyn std::error::Error>> {
    match decide(v)? {
        Decision::Admit(plan) => Ok(plan),
        other => Err(format!("admission attendue, reçu {other:?}").into()),
    }
}

fn project(weight: u8) -> ProjectFairness {
    ProjectFairness { weight, deficit: 0 }
}

#[test]
fn validate_each_reserve_near_the_half_capacity_rule() {
    let projects = Projects::new();
    let mut v = view(&[], &[], &projects);
    for capacity in 0_u8..=51 {
        v.settings.effective_limit = capacity;
        for mode in [ControlReserveMode::Hard, ControlReserveMode::Soft] {
            v.settings.control_reserve_mode = mode;
            for reserve in 0_u8..=26 {
                v.settings.control_reserved_units = reserve;
                let one_soft_slot =
                    capacity == 1 && mode == ControlReserveMode::Soft && reserve == 1;
                let ordinary =
                    (2..=50).contains(&capacity) && reserve > 0 && reserve * 2 <= capacity;
                let expected = if one_soft_slot || ordinary {
                    Ok(Decision::Idle)
                } else {
                    Err(SchedulingError::ControlReserveIncoherent)
                };
                assert_eq!(decide(&v), expected, "{:?}", v.settings);
            }
        }
    }
}

#[test]
fn hard_reserve_binds_until_an_actual_work_slot_opens() -> Resultat {
    let held = slots(50);
    let queue = [entry(job(51), B, 3_000)];
    let projects = Projects::new();
    for capacity in 2_u8..=50 {
        for reserve in 1..=capacity / 2 {
            let count = usize::from(capacity - reserve);
            let mut v = view(held.get(..count).ok_or("taille")?, &queue, &projects);
            v.settings.control_reserve_mode = ControlReserveMode::Hard;
            v.settings.effective_limit = capacity;
            v.settings.control_reserved_units = reserve;
            assert_eq!(
                decide(&v)?,
                Decision::Wait {
                    unit: job(51),
                    reason: CapacityWait::HardControlReserve,
                    checkpoint: None,
                }
            );
            v.active = held.get(..count - 1).ok_or("libération")?;
            assert_eq!(admit(&v)?.unit, job(51));
        }
    }
    Ok(())
}

#[test]
fn accept_both_ends_of_the_escalation_interval() {
    let projects = Projects::new();
    let mut v = view(&[], &[], &projects);
    for (seconds, valid) in [
        (0, false),
        (9, false),
        (10, true),
        (11, true),
        (599, true),
        (600, true),
        (601, false),
    ] {
        v.settings.checkpoint_escalation_s = seconds;
        let expected = if valid {
            Ok(Decision::Idle)
        } else {
            Err(SchedulingError::ControlReserveIncoherent)
        };
        assert_eq!(decide(&v), expected, "U41 délai {seconds} secondes");
    }
}

#[test]
fn zero_burst_and_out_of_range_weights_are_rejected_independently() {
    let queue = [entry(job(51), A, 3_000)];
    for weight in [0_u8, 1, 2, 9, 10, 11] {
        let projects = Projects::from([(A, project(weight))]);
        let mut v = view(&[], &queue, &projects);
        if matches!(weight, 0 | 11) {
            assert_eq!(
                decide(&v),
                Err(SchedulingError::InvalidProjectWeight {
                    project_id: A,
                    weight
                })
            );
        } else {
            assert!(matches!(decide(&v), Ok(Decision::Admit(_))));
            v.settings.control_burst_limit = 0;
            assert_eq!(decide(&v), Err(SchedulingError::ControlReserveIncoherent));
        }
    }
}

#[test]
fn pause_and_resume_keeps_the_owed_work_turn_and_resets_the_counter() -> Resultat {
    let projects = Projects::from([(B, project(10))]);
    let work = entry(job(52), A, 5);
    let later = entry(job(53), B, 6);
    let mut queue = [entry(control(51), C, 15), later, work];
    for burst in [1_u64, 2, 3, 10] {
        let mut count = 0;
        for id in 0..burst {
            let Some(first) = queue.first_mut() else {
                return Err("file vide".into());
            };
            first.unit = control(60 + u128::from(id));
            let mut v = view(&[], &queue, &projects);
            v.settings.control_burst_limit = burst;
            v.consecutive_controls_with_work = count;
            let turn = admit(&v)?;
            assert_eq!(turn.unit, control(60 + u128::from(id)));
            count = turn.consecutive_controls_with_work;
            assert_eq!(count, id + 1);
        }
        let remaining = [entry(control(75), C, 26), later, work];
        let mut v = view(&[], &remaining, &projects);
        v.settings.control_burst_limit = burst;
        v.consecutive_controls_with_work = count;
        v.admissions_frozen = true;
        assert_eq!(
            decide(&v)?,
            Decision::Wait {
                unit: work.unit,
                reason: CapacityWait::AdmissionsFrozen,
                checkpoint: None,
            }
        );
        v.admissions_frozen = false;
        let turn = admit(&v)?;
        assert_eq!(
            (turn.unit, turn.consecutive_controls_with_work),
            (work.unit, 0)
        );
        v.consecutive_controls_with_work = turn.consecutive_controls_with_work;
        v.eligible = remaining.get(..2).ok_or("suite")?;
        assert_eq!(admit(&v)?.unit, control(75));
    }
    Ok(())
}

fn cycles(weights: &[u8]) -> Resultat {
    let entries: Vec<_> = [A, B, C].into_iter().zip(weights.iter().copied()).collect();
    let mut projects: Projects = entries.iter().map(|&(id, w)| (id, project(w))).collect();
    let original = projects.clone();
    let period: u64 = weights.iter().copied().map(u64::from).sum();
    let mut queue = vec![
        entry(job(1), A, 100),
        entry(job(2), B, 100),
        entry(job(3), A, 101),
    ];
    if weights.len() == 3 {
        queue.push(entry(job(4), C, 100));
    }
    for cycle in 0..3 {
        let mut served = BTreeMap::<_, u64>::new();
        for step in 0..period {
            let plan = admit(&view(&[], &queue, &projects))?;
            queue.reverse();
            assert_eq!(admit(&view(&[], &queue, &projects))?, plan);
            assert_eq!(plan.deficit_deltas.len(), entries.len());
            assert_eq!(plan.deficit_deltas.values().sum::<i64>(), 0);
            let winner = queue
                .iter_mut()
                .find(|q| q.unit == plan.unit)
                .ok_or("choix")?;
            *served.entry(winner.project_id).or_default() += 1;
            let ticket = cycle * period + step;
            winner.unit = job(100 + u128::from(ticket));
            winner.queued_at = TimestampMs::new(200 + i64::try_from(ticket)?);
            for (id, delta) in plan.deficit_deltas {
                projects.get_mut(&id).ok_or("projet")?.deficit += delta;
            }
        }
        for &(id, weight) in &entries {
            assert_eq!(served.get(&id), Some(&u64::from(weight)), "{weights:?}");
        }
        assert_eq!(projects, original);
    }
    Ok(())
}

#[test]
fn every_complete_weight_period_serves_each_share_despite_a_duplicate_project() -> Resultat {
    for a in 1..=10 {
        for b in 1..=10 {
            cycles(&[a, b])?;
        }
    }
    for weights in [[1, 3, 7], [10, 10, 1], [9, 4, 2], [5, 7, 10], [2, 2, 2]] {
        cycles(&weights)?;
    }
    Ok(())
}

#[test]
fn equal_age_and_credit_do_not_depend_on_the_input_order() -> Resultat {
    let projects = Projects::new();
    let a = entry(job(55), A, 2_000);
    let b = entry(
        ExecutionUnit::ReplayWorker(ReplayWorkerId::from_u128(13)),
        B,
        2_000,
    );
    let c = entry(
        ExecutionUnit::ProviderProbe(ProviderProbeId::from_u128(1)),
        None,
        2_000,
    );
    let anchor = admit(&view(&[], &[a, b, c], &projects))?;
    for mut queue in [
        [a, b, c],
        [a, c, b],
        [b, a, c],
        [b, c, a],
        [c, a, b],
        [c, b, a],
    ] {
        assert_eq!(admit(&view(&[], &queue, &projects))?, anchor);
        let first = queue.first_mut().ok_or("file vide")?;
        first.queued_at = TimestampMs::new(1_999);
        let oldest = first.unit;
        assert_eq!(admit(&view(&[], &queue, &projects))?.unit, oldest);
    }
    Ok(())
}

fn record(id: u128, target: u128, elapsed: Option<u64>, pending: bool) -> ObservedCheckpoint {
    ObservedCheckpoint {
        request: CheckpointRequest {
            waiting_control: InvocationId::from_u128(id),
            target: ReservationId::from_u128(target),
        },
        elapsed: elapsed.map(Duration::from_millis),
        pending,
    }
}

#[test]
fn read_a_completed_round_then_escalate_at_the_exact_millisecond() -> Resultat {
    let jobs = slots(5);
    let projects = Projects::new();
    let queue = [entry(control(51), B, 2_000), entry(control(52), C, 2_100)];
    for seconds in [10_u16, 60, 600] {
        let limit = u64::from(seconds) * 1_000;
        for (elapsed, due) in [
            (None, false),
            (Some(limit - 1), false),
            (Some(limit), true),
            (Some(limit + 1), true),
        ] {
            let history = [
                record(51, 101, Some(700_000), false),
                record(52, 102, Some(700_000), false),
                record(51, 5, elapsed, true),
                record(52, 4, Some(0), true),
            ];
            let mut v = view(&jobs, &queue, &projects);
            v.settings.checkpoint_escalation_s = seconds;
            v.checkpoints = &history;
            assert_eq!(
                decide(&v)?,
                Decision::Wait {
                    unit: control(51),
                    reason: CapacityWait::GlobalCapacity,
                    checkpoint: due.then_some(CheckpointRequest {
                        waiting_control: InvocationId::from_u128(51),
                        target: ReservationId::from_u128(3),
                    }),
                }
            );
        }
    }
    Ok(())
}

#[test]
fn weighted_excess_precedes_recency_even_for_a_fraction_of_a_slot() -> Resultat {
    let queue = [entry(control(51), C, 2_000)];
    for count_a in 1_u8..5 {
        let mut jobs = slots(5);
        for slot in jobs.iter_mut().skip(count_a.into()) {
            slot.project_id = B;
        }
        for wa in 1_u8..=10 {
            for wb in 1_u8..=10 {
                let projects = Projects::from([(A, project(wa)), (B, project(wb))]);
                // Parts réelles. Deux écarts distincts sont séparés d'au moins 1/21.
                let sum = f64::from(wa + wb + 1);
                let a = f64::from(count_a) - 5.0 * f64::from(wa) / sum;
                let b = f64::from(5 - count_a) - 5.0 * f64::from(wb) / sum;
                let latest = if a - b > 1e-9 { count_a } else { 5 };
                let expected = CheckpointRequest {
                    waiting_control: InvocationId::from_u128(51),
                    target: ReservationId::from_u128(latest.into()),
                };
                assert_eq!(
                    decide(&view(&jobs, &queue, &projects))?,
                    Decision::Wait {
                        unit: control(51),
                        reason: CapacityWait::GlobalCapacity,
                        checkpoint: Some(expected),
                    }
                );
            }
        }
    }
    Ok(())
}
