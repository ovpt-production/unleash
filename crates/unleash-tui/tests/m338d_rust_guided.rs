// SPDX-License-Identifier: Apache-2.0
//! F015/Q20. Fresh and restored guided sessions, typed daemon projections,
//! conflict merging, keyboard confirmations and real rendered terminal buffers.
#![allow(
    clippy::unwrap_used,
    clippy::indexing_slicing,
    clippy::panic,
    clippy::manual_let_else,
    clippy::semicolon_if_nothing_returned,
    clippy::unnecessary_semicolon
)]
use crossterm::event::{Event, KeyCode as Key, KeyEvent, KeyModifiers};
use ratatui::{Terminal, backend::TestBackend};
use serde_json::{Value, json};
use tokio::sync::mpsc::{Receiver, Sender, channel};
use unleash_domain::{AuthorityGeneration, ProjectId, ReceiptId, Revision, Sha256Digest};
use unleash_protocol::{
    CommandEnvelope, OperationName as Op,
    dto::missions_conv::{
        ApplyGuidedSetupPayload, GuidedSetupDraftProjection, GuidedSetupValidationProjection,
        SaveGuidedSetupDraftPayload, SetupPreviewProjection, ValidateGuidedSetupPayload,
    },
};
use unleash_tui::{
    BackendCommand as Command, BackendUpdate as Update, TerminalCapabilities, TuiState,
    apply_backend_update, handle_terminal_event, render_once,
    spaces::overview_panel::{GuidedSetupDraftState as Draft, OverviewSubView},
};
use uuid::Uuid;
const PROJECT: ProjectId = ProjectId::from_u128(4);
const ID: Uuid = Uuid::from_u128(33);
fn digest(value: &str) -> Sha256Digest {
    Sha256Digest::from_bytes(value.as_bytes())
}
struct View {
    state: TuiState,
    tx: Sender<Command>,
    rx: Receiver<Command>,
}
impl View {
    fn new() -> Self {
        let mut state = TuiState::new(TerminalCapabilities::default());
        apply_backend_update(&mut state, Update::Connected { cursor: None });
        apply_backend_update(
            &mut state,
            Update::Lineage {
                authority_generation: AuthorityGeneration::from_u128(3),
            },
        );
        state.spaces.overview.selected_project = Some(PROJECT);
        let (tx, rx) = channel(48);
        let mut me = Self { state, tx, rx };
        me.key(Key::Char('g'));
        assert_eq!(
            me.state.spaces.overview_meta.sub_view,
            OverviewSubView::DashboardAndOnboarding
        );
        me
    }
    fn key(&mut self, code: Key) {
        handle_terminal_event(
            &mut self.state,
            Event::Key(KeyEvent::new(code, KeyModifiers::NONE)),
            Some(&self.tx),
        );
    }
    fn send(&mut self, key: char, op: Op) -> CommandEnvelope {
        self.key(Key::Char(key));
        assert!(
            self.state.spaces.overview_meta.pending_confirm.is_some(),
            "{}",
            self.state.status_line
        );
        assert!(self.rx.try_recv().is_err());
        self.key(Key::Enter);
        let command = match self.rx.try_recv().unwrap() {
            Command::SendCommand { envelope } => envelope,
            _ => panic!("only a local command was expected"),
        };
        assert_eq!(command.command_type, op.as_str());
        assert_eq!(command.project_id, Some(PROJECT));
        command
    }
    fn answer(&mut self, operation: Op, result: Value) {
        apply_backend_update(
            &mut self.state,
            Update::QueryAnswered {
                operation,
                project_id: Some(PROJECT),
                result,
                watermark: None,
            },
        );
    }
    fn draft(&mut self) -> &mut Draft {
        self.state
            .spaces
            .overview_meta
            .guided_draft
            .as_mut()
            .unwrap()
    }
    fn load(&mut self, v: Value) {
        let typed: GuidedSetupDraftProjection = serde_json::from_value(v).unwrap();
        self.answer(
            Op::GetGuidedSetupDraft,
            serde_json::to_value(typed).unwrap(),
        );
    }
    fn valid(&mut self) {
        let typed:GuidedSetupValidationProjection=serde_json::from_value(json!({"validation_id":"validation-7","draft_id":ID.to_string(),"draft_revision":7,
   "content_hash":digest("orders"),"template_version_id":"template.supervised-report@1","catalogue_digest":digest("catalogue"),"status":"valid",
   "diagnostics":[],"missing_prerequisites":[],"preview_digest":digest("preview-7"),"command_receipt_id":ReceiptId::from_u128(99),"validated_at_ms":2000})).unwrap();
        self.answer(
            Op::GetGuidedSetupValidation,
            serde_json::to_value(typed).unwrap(),
        );
    }
    fn preview(&mut self, name: &str) {
        let typed:SetupPreviewProjection=serde_json::from_value(json!({"draft_id":ID.to_string(),"template_id":"template.supervised-report",
    "preview_digest":digest(name),"source_mode":"supervised","steps":["read orders","summarize"],"owner_ref":"user:fixture","agents_required":true,
    "selected_sources":["orders.csv"],"potential_effects":[],"covered_permissions":[],"missing_permissions":[],"input_refs":[],"unknown_or_stale_items":[]})).unwrap();
        self.answer(Op::GetSetupPreview, serde_json::to_value(typed).unwrap());
    }
    fn frame(&mut self, w: u16, h: u16) -> String {
        handle_terminal_event(&mut self.state, Event::Resize(w, h), Some(&self.tx));
        let mut t = Terminal::new(TestBackend::new(w, h)).unwrap();
        render_once(&mut t, &mut self.state).unwrap();
        let mut text = String::new();
        for cell in t.backend().buffer().content() {
            text.push_str(cell.symbol());
        }
        text
    }
}
fn record(id: Uuid, revision: u64) -> Value {
    json!({"draft_id":id.to_string(),"project_id":PROJECT,"template_version_id":"template.supervised-report@1","name":"orders",
 "goal":"collect","completion_criteria":["verified"],"sources":["orders.csv"],"parameters":{"page":2},
 "provider_profile_ref":"profile-A","budget_micros":500,"policy_refs":["report"],"model_policy":"allowed_bounded",
 "state":"draft","revision":revision,"content_hash":digest("orders"),"created_by_actor":"user:fixture","created_at_ms":1000,"saved_at_ms":1500})
}
fn active() -> View {
    let mut v = View::new();
    v.load(record(ID, 7));
    assert_eq!(v.draft().expected_revision, Revision::new(7));
    v
}
#[test]
fn m338d_dashboard_can_be_refreshed_and_read_at_multiple_sizes() {
    let mut v = View::new();
    assert!(!v.state.spaces.overview_meta.capacity_loaded);
    v.key(Key::Char('r'));
    let mut requested = vec![];
    while let Ok(c) = v.rx.try_recv() {
        match c {
            Command::Query { operation, .. } | Command::ExecuteQuery { operation } => {
                requested.push(operation)
            }
            _ => panic!("refresh may only read"),
        }
    }
    for op in [
        Op::GetOverview,
        Op::ListGuidedTemplates,
        Op::GetHealth,
        Op::ListGoals,
        Op::ListAlerts,
        Op::GetDaemonStatus,
    ] {
        assert!(requested.contains(&op), "{op:?}");
    }
    v.answer(Op::GetOverview,json!({"pool":{"active_slots":3,"effective_limit":5,"requested_limit":2,"control_reserve":1,"queued_count":4},
  "pending_approvals":2,"dead_letter_count":1,"guided_setup_drafts":[record(ID,7),record(Uuid::from_u128(34),4)]}));
    let m = &v.state.spaces.overview_meta;
    assert!(m.capacity_loaded && m.overview_loaded);
    assert_eq!(m.pending_tasks, 4);
    assert!(m.capacity_summary().contains("3/5"));
    assert_eq!(m.saved_drafts.len(), 2);
    for linear in [false, true] {
        v.state.capabilities.linear_reader_mode = linear;
        for ascii in [false, true] {
            v.state.capabilities.ascii_only = ascii;
            for (w, h) in [(170, 45), (110, 32), (74, 24), (36, 12)] {
                let rendered = v.frame(w, h);
                assert!(!rendered.trim().is_empty());
                assert_eq!(v.state.spaces.overview_meta.saved_drafts.len(), 2);
            }
        }
    }
}
#[test]
fn m338d_first_day_guided_keys_only_submit_an_explicitly_confirmed_choice() {
    let mut v = View::new();
    for k in ['a', 'p', 'w', 't'] {
        v.key(Key::Char(k));
        assert!(v.state.spaces.overview_meta.pending_confirm.is_none());
        assert!(v.rx.try_recv().is_err());
    }
    for k in [
        Key::End,
        Key::Up,
        Key::Down,
        Key::PageUp,
        Key::PageDown,
        Key::Home,
    ] {
        v.key(k);
        assert!(v.state.spaces.overview_meta.selected_template < 6);
    }
    assert_eq!(v.state.spaces.overview_meta.selected_template, 0);
    v.key(Key::Char('n'));
    assert!(v.state.spaces.overview_meta.pending_confirm.is_some());
    v.key(Key::Esc);
    assert!(v.rx.try_recv().is_err());
    let c = v.send('n', Op::CreateGuidedSetupDraft);
    assert_eq!(c.expected_revision, Revision::INITIAL);
    assert_eq!(c.payload["template_id"], "template.reconcile-csv");
    assert!(!c.aggregate_id.is_nil());
    assert!(v.rx.try_recv().is_err());
}
#[test]
fn m338d_fresh_validation_and_matching_preview_project_a_usable_apply_command() {
    let mut v = active();
    let c = v.send('t', Op::ValidateGuidedSetup);
    let valid: ValidateGuidedSetupPayload =
        serde_json::from_value(Value::Object(c.payload)).unwrap();
    assert_eq!(valid.draft_id, Some(ID.to_string()));
    assert_eq!(c.expected_revision, Revision::new(7));
    let mut v = active();
    v.valid();
    v.key(Key::Char('p'));
    match v.rx.try_recv().unwrap() {
        Command::Query {
            operation: Op::GetSetupPreview,
            payload,
            ..
        } => assert_eq!(payload["draft_revision"], 7),
        _ => panic!("expected preview query"),
    };
    v.preview("preview-7");
    let c = v.send('a', Op::ApplyGuidedSetup);
    let p: ApplyGuidedSetupPayload = serde_json::from_value(Value::Object(c.payload)).unwrap();
    assert_eq!(p.draft_id, Some(ID.to_string()));
    assert_eq!(p.draft_revision, Some(7));
    assert_eq!(p.preview_digest, Some(digest("preview-7")));
    assert_eq!(p.validation_id.as_deref(), Some("validation-7"));
    assert_eq!(p.content_hash, Some(digest("orders")));
    assert!(v.rx.try_recv().is_err());
}
#[test]
fn m338d_stale_preview_cannot_be_sent_with_a_new_validation_in_a_typed_apply_command() {
    let mut v = active();
    v.valid();
    v.preview("preview-3");
    v.key(Key::Char('a'));
    if v.state.spaces.overview_meta.pending_confirm.is_some() {
        v.key(Key::Enter);
        if let Ok(Command::SendCommand { envelope }) = v.rx.try_recv() {
            let p: ApplyGuidedSetupPayload =
                serde_json::from_value(Value::Object(envelope.payload)).unwrap();
            assert_eq!(p.validation_id.as_deref(), Some("validation-7"));
            assert_eq!(
                p.preview_digest,
                Some(digest("preview-7")),
                "stale preview accepted in the local apply envelope"
            );
        }
    }
}
#[test]
fn m338d_guided_removing_parameters_and_provider_is_encoded_as_explicit_clear() {
    let mut v = active();
    let d = v.draft();
    d.mark_edited_cas(
        "orders",
        "collect",
        vec!["verified".into()],
        vec!["orders.csv".into()],
        None,
        "allowed_bounded",
        None,
        None,
        vec![],
    );
    for key in [
        "parameters",
        "provider_profile_ref",
        "budget_micros",
        "policy_refs",
    ] {
        assert!(d.dirty_fields.contains(key), "{key}");
    }
    let saved = v.send('w', Op::SaveGuidedSetupDraft);
    assert_eq!(saved.payload.get("budget_micros"), Some(&Value::Null));
    assert_eq!(saved.payload.get("policy_refs"), Some(&json!([])));
    let _p: SaveGuidedSetupDraftPayload =
        serde_json::from_value(Value::Object(saved.payload.clone())).unwrap();
    let missing: Vec<_> = ["parameters", "provider_profile_ref"]
        .into_iter()
        .filter(|k| !saved.payload.contains_key(*k))
        .collect();
    assert!(
        missing.is_empty(),
        "local clear was omitted from the save payload: {missing:?}"
    );
}
#[test]
fn m338d_completed_refresh_removes_optional_values_deleted_on_another_editor() {
    let mut v = active();
    let mut remote = record(ID, 8);
    let obj = remote.as_object_mut().unwrap();
    obj.insert("parameters".into(), json!({}));
    obj.remove("provider_profile_ref");
    obj.remove("budget_micros");
    obj.insert("content_hash".into(), json!(digest("edited")));
    v.load(remote);
    let d = v.draft();
    assert_eq!(d.expected_revision, Revision::new(8));
    assert_eq!(d.budget_micros, None);
    assert_eq!(d.parameters, Some(serde_json::Map::new()));
    assert_eq!(
        d.provider_profile_ref, None,
        "a removed provider was retained after full refresh"
    );
}
#[test]
fn m338d_two_queued_draft_reads_cannot_replace_the_latest_selection() {
    let mut v = View::new();
    let second = Uuid::from_u128(34);
    v.answer(
        Op::GetOverview,
        json!({"guided_setup_drafts":[record(ID,7),record(second,4)]}),
    );
    v.key(Key::Tab);
    v.key(Key::Enter);
    let first_read = v.rx.try_recv().unwrap();
    assert!(
        matches!(first_read,Command::Query{operation:Op::GetGuidedSetupDraft,ref payload,..}if payload["draft_id"]==ID.to_string())
    );
    v.key(Key::Down);
    v.key(Key::Enter);
    let second_read = v.rx.try_recv().unwrap();
    assert!(
        matches!(second_read,Command::Query{operation:Op::GetGuidedSetupDraft,ref payload,..}if payload["draft_id"]==second.to_string())
    );
    v.load(record(second, 4));
    assert_eq!(v.draft().draft_id, Some(second));
    v.load(record(ID, 7));
    assert_eq!(
        v.draft().draft_id,
        Some(second),
        "late read replaced the selected draft"
    );
}
#[test]
fn m338d_conflict_merge_preserves_all_nine_local_fields_and_identifies_server_changes() {
    let mut v = active();
    let d = v.draft();
    d.mark_edited_cas(
        "local",
        "local goal",
        vec!["local rule".into()],
        vec!["local.csv".into()],
        Some(serde_json::from_value(json!({"p":1})).unwrap()),
        "forbidden",
        Some("profile-B".into()),
        Some(300),
        vec!["own".into()],
    );
    assert_eq!(d.dirty_fields.len(), 9);
    d.awaiting_conflict_reload = true;
    let mut next = record(ID, 8);
    next["name"] = json!("remote");
    next["goal"] = json!("remote goal");
    next["completion_criteria"] = json!(["remote rule"]);
    next["sources"] = json!(["other.csv"]);
    next["parameters"] = json!({"page":3});
    next["budget_micros"] = json!(600);
    next["provider_profile_ref"] = json!("profile-C");
    next["policy_refs"] = json!(["other"]);
    v.load(next);
    let d = v.draft();
    assert_eq!(d.name, "local");
    assert_eq!(d.sources, ["local.csv"]);
    assert_eq!(d.conflicting_fields.len(), 8);
    assert!(!d.awaiting_conflict_reload);
    assert!(d.dirty);
    assert_eq!(d.expected_revision, Revision::new(8));
    v.key(Key::Char('t'));
    v.key(Key::Char('p'));
    v.key(Key::Char('a'));
    assert!(v.rx.try_recv().is_err());
    assert!(v.state.spaces.overview_meta.pending_confirm.is_none());
}
