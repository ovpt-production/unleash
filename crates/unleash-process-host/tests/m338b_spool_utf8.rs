// SPDX-License-Identifier: Apache-2.0
//! Native Rust port of `tools/test_m338b_spool.py` (`M338-UNL-B013`).
//! Verifies that 4096-byte spool pagination across disk-sealed and volatile segments
//! preserves every raw byte losslessly without splitting multi-byte UTF-8 characters.

use std::error::Error;

use unleash_process_host::{LogReadResult, LogSpool, SpoolConfig};
use unleash_testkit::local_test_dir;

type TestResult = Result<(), Box<dyn Error>>;

fn page_text(page: &LogReadResult) -> String {
    let bytes: Vec<u8> = page
        .segments
        .iter()
        .flat_map(|seg| seg.bytes.iter().copied())
        .collect();
    String::from_utf8_lossy(&bytes).into_owned()
}

fn check_boundary(prefix: usize, token: &str) -> TestResult {
    let source = format!("{}{token}fin", "a".repeat(prefix));
    let bytes = source.as_bytes();
    let split = prefix + 2;

    let dir = local_test_dir("m338b-spool-utf8")?;
    let spool_dir = dir.path().join("spool");
    let cfg = SpoolConfig {
        max_segment_bytes: split,
        max_total_bytes: 1024 * 1024,
        max_volatile_bytes: split,
    };
    let spool = LogSpool::open(&spool_dir, cfg, &[])?;
    // First chunk seals cleanly on disk right inside the multi-byte character (`split = prefix + 2`);
    // second chunk stays in the volatile tail.
    let first_part = bytes.get(..split).ok_or("first slice")?;
    let second_part = bytes.get(split..).ok_or("second slice")?;
    spool.append_raw_chunk(first_part)?;
    spool.append_raw_chunk(second_part)?;

    let page_a = spool.read_log(0, 4096, true)?;
    let next_offset = page_a
        .segments
        .last()
        .map(|seg| seg.end_offset)
        .ok_or("page A must not be empty")?;
    let page_b = spool.read_log(next_offset, 4096, true)?;

    let raw: Vec<u8> = page_a
        .segments
        .iter()
        .chain(&page_b.segments)
        .flat_map(|seg| seg.bytes.iter().copied())
        .collect();
    assert_eq!(raw, bytes, "prefix={prefix} token={token}");

    let view = format!("{}{}", page_text(&page_a), page_text(&page_b));
    assert!(
        !view.contains('\u{FFFD}'),
        "replacement char observed for prefix={prefix} token={token}: {view:?}"
    );
    assert_eq!(
        view.get(prefix..),
        Some(format!("{token}fin").as_str()),
        "prefix={prefix} token={token}"
    );
    Ok(())
}

#[test]
fn m338b_adjacent_page_boundary() -> TestResult {
    check_boundary(4092, "🚀")
}

#[test]
fn m338b_b013_split_inside_codepoint_all_offsets() -> TestResult {
    for prefix in [4093, 4094, 4095, 4096] {
        check_boundary(prefix, "🚀")?;
        check_boundary(prefix, "€")?;
        check_boundary(prefix, "é")?;
    }
    Ok(())
}
