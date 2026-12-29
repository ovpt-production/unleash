// SPDX-License-Identifier: Apache-2.0
//! Tests de régression CLDB-500 (`guard_optional` face aux refus explicites 4xx et `InvalidRequest`).
#![allow(clippy::too_many_lines)]
#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing
)]

use std::collections::{BTreeSet, VecDeque};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use unleash_action_broker::{
    ActionBroker, ActionBrokerError, ActionIntent, ActionProvenance, ActionSubject, AuthorityLayer,
    AuthorizationOutcome, BrokerConfig, CallerIdentity, ConfigureGuardCommand, EffectsClass,
    GuardMode, IsolationMode, IsolationRequirements, LocalAuthorityFallbackPolicy,
    NONE_ACCEPTED_PROFILE_ID, NormalizedResourceRef, ScopeKind, compute_effective_authority,
};
use unleash_domain::{
    ActionState, ActorId, AuthorityGeneration, DaemonEpoch, DataLocality, Fence, IdGeneratorPort,
    LineageFence, ModelPolicy, ProjectId, ReconcileStrategy, ReplayWorkerId, Revision, TimestampMs,
};
use unleash_guard_adapter::{
    APPROVAL_V1_PROFILE_ID, CONTRACT_VERSION_V1_1, GuardAdapterConfig, HttpGuardAdapter,
};
use unleash_testkit::{
    BrokerExecutionSpy, DeterministicIdGenerator, ManualClock, ManualClockTimer, TestIsolationProbe,
};

async fn spawn_scripted_guard(
    replies: Vec<(&'static str, String)>,
) -> (
    std::net::SocketAddr,
    Arc<AtomicUsize>,
    tokio::task::JoinHandle<()>,
) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let hits = Arc::new(AtomicUsize::new(0));
    let queue = Arc::new(Mutex::new(VecDeque::from(replies)));
    let hits_s = Arc::clone(&hits);
    let q_s = Arc::clone(&queue);

    let handle = tokio::spawn(async move {
        loop {
            let Ok((mut sock, _)) = listener.accept().await else {
                break;
            };
            hits_s.fetch_add(1, Ordering::SeqCst);
            let q_req = Arc::clone(&q_s);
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
                let (status, body) = q_req.lock().unwrap().pop_front().unwrap_or((
                    "500 Internal Server Error",
                    r#"{"schema_version":"unleash.guard.v1","error":{"code":"INTERNAL","message":"empty"}}"#.to_owned(),
                ));
                let resp = format!(
                    "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = sock.write_all(resp.as_bytes()).await;
                let _ = sock.shutdown().await;
            });
        }
    });

    (addr, hits, handle)
}

fn make_intent(
    ids: &DeterministicIdGenerator,
    project_id: ProjectId,
    fence: LineageFence,
    authority: &unleash_action_broker::EffectiveAuthority,
    now_ms: i64,
    path: std::path::PathBuf,
    tag: &str,
) -> ActionIntent {
    ActionIntent {
        action_id: ids.new_action_id(),
        subject: ActionSubject::new_replay(
            ActorId::new("replay").unwrap(),
            format!("run:{tag}"),
            ReplayWorkerId::from_u128(1),
        )
        .unwrap(),
        project_id: Some(project_id),
        verb: String::from("fs.write"),
        resource_refs: vec![NormalizedResourceRef::Path(path)],
        payload_digest: ActionIntent::compute_payload_digest(&serde_json::json!({"tag": tag}))
            .unwrap(),
        reconcile_strategy: ReconcileStrategy::LocalCompareAndSet,
        effects_class: EffectsClass::LocalWrite,
        scope_revision: Revision::new(1),
        policy_revision: Revision::INITIAL,
        lineage_fence: fence,
        action_deadline: TimestampMs::new(now_ms + 60_000),
        isolation_requirements: IsolationRequirements::from_authority(authority),
        secret_refs: Vec::new(),
        provenance: ActionProvenance::EngineInternal,
    }
}

