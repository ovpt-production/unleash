// SPDX-License-Identifier: Apache-2.0
//! CLDB-452 : réimport et reconnexion d'un compte Notion existant dans la TUI doivent
//! générer des identifiants uniques, utiliser le preset connecteur canonique du daemon
//! et privilégier la référence active la plus récente au lieu de l'ancien `extras.secret_ref_id`.
#![allow(clippy::too_many_lines)]
#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    reason = "Tests TUI CLDB-452"
)]

use crossterm::event::{Event, KeyCode, KeyEvent, KeyModifiers};
use serde_json::{Value, json};
use tokio::sync::mpsc;
use unleash_domain::{AuthorityGeneration, Revision};
use unleash_protocol::{CommandEnvelope, OperationName};
use unleash_tui::spaces::settings::SettingsPane;
use unleash_tui::{
    BackendCommand, BackendUpdate, Space, TerminalCapabilities, TuiState,
    apply_backend_update_with_transport, handle_terminal_event,
};
use uuid::Uuid;

const LINEAGE: u128 = 0x0000_0000_0000_4000_8000_0000_0000_0100;
const NOTION_ACC: u128 = 0x0000_0000_0000_4000_8000_0000_0000_4520;
const OTHER_NOTION_ACC: u128 = 0x0000_0000_0000_4000_8000_0000_0000_4529;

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

fn setup_notion_tui(
    notion_id: Uuid,
    secret_refs_items: Option<Value>,
) -> (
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
    apply_backend_update_with_transport(
        &mut state,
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
                        "secret_ref_id": "sec-notion-rot-2",
                        "revision": 2
                    }
                ]
            }),
            watermark: None,
        },
        transport,
    );
    if let Some(items) = secret_refs_items {
        apply_backend_update_with_transport(
            &mut state,
            BackendUpdate::QueryAnswered {
                operation: OperationName::GetSecretReferenceStatus,
                project_id: None,
                result: json!({ "items": items }),
                watermark: None,
            },
            transport,
        );
    }
    handle_terminal_event(&mut state, key(KeyCode::Char('0')), transport);
    assert_eq!(state.active_space, Space::Settings);
    state.spaces.settings.pane = SettingsPane::ConnectorsOAuth;
    state.spaces.settings.selected_connector = 0;
    state.spaces.settings.secret_target_index = 1;
    while rx.try_recv().is_ok() {}
    (state, tx, rx)
}

