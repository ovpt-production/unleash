// SPDX-License-Identifier: Apache-2.0
//! AI-Guard absent, refusant ou menteur : jamais d'autorisation, de secret divulgué ni d'écart
//! avec les paramètres approuvés par l'humain (`REQ-SEC-003`, `REQ-SEC-007`, `REQ-SEC-010`).

#![allow(clippy::indexing_slicing, clippy::semicolon_if_nothing_returned)]
use std::net::SocketAddr;

use serde_json::{Value, json};
use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};
use tokio::net::{TcpListener, TcpStream};
use tokio::task::JoinHandle;
use unleash_action_broker::{
    ActionProvenance, ActionSubject, AuthorityLayer, AuthorizationOutcome, EffectsClass,
    HostIsolationProbe, InMemoryBrokerJournal, IsolationRequirements, NormalizedResourceRef,
    ScopeKind, compute_effective_authority,
};
use unleash_domain::{
    ActionState, AuthorityGeneration, BackupId, DaemonEpoch, DataLocality, Fence, ModelPolicy,
    ReconcileStrategy,
};
use unleash_guard_adapter::WireCapabilitiesResponse;
use unleash_platform::LocalSecureKeyring;
use unleash_store::{BrokerAuthorizationOutcome, StoreError};

use super::*;

/// Instant courant du magasin et du broker dans tous les scénarios.
const NOW_MS: i64 = 1_767_225_600_000;
/// Décision de Phase 1 que l'humain a approuvée.
const PHASE_1_REF: &str = "aig-eval-1";
/// Décision rendue par le faux AI-Guard pendant le test, et son motif.
const GUARD_REF: &str = "aig-eval-2";
const GUARD_REASON: &str = "REGLE_4";
/// Date de la dernière sonde de santé, selon le faux AI-Guard.
const PROBED_MS: i64 = NOW_MS - 1;
/// Référence du secret d'authentification dans le magasin.
const SECRET_REF_ID: &str = "secret-garde";
/// Fragment présent dans chaque secret factice : il ne doit apparaître dans aucune erreur.
const SECRET_MARK: &str = "valeur-factice";

// --- Faux AI-Guard -------------------------------------------------------------------------

/// Comportement du faux AI-Guard pour une connexion.
enum Reply {
    Http(u16, String),
    /// Connexion fermée sans réponse.
    Cut,
    /// Connexion ouverte, sans jamais répondre.
    Mute,
}

/// Réponse calculée depuis le corps JSON reçu.
type Answer = fn(&Value) -> Reply;

struct Received {
    path: String,
    headers: String,
    body: Value,
}

type Planned = Box<dyn FnOnce(&Value) -> Reply + Send>;

/// Serveur de boucle locale : il note chaque requête et rend les réponses prévues, dans l'ordre.
/// Sans réponse prévue, il coupe la connexion.
struct FakeGuard {
    addr: SocketAddr,
    planned: Arc<Mutex<VecDeque<Planned>>>,
    received: Arc<Mutex<Vec<Received>>>,
    server: JoinHandle<()>,
}

