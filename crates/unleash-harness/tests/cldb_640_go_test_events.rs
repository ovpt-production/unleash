// SPDX-License-Identifier: Apache-2.0
//! CLDB-640 : parser.go-test-json doit accepter les bancs d essai (bench sans pass),
//! ainsi que les actions attr (Key/Value) et artifacts (Path), tout en conservant le
//! rejet fail-closed des flux tronques ou actions inconnues.

use unleash_harness::contract::execution::{
    ActivationRef, ExpectedTestExecution, ObservationMetadata, ProcessState, SealedCursor,
    SealedExecutionBinding, VersionedId, evaluate_test_execution_matches,
    observe_from_parsed_report,
};
use unleash_harness::contract::{ParseState, VerdictStatus, parse_go_test_json};

const FLUX_BANC: &str = r#"{"Action":"start","Package":"exemple/banc"}
{"Action":"run","Package":"exemple/banc","Test":"TestUn"}
{"Action":"pass","Package":"exemple/banc","Test":"TestUn","Elapsed":0}
{"Action":"run","Package":"exemple/banc","Test":"BenchmarkUn"}
{"Action":"output","Package":"exemple/banc","Test":"BenchmarkUn","Output":"BenchmarkUn-16 1 417.0 ns/op\n"}
{"Action":"pass","Package":"exemple/banc","Elapsed":0.047}"#;

fn totaux(flux: &str) -> (ParseState, Option<(u32, u32)>, String) {
    let report = parse_go_test_json(flux.as_bytes());
    (
        report.parse_state,
        report.counts.map(|c| (c.total, c.passed)),
        report.diagnostic.unwrap_or_default(),
    )
}

#[test]
fn cldb_640_banc_reussi_et_contrat_pass() -> Result<(), Box<dyn std::error::Error>> {
    let lu = totaux(FLUX_BANC);
    assert_eq!(
        lu,
        (ParseState::Complete, Some((1, 1)), String::new()),
        "CLDB-640 : un banc reussi ne doit pas marquer le flux go test comme tronque (observe: {lu:?})"
    );

    let mut attendu: ExpectedTestExecution = serde_json::from_str(include_str!(
        "../../../.claude/examples/expected-test-execution.json"
    ))?;
    let modele: SealedExecutionBinding = serde_json::from_str(include_str!(
        "../../../.claude/examples/expected-execution-binding.json"
    ))?;
    attendu.command.parser_ref = VersionedId {
        id: String::from("parser.go-test-json"),
        version: 1,
    };
    let liaison = SealedExecutionBinding::seal(
        String::from("binding-go-640"),
        modele.contract_ref.clone(),
        modele.rule_ids.clone(),
        String::from("workspace-tests"),
        &attendu,
        ActivationRef {
            id: String::from("act-640"),
            revision: 1,
        },
        String::from("action-go-640"),
        SealedCursor {
            stream_id: modele.sealed_cursor.stream_id.clone(),
            sequence: 10,
        },
    )?;
    let observation = observe_from_parsed_report(
        String::from("obs-go-640"),
        VersionedId {
            id: String::from("adapter.process-fixture"),
            version: 1,
        },
        &liaison,
        attendu.command.clone(),
        ProcessState::Exited,
        Some(0),
        &parse_go_test_json(FLUX_BANC.as_bytes()),
    )?;
    let verdict = evaluate_test_execution_matches(
        Some(&liaison),
        Some(&attendu),
        &[(&observation, ObservationMetadata::default())],
    );
    assert_eq!(
        verdict.status,
        VerdictStatus::Pass,
        "CLDB-640 : le contrat doit rendre Pass (detail: {})",
        verdict.detail
    );
    Ok(())
}

#[test]
fn cldb_640_attr_et_artifacts_admis_et_temoins_refuses() {
    for ligne in [
        r#"{"Action":"attr","Package":"exemple/beta","Test":"TestUn","Key":"exigence","Value":"REQ-1"}"#,
        r#"{"Action":"artifacts","Package":"exemple/beta","Test":"TestUn","Path":"_artifacts/782716973"}"#,
    ] {
        let flux = format!(
            r#"{{"Action":"start","Package":"exemple/beta"}}
{{"Action":"run","Package":"exemple/beta","Test":"TestUn"}}
{ligne}
{{"Action":"pass","Package":"exemple/beta","Test":"TestUn","Elapsed":0}}
{{"Action":"pass","Package":"exemple/beta","Elapsed":0}}"#
        );
        let lu = totaux(&flux);
        assert_eq!(
            lu,
            (ParseState::Complete, Some((1, 1)), String::new()),
            "CLDB-640 : les actions officielles attr et artifacts doivent etre admises ({ligne} -> {lu:?})"
        );
    }

    let test_inacheve = r#"{"Action":"start","Package":"p"}
{"Action":"run","Package":"p","Test":"TestUn"}
{"Action":"pass","Package":"p","Elapsed":0}"#;
    let banc_coupe = r#"{"Action":"start","Package":"p"}
{"Action":"run","Package":"p","Test":"BenchmarkUn"}"#;
    let action_inconnue = r#"{"Action":"start","Package":"p"}
{"Action":"bravo","Package":"p","Test":"TestUn"}
{"Action":"pass","Package":"p","Elapsed":0}"#;
    for flux in [test_inacheve, banc_coupe, action_inconnue] {
        assert_eq!(
            totaux(flux).0,
            ParseState::Incomplete,
            "temoin : flux invalide/tronque doit rester Incomplete ({flux})"
        );
    }
    let banc_echoue = r#"{"Action":"start","Package":"p"}
{"Action":"run","Package":"p","Test":"BenchmarkKo"}
{"Action":"fail","Package":"p","Test":"BenchmarkKo","Elapsed":0}
{"Action":"fail","Package":"p","Elapsed":0}"#;
    let rep = parse_go_test_json(banc_echoue.as_bytes());
    assert_eq!(rep.parse_state, ParseState::Complete);
    assert_eq!(rep.counts.map(|c| c.failed), Some(1));
}
