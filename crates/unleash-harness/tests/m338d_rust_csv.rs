// SPDX-License-Identifier: Apache-2.0
//! F019. Imported records must remain coherent through typed cells and CSV reconciliation.
#![allow(clippy::unwrap_used, clippy::indexing_slicing)]
use unleash_harness::{
    engine::automation::{
        AutomationError as Error, ModelDispatchGate, NullModelPort,
        csv::*,
        replay::{
            ReconcileCsvConfig, ReconciliationDiscrepancy as Difference, ReconciliationReport,
            execute_reconcile_csv,
        },
    },
    templates::{CsvSeparator, DuplicateKeyPolicy},
};
fn profile() -> CsvParseProfile {
    CsvParseProfile::default()
}
fn read(
    raw: &[u8],
    p: &CsvParseProfile,
    schema: Option<&CsvSchema>,
) -> Result<AutomationDataRevision, Error> {
    import_csv_revision(raw, p, schema, 1, None)
}
fn spec(ty: ColumnType, required: bool, unique: bool) -> CsvColumnSchema {
    CsvColumnSchema {
        name: "value".into(),
        column_type: ty,
        required,
        unique,
    }
}
fn schema(ty: ColumnType) -> CsvSchema {
    CsvSchema {
        row_id_column: Some("id".into()),
        columns: vec![spec(ty, true, false)],
    }
}
fn compare() -> ReconcileCsvConfig {
    ReconcileCsvConfig {
        left_profile: profile(),
        right_profile: profile(),
        join_key: "id".into(),
        compare_columns: vec!["name".into()],
        amount_columns: vec!["cents".into()],
        duplicate_policy: DuplicateKeyPolicy::Block,
        max_items: 12,
        max_bytes: 4096,
        max_steps: 20,
    }
}
fn run(a: &str, b: &str, s: &ReconcileCsvConfig) -> Result<ReconciliationReport, Error> {
    let mut stub = NullModelPort;
    let mut gate = ModelDispatchGate::forbidden(&mut stub);
    let output = execute_reconcile_csv(a.as_bytes(), b.as_bytes(), s, &mut gate);
    assert_eq!((gate.dispatch_count(), gate.denied_attempt_count()), (0, 0));
    if let Ok(ref value) = output {
        let retained = serde_json::to_string(value).unwrap();
        assert_eq!(
            serde_json::from_str::<ReconciliationReport>(&retained).unwrap(),
            *value
        );
    }
    output
}
#[test]
fn m338d_csv_crlf_bom_escaped_quote_and_multibyte_roundtrip() {
    let raw = "\u{feff}id;value\r\n001;\"A;\r\n\"\"été\"\"\"\r\n002;x";
    let p = CsvParseProfile {
        separator: CsvSeparator::Semicolon,
        ..profile()
    };
    let s = schema(ColumnType::Text);
    let r = read(raw.as_bytes(), &p, Some(&s)).unwrap();
    assert_eq!(r.headers, ["id", "value"]);
    assert_eq!(r.rows.len(), 2);
    assert_eq!(r.rows[0].row_id, "001");
    assert_eq!(r.rows[0].raw_cells["value"], "A;\r\n\"été\"");
    assert_eq!(
        r.rows[1].typed_cells["value"],
        TypedCellValue::Text("x".into())
    );
    let parent = r.normalized_digest;
    let raw2 = "id;value\r\n001;\"A;\r\n\"\"été\"\"\"\r\n002;x\r\n";
    let v = import_csv_revision(raw2.as_bytes(), &p, Some(&s), 2, Some(parent)).unwrap();
    assert_eq!(v.rows, r.rows);
    assert_ne!(v.source_digest, r.source_digest);
    assert_eq!(v.normalized_digest, r.normalized_digest);
    assert_eq!(v.parent_revision_digest, Some(parent));
}
#[test]
fn m338d_csv_rejects_malformed_last_records_and_empty_identifiers() {
    let p = profile();
    let s = schema(ColumnType::Text);
    for raw in [
        "",
        "id;value",
        "id,x\n1,a",
        "id,id\n1,x",
        "id,\n1,x",
        "id,value\n1,x\n2",
        "id,value\n1,x\n2,",
        "id,value\n1,x\n1,y",
        "id,value\n1,x\n ,y",
        "id,value\n1,x\n2,\"broken",
        "id,value\n1,x\n2,z\"x",
        "id,value\r1,x",
        "id,value\n1,\"x\"extra",
        "id,value\n1,\"x\"\r2,y",
    ] {
        assert!(read(raw.as_bytes(), &p, Some(&s)).is_err(), "{raw:?}");
    }
    assert!(read(&[255], &p, None).is_err());
}
#[test]
fn m338d_csv_limits_count_encoded_bytes_and_actual_rows() {
    for size in [0, 1, 2, 3, MAX_CSV_CELL_BYTES, MAX_CSV_CELL_BYTES + 1] {
        let p = CsvParseProfile {
            max_cell_bytes: size,
            ..profile()
        };
        assert_eq!(
            read("x\né".as_bytes(), &p, None).is_ok(),
            (2..=MAX_CSV_CELL_BYTES).contains(&size)
        );
    }
    for max in [0, 1, 2, MAX_CSV_COLUMNS, MAX_CSV_COLUMNS + 1] {
        let p = CsvParseProfile {
            max_columns: max,
            ..profile()
        };
        assert_eq!(
            read(b"x,y\na,b", &p, None).is_ok(),
            (2..=MAX_CSV_COLUMNS).contains(&max)
        );
    }
    for max in [0, 1, 2, MAX_CSV_ROWS, MAX_CSV_ROWS + 1] {
        let p = CsvParseProfile {
            max_rows: max,
            ..profile()
        };
        assert_eq!(
            read(b"x\n1\n2", &p, None).is_ok(),
            (2..=MAX_CSV_ROWS).contains(&max)
        );
    }
    for max in [2, 3, 4] {
        let p = CsvParseProfile {
            max_bytes: max,
            ..profile()
        };
        assert_eq!(read(b"x\n1", &p, None).is_ok(), max >= 3);
    }
}
#[test]
fn m338d_first_day_csv_header_and_empty_profile_matrix() {
    for has_header in [false, true] {
        for allow_empty in [false, true] {
            let p = CsvParseProfile {
                has_header,
                allow_empty,
                ..profile()
            };
            assert_eq!(read(b"", &p, None).is_ok(), allow_empty && !has_header);
            assert_eq!(read(b"x,y\n", &p, None).is_ok(), allow_empty || !has_header);
            let r = read(b"x,y\n1,2", &p, None).unwrap();
            if has_header {
                assert_eq!(r.headers, ["x", "y"]);
                assert_eq!(r.rows.len(), 1);
            } else {
                assert_eq!(r.headers, ["col_0", "col_1"]);
                assert_eq!(r.rows.len(), 2);
                assert_eq!(r.rows[0].raw_cells["col_1"], "y");
            }
        }
    }
}
#[test]
fn m338d_column_type_matrix_and_uniqueness_are_applied_before_first_effect() {
    use ColumnType::*;
    let p = profile();
    for (ty, sample, valid) in [
        (PositiveQuantity, "0", false),
        (PositiveQuantity, "1", true),
        (NonNegativeInteger, "-1", false),
        (NonNegativeInteger, "0", true),
        (CurrencyCode, "eu", false),
        (CurrencyCode, "eur", false),
        (CurrencyCode, "EUR", true),
        (IntegerMinorUnits, "-9223372036854775808", true),
        (IntegerMinorUnits, "9223372036854775808", false),
        (IntegerMinorUnits, "2.4", false),
        (IntegerMinorUnits, "+1", true),
        (IdentifierString, "00002", true),
    ] {
        let raw = format!("id,value\na,{sample}\n");
        let result = read(raw.as_bytes(), &p, Some(&schema(ty)));
        assert_eq!(result.is_ok(), valid, "{ty:?} {sample}");
        if let Ok(r) = result {
            assert_eq!(r.rows[0].raw_cells["value"], sample);
        }
    }
    let s = CsvSchema {
        columns: vec![spec(IntegerMinorUnits, true, true)],
        row_id_column: None,
    };
    assert!(read(b"value\n01\n1", &p, Some(&s)).is_err());
}
#[test]
fn m338d_same_cell_selected_as_text_and_amount_is_not_counted_twice() {
    let mut cfg = compare();
    cfg.compare_columns.push("cents".into());
    if let Ok(r) = run("id,name,cents\nA,B,430", "id,name,cents\nA,B,431", &cfg) {
        assert_eq!(
            (r.summary.mismatch_count, r.discrepancies.len()),
            (1, 1),
            "one physical field changed once"
        );
    }
}
#[test]
fn m338d_conflicting_types_for_a_single_csv_column_do_not_depend_on_schema_order() {
    let a = spec(ColumnType::Text, true, false);
    let b = spec(ColumnType::IntegerMinorUnits, true, false);
    let mut outcomes = vec![];
    for columns in [vec![a.clone(), b.clone()], vec![b, a]] {
        let s = CsvSchema {
            columns,
            row_id_column: Some("id".into()),
        };
        if let Ok(r) = read(b"id,value\n1,007", &profile(), Some(&s)) {
            outcomes.push(r.rows[0].typed_cells["value"].clone());
        }
    }
    assert!(
        outcomes.is_empty(),
        "last declaration changed the typed value to {outcomes:?}"
    );
}
#[test]
fn m338d_reconciliation_membership_differences_duplicates_and_signed_totals() {
    let left = "id,name,cents\n007,A,30\n2,B,-2\n3,C,77";
    let right = "id,name,cents\n7,A,30\n2,B,-4\n3,C,77";
    let cfg = compare();
    let report = run(left, right, &cfg).unwrap();
    assert!(!report.all_matched);
    assert_eq!(report.discrepancies.len(), 3);
    let s = report.summary;
    assert_eq!(
        (
            s.missing_left_count,
            s.missing_right_count,
            s.matched_count,
            s.mismatch_count
        ),
        (1, 1, 1, 1)
    );
    let t = &s.amount_totals[0];
    assert_eq!(
        (t.left_total_minor, t.right_total_minor, t.delta_minor),
        (105, 103, 2)
    );
    assert!(report.discrepancies.iter().any(|d| matches!(
        d,
        Difference::ColumnMismatch {
            amount_delta_minor: Some(2),
            ..
        }
    )));
    let dup = "id,name,cents\n2,B,-4\n2,B,-4";
    assert!(run(left, dup, &cfg).is_err());
    assert!(run(dup, right, &cfg).is_err());
    let mut reporting = cfg.clone();
    reporting.duplicate_policy = DuplicateKeyPolicy::Report;
    let report = run(dup, dup, &reporting).unwrap();
    assert_eq!(report.summary.duplicate_count, 2);
    assert!(!report.all_matched);
}
#[test]
fn m338d_reconciliation_respects_input_and_step_limits() {
    let source = "id,name,cents\n1,A,2\n2,B,4";
    let cfg = compare();
    for limit in [1, 3, 4, 5] {
        assert_eq!(
            run(
                source,
                source,
                &ReconcileCsvConfig {
                    max_steps: limit,
                    ..cfg.clone()
                }
            )
            .is_ok(),
            limit >= 4
        );
    }
    let mut cfg = cfg;
    cfg.join_key = " ".into();
    assert!(run(source, source, &cfg).is_err());
    cfg.join_key = "id".into();
    cfg.compare_columns = vec!["missing".into()];
    assert!(run(source, source, &cfg).is_err());
    cfg.compare_columns.clear();
    cfg.amount_columns.clear();
    assert!(run("id,x\n1,A", "id,y\n1,B", &cfg).is_err());
    let columns = run(source, source, &cfg).unwrap();
    assert_eq!(columns.compare_columns, ["name", "cents"]);
    assert!(columns.all_matched);
}