impl FakeGuard {
    async fn start() -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let planned: Arc<Mutex<VecDeque<Planned>>> = Arc::default();
        let received: Arc<Mutex<Vec<Received>>> = Arc::default();
        let (queue, journal) = (Arc::clone(&planned), Arc::clone(&received));
        let server = tokio::spawn(async move {
            while let Ok((stream, _)) = listener.accept().await {
                tokio::spawn(serve(stream, Arc::clone(&queue), Arc::clone(&journal)));
            }
        });
        Self {
            addr,
            planned,
            received,
            server,
        }
    }

    fn url(&self) -> String {
        format!("http://{}", self.addr)
    }

    fn reply(&self, answer: impl FnOnce(&Value) -> Reply + Send + 'static) {
        self.planned.lock().unwrap().push_back(Box::new(answer));
    }

    /// Requêtes reçues sur `path`, retirées du journal.
    fn take_calls(&self, path: &str) -> Vec<Received> {
        let calls = std::mem::take(&mut *self.received.lock().unwrap());
        calls.into_iter().filter(|call| call.path == path).collect()
    }

    fn call_count(&self) -> usize {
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
    planned: Arc<Mutex<VecDeque<Planned>>>,
    received: Arc<Mutex<Vec<Received>>>,
) {
    let mut raw = Vec::new();
    let mut chunk = [0_u8; 4096];
    let request = loop {
        match stream.read(&mut chunk).await {
            Ok(read) if read > 0 => raw.extend(chunk.iter().take(read)),
            _ => return,
        }
        if let Some(request) = parse_request(&raw) {
            break request;
        }
    };
    let answer = planned.lock().unwrap().pop_front();
    let reply = answer.map_or(Reply::Cut, |build| build(&request.body));
    received.lock().unwrap().push(request);
    match reply {
        Reply::Http(status, body) => {
            let response = format!(
                "HTTP/1.1 {status} Test\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
            let _ = stream.write_all(response.as_bytes()).await;
            let _ = stream.shutdown().await;
        }
        Reply::Cut => {}
        Reply::Mute => std::future::pending().await,
    }
}

/// Rend `None` tant que la requête HTTP n'est pas entièrement reçue.
fn parse_request(raw: &[u8]) -> Option<Received> {
    let end = raw.windows(4).position(|window| window == b"\r\n\r\n")?;
    let head = std::str::from_utf8(raw.get(..end)?).ok()?;
    let path = head.split(' ').nth(1)?.to_owned();
    let length = head
        .lines()
        .filter_map(|line| line.split_once(':'))
        .find(|(name, _)| name.eq_ignore_ascii_case("content-length"))
        .map_or(0, |(_, value)| value.trim().parse().unwrap());
    let body = raw.get(end + 4..end + 4 + length)?;
    Some(Received {
        path,
        headers: head.to_owned(),
        body: serde_json::from_slice(body).unwrap_or_default(),
    })
}

fn ok(body: &Value) -> Reply {
    Reply::Http(200, body.to_string())
}

fn refused(status: u16) -> Reply {
    Reply::Http(status, String::from("{}"))
}

fn unauthorized(_: &Value) -> Reply {
    refused(401)
}

fn conflict(_: &Value) -> Reply {
    refused(409)
}

fn down(_: &Value) -> Reply {
    refused(503)
}

fn unreadable(_: &Value) -> Reply {
    Reply::Http(200, String::from("pas du JSON"))
}

fn cut(_: &Value) -> Reply {
    Reply::Cut
}

fn complete(_: &Value) -> Reply {
    ok(&capabilities())
}

/// Capacités d'un AI-Guard complet, contrats v1 et v1.1.
fn capabilities() -> Value {
    json!({
        "schema_version": "unleash.guard.v1",
        "protocol_version": GUARD_PORT_PROTOCOL_VERSION,
        "contract_versions": ["unleash.guard.v1", "unleash.guard.v1.1"],
        "mapping_profiles": [NONE_ACCEPTED_PROFILE_ID, APPROVAL_V1_PROFILE_ID],
        "default_mapping_profile": NONE_ACCEPTED_PROFILE_ID,
        "supports_revocation": true,
        "supports_suspend_resume": false,
        "supports_execute_authorized_action": false,
        "supports_remote_approval": true,
        "supports_remote_policy_write": false,
        "supports_policy_summary": true,
        "supports_audit_reference": true,
        "supported_obligations": [],
        "supported_effect_classes": ["local_write"],
        "max_timeout_ms": 60_000,
        "recommended_timeout_ms": 5_000,
        "checked_at_ms": NOW_MS,
    })
}

/// Même document, un champ remplacé.
fn with(mut document: Value, field: &str, value: Value) -> Value {
    document[field] = value;
    document
}

/// Décision v1.1 d'AI-Guard liée à la demande reçue, valable encore une milliseconde.
fn decision(request: &Value, decision: &str) -> Value {
    json!({
        "schema_version": "unleash.guard.v1.1",
        "request_id": request["request_id"],
        "authorization_evaluation_id": request["authorization_evaluation_id"],
        "decision": decision,
        "evaluation_id": GUARD_REF,
        "policy_version": "1",
        "policy_revision": 1,
        "reason_code": GUARD_REASON,
        "reason_message": "Décision de politique",
        "reasons": [{"code": GUARD_REASON, "message": "Règle 4", "source": "policy"}],
        "expires_at_ms": NOW_MS + 1,
        "constraints": [],
        "audit_ref": "audit:acme:seq:7",
        "request_hash": format!("sha256:{}", "a".repeat(64)),
    })
}

fn allow(request: &Value) -> Reply {
    ok(&decision(request, "allow"))
}

fn deny(request: &Value) -> Reply {
    ok(&decision(request, "deny"))
}

/// Accord valable, mais rendu pour une autre évaluation.
fn misplaced_allow(request: &Value) -> Reply {
    let other = json!(AuthorizationEvaluationId::from_u128(0xE0).to_string());
    ok(&with(
        decision(request, "allow"),
        "authorization_evaluation_id",
        other,
    ))
}

fn expired_allow(request: &Value) -> Reply {
    ok(&with(
        decision(request, "allow"),
        "expires_at_ms",
        json!(NOW_MS),
    ))
}

// --- Magasin, configuration et broker ------------------------------------------------------

/// Magasin réel à horloge fixe, dans un dossier temporaire.
struct Fixture {
    store: Option<Arc<UnleashStore>>,
    daemon_id: DaemonInstanceId,
    root: PathBuf,
    _dir: tempfile::TempDir,
}

impl Fixture {
    fn new() -> Self {
        let dir = tempfile::tempdir().unwrap();
        let mut config = unleash_store::StoreConfig::new(dir.path());
        config.boot_identity = unleash_platform::current_boot_identity()
            .unwrap()
            .as_str()
            .into();
        config.owner_uid = unleash_platform::effective_uid();
        config.clock = Arc::new(unleash_testkit::ManualClock::new(NOW_MS));
        let store = Arc::new(UnleashStore::open(config).unwrap());
        Self {
            daemon_id: store.daemon_state().unwrap().daemon_instance_id,
            store: Some(store),
            root: dir.path().canonicalize().unwrap(),
            _dir: dir,
        }
    }

    fn store(&self) -> &Arc<UnleashStore> {
        self.store.as_ref().unwrap()
    }

    /// Accès direct à la base : les tests n'insèrent que les lignes lues par le module.
    fn sql(&self) -> rusqlite::Connection {
        let conn = rusqlite::Connection::open(&self.store().config().db_path).unwrap();
        conn.pragma_update(None, "foreign_keys", false).unwrap();
        conn
    }

    /// Enregistre la référence secrète du garde et range `secret` dans un coffre de test.
    fn secret(&self, status: &str, secret: &str) -> LocalSecureKeyring {
        self.sql()
            .execute(
                "INSERT INTO secret_references (secret_ref_id, opaque_secret_ref, namespace,
                 purpose, secret_kind, target_kind, target_id, backend_kind, status,
                 created_at_ms, updated_at_ms)
                 VALUES (?1, 'coffre:garde', 'unleash', 'guard', 'api_token', 'guard', 'default',
                 'local', ?2, 1, 1)
                 ON CONFLICT (secret_ref_id) DO UPDATE SET status = excluded.status",
                [SECRET_REF_ID, status],
            )
            .unwrap();
        let keyring = LocalSecureKeyring::new();
        keyring
            .store(&opaque_ref(), SecretString::from(secret.to_owned()))
            .unwrap();
        keyring
    }

    /// État du daemon tel qu'il existe après son démarrage, `http://` de boucle locale admis.
    fn daemon(&self, keyring: Arc<dyn KeyringPort>) -> Arc<DaemonRuntimeState> {
        use std::sync::RwLock;
        use tokio::sync::{Mutex as AsyncMutex, Semaphore, mpsc, watch};
        use unleash_model_router::probe_transport::ProbeTlsRoots;

        register_daemon_options(self.daemon_id, true, None, Vec::new(), Arc::clone(&keyring));
        let daemon = self.store().daemon_state().unwrap();
        let rendezvous_dir = self.root.join("rdv");
        std::fs::create_dir_all(&rendezvous_dir).unwrap();
        let config = crate::DaemonConfig::default();
        let (drain_started_tx, _) = watch::channel(false);
        let (stop_tx, _) = mpsc::channel(1);
        Arc::new(DaemonRuntimeState {
            rendezvous_dir: rendezvous_dir.clone(),
            terminal_children: Mutex::new(Vec::new()),
            terminal_host_launcher: config.terminal_host_launcher,
            broker_activity: crate::broker_activity::BrokerActivity::new(),
            invocation_workers: crate::managed_workers::ManagedWorkers::default(),
            provider_service_hosts:
                crate::provider_service_evaluation::ManagedProviderServiceHosts::new(rendezvous_dir),
            provider_transport:
                crate::provider_probe_generation_service::RemoteProbeEnvironment::new(
                    ProbeTlsRoots::platform(),
                    keyring,
                ),
            store: Arc::clone(self.store()),
            worktree_inventories: crate::worktree_inventory::RetainedWorktreeInventories::default(),
            authority_generation: daemon.authority_generation,
            daemon_epoch: daemon.daemon_epoch,
            daemon_instance_id: daemon.daemon_instance_id,
            stream_id: daemon.stream_id,
            mode: Arc::new(RwLock::new(daemon.mode)),
            browser_search_paths: unleash_browser::LocalInventorySearchPaths::default(),
            access: crate::ipc::SocketAccess::new(config.auth_verifier, 1),
            post_commit_hook: None,
            subscriptions: crate::subscriptions::SubscriptionHub::new(16),
            last_published_seq: Arc::new(AsyncMutex::new(None)),
            subscriber_write_timeout: config.subscriber_write_timeout,
            in_flight_mutations: Arc::new(Semaphore::new(1)),
            drain_started_tx,
            stop_tx,
            supported_execution_versions: crate::config::ExecutionVersionsAvailability::default(),
            restore_activation_supported: true,
        })
    }
}

impl Drop for Fixture {
    /// Fermer le magasin bloque le fil courant : jamais depuis la boucle asynchrone.
    fn drop(&mut self) {
        cleanup_daemon_state(self.daemon_id);
        let store = self.store.take();
        std::thread::spawn(move || drop(store)).join().unwrap();
    }
}

fn opaque_ref() -> SecretRef {
    SecretRef::new("coffre:garde").unwrap()
}

fn no_keyring() -> Arc<dyn KeyringPort> {
    Arc::new(unleash_platform::UnavailableOsKeyring::new("test"))
}

/// Configuration `guard_required` avec approbation humaine.
fn required(endpoint: &str) -> GuardConfigRecord {
    GuardConfigRecord {
        config_id: String::from("default"),
        guard_mode: GuardPolicyMode::GuardRequired,
        endpoint: Some(endpoint.to_owned()),
        transport: GuardTransport::HttpsTls,
        secret_ref_id: None,
        evaluate_timeout_ms: 10_000,
        health_check_interval_s: 30,
        decision_cache_max_age_s: 0,
        fallback_policy_ref: None,
        guard_mapping_profile: String::from(APPROVAL_V1_PROFILE_ID),
        health_status: StoreGuardHealthStatus::Unknown,
        negotiated_version: None,
        capabilities: Vec::new(),
        last_health_check_ms: None,
        reason: String::from("CLDUT-020"),
        updated_by_actor: String::from("uid:501"),
        revision: Revision::new(1),
        updated_at_ms: TimestampMs::new(NOW_MS),
    }
}

/// Configuration `guard_optional`, avec le repli local préautorisé.
fn optional(endpoint: &str) -> GuardConfigRecord {
    GuardConfigRecord {
        guard_mode: GuardPolicyMode::GuardOptional,
        fallback_policy_ref: Some(String::from(PREAUTHORIZED_FALLBACK_POLICY_REF)),
        ..required(endpoint)
    }
}

