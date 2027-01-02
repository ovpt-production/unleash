// SPDX-License-Identifier: Apache-2.0
//! F015. Exercise actual keyboard dispatch, an in-memory Ratatui terminal and
//! typed IPC envelopes captured before transport. No daemon or real terminal.
#![allow(
    clippy::unwrap_used,
    clippy::indexing_slicing,
    clippy::panic,
    clippy::default_trait_access
)]
use crossterm::event::{Event, KeyCode as Key, KeyEvent, KeyModifiers as Mods};
use ratatui::{Terminal, backend::TestBackend};
use serde_json::{Value, json};
use tokio::sync::mpsc::{Receiver, Sender, channel};
use unleash_domain::{AuthorityGeneration, ProjectId, ReceiptId, Revision, Sequence, StreamId};
use unleash_protocol::{
    CommandEnvelope, CommandReceipt, EventCursor, OperationName as Op, ReceiptState,
    ValidateWorkflowDraftPayload,
};
use unleash_tui::{
    BackendCommand as Command, BackendUpdate as Update, TerminalCapabilities, TuiState,
    apply_backend_update, handle_terminal_event, render_once,
    spaces::{
        automations::default_q20_templates, command_form::CommandFormState as Form,
        overview_panel::GuidedSetupDraftState as Draft,
    },
};
use uuid::Uuid;
const PROJECT: ProjectId = ProjectId::from_u128(4);
const ID: Uuid = Uuid::from_u128(33);
fn active() -> TuiState {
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
    d.draft_revision = Revision::new(3);
    d.draft_text = "Initial".into();
    state
}
fn open(s: &mut TuiState, op: Op) {
    let f = Form::open_operation(s, op).unwrap();
    assert_eq!(f.target_operation(), Some(op));
    s.command_drawer = Some(f);
}
fn press(s: &mut TuiState, tx: &Sender<Command>, k: Key, m: Mods) {
    handle_terminal_event(s, Event::Key(KeyEvent::new(k, m)), Some(tx));
}
fn key(s: &mut TuiState, tx: &Sender<Command>, k: Key) {
    press(s, tx, k, Mods::NONE);
}
fn save(s: &mut TuiState, tx: &Sender<Command>) {
    press(s, tx, Key::Char('s'), Mods::CONTROL);
}
fn take(rx: &mut Receiver<Command>) -> CommandEnvelope {
    match rx.try_recv().unwrap() {
        Command::SendCommand { envelope } => envelope,
        _ => panic!("expected a local command envelope"),
    }
}
fn fixture(s: &mut TuiState, op: Op, body: Value) {
    apply_backend_update(
        s,
        Update::QueryAnswered {
            operation: op,
            project_id: Some(PROJECT),
            result: body,
            watermark: None,
        },
    );
}
fn guided() -> TuiState {
    let mut s = active();
    fixture(
        &mut s,
        Op::GetGuidedSetupDraft,
        json!({"draft_id":ID,"project_id":PROJECT,"template_version_id":"template.reconcile-csv@1","name":"orders","goal":"check orders","completion_criteria":["verified"],"sources":["sales.csv"],"mode":"forbidden","model_policy":"forbidden","state":"saved","revision":5,"content_hash":"draft5","validation_receipt_id":null}),
    );
    assert_eq!(draft(&s).expected_revision, Revision::new(5));
    s
}
fn validation(s: &mut TuiState, revision: u64) {
    fixture(
        s,
        Op::GetGuidedSetupValidation,
        json!({"draft_id":ID,"draft_revision":revision,"validation_id":format!("check-{revision}"),"status":"valid","content_hash":format!("draft{revision}"),"missing_prerequisites":[]}),
    );
}
fn preview(s: &mut TuiState, rev: u64) {
    fixture(
        s,
        Op::GetSetupPreview,
        json!({"draft_id":ID,"draft_revision":rev,"validation_id":format!("check-{rev}"),"preview_digest":format!("preview-{rev}"),"steps":["read","compare"],"selected_sources":["sales.csv"]}),
    );
}
fn draft(s: &TuiState) -> &Draft {
    s.spaces.overview_meta.guided_draft.as_ref().unwrap()
}
fn capture(s: &mut TuiState, w: u16, h: u16) -> String {
    let mut terminal = Terminal::new(TestBackend::new(w, h)).unwrap();
    render_once(&mut terminal, s).unwrap();
    let mut out = String::new();
    for cell in terminal.backend().buffer().content() {
        out.push_str(cell.symbol());
    }
    out
}
fn receipt(c: &CommandEnvelope, target: Uuid) -> Update {
    Update::Receipt {
        receipt: CommandReceipt {
            receipt_id: ReceiptId::from_u128(99),
            command_id: c.command_id,
            accepted_at: Default::default(),
            aggregate_id: target,
            new_revision: Revision::new(4),
            operation_id: None,
            state: ReceiptState::Completed,
            event_cursor: EventCursor::new(StreamId::from_u128(100), Sequence::new(8)),
            result_ref: None,
        },
    }
}
#[test]
fn m338d_tui_validate_uses_a_fresh_report_at_revision_zero() {
    let mut s = active();
    let (tx, mut rx) = channel(4);
    open(&mut s, Op::ValidateWorkflowDraft);
    save(&mut s, &tx);
    let sent = take(&mut rx);
    let reference: CommandEnvelope = serde_json::from_str(include_str!(
        "../../../.claude/examples/ipc-validate-workflow-draft.json"
    ))
    .unwrap();
    let payload: ValidateWorkflowDraftPayload =
        serde_json::from_value(Value::Object(sent.payload.clone())).unwrap();
    assert_eq!(payload.draft_id.as_uuid(), ID);
    assert_eq!(payload.draft_revision, Revision::new(3));
    assert_eq!(sent.command_type, reference.command_type);
    assert_eq!(sent.project_id, Some(PROJECT));
    assert_eq!(
        (sent.expected_revision, sent.aggregate_id == ID),
        (reference.expected_revision, false),
        "the daemon creates a new report at revision zero, independent of the draft revision"
    );
}
#[test]
fn m338d_editing_the_normalization_revision_updates_the_envelope_too() {
    let mut s = active();
    let (tx, mut rx) = channel(4);
    open(&mut s, Op::NormalizeWorkflowDraft);
    key(&mut s, &tx, Key::Tab);
    key(&mut s, &tx, Key::Enter);
    key(&mut s, &tx, Key::Backspace);
    key(&mut s, &tx, Key::Char('4'));
    save(&mut s, &tx);
    let sent = take(&mut rx);
    assert_eq!(sent.payload["draft_revision"], 4);
    assert!(
        sent.expected_revision == Revision::INITIAL || sent.expected_revision == Revision::new(4),
        "typed revision 4 paired with envelope revision {}",
        sent.expected_revision.as_u64()
    );
}
#[test]
fn m338d_saved_text_and_cursor_survive_resize_and_double_submission() {
    let mut s = active();
    let (tx, mut rx) = channel(8);
    open(&mut s, Op::SaveWorkflowDraft);
    key(&mut s, &tx, Key::Enter);
    key(&mut s, &tx, Key::End);
    handle_terminal_event(&mut s, Event::Paste(" été".into()), Some(&tx));
    for (w, h) in [(150, 43), (90, 24), (41, 16), (135, 40)] {
        handle_terminal_event(&mut s, Event::Resize(w, h), Some(&tx));
        let display = capture(&mut s, w, h);
        assert!(!display.trim().is_empty());
        let drawer = s.command_drawer.as_ref().unwrap();
        assert_eq!(drawer.fields[0].value, "Initial été");
        assert_eq!(drawer.fields[0].cursor, 11);
    }
    save(&mut s, &tx);
    let sent = take(&mut rx);
    assert_eq!(sent.payload["text"], "Initial été");
    assert_eq!(sent.aggregate_id, ID);
    save(&mut s, &tx);
    assert!(rx.try_recv().is_err());
    apply_backend_update(
        &mut s,
        Update::CommandOutcomeUnknown {
            command_id: sent.command_id,
            reason: "interrupted".into(),
        },
    );
    save(&mut s, &tx);
    assert!(rx.try_recv().is_err());
}
#[test]
fn m338d_foreign_receipt_cannot_replace_the_active_draft() {
    let mut s = active();
    let (tx, mut rx) = channel(4);
    open(&mut s, Op::SaveWorkflowDraft);
    save(&mut s, &tx);
    let sent = take(&mut rx);
    apply_backend_update(&mut s, receipt(&sent, Uuid::from_u128(909)));
    let d = &s.spaces.automations.workflow_draft;
    assert_eq!(
        (d.draft_id.clone(), d.draft_revision),
        (Some(ID.to_string()), Revision::new(3)),
        "a foreign receipt was projected as a completed save"
    );
}
#[test]
fn m338d_offline_and_backpressure_keep_the_draft_available() {
    let mut s = active();
    let (tx, mut rx) = channel(1);
    open(&mut s, Op::SaveWorkflowDraft);
    apply_backend_update(
        &mut s,
        Update::Disconnected {
            reason: "offline".into(),
        },
    );
    save(&mut s, &tx);
    assert!(rx.try_recv().is_err());
    assert!(
        s.command_drawer
            .as_ref()
            .unwrap()
            .validation_error
            .is_some()
    );
    apply_backend_update(&mut s, Update::Connected { cursor: None });
    apply_backend_update(
        &mut s,
        Update::Lineage {
            authority_generation: AuthorityGeneration::from_u128(3),
        },
    );
    tx.try_send(Command::ExecuteQuery {
        operation: Op::ListWorkflows,
    })
    .unwrap();
    save(&mut s, &tx);
    assert!(matches!(rx.try_recv(), Ok(Command::ExecuteQuery { .. })));
    assert!(rx.try_recv().is_err());
    assert_eq!(
        s.command_drawer.as_ref().unwrap().fields[0].value,
        "Initial"
    );
    save(&mut s, &tx);
    assert_eq!(take(&mut rx).payload["text"], "Initial");
}
#[test]
fn m338d_guided_validation_preview_and_edit_cannot_share_obsolete_coordinates() {
    let mut s = guided();
    assert!(draft(&s).ready_for_apply().is_none());
    validation(&mut s, 5);
    assert!(draft(&s).ready_for_apply().is_none());
    preview(&mut s, 5);
    assert_eq!(
        draft(&s).ready_for_apply(),
        Some((ID, "check-5".into(), "preview-5".into()))
    );
    let (tx, mut rx) = channel(4);
    s.command_drawer = Some(Form::open_guided_draft_edit(draft(&s)));
    key(&mut s, &tx, Key::Enter);
    key(&mut s, &tx, Key::End);
    handle_terminal_event(&mut s, Event::Paste(" 2027".into()), Some(&tx));
    save(&mut s, &tx);
    assert!(s.command_drawer.is_none());
    assert!(rx.try_recv().is_err());
    let local = draft(&s);
    assert_eq!(local.name, "orders 2027");
    assert!(local.dirty_fields.contains("name"));
    assert!(
        local.preview_digest.is_none()
            && local.validation_id.is_none()
            && local.ready_for_apply().is_none()
    );
}
#[test]
fn m338d_guided_preview_from_an_older_revision_is_not_applicable() {
    let mut s = guided();
    validation(&mut s, 5);
    preview(&mut s, 3);
    assert!(
        draft(&s).ready_for_apply().is_none(),
        "old preview combined with fresh validation: {:?}",
        draft(&s).ready_for_apply()
    );
}
#[test]
fn m338d_late_validation_cannot_roll_the_loaded_draft_backwards() {
    let mut s = guided();
    validation(&mut s, 5);
    preview(&mut s, 5);
    validation(&mut s, 3);
    assert_eq!(draft(&s).expected_revision, Revision::new(5));
    assert_eq!(draft(&s).validation_id.as_deref(), Some("check-5"));
}
#[test]
fn m338d_foreign_draft_preview_and_conflict_refresh_preserve_local_content() {
    let mut s = guided();
    validation(&mut s, 5);
    fixture(
        &mut s,
        Op::GetSetupPreview,
        json!({"draft_id":Uuid::from_u128(77),"preview_digest":"other"}),
    );
    assert!(draft(&s).preview_digest.is_none());
    s.spaces
        .overview_meta
        .guided_draft
        .as_mut()
        .unwrap()
        .mark_edited(
            "locally edited",
            "check orders",
            vec!["verified".into()],
            vec!["sales.csv".into()],
            "forbidden",
        );
    fixture(
        &mut s,
        Op::GetGuidedSetupDraft,
        json!({"draft_id":ID,"project_id":PROJECT,"name":"on server","revision":6}),
    );
    assert_eq!(draft(&s).name, "locally edited");
    assert!(draft(&s).dirty);
    assert_eq!(
        s.spaces
            .overview_meta
            .server_draft_conflict
            .as_ref()
            .unwrap()
            .name,
        "on server"
    );
}
#[test]
fn m338d_undo_restores_the_original_dirty_fields_and_template_mode() {
    let mut never_clean = vec![];
    let mut wrong_modes = vec![];
    for template in default_q20_templates() {
        let mut d = Draft::from_template(&template, Some(PROJECT));
        let original = d.clone();
        d.mark_edited(
            "changed",
            &original.goal,
            original.completion_criteria.clone(),
            original.sources.clone(),
            &original.model_policy,
        );
        d.mark_edited(
            &original.name,
            &original.goal,
            original.completion_criteria.clone(),
            original.sources.clone(),
            &original.model_policy,
        );
        if !d.dirty_fields.is_empty() || d.dirty {
            never_clean.push(template.id.clone());
        }
        if d.mode != original.mode {
            wrong_modes.push((template.id, original.mode, d.mode));
        }
    }
    assert_eq!(
        (never_clean, wrong_modes),
        (Vec::<String>::new(), Vec::<(String, String, String)>::new())
    );
}
#[test]
fn m338d_grapheme_and_form_focus_navigation_preserve_the_pending_text() {
    let mut s = active();
    let (tx, mut rx) = channel(4);
    open(&mut s, Op::DraftWorkflowFromIntent);
    let initial = s.command_drawer.as_ref().unwrap().fields[0].value.clone();
    key(&mut s, &tx, Key::Enter);
    key(&mut s, &tx, Key::End);
    handle_terminal_event(&mut s, Event::Paste(" 🌊e\u{301}".into()), Some(&tx));
    key(&mut s, &tx, Key::Backspace);
    key(&mut s, &tx, Key::Tab);
    let drawer = s.command_drawer.as_ref().unwrap();
    assert_eq!(drawer.focused_field, 1);
    assert_eq!(drawer.fields[0].value, format!("{initial} 🌊"));
    key(&mut s, &tx, Key::BackTab);
    key(&mut s, &tx, Key::Home);
    key(&mut s, &tx, Key::End);
    key(&mut s, &tx, Key::Enter);
    assert_eq!(
        take(&mut rx).payload["intent_text"],
        format!("{initial} 🌊")
    );
}
