// SPDX-License-Identifier: Apache-2.0
//! CLDB-501: non-fuite de secret dans les réponses Guard v1.
#![allow(clippy::too_many_lines)]
#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing
)]

use std::collections::{BTreeMap, VecDeque};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use secrecy::SecretString;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use unleash_action_broker::{
    EffectsClass, GuardConstraint, GuardEvaluateRequest, GuardEvaluationResponse, GuardPort,
    GuardPortError, GuardSubjectSnapshot, IsolationRequirements, SubjectKind,
};
use unleash_domain::{
    ActionId, ActorId, AuthorizationEvaluationId, ProjectId, Revision, Sha256Digest, TimestampMs,
};
use unleash_guard_adapter::wire::{GuardEvaluateResponse, WireGuardDecision};
use unleash_guard_adapter::{DEFAULT_CONTRACT_VERSION, GuardAdapterConfig, HttpGuardAdapter};
use unleash_testkit::{DeterministicIdGenerator, ManualClock};

struct ScriptedCase {
    decision: WireGuardDecision,
    evaluation_id: String,
    policy_version: String,
    reason_code: String,
    reason_message: String,
    constraints: Vec<GuardConstraint>,
}

async fn spawn_v1_guard(
    hmac_key: Vec<u8>,
    cases: Vec<ScriptedCase>,
) -> (std::net::SocketAddr, tokio::task::JoinHandle<()>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let queue = Arc::new(Mutex::new(VecDeque::from(cases)));
    let q_s = Arc::clone(&queue);
    let key_s = Arc::new(hmac_key);

    let srv = tokio::spawn(async move {
        loop {
            let Ok((mut sock, _)) = listener.accept().await else {
                break;
            };
            let q_req = Arc::clone(&q_s);
            let k_req = Arc::clone(&key_s);
            tokio::spawn(async move {
                let mut raw = Vec::new();
                let mut buf = [0_u8; 4096];
                let mut hdr_end = None;
                let mut clen = 0_usize;
                let _ = tokio::time::timeout(Duration::from_secs(2), async {
                    loop {
                        let Ok(n) = sock.read(&mut buf).await else {
                            break;
                        };
                        if n == 0 {
                            break;
                        }
                        raw.extend_from_slice(&buf[..n]);
                        if hdr_end.is_none()
                            && let Some(pos) = raw.windows(4).position(|w| w == b"\r\n\r\n")
                        {
                            hdr_end = Some(pos + 4);
                            let h = String::from_utf8_lossy(&raw[..pos]);
                            for line in h.lines() {
                                if let Some((k, v)) = line.split_once(':')
                                    && k.eq_ignore_ascii_case("content-length")
                                {
                                    clen = v.trim().parse::<usize>().unwrap_or(0);
                                }
                            }
                        }
                        if let Some(end) = hdr_end
                            && raw.len() >= end + clen
                        {
                            break;
                        }
                    }
                })
                .await;
                let body_slice = hdr_end.map_or(&[][..], |end| &raw[end..]);
                let req_v: serde_json::Value =
                    serde_json::from_slice(body_slice).unwrap_or_default();
                let req_id = req_v
                    .get("request_id")
                    .and_then(serde_json::Value::as_str)
                    .unwrap_or("req-501")
                    .to_owned();
                let case = q_req.lock().unwrap().pop_front().unwrap();
                let mut wire = GuardEvaluateResponse {
                    schema_version: String::from(DEFAULT_CONTRACT_VERSION),
                    request_id: req_id,
                    decision: case.decision,
                    evaluation_id: case.evaluation_id,
                    policy_version: case.policy_version,
                    reason_code: case.reason_code,
                    reason_message: case.reason_message,
                    expires_at_ms: None,
                    constraints: case.constraints,
                    signature_sha256: None,
                };
                wire.sign_hmac(&k_req).unwrap();
                let body = serde_json::to_string(&wire).unwrap();
                let rsp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = sock.write_all(rsp.as_bytes()).await;
                let _ = sock.shutdown().await;
            });
        }
    });

    (addr, srv)
}

fn sample_req(seed: u128) -> GuardEvaluateRequest {
    GuardEvaluateRequest {
        evaluation_id: AuthorizationEvaluationId::from_u128(seed + 1),
        previous_evaluation_id: None,
        action_id: ActionId::from_u128(seed + 2),
        subject: GuardSubjectSnapshot {
            kind: SubjectKind::ControlPlane,
            principal_id: ActorId::new("uid:501").unwrap(),
            cause_ref: String::from("cmd:cldb501"),
            invocation_id: None,
            attempt_id: None,
            replay_worker_id: None,
            agent_id: None,
            role_version: None,
            skill_version: None,
            mission_id: None,
        },
        project_id: Some(ProjectId::from_u128(seed + 3)),
        scope_revision: Revision::new(1),
        verb: String::from("process.spawn"),
        resource_refs: vec![String::from("path:/workspace/script.sh")],
        payload_digest: Sha256Digest::from_bytes(b"{\"cmd\":\"echo ok\"}"),
        effects_class: EffectsClass::ProcessExec,
        policy_revision: Revision::new(1),
        action_deadline: TimestampMs::new(1_767_225_900_000),
        isolation_requirements: IsolationRequirements::standard_unconfined(),
        approval_resolution: None,
        data_workspace_id: None,
        data_workspace_slug: None,
    }
}

