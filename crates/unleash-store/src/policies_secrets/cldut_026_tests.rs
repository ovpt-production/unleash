// SPDX-License-Identifier: Apache-2.0
#![expect(
    clippy::unwrap_used,
    reason = "Assertions deterministes de tests unitaires CLDUT-026"
)]

use rusqlite::{Connection, params};
use unleash_domain::{ActorId, CommandId, ProjectId, Revision, SecretRef, TimestampMs};
use unleash_protocol::ReasonCode;

use super::*;
use crate::config::SequentialUuidGenerator;

fn open_schema_conn() -> Connection {
    let conn = Connection::open_in_memory().unwrap();
    conn.execute_batch("PRAGMA foreign_keys = OFF;").unwrap();
    conn.execute_batch(include_str!("../schema.sql")).unwrap();
    conn
}

fn caller(role: CallerRole) -> CallerAuthority {
    CallerAuthority {
        actor_id: ActorId::new(format!("actor:{}", role.as_str())).unwrap(),
        role,
    }
}

fn sample_secret_input(id: &str, opaque: &str) -> SecretReferenceInput {
    SecretReferenceInput {
        secret_ref_id: id.to_owned(),
        secret_ref: SecretRef::new(opaque.to_owned()).unwrap(),
        namespace: "provider".to_owned(),
        purpose: "api_key".to_owned(),
        secret_kind: "bearer_token".to_owned(),
        target_kind: "provider_profile".to_owned(),
        target_id: "profile-main".to_owned(),
        scope_kind: "user".to_owned(),
        scope_id: "default".to_owned(),
        backend_kind: "os_keychain".to_owned(),
    }
}

fn sample_guard_input(mode: GuardPolicyMode) -> GuardConfigInput {
    GuardConfigInput {
        config_id: "default".to_owned(),
        guard_mode: mode,
        endpoint: Some("https://guard.internal:8443".to_owned()),
        transport: GuardTransport::HttpsMtls,
        secret_ref_id: None,
        evaluate_timeout_ms: 2_000,
        health_check_interval_s: 30,
        decision_cache_max_age_s: 300,
        fallback_policy_ref: Some("policy:local-fallback".to_owned()),
        guard_mapping_profile: "strict.v1".to_owned(),
        reason: "configuration initiale".to_owned(),
    }
}

fn insert_project(tx: &Transaction<'_>, project_id: ProjectId, now: TimestampMs) {
    tx.execute(
        "INSERT INTO projects(project_id, name, weight, state, revision, created_at_ms, updated_at_ms)
         VALUES(?1, 'Projet CLDUT-026', 1, 'active', 1, ?2, ?2)",
        params![project_id.to_string(), now.as_i64()],
    )
    .unwrap();
}

#[test]
fn cldut_026_controle_roles_decideur_reconciliateur_et_admin_securite() {
    for role in [CallerRole::HumanOperator, CallerRole::PolicyAdmin] {
        let auth = caller(role);
        assert!(require_human_decider(&auth, "op").is_ok());
        assert!(require_reconciler(&auth, "op").is_ok());
        assert!(require_security_admin(&auth, "op").is_ok());
    }

    let recon = caller(CallerRole::ReconcileCoordinator);
    assert!(matches!(
        require_human_decider(&recon, "op"),
        Err(StoreError::Unauthorized(_))
    ));
    assert!(require_reconciler(&recon, "op").is_ok());
    assert!(matches!(
        require_security_admin(&recon, "op"),
        Err(StoreError::Unauthorized(_))
    ));

    for role in [
        CallerRole::SystemMaintenance,
        CallerRole::Agent,
        CallerRole::Model,
    ] {
        let auth = caller(role);
        assert!(matches!(
            require_human_decider(&auth, "op"),
            Err(StoreError::Unauthorized(_))
        ));
        assert!(matches!(
            require_reconciler(&auth, "op"),
            Err(StoreError::Unauthorized(_))
        ));
        assert!(matches!(
            require_security_admin(&auth, "op"),
            Err(StoreError::Unauthorized(_))
        ));
    }
}

