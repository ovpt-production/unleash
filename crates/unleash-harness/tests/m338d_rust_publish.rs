// SPDX-License-Identifier: Apache-2.0
//! F019. Guided workflows, publication eligibility and qualifier contradictions.
#![allow(
    clippy::unwrap_used,
    clippy::indexing_slicing,
    clippy::unreadable_literal,
    clippy::similar_names
)]
use serde_json::{Value, json};
use unleash_domain::{ModelPolicy, Sha256Digest};
use unleash_harness::{
    contract::VerdictStatus,
    engine::automation::{
        ExecutionMode as Mode,
        csv::CsvParseProfile,
        evaluator::{
            AutomationEvaluationReport as Report, AutomationEvaluationRequest as Request,
            EvaluationClaimCheck as Claim, EvaluationSampleData as Sample,
            evaluate_automation_for_publication as evaluate,
        },
        supervision::*,
    },
    templates::{
        CsvSeparator, GuidedTemplateCatalog as Catalog, GuidedTemplateId as Id,
        RecommendationContext, TemplatePrerequisite as Pre, validate_template_params,
    },
};
fn rows() -> Request {
    Request {
        draft_id: "orders".into(),
        draft_revision: 1,
        template_id: Id::ReplayRows,
        parameters: json!({"procedure_id":"fixture.observe-row","procedure_version":1,"data_source":"in/rows.csv","target_scope":"orders","max_items":8,"batch_size":2}),
        requested_mode: Mode::DeterministicReplay,
        requested_model_policy: ModelPolicy::Forbidden,
        expected_compiled_digest: None,
        sample_data: Sample::ReplayRows {
            rows_csv: b"row_id,code\nr1,A\nr2,B\nr3,C\n".to_vec(),
        },
        claim_check: None,
    }
}
fn reconcile() -> Request {
    Request {
        template_id: Id::ReconcileCsv,
        parameters: json!({"left_source":"in/left.csv","right_source":"in/right.csv","join_key":"id","compare_columns":["name"],"amount_columns":["cents"],"max_items":10,"max_bytes":2048}),
        sample_data: Sample::ReconcileCsv {
            left_csv: b"id,name,cents\nA,B,430\n".to_vec(),
            right_csv: b"id,name,cents\nA,B,430\n".to_vec(),
        },
        claim_check: Some(Claim {
            claimed_success: true,
            expected_all_matched: Some(true),
            evaluated_candidate_digest: None,
        }),
        ..rows()
    }
}
fn supervised() -> Request {
    let b = BlockSpec {
        block_id: "b".into(),
        action_count: 1,
        checkpoint_policy: CheckpointPolicy::LeaderReview,
        approval_gate: ApprovalGatePolicy::None,
        declared_corrective_branches: vec![],
        declared_exception_routes: vec![],
    };
    let o = ObservationReport {
        schema_version: "unleash.automation-observation.v1".into(),
        run_id: "run".into(),
        step_activation_id: "act".into(),
        observed_revision: 7,
        outcome: ObservationOutcome::Observed,
        safe_to_continue: true,
        effect_state: EffectState::None,
        reason: "ok".into(),
        action_refs: vec![],
        assertion_refs: vec!["ok".into()],
        log_refs: vec![],
        capture_limits: vec![],
        mandatory_assertions_passed: true,
    };
    let d = SupervisorDecision::Continue {
        evidence_bundle_id: "b:7".into(),
        observed_revision: 7,
        reason: "ok".into(),
    };
    Request {
        template_id: Id::SupervisedReport,
        parameters: json!({"data_source":"in/rows.csv","report_title":"Livraisons","checkpoint_batch_size":20,"max_llm_calls":1,"max_cost_microusd":1000000}),
        requested_mode: Mode::SupervisedBlocks,
        requested_model_policy: ModelPolicy::AllowedBounded,
        sample_data: Sample::SupervisedSample {
            blocks: vec![b],
            observations: vec![o],
            decisions: vec![d],
            budget: SupervisionBudget {
                max_iterations: 4,
                max_supervisor_calls: 1,
                max_cost_microusd: 1000000,
                max_escalations: 1,
            },
        },
        ..rows()
    }
}
fn report(request: &Request) -> Report {
    let result = evaluate(request).unwrap();
    let raw = serde_json::to_vec(&result).unwrap();
    let reloaded: Report = serde_json::from_slice(&raw).unwrap();
    assert_eq!(reloaded, result);
    assert!(result.qualification_only);
    assert_eq!(result.model_dispatch_count, 0);
    assert_eq!(result.draft_id, request.draft_id);
    assert_eq!(result.draft_revision, request.draft_revision);
    assert_eq!(result.template_id, request.template_id);
    result
}
fn expect(request: &Request, pass: bool) -> Report {
    let r = report(request);
    assert_eq!(
        r.publish_eligible,
        pass,
        "{:?}",
        r.checks
            .iter()
            .map(|x| (&x.check_id, x.status))
            .collect::<Vec<_>>()
    );
    assert_eq!(
        r.overall_verdict,
        if pass {
            VerdictStatus::Pass
        } else {
            VerdictStatus::Fail
        }
    );
    if pass {
        assert!(r.contradictions.is_empty());
        assert_eq!(r.external_effects_count, 0);
    }
    r
}
#[test]
fn m338d_catalogue_six_templates_and_all_sixteen_readiness_combinations() {
    let specs = Catalog::list_templates();
    assert_eq!(specs.len(), 6);
    for (i, id) in Id::ALL.iter().enumerate() {
        assert_eq!(specs[i].template_id, *id);
        assert_eq!(id.as_str().parse::<Id>().unwrap(), *id);
    }
    assert!("template.none".parse::<Id>().is_err());
    for mask in 0..16 {
        let ctx = RecommendationContext {
            has_active_provider: mask & 1 != 0,
            has_registered_repo: mask & 2 != 0,
            has_published_automation: mask & 4 != 0,
            has_browser_runtime: mask & 8 != 0,
        };
        let items = Catalog::recommend(&ctx);
        assert_eq!(items.len(), 6);
        assert_eq!(items[0].spec.template_id, Id::ReconcileCsv);
        assert!(items[0].ready && items[0].recommended);
        let mut seen = std::collections::BTreeSet::new();
        for (rank, row) in items.into_iter().enumerate() {
            assert!(seen.insert(row.spec.template_id));
            assert_eq!(row.rank, rank);
            assert_eq!(row.spec, Catalog::get(row.spec.template_id));
            for p in &row.spec.prerequisites {
                let bit = match p {
                    Pre::ActiveModelProvider => 1,
                    Pre::RegisteredRepository => 2,
                    Pre::PublishedAutomation => 4,
                    Pre::BrowserRuntime => 8,
                };
                assert_eq!(row.missing_prerequisites.contains(p), mask & bit == 0);
            }
            assert_eq!(row.ready, row.missing_prerequisites.is_empty());
            assert!(!row.recommended || row.ready);
        }
    }
}
#[test]
fn m338d_parameter_boundary_matrix() {
    let cases = [
        (rows(), "procedure_version", 1, 9007199254740991u64),
        (rows(), "max_items", 1, 10000),
        (rows(), "batch_size", 1, 1000),
        (reconcile(), "max_items", 1, 10000),
        (reconcile(), "max_bytes", 1, 10485760),
        (supervised(), "checkpoint_batch_size", 1, 1000),
        (supervised(), "max_cost_microusd", 1, 1000000),
        (supervised(), "max_llm_calls", 1, 1),
    ];
    for (mut r, key, a, b) in cases {
        for n in [a - 1, a, b, b + 1] {
            r.parameters[key] = json!(n);
            assert_eq!(
                validate_template_params(r.template_id, &r.parameters).is_ok(),
                n >= a && n <= b,
                "{key}={n}"
            );
        }
    }
    // Repeated column names within one list are normalized by unique_columns.
    let mut duplicated = reconcile();
    duplicated.parameters["compare_columns"] = json!(["name", "name"]);
    expect(&duplicated, true);
    for bad in [
        json!([""]),
        json!((0..65).map(|i| format!("c{i}")).collect::<Vec<_>>()),
    ] {
        let mut r = reconcile();
        r.parameters["compare_columns"] = bad;
        assert!(validate_template_params(r.template_id, &r.parameters).is_err());
    }
    for mut r in [reconcile(), rows(), supervised()] {
        r.parameters["extra"] = Value::Null;
        expect(&r, false);
    }
}
#[test]
fn m338d_valid_samples_replay_deterministically_and_candidate_drift_blocks_publication() {
    for request in [reconcile(), rows(), supervised()] {
        let first = expect(&request, true);
        let second = report(&request);
        assert_eq!(first, second);
        let stable = Request {
            expected_compiled_digest: first.compiled_workflow_digest,
            ..request.clone()
        };
        expect(&stable, true);
        let stale = Request {
            expected_compiled_digest: Some(Sha256Digest::from_bytes(b"other version")),
            ..request.clone()
        };
        assert!(!expect(&stale, false).contradictions.is_empty());
        let invalid = Request {
            draft_revision: 0,
            ..request.clone()
        };
        assert!(evaluate(&invalid).is_err());
        let internal = Request {
            requested_mode: Mode::AgentWorkflow,
            ..request.clone()
        };
        assert!(evaluate(&internal).is_err());
        let flipped = Request {
            requested_model_policy: if request.requested_model_policy == ModelPolicy::Forbidden {
                ModelPolicy::AllowedBounded
            } else {
                ModelPolicy::Forbidden
            },
            ..request
        };
        expect(&flipped, false);
    }
}
#[test]
fn m338d_csv_drift_uses_declared_claim_and_discrepancies() {
    let mut r = reconcile();
    if let Sample::ReconcileCsv { right_csv, .. } = &mut r.sample_data {
        *right_csv = b"id,name,cents\nA,B,431\n".to_vec();
    }
    let mismatch = expect(&r, false);
    assert!(
        mismatch
            .checks
            .iter()
            .any(|c| c.reason_code.as_deref() == Some("CLAIM_CONTRADICTED"))
    );
    r.claim_check.as_mut().unwrap().expected_all_matched = Some(false);
    expect(&r, true);
    r.claim_check.as_mut().unwrap().evaluated_candidate_digest =
        Some(Sha256Digest::from_bytes(b"other order batch"));
    let old = expect(&r, false);
    assert!(!old.contradictions.is_empty());
}
#[test]
fn m338d_contradictory_csv_claim_cannot_be_approved_without_any_sample() {
    let mut r = reconcile();
    r.sample_data = Sample::None;
    let passed = report(&r);
    assert!(
        !passed.publish_eligible,
        "claims all rows matched without any row, publication eligible = {}",
        passed.publish_eligible
    );
}
#[test]
fn m338d_profiled_rows_verify_separator_and_maximum() {
    let mut req = rows();
    req.sample_data = Sample::ReplayRowsProfiled {
        rows_csv: b"row_id;sku\n1;A\n2;B\n3;C\n".to_vec(),
        profile: CsvParseProfile {
            separator: CsvSeparator::Semicolon,
            ..Default::default()
        },
        schema: None,
    };
    let r = expect(&req, true);
    assert!(r.checks.iter().any(|c| c.check_id == "dry_run_execution"
        && c.detail.contains("3 lignes")
        && c.detail.contains("2 lots")));
    req.parameters["max_items"] = json!(2);
    expect(&req, false);
    req.parameters["max_items"] = json!(6);
    req.sample_data = Sample::ReplayRows {
        rows_csv: b"row_id,c\n1,A\n2,".iter().copied().chain([b'"']).collect(),
    };
    expect(&req, false);
}
#[test]
fn m338d_supervised_sample_requires_relevant_fixture_and_bounded_decisions() {
    for i in 0..10 {
        let mut req = supervised();
        if let Sample::SupervisedSample {
            blocks,
            observations,
            decisions,
            budget,
        } = &mut req.sample_data
        {
            match i {
                0 => observations.clear(),
                1 => blocks[0].checkpoint_policy = CheckpointPolicy::MechanicalOnly,
                2 => budget.max_iterations = 0,
                3 => budget.max_iterations = u32::MAX,
                4 => budget.max_supervisor_calls = 0,
                5 => budget.max_supervisor_calls = 2,
                6 => budget.max_cost_microusd = 1_000_001,
                7 => decisions.clear(),
                8 => observations[0].observed_revision = 8,
                _ => {
                    observations[0].effect_state = EffectState::Known;
                    observations[0].action_refs.push("effect".into());
                }
            }
        }
        let r = expect(&req, false);
        if i == 9 {
            assert_eq!(r.external_effects_count, 1);
        }
    }
}
#[test]
fn m338d_extra_contradictory_decision_is_not_silently_discarded() {
    let mut req = supervised();
    if let Sample::SupervisedSample { decisions, .. } = &mut req.sample_data {
        decisions.push(SupervisorDecision::Escalate {
            reason: "stop".into(),
            evidence_bundle_id: "b:7".into(),
            observed_revision: 7,
        });
    }
    let r = report(&req);
    assert!(
        !r.publish_eligible,
        "both continue and escalate supplied for b:7 but report declares eligibility"
    );
}
#[test]
fn m338d_changing_the_csv_sample_remains_visible_in_the_retained_report() {
    let first = expect(&reconcile(), true);
    let mut req = reconcile();
    let body = b"id,name,cents\nZ,C,900\n".to_vec();
    req.sample_data = Sample::ReconcileCsv {
        left_csv: body.clone(),
        right_csv: body,
    };
    let second = expect(&req, true);
    assert!(
        first != second,
        "the two distinct invoice samples lead to byte-for-byte identical qualification reports"
    );
}
