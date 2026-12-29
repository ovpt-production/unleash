// SPDX-License-Identifier: Apache-2.0
//! CLDB-453 : le formulaire TUI `AssignDocumentScope` doit préremplir et transmettre
//! `connector_account_id` à partir du connecteur sélectionné.
#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    reason = "Tests TUI CLDB-453"
)]

use crossterm::event::{Event, KeyCode, KeyEvent, KeyModifiers};
use serde_json::{Value, json};
use tokio::sync::mpsc;
use unleash_domain::AuthorityGeneration;
use unleash_protocol::{CommandEnvelope, OperationName};
use unleash_tui::spaces::settings::SettingsPane;
use unleash_tui::{
    BackendCommand, BackendUpdate, TerminalCapabilities, TuiState,
    apply_backend_update_with_transport, handle_terminal_event,
};
use uuid::Uuid;

const LINEAGE: u128 = 0x0000_0000_0000_4000_8000_0000_0000_0100;
const PROJECT_A: u128 = 0x0000_0000_0000_4000_8000_0000_0000_4531;
const GOOGLE_ACC: u128 = 0x0000_0000_0000_4000_8000_0000_0000_4532;
const NOTION_ACC: u128 = 0x0000_0000_0000_4000_8000_0000_0000_4533;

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
fn cldb_453_tui_assign_document_scope_transmet_connector_account_id_selectionne() {
    let google_id = Uuid::from_u128(GOOGLE_ACC);
    let notion_id = Uuid::from_u128(NOTION_ACC);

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
    apply_backend_update_with_transport(
        &mut state,
        BackendUpdate::QueryAnswered {
            operation: OperationName::GetStateSnapshot,
            project_id: None,
            result: json!({
                "daemon": {
                    "authority_generation": AuthorityGeneration::from_u128(LINEAGE).to_string(),
                    "mode": "ready"
                },
                "projects": [
                    {
                        "project_id": Uuid::from_u128(PROJECT_A).to_string(),
                        "name": "Atlas",
                        "state": "active",
                        "revision": 1
                    }
                ],
                "missions": [],
                "agents": [],
                "runs": [],
                "alerts": []
            }),
            watermark: None,
        },
        transport,
    );
    apply_backend_update_with_transport(
        &mut state,
        BackendUpdate::QueryAnswered {
            operation: OperationName::ListConnectorAccounts,
            project_id: None,
            result: json!({
                "accounts": [
                    {
                        "account_id": google_id.to_string(),
                        "provider": "google_drive",
                        "status": "auth_required",
                        "consented_scopes": ["drive.readonly"],
                        "client_profile": "ovpt_official",
                        "revision": 1
                    },
                    {
                        "account_id": notion_id.to_string(),
                        "provider": "notion",
                        "status": "active",
                        "consented_scopes": ["read:content"],
                        "client_profile": "internal_token",
                        "secret_ref_id": "sec-notion-1",
                        "revision": 2
                    }
                ]
            }),
            watermark: None,
        },
        transport,
    );
    state.spaces.settings.pane = SettingsPane::ConnectorsOAuth;
    state.spaces.settings.selected_connector = 1;
    while rx.try_recv().is_ok() {}

    handle_terminal_event(&mut state, ctrl('p'), transport);
    type_str(&mut state, "AssignDocumentScope", transport);
    handle_terminal_event(&mut state, key(KeyCode::Enter), transport);
    handle_terminal_event(&mut state, ctrl('s'), transport);

    let env = next_sent_command(&mut rx);
    assert_eq!(env.command_type, "AssignDocumentScope");
    assert_eq!(
        env.payload
            .get("connector_account_id")
            .and_then(Value::as_str),
        Some(notion_id.to_string().as_str()),
        "CLDB-453: le formulaire TUI AssignDocumentScope doit transmettre connector_account_id du compte sélectionné"
    );
}