#[test]
fn cldut_026_politique_securite_portee_revision_et_strict_l_emporte() {
    let mut conn = open_schema_conn();
    let admin = caller(CallerRole::PolicyAdmin);
    let agent = caller(CallerRole::Agent);
    let now = TimestampMs::new(1_700_000_000_000);
    let cmd = CommandId::from_u128(0x2601);
    let pid = ProjectId::from_u128(0x2602);
    let missing_pid = ProjectId::from_u128(0x2603);

    let tx = conn.transaction().unwrap();
    // Agent interdit.
    assert!(matches!(
        tx_set_policy(
            &tx,
            now,
            Revision::INITIAL,
            cmd,
            PolicyScopeKind::Global,
            "global",
            PolicyIsolationMode::Standard,
            "v1",
            "test",
            &agent
        ),
        Err(StoreError::Unauthorized(_))
    ));
    // Projet inexistant refuse.
    assert!(matches!(
        tx_set_policy(
            &tx,
            now,
            Revision::INITIAL,
            cmd,
            PolicyScopeKind::Project,
            &missing_pid.to_string(),
            PolicyIsolationMode::Strict,
            "v1",
            "test",
            &admin
        ),
        Err(StoreError::NotFound(_))
    ));

    assert!(
        read_policy_row(&tx, PolicyScopeKind::Global, "global")
            .unwrap()
            .is_none()
    );
    let summary_empty = read_policy_summary_conn(&tx, None).unwrap();
    assert_eq!(
        summary_empty.effective_isolation_mode,
        PolicyIsolationMode::Standard
    );
    let digest_empty = engaged_policy_digest(&summary_empty).unwrap();

    insert_project(&tx, pid, now);
    let rev1 = tx_set_policy(
        &tx,
        now,
        Revision::INITIAL,
        cmd,
        PolicyScopeKind::Global,
        "global",
        PolicyIsolationMode::Standard,
        "v1",
        "init",
        &admin,
    )
    .unwrap();
    assert_eq!(rev1, Revision::new(1));

    // Conflit de revision optimiste.
    assert!(matches!(
        tx_set_policy(
            &tx,
            now,
            Revision::INITIAL,
            cmd,
            PolicyScopeKind::Global,
            "global",
            PolicyIsolationMode::Strict,
            "v2",
            "stale",
            &admin
        ),
        Err(StoreError::RevisionConflict { .. })
    ));

    // Projet en Strict impose Strict malgre global Standard.
    tx_set_policy(
        &tx,
        now,
        Revision::INITIAL,
        cmd,
        PolicyScopeKind::Project,
        &pid.to_string(),
        PolicyIsolationMode::Strict,
        "v1",
        "durcissement projet",
        &admin,
    )
    .unwrap();
    let s1 = read_policy_summary_conn(&tx, Some(pid)).unwrap();
    assert_eq!(s1.effective_isolation_mode, PolicyIsolationMode::Strict);
    let digest_s1 = engaged_policy_digest(&s1).unwrap();
    assert_ne!(digest_s1, digest_empty);

    // Global en Strict et projet en Standard : Strict reste effectif (le projet ne peut pas affaiblir).
    tx_set_policy(
        &tx,
        now,
        Revision::new(1),
        cmd,
        PolicyScopeKind::Global,
        "global",
        PolicyIsolationMode::Strict,
        "v2",
        "durcissement global",
        &admin,
    )
    .unwrap();
    tx_set_policy(
        &tx,
        now,
        Revision::new(1),
        cmd,
        PolicyScopeKind::Project,
        &pid.to_string(),
        PolicyIsolationMode::Standard,
        "v2",
        "tentative assouplissement",
        &admin,
    )
    .unwrap();
    let s2 = read_policy_summary_conn(&tx, Some(pid)).unwrap();
    assert_eq!(s2.effective_isolation_mode, PolicyIsolationMode::Strict);
    assert_ne!(engaged_policy_digest(&s2).unwrap(), digest_s1);
    assert_ne!(
        compute_policy_digest(
            PolicyScopeKind::Global,
            "global",
            PolicyIsolationMode::Strict,
            "v2"
        )
        .unwrap(),
        compute_policy_digest(
            PolicyScopeKind::Global,
            "global",
            PolicyIsolationMode::Standard,
            "v2"
        )
        .unwrap()
    );
}