/// Broker construit comme le fait un exécuteur du daemon.
async fn broker_for(
    fixture: &Fixture,
    config: &GuardConfigRecord,
) -> Result<ActionBroker, ActionBrokerError> {
    build_action_broker_without_daemon_state(
        fixture.store(),
        Some(true),
        None,
        None,
        Revision::INITIAL,
        Revision::INITIAL,
        Sha256Digest::from_bytes(b"politique"),
        IsolationMode::Standard,
        fence(),
        Some(config),
        Arc::new(HostIsolationProbe),
        Arc::new(InMemoryBrokerJournal::default()),
        Vec::new(),
        true,
    )
    .await
}

fn fence() -> LineageFence {
    LineageFence::new(
        AuthorityGeneration::from_u128(1),
        DaemonEpoch::new(0),
        Fence::new(0),
    )
}

fn authority(root: &Path) -> EffectiveAuthority {
    compute_effective_authority(
        None,
        Revision::INITIAL,
        Revision::INITIAL,
        &[AuthorityLayer {
            layer_name: String::from("global"),
            allowed_effects: Some(BTreeSet::from([EffectsClass::LocalWrite])),
            denied_effects: BTreeSet::new(),
            allowed_verbs: None,
            denied_verbs: BTreeSet::new(),
            allowed_roots: Some(vec![root.to_path_buf()]),
            allowed_network_hosts: None,
            allowed_secret_refs: Some(BTreeSet::new()),
            model_policy: ModelPolicy::AllowedBounded,
            data_locality: DataLocality::LocalOnly,
            isolation_mode: IsolationMode::Standard,
            require_action_isolation: false,
            max_scope_kind: ScopeKind::Global,
            allow_delegation: false,
            allow_cross_repository: false,
        }],
    )
}

/// Sauvegarde locale que la politique autorise, sous réserve de l'avis d'AI-Guard.
fn backup_intent(root: &Path, action_id: ActionId) -> ActionIntent {
    ActionIntent {
        action_id,
        subject: ActionSubject::new_control_plane(
            ActorId::new("uid:501").unwrap(),
            String::from("cmd:1"),
        )
        .unwrap(),
        project_id: None,
        verb: String::from("backup.create"),
        resource_refs: vec![NormalizedResourceRef::Path(root.join("b.tar"))],
        payload_digest: ActionIntent::compute_payload_digest(&json!({"ok": true})).unwrap(),
        reconcile_strategy: ReconcileStrategy::LocalCompareAndSet,
        effects_class: EffectsClass::LocalWrite,
        scope_revision: Revision::INITIAL,
        policy_revision: Revision::INITIAL,
        lineage_fence: fence(),
        action_deadline: TimestampMs::new(NOW_MS + 300_000),
        isolation_requirements: IsolationRequirements::from_authority(&authority(root)),
        secret_refs: Vec::new(),
        provenance: ActionProvenance::EngineInternal,
    }
}

const UNAVAILABLE: &str = "indisponible";
const PROTOCOL: &str = "protocole refusé";
const CONFLICT: &str = "conflit";
const LOCAL_POLICY: &str = "politique locale";
const UNAUTHORIZED: &str = "GUARD_UNAUTHORIZED";
const MALFORMED: &str = "GUARD_MALFORMED_RESPONSE";

/// Classe d'un refus, sans son texte libre.
fn refusal(error: ActionBrokerError) -> String {
    match error {
        ActionBrokerError::GuardDenied { reason_code, .. } => reason_code,
        ActionBrokerError::GuardUnavailable { .. } => String::from(UNAVAILABLE),
        ActionBrokerError::GuardProtocolUnsupported { .. } => String::from(PROTOCOL),
        ActionBrokerError::ContractViolation { .. } => String::from(CONFLICT),
        ActionBrokerError::PolicyDenied { .. } => String::from(LOCAL_POLICY),
        other => format!("{other:?}"),
    }
}

/// Classe du refus, ou origine de l'autorisation.
fn verdict(outcome: Result<AuthorizationDecision, ActionBrokerError>) -> String {
    match outcome {
        Ok(decision) => decision
            .fallback_policy_ref
            .unwrap_or_else(|| decision.decision_ref.to_string()),
        Err(error) => refusal(error),
    }
}

fn unavailable(reason: &str) -> ActionBrokerError {
    ActionBrokerError::GuardUnavailable {
        reason: reason.to_owned(),
    }
}

// --- Épingle de démarrage ------------------------------------------------------------------

#[test]
fn cldut_020_epingle_de_demarrage_exige_la_configuration_exacte() {
    use GuardPolicyMode::{BrokerOnly, GuardOptional, GuardRequired};
    const PIN: &str = "https://garde.exemple.test:8443";

    assert_eq!(
        check_guard_pin(Some(PIN), Some((GuardRequired, Some(PIN)))),
        Ok(())
    );
    for configured in [
        None,
        Some((BrokerOnly, Some(PIN))),
        Some((GuardOptional, Some(PIN))),
        Some((GuardRequired, None)),
        Some((GuardRequired, Some(""))),
        Some((GuardRequired, Some("http://garde.exemple.test:8443"))),
        Some((GuardRequired, Some("https://garde.exemple.test:8443/"))),
        Some((GuardRequired, Some("https://garde.exemple.test:8444"))),
    ] {
        assert_eq!(
            check_guard_pin(Some(PIN), configured),
            Err(unavailable(
                "Configuration Guard hors de l'épingle du processus"
            )),
            "{configured:?}"
        );
        assert_eq!(check_guard_pin(None, configured), Ok(()), "{configured:?}");
    }
}

#[tokio::test]
async fn cldut_020_configuration_hors_epingle_jamais_contactee() {
    let fixture = Fixture::new();
    let guard = FakeGuard::start().await;
    let pin = Some(String::from("https://garde.exemple.test:8443"));
    register_daemon_options(fixture.daemon_id, true, pin, Vec::new(), no_keyring());

    let error = broker_for(&fixture, &required(&guard.url())).await.err();

    assert_eq!(
        error,
        Some(unavailable(
            "Configuration Guard hors de l'épingle du processus"
        ))
    );
    assert_eq!(guard.call_count(), 0);
}

// --- Négociation et évaluation -------------------------------------------------------------

const NEGOTIATED: &str = "capacités négociées";
const NO_CAPABILITY: &str = "aucune capacité";

/// Résultat de la négociation des capacités, comme le reçoit le constructeur du broker.
async fn negotiate(fixture: &Fixture, config: &GuardConfigRecord) -> String {
    let profile = parse_mapping_profile(APPROVAL_V1_PROFILE_ID).unwrap();
    match build_guard_port(fixture.store(), None, true, config, &profile).await {
        Ok((_, Some(_))) => String::from(NEGOTIATED),
        Ok((_, None)) => String::from(NO_CAPABILITY),
        Err(error) => refusal(error),
    }
}

/// Soumet la sauvegarde `action_id` au garde ; aucun scénario n'attend d'approbation humaine.
async fn evaluate(
    fixture: &Fixture,
    broker: &ActionBroker,
    action_id: ActionId,
) -> Result<AuthorizationDecision, ActionBrokerError> {
    let intent = backup_intent(&fixture.root, action_id);
    let authority = authority(&fixture.root);
    match broker.authorize_action(intent, &authority).await? {
        AuthorizationOutcome::Authorized(decision) => Ok(decision),
        outcome @ AuthorizationOutcome::ApprovalRequired { .. } => panic!("{outcome:?}"),
    }
}

