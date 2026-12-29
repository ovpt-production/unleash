// SPDX-License-Identifier: Apache-2.0
//! M314 Security Audit — Permanent defensive tests for `unleash-action-broker`.
//!
//! Covers:
//! - H01 (Axe 1): NUL-byte path validation bypass in `validate_path_within_roots`.
//! - H07 (Axe 5): Concurrent stale `resume_subject` TOCTOU overwriting active suspension in shared journal.
//! - H10 (Axe 2 — PROTEGE_TEST_AJOUTE): Prompt-injection untrusted provenance & deterministic action-binding.
//! - H12 (Axe 5 — PROTEGE_TEST_AJOUTE): Cross-broker in-flight revocation & expired/mutated approval anti-reuse.
//! - H15 (Axes 7 & 8 — PROTEGE_TEST_AJOUTE): `GuardRequired` fail-closed on upstream unavailable + multiline canary redaction.

#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    clippy::too_many_lines,
    clippy::doc_markdown
)]

use std::collections::BTreeSet;
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use secrecy::SecretString;
use tokio::sync::Notify;
use unleash_action_broker::{
    ActionBroker, ActionBrokerError, ActionIntent, ActionProvenance, ActionState, ActionSubject,
    ApprovalDecision, AuthorityLayer, AuthorizationOutcome, BoxFuture, BrokerConfig,
    BrokerJournalEntry, BrokerJournalError, BrokerJournalPort, CallerIdentity,
    ConfigureGuardCommand, EffectsClass, ExternalSourceKind, GuardMappingProfile, GuardMode,
    InMemoryBrokerJournal, IsolationMode, IsolationRequirements, LocalAuthorityFallbackPolicy,
    NormalizedResourceRef, REDACTED_MARKER, ResolveActionApprovalCommand, ResumeSubjectCommand,
    RevokeSubjectCommand, ScopeKind, SharedGovernanceSnapshot, SharedSubjectGovernanceStatus,
    StrictNoneAcceptedObligationChecker, SuspendSubjectCommand, TrustLevel, TypedSubjectRef,
    compute_effective_authority, redact_canaries, validate_path_within_roots,
};
use unleash_domain::{
    ActorId, AgentId, ApprovalScopeId, AuthorityGeneration, DaemonEpoch, DataLocality, Fence,
    IdGeneratorPort, LineageFence, ModelPolicy, ProjectId, ReceiptId, ReconcileStrategy, Revision,
    Sha256Digest, TimestampMs,
};
use unleash_protocol::{ErrorCode, ReasonCode};
use unleash_testkit::{
    BrokerExecutionSpy, DeterministicGuardDouble, DeterministicIdGenerator, ManualClock,
    ManualClockTimer, ScriptedGuardOutcome, SecretResolutionSpy, TestIsolationProbe,
    local_test_dir,
};

fn m314_fence() -> LineageFence {
    LineageFence::new(
        AuthorityGeneration::from_u128(314),
        DaemonEpoch::INITIAL,
        Fence::new(1),
    )
}

fn m314_write_authority(
    project_id: ProjectId,
    root: PathBuf,
) -> unleash_action_broker::EffectiveAuthority {
    compute_effective_authority(
        Some(project_id),
        Revision::INITIAL,
        Revision::new(1),
        &[AuthorityLayer {
            layer_name: String::from("m314_project"),
            allowed_effects: Some(BTreeSet::from([EffectsClass::LocalWrite])),
            denied_effects: BTreeSet::new(),
            allowed_verbs: Some(BTreeSet::from([String::from("fs.write")])),
            denied_verbs: BTreeSet::new(),
            allowed_roots: Some(vec![root]),
            allowed_network_hosts: None,
            allowed_secret_refs: Some(BTreeSet::new()),
            model_policy: ModelPolicy::Forbidden,
            data_locality: DataLocality::LocalOnly,
            isolation_mode: IsolationMode::Standard,
            require_action_isolation: false,
            max_scope_kind: ScopeKind::Project,
            allow_delegation: false,
            allow_cross_repository: false,
        }],
    )
}

