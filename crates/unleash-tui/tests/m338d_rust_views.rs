// SPDX-License-Identifier: Apache-2.0
//! F015. IPC responses as typed by the actual daemon, consumed by the TUI.
#![allow(
    clippy::unwrap_used,
    clippy::indexing_slicing,
    clippy::panic,
    clippy::manual_let_else,
    clippy::semicolon_if_nothing_returned
)]
use crossterm::event::{Event, KeyCode as Key, KeyEvent, KeyModifiers};
use serde_json::{Value, json};
use tokio::sync::mpsc::channel;
use unleash_domain::{AuthorityGeneration, ProjectId, ReceiptId, Revision, RunId, Sha256Digest};
use unleash_protocol::{
    CommandEnvelope, OperationName as Op, PublishWorkflowVersionPayload, SaveWorkflowDraftPayload,
    WorkflowValidationProjection,
    dto::workflows_auto::{
        AutomationEvaluationProjection, EvaluateAutomationDraftPayload, PauseRunPayload,
        PublishAutomationVersionPayload, ResumeRunPayload, SaveAutomationDraftPayload,
        SearchAutomationsResponse, SimulateWorkflowPayload, ValidateAutomationDraftPayload,
    },
};
use unleash_tui::{
    BackendCommand as Command, BackendUpdate as Update, TerminalCapabilities, TuiState,
    apply_backend_update, handle_terminal_event, spaces::command_form::CommandFormState as Form,
};
use uuid::Uuid;
const PROJECT: ProjectId = ProjectId::from_u128(4);
const ID: Uuid = Uuid::from_u128(33);
fn state() -> TuiState {
    let mut state = TuiState::new(TerminalCapabilities::default());
    apply_backend_update(&mut state, Update::Connected { cursor: None });
    apply_backend_update(
        &mut state,
        Update::Lineage {
            authority_generation: AuthorityGeneration::from_u128(3),
        },
    );
    state.spaces.overview.selected_project = Some(PROJECT);
    let d = &mut state.spaces.automations.workflow_draft;
    d.draft_id = Some(ID.to_string());
    d.draft_revision = Revision::new(8);
    d.draft_text = "active draft".into();
    d.workflow_id = "orders".into();
    state
}
fn answer(s: &mut TuiState, operation: Op, result: Value) {
    apply_backend_update(
        s,
        Update::QueryAnswered {
            operation,
            project_id: Some(PROJECT),
            result,
            watermark: None,
        },
    );
}
fn command(s: &mut TuiState, op: Op, fields: &[(&str, &str)]) -> CommandEnvelope {
    let (mut rx, tx) = {
        let (a, b) = channel(2);
        (b, a)
    };
    let mut drawer = Form::open_operation(s, op).unwrap();
    for (k, v) in fields {
        let field = drawer.fields.iter_mut().find(|f| f.key == *k).unwrap();
        field.value = v.to_string();
        field.edited_by_user = true;
    }
    let confirm = drawer.requires_confirmation;
    s.command_drawer = Some(drawer);
    let press = |s: &mut TuiState, k| {
        handle_terminal_event(
            s,
            Event::Key(KeyEvent::new(k, KeyModifiers::NONE)),
            Some(&tx),
        )
    };
    press(s, Key::Char('x'));
    if confirm {
        assert!(rx.try_recv().is_err());
        press(s, Key::Char('n'));
        assert!(rx.try_recv().is_err());
        press(s, Key::Char('x'));
        press(s, Key::Enter);
    }
    let sent = match rx.try_recv() {
        Ok(Command::SendCommand { envelope }) => envelope,
        _ => panic!("operation {op:?} failed to dispatch: {}", s.status_line),
    };
    assert_eq!(sent.command_type, op.as_str());
    assert_eq!(sent.project_id, Some(PROJECT));
    assert!(rx.try_recv().is_err());
    sent
}
fn projection(verdict: &str) -> Value {
    let v = json!({"evaluation_id":"eval-1","draft_id":ID.to_string(),"draft_revision":8,"candidate_content_hash":Sha256Digest::from_bytes(b"orders"),
 "qualification_workflow_version_id":"orders:v2","evaluation_run_id":RunId::from_u128(902),"data_revision_id":"orders:1",
 "automation_mode":"replay","model_policy":"forbidden","target_category":"simulation","target_ref":"simulation:orders",
 "evaluation_report_id":"report-2","model_dispatch_count":0,"model_denied_attempt_count":0,"state":verdict,
 "limitations":["one input absent"],"command_receipt_id":ReceiptId::from_u128(992),"revision":9,"created_at_ms":12,"completed_at_ms":34});
    let typed: AutomationEvaluationProjection = serde_json::from_value(v).unwrap();
    serde_json::to_value(typed).unwrap()
}
fn validation() -> Value {
    let root: Value = serde_json::from_str(include_str!(
        "../../../.claude/examples/ipc-get-workflow-validation-valid-response.json"
    ))
    .unwrap();
    let mut v = root["result"].clone();
    v["draft_id"] = json!(ID);
    v["project_id"] = json!(PROJECT);
    v["draft_revision"] = json!(8);
    let typed: WorkflowValidationProjection = serde_json::from_value(v).unwrap();
    serde_json::to_value(typed).unwrap()
}
#[test]
fn m338d_terminal_uses_state_from_all_daemon_evaluation_results() {
    let mut s = state();
    let mut wrong = vec![];
    for status in [
        "prepared",
        "running",
        "passed",
        "failed",
        "cancelled",
        "inconclusive",
    ] {
        answer(&mut s, Op::GetAutomationEvaluation, projection(status));
        let p = s.spaces.automations.dry_run.as_ref().unwrap();
        assert_eq!(p.draft_id, ID.to_string());
        assert_eq!(p.revision, Revision::new(9));
        if p.verdict != status {
            wrong.push((status, p.verdict.clone()));
        }
    }
    assert!(
        wrong.is_empty(),
        "actual terminal state to TUI verdict: {wrong:?}"
    );
}
#[test]
fn m338d_terminal_keeps_the_evaluation_run_and_target_in_the_read_model() {
    let mut s = state();
    answer(&mut s, Op::GetAutomationEvaluation, projection("failed"));
    let p = s.spaces.automations.dry_run.as_ref().unwrap();
    assert_eq!(
        (
            p.run_id.clone(),
            p.target.as_str(),
            p.detail.contains("one input absent")
        ),
        (Some(RunId::from_u128(902).to_string()), "simulation", true)
    );
}
#[test]
fn m338d_validation_of_an_inactive_draft_is_not_published_from_the_active_one() {
    let mut s = state();
    let mut unrelated = validation();
    unrelated["draft_id"] = json!(Uuid::from_u128(42));
    let unrelated_report = unrelated["validation_report_id"].clone();
    answer(&mut s, Op::GetWorkflowValidation, unrelated);
    if s.spaces
        .automations
        .workflow_draft
        .validation_report_id
        .is_some()
    {
        let sent = command(&mut s, Op::PublishWorkflowVersion, &[]);
        assert_eq!(sent.payload["draft_id"], json!(ID));
        assert_ne!(
            sent.payload["validation_report_id"], unrelated_report,
            "an active draft publication was assembled with a different draft's report"
        );
    }
}
#[test]
fn m338d_loading_another_draft_clears_the_previous_publication_receipt() {
    let mut s = state();
    answer(&mut s, Op::GetWorkflowValidation, validation());
    assert_eq!(
        s.spaces.automations.workflow_draft.validation_status,
        "valid"
    );
    let resp: Value = serde_json::from_str(include_str!(
        "../../../.claude/examples/ipc-get-workflow-text-draft-response.json"
    ))
    .unwrap();
    let mut incoming = resp["result"].clone();
    incoming["project_id"] = json!(PROJECT);
    answer(&mut s, Op::GetWorkflowDraft, incoming.clone());
    let view = &s.spaces.automations.workflow_draft;
    assert_eq!(view.draft_text, incoming["text"].as_str().unwrap());
    assert!(
        view.validation_report_id.is_none()
            && view.normalized_digest.is_none()
            && view.validation_status != "valid",
        "different draft still carries valid, report and normalized digest"
    );
}
#[test]
fn m338d_tui_saves_the_exact_text_returned_by_get_draft() {
    let mut s = state();
    let doc: Value = serde_json::from_str(include_str!(
        "../../../.claude/examples/ipc-get-workflow-text-draft-response.json"
    ))
    .unwrap();
    let mut incoming = doc["result"].clone();
    incoming["project_id"] = json!(PROJECT);
    answer(&mut s, Op::GetWorkflowDraft, incoming.clone());
    let sent = command(&mut s, Op::SaveWorkflowDraft, &[]);
    let actual: SaveWorkflowDraftPayload =
        serde_json::from_value(Value::Object(sent.payload)).unwrap();
    assert_eq!(
        actual.text,
        incoming["text"].as_str().unwrap(),
        "opening and saving with no edits must preserve the draft bytes"
    );
}
#[test]
fn m338d_tui_publication_confirmation_carries_the_exact_successful_validation() {
    let mut s = state();
    let response = validation();
    answer(&mut s, Op::GetWorkflowValidation, response.clone());
    let sent = command(&mut s, Op::PublishWorkflowVersion, &[]);
    let payload: PublishWorkflowVersionPayload =
        serde_json::from_value(Value::Object(sent.payload)).unwrap();
    assert_eq!(sent.expected_revision, Revision::new(8));
    assert_eq!(sent.aggregate_id, payload.draft_id().as_uuid());
    assert_eq!(payload.draft_revision(), sent.expected_revision);
    assert_eq!(
        payload.validation_report_id().to_string(),
        response["validation_report_id"].as_str().unwrap()
    );
    assert_eq!(
        payload.normalized_digest().as_prefixed_str(),
        response["normalized_digest"].as_str().unwrap()
    );
    assert_eq!(payload.workflow_id(), "orders");
    assert_eq!(payload.expected_previous_version(), 0);
}
#[test]
fn m338d_tui_simulation_and_selected_run_commands_deserialize_through_the_protocol() {
    let mut s = state();
    let sent = command(&mut s, Op::SimulateWorkflow, &[]);
    let payload: SimulateWorkflowPayload =
        serde_json::from_value(Value::Object(sent.payload)).unwrap();
    assert_eq!(payload.draft_id.unwrap().as_uuid(), ID);
    let run = RunId::from_u128(78);
    for op in [Op::PauseRun, Op::ResumeRun] {
        let out = command(
            &mut s,
            op,
            &[("run_id", &run.to_string()), ("reason", "review")],
        );
        assert_eq!(out.aggregate_id, run.as_uuid());
        let payload = Value::Object(out.payload);
        if op == Op::PauseRun {
            let x: PauseRunPayload = serde_json::from_value(payload).unwrap();
            assert_eq!(x.run_id, Some(run));
            assert_eq!(x.reason.as_deref(), Some("review"));
        } else {
            let x: ResumeRunPayload = serde_json::from_value(payload).unwrap();
            assert_eq!(x.run_id, Some(run));
            assert_eq!(x.reason.as_deref(), Some("review"));
        }
    }
}
#[test]
fn m338d_automation_all_commands_use_the_same_loaded_draft_revision() {
    let mut s = state();
    let mut seen = vec![];
    for op in [
        Op::ValidateAutomationDraft,
        Op::EvaluateAutomationDraft,
        Op::SaveAutomationDraft,
        Op::PublishAutomationVersion,
    ] {
        let c = command(&mut s, op, &[]);
        assert_eq!(c.aggregate_id, ID);
        let p = Value::Object(c.payload);
        let revision = match op {
            Op::SaveAutomationDraft => {
                let _: SaveAutomationDraftPayload = serde_json::from_value(p).unwrap();
                c.expected_revision.as_u64()
            }
            Op::ValidateAutomationDraft => {
                serde_json::from_value::<ValidateAutomationDraftPayload>(p)
                    .unwrap()
                    .draft_revision
                    .unwrap()
            }
            Op::EvaluateAutomationDraft => {
                serde_json::from_value::<EvaluateAutomationDraftPayload>(p)
                    .unwrap()
                    .draft_revision
                    .unwrap()
            }
            Op::PublishAutomationVersion => {
                serde_json::from_value::<PublishAutomationVersionPayload>(p)
                    .unwrap()
                    .draft_revision
                    .unwrap()
            }
            _ => unreachable!(),
        };
        assert_eq!(revision, c.expected_revision.as_u64());
        seen.push(revision);
    }
    assert_eq!(
        seen,
        vec![8, 8, 8, 8],
        "validate, evaluate, save and publish must agree on the active revision"
    );
}
#[test]
fn m338d_search_automation_projection_replaces_previous_results_on_empty_page() {
    let mut s = state();
    let response:SearchAutomationsResponse=serde_json::from_value(json!({"items":[{"automation_id":"orders","name":"orders","version":1,"mode":"replay","model_policy":"forbidden","status":"published"}],"next_cursor":"off:1"})).unwrap();
    answer(
        &mut s,
        Op::SearchAutomations,
        serde_json::to_value(response).unwrap(),
    );
    assert_eq!(s.spaces.automations.published_automations, ["orders"]);
    answer(&mut s, Op::SearchAutomations, json!({"items":[]}));
    assert!(s.spaces.automations.published_automations.is_empty());
}