#[test]
fn cldb_452_tui_reimport_et_reconnexion_notion_utilisent_des_identifiants_neufs() {
    let notion_id = Uuid::from_u128(NOTION_ACC);
    let other_id = Uuid::from_u128(OTHER_NOTION_ACC);

    // 1. BeginSecretImport sur compte Notion existant : aggregate_id neuf != account_id + métadonnées canoniques daemon.
    let (mut state1, tx1, mut rx1) = setup_notion_tui(notion_id, None);
    handle_terminal_event(&mut state1, key(KeyCode::Char('s')), Some(&tx1));
    let rotated = ["tok", "tui", "rotated", "v2"].join("-");
    type_str(&mut state1, &rotated, Some(&tx1));
    handle_terminal_event(&mut state1, key(KeyCode::Enter), Some(&tx1));
    let begin_env = next_sent_command(&mut rx1);
    assert_eq!(begin_env.command_type, "BeginSecretImport");
    assert_ne!(
        begin_env.aggregate_id, notion_id,
        "CLDB-452: BeginSecretImport ne doit pas réutiliser account_id comme import_session_id"
    );
    assert!(!begin_env.aggregate_id.is_nil());
    assert_eq!(
        begin_env.payload.get("namespace").and_then(Value::as_str),
        Some("connectors")
    );
    assert_eq!(
        begin_env.payload.get("purpose").and_then(Value::as_str),
        Some("connector_auth")
    );
    assert_eq!(
        begin_env.payload.get("target_kind").and_then(Value::as_str),
        Some("connector")
    );
    assert_eq!(
        begin_env.payload.get("target_id").and_then(Value::as_str),
        Some(notion_id.to_string().as_str())
    );

    // 2. Rotation : GetSecretReferenceStatus renvoie l'ancienne ref (ts=1000) puis la nouvelle (ts=2000),
    // plus une ref révoquée plus récente (ts=3000) et une ref d'un autre compte (ts=9000).
    let refs_rotated = json!([
        {
            "secret_ref_id": "sec-notion-rot-2",
            "namespace": "connectors",
            "purpose": "connector_auth",
            "target_kind": "connector",
            "target_id": notion_id.to_string(),
            "status": "active",
            "created_at_ms": 1000,
            "updated_at_ms": 1000
        },
        {
            "secret_ref_id": "sec-notion-rot-3",
            "namespace": "connectors",
            "purpose": "connector_auth",
            "target_kind": "connector",
            "target_id": notion_id.to_string(),
            "status": "active",
            "created_at_ms": 2000,
            "updated_at_ms": 2000
        },
        {
            "secret_ref_id": "sec-notion-revoked",
            "namespace": "connectors",
            "purpose": "connector_auth",
            "target_kind": "connector",
            "target_id": notion_id.to_string(),
            "status": "revoked_local",
            "created_at_ms": 3000,
            "updated_at_ms": 3000
        },
        {
            "secret_ref_id": "sec-other-account",
            "namespace": "connectors",
            "purpose": "connector_auth",
            "target_kind": "connector",
            "target_id": other_id.to_string(),
            "status": "active",
            "created_at_ms": 9000,
            "updated_at_ms": 9000
        }
    ]);

    // 2a. Raccourci 'o'+'y' sur compte Notion existant : doit sélectionner sec-notion-rot-3 + aggregate_id neuf.
    let (mut state2, tx2, mut rx2) = setup_notion_tui(notion_id, Some(refs_rotated.clone()));
    handle_terminal_event(&mut state2, key(KeyCode::Char('o')), Some(&tx2));
    handle_terminal_event(&mut state2, key(KeyCode::Char('y')), Some(&tx2));
    let quick_env = next_sent_command(&mut rx2);
    assert_eq!(quick_env.command_type, "ConnectAccount");
    assert_ne!(
        quick_env.aggregate_id, notion_id,
        "CLDB-452: ConnectAccount (o) sur compte Notion existant doit porter un aggregate_id neuf"
    );
    assert!(!quick_env.aggregate_id.is_nil());
    assert_eq!(quick_env.expected_revision, Revision::new(2));
    assert_eq!(
        quick_env.payload.get("account_id").and_then(Value::as_str),
        Some(notion_id.to_string().as_str())
    );
    assert_eq!(
        quick_env
            .payload
            .get("secret_ref_id")
            .and_then(Value::as_str),
        Some("sec-notion-rot-3"),
        "CLDB-452: ConnectAccount (o) doit sélectionner la référence active la plus récente au lieu de extras.secret_ref_id"
    );

    // 2b. Même scénario avec ordre UUID inversé et timestamps identiques (même milliseconde) : la nouvelle ref gagne.
    let refs_same_ms = json!([
        {
            "secret_ref_id": "sec-000-rot-new",
            "namespace": "connectors",
            "purpose": "connector_auth",
            "target_kind": "connector",
            "target_id": notion_id.to_string(),
            "status": "active",
            "created_at_ms": 2000,
            "updated_at_ms": 2000
        },
        {
            "secret_ref_id": "sec-notion-rot-2",
            "namespace": "connectors",
            "purpose": "connector_auth",
            "target_kind": "connector",
            "target_id": notion_id.to_string(),
            "status": "active",
            "created_at_ms": 2000,
            "updated_at_ms": 2000
        }
    ]);
    let (mut state_tie, tx_tie, mut rx_tie) = setup_notion_tui(notion_id, Some(refs_same_ms));
    handle_terminal_event(&mut state_tie, key(KeyCode::Char('o')), Some(&tx_tie));
    handle_terminal_event(&mut state_tie, key(KeyCode::Char('y')), Some(&tx_tie));
    let tie_env = next_sent_command(&mut rx_tie);
    assert_eq!(
        tie_env.payload.get("secret_ref_id").and_then(Value::as_str),
        Some("sec-000-rot-new"),
        "CLDB-452: à horodatage égal, la référence active distincte de l'ancienne doit primer"
    );

    // 3. Formulaire palette Ctrl+P -> ConnectAccount : préremplit sec-notion-rot-3 + aggregate_id neuf + account_id.
    let (mut state3, tx3, mut rx3) = setup_notion_tui(notion_id, Some(refs_rotated));
    handle_terminal_event(&mut state3, ctrl('p'), Some(&tx3));
    type_str(&mut state3, "ConnectAccount", Some(&tx3));
    handle_terminal_event(&mut state3, key(KeyCode::Enter), Some(&tx3));
    handle_terminal_event(&mut state3, ctrl('s'), Some(&tx3));
    handle_terminal_event(&mut state3, key(KeyCode::Char('y')), Some(&tx3));
    let form_env = next_sent_command(&mut rx3);
    assert_eq!(form_env.command_type, "ConnectAccount");
    assert_ne!(
        form_env.aggregate_id, notion_id,
        "CLDB-452: ConnectAccount (formulaire) sur compte Notion existant doit porter un aggregate_id neuf"
    );
    assert!(!form_env.aggregate_id.is_nil());
    assert_eq!(form_env.expected_revision, Revision::new(2));
    assert_eq!(
        form_env.payload.get("account_id").and_then(Value::as_str),
        Some(notion_id.to_string().as_str())
    );
    assert_eq!(
        form_env
            .payload
            .get("secret_ref_id")
            .and_then(Value::as_str),
        Some("sec-notion-rot-3"),
        "CLDB-452: ConnectAccount (formulaire) doit préremplir la référence active la plus récente"
    );
}
