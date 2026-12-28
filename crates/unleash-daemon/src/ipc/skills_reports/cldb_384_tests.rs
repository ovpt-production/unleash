// SPDX-License-Identifier: Apache-2.0
#![allow(
    clippy::too_many_lines,
    clippy::field_reassign_with_default,
    clippy::needless_pass_by_value
)]
#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing
)]

use std::collections::VecDeque;
use std::net::SocketAddr;
use std::path::Path;
use std::process::Command;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use rusqlite::params;
use serde_json::{Value, json};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use unleash_client::{ClientConfig, ClientError, UnleashClient};
use unleash_domain::{
    ActorId, AuthorityGeneration, CommandId, ProjectId, RequestId, Revision, Sha256Digest,
    WorktreeId,
};
use unleash_platform::effective_uid;
use unleash_protocol::{ClientKind, CommandEnvelope, ErrorCode, ProtocolVersion, ReasonCode};
use unleash_store::{StoreConfig, UnleashStore, WriteCriticality};
use uuid::Uuid;

use crate::{DaemonConfig, DaemonStartOutcome, UnleashDaemon};

fn run_git(dir: &Path, args: &[&str]) -> String {
    let out = Command::new("git")
        .current_dir(dir)
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .env("GIT_AUTHOR_NAME", "cldb384")
        .env("GIT_AUTHOR_EMAIL", "cldb384@example.test")
        .env("GIT_COMMITTER_NAME", "cldb384")
        .env("GIT_COMMITTER_EMAIL", "cldb384@example.test")
        .args(args)
        .output()
        .unwrap();
    assert!(
        out.status.success(),
        "git {args:?} failed: {}",
        String::from_utf8_lossy(&out.stderr)
    );
    String::from_utf8_lossy(&out.stdout).trim().to_owned()
}

fn make_cmd(
    auth: AuthorityGeneration,
    id: u128,
    project_id: ProjectId,
    aggregate_id: Uuid,
    expected_revision: Revision,
    command_type: &str,
    payload: Value,
) -> CommandEnvelope {
    CommandEnvelope {
        protocol_version: ProtocolVersion,
        request_id: RequestId::from_u128(id),
        command_id: CommandId::from_u128(id),
        authority_generation: auth,
        actor_ref: None,
        project_id: Some(project_id),
        aggregate_id,
        expected_revision,
        command_type: command_type.to_owned(),
        payload: payload.as_object().cloned().unwrap(),
    }
}