// `.claude/specs/ai-guard.md` : « Une réponse malformée est un échec, pas une autorisation. »
#[tokio::test]
async fn cldut_020_negociation_refusee_ferme_aussi_le_mode_optionnel() {
    let without_approval: Answer = |_| {
        ok(&with(
            capabilities(),
            "supports_remote_approval",
            json!(false),
        ))
    };
    let other_protocol: Answer = |_| {
        let other = json!("unleash.guard_port.v9");
        ok(&with(capabilities(), "protocol_version", other))
    };
    // (cas, réponse, verdict en `guard_required`, verdict en `guard_optional`)
    let cases: [(&str, Answer, &str, &str); 9] = [
        ("capacités complètes", complete, NEGOTIATED, NEGOTIATED),
        ("jeton refusé", unauthorized, UNAUTHORIZED, UNAUTHORIZED),
        (
            "accès interdit",
            |_| refused(403),
            UNAUTHORIZED,
            UNAUTHORIZED,
        ),
        ("conflit", conflict, CONFLICT, CONFLICT),
        ("illisible", unreadable, UNAVAILABLE, MALFORMED),
        ("sans approbation", without_approval, PROTOCOL, PROTOCOL),
        ("autre protocole", other_protocol, PROTOCOL, PROTOCOL),
        ("en panne", down, UNAVAILABLE, NO_CAPABILITY),
        ("connexion coupée", cut, UNAVAILABLE, NO_CAPABILITY),
    ];
    let fixture = Fixture::new();
    let guard = FakeGuard::start().await;
    for (case, answer, when_required, when_optional) in cases {
        for (config, expected) in [
            (required(&guard.url()), when_required),
            (optional(&guard.url()), when_optional),
        ] {
            guard.reply(answer);
            assert_eq!(negotiate(&fixture, &config).await, expected, "{case}");
            assert_eq!(guard.take_calls("/v1/capabilities").len(), 1, "{case}");
        }
    }
}

#[tokio::test]
async fn cldut_020_garde_muet_abandonne_au_delai_configure() {
    let fixture = Fixture::new();
    let guard = FakeGuard::start().await;
    for (config, expected) in [
        (required(&guard.url()), UNAVAILABLE),
        (optional(&guard.url()), NO_CAPABILITY),
    ] {
        guard.reply(|_| Reply::Mute);
        let config = GuardConfigRecord {
            evaluate_timeout_ms: 100,
            ..config
        };
        assert_eq!(negotiate(&fixture, &config).await, expected);
    }
}

// `docs/ai-guard-integration.md` : repli « uniquement sur indisponibilité/timeout » ; un refus
// d'authentification ou de signature « reste strictement fail-closed sans repli local ».
#[tokio::test]
async fn cldut_020_seul_un_garde_injoignable_ouvre_le_repli_preautorise() {
    const FALLBACK: &str = PREAUTHORIZED_FALLBACK_POLICY_REF;
    // (cas, réponse à l'évaluation, verdict en `guard_required`, verdict en `guard_optional`)
    let cases: [(&str, Answer, &str, &str); 9] = [
        ("accord", allow, GUARD_REF, GUARD_REF),
        ("refus", deny, GUARD_REASON, GUARD_REASON),
        ("jeton refusé", unauthorized, UNAUTHORIZED, UNAUTHORIZED),
        ("conflit", conflict, CONFLICT, CONFLICT),
        ("illisible", unreadable, UNAVAILABLE, MALFORMED),
        ("autre évaluation", misplaced_allow, UNAVAILABLE, MALFORMED),
        ("accord expiré", expired_allow, UNAVAILABLE, MALFORMED),
        ("en panne", down, UNAVAILABLE, FALLBACK),
        ("connexion coupée", cut, UNAVAILABLE, FALLBACK),
    ];
    let fixture = Fixture::new();
    let guard = FakeGuard::start().await;
    let action_id = ActionId::from_u128(0xA1);
    for (case, answer, when_required, when_optional) in cases {
        for (config, expected) in [
            (required(&guard.url()), when_required),
            (optional(&guard.url()), when_optional),
        ] {
            guard.reply(complete);
            guard.reply(answer);
            let broker = broker_for(&fixture, &config).await.unwrap();

            let outcome = evaluate(&fixture, &broker, action_id).await;

            assert_eq!(verdict(outcome), expected, "{case}");
            assert_eq!(
                broker.action_state(action_id) == Some(ActionState::Authorized),
                matches!(expected, GUARD_REF | FALLBACK),
                "{case}"
            );
            assert_eq!(guard.take_calls("/v1/evaluate").len(), 1, "{case}");
        }
    }
}

#[tokio::test]
async fn cldut_020_repli_inconnu_ou_configuration_incomplete_refuses() {
    let fixture = Fixture::new();
    let guard = FakeGuard::start().await;

    // Garde en panne et repli que le daemon n'a pas préautorisé.
    let unknown_fallback = GuardConfigRecord {
        fallback_policy_ref: Some(String::from("policy.local.autre.v1")),
        ..optional(&guard.url())
    };
    guard.reply(complete);
    guard.reply(down);
    let broker = broker_for(&fixture, &unknown_fallback).await.unwrap();
    let outcome = evaluate(&fixture, &broker, ActionId::from_u128(0xA2)).await;
    assert_eq!(verdict(outcome), LOCAL_POLICY);
    assert_eq!(guard.take_calls("/v1/evaluate").len(), 1);

    // Configurations refusées avant tout appel.
    let without_fallback = GuardConfigRecord {
        fallback_policy_ref: None,
        ..optional(&guard.url())
    };
    assert_eq!(
        broker_for(&fixture, &without_fallback).await.err(),
        Some(ActionBrokerError::InvalidArgument {
            reason: String::from("guard_optional exige fallback_policy_ref préautorisée"),
        })
    );
    for config in [required(&guard.url()), optional(&guard.url())] {
        let unknown_profile = GuardConfigRecord {
            guard_mapping_profile: String::from("unleash.guard_mapping.approval_v2"),
            ..config
        };
        assert_eq!(
            broker_for(&fixture, &unknown_profile).await.err(),
            Some(ActionBrokerError::GuardProtocolUnsupported {
                reason: String::from("profil de mapping AI-Guard inconnu ou non qualifié"),
            })
        );
    }
    assert_eq!(guard.call_count(), 0);
}

// --- Authentification du garde -------------------------------------------------------------

#[tokio::test]
async fn cldut_020_transport_non_authentifiable_refuse_sans_appel() {
    const UNSUPPORTED: &str = "Transport AI-Guard non supporté pour cet exécuteur";
    fn with_secret(config: &mut GuardConfigRecord) {
        config.secret_ref_id = Some(String::from(SECRET_REF_ID));
    }
    fn mutual_tls(config: &mut GuardConfigRecord) {
        config.endpoint = Some(String::from("https://garde.exemple.test"));
        config.transport = GuardTransport::HttpsMtls;
    }
    // (écart de configuration, coffre présent, motif)
    let cases: [(fn(&mut GuardConfigRecord), bool, &str); 8] = [
        (
            |config| config.endpoint = None,
            true,
            "Endpoint AI-Guard absent",
        ),
        (
            |config| config.endpoint = Some(String::from("  ")),
            true,
            "Endpoint AI-Guard absent",
        ),
        (
            |config| config.transport = GuardTransport::None,
            true,
            UNSUPPORTED,
        ),
        (
            |config| config.transport = GuardTransport::UnixSocket,
            true,
            UNSUPPORTED,
        ),
        (
            |config| config.transport = GuardTransport::HttpsMtls,
            true,
            "mTLS AI-Guard exige un endpoint https://",
        ),
        (
            with_secret,
            false,
            "Aucun coffre de secrets actif pour authentifier AI-Guard",
        ),
        (
            mutual_tls,
            true,
            "mTLS AI-Guard exige secret_ref_id portant l'identité TLS cliente",
        ),
        (
            |config| {
                mutual_tls(config);
                with_secret(config);
            },
            true,
            "mTLS AI-Guard exige une identité TLS cliente (certificat + clé) dans secret_ref_id",
        ),
    ];
    let fixture = Fixture::new();
    let guard = FakeGuard::start().await;
    let keyring: Arc<dyn KeyringPort> = Arc::new(fixture.secret("active", SECRET_MARK));
    let profile = GuardMappingProfile::NoneAccepted;
    for (change, has_keyring, reason) in cases {
        let mut config = required(&guard.url());
        change(&mut config);
        let keyring = has_keyring.then_some(&keyring);
        let error = build_http_guard_adapter(fixture.store(), keyring, true, &config, &profile)
            .await
            .err();
        assert_eq!(error, Some(unavailable(reason)));
    }
    assert_eq!(guard.call_count(), 0);
}