#[tokio::test]
async fn cldb_501_guard_v1_rejects_reflected_auth_secrets_in_evaluate_response() {
    let dummy_bearer = ["bearer", "factice", "cldb501", "val"].join("-");
    let dummy_hmac = ["hmac", "factice", "cldb501", "val"].join("-");

    let (addr, srv) = spawn_v1_guard(
        dummy_hmac.as_bytes().to_vec(),
        vec![
            ScriptedCase {
                decision: WireGuardDecision::Deny,
                evaluation_id: String::from("eval-501-1"),
                policy_version: String::from("1"),
                reason_code: String::from("REGLE_4"),
                reason_message: format!("refus avec {dummy_bearer}"),
                constraints: Vec::new(),
            },
            ScriptedCase {
                decision: WireGuardDecision::Deny,
                evaluation_id: String::from("eval-501-2"),
                policy_version: String::from("1"),
                reason_code: format!("CODE_{dummy_hmac}"),
                reason_message: String::from("refus banal"),
                constraints: Vec::new(),
            },
            ScriptedCase {
                decision: WireGuardDecision::Deny,
                evaluation_id: format!("eval-{dummy_bearer}"),
                policy_version: String::from("1"),
                reason_code: String::from("REGLE_4"),
                reason_message: String::from("refus banal"),
                constraints: Vec::new(),
            },
            ScriptedCase {
                decision: WireGuardDecision::Deny,
                evaluation_id: String::from("eval-501-4"),
                policy_version: format!("pol-{dummy_hmac}"),
                reason_code: String::from("REGLE_4"),
                reason_message: String::from("refus banal"),
                constraints: Vec::new(),
            },
            ScriptedCase {
                decision: WireGuardDecision::Allow,
                evaluation_id: String::from("eval-501-5"),
                policy_version: String::from("1"),
                reason_code: String::new(),
                reason_message: String::new(),
                constraints: vec![GuardConstraint {
                    constraint_id: format!("cst-{dummy_bearer}"),
                    kind: String::from("scope"),
                    parameters: BTreeMap::new(),
                    contradiction_group: None,
                    continuous: false,
                }],
            },
            ScriptedCase {
                decision: WireGuardDecision::Allow,
                evaluation_id: String::from("eval-501-6"),
                policy_version: String::from("1"),
                reason_code: String::new(),
                reason_message: String::new(),
                constraints: vec![GuardConstraint {
                    constraint_id: String::from("cst-501-6"),
                    kind: String::from("scope"),
                    parameters: BTreeMap::from([(
                        String::from("note"),
                        format!("fuite-{dummy_hmac}"),
                    )]),
                    contradiction_group: None,
                    continuous: false,
                }],
            },
            ScriptedCase {
                decision: WireGuardDecision::Deny,
                evaluation_id: String::from("eval-501-ok"),
                policy_version: String::from("1"),
                reason_code: String::from("REGLE_4"),
                reason_message: String::from("refus sans fuite"),
                constraints: Vec::new(),
            },
            ScriptedCase {
                decision: WireGuardDecision::Allow,
                evaluation_id: String::from("eval-501-allow-ok"),
                policy_version: String::from("1"),
                reason_code: String::new(),
                reason_message: String::new(),
                constraints: vec![GuardConstraint {
                    constraint_id: String::from("cst-clean-1"),
                    kind: String::from("scope"),
                    parameters: BTreeMap::from([(
                        String::from("note"),
                        String::from("contrainte propre"),
                    )]),
                    contradiction_group: None,
                    continuous: false,
                }],
            },
        ],
    )
    .await;

    let clock = Arc::new(ManualClock::new(1_767_225_600_000));
    let adapter = HttpGuardAdapter::new(
        GuardAdapterConfig::builder(format!("http://{addr}"))
            .allow_loopback_http(true)
            .timeout(Duration::from_secs(2))
            .bearer_token(SecretString::from(dummy_bearer.clone()))
            .hmac_key(SecretString::from(dummy_hmac.clone()))
            .build()
            .unwrap(),
    )
    .unwrap()
    .with_clock(clock)
    .with_id_generator(Arc::new(DeterministicIdGenerator::new(50_100)));

    for (idx, field) in [
        "reason_message",
        "reason_code",
        "evaluation_id",
        "policy_version",
        "constraint_id",
        "constraint.param_value",
    ]
    .into_iter()
    .enumerate()
    {
        let res = adapter
            .evaluate_action(&sample_req(501_000 + idx as u128 * 10))
            .await;
        let err = res.expect_err(&format!(
            "CLDB-501: une reponse Guard v1 refletant un secret dans {field} doit etre rejetee"
        ));
        assert!(
            matches!(err, GuardPortError::MalformedResponse { .. }),
            "CLDB-501: attendu MalformedResponse sur {field}, obtenu: {err:?}"
        );
        let msg = err.to_string();
        assert!(
            !msg.contains(&dummy_bearer) && !msg.contains(&dummy_hmac),
            "CLDB-501: le message d'erreur ne doit jamais refléter le secret ({field}): {msg}"
        );
    }

    // Temoin nominal : une reponse v1 Deny propre est acceptee.
    let ok_res = adapter
        .evaluate_action(&sample_req(501_900))
        .await
        .expect("temoin: une reponse v1 Deny sans secret doit passer");
    assert!(matches!(
        ok_res,
        GuardEvaluationResponse::Deny { ref reason_code, .. } if reason_code == "REGLE_4"
    ));

    // Temoin nominal Allow avec contrainte propre.
    let allow_ok = adapter
        .evaluate_action(&sample_req(501_950))
        .await
        .expect("temoin: une reponse v1 Allow avec contrainte propre doit passer");
    assert!(matches!(
        allow_ok,
        GuardEvaluationResponse::Allow { ref constraints, .. } if constraints.len() == 1
    ));

    srv.abort();
}