#[test]
fn cldut_026_configuration_guard_bornes_modes_et_secret_revoque() {
    let mut conn = open_schema_conn();
    let admin = caller(CallerRole::HumanOperator);
    let now = TimestampMs::new(1_700_000_000_000);
    let cmd = CommandId::from_u128(0x2610);

    let tx = conn.transaction().unwrap();
    assert!(read_guard_config_conn(&tx, "default").unwrap().is_none());

    // Hors bornes temporelles.
    for bad_timeout in [99, 60_001] {
        let mut inp = sample_guard_input(GuardPolicyMode::BrokerOnly);
        inp.evaluate_timeout_ms = bad_timeout;
        assert!(matches!(
            tx_configure_guard(&tx, now, Revision::INITIAL, cmd, &inp, &admin),
            Err(StoreError::InvalidArgument { .. })
        ));
    }
    for (hc, cache) in [(4, 300), (3601, 300), (30, 3601)] {
        let mut inp = sample_guard_input(GuardPolicyMode::BrokerOnly);
        inp.health_check_interval_s = hc;
        inp.decision_cache_max_age_s = cache;
        assert!(matches!(
            tx_configure_guard(&tx, now, Revision::INITIAL, cmd, &inp, &admin),
            Err(StoreError::InvalidArgument { .. })
        ));
    }

    // guard_required sans endpoint ou sans transport -> refuse.
    let mut req_no_ep = sample_guard_input(GuardPolicyMode::GuardRequired);
    req_no_ep.endpoint = Some("   ".to_owned());
    assert!(matches!(
        tx_configure_guard(&tx, now, Revision::INITIAL, cmd, &req_no_ep, &admin),
        Err(StoreError::InvalidArgument { .. })
    ));
    let mut req_no_tr = sample_guard_input(GuardPolicyMode::GuardRequired);
    req_no_tr.transport = GuardTransport::None;
    assert!(matches!(
        tx_configure_guard(&tx, now, Revision::INITIAL, cmd, &req_no_tr, &admin),
        Err(StoreError::InvalidArgument { .. })
    ));

    // guard_optional sans endpoint, transport ou fallback -> refuse.
    let mut opt_no_ep = sample_guard_input(GuardPolicyMode::GuardOptional);
    opt_no_ep.endpoint = None;
    assert!(matches!(
        tx_configure_guard(&tx, now, Revision::INITIAL, cmd, &opt_no_ep, &admin),
        Err(StoreError::InvalidArgument { .. })
    ));
    let mut opt_no_tr = sample_guard_input(GuardPolicyMode::GuardOptional);
    opt_no_tr.transport = GuardTransport::None;
    assert!(matches!(
        tx_configure_guard(&tx, now, Revision::INITIAL, cmd, &opt_no_tr, &admin),
        Err(StoreError::InvalidArgument { .. })
    ));
    let mut opt_no_fb = sample_guard_input(GuardPolicyMode::GuardOptional);
    opt_no_fb.fallback_policy_ref = Some(" ".to_owned());
    assert!(matches!(
        tx_configure_guard(&tx, now, Revision::INITIAL, cmd, &opt_no_fb, &admin),
        Err(StoreError::InvalidArgument { .. })
    ));

    // Secret reference introuvable -> NotFound.
    let mut with_missing_sec = sample_guard_input(GuardPolicyMode::GuardRequired);
    with_missing_sec.secret_ref_id = Some("sec-missing".to_owned());
    assert!(matches!(
        tx_configure_guard(&tx, now, Revision::INITIAL, cmd, &with_missing_sec, &admin),
        Err(StoreError::NotFound(_))
    ));

    // Enregistrer un secret actif, configurer Guard, puis revoquer et verifier refus.
    let sec = sample_secret_input("sec-guard-1", "unleash:vault:guard:hmac:v1");
    tx_set_secret_reference(&tx, now, Revision::INITIAL, cmd, &sec, &admin).unwrap();

    let mut valid_req = sample_guard_input(GuardPolicyMode::GuardRequired);
    valid_req.secret_ref_id = Some("sec-guard-1".to_owned());
    let rev1 = tx_configure_guard(&tx, now, Revision::INITIAL, cmd, &valid_req, &admin).unwrap();
    assert_eq!(rev1, Revision::new(1));
    let stored = read_guard_config_conn(&tx, "default").unwrap().unwrap();
    assert_eq!(stored.guard_mode, GuardPolicyMode::GuardRequired);
    assert_eq!(stored.secret_ref_id.as_deref(), Some("sec-guard-1"));

    // Conflit de revision.
    assert!(matches!(
        tx_configure_guard(&tx, now, Revision::INITIAL, cmd, &valid_req, &admin),
        Err(StoreError::RevisionConflict { .. })
    ));

    // Revoquer le secret : interdit toute nouvelle configuration pointant dessus.
    tx_revoke_secret_reference(
        &tx,
        now,
        Revision::new(1),
        cmd,
        "sec-guard-1",
        "rotation urgente",
        &admin,
        false,
        false,
    )
    .unwrap();
    assert!(matches!(
        tx_configure_guard(&tx, now, Revision::new(1), cmd, &valid_req, &admin),
        Err(StoreError::CapabilityDenied {
            reason: ReasonCode::SecretAccessDenied,
            ..
        })
    ));
}