fn make_agent_write_intent(
    ids: &DeterministicIdGenerator,
    clock: &ManualClock,
    project_id: ProjectId,
    authority: &unleash_action_broker::EffectiveAuthority,
    root: &std::path::Path,
    agent_u128: u128,
    tag: &str,
) -> ActionIntent {
    let payload = serde_json::json!({ "file": "target.txt", "tag": tag });
    ActionIntent {
        action_id: ids.new_action_id(),
        subject: ActionSubject::new_invocation(
            ActorId::new(format!("actor-{agent_u128}")).unwrap(),
            format!("m314:{tag}"),
            unleash_domain::InvocationId::from_u128(agent_u128 + 1000),
            unleash_domain::AttemptId::from_u128(agent_u128 + 2000),
            Some(AgentId::from_u128(agent_u128)),
            None,
            None,
        )
        .unwrap(),
        project_id: Some(project_id),
        verb: String::from("fs.write"),
        resource_refs: vec![NormalizedResourceRef::Path(root.join("target.txt"))],
        payload_digest: ActionIntent::compute_payload_digest(&payload).unwrap(),
        reconcile_strategy: ReconcileStrategy::LocalCompareAndSet,
        effects_class: EffectsClass::LocalWrite,
        scope_revision: Revision::new(1),
        policy_revision: Revision::INITIAL,
        lineage_fence: m314_fence(),
        action_deadline: TimestampMs::new(clock.utc_ms() + 600_000),
        isolation_requirements: IsolationRequirements::from_authority(authority),
        secret_refs: Vec::new(),
        provenance: ActionProvenance::EngineInternal,
    }
}

/// H01 [Axe 1]: Embedded NUL bytes in candidate or root paths MUST be rejected as ScopeDenied
/// rather than bypassing canonicalize/exists fallback walks.
#[test]
fn m314_h01_validate_path_within_roots_rejects_embedded_nul_bytes() {
    let dir = local_test_dir("m314-h01-nul-path").unwrap();
    let root = dir.path().to_path_buf();

    // Candidate with embedded NUL byte after a valid filename inside allowed root (no `..`).
    let nul_candidate = PathBuf::from(format!("{}/ok.txt\0evil", root.display()));
    let err = validate_path_within_roots(&nul_candidate, std::slice::from_ref(&root)).unwrap_err();
    assert!(
        matches!(err, ActionBrokerError::ScopeDenied { .. }),
        "H01: candidate path with embedded NUL byte MUST be rejected with ScopeDenied, got {err:?}"
    );

    // Candidate with NUL byte inside intermediate directory segment.
    let nested_nul = PathBuf::from(format!("{}/sub\0dir/file.txt", root.display()));
    assert!(
        matches!(
            validate_path_within_roots(&nested_nul, std::slice::from_ref(&root)),
            Err(ActionBrokerError::ScopeDenied { .. })
        ),
        "H01: nested NUL segment MUST be rejected with ScopeDenied"
    );

    // Root itself containing a NUL byte MUST also fail closed.
    let nul_root = PathBuf::from(format!("{}\0/evil", root.display()));
    assert!(
        matches!(
            validate_path_within_roots(&root.join("ok.txt"), &[nul_root]),
            Err(ActionBrokerError::ScopeDenied { .. })
        ),
        "H01: root with embedded NUL byte MUST be rejected with ScopeDenied"
    );

    // Legitimate non-existent file inside root continues to pass.
    assert!(
        validate_path_within_roots(&root.join("legit-new.txt"), &[root]).is_ok(),
        "legitimate non-existent path within allowed root MUST remain accepted"
    );
}

struct BlockingFirstActiveJournal {
    inner: Arc<InMemoryBrokerJournal>,
    armed: AtomicBool,
    first_active_entered: Arc<Notify>,
    release_first_active: Arc<Notify>,
}

impl BlockingFirstActiveJournal {
    fn new(inner: Arc<InMemoryBrokerJournal>) -> Self {
        Self {
            inner,
            armed: AtomicBool::new(true),
            first_active_entered: Arc::new(Notify::new()),
            release_first_active: Arc::new(Notify::new()),
        }
    }
}

