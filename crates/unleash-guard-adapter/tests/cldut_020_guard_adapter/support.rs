// SPDX-License-Identifier: Apache-2.0
//! Faux AI-Guard de boucle locale, messages signés et demandes types.

use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::net::SocketAddr;
use std::sync::{Arc, Mutex};

use secrecy::SecretString;
use serde::Serialize;
use serde_json::Value;
use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};
use tokio::net::{TcpListener, TcpStream};
use tokio::task::JoinHandle;
use unleash_action_broker::{
    ApprovalDecision, EffectsClass, ExecutorKind, GUARD_PORT_PROTOCOL_VERSION,
    GuardApprovalResolution, GuardConstraint, GuardEvaluateRequest as BrokerRequest,
    GuardMappingProfile, GuardSubjectSnapshot, IsolationRequirements, NONE_ACCEPTED_PROFILE_ID,
    NegotiateCapabilitiesRequest, SubjectKind,
};
use unleash_domain::{
    ActionId, ActorId, AttemptId, AuthorizationEvaluationId, InvocationId, Revision, Sha256Digest,
    TimestampMs,
};
use unleash_guard_adapter::{
    APPROVAL_V1_PROFILE_ID, CONTRACT_VERSION_V1_1, DEFAULT_CONTRACT_VERSION, GuardAdapterConfig,
    GuardAdapterConfigBuilder, GuardAdapterError, GuardEvaluateRequestV1_1, GuardEvaluateResponse,
    GuardEvaluateResponseV1_1, GuardHealthResponseV1_1, HttpGuardAdapter, ReasonEntryV1_1,
    WireCapabilitiesResponse, WireGuardDecision, WireGuardErrorDetail, WireGuardErrorResponse,
    WireGuardEvaluateRequest, WireRevocationResponse,
};
use unleash_testkit::{DeterministicIdGenerator, ManualClock};

/// Instant courant de l'adaptateur dans tous les scénarios.
pub(crate) const NOW_MS: i64 = 1_767_225_600_000;
/// Référence de décision rendue par le faux AI-Guard.
pub(crate) const EVALUATION: &str = "aig-eval-1";

/// Clé HMAC factice, assemblée à l'exécution.
pub(crate) fn hmac_key() -> String {
    "cle-factice-".repeat(4)
}

/// Jeton factice, assemblé à l'exécution.
pub(crate) fn bearer() -> String {
    "jeton-factice-".repeat(3)
}

/// Requête réellement reçue par le faux AI-Guard.
#[derive(Debug, Clone)]
pub(crate) struct Received {
    pub(crate) method: String,
    pub(crate) path: String,
    pub(crate) headers: BTreeMap<String, String>,
    pub(crate) body: Value,
}

impl Received {
    pub(crate) fn text(&self, field: &str) -> String {
        self.body[field].as_str().unwrap_or_default().to_owned()
    }
}

/// Réponse HTTP du faux AI-Guard.
pub(crate) struct HttpAnswer {
    status: u16,
    body: String,
}

impl HttpAnswer {
    pub(crate) fn raw(status: u16, body: impl Into<String>) -> Self {
        Self {
            status,
            body: body.into(),
        }
    }

    pub(crate) fn json(status: u16, body: &impl Serialize) -> Self {
        Self::raw(status, serde_json::to_string(body).unwrap())
    }

    /// Même corps, servi avec un autre statut HTTP.
    pub(crate) fn with_status(self, status: u16) -> Self {
        Self { status, ..self }
    }
}

type Answer = Box<dyn FnOnce(&Received) -> HttpAnswer + Send>;

/// Serveur de boucle locale : il note chaque requête et rend les réponses prévues, dans l'ordre.
/// Sans réponse prévue, il répond 500.
pub(crate) struct FakeGuard {
    addr: SocketAddr,
    answers: Arc<Mutex<VecDeque<Answer>>>,
    received: Arc<Mutex<Vec<Received>>>,
    server: JoinHandle<()>,
}

impl FakeGuard {
    pub(crate) async fn start() -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let answers: Arc<Mutex<VecDeque<Answer>>> = Arc::default();
        let received: Arc<Mutex<Vec<Received>>> = Arc::default();
        let (queue, journal) = (Arc::clone(&answers), Arc::clone(&received));
        let server = tokio::spawn(async move {
            while let Ok((stream, _)) = listener.accept().await {
                tokio::spawn(serve(stream, Arc::clone(&queue), Arc::clone(&journal)));
            }
        });
        Self {
            addr,
            answers,
            received,
            server,
        }
    }

    pub(crate) fn url(&self) -> String {
        format!("http://{}", self.addr)
    }

    /// Prévoit la prochaine réponse ; elle peut recopier des champs de la requête reçue.
    pub(crate) fn answer(&self, build: impl FnOnce(&Received) -> HttpAnswer + Send + 'static) {
        self.answers.lock().unwrap().push_back(Box::new(build));
    }

    pub(crate) fn calls(&self) -> Vec<Received> {
        self.received.lock().unwrap().clone()
    }

    pub(crate) fn call_count(&self) -> usize {
        self.received.lock().unwrap().len()
    }
}