#[test]
fn cldut_026_reference_secrete_opaque_rejette_jetons_bruts_espaces_et_jamais_en_clair() {
    let mut conn = open_schema_conn();
    let admin = caller(CallerRole::PolicyAdmin);
    let now = TimestampMs::new(1_700_000_000_000);
    let cmd = CommandId::from_u128(0x2620);

    // Jetons bruts synthétiques construits par concatenation (aucun vrai secret en dur).
    let raw_token_samples = [
        ["sk", "-demo-raw-token-0001"].concat(),
        ["ghp", "_demoRawToken0002"].concat(),
        ["xoxb", "-demo-raw-token-0003"].concat(),
        ["AI", "zaDemoRawToken0004"].concat(),
        " unleash:vault:leading-space".to_owned(),
        "unleash:vault:inner space".to_owned(),
    ];

    let tx = conn.transaction().unwrap();
    for bad_ref in raw_token_samples {
        let sr = SecretRef::new(bad_ref).unwrap();
        assert!(
            matches!(
                validate_opaque_secret_ref(&sr),
                Err(StoreError::InvalidArgument { .. })
            ),
            "une reference brute ou espacee doit etre rejetee"
        );
    }

    // Reference opaque valide stockee puis relue : seules les metadonnees et la reference opaque existent.
    let s1 = sample_secret_input("sec-prov-1", "unleash:keychain:provider:p1:v1");
    let mut s2 = sample_secret_input("sec-conn-1", "unleash:keychain:connector:c1:v1");
    s2.namespace = "connector".to_owned();
    tx_set_secret_reference(&tx, now, Revision::INITIAL, cmd, &s1, &admin).unwrap();
    tx_set_secret_reference(&tx, now, Revision::INITIAL, cmd, &s2, &admin).unwrap();

    let status = get_secret_reference_status_conn(&tx, "sec-prov-1").unwrap();
    assert_eq!(
        status.opaque_secret_ref.as_opaque_str(),
        "unleash:keychain:provider:p1:v1"
    );
    assert_eq!(status.status, SecretRefState::Active);
    assert!(!status.local_purge_pending);
    let serialized = serde_json::to_string(&status).unwrap();
    assert!(serialized.contains("unleash:keychain:provider:p1:v1"));

    assert!(matches!(
        get_secret_reference_status_conn(&tx, "sec-absent"),
        Err(StoreError::NotFound(_))
    ));
    assert_eq!(list_secret_references_conn(&tx, None).unwrap().len(), 2);
    assert_eq!(
        list_secret_references_conn(&tx, Some("connector"))
            .unwrap()
            .len(),
        1
    );
}

#[test]
fn cldut_026_reference_secrete_immutabilite_liaison_et_non_reactivation() {
    let mut conn = open_schema_conn();
    let admin = caller(CallerRole::PolicyAdmin);
    let now = TimestampMs::new(1_700_000_000_000);
    let cmd = CommandId::from_u128(0x2630);

    let tx = conn.transaction().unwrap();
    let initial = sample_secret_input("sec-imm-1", "unleash:keychain:imm:v1");
    let rev1 = tx_set_secret_reference(&tx, now, Revision::INITIAL, cmd, &initial, &admin).unwrap();
    assert_eq!(rev1, Revision::new(1));

    // Conflit de revision.
    assert!(matches!(
        tx_set_secret_reference(&tx, now, Revision::INITIAL, cmd, &initial, &admin),
        Err(StoreError::RevisionConflict { .. })
    ));

    // BYPASS-OPUS-189 : opaque_secret_ref est immuable sur un secret_ref_id existant.
    let mut rotated = initial.clone();
    rotated.secret_ref = SecretRef::new("unleash:keychain:imm:v2".to_owned()).unwrap();
    assert!(matches!(
        tx_set_secret_reference(&tx, now, rev1, cmd, &rotated, &admin),
        Err(StoreError::InvalidArgument { .. })
    ));

    // Toute tentative de changer cible ou portee sur un secret_ref_id existant est refusee.
    let mut rebound = initial.clone();
    rebound.target_id = "autre-cible".to_owned();
    assert!(matches!(
        tx_set_secret_reference(&tx, now, rev1, cmd, &rebound, &admin),
        Err(StoreError::InvalidArgument { .. })
    ));

    // Apres revocation, impossible de reactiver via SetSecretReference.
    let rev3 = tx_revoke_secret_reference(
        &tx,
        now,
        rev1,
        cmd,
        "sec-imm-1",
        "compromission supposee",
        &admin,
        true,
        true,
    )
    .unwrap();
    assert_eq!(rev3, Revision::new(2));
    assert!(matches!(
        tx_set_secret_reference(&tx, now, rev3, cmd, &rotated, &admin),
        Err(StoreError::InvalidArgument { .. })
    ));
}