#[tokio::test]
async fn cldut_020_secret_indisponible_ou_revoque_jamais_utilise() {
    let fixture = Fixture::new();
    let resolve = async |keyring: LocalSecureKeyring| {
        let keyring: Arc<dyn KeyringPort> = Arc::new(keyring);
        resolve_guard_secret(fixture.store(), &keyring, SECRET_REF_ID)
            .await
            .err()
    };

    let absent = resolve(LocalSecureKeyring::new()).await;
    assert_eq!(
        absent,
        Some(unavailable("Référence secrète AI-Guard introuvable"))
    );
    for status in [
        "pending_import",
        "locked",
        "revoked_local",
        "revoked_remote",
    ] {
        assert_eq!(
            resolve(fixture.secret(status, SECRET_MARK)).await,
            Some(unavailable(
                "Référence secrète AI-Guard inactive ou révoquée"
            )),
            "{status}"
        );
    }
    let faults: [(&str, fn(&LocalSecureKeyring)); 4] = [
        ("verrouillé", LocalSecureKeyring::lock),
        ("hors service", |keyring| keyring.set_unavailable(true)),
        ("accès refusé", |keyring| keyring.deny_ref(&opaque_ref())),
        ("secret effacé", LocalSecureKeyring::clear),
    ];
    for (case, fault) in faults {
        let keyring = fixture.secret("active", SECRET_MARK);
        fault(&keyring);
        assert_eq!(
            resolve(keyring).await,
            Some(unavailable(
                "Secret d'authentification AI-Guard indisponible dans le coffre"
            )),
            "{case}"
        );
    }
    assert_eq!(resolve(fixture.secret("active", SECRET_MARK)).await, None);
}

#[tokio::test]
async fn cldut_020_trousseau_invalide_refuse_sans_divulguer_le_secret() {
    const FORMAT: &str = "Format du trousseau d'authentification AI-Guard invalide";
    const EMPTY: &str = "Trousseau d'authentification AI-Guard dépourvu de jeton, clé ou identité";
    const AMBIGUOUS: &str = "Trousseau mTLS AI-Guard ambigu (client_identity_pem et client_cert_pem/client_key_pem mutuellement exclusifs)";
    const INCOMPLETE: &str = "Trousseau mTLS AI-Guard incomplet (certificat ou clé privé manquant)";
    let fixture = Fixture::new();
    let cases = [
        (
            String::from(" \n"),
            "Secret d'authentification AI-Guard vide",
        ),
        (format!("{{\"bearer_token\": \"{SECRET_MARK}\""), FORMAT),
        (
            json!({"bearer_token": SECRET_MARK, "jeton": SECRET_MARK}).to_string(),
            FORMAT,
        ),
        (json!({}).to_string(), EMPTY),
        (
            json!({"bearer_token": " ", "hmac_key": "", "ca_cert_pem": SECRET_MARK}).to_string(),
            EMPTY,
        ),
        (
            json!({"client_identity_pem": SECRET_MARK, "client_cert_pem": SECRET_MARK}).to_string(),
            AMBIGUOUS,
        ),
        (
            json!({"client_identity_pem": SECRET_MARK, "client_key_pem": SECRET_MARK}).to_string(),
            AMBIGUOUS,
        ),
        (
            json!({"bearer_token": SECRET_MARK, "client_cert_pem": SECRET_MARK}).to_string(),
            INCOMPLETE,
        ),
        (
            json!({"client_cert_pem": "\n", "client_key_pem": SECRET_MARK}).to_string(),
            INCOMPLETE,
        ),
    ];
    for (secret, reason) in cases {
        let keyring: Arc<dyn KeyringPort> = Arc::new(fixture.secret("active", &secret));
        let error = resolve_guard_secret(fixture.store(), &keyring, SECRET_REF_ID)
            .await
            .err();
        // L'égalité exacte prouve aussi que l'erreur ne recopie aucun morceau du secret.
        assert_eq!(error, Some(unavailable(reason)));
    }
}

#[tokio::test]
async fn cldut_020_chaque_secret_du_trousseau_garde_son_role() {
    let fixture = Fixture::new();
    let resolve = async |secret: String| {
        let keyring: Arc<dyn KeyringPort> = Arc::new(fixture.secret("active", &secret));
        let resolved = resolve_guard_secret(fixture.store(), &keyring, SECRET_REF_ID)
            .await
            .unwrap();
        let text = |bytes: &[u8]| String::from_utf8(bytes.to_vec()).unwrap();
        [
            resolved.bearer_token.map(|s| s.expose_secret().to_owned()),
            resolved.hmac_key.map(|s| s.expose_secret().to_owned()),
            resolved.client_identity_pem.map(|pem| text(&pem)),
            resolved.tls_root_certs_pem.map(|pem| text(&pem)),
        ]
    };
    let some = |value: &str| Some(value.to_owned());

    assert_eq!(
        resolve(String::from("jeton")).await,
        [some("jeton"), None, None, None]
    );
    let bundle = json!({
        "bearer_token": "jeton",
        "hmac_key": "cle",
        "client_cert_pem": "certificat",
        "client_key_pem": "prive",
        "ca_cert_pem": "racine",
    });
    assert_eq!(
        resolve(bundle.to_string()).await,
        [
            some("jeton"),
            some("cle"),
            some("certificat\nprive\n"),
            some("racine")
        ]
    );
    // Un certificat accompagné de sa clé est une identité TLS, jamais un jeton envoyé en clair.
    let pem = ["CERTIFICATE", "PRIVATE KEY"]
        .map(|kind| format!("-----BEGIN {kind}-----\nfactice\n-----END {kind}-----\n"))
        .concat();
    assert_eq!(
        resolve(pem.clone()).await,
        [None, None, some(pem.trim()), None]
    );
}

#[tokio::test]
async fn cldut_020_cle_du_trousseau_exigee_sur_les_reponses_du_garde() {
    let fixture = Fixture::new();
    let guard = FakeGuard::start().await;
    let hmac_key = "cle-factice-".repeat(4);
    let bundle = json!({"bearer_token": SECRET_MARK, "hmac_key": hmac_key}).to_string();
    let keyring: Arc<dyn KeyringPort> = Arc::new(fixture.secret("active", &bundle));
    let profile = parse_mapping_profile(APPROVAL_V1_PROFILE_ID).unwrap();
    let signed_with = |key: String| {
        move |_: &Value| {
            let mut message: WireCapabilitiesResponse =
                serde_json::from_value(capabilities()).unwrap();
            message.sign_hmac(key.as_bytes()).unwrap();
            ok(&serde_json::to_value(message).unwrap())
        }
    };
    for config in [required(&guard.url()), optional(&guard.url())] {
        let config = GuardConfigRecord {
            secret_ref_id: Some(String::from(SECRET_REF_ID)),
            ..config
        };
        let negotiate = async || {
            build_guard_port(fixture.store(), Some(&keyring), true, &config, &profile)
                .await
                .map(|(_, capabilities)| capabilities.is_some())
                .map_err(refusal)
        };

        guard.reply(complete);
        assert_eq!(negotiate().await, Err(String::from(UNAUTHORIZED)));
        guard.reply(signed_with("autre-cle-".repeat(5)));
        assert_eq!(negotiate().await, Err(String::from(UNAUTHORIZED)));
        guard.reply(signed_with(hmac_key.clone()));
        assert_eq!(negotiate().await, Ok(true));

        let expected = format!("authorization: bearer {SECRET_MARK}");
        let calls = guard.take_calls("/v1/capabilities");
        assert_eq!(calls.len(), 3);
        for call in calls {
            assert!(call.headers.to_ascii_lowercase().contains(&expected));
        }
    }
}