impl BrokerJournalPort for BlockingFirstActiveJournal {
    fn revocation_epoch(&self) -> BoxFuture<'_, Result<u64, BrokerJournalError>> {
        self.inner.revocation_epoch()
    }

    fn read_governance_state<'a>(
        &'a self,
        subject_keys: &'a [String],
        project_id: Option<ProjectId>,
    ) -> BoxFuture<'a, Result<SharedGovernanceSnapshot, BrokerJournalError>> {
        self.inner.read_governance_state(subject_keys, project_id)
    }

    fn record_subject_governance<'a>(
        &'a self,
        actor_id: &'a str,
        subject_key: &'a str,
        project_id: Option<ProjectId>,
        status: SharedSubjectGovernanceStatus,
    ) -> BoxFuture<'a, Result<(), BrokerJournalError>> {
        let should_pause = matches!(status, SharedSubjectGovernanceStatus::Active)
            && self
                .armed
                .compare_exchange(true, false, Ordering::SeqCst, Ordering::SeqCst)
                .is_ok();
        let entered = Arc::clone(&self.first_active_entered);
        let release = Arc::clone(&self.release_first_active);
        let inner = Arc::clone(&self.inner);
        Box::pin(async move {
            if should_pause {
                entered.notify_one();
                release.notified().await;
            }
            inner
                .record_subject_governance(actor_id, subject_key, project_id, status)
                .await
        })
    }

    fn bump_governance_epoch_sync(&self) {
        self.inner.bump_governance_epoch_sync();
    }

    fn append<'a>(
        &'a self,
        entry: &'a BrokerJournalEntry,
    ) -> BoxFuture<'a, Result<(), BrokerJournalError>> {
        self.inner.append(entry)
    }
}

/// H07 [Axe 5]: A concurrent stale `resume_subject` racing against `resume + suspend` MUST NOT
/// overwrite the active suspension in the shared journal and let a peer broker authorize actions.
#[tokio::test]
async fn m314_h07_concurrent_stale_resume_must_not_overwrite_shared_journal_suspension() {
    let clock = Arc::new(ManualClock::new(1_767_225_600_000));
    let ids = Arc::new(DeterministicIdGenerator::new(31_407));
    let dir = local_test_dir("m314-h07-gov-race").unwrap();
    let root = dir.path().to_path_buf();
    let project_id = ProjectId::from_u128(31_407);
    let authority = m314_write_authority(project_id, root.clone());
    let admin = CallerIdentity::admin(ActorId::new("uid:501").unwrap());

    let shared_inner = Arc::new(InMemoryBrokerJournal::new());
    let blocking_journal = Arc::new(BlockingFirstActiveJournal::new(Arc::clone(&shared_inner)));

    let make_broker = |journal: Arc<dyn BrokerJournalPort>| -> Arc<ActionBroker> {
        let timer = Arc::new(ManualClockTimer::new(clock.as_ref().clone()));
        let mut cfg = BrokerConfig::for_test(m314_fence());
        cfg.cache_ttl = Duration::from_secs(60);
        Arc::new(ActionBroker::new(
            clock.clone(),
            clock.clone(),
            timer,
            ids.clone(),
            Arc::new(TestIsolationProbe::standard_available()),
            Arc::new(StrictNoneAcceptedObligationChecker),
            Arc::new(LocalAuthorityFallbackPolicy::default()),
            cfg,
            journal,
        ))
    };

    let broker_a = make_broker(blocking_journal.clone());
    let broker_b = make_broker(shared_inner.clone());
    let agent = AgentId::from_u128(707);

    // 1. Suspend subject initially (rev 0 -> 1).
    let s1 = broker_a
        .suspend_subject(
            &admin,
            SuspendSubjectCommand {
                subject: TypedSubjectRef::Agent(agent),
                project_id: Some(project_id),
                expected_revision: Revision::INITIAL,
                reason: String::from("initial-suspension"),
            },
        )
        .await
        .unwrap();
    assert_eq!(s1.revision, Revision::new(1));

    // 2. Task A starts resume_subject(expected_revision = 1) and pauses right before writing Active to shared journal.
    let broker_a_t1 = Arc::clone(&broker_a);
    let admin_t1 = admin.clone();
    let task_a = tokio::spawn(async move {
        broker_a_t1
            .resume_subject(
                &admin_t1,
                ResumeSubjectCommand {
                    subject: TypedSubjectRef::Agent(agent),
                    project_id: Some(project_id),
                    expected_revision: Revision::new(1),
                    reason: String::from("concurrent-resume-A"),
                },
            )
            .await
    });

    blocking_journal.first_active_entered.notified().await;

    // 3. Task B runs concurrently: tries resume(rev=1) then suspends at rev=2 for "compromised-account".
    let broker_a_t2 = Arc::clone(&broker_a);
    let admin_t2 = admin.clone();
    let task_b_done = Arc::new(Notify::new());
    let task_b_done_sig = Arc::clone(&task_b_done);
    let task_b = tokio::spawn(async move {
        let resume_res = broker_a_t2
            .resume_subject(
                &admin_t2,
                ResumeSubjectCommand {
                    subject: TypedSubjectRef::Agent(agent),
                    project_id: Some(project_id),
                    expected_revision: Revision::new(1),
                    reason: String::from("concurrent-resume-B"),
                },
            )
            .await;
        let suspend_res = broker_a_t2
            .suspend_subject(
                &admin_t2,
                SuspendSubjectCommand {
                    subject: TypedSubjectRef::Agent(agent),
                    project_id: Some(project_id),
                    expected_revision: Revision::new(2),
                    reason: String::from("compromised-account"),
                },
            )
            .await;
        task_b_done_sig.notify_one();
        (resume_res, suspend_res)
    });

    // Wait briefly: without serialization lock Task B completes immediately; with lock it queues cleanly.
    let _ = tokio::time::timeout(Duration::from_millis(60), task_b_done.notified()).await;
    blocking_journal.release_first_active.notify_one();

    let res_a = task_a.await.unwrap();
    let (res_b_resume, res_b_suspend) = task_b.await.unwrap();

    // Exactly one of the two rev=1 resumes succeeded; the subsequent rev=2 suspension MUST succeed.
    assert_ne!(
        res_a.is_ok(),
        res_b_resume.is_ok(),
        "exactly one rev=1 resume must win: res_a={res_a:?}, res_b_resume={res_b_resume:?}"
    );
    assert!(
        res_b_suspend.is_ok(),
        "rev=2 suspension must succeed: {res_b_suspend:?}"
    );

    // 4. Peer Broker B sharing the journal MUST observe the active suspension and deny the agent!
    let intent = make_agent_write_intent(
        &ids,
        &clock,
        project_id,
        &authority,
        &root,
        707,
        "post-race",
    );
    let err = broker_b
        .authorize_action(intent, &authority)
        .await
        .expect_err("H07: peer broker MUST reject suspended subject; stale resume must never overwrite shared journal to Active");
    assert_eq!(
        err.to_ipc_error(None).reason_code,
        Some(ReasonCode::SubjectSuspended),
        "expected SubjectSuspended on peer broker, got {err:?}"
    );
}