#[test]
fn cldut_026_revocation_secrete_etats_distants_et_cycle_purge() {
    let mut conn = open_schema_conn();
    let admin = caller(CallerRole::HumanOperator);
    let now = TimestampMs::new(1_700_000_000_000);
    let cmd = CommandId::from_u128(0x2640);
    let pid = ProjectId::from_u128(0x2641);

    let tx = conn.transaction().unwrap();
    // Erreurs de pre-controle sur revocation.
    assert!(matches!(
        tx_revoke_secret_reference(
            &tx,
            now,
            Revision::new(1),
            cmd,
            "sec-none",
            "motif",
            &admin,
            false,
            false
        ),
        Err(StoreError::NotFound(_))
    ));

    let s_confirmed = sample_secret_input("sec-r1", "unleash:keychain:r1");
    let s_pending = sample_secret_input("sec-r2", "unleash:keychain:r2");
    let mut s_unsup = sample_secret_input("sec-r3", "unleash:keychain:r3");
    s_unsup.scope_kind = "project".to_owned();
    s_unsup.scope_id = pid.to_string();

    for inp in [&s_confirmed, &s_pending, &s_unsup] {
        tx_set_secret_reference(&tx, now, Revision::INITIAL, cmd, inp, &admin).unwrap();
    }

    // Revision conflict.
    assert!(matches!(
        tx_revoke_secret_reference(
            &tx,
            now,
            Revision::new(9),
            cmd,
            "sec-r1",
            "motif",
            &admin,
            true,
            true
        ),
        Err(StoreError::RevisionConflict { .. })
    ));

    // Trois combinaisons de revocation distante.
    tx_revoke_secret_reference(
        &tx,
        now,
        Revision::new(1),
        cmd,
        "sec-r1",
        "m",
        &admin,
        true,
        true,
    )
    .unwrap();
    tx_revoke_secret_reference(
        &tx,
        now,
        Revision::new(1),
        cmd,
        "sec-r2",
        "m",
        &admin,
        true,
        false,
    )
    .unwrap();
    tx_revoke_secret_reference(
        &tx,
        now,
        Revision::new(1),
        cmd,
        "sec-r3",
        "m",
        &admin,
        false,
        false,
    )
    .unwrap();

    let st1 = get_secret_reference_status_conn(&tx, "sec-r1").unwrap();
    assert_eq!(st1.status, SecretRefState::RevokedRemote);
    assert_eq!(
        st1.remote_revocation_state,
        RemoteRevocationState::Confirmed
    );
    let st2 = get_secret_reference_status_conn(&tx, "sec-r2").unwrap();
    assert_eq!(st2.status, SecretRefState::RevokedLocal);
    assert_eq!(st2.remote_revocation_state, RemoteRevocationState::Pending);
    let st3 = get_secret_reference_status_conn(&tx, "sec-r3").unwrap();
    assert_eq!(st3.status, SecretRefState::RevokedLocal);
    assert_eq!(
        st3.remote_revocation_state,
        RemoteRevocationState::Unsupported
    );

    let pending = list_pending_secret_purges_conn(&tx).unwrap();
    assert_eq!(pending.len(), 3);
    assert!(
        pending
            .iter()
            .any(|(id, _, p)| id == "sec-r3" && *p == Some(pid))
    );
    assert!(
        pending
            .iter()
            .any(|(id, _, p)| id == "sec-r1" && p.is_none())
    );

    // Echec de purge locale : met a jour diagnostic et command_receipts.response_json.
    tx.execute(
        "INSERT INTO command_receipts
         (actor_id, command_id, authority_generation, receipt_id, request_id, command_type,
          command_digest, aggregate_id, state, response_state, response_json,
          response_retained_until_ms, committed_at_ms)
         VALUES (?1, ?2, 'auth-1', 'rcpt-1', 'req-1', 'RevokeSecretReference',
                 'sha256:00', 'sec-r1', 'completed', 'full', '{\"ok\":true}', ?3, ?3)",
        params![admin.actor_id.as_str(), cmd.to_string(), now.as_i64()],
    )
    .unwrap();
    tx_mark_secret_reference_purge_failed(
        &tx,
        now,
        "sec-r1",
        "trousseau verrouille",
        Some((&admin.actor_id, cmd, Some("secret_purge_pending:sec-r1"))),
    )
    .unwrap();
    let st1_fail = get_secret_reference_status_conn(&tx, "sec-r1").unwrap();
    assert!(st1_fail.local_purge_pending);
    assert_eq!(
        st1_fail.local_purge_error.as_deref(),
        Some("trousseau verrouille")
    );
    let updated_resp: String = tx
        .query_row(
            "SELECT response_json FROM command_receipts WHERE receipt_id = 'rcpt-1'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert!(updated_resp.contains("secret_purge_pending:sec-r1"));

    // Purge reussie sans mise a jour de recu : leve l'alerte secret-purge-pending associee.
    record_alert_tx(
        &tx,
        now,
        &NewAlertSpec {
            alert_id: "secret-purge-pending:sec-r1".to_owned(),
            kind: "secret_purge_pending".to_owned(),
            severity: AlertSeverity::Warning,
            blocking: true,
            project_id: None,
            subject_kind: "secret_reference".to_owned(),
            subject_id: "sec-r1".to_owned(),
            title: "Purge en attente".to_owned(),
            summary: "Trousseau verrouille".to_owned(),
            reason_code: None,
            evidence_ref: None,
            allowed_operations: vec![],
        },
    )
    .unwrap();
    tx_mark_secret_reference_purged(&tx, TimestampMs::new(now.as_i64() + 100), "sec-r1").unwrap();
    let st1_purged = get_secret_reference_status_conn(&tx, "sec-r1").unwrap();
    assert!(!st1_purged.local_purge_pending);
    assert!(st1_purged.local_purge_error.is_none());
    let alert_state: String = tx
        .query_row(
            "SELECT state FROM alerts WHERE alert_id = 'secret-purge-pending:sec-r1'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(alert_state, "resolved");

    // Echec sans update_receipt_for couvre aussi la branche None.
    tx_mark_secret_reference_purge_failed(&tx, now, "sec-r2", "erreur temporaire", None).unwrap();
}

#[test]
fn cldut_026_transitions_sujet_revocation_irreversible_et_propagation_guard() {
    let mut conn = open_schema_conn();
    let admin = caller(CallerRole::PolicyAdmin);
    let ids = SequentialUuidGenerator::new(0x0260_0050);
    let now = TimestampMs::new(1_700_000_000_000);
    let cmd = CommandId::from_u128(0x2650);

    let tx = conn.transaction().unwrap();
    assert!(
        read_subject_suspension_conn(&tx, SubjectKind::Agent, "ag-1", "global", "global")
            .unwrap()
            .is_none()
    );

    // Sans garde externe : LocalOnly.
    let r1 = tx_transition_subject(
        &tx,
        &ids,
        now,
        Revision::INITIAL,
        cmd,
        SubjectKind::Agent,
        "ag-1",
        "global",
        "global",
        SubjectStatus::Suspended,
        "pause securite",
        false,
        &admin,
    )
    .unwrap();
    let rec1 = read_subject_suspension_conn(&tx, SubjectKind::Agent, "ag-1", "global", "global")
        .unwrap()
        .unwrap();
    assert_eq!(rec1.status, SubjectStatus::Suspended);
    assert_eq!(
        rec1.guard_propagation_state,
        GuardPropagationState::LocalOnly
    );

    // Conflit de revision et transition invalide Suspended -> Suspended.
    assert!(matches!(
        tx_transition_subject(
            &tx,
            &ids,
            now,
            Revision::INITIAL,
            cmd,
            SubjectKind::Agent,
            "ag-1",
            "global",
            "global",
            SubjectStatus::Active,
            "stale",
            false,
            &admin
        ),
        Err(StoreError::RevisionConflict { .. })
    ));
    assert!(matches!(
        tx_transition_subject(
            &tx,
            &ids,
            now,
            r1,
            cmd,
            SubjectKind::Agent,
            "ag-1",
            "global",
            "global",
            SubjectStatus::Suspended,
            "doublon",
            false,
            &admin
        ),
        Err(StoreError::ContractViolation { reason: None, .. })
    ));

    // Activer guard_required : une transition non propagee marque UnnegotiatedWarning.
    tx_configure_guard(
        &tx,
        now,
        Revision::INITIAL,
        cmd,
        &sample_guard_input(GuardPolicyMode::GuardRequired),
        &admin,
    )
    .unwrap();
    let r2 = tx_transition_subject(
        &tx,
        &ids,
        now,
        r1,
        cmd,
        SubjectKind::Agent,
        "ag-1",
        "global",
        "global",
        SubjectStatus::Active,
        "reprise",
        false,
        &admin,
    )
    .unwrap();
    let rec2 = read_subject_suspension_conn(&tx, SubjectKind::Agent, "ag-1", "global", "global")
        .unwrap()
        .unwrap();
    assert_eq!(
        rec2.guard_propagation_state,
        GuardPropagationState::UnnegotiatedWarning
    );

    // Revocation propagee : definitive et irreversible.
    let r3 = tx_transition_subject(
        &tx,
        &ids,
        now,
        r2,
        cmd,
        SubjectKind::Agent,
        "ag-1",
        "global",
        "global",
        SubjectStatus::Revoked,
        "compromission",
        true,
        &admin,
    )
    .unwrap();
    let rec3 = read_subject_suspension_conn(&tx, SubjectKind::Agent, "ag-1", "global", "global")
        .unwrap()
        .unwrap();
    assert_eq!(rec3.status, SubjectStatus::Revoked);
    assert_eq!(
        rec3.guard_propagation_state,
        GuardPropagationState::Propagated
    );

    assert!(matches!(
        tx_transition_subject(
            &tx,
            &ids,
            now,
            r3,
            cmd,
            SubjectKind::Agent,
            "ag-1",
            "global",
            "global",
            SubjectStatus::Active,
            "tentative reactivation",
            true,
            &admin
        ),
        Err(StoreError::ContractViolation {
            reason: Some(ReasonCode::SubjectRevoked),
            ..
        })
    ));
}

#[test]
fn cldut_026_gouvernance_courtier_alias_canoniques_priorite_revoked_et_portee() {
    assert_eq!(
        broker_subject_sql_candidates("principal:u1"),
        vec![("actor", "u1"), ("principal", "u1")]
    );
    assert_eq!(
        broker_subject_sql_candidates("role:r1"),
        vec![("role", "r1"), ("role_version", "r1")]
    );
    assert_eq!(
        broker_subject_sql_candidates("skill:s1"),
        vec![("skill", "s1"), ("skill_version", "s1")]
    );
    assert_eq!(
        broker_subject_sql_candidates("agent:a1"),
        vec![("agent", "a1")]
    );
    assert_eq!(
        broker_subject_sql_candidates("invocation:i1"),
        vec![("invocation", "i1")]
    );
    assert_eq!(
        broker_subject_sql_candidates("replay_worker:rw1"),
        vec![("replay_worker", "rw1")]
    );
    assert_eq!(
        broker_subject_sql_candidates("control_plane:cp1"),
        vec![("control_plane", "cp1")]
    );
    assert_eq!(
        broker_subject_sql_candidates("custom:x1"),
        vec![("custom", "x1")]
    );
    assert!(broker_subject_sql_candidates("sans-deux-points").is_empty());
    assert!(broker_subject_sql_candidates(" :id").is_empty());
    assert!(broker_subject_sql_candidates("kind: ").is_empty());

    assert_eq!(
        broker_subject_sql_write_target("principal:u1").unwrap(),
        ("actor", "u1")
    );
    assert_eq!(
        broker_subject_sql_write_target("role:r1").unwrap(),
        ("role_version", "r1")
    );
    assert_eq!(
        broker_subject_sql_write_target("skill:s1").unwrap(),
        ("skill_version", "s1")
    );
    assert_eq!(
        broker_subject_sql_write_target("agent:a1").unwrap(),
        ("agent", "a1")
    );
    assert!(broker_subject_sql_write_target("invalide").is_err());
    assert!(broker_subject_sql_write_target(":id").is_err());
    assert!(broker_subject_sql_write_target("agent:   ").is_err());

    let mut conn = open_schema_conn();
    let ids = SequentialUuidGenerator::new(0x0260_0066);
    let now = TimestampMs::new(1_700_000_000_000);
    let p1 = ProjectId::from_u128(0x6601);
    let p2 = ProjectId::from_u128(0x6602);

    let tx = conn.transaction().unwrap();
    let ep0 = read_broker_governance_epoch_conn(&tx).unwrap();
    assert_eq!(ep0, 0);

    // Suspendre un agent sur p1 seulement (motif vide -> defaut), revoquer un principal en global.
    record_broker_subject_governance_tx(
        &tx,
        &ids,
        now,
        "uid:501",
        "agent:ag-p1",
        Some(p1),
        SubjectStatus::Suspended,
        "   ",
    )
    .unwrap();
    record_broker_subject_governance_tx(
        &tx,
        &ids,
        now,
        "uid:501",
        "principal:u-bad",
        None,
        SubjectStatus::Revoked,
        "cle compromise",
    )
    .unwrap();

    // Tenter de reactiver un sujet revoque via le courtier est interdit.
    assert!(matches!(
        record_broker_subject_governance_tx(
            &tx,
            &ids,
            now,
            "uid:501",
            "principal:u-bad",
            None,
            SubjectStatus::Active,
            ""
        ),
        Err(StoreError::ContractViolation {
            reason: Some(ReasonCode::SubjectRevoked),
            ..
        })
    ));

    // Epoch monotone croissant.
    assert!(read_broker_governance_epoch_conn(&tx).unwrap() > ep0);

    // Sur p1 seul, agent suspendu bloque ; sur p2, le meme agent n'est pas bloque.
    assert!(matches!(
        ensure_subject_not_blocked_tx(&tx, SubjectKind::Agent, "ag-p1", Some(p1)),
        Err(StoreError::CapabilityDenied {
            reason: ReasonCode::SubjectSuspended,
            ..
        })
    ));
    assert!(ensure_subject_not_blocked_tx(&tx, SubjectKind::Agent, "ag-p1", Some(p2)).is_ok());

    // Revoked en global bloque sur tout projet et prime sur Suspended dans read_broker_governance_state_conn.
    assert!(matches!(
        ensure_subject_not_blocked_tx(&tx, SubjectKind::Actor, "u-bad", Some(p2)),
        Err(StoreError::CapabilityDenied {
            reason: ReasonCode::SubjectRevoked,
            ..
        })
    ));
    let gov = read_broker_governance_state_conn(
        &tx,
        &[
            "agent:ag-p1".to_owned(),
            "agent:ag-p1".to_owned(),
            "principal:u-bad".to_owned(),
        ],
        Some(p1),
    )
    .unwrap();
    assert_eq!(
        gov.blocked_subject
            .as_ref()
            .map(|(k, s, _)| (k.as_str(), *s)),
        Some(("principal:u-bad", SubjectStatus::Revoked))
    );

    // Si seul un sujet suspendu est passe, il est remonte ; un sujet actif ne l'est pas.
    let gov_susp = read_broker_governance_state_conn(
        &tx,
        &["agent:ag-p1".to_owned(), "agent:ag-p1".to_owned()],
        Some(p1),
    )
    .unwrap();
    assert_eq!(
        gov_susp.blocked_subject.as_ref().map(|(_, s, _)| *s),
        Some(SubjectStatus::Suspended)
    );
    assert_eq!(
        read_subject_governance_status_conn(&tx, SubjectKind::Actor, "u-bad", None)
            .unwrap()
            .as_deref(),
        Some("revoked")
    );
}

#[test]
fn cldut_026_alertes_transition_revision_et_remontee_bloquantes_hors_filtre() {
    let mut conn = open_schema_conn();
    let now = TimestampMs::new(1_700_000_000_000);
    let cmd = CommandId::from_u128(0x2670);
    let p1 = ProjectId::from_u128(0x2671);
    let p2 = ProjectId::from_u128(0x2672);

    let tx = conn.transaction().unwrap();
    let a_block = record_alert_tx(
        &tx,
        now,
        &NewAlertSpec {
            alert_id: "al-block".to_owned(),
            kind: "storage_corrupt".to_owned(),
            severity: AlertSeverity::Blocking,
            blocking: true,
            project_id: Some(p2),
            subject_kind: "project".to_owned(),
            subject_id: p2.to_string(),
            title: "Bloquante p2".to_owned(),
            summary: "Action requise".to_owned(),
            reason_code: Some("STORAGE_CORRUPT".to_owned()),
            evidence_ref: None,
            allowed_operations: vec!["restore".to_owned()],
        },
    )
    .unwrap();
    assert_eq!(a_block.revision, Revision::new(1));

    let a_info = record_alert_tx(
        &tx,
        now,
        &NewAlertSpec {
            alert_id: "al-info".to_owned(),
            kind: "retention_warning".to_owned(),
            severity: AlertSeverity::Info,
            blocking: false,
            project_id: Some(p1),
            subject_kind: "project".to_owned(),
            subject_id: p1.to_string(),
            title: "Info p1".to_owned(),
            summary: "Preavis".to_owned(),
            reason_code: None,
            evidence_ref: None,
            allowed_operations: vec![],
        },
    )
    .unwrap();
    assert_eq!(a_info.revision, Revision::new(1));

    // Filtre strict sur p1/Info sans inclusion bloquantes : seule al-info sort.
    let only_p1 = list_alerts_conn(
        &tx,
        &ListAlertsFilter {
            project_id: Some(p1),
            state: Some(AlertState::Active),
            severity: Some(AlertSeverity::Info),
            include_blocking_regardless_of_filter: false,
        },
    )
    .unwrap();
    assert_eq!(only_p1.len(), 1);
    assert_eq!(only_p1[0].alert_id, "al-info");

    // Avec include_blocking_regardless_of_filter : al-block remonte meme hors projet/severite/etat.
    let with_blocking = list_alerts_conn(
        &tx,
        &ListAlertsFilter {
            project_id: Some(p1),
            state: Some(AlertState::Resolved),
            severity: Some(AlertSeverity::Warning),
            include_blocking_regardless_of_filter: true,
        },
    )
    .unwrap();
    assert_eq!(with_blocking.len(), 1);
    assert_eq!(with_blocking[0].alert_id, "al-block");

    // Erreurs de transition et cycle Active -> Acknowledged -> Resolved.
    assert!(matches!(
        tx_transition_alert(
            &tx,
            now,
            Revision::new(1),
            cmd,
            "al-absent",
            AlertState::Resolved
        ),
        Err(StoreError::NotFound(_))
    ));
    assert!(matches!(
        tx_transition_alert(
            &tx,
            now,
            Revision::new(9),
            cmd,
            "al-block",
            AlertState::Resolved
        ),
        Err(StoreError::RevisionConflict { .. })
    ));

    let r2 = tx_transition_alert(
        &tx,
        now,
        Revision::new(1),
        cmd,
        "al-block",
        AlertState::Acknowledged,
    )
    .unwrap();
    assert_eq!(r2, Revision::new(2));
    let r3 = tx_transition_alert(
        &tx,
        TimestampMs::new(now.as_i64() + 500),
        r2,
        cmd,
        "al-block",
        AlertState::Resolved,
    )
    .unwrap();
    assert_eq!(r3, Revision::new(3));

    // Une alerte bloquante resolue ne force plus le contournement de filtre.
    let after_resolve = list_alerts_conn(
        &tx,
        &ListAlertsFilter {
            project_id: Some(p1),
            state: Some(AlertState::Active),
            severity: Some(AlertSeverity::Warning),
            include_blocking_regardless_of_filter: true,
        },
    )
    .unwrap();
    assert!(after_resolve.is_empty());
}