#[test]
fn cldut_020_fichier_mtls_epingle_borne_et_regulier() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("tls.key");
    let read = |path: &Path| {
        read_bounded_guard_pem(path, "tls.key")
            .map(|bytes| bytes.len())
            .map_err(|error| error.to_string())
    };
    let refused = |reason: &str| Err(unavailable(reason).to_string());

    assert_eq!(read(&path), refused("Fichier tls.key AI-Guard introuvable"));
    let out_of_bounds = refused("Fichier tls.key AI-Guard invalide ou hors taille");
    assert_eq!(read(dir.path()), out_of_bounds);
    for (size, expected) in [
        (0, out_of_bounds.clone()),
        (1, Ok(1)),
        (MAX_GUARD_MTLS_FILE_BYTES, Ok(MAX_GUARD_MTLS_FILE_BYTES)),
        (MAX_GUARD_MTLS_FILE_BYTES + 1, out_of_bounds),
    ] {
        std::fs::write(&path, vec![b'a'; size]).unwrap();
        assert_eq!(read(&path), expected, "{size} octets");
    }
    assert_eq!(
        read(&dir.path().join(".claude/tls.key")),
        refused("Chemin tls.key AI-Guard interdit")
    );
}

// --- Approbation humaine enregistrée -------------------------------------------------------

/// Lignes qu'une approbation humaine laisse dans le magasin après sa Phase 1.
struct Approval {
    action_id: ActionId,
    action_state: &'static str,
    authorization_ref: Option<String>,
    decision: &'static str,
    scope: ApprovalScopeId,
    reason: String,
    receipt_id: ReceiptId,
    receipt_state: &'static str,
    command_type: &'static str,
    evaluation_id: AuthorizationEvaluationId,
    evaluation_state: &'static str,
    phase: Value,
}

impl Approval {
    fn new(action: u128) -> Self {
        let action_id = ActionId::from_u128(action);
        let scope = ApprovalScopeId::from_u128(action);
        let outcome = BrokerAuthorizationOutcome::ApprovalRequired {
            action_id,
            approval_scope: scope,
            decision_ref: String::from(PHASE_1_REF),
            approval_digest: Some(Sha256Digest::from_bytes(b"demande approuvee")),
            expires_at_ms: Some(TimestampMs::new(NOW_MS + 1)),
            revision: Revision::new(2),
        };
        Self {
            action_id,
            action_state: "authorized",
            authorization_ref: Some(resolution_id(action_id)),
            decision: "approve",
            scope,
            reason: String::from("Relu avec le demandeur"),
            receipt_id: ReceiptId::from_u128(action),
            receipt_state: "completed",
            command_type: "ResolveActionApproval",
            evaluation_id: AuthorizationEvaluationId::from_u128(action),
            evaluation_state: "approval_required",
            phase: json!({"phase": {"outcome": outcome}}),
        }
    }

    fn insert(&self, conn: &rusqlite::Connection) {
        let action_id = self.action_id.to_string();
        let digest = Sha256Digest::from_bytes(b"contenu").to_string();
        conn.execute(
            "INSERT INTO actions (action_id, origin_kind, control_principal_id, action_type,
             payload_hash, authorization_ref, policy_revision, authority_generation,
             daemon_epoch, fence, state, reconcile_strategy, revision, created_at_ms)
             VALUES (?1, 'control_plane', 'humain', 'backup.create', ?2, ?3, 0, 'generation', 0,
             0, ?4, 'local_compare_and_set', 3, 1)",
            rusqlite::params![action_id, digest, self.authorization_ref, self.action_state],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO approval_resolutions (resolution_id, action_id, approval_scope,
             payload_digest, decision, reason, decided_by_actor, decider_kind,
             action_revision_before, action_revision_after, command_receipt_id, created_at_ms)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'uid:502', 'human_operator', 2, 3, ?7, 1)",
            rusqlite::params![
                resolution_id(self.action_id),
                action_id,
                self.scope.to_string(),
                digest,
                self.decision,
                self.reason,
                self.receipt_id.to_string()
            ],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO command_receipts (actor_id, command_id, authority_generation, receipt_id,
             request_id, command_type, command_digest, aggregate_id, state, response_state,
             response_json, response_retained_until_ms, committed_at_ms)
             VALUES ('uid:502', ?1, 'generation', ?2, 'requete', ?3, ?4, ?1, ?5, 'full', '{}', 1, 1)",
            rusqlite::params![
                action_id,
                self.receipt_id.to_string(),
                self.command_type,
                digest,
                self.receipt_state
            ],
        )
        .unwrap();
        self.insert_evaluation(conn, 1, None);
    }

    fn insert_evaluation(
        &self,
        conn: &rusqlite::Connection,
        ordinal: u32,
        previous: Option<AuthorizationEvaluationId>,
    ) {
        conn.execute(
            "INSERT INTO broker_evaluations (evaluation_id, action_id, previous_evaluation_id,
             ordinal, policy_snapshot_json, policy_snapshot_hash, state)
             VALUES (?1, ?2, ?3, ?4, '{}', 'politique', ?5)",
            rusqlite::params![
                self.evaluation_id.to_string(),
                self.action_id.to_string(),
                previous.map(|id| id.to_string()),
                ordinal,
                self.evaluation_state
            ],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO broker_phase_records (action_id, evaluation_id, phase_key, phase_json,
             phase_digest, action_revision, event_id, event_sequence)
             VALUES (?1, ?2, 'authorization', ?3, 'empreinte', 2, 'evenement', 1)",
            rusqlite::params![
                self.action_id.to_string(),
                self.evaluation_id.to_string(),
                self.phase.to_string()
            ],
        )
        .unwrap();
    }

    fn correlation(&self) -> ApprovedActionCorrelation {
        ApprovedActionCorrelation {
            evaluation: self.evaluation_id,
            previous_evaluation: None,
            resolution_id: resolution_id(self.action_id),
        }
    }
}

fn resolution_id(action_id: ActionId) -> String {
    format!("resolution-{action_id}")
}

/// Sauvegarde préparée pour `action_id`, en attente de l'approbation.
fn insert_backup(conn: &rusqlite::Connection, action_id: ActionId, state: &str) {
    conn.execute(
        "INSERT INTO backup_requests (backup_id, receipt_id, action_id, actor_id, principal_id,
         authority_generation, daemon_epoch, scope_revision, policy_revision, destination_path,
         payload_digest, state, revision, created_at_ms)
         VALUES (?1, ?2, ?3, 'uid:501', 'humain', 'generation', 0, 0, 0, '/b.tar', 'contenu', ?4,
         2, 1)",
        rusqlite::params![
            BackupId::from_u128(action_id.as_uuid().as_u128()).to_string(),
            format!("preparation-{action_id}"),
            action_id.to_string(),
            state
        ],
    )
    .unwrap();
}

/// Nature et corrélation de l'exécution qu'une approbation relance.
fn target(conn: &rusqlite::Connection, action_id: ActionId) -> Option<(&'static str, String)> {
    let (kind, id, correlation) = match lookup_approved_target_conn(conn, action_id).unwrap()? {
        ApprovedActionTarget::Terminal {
            terminal_id,
            correlation,
        } => ("terminal", terminal_id.to_string(), correlation),
        ApprovedActionTarget::TerminalRenewal {
            action_id,
            correlation,
        } => ("renouvellement", action_id.to_string(), correlation),
        ApprovedActionTarget::Backup {
            backup_id,
            correlation,
        } => ("sauvegarde", backup_id.to_string(), correlation),
    };
    assert_eq!(correlation.resolution_id, resolution_id(action_id));
    Some((kind, id))
}

#[test]
fn cldut_020_approbation_rechargee_avec_ses_valeurs_exactes() {
    let fixture = Fixture::new();
    let conn = fixture.sql();
    let first = Approval::new(0xB1);
    first.insert(&conn);
    // Une seconde évaluation, plus récente, remplace la première.
    let latest = Approval {
        evaluation_id: AuthorizationEvaluationId::from_u128(0xB2),
        ..Approval::new(0xB1)
    };
    latest.insert_evaluation(&conn, 2, Some(first.evaluation_id));

    let loaded = load_approved_phase2_inputs_conn(&conn, first.action_id)
        .unwrap()
        .unwrap();

    assert_eq!(
        loaded.phase1_evaluation,
        AuthorizationEvaluation {
            evaluation_id: latest.evaluation_id,
            previous_evaluation_id: Some(first.evaluation_id),
        }
    );
    assert_eq!(loaded.phase1_decision_ref.as_str(), PHASE_1_REF);
    assert_eq!(
        loaded.phase1_approval_digest,
        Some(Sha256Digest::from_bytes(b"demande approuvee"))
    );
    assert_eq!(
        loaded.phase1_expires_at_ms,
        Some(TimestampMs::new(NOW_MS + 1))
    );
    assert_eq!(loaded.approval_scope, first.scope);
    assert_eq!(loaded.decided_by_actor.as_str(), "uid:502");
    assert_eq!(loaded.decision_receipt_id, first.receipt_id);
    assert_eq!(
        loaded.decision_command_digest,
        Sha256Digest::from_bytes(b"contenu")
    );
    assert_eq!(loaded.reason, "Relu avec le demandeur");
}