#[tokio::test]
async fn cldb_500_guard_optional_refuses_explicit_4xx_and_invalid_request_without_fallback() {
    let root = std::env::temp_dir().join(format!("cldb-500-{}", std::process::id()));
    std::fs::create_dir_all(&root).unwrap();

    let caps_body = serde_json::json!({
        "schema_version": "unleash.guard.v1",
        "protocol_version": "unleash.guard_port.v1",
        "contract_versions": ["unleash.guard.v1", "unleash.guard.v1.1"],
        "mapping_profiles": [NONE_ACCEPTED_PROFILE_ID, APPROVAL_V1_PROFILE_ID],
        "default_mapping_profile": NONE_ACCEPTED_PROFILE_ID,
        "supports_revocation": false,
        "supports_suspend_resume": false,
        "supports_execute_authorized_action": false,
        "supports_remote_approval": true,
        "supports_remote_policy_write": false,
        "supports_policy_summary": false,
        "supports_audit_reference": false,
        "supported_obligations": [],
        "supported_effect_classes": ["local_write"],
        "max_timeout_ms": 60_000,
        "recommended_timeout_ms": 5_000,
        "checked_at_ms": 1_767_225_600_000_i64
    })
    .to_string();
    let health_body = serde_json::json!({
        "schema_version": "unleash.guard.v1",
        "status": "healthy",
        "contract_version": "unleash.guard.v1",
        "policy_version": "1",
        "checked_at_ms": 1_767_225_600_000_i64
    })
    .to_string();
    let err_json = |code: &str| {
        serde_json::json!({
            "schema_version": "unleash.guard.v1",
            "error": { "code": code, "message": "refus test" }
        })
        .to_string()
    };

    let (addr, hits, srv) = spawn_scripted_guard(vec![
        ("200 OK", caps_body),
        ("200 OK", health_body),
        ("400 Bad Request", err_json("SECRET_REJECTED")),
        ("413 Payload Too Large", err_json("PAYLOAD_TOO_LARGE")),
        ("422 Unprocessable Entity", err_json("INVALID_REQUEST")),
        ("503 Service Unavailable", err_json("SERVICE_UNAVAILABLE")),
        ("429 Too Many Requests", err_json("RATE_LIMITED")),
    ])
    .await;

    let clock = Arc::new(ManualClock::new(1_767_225_600_000));
    let ids = Arc::new(DeterministicIdGenerator::new(50_000));
    let project_id = ProjectId::from_u128(0x5000_0001);
    let fence = LineageFence::new(
        AuthorityGeneration::from_u128(1),
        DaemonEpoch::new(1),
        Fence::new(1),
    );
    let fallback = Arc::new(LocalAuthorityFallbackPolicy::with_authorized_refs([
        "policy.local.fallback.v1",
    ]));
    let broker = ActionBroker::new_for_test_memory(
        clock.clone(),
        clock.clone(),
        Arc::new(ManualClockTimer::new(clock.as_ref().clone())),
        ids.clone(),
        Arc::new(TestIsolationProbe::standard_available()),
        Arc::new(BrokerExecutionSpy::new()),
        fallback,
        BrokerConfig::for_test(fence),
    );
    let adapter = Arc::new(
        HttpGuardAdapter::new(
            GuardAdapterConfig::builder(format!("http://{addr}"))
                .allow_loopback_http(true)
                .preferred_contract_version(CONTRACT_VERSION_V1_1)
                .timeout(Duration::from_secs(2))
                .build()
                .unwrap(),
        )
        .unwrap()
        .with_clock(clock.clone())
        .with_id_generator(Arc::new(DeterministicIdGenerator::new(51_000))),
    );
    let admin = CallerIdentity::admin(ActorId::new("uid:501").unwrap());
    broker
        .configure_guard(
            &admin,
            ConfigureGuardCommand {
                endpoint: Some(format!("https://127.0.0.1:{}", addr.port())),
                guard_mode: Some(GuardMode::GuardOptional {
                    fallback_policy_ref: String::from("policy.local.fallback.v1"),
                }),
                ..ConfigureGuardCommand::default()
            },
            Some(adapter),
        )
        .await
        .unwrap();
    assert_eq!(hits.load(Ordering::SeqCst), 2);

    let authority = compute_effective_authority(
        Some(project_id),
        Revision::INITIAL,
        Revision::new(1),
        &[AuthorityLayer {
            layer_name: String::from("cldb500"),
            allowed_effects: Some(BTreeSet::from([EffectsClass::LocalWrite])),
            denied_effects: BTreeSet::new(),
            allowed_verbs: Some(BTreeSet::from([String::from("fs.write")])),
            denied_verbs: BTreeSet::new(),
            allowed_roots: Some(vec![root.clone()]),
            allowed_network_hosts: Some(BTreeSet::new()),
            allowed_secret_refs: Some(BTreeSet::new()),
            model_policy: ModelPolicy::Forbidden,
            data_locality: DataLocality::LocalOnly,
            isolation_mode: IsolationMode::Standard,
            require_action_isolation: false,
            max_scope_kind: ScopeKind::Project,
            allow_delegation: false,
            allow_cross_repository: false,
        }],
    );

    // 1. 400 SECRET_REJECTED, 413 PAYLOAD_TOO_LARGE, 422 INVALID_REQUEST -> jamais Authorized en guard_optional.
    for (label, fname) in [
        ("400_secret_rejected", "f400.txt"),
        ("413_payload_too_large", "f413.txt"),
        ("422_invalid_request", "f422.txt"),
    ] {
        let intent = make_intent(
            &ids,
            project_id,
            fence,
            &authority,
            clock.utc_ms(),
            root.join(fname),
            label,
        );
        let aid = intent.action_id;
        let res = broker.authorize_action(intent, &authority).await;
        assert!(
            matches!(res, Err(ActionBrokerError::GuardDenied { .. })),
            "CLDB-500: un refus explicite {label} en guard_optional ne doit jamais basculer sur le repli local, obtenu: {res:?}"
        );
        assert_eq!(broker.action_state(aid), Some(ActionState::Denied));
    }
    let hits_after_4xx = hits.load(Ordering::SeqCst);
    assert_eq!(hits_after_4xx, 5);

    // 2. Requete localement invalide (tabulation dans le chemin -> wire::validate InvalidRequest, 0 appel HTTP).
    let tab_intent = make_intent(
        &ids,
        project_id,
        fence,
        &authority,
        clock.utc_ms(),
        root.join("bad\tname.txt"),
        "local_tab_invalid",
    );
    let tab_id = tab_intent.action_id;
    let tab_res = broker.authorize_action(tab_intent, &authority).await;
    assert!(
        matches!(tab_res, Err(ActionBrokerError::GuardDenied { .. })),
        "CLDB-500: une requete invalide localement (tabulation) en guard_optional ne doit jamais basculer sur le repli local, obtenu: {tab_res:?}"
    );
    assert_eq!(broker.action_state(tab_id), Some(ActionState::Denied));
    assert_eq!(
        hits.load(Ordering::SeqCst),
        hits_after_4xx,
        "0 appel reseau attendu sur InvalidRequest locale"
    );

    // 3. Temoins : 503 et 429 restent des indisponibilites eligibles au repli local en guard_optional.
    for (label, fname) in [
        ("503_unavailable", "f503.txt"),
        ("429_rate_limited", "f429.txt"),
    ] {
        let intent = make_intent(
            &ids,
            project_id,
            fence,
            &authority,
            clock.utc_ms(),
            root.join(fname),
            label,
        );
        let res = broker
            .authorize_action(intent, &authority)
            .await
            .expect("temoin: 503/429 doivent rester eligibles au repli local en guard_optional");
        let AuthorizationOutcome::Authorized(dec) = res else {
            panic!("temoin: autorisation par repli attendue pour {label}");
        };
        assert_eq!(
            dec.fallback_policy_ref.as_deref(),
            Some("policy.local.fallback.v1")
        );
    }

    srv.abort();
    let _ = std::fs::remove_dir_all(&root);
}