impl Drop for FakeGuard {
    fn drop(&mut self) {
        self.server.abort();
    }
}

async fn serve(
    mut stream: TcpStream,
    answers: Arc<Mutex<VecDeque<Answer>>>,
    received: Arc<Mutex<Vec<Received>>>,
) {
    let mut raw = Vec::new();
    let mut chunk = [0_u8; 4096];
    let request = loop {
        match stream.read(&mut chunk).await {
            Ok(read) if read > 0 => raw.extend_from_slice(&chunk[..read]),
            _ => return,
        }
        if let Some(request) = parse_request(&raw) {
            break request;
        }
    };
    let next = answers.lock().unwrap().pop_front();
    let answer = next.map_or_else(|| HttpAnswer::raw(500, "{}"), |build| build(&request));
    received.lock().unwrap().push(request);
    let head = format!(
        "HTTP/1.1 {} Test\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        answer.status,
        answer.body.len()
    );
    let _ = stream.write_all(head.as_bytes()).await;
    let _ = stream.write_all(answer.body.as_bytes()).await;
    let _ = stream.shutdown().await;
}

/// Rend `None` tant que la requête HTTP n'est pas entièrement reçue.
fn parse_request(raw: &[u8]) -> Option<Received> {
    let end = raw.windows(4).position(|window| window == b"\r\n\r\n")?;
    let head = std::str::from_utf8(&raw[..end]).ok()?;
    let mut lines = head.split("\r\n");
    let mut request_line = lines.next()?.split(' ');
    let (method, path) = (request_line.next()?, request_line.next()?);
    let headers: BTreeMap<String, String> = lines
        .filter_map(|line| line.split_once(':'))
        .map(|(name, value)| (name.trim().to_ascii_lowercase(), value.trim().to_owned()))
        .collect();
    let length: usize = headers
        .get("content-length")
        .map_or(0, |value| value.parse().unwrap());
    let body = raw.get(end + 4..end + 4 + length)?;
    Some(Received {
        method: method.to_owned(),
        path: path.to_owned(),
        body: serde_json::from_slice(body).unwrap_or(Value::Null),
        headers,
    })
}

/// Message que le faux serveur signe exactement comme le vrai AI-Guard.
pub(crate) trait Signed: Serialize {
    fn sign(&mut self, key: &[u8]);
}

macro_rules! signed_messages {
    ($($message:ty),+ $(,)?) => {
        $(impl Signed for $message {
            fn sign(&mut self, key: &[u8]) {
                self.sign_hmac(key).unwrap();
            }
        })+
    };
}

signed_messages!(
    GuardEvaluateResponse,
    GuardEvaluateResponseV1_1,
    GuardHealthResponseV1_1,
    WireCapabilitiesResponse,
    WireRevocationResponse,
);

pub(crate) fn signed(mut message: impl Signed) -> HttpAnswer {
    message.sign(hmac_key().as_bytes());
    HttpAnswer::json(200, &message)
}

/// Enveloppe d'erreur fermée d'AI-Guard, non signée.
pub(crate) fn refusal(status: u16, code: &str) -> HttpAnswer {
    let body = WireGuardErrorResponse {
        schema_version: String::from(DEFAULT_CONTRACT_VERSION),
        error: WireGuardErrorDetail {
            code: code.to_owned(),
            message: String::from("refus du faux AI-Guard"),
            retryable: false,
            retry_after_s: None,
            request_id: None,
            audit_ref: None,
            existing_request_hash: None,
        },
    };
    HttpAnswer::json(status, &body)
}

pub(crate) fn approval_profile() -> GuardMappingProfile {
    GuardMappingProfile::Qualified {
        profile_id: String::from(APPROVAL_V1_PROFILE_ID),
        version: 1,
        supported_obligations: BTreeSet::new(),
        supports_remote_approval: true,
    }
}

/// Configuration v1 signée, sans approbation distante.
pub(crate) fn config(guard: &FakeGuard) -> GuardAdapterConfigBuilder {
    GuardAdapterConfig::builder(guard.url())
        .allow_loopback_http(true)
        .bearer_token(SecretString::from(bearer()))
        .hmac_key(SecretString::from(hmac_key()))
}

