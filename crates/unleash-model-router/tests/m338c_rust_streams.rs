// SPDX-License-Identifier: Apache-2.0
//! Native Rust port of `crates/unleash-model-router/tests/m338c_rust_streams.py`
//! (`M338-UNL-R012`, `M338-UNL-R013`, `M338-UNL-R014`).

use std::collections::BTreeMap;
use std::error::Error;

use serde_json::{Value, json};
use unleash_model_router::anthropic::{AnthropicOutcome, AnthropicStream};
use unleash_model_router::openai::{OpenAiOutcome, OpenAiStream};

type TestResult = Result<(), Box<dyn Error>>;

const OPENAI_TEXT: &str = include_str!("../fixtures/openai-responses-2026-11-18-text.sse");
const OPENAI_REFUSAL: &str = include_str!("../fixtures/openai-responses-2026-11-18-refusal.sse");
const OPENAI_INCOMPLETE: &str =
    include_str!("../fixtures/openai-responses-2026-11-18-incomplete.sse");
const ANTHROPIC_TEXT: &str = include_str!("../fixtures/anthropic-messages-2026-11-18-text.sse");
const ANTHROPIC_REFUSAL: &str =
    include_str!("../fixtures/anthropic-messages-2026-11-30-refusal.sse");
const ANTHROPIC_TRUNCATED: &str =
    include_str!("../fixtures/anthropic-messages-2026-11-30-truncated.sse");

fn set_path(root: &mut Value, path: &str, value: Value) -> TestResult {
    let slot = root
        .pointer_mut(path)
        .ok_or_else(|| format!("missing json pointer {path}"))?;
    *slot = value;
    Ok(())
}

fn parse_stream(text: &str) -> Result<Vec<Value>, Box<dyn Error>> {
    let mut rows = Vec::new();
    for line in text.lines() {
        if let Some(rest) = line.strip_prefix("data: ") {
            rows.push(serde_json::from_str::<Value>(rest)?);
        }
    }
    Ok(rows)
}

fn encode_stream(rows: &[Value]) -> Result<String, Box<dyn Error>> {
    let mut out = String::new();
    for row in rows {
        let kind = row
            .get("type")
            .and_then(Value::as_str)
            .ok_or("missing event type")?;
        let data = serde_json::to_string(row)?;
        out.push_str("event: ");
        out.push_str(kind);
        out.push_str("\ndata: ");
        out.push_str(&data);
        out.push_str("\n\n");
    }
    Ok(out)
}

fn decode_openai(text: &str, chunk: usize) -> Option<OpenAiOutcome> {
    let Ok(mut stream) = OpenAiStream::new(BTreeMap::new()) else {
        return None;
    };
    for part in text.as_bytes().chunks(chunk) {
        if stream.push(part).is_err() {
            assert!(stream.finish().is_err());
            return None;
        }
    }
    match stream.finish() {
        Ok(Some(out)) => {
            assert!(matches!(stream.finish(), Ok(None)));
            Some(out)
        }
        _ => None,
    }
}

fn decode_anthropic(text: &str, chunk: usize) -> Option<AnthropicOutcome> {
    let Ok(mut stream) = AnthropicStream::new(BTreeMap::new()) else {
        return None;
    };
    for part in text.as_bytes().chunks(chunk) {
        if stream.push(part).is_err() {
            assert!(stream.finish().is_err());
            return None;
        }
    }
    match stream.finish() {
        Ok(Some(out)) => {
            assert!(matches!(stream.finish(), Ok(None)));
            Some(out)
        }
        _ => None,
    }
}

#[test]
fn m338c_control_every_framing_style_and_partial_utf8() {
    for newline in ["\n", "\r", "\r\n"] {
        let oai = format!("\u{feff}{}", OPENAI_TEXT.replace('\n', newline));
        let ant = format!("\u{feff}{}", ANTHROPIC_TEXT.replace('\n', newline));
        for chunk in [1, 2, 7, 127, oai.len() + 200] {
            let got = decode_openai(&oai, chunk);
            assert!(
                matches!(got, Some(OpenAiOutcome::Success { ref text, ref tools, .. }) if text == "Héllo" && tools.is_empty()),
                "openai newline={newline:?} chunk={chunk} got={got:?}"
            );
            let got_ant = decode_anthropic(&ant, chunk);
            assert!(
                matches!(got_ant, Some(AnthropicOutcome::Success { ref text, ref tools, .. }) if text == "Héllo" && tools.is_empty()),
                "anthropic newline={newline:?} chunk={chunk} got={got_ant:?}"
            );
        }
    }
}

#[test]
fn m338c_control_finite_exits_are_distinct() {
    assert!(matches!(
        decode_openai(OPENAI_REFUSAL, 11),
        Some(OpenAiOutcome::Refusal { .. })
    ));
    assert!(matches!(
        decode_openai(OPENAI_INCOMPLETE, 11),
        Some(OpenAiOutcome::Truncated { .. })
    ));
    assert!(matches!(
        decode_anthropic(ANTHROPIC_REFUSAL, 11),
        Some(AnthropicOutcome::Refusal { .. })
    ));
    assert!(matches!(
        decode_anthropic(ANTHROPIC_TRUNCATED, 11),
        Some(AnthropicOutcome::Truncated { .. })
    ));
}