// `REQ-SEC-007` : l'autorisation est revalidée juste avant l'engagement.
#[test]
fn cldut_020_approbation_non_acquise_ne_relance_rien() {
    let fixture = Fixture::new();
    let conn = fixture.sql();
    let cases: [(&str, fn(&mut Approval)); 9] = [
        ("refus humain", |row| row.decision = "deny"),
        ("approbation encore attendue", |row| {
            row.action_state = "approval_required";
            row.authorization_ref = None;
        }),
        ("action refusée", |row| row.action_state = "denied"),
        ("action déjà partie", |row| {
            row.action_state = "dispatching"
        }),
        ("action annulée", |row| row.action_state = "cancelled"),
        ("autorisée par une autre décision", |row| {
            row.authorization_ref = Some(String::from("resolution-autre"));
        }),
        ("décision sans référence", |row| {
            row.authorization_ref = None;
        }),
        ("reçu d'une autre commande", |row| {
            row.command_type = "CancelAction";
        }),
        ("commande rejetée", |row| row.receipt_state = "rejected"),
    ];
    for (action, (case, change)) in (0xC0_u128..).zip(cases) {
        let mut approval = Approval::new(action);
        change(&mut approval);
        approval.insert(&conn);
        insert_backup(&conn, approval.action_id, "claimed");
        let loaded = load_approved_phase2_inputs_conn(&conn, approval.action_id).unwrap();
        assert!(loaded.is_none(), "{case}");
        assert_eq!(target(&conn, approval.action_id), None, "{case}");
    }
    // Sans évaluation en attente d'approbation, il n'existe pas de Phase 1 à confirmer.
    let decided = Approval {
        evaluation_state: "authorized",
        ..Approval::new(0xCF)
    };
    decided.insert(&conn);
    let loaded = load_approved_phase2_inputs_conn(&conn, decided.action_id).unwrap();
    assert!(loaded.is_none());
}

#[test]
fn cldut_020_phase_1_alteree_refusee() {
    let fixture = Fixture::new();
    let conn = fixture.sql();
    let cases: [(&str, Value, &str); 6] = [
        (
            "outcome",
            json!("authorized"),
            "enregistrement Phase 1 n'est pas en approval_required",
        ),
        (
            "approval_scope",
            Value::Null,
            "approval_scope Phase 1 absent",
        ),
        (
            "approval_scope",
            json!(ApprovalScopeId::from_u128(0xFFFF).to_string()),
            "approval_scope Phase 1 discordant avec approval_resolutions",
        ),
        ("decision_ref", Value::Null, "decision_ref Phase 1 absent"),
        (
            "decision_ref",
            json!(" "),
            "GuardDecisionRef ne peut pas être vide",
        ),
        (
            "approval_digest",
            json!("sha256:abc"),
            "approval_digest Phase 1 invalide",
        ),
    ];
    for (action, (field, value, expected)) in (0xD0_u128..).zip(cases) {
        let mut approval = Approval::new(action);
        approval.phase["phase"]["outcome"][field] = value;
        approval.insert(&conn);
        let error = load_approved_phase2_inputs_conn(&conn, approval.action_id)
            .err()
            .unwrap();
        let StoreError::InvalidArgument { message, .. } = error else {
            panic!("{field} : {error:?}");
        };
        assert!(message.contains(expected), "{field} : {message}");
    }
}

#[test]
fn cldut_020_approbation_relance_seulement_la_preparation_non_partie() {
    let fixture = Fixture::new();
    let conn = fixture.sql();
    let approve = |action: u128| {
        let approval = Approval::new(action);
        approval.insert(&conn);
        approval.action_id
    };

    let terminal = approve(0xE1);
    conn.execute(
        "INSERT INTO terminal_allocations (terminal_id, receipt_id, action_id, process_id,
         process_run_uuid, principal_id, mission_id, project_id, purpose_key, lease_id,
         preparation_digest, context_digest, context_json, state, revision)
         VALUES (?1, 'r', ?2, 'p', 'u', 'humain', 'm', 'pr', 'but', 'bail', 'd', 'c', '{}',
         'allocated', 1)",
        [
            TerminalId::from_u128(0x71).to_string(),
            terminal.to_string(),
        ],
    )
    .unwrap();
    let expected = TerminalId::from_u128(0x71).to_string();
    assert_eq!(target(&conn, terminal), Some(("terminal", expected)));

    let claimed = approve(0xE2);
    insert_backup(&conn, claimed, "claimed");
    let expected = BackupId::from_u128(0xE2).to_string();
    assert_eq!(target(&conn, claimed), Some(("sauvegarde", expected)));

    for (action, state) in [(0xE3, "reserved"), (0xE4, "blocked")] {
        let action_id = approve(action);
        insert_backup(&conn, action_id, state);
        assert_eq!(target(&conn, action_id), None, "{state}");
    }
    assert_eq!(target(&conn, approve(0xE5)), None, "aucune préparation");
}

// --- Phase 2 : confirmation de l'approbation auprès d'AI-Guard -------------------------------

/// Fait confirmer `approval` par le garde configuré, puis rend la décision et l'état de l'action.
async fn confirm(
    fixture: &Fixture,
    config: &GuardConfigRecord,
    approval: &Approval,
) -> (
    Result<AuthorizationDecision, ActionBrokerError>,
    Option<ActionState>,
) {
    let state = fixture.daemon(no_keyring());
    let broker = broker_for(fixture, config).await.unwrap();
    let outcome = authorize_human_approved_action(
        &state,
        &broker,
        &authority(&fixture.root),
        backup_intent(&fixture.root, approval.action_id),
        &approval.correlation(),
        Some(config),
    )
    .await;
    (outcome, broker.action_state(approval.action_id))
}

// `.claude/specs/ai-guard.md` : décision humaine « sur l'approval_scope et le digest exacts ».
#[tokio::test]
async fn cldut_020_phase_2_transmet_la_decision_humaine_enregistree() {
    let fixture = Fixture::new();
    let guard = FakeGuard::start().await;
    let approval = Approval::new(0xF1);
    approval.insert(&fixture.sql());
    guard.reply(complete);
    guard.reply(allow);

    let (outcome, state) = confirm(&fixture, &required(&guard.url()), &approval).await;

    let decision = outcome.unwrap();
    let intent = backup_intent(&fixture.root, approval.action_id);
    assert_eq!(decision.decision_ref.as_str(), GUARD_REF);
    assert_eq!(decision.action_id, approval.action_id);
    assert_eq!(decision.payload_digest, intent.payload_digest);
    assert_eq!(decision.fallback_policy_ref, None);
    assert_ne!(decision.evaluation_id, approval.evaluation_id);
    assert_eq!(state, Some(ActionState::Authorized));

    let calls = guard.take_calls("/v1/evaluate");
    assert_eq!(calls.len(), 1);
    let sent = &calls.first().unwrap().body;
    assert_eq!(
        sent["approval_resolution"],
        json!({
            "approval_id": approval.receipt_id.to_string(),
            "previous_evaluation_id": PHASE_1_REF,
            "decision": "approved",
            "actor_id": "uid:502",
            "decided_at_ms": NOW_MS,
            "note": "Relu avec le demandeur",
            "approval_digest": Sha256Digest::from_bytes(b"demande approuvee").to_string(),
        })
    );
    assert_eq!(sent["action_id"], json!(approval.action_id.to_string()));
    assert_eq!(sent["verb"], json!("backup.create"));
    assert_eq!(
        sent["resources"],
        json!([format!("path:{}", fixture.root.join("b.tar").display())])
    );
    assert_eq!(
        sent["intent_digest"],
        json!(intent.payload_digest.to_string())
    );
}