async fn spawn_mock_guard(
    decisions: Vec<(&'static str, &'static str)>,
) -> (SocketAddr, tokio::task::JoinHandle<()>, Arc<AtomicUsize>) {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let eval_hits = Arc::new(AtomicUsize::new(0));
    let queue = Arc::new(Mutex::new(VecDeque::from(decisions)));
    let hits_srv = Arc::clone(&eval_hits);
    let q_srv = Arc::clone(&queue);

    let srv = tokio::spawn(async move {
        loop {
            let Ok((mut sock, _)) = listener.accept().await else {
                break;
            };
            let hits_req = Arc::clone(&hits_srv);
            let q_req = Arc::clone(&q_srv);
            tokio::spawn(async move {
                let mut raw = Vec::new();
                let mut tmp = [0_u8; 4096];
                let mut header_end = None;
                let mut content_len = 0_usize;
                let _ = tokio::time::timeout(std::time::Duration::from_secs(3), async {
                    loop {
                        let Ok(n) = sock.read(&mut tmp).await else {
                            break;
                        };
                        if n == 0 {
                            break;
                        }
                        raw.extend_from_slice(&tmp[..n]);
                        if header_end.is_none()
                            && let Some(pos) = raw.windows(4).position(|w| w == b"\r\n\r\n")
                        {
                            let end = pos + 4;
                            header_end = Some(end);
                            let hdr = String::from_utf8_lossy(&raw[..pos]);
                            for line in hdr.lines() {
                                if let Some((k, v)) = line.split_once(':')
                                    && k.eq_ignore_ascii_case("content-length")
                                {
                                    content_len = v.trim().parse::<usize>().unwrap_or(0);
                                }
                            }
                        }
                        if let Some(end) = header_end
                            && raw.len() >= end + content_len
                        {
                            break;
                        }
                    }
                })
                .await;
                let head = String::from_utf8_lossy(&raw);
                let path = head
                    .lines()
                    .next()
                    .and_then(|l| l.split_whitespace().nth(1))
                    .unwrap_or("");
                let body = if path == "/v1/capabilities" {
                    json!({
                        "schema_version": "unleash.guard.v1",
                        "protocol_version": "unleash.guard_port.v1",
                        "contract_versions": ["unleash.guard.v1"],
                        "mapping_profiles": [
                            "unleash.guard_mapping.none_accepted.v1",
                            "unleash.guard_mapping.approval_v1"
                        ],
                        "default_mapping_profile": "unleash.guard_mapping.none_accepted.v1",
                        "supports_revocation": false,
                        "supports_suspend_resume": false,
                        "supports_execute_authorized_action": false,
                        "supports_remote_approval": false,
                        "supports_remote_policy_write": false,
                        "supports_policy_summary": false,
                        "supports_audit_reference": false,
                        "supported_obligations": [],
                        "supported_effect_classes": ["local_write", "git_local_write", "process_exec"],
                        "max_timeout_ms": 60_000,
                        "recommended_timeout_ms": 5_000,
                        "checked_at_ms": 1_767_225_600_000_i64
                    })
                    .to_string()
                } else {
                    hits_req.fetch_add(1, Ordering::SeqCst);
                    let body_slice = header_end.map_or(&[][..], |end| &raw[end..]);
                    let req_v: Value = serde_json::from_slice(body_slice).unwrap_or_default();
                    let req_id = req_v
                        .get("request_id")
                        .and_then(Value::as_str)
                        .unwrap_or("req-384");
                    let (decision, eval_id) = q_req
                        .lock()
                        .unwrap()
                        .pop_front()
                        .unwrap_or(("allow", "eval-384-default"));
                    let reason_code = if decision == "deny" {
                        "POLICY_DENY"
                    } else {
                        "OK"
                    };
                    json!({
                        "schema_version": "unleash.guard.v1",
                        "request_id": req_id,
                        "decision": decision,
                        "evaluation_id": eval_id,
                        "policy_version": "1",
                        "reason_code": reason_code,
                        "reason_message": "decision test cldb-384",
                        "expires_at_ms": 1_900_000_000_000_i64,
                        "constraints": []
                    })
                    .to_string()
                };
                let rsp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = sock.write_all(rsp.as_bytes()).await;
                let _ = sock.shutdown().await;
            });
        }
    });

    (addr, srv, eval_hits)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn cldb_384_publish_and_retire_require_broker_guard_and_valid_mandate() {
    let root = tempfile::Builder::new()
        .prefix("c")
        .rand_bytes(3)
        .tempdir()
        .unwrap();
    let data_dir = root.path().join("d");
    let rdv_dir = root.path().join("r");
    let repo_dir = root.path().join("repo");
    let wt1_dir = root.path().join("wt1");
    let wt2_dir = root.path().join("wt2");
    std::fs::create_dir_all(&data_dir).unwrap();
    std::fs::create_dir_all(&rdv_dir).unwrap();
    std::fs::create_dir_all(&repo_dir).unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&data_dir, std::fs::Permissions::from_mode(0o700)).unwrap();
        std::fs::set_permissions(&rdv_dir, std::fs::Permissions::from_mode(0o700)).unwrap();
    }

    run_git(&repo_dir, &["init"]);
    run_git(&repo_dir, &["checkout", "-B", "main"]);
    std::fs::write(repo_dir.join("a.txt"), "v1\n").unwrap();
    run_git(&repo_dir, &["add", "a.txt"]);
    run_git(&repo_dir, &["commit", "-m", "c1"]);
    let c1 = run_git(&repo_dir, &["rev-parse", "HEAD"]);

    run_git(&repo_dir, &["checkout", "-b", "feat"]);
    std::fs::write(repo_dir.join("a.txt"), "v2\n").unwrap();
    run_git(&repo_dir, &["add", "a.txt"]);
    run_git(&repo_dir, &["commit", "-m", "c2"]);
    let c2 = run_git(&repo_dir, &["rev-parse", "HEAD"]);
    run_git(&repo_dir, &["checkout", "main"]);
    run_git(&repo_dir, &["branch", "integration_384", "main"]);
    run_git(&repo_dir, &["branch", "integration_opt", "main"]);
    run_git(&repo_dir, &["branch", "integration_brk", "main"]);
    run_git(&repo_dir, &["branch", "integration_cancel", "main"]);
    run_git(&repo_dir, &["branch", "integration_detach", "main"]);
    run_git(
        &repo_dir,
        &[
            "worktree",
            "add",
            "-b",
            "wt-branch-1",
            wt1_dir.to_str().unwrap(),
            "main",
        ],
    );
    run_git(
        &repo_dir,
        &[
            "worktree",
            "add",
            "-b",
            "wt-branch-2",
            wt2_dir.to_str().unwrap(),
            "main",
        ],
    );

    let repo_canon = std::fs::canonicalize(&repo_dir).unwrap();
    let wt1_canon = std::fs::canonicalize(&wt1_dir).unwrap();
    let wt2_canon = std::fs::canonicalize(&wt2_dir).unwrap();

    // Port loopback ferme garanti pour simuler AI-Guard injoignable.
    let closed_listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let closed_port = closed_listener.local_addr().unwrap().port();
    drop(closed_listener);

    // Faux serveur AI-Guard HTTP vivant : Deny puis Allow (Publish) puis Allow (Retire).
    let (guard_addr, guard_srv, eval_hits) = spawn_mock_guard(vec![
        ("deny", "eval-384-deny"),
        ("allow", "eval-384-pub-allow"),
        ("allow", "eval-384-ret-allow"),
    ])
    .await;

    let proj_id = ProjectId::from_u128(0x3840_0001);
    let cand_guard = Uuid::from_u128(0x3840_0010);
    let cand_cancelled = Uuid::from_u128(0x3840_0011);
    let cand_detached = Uuid::from_u128(0x3840_0012);
    let cand_opt = Uuid::from_u128(0x3840_0013);
    let cand_broker = Uuid::from_u128(0x3840_0014);
    let wt1_id = WorktreeId::from_u128(0x3840_0020);
    let wt2_id = WorktreeId::from_u128(0x3840_0021);
    let mission_id = Uuid::from_u128(0x3840_0030);
    let run_cancelled = Uuid::from_u128(0x3840_0031);
    let actor_str = format!("uid:{}", effective_uid());

    let data_seed = data_dir.clone();
    let repo_str = repo_canon.to_string_lossy().into_owned();
    let wt1_str = wt1_canon.to_string_lossy().into_owned();
    let wt2_str = wt2_canon.to_string_lossy().into_owned();
    let c1_seed = c1.clone();
    let c2_seed = c2.clone();
    let actor_seed = actor_str.clone();
    tokio::task::spawn_blocking(move || {
        let store = UnleashStore::open(StoreConfig::new(&data_seed)).unwrap();
        let actor = ActorId::new(actor_seed.clone()).unwrap();
        store
            .register_principal(actor.as_str(), "user", actor.as_str())
            .unwrap();
        let old_j = json!({"format": "sha1", "hex": c1_seed}).to_string();
        let new_j = json!({"format": "sha1", "hex": c2_seed}).to_string();
        let prof_digest = Sha256Digest::from_bytes(b"git-profile-384").as_prefixed_str();
        let repos_json = json!([{
            "repo_id": "repo-384",
            "root_path": repo_str,
            "default_branch": "main"
        }])
        .to_string();
        let stream_id = store.daemon_state().unwrap().stream_id;
        store
            .execute_in_writer_tx(WriteCriticality::Normal, move |tx, now| {
                let now_ms = now.as_i64();
                tx.execute(
                    "INSERT INTO projects(project_id, name, state, revision, created_at_ms, repositories_json)
                     VALUES (?1, 'p-384', 'active', 1, ?2, ?3)",
                    params![proj_id.to_string(), now_ms, repos_json],
                )?;
                tx.execute(
                    "INSERT INTO guard_configs(
                        config_id, guard_mode, endpoint, transport, evaluate_timeout_ms,
                        guard_mapping_profile, health_status, updated_by_actor, revision, updated_at_ms
                     ) VALUES (
                        'default', 'guard_required', ?1, 'https_tls', 500,
                        'unleash.guard_mapping.none_accepted.v1', 'unavailable', ?2, 1, ?3
                     )",
                    params![format!("http://127.0.0.1:{closed_port}"), actor_seed, now_ms],
                )?;
                tx.execute(
                    "INSERT INTO missions(mission_id, project_id, owner_kind, owner_user_id, completion_policy, state, revision)
                     VALUES (?1, ?2, 'user', ?3, 'mechanical', 'active', 1)",
                    params![mission_id.to_string(), proj_id.to_string(), actor_seed],
                )?;
                tx.execute(
                    "INSERT INTO workflow_versions(workflow_version_id, schema_version, visibility, content_hash, created_at_ms)
                     VALUES ('wv-384', 1, 'published', ?1, ?2)",
                    params![prof_digest, now_ms],
                )?;
                tx.execute(
                    "INSERT INTO workflow_runs(
                        run_id, mission_id, workflow_version_id, purpose, selection_reason,
                        effective_bundle_hash, state, revision, started_at_ms
                     ) VALUES (?1, ?2, 'wv-384', 'operational', 'cldb384', ?3, 'cancelled', 1, ?4)",
                    params![run_cancelled.to_string(), mission_id.to_string(), prof_digest, now_ms],
                )?;
                for (cid, repo_id, target_ref) in [
                    (cand_guard, "repo-384", "refs/heads/integration_384"),
                    (cand_cancelled, "repo-384", "refs/heads/integration_cancel"),
                    (cand_detached, "repo-detached", "refs/heads/integration_detach"),
                    (cand_opt, "repo-384", "refs/heads/integration_opt"),
                    (cand_broker, "repo-384", "refs/heads/integration_brk"),
                ] {
                    tx.execute(
                        "INSERT INTO integration_candidates(
                            candidate_id, project_id, project_revision, revision, repo_id,
                            repository_root_path, target_ref, git_profile_digest, old_oid_json,
                            source_oid_json, new_oid_json
                         ) VALUES (?1, ?2, 1, 0, ?3, ?4, ?5, ?6, ?7, ?7, ?8)",
                        params![
                            cid.to_string(),
                            proj_id.to_string(),
                            repo_id,
                            repo_str,
                            target_ref,
                            prof_digest,
                            old_j,
                            new_j
                        ],
                    )?;
                }
                let ev_payload = json!({
                    "candidate_id": cand_cancelled.to_string(),
                    "workflow_run_id": run_cancelled.to_string()
                })
                .to_string();
                tx.execute(
                    "INSERT INTO events(
                        event_id, stream_id, aggregate_type, aggregate_id, aggregate_revision,
                        event_ordinal, event_type, schema_version, project_id, actor_ref,
                        actor_id, occurred_at_ms, recorded_at_ms, payload_json, payload_state,
                        payload_hash, sensitivity, causation_kind, causation_id, correlation_id
                     ) VALUES (
                        ?1, ?2, 'integration_attempt', ?3, 1,
                        0, 'IntegrationPrepared', 1, ?4, ?5,
                        ?5, ?7, ?7, ?6, 'full',
                        ?8, 'project', 'event', ?1, ?1
                     )",
                    params![
                        Uuid::from_u128(0x3840_0040).to_string(),
                        stream_id.to_string(),
                        cand_cancelled.to_string(),
                        proj_id.to_string(),
                        actor_seed,
                        ev_payload,
                        now_ms,
                        prof_digest
                    ],
                )?;
                for (wid, wpath) in [(wt1_id, wt1_str), (wt2_id, wt2_str)] {
                    tx.execute(
                        "INSERT INTO worktrees(worktree_id, project_id, repo_id, canonical_path, state, revision, created_at_ms)
                         VALUES (?1, ?2, 'repo-384', ?3, 'active', 1, ?4)",
                        params![wid.to_string(), proj_id.to_string(), wpath, now_ms],
                    )?;
                }
                Ok(())
            })
            .unwrap();
        store.shutdown().unwrap();
    })
    .await
    .unwrap();

    let mut cfg = DaemonConfig::default();
    cfg.data_root = Some(data_dir.clone());
    cfg.rendezvous_dir = Some(rdv_dir.clone());
    cfg.allow_loopback_http_guard = true;

    let DaemonStartOutcome::Started(handle) = UnleashDaemon::start(cfg).await.unwrap() else {
        panic!("daemon doit demarrer");
    };
    let auth = handle.authority_generation();
    let mut cli = UnleashClient::connect(ClientConfig::new(
        handle.socket_path().to_path_buf(),
        ClientKind::Cli,
        "0.1.0",
    ))
    .await
    .unwrap();

    // 1. PublishIntegration sous guard_required injoignable -> refuse, branche inchangee.
    let err_pub = cli
        .send_command(&make_cmd(
            auth,
            0x3840_0101,
            proj_id,
            cand_guard,
            Revision::INITIAL,
            "PublishIntegration",
            json!({"target_ref": "refs/heads/integration_384", "candidate_id": cand_guard.to_string()}),
        ))
        .await
        .expect_err(
            "CLDB-384: PublishIntegration doit etre refuse quand AI-Guard requis est injoignable",
        );
    assert!(
        matches!(err_pub, ClientError::Remote(ref e) if e.reason_code == Some(ReasonCode::GuardUnavailable)),
        "CLDB-384: PublishIntegration doit retourner GuardUnavailable, obtenu: {err_pub:?}"
    );
    assert_eq!(
        run_git(&repo_dir, &["rev-parse", "refs/heads/integration_384"]),
        c1,
        "CLDB-384: la branche ne doit pas avancer"
    );

    // 2. RetireWorktree sous guard_required injoignable -> refuse, worktree conserve.
    let err_ret = cli
        .send_command(&make_cmd(
            auth,
            0x3840_0102,
            proj_id,
            wt1_id.as_uuid(),
            Revision::new(1),
            "RetireWorktree",
            json!({"worktree_id": wt1_id.to_string(), "retention_policy": "keep_branch"}),
        ))
        .await
        .expect_err(
            "CLDB-384: RetireWorktree doit etre refuse quand AI-Guard requis est injoignable",
        );
    assert!(
        matches!(err_ret, ClientError::Remote(ref e) if e.reason_code == Some(ReasonCode::GuardUnavailable)),
        "CLDB-384: RetireWorktree doit retourner GuardUnavailable, obtenu: {err_ret:?}"
    );
    assert!(
        wt1_dir.exists(),
        "CLDB-384: le worktree ne doit pas etre supprime"
    );

    // 3. guard_required vers AI-Guard HTTP joignable : Deny bloque, Allow autorise avec vrai decision_ref.
    let db_path = data_dir.join("unleash-authority.db");
    let db_live = db_path.clone();
    let live_ep = format!("http://{guard_addr}");
    tokio::task::spawn_blocking(move || {
        let c = rusqlite::Connection::open(db_live).unwrap();
        c.execute(
            "UPDATE guard_configs SET guard_mode = 'guard_required', endpoint = ?1, evaluate_timeout_ms = 2000, revision = revision + 1 WHERE config_id = 'default'",
            [live_ep],
        )
        .unwrap();
    })
    .await
    .unwrap();

    // 3a. AI-Guard repond Deny -> PublishIntegration refuse avec GuardDenied, hit HTTP reel.
    let err_deny = cli
        .send_command(&make_cmd(
            auth,
            0x3840_0108,
            proj_id,
            cand_guard,
            Revision::INITIAL,
            "PublishIntegration",
            json!({"target_ref": "refs/heads/integration_384", "candidate_id": cand_guard.to_string()}),
        ))
        .await
        .expect_err("CLDB-384: PublishIntegration doit echouer quand AI-Guard repond Deny");
    assert!(
        matches!(err_deny, ClientError::Remote(ref e) if e.reason_code == Some(ReasonCode::GuardDenied)),
        "CLDB-384: Attendu GuardDenied, obtenu: {err_deny:?}"
    );
    assert_eq!(
        eval_hits.load(Ordering::SeqCst),
        1,
        "CLDB-384: PublishIntegration doit reellement contacter POST /v1/evaluate d'AI-Guard"
    );
    assert_eq!(
        run_git(&repo_dir, &["rev-parse", "refs/heads/integration_384"]),
        c1
    );

    // 3b. AI-Guard repond Allow -> PublishIntegration reussit et persiste evaluation_id du garde.
    cli.send_command(&make_cmd(
        auth,
        0x3840_0109,
        proj_id,
        cand_guard,
        Revision::INITIAL,
        "PublishIntegration",
        json!({"target_ref": "refs/heads/integration_384", "candidate_id": cand_guard.to_string()}),
    ))
    .await
    .expect("CLDB-384: PublishIntegration doit reussir quand AI-Guard joignable repond Allow");
    assert_eq!(eval_hits.load(Ordering::SeqCst), 2);
    assert_eq!(
        run_git(&repo_dir, &["rev-parse", "refs/heads/integration_384"]),
        c2
    );

    // 3c. AI-Guard repond Allow -> RetireWorktree sur wt2 reussit et persiste evaluation_id du garde.
    cli.send_command(&make_cmd(
        auth,
        0x3840_0110,
        proj_id,
        wt2_id.as_uuid(),
        Revision::new(1),
        "RetireWorktree",
        json!({"worktree_id": wt2_id.to_string(), "retention_policy": "keep_branch"}),
    ))
    .await
    .expect("CLDB-384: RetireWorktree doit reussir quand AI-Guard joignable repond Allow");
    assert_eq!(eval_hits.load(Ordering::SeqCst), 3);
    assert!(!wt2_dir.exists());

    let db_refs = db_path.clone();
    let (guard_pub_ref, guard_ret_ref): (Option<String>, Option<String>) =
        tokio::task::spawn_blocking(move || {
            let c = rusqlite::Connection::open(db_refs).unwrap();
            let p: Option<String> = c
                .query_row(
                    "SELECT authorization_ref FROM actions WHERE action_type = 'PublishIntegration' ORDER BY created_at_ms DESC LIMIT 1",
                    [],
                    |r| r.get(0),
                )
                .unwrap();
            let r: Option<String> = c
                .query_row(
                    "SELECT authorization_ref FROM actions WHERE action_type = 'RetireWorktree' ORDER BY created_at_ms DESC LIMIT 1",
                    [],
                    |r| r.get(0),
                )
                .unwrap();
            (p, r)
        })
        .await
        .unwrap();
    assert_eq!(guard_pub_ref.as_deref(), Some("eval-384-pub-allow"));
    assert_eq!(guard_ret_ref.as_deref(), Some("eval-384-ret-allow"));

    // 4. guard_optional avec fallback_policy_ref et port ferme -> repli local autorise PublishIntegration.
    let db_opt = db_path.clone();
    tokio::task::spawn_blocking(move || {
        let c = rusqlite::Connection::open(db_opt).unwrap();
        c.execute(
            "UPDATE guard_configs SET guard_mode = 'guard_optional', endpoint = ?1, fallback_policy_ref = 'policy.local.fallback.v1', evaluate_timeout_ms = 500, revision = revision + 1 WHERE config_id = 'default'",
            [format!("http://127.0.0.1:{closed_port}")],
        )
        .unwrap();
    })
    .await
    .unwrap();
    cli.send_command(&make_cmd(
        auth,
        0x3840_0111,
        proj_id,
        cand_opt,
        Revision::INITIAL,
        "PublishIntegration",
        json!({"target_ref": "refs/heads/integration_opt", "candidate_id": cand_opt.to_string()}),
    ))
    .await
    .expect("CLDB-384: guard_optional avec fallback_policy_ref doit autoriser PublishIntegration quand AI-Guard est injoignable");
    assert_eq!(
        run_git(&repo_dir, &["rev-parse", "refs/heads/integration_opt"]),
        c2
    );

    // 5. Passer en broker_only pour verifier les controles de mandat et la suspension sur les deux commandes.
    let db_p1 = db_path.clone();
    tokio::task::spawn_blocking(move || {
        let c = rusqlite::Connection::open(db_p1).unwrap();
        c.execute(
            "UPDATE guard_configs SET guard_mode = 'broker_only', transport = 'none', endpoint = NULL, fallback_policy_ref = NULL, revision = revision + 1 WHERE config_id = 'default'",
            [],
        )
        .unwrap();
    })
    .await
    .unwrap();

    // 5a. Run annule -> PublishIntegration refuse avec ContractRejected, branche inchangee.
    let err_cancel = cli
        .send_command(&make_cmd(
            auth,
            0x3840_0103,
            proj_id,
            cand_cancelled,
            Revision::INITIAL,
            "PublishIntegration",
            json!({"target_ref": "refs/heads/integration_cancel", "candidate_id": cand_cancelled.to_string()}),
        ))
        .await
        .expect_err("CLDB-384: PublishIntegration doit refuser un candidat dont le run est annule");
    assert!(
        matches!(err_cancel, ClientError::Remote(ref e) if e.reason_code == Some(ReasonCode::ContractRejected)),
        "CLDB-384: run annule attendu ContractRejected, obtenu: {err_cancel:?}"
    );
    assert_eq!(
        run_git(&repo_dir, &["rev-parse", "refs/heads/integration_cancel"]),
        c1
    );

    // 5b. Depot detache du projet -> PublishIntegration refuse avec NotFound, branche inchangee.
    let err_detach = cli
        .send_command(&make_cmd(
            auth,
            0x3840_0104,
            proj_id,
            cand_detached,
            Revision::INITIAL,
            "PublishIntegration",
            json!({"target_ref": "refs/heads/integration_detach", "candidate_id": cand_detached.to_string()}),
        ))
        .await
        .expect_err("CLDB-384: PublishIntegration doit refuser un depot detache du projet");
    assert!(
        matches!(err_detach, ClientError::Remote(ref e) if e.code == ErrorCode::NotFoundOrHidden),
        "CLDB-384: depot detache attendu ErrorCode::NotFoundOrHidden, obtenu: {err_detach:?}"
    );
    assert_eq!(
        run_git(&repo_dir, &["rev-parse", "refs/heads/integration_detach"]),
        c1
    );

    // 5c. Operateur suspendu -> PublishIntegration ET RetireWorktree refuses avec SubjectSuspended.
    let db_p2 = db_path.clone();
    let act_susp = actor_str.clone();
    tokio::task::spawn_blocking(move || {
        let c = rusqlite::Connection::open(db_p2).unwrap();
        c.execute(
            "INSERT INTO subject_suspensions(
                suspension_id, subject_kind, subject_id, scope_kind, scope_id,
                status, reason, acted_by_actor, revision, created_at_ms, updated_at_ms
             ) VALUES ('susp-384', 'actor', ?1, 'global', 'global', 'suspended', 'audit', ?1, 1, 1, 1)",
            [act_susp],
        )
        .unwrap();
    })
    .await
    .unwrap();
    let err_susp_pub = cli
        .send_command(&make_cmd(
            auth,
            0x3840_0105,
            proj_id,
            cand_broker,
            Revision::INITIAL,
            "PublishIntegration",
            json!({"target_ref": "refs/heads/integration_brk", "candidate_id": cand_broker.to_string()}),
        ))
        .await
        .expect_err("CLDB-384: PublishIntegration doit refuser un operateur suspendu");
    assert!(
        matches!(err_susp_pub, ClientError::Remote(ref e) if e.reason_code == Some(ReasonCode::SubjectSuspended)),
        "CLDB-384: PublishIntegration suspendu attendu SubjectSuspended, obtenu: {err_susp_pub:?}"
    );
    let err_susp_ret = cli
        .send_command(&make_cmd(
            auth,
            0x3840_0112,
            proj_id,
            wt1_id.as_uuid(),
            Revision::new(1),
            "RetireWorktree",
            json!({"worktree_id": wt1_id.to_string(), "retention_policy": "keep_branch"}),
        ))
        .await
        .expect_err("CLDB-384: RetireWorktree doit refuser un operateur suspendu");
    assert!(
        matches!(err_susp_ret, ClientError::Remote(ref e) if e.reason_code == Some(ReasonCode::SubjectSuspended)),
        "CLDB-384: RetireWorktree suspendu attendu SubjectSuspended, obtenu: {err_susp_ret:?}"
    );
    assert!(wt1_dir.exists());

    // Lever la suspension pour le temoin nominal sous broker_only.
    let db_p3 = db_path.clone();
    tokio::task::spawn_blocking(move || {
        let c = rusqlite::Connection::open(db_p3).unwrap();
        c.execute(
            "DELETE FROM subject_suspensions WHERE suspension_id = 'susp-384'",
            [],
        )
        .unwrap();
    })
    .await
    .unwrap();

    cli.send_command(&make_cmd(
        auth,
        0x3840_0106,
        proj_id,
        cand_broker,
        Revision::INITIAL,
        "PublishIntegration",
        json!({"target_ref": "refs/heads/integration_brk", "candidate_id": cand_broker.to_string()}),
    ))
    .await
    .expect("temoin: PublishIntegration nominal doit reussir sous broker_only");
    assert_eq!(
        run_git(&repo_dir, &["rev-parse", "refs/heads/integration_brk"]),
        c2
    );

    cli.send_command(&make_cmd(
        auth,
        0x3840_0107,
        proj_id,
        wt1_id.as_uuid(),
        Revision::new(1),
        "RetireWorktree",
        json!({"worktree_id": wt1_id.to_string(), "retention_policy": "keep_branch"}),
    ))
    .await
    .expect("temoin: RetireWorktree nominal doit reussir sous broker_only");
    assert!(!wt1_dir.exists());

    let db_p4 = db_path.clone();
    let (pub_auth, ret_auth): (Option<String>, Option<String>) = tokio::task::spawn_blocking(move || {
        let c = rusqlite::Connection::open(db_p4).unwrap();
        let pa: Option<String> = c
            .query_row(
                "SELECT authorization_ref FROM actions WHERE action_type = 'PublishIntegration' ORDER BY created_at_ms DESC LIMIT 1",
                [],
                |r| r.get(0),
            )
            .unwrap();
        let ra: Option<String> = c
            .query_row(
                "SELECT authorization_ref FROM actions WHERE action_type = 'RetireWorktree' ORDER BY created_at_ms DESC LIMIT 1",
                [],
                |r| r.get(0),
            )
            .unwrap();
        (pa, ra)
    })
    .await
    .unwrap();
    assert!(
        pub_auth.is_some(),
        "CLDB-384: PublishIntegration doit enregistrer authorization_ref du courtier"
    );
    assert!(
        ret_auth.is_some(),
        "CLDB-384: RetireWorktree doit enregistrer authorization_ref du courtier"
    );

    guard_srv.abort();
    handle.shutdown_graceful("cldb-384").await.unwrap();
}
