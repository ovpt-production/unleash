// SPDX-License-Identifier: Apache-2.0
//! CLDB-456 : le formulaire TUI `ConnectAccount` OAuth PKCE doit préremplir et transmettre
//! le scope minimal par défaut (`drive.readonly`).
#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    reason = "Tests TUI CLDB-456"
)]

use crossterm::event::{Event, KeyCode, KeyEvent, KeyModifiers};
use serde_json::json;
use tokio::sync::mpsc;
use unleash_domain::AuthorityGeneration;
use unleash_protocol::CommandEnvelope;
use unleash_tui::{
    BackendCommand, BackendUpdate, TerminalCapabilities, TuiState,
    apply_backend_update_with_transport, handle_terminal_event,
};

const LINEAGE: u128 = 0x0000_0000_0000_4000_8000_0000_0000_0100;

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

#[test]
fn cldb_456_tui_connect_account_pkce_sends_minimal_default_scope() {
    let mut state = TuiState::new(TerminalCapabilities::default());
    let (tx, mut rx) = mpsc::channel::<BackendCommand>(32);
    let transport = Some(&tx);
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
    while rx.try_recv().is_ok() {}

    handle_terminal_event(&mut state, ctrl('p'), transport);
    type_str(&mut state, "ConnectAccount", transport);
    handle_terminal_event(&mut state, key(KeyCode::Enter), transport);
    handle_terminal_event(&mut state, ctrl('s'), transport);
    handle_terminal_event(&mut state, key(KeyCode::Char('y')), transport);

    let env = next_sent_command(&mut rx);
    assert_eq!(env.command_type, "ConnectAccount");
    assert_eq!(
        env.payload.get("requested_scopes"),
        Some(&json!(["drive.readonly"])),
        "CLDB-456: ConnectAccount TUI doit envoyer requested_scopes minimal par défaut"
    );
}