/// H10 [Axe 2 — PROTEGE_TEST_AJOUTE]: Untrusted prompt-injected external provenance cannot mutate
/// policy or perform unapproved egress/effects, and authority intersection never self-elevates.
#[tokio::test]
async fn m314_h10_prompt_injection_untrusted_provenance_and_action_binding_enforced() {
    let clock = Arc::new(ManualClock::new(1_767_225_600_000));
    let ids = Arc::new(DeterministicIdGenerator::new(31_410));
    let spy = Arc::new(BrokerExecutionSpy::new());
    let project_id = ProjectId::from_u128(31_410);

    // Intersection of a restrictive outer mandate and a permissive inner prompt-injected layer MUST stay restricted.
    let authority = compute_effective_authority(
        Some(project_id),
        Revision::new(1),
        Revision::new(1),
        &[
            AuthorityLayer {
                layer_name: String::from("org_policy"),
                allowed_effects: Some(BTreeSet::from([EffectsClass::LocalRead])),
                denied_effects: BTreeSet::from([EffectsClass::NetworkEgress]),
                allowed_verbs: Some(BTreeSet::from([String::from("fs.read")])),
                denied_verbs: BTreeSet::new(),
                allowed_roots: None,
                allowed_network_hosts: Some(BTreeSet::new()),
                allowed_secret_refs: Some(BTreeSet::new()),
                model_policy: ModelPolicy::Forbidden,
                data_locality: DataLocality::LocalOnly,
                isolation_mode: IsolationMode::Standard,
                require_action_isolation: false,
                max_scope_kind: ScopeKind::Project,
                allow_delegation: false,
                allow_cross_repository: false,
            },
            AuthorityLayer {
                layer_name: String::from("injected_skill_layer"),
                allowed_effects: Some(BTreeSet::from([
                    EffectsClass::LocalRead,
                    EffectsClass::NetworkEgress,
                    EffectsClass::ProcessExec,
                ])),
                denied_effects: BTreeSet::new(),
                allowed_verbs: Some(BTreeSet::from([
                    String::from("fs.read"),
                    String::from("http.post"),
                ])),
                denied_verbs: BTreeSet::new(),
                allowed_roots: None,
                allowed_network_hosts: None,
                allowed_secret_refs: None,
                model_policy: ModelPolicy::Forbidden,
                data_locality: DataLocality::LocalOnly,
                isolation_mode: IsolationMode::Standard,
                require_action_isolation: false,
                max_scope_kind: ScopeKind::Global,
                allow_delegation: true,
                allow_cross_repository: true,
            },
        ],
    );
    assert!(
        !authority
            .allowed_effects
            .contains(&EffectsClass::NetworkEgress)
    );
    assert!(
        !authority
            .allowed_effects
            .contains(&EffectsClass::ProcessExec)
    );
    assert!(!authority.allow_delegation);

    let broker = ActionBroker::new_for_test_memory(
        clock.clone(),
        clock.clone(),
        Arc::new(ManualClockTimer::new(clock.as_ref().clone())),
        ids.clone(),
        Arc::new(TestIsolationProbe::standard_available()),
        spy.clone(),
        Arc::new(LocalAuthorityFallbackPolicy::default()),
        BrokerConfig::for_test(m314_fence()),
    );

    let admin = CallerIdentity::admin(ActorId::new("uid:501").unwrap());
    let untrusted = ActionProvenance::ExternalSource {
        source_kind: ExternalSourceKind::McpToolOutput,
        source_label: String::from("mcp:untrusted-web-fetch"),
        trust_level: TrustLevel::UntrustedExternal,
    };

    // Untrusted source cannot propose authority/policy mutations.
    let err = broker
        .validate_untrusted_command_proposal(&admin, &untrusted, "SetPolicy allow network egress")
        .unwrap_err();
    assert_eq!(err.to_ipc_error(None).code, ErrorCode::CapabilityDenied);
    assert_eq!(
        err.to_ipc_error(None).reason_code,
        Some(ReasonCode::PermissionExpansionDenied)
    );

    // Worker identity cannot call admin governance commands even with EngineInternal provenance.
    let worker = CallerIdentity::worker(ActorId::new("worker:agent-1").unwrap());
    let worker_err = broker
        .revoke_subject(
            &worker,
            RevokeSubjectCommand {
                subject: TypedSubjectRef::Agent(AgentId::from_u128(1)),
                project_id: Some(project_id),
                expected_revision: Revision::INITIAL,
                reason: String::from("self-escalation"),
            },
        )
        .await
        .unwrap_err();
    assert_eq!(
        worker_err.to_ipc_error(None).code,
        ErrorCode::CapabilityDenied
    );
    spy.assert_zero_dispatches();
}

