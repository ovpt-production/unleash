// SPDX-License-Identifier: Apache-2.0
//! CLDB-455 : la TUI doit consulter `GetAccountConnection` avec `conn-<aggregate_id>` issu du
//! reçu `ConnectAccount` et afficher `consent_url`.
#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    reason = "Tests TUI CLDB-455"
)]

use crossterm::event::{Event, KeyCode, KeyEvent, KeyModifiers};
use ratatui::Terminal;
use ratatui::backend::TestBackend;
use serde_json::{Map, Value, json};
use tokio::sync::mpsc;
use unleash_domain::{AuthorityGeneration, ReceiptId, Revision, Sequence, StreamId};
use unleash_protocol::{CommandEnvelope, CommandReceipt, EventCursor, OperationName, ReceiptState};
use unleash_tui::spaces::settings::SettingsPane;
use unleash_tui::{
    BackendCommand, BackendUpdate, Space, TerminalCapabilities, TuiState,
    apply_backend_update_with_transport, handle_terminal_event, render_once,
};

const LINEAGE: u128 = 0x0000_0000_0000_4000_8000_0000_0000_0100;
const STREAM: u128 = 0x0202_0000_0000_0000_0000_0000_0000_0001;
const CONSENT_URL: &str = "https://accounts.google.com/o/oauth2/v2/auth?client_id=tui455";

fn key(code: KeyCode) -> Event {
    Event::Key(KeyEvent::new(code, KeyModifiers::NONE))
}

fn ctrl(c: char) -> Event {
    Event::Key(KeyEvent::new(KeyCode::Char(c), KeyModifiers::CONTROL))
}

fn type_str(state: &mut TuiState, text: &str, transport: Option<&mpsc::Sender<BackendCommand>>) {
    for ch in text.chars() {
        handle_terminal_event(state, key(KeyCode::Char(ch)), transport);
    }
}

fn next_sent_command(rx: &mut mpsc::Receiver<BackendCommand>) -> CommandEnvelope {
    while let Ok(cmd) = rx.try_recv() {
        if let BackendCommand::SendCommand { envelope } = cmd {
            return envelope;
        }
    }
    panic!("Aucune commande SendCommand émise");
}

fn next_sent_query(
    rx: &mut mpsc::Receiver<BackendCommand>,
    op: OperationName,
) -> Option<Map<String, Value>> {
    while let Ok(cmd) = rx.try_recv() {
        if let BackendCommand::Query {
            operation, payload, ..
        } = cmd
            && operation == op
        {
            return Some(payload);
        }
    }
    None
}

fn buffer_text(term: &Terminal<TestBackend>) -> String {
    let buf = term.backend().buffer();
    let mut out = String::new();
    for y in 0..buf.area.height {
        for x in 0..buf.area.width {
            out.push_str(buf[(x, y)].symbol());
        }
        out.push('\n');
    }
    out
}

#[test]
fn cldb_455_tui_queries_conn_id_from_receipt_and_displays_consent_url() {
    let mut state = TuiState::new(TerminalCapabilities::default());
    let (tx, mut rx) = mpsc::channel::<BackendCommand>(32);
    let transport = Some(&tx);
    let mut term = Terminal::new(TestBackend::new(240, 40)).expect("TestBackend");

    apply_backend_update_with_transport(
        &mut state,
        BackendUpdate::Connected { cursor: None },
        transport,
    );
    apply_backend_update_with_transport(
        &mut state,
        BackendUpdate::Lineage {
            authority_generation: AuthorityGeneration::from_u128(LINEAGE),
        },
        transport,
    );
    handle_terminal_event(&mut state, key(KeyCode::Char('0')), transport);
    assert_eq!(state.active_space, Space::Settings);
    state.spaces.settings.pane = SettingsPane::ConnectorsOAuth;
    while rx.try_recv().is_ok() {}

    // 1. Lancer ConnectAccount via palette alors qu aucun compte n existe encore.
    handle_terminal_event(&mut state, ctrl('p'), transport);
    type_str(&mut state, "ConnectAccount", transport);
    handle_terminal_event(&mut state, key(KeyCode::Enter), transport);
    handle_terminal_event(&mut state, ctrl('s'), transport);
    handle_terminal_event(&mut state, key(KeyCode::Char('y')), transport);
    let connect_env = next_sent_command(&mut rx);
    assert_eq!(connect_env.command_type, "ConnectAccount");
    let expected_conn_id = format!("conn-{}", connect_env.aggregate_id);

    // 2. Recevoir le reçu Completed de ConnectAccount.
    apply_backend_update_with_transport(
        &mut state,
        BackendUpdate::Receipt {
            receipt: CommandReceipt {
                receipt_id: ReceiptId::from_u128(0x4550_0001),
                command_id: connect_env.command_id,
                accepted_at: "2026-12-03T12:00:00Z".parse().unwrap(),
                aggregate_id: connect_env.aggregate_id,
                new_revision: Revision::new(1),
                operation_id: None,
                state: ReceiptState::Completed,
                event_cursor: EventCursor::new(StreamId::from_u128(STREAM), Sequence::new(10)),
                result_ref: Some(expected_conn_id.clone()),
            },
        },
        transport,
    );
    while rx.try_recv().is_ok() {}

    // 3. Consulter GetAccountConnection via palette -> doit envoyer connection_id = conn-<aggregate_id>.
    handle_terminal_event(&mut state, ctrl('p'), transport);
    type_str(&mut state, "GetAccountConnection", transport);
    handle_terminal_event(&mut state, key(KeyCode::Enter), transport);
    let q_payload = next_sent_query(&mut rx, OperationName::GetAccountConnection)
        .expect("CLDB-455: GetAccountConnection doit être émis après le reçu ConnectAccount");
    assert_eq!(
        q_payload.get("connection_id").and_then(Value::as_str),
        Some(expected_conn_id.as_str()),
        "CLDB-455: GetAccountConnection doit envoyer conn-<aggregate_id> et non account_id"
    );

    // 4. Réponse GetAccountConnection portant consent_url -> doit être affichée dans l écran Connecteurs.
    apply_backend_update_with_transport(
        &mut state,
        BackendUpdate::QueryAnswered {
            operation: OperationName::GetAccountConnection,
            project_id: None,
            result: json!({
                "connection_id": expected_conn_id,
                "state": "user_action_required",
                "consent_url": CONSENT_URL
            }),
            watermark: None,
        },
        transport,
    );
    // Fermer l inspecteur de palette pour vérifier l affichage persistant dans Settings::ConnectorsOAuth.
    handle_terminal_event(&mut state, key(KeyCode::Esc), transport);
    render_once(&mut term, &mut state).expect("rendu TUI");
    let screen = buffer_text(&term);
    assert!(
        screen.contains(CONSENT_URL),
        "CLDB-455: consent_url doit être affichée dans l écran Connecteurs TUI :\n{screen}"
    );
}