/// Configuration v1.1 signée, avec le profil d'approbation humaine.
pub(crate) fn approval_config(guard: &FakeGuard) -> GuardAdapterConfigBuilder {
    config(guard)
        .contract_version(CONTRACT_VERSION_V1_1)
        .mapping_profile(approval_profile())
        .allow_approval_v1(true)
}

pub(crate) fn adapter(config: GuardAdapterConfigBuilder) -> HttpGuardAdapter {
    HttpGuardAdapter::new(config.build().unwrap())
        .unwrap()
        .with_clock(Arc::new(ManualClock::new(NOW_MS)))
        .with_id_generator(Arc::new(DeterministicIdGenerator::new(20_000)))
}

pub(crate) fn broker_request() -> BrokerRequest {
    BrokerRequest {
        evaluation_id: AuthorizationEvaluationId::from_u128(0x101),
        previous_evaluation_id: None,
        action_id: ActionId::from_u128(0x102),
        subject: GuardSubjectSnapshot {
            kind: SubjectKind::Invocation,
            principal_id: ActorId::new("alice").unwrap(),
            cause_ref: String::from("invocation:0193a8c0-0001-7000-8000-000000000010"),
            invocation_id: Some(InvocationId::from_u128(0x103)),
            attempt_id: Some(AttemptId::from_u128(0x104)),
            replay_worker_id: None,
            agent_id: None,
            role_version: None,
            skill_version: None,
            mission_id: None,
        },
        project_id: None,
        scope_revision: Revision::new(3),
        verb: String::from("network.egress"),
        resource_refs: vec![String::from("net:api.exemple.test:443")],
        payload_digest: Sha256Digest::from_bytes(b"demande approuvee"),
        effects_class: EffectsClass::NetworkEgress,
        policy_revision: Revision::new(12),
        action_deadline: TimestampMs::new(NOW_MS + 300_000),
        isolation_requirements: IsolationRequirements::standard_unconfined(),
        approval_resolution: None,
        data_workspace_id: None,
        data_workspace_slug: None,
    }
}

/// Demande de Phase 2 : la décision humaine porte sur l'évaluation [`EVALUATION`] de Phase 1.
pub(crate) fn resolved_request(decision: ApprovalDecision) -> BrokerRequest {
    BrokerRequest {
        previous_evaluation_id: Some(String::from(EVALUATION)),
        approval_resolution: Some(GuardApprovalResolution {
            previous_evaluation_id: String::from(EVALUATION),
            approval_id: String::from("apr-1"),
            decision,
            actor_id: ActorId::new("bob").unwrap(),
            decided_at_ms: TimestampMs::new(NOW_MS - 1_000),
            note: Some(String::from("relu avec le demandeur")),
            approval_digest: Sha256Digest::from_bytes(b"approbation canonique"),
        }),
        ..broker_request()
    }
}

pub(crate) fn request_v1_1() -> GuardEvaluateRequestV1_1 {
    GuardEvaluateRequestV1_1::from_broker_request(
        &broker_request(),
        CONTRACT_VERSION_V1_1,
        String::from("requete-1"),
        APPROVAL_V1_PROFILE_ID,
    )
    .unwrap()
}

pub(crate) fn request_v1() -> WireGuardEvaluateRequest {
    WireGuardEvaluateRequest::from_broker_request(
        &broker_request(),
        DEFAULT_CONTRACT_VERSION,
        String::from("requete-1"),
        NONE_ACCEPTED_PROFILE_ID,
    )
    .unwrap()
}

/// Réponse v1.1 valable à [`request_v1_1`].
pub(crate) fn reply_v1_1(decision: WireGuardDecision) -> GuardEvaluateResponseV1_1 {
    let request = request_v1_1();
    GuardEvaluateResponseV1_1 {
        schema_version: String::from(CONTRACT_VERSION_V1_1),
        request_id: request.request_id,
        authorization_evaluation_id: request.authorization_evaluation_id,
        decision,
        evaluation_id: String::from(EVALUATION),
        policy_version: String::from("12"),
        policy_revision: 12,
        reason_code: String::from("POLICY_DECISION"),
        reason_message: String::from("Décision de politique"),
        reasons: vec![reason("POLICY_DECISION")],
        expires_at_ms: Some(NOW_MS + 60_000),
        constraints: Vec::new(),
        audit_ref: String::from("audit:acme:seq:7"),
        request_hash: format!("sha256:{}", "a".repeat(64)),
        signature_sha256: None,
    }
}

/// Réponse v1 valable à [`request_v1`].
pub(crate) fn reply_v1(decision: WireGuardDecision) -> GuardEvaluateResponse {
    GuardEvaluateResponse {
        schema_version: String::from(DEFAULT_CONTRACT_VERSION),
        request_id: request_v1().request_id,
        decision,
        evaluation_id: String::from(EVALUATION),
        policy_version: String::from("12"),
        reason_code: String::from("POLICY_DECISION"),
        reason_message: String::from("Décision de politique"),
        expires_at_ms: Some(NOW_MS + 60_000),
        constraints: Vec::new(),
        signature_sha256: None,
    }
}