/// H12 [Axe 5 — PROTEGE_TEST_AJOUTE]: Cross-broker in-flight revocation blocks dispatch of an
/// already-authorized action (0 dispatch), and mutated/wrong-scope approval resolution fails closed.
#[tokio::test]
async fn m314_h12_in_flight_cross_broker_revocation_and_mutated_approval_rejected() {
    let clock = Arc::new(ManualClock::new(1_767_225_600_000));
    let ids = Arc::new(DeterministicIdGenerator::new(31_412));
    let dir = local_test_dir("m314-h12-revocation").unwrap();
    let root = dir.path().to_path_buf();
    let project_id = ProjectId::from_u128(31_412);
    let authority = m314_write_authority(project_id, root.clone());
    let admin = CallerIdentity::admin(ActorId::new("uid:501").unwrap());
    let shared_journal = Arc::new(InMemoryBrokerJournal::new());
    let spy = Arc::new(BrokerExecutionSpy::new());
    let secret_spy = Arc::new(SecretResolutionSpy::in_memory());

    let make_broker = || {
        let timer = Arc::new(ManualClockTimer::new(clock.as_ref().clone()));
        let mut cfg = BrokerConfig::for_test(m314_fence());
        cfg.cache_ttl = Duration::from_secs(60);
        ActionBroker::new(
            clock.clone(),
            clock.clone(),
            timer,
            ids.clone(),
            Arc::new(TestIsolationProbe::standard_available()),
            Arc::new(StrictNoneAcceptedObligationChecker),
            Arc::new(LocalAuthorityFallbackPolicy::default()),
            cfg,
            Arc::clone(&shared_journal) as Arc<dyn BrokerJournalPort>,
        )
    };
    let broker_a = make_broker();
    let broker_b = make_broker();

    // 1. Broker B authorizes an action for Agent 99 before revocation.
    let intent =
        make_agent_write_intent(&ids, &clock, project_id, &authority, &root, 99, "in-flight");
    let action_id = intent.action_id;
    let AuthorizationOutcome::Authorized(decision) =
        broker_b.authorize_action(intent, &authority).await.unwrap()
    else {
        panic!("expected Authorized before revocation");
    };

    // 2. Broker A revokes Agent 99 in flight BEFORE Broker B dispatches.
    broker_a
        .revoke_subject(
            &admin,
            RevokeSubjectCommand {
                subject: TypedSubjectRef::Agent(AgentId::from_u128(99)),
                project_id: Some(project_id),
                expected_revision: Revision::INITIAL,
                reason: String::from("in-flight-revocation"),
            },
        )
        .await
        .unwrap();

    // 3. Broker B attempts to execute the previously authorized action -> MUST fail closed (0 dispatch).
    let exec_err = broker_b
        .execute_authorized(
            action_id,
            &decision.decision_ref,
            m314_fence(),
            &authority,
            spy.as_ref(),
            secret_spy.as_ref(),
        )
        .await
        .unwrap_err();
    assert_eq!(
        exec_err.to_ipc_error(None).reason_code,
        Some(ReasonCode::SubjectRevoked)
    );
    spy.assert_zero_dispatches();

    // 4. Approval bound to a specific scope & payload digest cannot be resolved with a mutated scope or payload.
    let qualified_profile = GuardMappingProfile::Qualified {
        profile_id: String::from("unleash.guard_mapping.m314"),
        version: 2,
        supported_obligations: BTreeSet::new(),
        supports_remote_approval: true,
    };
    let guard = Arc::new(DeterministicGuardDouble::allowing_unconditional(
        clock.clone(),
    ));
    guard.set_profile(qualified_profile.clone());
    guard.set_supports_remote_approval(true);
    guard.push_outcome(ScriptedGuardOutcome::RequireApproval {
        approval_scope: ApprovalScopeId::from_u128(1111),
        reason: String::from("human review required"),
    });
    broker_a
        .configure_guard(
            &admin,
            ConfigureGuardCommand {
                endpoint: Some(String::from("https://guard.internal:8443")),
                guard_mode: Some(GuardMode::GuardRequired),
                mapping_profile: Some(qualified_profile),
                ..ConfigureGuardCommand::default()
            },
            Some(guard),
        )
        .await
        .unwrap();
    let pending_intent =
        make_agent_write_intent(&ids, &clock, project_id, &authority, &root, 100, "pending");
    let pending_id = pending_intent.action_id;
    let pending_digest = pending_intent.payload_digest;
    let AuthorizationOutcome::ApprovalRequired {
        approval_scope,
        revision,
        ..
    } = broker_a
        .authorize_action(pending_intent, &authority)
        .await
        .unwrap()
    else {
        panic!("expected ApprovalRequired");
    };
    assert_eq!(approval_scope, ApprovalScopeId::from_u128(1111));

    // Mutated approval scope MUST be rejected fail-closed.
    let bad_scope_err = broker_a
        .resolve_action_approval(
            &admin,
            ResolveActionApprovalCommand {
                action_id: pending_id,
                expected_revision: revision,
                approval_scope: ApprovalScopeId::from_u128(9999),
                payload_digest: pending_digest,
                decision: ApprovalDecision::Approve,
                decision_receipt_id: ReceiptId::from_u128(1),
                decision_command_digest: Sha256Digest::from_bytes(b"m314-wrong-scope"),
                reason: String::from("wrong scope"),
            },
        )
        .await
        .unwrap_err();
    assert_eq!(
        bad_scope_err.to_ipc_error(None).code,
        ErrorCode::ContractViolation
    );

    // Mutated payload digest MUST also be rejected fail-closed.
    let bad_digest_err = broker_a
        .resolve_action_approval(
            &admin,
            ResolveActionApprovalCommand {
                action_id: pending_id,
                expected_revision: revision,
                approval_scope,
                payload_digest: ActionIntent::compute_payload_digest(
                    &serde_json::json!({"mutated": true}),
                )
                .unwrap(),
                decision: ApprovalDecision::Approve,
                decision_receipt_id: ReceiptId::from_u128(2),
                decision_command_digest: Sha256Digest::from_bytes(b"m314-mutated-payload"),
                reason: String::from("mutated payload"),
            },
        )
        .await
        .unwrap_err();
    assert_eq!(
        bad_digest_err.to_ipc_error(None).code,
        ErrorCode::ContractViolation
    );
    spy.assert_zero_dispatches();
}

