// SPDX-License-Identifier: Apache-2.0
//! Mandat M314 — Tests défensifs permanents pour `unleash-protocol`
//! (Axe 6 : DoS JSON profond 500 niveaux et clés dupliquées).

#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    clippy::too_many_lines,
    clippy::doc_markdown
)]

use unleash_protocol::{ProtocolError, parse_json_value_strict};

/// H13 (Axe 6 — PROTEGE_TEST_AJOUTE) : `parse_json_value_strict` rejette déterministiquement
/// les payloads JSON imbriqués sur 500 niveaux (objets et tableaux) sans débordement de pile,
/// ainsi que les clés dupliquées et les données trailing.
#[test]
fn m314_h13_strict_json_rejects_500_level_nesting_and_duplicate_keys() {
    let deep_objects = format!("{}{}{}", "{\"a\":".repeat(500), "1", "}".repeat(500));
    assert!(
        matches!(
            parse_json_value_strict(&deep_objects),
            Err(ProtocolError::Json(_))
        ),
        "M314-H13: JSON objet imbriqué à 500 niveaux doit être rejeté proprement"
    );

    let deep_arrays = format!("{}{}{}", "[".repeat(500), "0", "]".repeat(500));
    assert!(
        matches!(
            parse_json_value_strict(&deep_arrays),
            Err(ProtocolError::Json(_))
        ),
        "M314-H13: JSON tableau imbriqué à 500 niveaux doit être rejeté proprement"
    );

    let dup_keys = r#"{"outer":{"role":"viewer","role":"admin"}}"#;
    assert!(
        matches!(
            parse_json_value_strict(dup_keys),
            Err(ProtocolError::DuplicateKey { .. })
        ),
        "M314-H13: clés JSON dupliquées imbriquées doivent être rejetées"
    );

    let trailing = r#"{"ok":true}{"smuggled":true}"#;
    assert!(matches!(
        parse_json_value_strict(trailing),
        Err(ProtocolError::Json(_))
    ));
}
