// SPDX-License-Identifier: Apache-2.0
//! CLDB-615 : le terminal (raccourci Settings `o` et formulaire Ctrl+P `ConnectAccount`) doit
//! transmettre `account_id` lors du renouvellement OAuth d'un compte existant.

#![expect(
    clippy::expect_used,
    reason = "Tests d'intégration CLDB-615 sur unleash-tui"
)]

use crossterm::event::{Event, KeyCode, KeyEvent, KeyModifiers};
use serde_json::{Value, json};
use tokio::sync::mpsc;
use unleash_domain::{AuthorityGeneration, Revision, Sequence, StreamId};
use unleash_protocol::{CommandEnvelope, EventCursor, OperationName};
use unleash_tui::spaces::settings::SettingsPane;
use unleash_tui::{
    BackendCommand, BackendUpdate, Space, TerminalCapabilities, TuiState,
    apply_backend_update_with_transport, handle_terminal_event,
};
use uuid::Uuid;

const LINEAGE: u128 = 0x0000_0000_0000_4000_8000_0000_0000_0615;
const STREAM: u128 = 0x0615_0000_0000_0000_0000_0000_0000_0001;
const ACCOUNT_ID: u128 = 0x0615_0000_0000_4000_8000_0000_0000_0010;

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
    panic!("aucune commande SendCommand émise par la TUI");
}

fn state_with_auth_required_oauth() -> (
    TuiState,
    mpsc::Sender<BackendCommand>,
    mpsc::Receiver<BackendCommand>,
) {
    let (tx, mut rx) = mpsc::channel(32);
    let mut state = TuiState::new(TerminalCapabilities::default());
    apply_backend_update_with_transport(
        &mut state,
        BackendUpdate::Connected { cursor: None },
        Some(&tx),
    );
    apply_backend_update_with_transport(
        &mut state,
        BackendUpdate::Lineage {
            authority_generation: AuthorityGeneration::from_u128(LINEAGE),
        },
        Some(&tx),
    );
    apply_backend_update_with_transport(
        &mut state,
        BackendUpdate::QueryAnswered {
            operation: OperationName::ListConnectorAccounts,
            project_id: None,
            result: json!({
                "accounts": [
                    {
                        "account_id": Uuid::from_u128(ACCOUNT_ID).to_string(),
                        "provider": "google_drive",
                        "status": "auth_required",
                        "consented_scopes": ["openid", "https://www.googleapis.com/auth/drive.readonly"],
                        "client_profile": "ovpt_official",
                        "revision": 2
                    }
                ]
            }),
            watermark: Some(EventCursor::new(
                StreamId::from_u128(STREAM),
                Sequence::new(1),
            )),
        },
        Some(&tx),
    );
    state.active_space = Space::Settings;
    state.spaces.settings.pane = SettingsPane::ConnectorsOAuth;
    state.spaces.settings.selected_connector = 0;
    while rx.try_recv().is_ok() {}
    (state, tx, rx)
}

#[test]
fn cldb_615_tui_settings_transmet_account_id_au_renouvellement_oauth() {
    let (mut state, tx, mut rx) = state_with_auth_required_oauth();
    let acc_id = Uuid::from_u128(ACCOUNT_ID);

    handle_terminal_event(&mut state, key(KeyCode::Char('o')), Some(&tx));
    handle_terminal_event(&mut state, key(KeyCode::Char('y')), Some(&tx));

    let env = next_sent_command(&mut rx);
    assert_eq!(env.command_type, "ConnectAccount");
    assert_eq!(env.expected_revision, Revision::INITIAL);
    assert_ne!(env.aggregate_id, acc_id);
    assert_eq!(
        env.payload.get("auth_mode").and_then(Value::as_str),
        Some("oauth_pkce")
    );
    assert_eq!(
        env.payload.get("account_id").and_then(Value::as_str),
        Some(acc_id.to_string().as_str()),
        "CLDB-615 : Settings TUI doit transmettre account_id lors du renouvellement OAuth d'un compte existant"
    );
}

#[test]
fn cldb_615_tui_palette_transmet_account_id_au_renouvellement_oauth() {
    let (mut state, tx, mut rx) = state_with_auth_required_oauth();
    let acc_id = Uuid::from_u128(ACCOUNT_ID);

    handle_terminal_event(&mut state, ctrl('p'), Some(&tx));
    type_str(&mut state, "ConnectAccount", Some(&tx));
    handle_terminal_event(&mut state, key(KeyCode::Enter), Some(&tx));
    handle_terminal_event(&mut state, ctrl('s'), Some(&tx));
    handle_terminal_event(&mut state, key(KeyCode::Char('y')), Some(&tx));

    let env = next_sent_command(&mut rx);
    assert_eq!(env.command_type, "ConnectAccount");
    assert_eq!(env.expected_revision, Revision::INITIAL);
    assert_ne!(env.aggregate_id, acc_id);
    assert_eq!(
        env.payload.get("auth_mode").and_then(Value::as_str),
        Some("oauth_pkce")
    );
    assert_eq!(
        env.payload.get("account_id").and_then(Value::as_str),
        Some(acc_id.to_string().as_str()),
        "CLDB-615 : le formulaire ConnectAccount TUI doit transmettre account_id pour renouveler le compte sélectionné"
    );
}