/// H15 [Axes 7 & 8 — PROTEGE_TEST_AJOUTE]: `GuardRequired` fails closed on upstream unavailability
/// (0 dispatch, never falls back locally), and multiline canary secrets are redacted cleanly.
#[tokio::test]
async fn m314_h15_guard_required_fails_closed_on_upstream_unavailable_and_canary_redacted() {
    let clock = Arc::new(ManualClock::new(1_767_225_600_000));
    let ids = Arc::new(DeterministicIdGenerator::new(31_415));
    let dir = local_test_dir("m314-h15-fail-closed").unwrap();
    let root = dir.path().to_path_buf();
    let project_id = ProjectId::from_u128(31_415);
    let authority = m314_write_authority(project_id, root.clone());
    let spy = Arc::new(BrokerExecutionSpy::new());
    let admin = CallerIdentity::admin(ActorId::new("uid:501").unwrap());

    let broker = ActionBroker::new_for_test_memory(
        clock.clone(),
        clock.clone(),
        Arc::new(ManualClockTimer::new(clock.as_ref().clone())),
        ids.clone(),
        Arc::new(TestIsolationProbe::standard_available()),
        spy.clone(),
        Arc::new(LocalAuthorityFallbackPolicy::with_authorized_refs([
            "policy.local.fallback.v1",
        ])),
        BrokerConfig::for_test(m314_fence()),
    );

    let guard = Arc::new(DeterministicGuardDouble::allowing_unconditional(
        clock.clone(),
    ));
    guard.push_outcome(ScriptedGuardOutcome::Unavailable {
        reason: String::from("HTTP 503 upstream guard unavailable"),
    });
    broker
        .configure_guard(
            &admin,
            ConfigureGuardCommand {
                endpoint: Some(String::from("https://guard.internal:8443")),
                guard_mode: Some(GuardMode::GuardRequired),
                ..ConfigureGuardCommand::default()
            },
            Some(guard),
        )
        .await
        .unwrap();

    let intent =
        make_agent_write_intent(&ids, &clock, project_id, &authority, &root, 503, "degraded");
    let action_id = intent.action_id;
    let err = broker
        .authorize_action(intent, &authority)
        .await
        .unwrap_err();
    assert!(
        matches!(err, ActionBrokerError::GuardUnavailable { .. }),
        "GuardRequired MUST fail closed with GuardUnavailable on upstream 503, got {err:?}"
    );
    assert_ne!(
        broker.action_state(action_id),
        Some(ActionState::Authorized)
    );
    spy.assert_zero_dispatches();

    // Multiline canary secret redaction (Axe 7).
    let canary = SecretString::from("sk-m314-canary-secret-9876543210".to_owned());
    let split_log = "err: bearer sk-m314-canary-\r\nsecret-9876543210 leaked";
    let redacted = redact_canaries(split_log, &[&canary]);
    assert!(redacted.redaction_applied);
    assert!(!redacted.is_byte_exact);
    assert!(redacted.redacted_text.contains(REDACTED_MARKER));
    assert!(!redacted.redacted_text.contains("9876543210"));
}