pub(crate) fn reason(code: &str) -> ReasonEntryV1_1 {
    ReasonEntryV1_1 {
        code: code.to_owned(),
        message: String::from("Règle 4"),
        source: String::from("policy"),
    }
}

/// Contrainte signée qui lie une approbation humaine à l'évaluation [`EVALUATION`].
pub(crate) fn approval_constraint() -> GuardConstraint {
    let parameters = [
        ("profile", String::from(APPROVAL_V1_PROFILE_ID)),
        ("approval_request_id", String::from("apr-1")),
        ("approval_digest", format!("sha256:{}", "b".repeat(64))),
        ("evaluation_id", String::from(EVALUATION)),
        ("tenant_id", String::from("acme")),
        ("subject_key", String::from("invocation:1")),
        ("expires_at_ms", (NOW_MS + 90_000).to_string()),
    ];
    GuardConstraint {
        constraint_id: String::from("apr-1"),
        kind: String::from("unleash.approval_v1.request"),
        parameters: parameters
            .into_iter()
            .map(|(name, value)| (name.to_owned(), value))
            .collect(),
        contradiction_group: None,
        continuous: false,
    }
}

/// Le faux AI-Guard répond `reply`, correctement signé, à la demande v1.1 type.
pub(crate) async fn evaluate_v1_1(
    guard: &FakeGuard,
    adapter: &HttpGuardAdapter,
    reply: GuardEvaluateResponseV1_1,
) -> Result<GuardEvaluateResponseV1_1, GuardAdapterError> {
    guard.answer(move |_| signed(reply));
    adapter.evaluate_v1_1_wire(&request_v1_1()).await
}

/// Le faux AI-Guard répond `reply`, correctement signé, à la demande v1 type.
pub(crate) async fn evaluate_v1(
    guard: &FakeGuard,
    adapter: &HttpGuardAdapter,
    reply: GuardEvaluateResponse,
) -> Result<GuardEvaluateResponse, GuardAdapterError> {
    guard.answer(move |_| signed(reply));
    adapter.evaluate_wire(&request_v1()).await
}

/// Après un refus, rien de l'évaluation [`EVALUATION`] ne doit rester utilisable.
#[track_caller]
pub(crate) fn assert_nothing_kept(adapter: &HttpGuardAdapter, case: &str) {
    let audit_ref = adapter.latest_audit_ref_for_evaluation(EVALUATION);
    assert_eq!(audit_ref, None, "{case}");
    let correlation = adapter.lookup_approval_correlation(EVALUATION);
    assert_eq!(correlation, None, "{case}");
    let expiry = adapter.lookup_approval_expiry(EVALUATION);
    assert_eq!(expiry, None, "{case}");
}

pub(crate) fn malformed(detail: &str) -> GuardAdapterError {
    GuardAdapterError::MalformedResponse {
        detail: detail.to_owned(),
    }
}

/// Capacités d'un AI-Guard complet, valables pour les contrats v1 et v1.1.
pub(crate) fn capabilities() -> WireCapabilitiesResponse {
    WireCapabilitiesResponse {
        schema_version: String::from(DEFAULT_CONTRACT_VERSION),
        protocol_version: String::from(GUARD_PORT_PROTOCOL_VERSION),
        contract_versions: vec![
            String::from(DEFAULT_CONTRACT_VERSION),
            String::from(CONTRACT_VERSION_V1_1),
        ],
        mapping_profiles: vec![
            String::from(NONE_ACCEPTED_PROFILE_ID),
            String::from(APPROVAL_V1_PROFILE_ID),
        ],
        default_mapping_profile: String::from(NONE_ACCEPTED_PROFILE_ID),
        supports_revocation: true,
        supports_suspend_resume: false,
        supports_execute_authorized_action: false,
        supports_remote_approval: true,
        supports_remote_policy_write: false,
        supports_policy_summary: true,
        supports_audit_reference: true,
        supported_obligations: Vec::new(),
        supported_effect_classes: vec![String::from("local_write")],
        max_timeout_ms: 60_000,
        recommended_timeout_ms: 5_000,
        checked_at_ms: NOW_MS,
        signature_sha256: None,
    }
}

pub(crate) fn negotiation(profile: GuardMappingProfile) -> NegotiateCapabilitiesRequest {
    NegotiateCapabilitiesRequest {
        supported_protocol_versions: vec![String::from(GUARD_PORT_PROTOCOL_VERSION)],
        requested_mapping_profile: profile,
        requested_executor: ExecutorKind::Unleash,
    }
}