#[test]
fn m338c_control_transport_truncation_at_each_event() -> TestResult {
    let oai_rows = parse_stream(OPENAI_TEXT)?;
    for stop in 0..oai_rows.len() {
        let slice = oai_rows.get(..stop).ok_or("slice")?;
        assert!(decode_openai(&encode_stream(slice)?, 3).is_none());
    }
    assert!(decode_openai(&format!("{OPENAI_TEXT}data: {{"), 7).is_none());

    let ant_rows = parse_stream(ANTHROPIC_TEXT)?;
    for stop in 0..ant_rows.len() {
        let slice = ant_rows.get(..stop).ok_or("slice")?;
        assert!(decode_anthropic(&encode_stream(slice)?, 3).is_none());
    }
    assert!(decode_anthropic(&format!("{ANTHROPIC_TEXT}data: {{"), 7).is_none());
    Ok(())
}

#[test]
fn m338c_control_object_identity_and_order() -> TestResult {
    let rows = parse_stream(OPENAI_TEXT)?;
    for position in 0..rows.len() {
        let mut bad = rows.clone();
        if let Some(entry) = bad.get_mut(position) {
            let seq = entry
                .get("sequence_number")
                .and_then(Value::as_u64)
                .ok_or("seq")?;
            set_path(entry, "/sequence_number", json!(seq + 1))?;
        }
        assert!(decode_openai(&encode_stream(&bad)?, 1_048_576).is_none());
    }
    for (key, value) in [
        ("id", "other"),
        ("object", "different"),
        ("model", "changed"),
        ("status", "in_progress"),
    ] {
        let mut bad = rows.clone();
        if let Some(last) = bad.last_mut() {
            set_path(last, &format!("/response/{key}"), json!(value))?;
        }
        assert!(decode_openai(&encode_stream(&bad)?, 1_048_576).is_none());
    }
    for position in 3..=7 {
        for (key, value) in [
            ("item_id", json!("other")),
            ("output_index", json!(1)),
            ("content_index", json!(2)),
        ] {
            let mut bad = rows.clone();
            if let Some(entry) = bad.get_mut(position) {
                set_path(entry, &format!("/{key}"), value)?;
            }
            assert!(decode_openai(&encode_stream(&bad)?, 1_048_576).is_none());
        }
    }
    Ok(())
}

#[test]
fn m338c_control_closed_block_and_cumulative_usage() -> TestResult {
    let data = parse_stream(ANTHROPIC_TEXT)?;
    let mut decreasing = data.clone();
    if let Some(delta) = decreasing.get_mut(data.len().saturating_sub(2)) {
        set_path(delta, "/usage/output_tokens", json!(0))?;
    }
    assert!(decode_anthropic(&encode_stream(&decreasing)?, 1_048_576).is_none());

    for position in [1_usize, 3, 4, 5] {
        let mut out_of_order = data.clone();
        if let Some(entry) = out_of_order.get_mut(position) {
            set_path(entry, "/index", json!(1))?;
        }
        assert!(decode_anthropic(&encode_stream(&out_of_order)?, 1_048_576).is_none());
    }
    for position in [0_usize, 1, 5, 7] {
        let mut duplicate = Vec::with_capacity(data.len() + 1);
        duplicate.extend_from_slice(data.get(..position).ok_or("prefix")?);
        duplicate.push(data.get(position).ok_or("elem")?.clone());
        duplicate.extend_from_slice(data.get(position..).ok_or("suffix")?);
        assert!(decode_anthropic(&encode_stream(&duplicate)?, 1_048_576).is_none());
    }
    Ok(())
}

#[test]
fn m338c_r013_openai_usage_not_smaller_than_its_components() -> TestResult {
    let mut data = parse_stream(OPENAI_TEXT)?;
    if let Some(last) = data.last_mut() {
        set_path(last, "/response/usage/total_tokens", json!(0))?;
    }
    let out = decode_openai(&encode_stream(&data)?, 1_048_576);
    assert!(
        out.is_none(),
        "incoherent total_tokens must fail closed: {out:?}"
    );
    Ok(())
}

#[test]
fn m338c_r014_openai_details_are_subsets_not_additional_counters() -> TestResult {
    let mut data = parse_stream(OPENAI_TEXT)?;
    if let Some(last) = data.last_mut() {
        set_path(
            last,
            "/response/usage/input_tokens_details/cached_tokens",
            json!(1),
        )?;
        set_path(
            last,
            "/response/usage/output_tokens_details/reasoning_tokens",
            json!(3),
        )?;
    }
    let out = decode_openai(&encode_stream(&data)?, 1_048_576);
    assert!(
        out.is_none(),
        "incoherent cache/reasoning details must fail closed: {out:?}"
    );
    Ok(())
}

#[test]
fn m338c_r012_empty_openai_response_is_not_a_usable_completion() -> TestResult {
    let events = parse_stream(OPENAI_TEXT)?;
    let mut final_ev = events.last().ok_or("last")?.clone();
    set_path(&mut final_ev, "/sequence_number", json!(2))?;
    set_path(&mut final_ev, "/response/output", json!([]))?;
    let mut synthetic = events.get(..2).ok_or("prefix")?.to_vec();
    synthetic.push(final_ev);
    let result = decode_openai(&encode_stream(&synthetic)?, 1_048_576);
    assert!(
        matches!(result, Some(OpenAiOutcome::Empty { .. })),
        "empty OpenAI response must yield Empty rather than Success: {result:?}"
    );
    Ok(())
}

#[test]
fn m338c_r012_empty_anthropic_turn_is_not_a_usable_completion() -> TestResult {
    let events = parse_stream(ANTHROPIC_TEXT)?;
    let mut synthetic = events.get(..1).ok_or("start")?.to_vec();
    synthetic.extend_from_slice(events.get(events.len().saturating_sub(2)..).ok_or("tail")?);
    let result = decode_anthropic(&encode_stream(&synthetic)?, 1_048_576);
    assert!(
        matches!(result, Some(AnthropicOutcome::Empty { .. })),
        "empty Anthropic turn must yield Empty rather than Success: {result:?}"
    );
    Ok(())
}
