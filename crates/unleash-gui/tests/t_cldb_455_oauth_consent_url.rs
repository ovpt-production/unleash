// SPDX-License-Identifier: Apache-2.0
//! CLDB-455 : la commande hôte Tauri `gui_open_oauth_consent_url` autorise uniquement les
//! adresses HTTPS des domaines OAuth connus depuis la fenêtre `main` et rejette tout le reste.
#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    reason = "Tests hôte Tauri CLDB-455"
)]

use serde_json::{Value, json};
use tauri::Manager as _;
use tauri::ipc::{CallbackFn, InvokeBody};
use tauri::webview::InvokeRequest;
use unleash_gui::{GuiAppState, configure_builder};

fn test_url() -> tauri::Url {
    if cfg!(any(windows, target_os = "android")) {
        "http://tauri.localhost"
    } else {
        "tauri://localhost"
    }
    .parse()
    .expect("URL locale valide")
}

fn invoke_req(cmd: &str, body_json: Value) -> InvokeRequest {
    InvokeRequest {
        cmd: cmd.to_owned(),
        callback: CallbackFn(0),
        error: CallbackFn(1),
        url: test_url(),
        body: InvokeBody::Json(body_json),
        headers: tauri::http::HeaderMap::default(),
        invoke_key: tauri::test::INVOKE_KEY.to_owned(),
    }
}

#[test]
fn cldb_455_host_open_oauth_consent_url_enforces_https_provider_allowlist_and_acl() {
    let app = configure_builder(tauri::test::mock_builder(), GuiAppState::new(None))
        .build(tauri::generate_context!())
        .expect("build MockRuntime");
    let main_win = app.get_webview_window("main").unwrap_or_else(|| {
        tauri::WebviewWindowBuilder::new(&app, "main", tauri::WebviewUrl::default())
            .build()
            .expect("fenêtre main")
    });
    let untrusted_win =
        tauri::WebviewWindowBuilder::new(&app, "untrusted", tauri::WebviewUrl::default())
            .build()
            .expect("fenêtre untrusted");

    for allowed in [
        "https://accounts.google.com/o/oauth2/v2/auth?client_id=demo",
        "https://login.microsoftonline.com/common/oauth2/v2.0/authorize?client_id=demo",
    ] {
        let res = tauri::test::get_ipc_response(
            &main_win,
            invoke_req("gui_open_oauth_consent_url", json!({ "url": allowed })),
        );
        assert!(
            res.is_ok(),
            "CLDB-455: gui_open_oauth_consent_url doit accepter {allowed}"
        );
    }

    for forbidden in [
        "http://accounts.google.com/o/oauth2/v2/auth",
        "https://evil.example.com/oauth",
        "https://accounts.google.com.evil.example/oauth",
        "https://user:pass@accounts.google.com/oauth",
        "https://accounts.google.com:8443/oauth",
        "javascript:alert(1)",
        "file:///etc/passwd",
    ] {
        let res = tauri::test::get_ipc_response(
            &main_win,
            invoke_req("gui_open_oauth_consent_url", json!({ "url": forbidden })),
        );
        assert!(
            res.is_err(),
            "CLDB-455: gui_open_oauth_consent_url doit refuser {forbidden}"
        );
    }

    let untrusted_res = tauri::test::get_ipc_response(
        &untrusted_win,
        invoke_req(
            "gui_open_oauth_consent_url",
            json!({ "url": "https://accounts.google.com/o/oauth2/v2/auth?client_id=demo" }),
        ),
    );
    assert!(
        untrusted_res.is_err(),
        "CLDB-455: une fenêtre hors main doit être refusée par ACL Tauri"
    );
}