#[tokio::test]
async fn cldut_020_phase_2_non_confirmee_n_autorise_jamais_meme_en_optionnel() {
    let cases: [(&str, Answer, &str); 8] = [
        ("refus", deny, GUARD_REASON),
        ("jeton refusé", unauthorized, UNAUTHORIZED),
        ("conflit", conflict, CONFLICT),
        ("illisible", unreadable, UNAVAILABLE),
        ("autre évaluation", misplaced_allow, UNAVAILABLE),
        ("accord expiré", expired_allow, UNAVAILABLE),
        ("en panne", down, UNAVAILABLE),
        ("connexion coupée", cut, UNAVAILABLE),
    ];
    let fixture = Fixture::new();
    let guard = FakeGuard::start().await;
    let mut action = 0x100;
    for (case, answer, expected) in cases {
        for config in [required(&guard.url()), optional(&guard.url())] {
            action += 1;
            let approval = Approval::new(action);
            approval.insert(&fixture.sql());
            guard.reply(complete);
            guard.reply(answer);

            let (outcome, state) = confirm(&fixture, &config, &approval).await;

            assert_eq!(verdict(outcome), expected, "{case}");
            assert_ne!(state, Some(ActionState::Authorized), "{case}");
            assert_eq!(guard.take_calls("/v1/evaluate").len(), 1, "{case}");
        }
    }
}

#[tokio::test]
async fn cldut_020_approbation_perimee_ou_sans_trace_jamais_confirmee() {
    let fixture = Fixture::new();
    let guard = FakeGuard::start().await;
    let config = required(&guard.url());

    let mut expired = Approval::new(0x201);
    expired.phase["phase"]["outcome"]["expires_at_ms"] = json!(NOW_MS);
    expired.insert(&fixture.sql());
    let mut altered = Approval::new(0x202);
    altered.phase["phase"]["outcome"]["approval_scope"] =
        json!(ApprovalScopeId::from_u128(0xFFFF).to_string());
    altered.insert(&fixture.sql());
    let missing = Approval::new(0x203);

    for (approval, expected) in [
        (&expired, "Échéance d'approbation AI-Guard dépassée"),
        (
            &altered,
            "approval_scope Phase 1 discordant avec approval_resolutions",
        ),
        (
            &missing,
            "Corrélation Phase 1/approbation introuvable pour résolution Phase 2",
        ),
    ] {
        guard.reply(complete);
        let (outcome, state) = confirm(&fixture, &config, approval).await;
        let error = outcome.unwrap_err().to_string();
        assert!(error.contains(expected), "{error}");
        assert_ne!(state, Some(ActionState::Authorized), "{expected}");
        assert_eq!(guard.take_calls("/v1/evaluate").len(), 0, "{expected}");
    }
}

#[tokio::test]
async fn cldut_020_broker_seul_reprend_l_approbation_locale_sans_reseau() {
    let fixture = Fixture::new();
    let guard = FakeGuard::start().await;
    let config = GuardConfigRecord {
        guard_mode: GuardPolicyMode::BrokerOnly,
        ..required(&guard.url())
    };
    let approval = Approval::new(0x301);

    let (outcome, _) = confirm(&fixture, &config, &approval).await;
    let decision = outcome.unwrap();
    assert_eq!(
        decision.decision_ref.as_str(),
        format!("approval:{}", resolution_id(approval.action_id))
    );
    assert_eq!(decision.evaluation_id, approval.evaluation_id);
    assert_eq!(guard.call_count(), 0);
}

// --- Santé affichée ------------------------------------------------------------------------

/// Configuration qui prétend encore être saine et négociée.
fn stale(config: GuardConfigRecord) -> GuardConfigRecord {
    GuardConfigRecord {
        health_status: StoreGuardHealthStatus::Healthy,
        negotiated_version: Some(String::from("ancienne")),
        capabilities: vec![String::from("ancienne")],
        last_health_check_ms: Some(TimestampMs::new(1)),
        ..config
    }
}

fn health(state: &str) -> Reply {
    ok(&json!({
        "schema_version": "unleash.guard.v1",
        "status": state,
        "contract_version": "unleash.guard.v1",
        "policy_version": "12",
        "checked_at_ms": PROBED_MS,
    }))
}

#[tokio::test]
async fn cldut_020_sante_du_garde_affichee_seulement_si_prouvee() {
    use StoreGuardHealthStatus::{Degraded, Healthy, Unavailable};
    let healthy: Answer = |_| health("healthy");
    let degraded: Answer = |_| health("degraded");
    let declared_down: Answer = |_| health("unavailable");
    let unknown: Answer = |_| health("ok");
    // (cas, réponses prévues, état affiché, date de la preuve)
    let cases: [(&str, &[Answer], StoreGuardHealthStatus, i64); 7] = [
        ("sain", &[healthy, complete], Healthy, PROBED_MS),
        ("dégradé", &[degraded, complete], Degraded, PROBED_MS),
        ("sans négociation", &[healthy, down], Unavailable, PROBED_MS),
        ("panne déclarée", &[declared_down], Unavailable, PROBED_MS),
        ("état inconnu", &[unknown], Unavailable, NOW_MS),
        ("sonde refusée", &[unauthorized], Unavailable, NOW_MS),
        ("injoignable", &[cut], Unavailable, NOW_MS),
    ];
    let fixture = Fixture::new();
    let guard = FakeGuard::start().await;
    let state = fixture.daemon(no_keyring());
    for (case, answers, expected, checked_at) in cases {
        for answer in answers {
            guard.reply(*answer);
        }
        let mut config = stale(required(&guard.url()));

        inspect_live_guard_health(&state, &mut config).await;

        let (version, displayed): (_, &[&str]) = if matches!(expected, Healthy | Degraded) {
            (
                Some(GUARD_PORT_PROTOCOL_VERSION),
                &[
                    "evaluate_action",
                    "mapping_profile:unleash.guard_mapping.approval_v1",
                    "require_approval",
                ],
            )
        } else {
            (None, &[])
        };
        assert_eq!(config.health_status, expected, "{case}");
        assert_eq!(config.negotiated_version.as_deref(), version, "{case}");
        assert_eq!(config.capabilities, displayed, "{case}");
        let checked_at = Some(TimestampMs::new(checked_at));
        assert_eq!(config.last_health_check_ms, checked_at, "{case}");
        assert_eq!(guard.call_count(), answers.len(), "{case}");
        guard.take_calls("");
    }
}

#[tokio::test]
async fn cldut_020_sante_jamais_reprise_d_une_ancienne_sonde() {
    use StoreGuardHealthStatus::{Unavailable, Unknown};
    let fixture = Fixture::new();
    let guard = FakeGuard::start().await;
    let state = fixture.daemon(no_keyring());
    let base = stale(required(&guard.url()));
    let cases = [
        (
            GuardConfigRecord {
                guard_mode: GuardPolicyMode::BrokerOnly,
                ..base.clone()
            },
            Unknown,
            "unverified",
        ),
        (
            GuardConfigRecord {
                guard_mapping_profile: String::from("autre"),
                ..base.clone()
            },
            Unavailable,
            "autre",
        ),
        (
            GuardConfigRecord {
                secret_ref_id: Some(String::from("secret-absent")),
                ..base
            },
            Unavailable,
            APPROVAL_V1_PROFILE_ID,
        ),
    ];
    for (mut config, expected, profile) in cases {
        inspect_live_guard_health(&state, &mut config).await;
        assert_eq!(config.health_status, expected, "{profile}");
        assert_eq!(config.guard_mapping_profile, profile);
        assert_eq!(config.negotiated_version, None, "{profile}");
        assert!(config.capabilities.is_empty(), "{profile}");
        assert_eq!(config.last_health_check_ms, None, "{profile}");
    }
    assert_eq!(guard.call_count(), 0);
}
