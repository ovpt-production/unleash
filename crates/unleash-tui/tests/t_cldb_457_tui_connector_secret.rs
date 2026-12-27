// SPDX-License-Identifier: Apache-2.0
//! CLDB-457 : la TUI doit importer les secrets connecteurs sous `connectors` / `connector_auth` /
//! `bearer_token` / `connector` avec un UUID cible valide, et retrouver les références `connectors/<id>`.
#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    reason = "Tests TUI CLDB-457"
)]

use crossterm::event::{Event, KeyCode, KeyEvent, KeyModifiers};
use serde_json::{Value, json};
use tokio::sync::mpsc;
use unleash_domain::AuthorityGeneration;
use unleash_protocol::{CommandEnvelope, OperationName};
use unleash_tui::spaces::settings::SettingsPane;
use unleash_tui::{
    BackendCommand, BackendUpdate, Space, TerminalCapabilities, TuiState,
    apply_backend_update_with_transport, handle_terminal_event,
};
use uuid::Uuid;

const LINEAGE: u128 = 0x0000_0000_0000_4000_8000_0000_0000_0100;
const NOTION_ACC: u128 = 0x0000_0000_0000_4000_8000_0000_0000_4570;

fn key(code: KeyCode) -> Event {
    Event::Key(KeyEvent::new(code, KeyModifiers::NONE))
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

fn base_settings_state() -> (
    TuiState,
    mpsc::Sender<BackendCommand>,
    mpsc::Receiver<BackendCommand>,
) {
    let mut state = TuiState::new(TerminalCapabilities::default());
    state.set_secret_vault(std::sync::Arc::new(
        unleash_tui::secret_vault::InMemorySecretVault::new(),
    ));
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
    handle_terminal_event(&mut state, key(KeyCode::Char('0')), transport);
    assert_eq!(state.active_space, Space::Settings);
    state.spaces.settings.pane = SettingsPane::ConnectorsOAuth;
    state.spaces.settings.secret_target_index = 1;
    while rx.try_recv().is_ok() {}
    (state, tx, rx)
}

#[test]
fn cldb_457_tui_connector_secret_labels_and_lookup_match_daemon_contract() {
    let (mut state1, tx1, mut rx1) = base_settings_state();
    handle_terminal_event(&mut state1, key(KeyCode::Char('s')), Some(&tx1));
    type_str(&mut state1, "tok-457-first", Some(&tx1));
    handle_terminal_event(&mut state1, key(KeyCode::Enter), Some(&tx1));
    let env1 = next_sent_command(&mut rx1);
    assert_eq!(env1.command_type, "BeginSecretImport");
    assert_eq!(
        env1.payload.get("namespace").and_then(Value::as_str),
        Some("connectors"),
        "CLDB-457: namespace doit valoir connectors"
    );
    assert_eq!(
        env1.payload.get("purpose").and_then(Value::as_str),
        Some("connector_auth"),
        "CLDB-457: purpose doit valoir connector_auth"
    );
    assert_eq!(
        env1.payload.get("secret_kind").and_then(Value::as_str),
        Some("bearer_token"),
        "CLDB-457: secret_kind doit valoir bearer_token"
    );
    assert_eq!(
        env1.payload.get("target_kind").and_then(Value::as_str),
        Some("connector"),
        "CLDB-457: target_kind doit valoir connector"
    );
    let tid1 = env1
        .payload
        .get("target_id")
        .and_then(Value::as_str)
        .expect("target_id attendu");
    assert!(
        Uuid::parse_str(tid1).is_ok_and(|u| !u.is_nil()),
        "CLDB-457: sans compte existant target_id doit être un UUID valide non nul, reçu {tid1}"
    );

    let notion_id = Uuid::from_u128(NOTION_ACC);
    let other_id = Uuid::from_u128(NOTION_ACC + 1);
    let (mut state2, tx2, mut rx2) = base_settings_state();
    apply_backend_update_with_transport(
        &mut state2,
        BackendUpdate::QueryAnswered {
            operation: OperationName::ListConnectorAccounts,
            project_id: None,
            result: json!({
                "accounts": [
                    {
                        "account_id": notion_id.to_string(),
                        "provider": "notion",
                        "status": "auth_required",
                        "consented_scopes": [],
                        "client_profile": "internal_token",
                        "revision": 1
                    }
                ]
            }),
            watermark: None,
        },
        Some(&tx2),
    );
    apply_backend_update_with_transport(
        &mut state2,
        BackendUpdate::QueryAnswered {
            operation: OperationName::GetSecretReferenceStatus,
            project_id: None,
            result: json!({
                "items": [
                    {
                        "secret_ref_id": "ref-other",
                        "namespace": "connectors",
                        "target_id": other_id.to_string(),
                        "status": "active"
                    },
                    {
                        "secret_ref_id": "ref-gui-notion",
                        "namespace": "connectors",
                        "target_id": notion_id.to_string(),
                        "status": "active"
                    }
                ]
            }),
            watermark: None,
        },
        Some(&tx2),
    );
    while rx2.try_recv().is_ok() {}

    handle_terminal_event(&mut state2, key(KeyCode::Char('o')), Some(&tx2));
    handle_terminal_event(&mut state2, key(KeyCode::Char('y')), Some(&tx2));
    let conn_env = next_sent_command(&mut rx2);
    assert_eq!(conn_env.command_type, "ConnectAccount");
    assert_eq!(
        conn_env
            .payload
            .get("secret_ref_id")
            .and_then(Value::as_str),
        Some("ref-gui-notion"),
        "CLDB-457: ConnectAccount TUI doit retrouver la référence active connectors/<account_id>"
    );
}
