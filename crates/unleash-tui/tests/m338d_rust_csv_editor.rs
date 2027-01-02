// SPDX-License-Identifier: Apache-2.0
//! F015. Edit local CSV cells and inspect the prepared upload in memory.
#![allow(
    clippy::unwrap_used,
    clippy::indexing_slicing,
    clippy::panic,
    clippy::collapsible_if
)]
use crossterm::event::{KeyCode as Key, KeyEvent, KeyModifiers as Mods};
use serde_json::Value;
use unleash_domain::ProjectId;
use unleash_protocol::dto::workflows_auto::{
    AutomationDataSource, ImportAutomationDataPayload as Import,
};
use unleash_tui::{
    CsvModalAction as Action, CsvRepairModalState as Modal, parse_and_validate_csv,
    parse_rfc4180_csv, serialize_rfc4180_csv,
};
const P: ProjectId = ProjectId::from_u128(22);
fn key(modal: &mut Modal, k: Key) -> Action {
    modal.handle_key(KeyEvent::new(k, Mods::NONE))
}
fn save(modal: &mut Modal) -> Action {
    modal.handle_key(KeyEvent::new(Key::Char('s'), Mods::CONTROL))
}
fn sample(raw: &str) -> Modal {
    Modal::from_csv_str(Some(P), "march.csv", raw, Some("revision-5".into())).unwrap()
}
fn request(m: &mut Modal) -> (String, Import) {
    let Action::SubmitUpload {
        envelope,
        payload_bytes,
        correction_provenance_ref,
        ..
    } = save(m)
    else {
        panic!("editor refused locally valid table: {:?}", m.last_error)
    };
    assert_eq!(envelope.command_type, "ImportAutomationData");
    assert_eq!(envelope.project_id, Some(P));
    let input: Import = serde_json::from_value(Value::Object(envelope.payload)).unwrap();
    assert_eq!(
        input.correction_provenance_ref.as_deref(),
        Some(correction_provenance_ref.as_str())
    );
    assert_eq!(input.parent_data_revision_ref, m.parent_data_revision_ref);
    assert!(
        matches!(input.source,AutomationDataSource::ClientUpload{byte_length,..} if byte_length==payload_bytes.len() as u64)
    );
    (String::from_utf8(payload_bytes).unwrap(), input)
}
#[test]
fn m338d_csv_quoted_separators_control_the_entire_edit_and_upload_roundtrip() {
    for sep in [',', ';'] {
        let raw = format!(
            "\u{feff}\"Libellé, détail\"{sep}prix\r\n\"été{sep}a\"{sep}12\r\n\"deux \"\"noms\"\"\"{sep}5"
        );
        let mut m = sample(&raw);
        assert_eq!(m.separator, sep);
        assert_eq!(m.headers, ["Libellé, détail", "prix"]);
        assert_eq!(m.rows.len(), 2);
        assert_eq!(m.rows[1][0], "deux \"noms\"");
        let expected = (m.headers.clone(), m.rows.clone());
        let (text, p) = request(&mut m);
        assert_eq!(
            p.parser_profile.as_deref(),
            Some(if sep == ';' {
                "csv_semicolon"
            } else {
                "rfc4180"
            })
        );
        assert_eq!(p.max_rows, Some(2));
        let explicit =
            Modal::from_csv_str_with_separator(Some(P), "reopen", &text, sep, None).unwrap();
        assert_eq!((explicit.headers, explicit.rows), expected);
        let decoded = Modal::from_csv_str(Some(P), "reopen", &text, None);
        assert!(
            decoded.is_ok(),
            "CSV reopens with separator {sep} but fails auto-detection on serialized header {:?}: {:?}",
            text.lines().next(),
            decoded.as_ref().err()
        );
        let decoded = decoded.unwrap();
        assert_eq!((decoded.headers, decoded.rows), expected);
    }
}
#[test]
fn m338d_csv_invalid_cells_are_fixed_in_order_before_upload() {
    let mut m = sample("ref,quantité\nA,-1\nB,x");
    assert_eq!(m.issues.len(), 2);
    assert_eq!((m.cursor_row, m.cursor_col), (0, 1));
    assert!(matches!(save(&mut m), Action::Stay(Some(_))));
    key(&mut m, Key::Tab);
    assert_eq!(m.cursor_row, 1);
    key(&mut m, Key::Tab);
    assert_eq!(m.cursor_row, 0);
    key(&mut m, Key::Enter);
    key(&mut m, Key::Home);
    key(&mut m, Key::Delete);
    key(&mut m, Key::Enter);
    assert_eq!(m.rows[0][1], "1");
    assert_eq!(m.issues.len(), 1);
    assert!(matches!(save(&mut m), Action::Stay(Some(_))));
    assert_eq!((m.cursor_row, m.cursor_col), (1, 1));
    key(&mut m, Key::Enter);
    key(&mut m, Key::Backspace);
    m.handle_paste("8");
    key(&mut m, Key::Enter);
    assert!(m.issues.is_empty());
    let (text, _) = request(&mut m);
    let decoded = parse_and_validate_csv(&text).unwrap();
    assert_eq!(decoded.rows, [["A", "1"], ["B", "8"]]);
    assert!(decoded.issues.is_empty());
}
#[test]
fn m338d_csv_graphemes_cancel_and_multiline_paste_are_reversible() {
    let mut m = sample("title,sku\nété,A");
    key(&mut m, Key::Enter);
    m.handle_paste("🚀e\u{301}");
    key(&mut m, Key::Backspace);
    assert_eq!(m.edit_buf, "été🚀");
    key(&mut m, Key::Esc);
    assert!(!m.dirty);
    assert_eq!(m.rows[0][0], "été");
    key(&mut m, Key::Enter);
    key(&mut m, Key::End);
    m.handle_paste(",\nligne \"2\"");
    key(&mut m, Key::Enter);
    let (text, _) = request(&mut m);
    assert_eq!(
        parse_rfc4180_csv(&text).unwrap().1[0][0],
        "été,\nligne \"2\""
    );
}
#[test]
fn m338d_csv_opening_and_accepting_an_unmodified_text_cell_is_lossless() {
    let mut m = sample("code,sku\n\"  007  \",ABC");
    let original = m.rows[0][0].clone();
    assert_eq!(original, "  007  ");
    key(&mut m, Key::Enter);
    key(&mut m, Key::Enter);
    let (text, _) = request(&mut m);
    assert_eq!(
        parse_rfc4180_csv(&text).unwrap().1[0][0],
        original,
        "accepting a cell with no edit removed significant spaces"
    );
}
#[test]
fn m338d_csv_same_prefix_numeric_and_letter_product_codes_are_not_errors() {
    let mut m = sample("sku,title\n0001,apple\n0002,milk\nX003,pear");
    let saved = save(&mut m);
    assert!(
        matches!(saved, Action::SubmitUpload { .. }),
        "numeric majority caused valid product identifiers to be rejected: {:?}",
        m.issues
    );
    let (text, _) = request(&mut m);
    assert_eq!(parse_rfc4180_csv(&text).unwrap().1[2][0], "X003");
}
#[test]
fn m338d_csv_unsupported_separator_must_not_send_rfc4180_for_a_two_column_table() {
    if let Ok(mut m) =
        Modal::from_csv_str_with_separator(Some(P), "orders.txt", "sku|name\nA|Books", '|', None)
    {
        if let Action::SubmitUpload {
            envelope,
            payload_bytes,
            ..
        } = save(&mut m)
        {
            let p: Import = serde_json::from_value(Value::Object(envelope.payload)).unwrap();
            assert_eq!(p.parser_profile.as_deref(), Some("rfc4180"));
            let uploaded = String::from_utf8(payload_bytes).unwrap();
            assert_eq!(
                parse_rfc4180_csv(&uploaded).unwrap().0.len(),
                m.headers.len(),
                "separator was lost between editor and parser profile"
            );
        }
    }
}
#[test]
fn m338d_reloading_a_smaller_file_resets_an_out_of_range_selection() {
    let dir = tempfile::tempdir().unwrap();
    let target = dir.path().join("small.csv");
    let original = b"id\nC\n";
    std::fs::write(&target, original).unwrap();
    let mut m = sample("a,b,c\n1,2,3\n4,5,6");
    key(&mut m, Key::Down);
    key(&mut m, Key::Right);
    key(&mut m, Key::Right);
    assert_eq!((m.cursor_row, m.cursor_col), (1, 2));
    m.load_from_path(&target).unwrap();
    assert_eq!(std::fs::read(&target).unwrap(), original);
    key(&mut m, Key::Enter);
    assert_eq!((m.cursor_row, m.cursor_col, m.editing), (0, 0, true));
}
#[test]
fn m338d_csv_unavailable_project_and_parent_leave_local_data_untouched() {
    let mut m = sample("label,amount\nA,2");
    let original = m.rows.clone();
    m.project_id = None;
    assert!(matches!(save(&mut m), Action::Stay(Some(_))));
    m.project_id = Some(P);
    m.parent_data_revision_ref = Some("d".repeat(4097));
    assert!(matches!(save(&mut m), Action::Stay(Some(_))));
    assert_eq!(m.rows, original);
    assert!(!m.dirty);
    assert!(m.last_upload_sha256.is_none());
}
#[test]
fn m338d_csv_multiple_invalid_records_and_width_boundaries() {
    for bad in [
        "",
        "a,a\nx,y",
        "a,b\nx",
        "a,b\nx,y,z",
        "a,b\n1,un\"quoted",
        "a,b\n1,\"cut",
        "a,b\n1,\"x\"extra",
        "a,b\r1,2",
    ] {
        assert!(parse_and_validate_csv(bad).is_err(), "{bad}");
    }
    for width in [1, 64, 65] {
        let headers = (0..width).map(|i| format!("c{i}")).collect::<Vec<_>>();
        let rows = vec![vec!["x".into(); width]];
        let raw = String::from_utf8(serialize_rfc4180_csv(&headers, &rows)).unwrap();
        assert_eq!(parse_rfc4180_csv(&raw).is_ok(), width <= 64);
    }
    for x in ["", "NaN", "-1", "bad"] {
        assert_eq!(
            parse_and_validate_csv(&format!("name,amount\nA,{x}\n"))
                .unwrap()
                .issues
                .len(),
            1
        );
    }
}
