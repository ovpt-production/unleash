// SPDX-License-Identifier: Apache-2.0
//! F012. Pure request projection and local SSE/JSON decoding on the selected economic model.
#![allow(
    clippy::collapsible_if,
    clippy::indexing_slicing,
    clippy::needless_pass_by_value,
    clippy::semicolon_if_nothing_returned,
    clippy::unwrap_used
)]
use serde_json::{Value, json};
use std::collections::BTreeMap;
use unleash_model_router::{StreamError, gemini::*};
const MODEL: &str = "gemini-3.5-flash-lite";
fn event(v: Value) -> String {
    format!("data: {v}\r\n\r\n")
}
fn text(model: &str, id: &str, value: &str, finale: bool) -> Value {
    let mut v = json!({"modelVersion":model,"responseId":id,"candidates":[{"content":{"role":"model","parts":[{"text":value}]}}]});
    if finale {
        v["candidates"][0]["finishReason"] = json!("STOP");
    }
    v
}
fn decode(v: Value) -> Result<GeminiOutcome, StreamError> {
    decode_generate_content_response(&serde_json::to_vec(&v).unwrap(), BTreeMap::new()).map(|x| x.0)
}
fn stream() -> GeminiStream {
    GeminiStream::new(BTreeMap::new()).unwrap()
}
fn read_pair(last_model: &str, last_id: &str) -> Result<GeminiOutcome, StreamError> {
    let mut st = stream();
    st.push(event(text(MODEL, "turn-1", "first ", false)).as_bytes())?;
    st.push(event(text(last_model, last_id, "second", true)).as_bytes())?;
    st.finish()?.ok_or(StreamError::Interrupted)
}
#[test]
fn m338d_same_gemini_answer_through_all_sse_byte_splits_and_buffered_json() {
    assert!(validate_gemini_model_id(MODEL).is_ok());
    let v = text(MODEL, "turn-1", "Réponse à l’été 🌊", true);
    let expected = decode(v.clone()).unwrap();
    let s = event(v);
    for cut in 0..=s.len() {
        let mut st = stream();
        let bytes = s.as_bytes();
        st.push(&bytes[..cut]).unwrap();
        st.push(&bytes[cut..]).unwrap();
        assert!(st.observed_content());
        assert_eq!(st.reported_model(), Some(MODEL));
        assert_eq!(st.response_id(), Some("turn-1"));
        assert_eq!(st.finish().unwrap(), Some(expected.clone()));
        assert_eq!(st.finish().unwrap(), None);
    }
    assert!(
        matches!(read_pair(MODEL,"turn-1"),Ok(GeminiOutcome::Complete{text,..}) if text=="first second")
    );
}
#[test]
fn m338d_gemini_cannot_assemble_text_from_two_response_ids() {
    let result = read_pair(MODEL, "turn-2");
    assert!(
        result.is_err(),
        "two response IDs were accepted as {result:?}"
    );
}
#[test]
fn m338d_gemini_reported_model_stays_stable_in_one_turn() {
    let result = read_pair("other-model", "turn-1");
    assert!(
        result.is_err(),
        "different model names were merged into {result:?}"
    );
}
#[test]
fn m338d_terminal_events_and_interruption_preserve_distinct_outcomes() {
    for reason in [
        "MAX_TOKENS",
        "MALFORMED_FUNCTION_CALL",
        "UNHANDLED",
        "FINISH_REASON_UNSPECIFIED",
        "",
    ] {
        let mut v = text(MODEL, "turn-1", "part", true);
        v["candidates"][0]["finishReason"] = json!(reason);
        let result = decode(v);
        match reason {
            "MAX_TOKENS" => {
                assert!(matches!(result,Ok(GeminiOutcome::Truncated{text,..})if text=="part"))
            }
            "MALFORMED_FUNCTION_CALL" => {
                assert!(matches!(result, Ok(GeminiOutcome::InvalidSchema { .. })))
            }
            _ => assert!(result.is_err()),
        }
    }
    let mut st = stream();
    st.push(event(text(MODEL, "turn-1", "cut", false)).as_bytes())
        .unwrap();
    assert!(matches!(st.finish(), Err(StreamError::Interrupted)));
    assert!(
        st.push(event(text(MODEL, "turn-1", "late", true)).as_bytes())
            .is_err()
    );
    let mut st = stream();
    st.push(event(text(MODEL, "turn-1", "first", true)).as_bytes())
        .unwrap();
    assert!(
        st.push(event(text(MODEL, "turn-1", "late", true)).as_bytes())
            .is_err()
    );
    assert!(st.finish().is_err());
}
#[test]
fn m338d_gemini_absent_output_is_not_a_usable_completion() {
    let result = decode(
        json!({"modelVersion":MODEL,"responseId":"turn-1","candidates":[{"finishReason":"STOP"}]}),
    );
    assert!(
        !matches!(result,Ok(GeminiOutcome::Complete{ref text,ref tool_calls,..}) if text.is_empty()&&tool_calls.is_empty()),
        "empty response marked complete"
    );
}
#[test]
fn m338d_decreasing_usage_never_replaces_already_observed_usage() {
    for field in [
        "promptTokenCount",
        "candidatesTokenCount",
        "totalTokenCount",
        "cachedContentTokenCount",
        "thoughtsTokenCount",
    ] {
        let mut st = stream();
        let mut initial = text(MODEL, "turn-1", "a", false);
        initial["usageMetadata"] = json!({field:9});
        st.push(event(initial).as_bytes()).unwrap();
        let before = st.observed_usage();
        assert!(before.is_some());
        let mut later = text(MODEL, "turn-1", "b", true);
        later["usageMetadata"] = json!({field:2});
        assert!(st.push(event(later).as_bytes()).is_err());
        assert_eq!(st.observed_usage(), before);
        assert!(st.finish().is_err());
    }
}
#[test]
fn m338d_terminal_usage_is_never_smaller_than_its_reported_components() {
    let mut value = text(MODEL, "turn-1", "done", true);
    value["usageMetadata"] =
        json!({"promptTokenCount":4,"candidatesTokenCount":2,"totalTokenCount":1});
    if let Ok(GeminiOutcome::Complete { usage, .. }) = decode(value) {
        if let Some(total) = usage.total_tokens {
            assert!(
                total >= 6,
                "inconsistent cumulative counters accepted: {usage:?}"
            );
        }
    }
}
fn decl(name: &str, ty: &str) -> GeminiFunctionDeclaration {
    GeminiFunctionDeclaration {
        name: name.into(),
        description: None,
        parameters: Some(
            json!({"type":"object","properties":{"row":{"type":ty}},"required":["row"]}),
        ),
    }
}
fn body(d: Vec<GeminiFunctionDeclaration>) -> GeminiGenerateRequestBody {
    GeminiGenerateRequestBody::from_user_text("Read order").with_tools(vec![GeminiTool {
        function_declarations: d,
    }])
}
#[test]
fn m338d_one_tool_name_cannot_map_to_conflicting_argument_types() {
    let request = body(vec![decl("lookup", "integer"), decl("lookup", "string")]);
    if let Ok(encoded) = request.to_json_value() {
        let wire = encoded["tools"][0]["functionDeclarations"]
            .as_array()
            .unwrap()
            .len();
        assert_eq!(
            request.tool_contracts().len(),
            wire,
            "two incompatible declarations collapse to one decoder contract"
        );
    }
}
#[test]
fn m338d_gemini_request_projection_and_argument_shape_are_consistent() {
    let request = body(vec![decl("lookup", "integer")])
        .with_system_instruction(GeminiSystemInstruction::text("orders"));
    let encoded = request.to_json_value().unwrap();
    assert_eq!(encoded["systemInstruction"]["parts"][0]["text"], "orders");
    assert_eq!(encoded["contents"][0]["parts"][0]["text"], "Read order");
    for (name, args, ok) in [
        ("lookup", json!({"row":1}), true),
        ("lookup", json!({"row":"A"}), false),
        ("lookup", json!([]), false),
        ("unknown", json!({"row":1}), false),
    ] {
        let v = json!({"modelVersion":MODEL,"candidates":[{"content":{"parts":[{"functionCall":{"name":name,"args":args}}]},"finishReason":"STOP"}]});
        let outcome = decode_generate_content_response(
            &serde_json::to_vec(&v).unwrap(),
            request.tool_contracts(),
        )
        .unwrap()
        .0;
        assert_eq!(
            matches!(outcome,GeminiOutcome::Complete{ref tool_calls,..} if tool_calls.len()==1),
            ok
        );
        if !ok {
            assert!(matches!(outcome, GeminiOutcome::InvalidSchema { .. }));
        }
    }
}
#[test]
fn m338d_missing_content_or_malformed_local_requests_are_refused() {
    let bad = [
        GeminiGenerateRequestBody::new(vec![]),
        GeminiGenerateRequestBody::new(vec![GeminiContent::user(vec![])]),
        GeminiGenerateRequestBody::from_user_text("hello")
            .with_system_instruction(GeminiSystemInstruction { parts: vec![] }),
        GeminiGenerateRequestBody::new(vec![GeminiContent::user(vec![GeminiPart::inline_data(
            "", "example",
        )])]),
        body(vec![decl(" ", "string")]),
        body(vec![decl("lookup", "invalid_json_type")]),
        GeminiGenerateRequestBody::from_user_text("hello").with_generation_config(
            GeminiGenerationConfig {
                response_mime_type: Some(" ".into()),
                ..Default::default()
            },
        ),
    ];
    for (i, b) in bad.into_iter().enumerate() {
        assert!(b.to_json_value().is_err(), "accepted row {i}");
    }
}
