// SPDX-License-Identifier: Apache-2.0
//! Wire-level pagination controls for run projections and workspace inventory.
#![allow(
    clippy::default_trait_access,
    clippy::indexing_slicing,
    clippy::manual_string_new,
    clippy::unwrap_used
)]
use unleash_domain::{ProjectId, Sha256Digest};
use unleash_protocol::{
    GitObjectFormat, GitObjectId, GitOperation, InventoryCoverageStatus, ListRunsPayload,
    ListWorktreesPayload, ListWorktreesResult, OperationBranch, OperationBranchProvenance,
    ReservedBranchOperation, RunPage, WorktreeContractViolation as Error, WorktreeDirty,
    WorktreeItem, WorktreeOwnership, from_json_str_strict as parse,
};

fn run(n: u64) -> String {
    format!(
        r#"{{"run_id":"00000000-0000-4000-8000-{n:012x}","mission_id":"00000000-0000-4000-8000-000000000001","workflow_version_id":"daily:7","state":"prepared","revision":1,"purpose":"operational"}}"#
    )
}
fn page(ids: &[u64], cursor: &str) -> String {
    let rows = ids.iter().copied().map(run).collect::<Vec<_>>().join(",");
    format!(
        r#"{{"project_id":"00000000-0000-4000-8000-000000000099","items":[{rows}],"next_cursor":{cursor},"coverage":{{"status":"complete"}}}}"#
    )
}
fn worktree(name: &str) -> WorktreeItem {
    WorktreeItem {
        path: name.to_owned(),
        head_oid: None,
        branch_ref: Some("refs/heads/été".into()),
        dirty: WorktreeDirty::Clean,
        operations: vec![],
        operations_complete: true,
        operation_branches: vec![],
        operation_branches_complete: true,
        ownership: WorktreeOwnership::Managed,
    }
}
fn inventory(paths: &[&str], cursor: Option<&str>) -> ListWorktreesResult {
    let items = paths.iter().map(|name| worktree(name)).collect::<Vec<_>>();
    ListWorktreesResult {
        project_id: ProjectId::from_u128(42),
        repo_id: "demo".into(),
        object_format: GitObjectFormat::Sha1,
        git_profile_digest: Sha256Digest::from_bytes(b"fixture"),
        observed_at: Default::default(),
        coverage: ListWorktreesResult::coverage_of(&items),
        items,
        next_cursor: cursor.map(String::from),
    }
}
#[test]
fn m338c_page_size_every_u16_and_defaults() {
    let req = parse::<ListRunsPayload>("{}").unwrap();
    assert_eq!(req.page_size(), 50);
    assert_eq!(req.opaque_cursor(), None);
    let mut w = ListWorktreesPayload {
        repo_id: "demo".into(),
        page_size: None,
        opaque_cursor: None,
    };
    assert_eq!(w.effective_page_size(), 50);
    assert!(w.validate().is_ok());
    for x in 0..=u16::MAX {
        w.page_size = Some(x);
        let allowed = (1..=100).contains(&x);
        assert_eq!(w.validate().is_ok(), allowed);
        let val = format!(r#"{{"page_size":{x}}}"#);
        assert_eq!(parse::<ListRunsPayload>(&val).is_ok(), allowed);
    }
    w.repo_id = "  ".into();
    w.page_size = Some(1);
    assert!(w.validate().is_err());
    for bad in ["null", "1.01", "-1", "false", "65536"] {
        assert!(parse::<ListRunsPayload>(&format!(r#"{{"page_size":{bad}}}"#)).is_err());
    }
}
#[test]
fn m338c_cursor_bounds_and_alphabet_match_requests() {
    for (s, ok) in [
        ("".into(), false),
        ("a".repeat(512), true),
        ("a".repeat(513), false),
        ("été".into(), false),
        ("p_0-9".into(), true),
        ("a b".into(), false),
    ] {
        let w = ListWorktreesPayload {
            repo_id: "demo".into(),
            page_size: Some(10),
            opaque_cursor: Some(s.clone()),
        };
        assert_eq!(w.validate().is_ok(), ok);
        let body = format!(r#"{{"opaque_cursor":"{s}"}}"#);
        assert_eq!(parse::<ListRunsPayload>(&body).is_ok(), ok);
        assert_eq!(
            parse::<RunPage>(&page(&[1], &format!(r#""{s}""#))).is_ok(),
            ok
        );
    }
    for ch in 0u8..=127 {
        let c = char::from(ch);
        let expected = matches!(c,'0'..='9'|'A'..='Z'|'a'..='z'|'-'|'_');
        assert_eq!(
            unleash_protocol::is_well_formed_cursor(&c.to_string()),
            expected
        );
    }
}
#[test]
fn m338c_last_run_page_and_revision_boundaries() {
    let first = page(&[1, 2], "null");
    let last = page(&[], "null");
    assert!(parse::<RunPage>(&last).is_ok());
    assert!(parse::<RunPage>(&page(&[], r#""more""#)).is_err());
    assert!(parse::<RunPage>(&first.replace("\"next_cursor\":null,", "")).is_err());
    assert!(parse::<RunPage>(&first.replace("daily:7", "")).is_err());
    assert!(
        parse::<RunPage>(&first.replace(
            "00000000-0000-4000-8000-000000000099",
            "00000000-0000-0000-0000-000000000000"
        ))
        .is_err()
    );
    assert!(
        parse::<RunPage>(&first.replace("\"revision\":1", "\"revision\":9007199254740991")).is_ok()
    );
    assert!(
        parse::<RunPage>(&first.replace("\"revision\":1", "\"revision\":9007199254740992"))
            .is_err()
    );
    for n in [1u64, 99, 100, 101] {
        let ids = (1..=n).collect::<Vec<_>>();
        assert_eq!(parse::<RunPage>(&page(&ids, "null")).is_ok(), n <= 100);
    }
}
#[test]
fn m338c_complete_run_page_must_be_sorted() {
    assert!(parse::<RunPage>(&page(&[17, 18], "null")).is_ok());
    assert!(
        parse::<RunPage>(&page(&[18, 17], "null")).is_err(),
        "descending page accepted as complete"
    );
}
#[test]
fn m338c_complete_run_page_cannot_duplicate_a_run() {
    assert!(
        parse::<RunPage>(&page(&[17, 17], "null")).is_err(),
        "same run twice in a complete page"
    );
}
#[test]
fn m338c_worktree_response_cursor_must_be_reusable() {
    let mut failures = Vec::new();
    for cursor in [
        "".into(),
        "x".repeat(513),
        "space inside".into(),
        "é".into(),
    ] {
        let inv = inventory(&["/sample/a"], Some(&cursor));
        let next = ListWorktreesPayload {
            repo_id: inv.repo_id.clone(),
            page_size: Some(50),
            opaque_cursor: inv.next_cursor.clone(),
        };
        if inv.check_contract(inv.project_id, "demo", 50).is_ok() && next.validate().is_err() {
            failures.push(cursor.len());
        }
    }
    assert!(
        failures.is_empty(),
        "accepted responses returning unusable cursors of lengths {failures:?}"
    );
}
#[test]
fn m338c_worktree_page_identity_contract() {
    let mut inv = inventory(&["a", "b"], Some("next"));
    let p = inv.project_id;
    assert!(inv.check_contract(p, "demo", 2).is_ok());
    assert_eq!(
        inv.check_contract(ProjectId::from_u128(43), "demo", 2),
        Err(Error::ProjectMismatch)
    );
    assert_eq!(inv.check_contract(p, "other", 2), Err(Error::RepoMismatch));
    assert_eq!(inv.check_contract(p, "demo", 1), Err(Error::PageOverflow));
    inv.items[0].path.clear();
    assert_eq!(inv.check_contract(p, "demo", 2), Err(Error::EmptyPath));
    inv.items[0].path = "b".into();
    assert_eq!(inv.check_contract(p, "demo", 2), Err(Error::UnsortedPaths));
    inv.items[0].path = "a".into();
    inv.items[0].dirty = WorktreeDirty::Unknown;
    assert_eq!(
        inv.check_contract(p, "demo", 2),
        Err(Error::CoverageTooOptimistic)
    );
    inv.coverage = ListWorktreesResult::coverage_of(&inv.items);
    assert_eq!(inv.coverage.status, InventoryCoverageStatus::Incomplete);
    assert!(inv.check_contract(p, "demo", 2).is_ok());
    inv.items.clear();
    assert_eq!(
        inv.check_contract(p, "demo", 2),
        Err(Error::UnexpectedCursor)
    );
    inv.next_cursor = None;
    assert!(inv.check_contract(p, "demo", 2).is_ok());
}
#[test]
fn m338c_worktree_empty_identity_and_incomplete_operations() {
    let mut w = worktree("a");
    let sha1 = GitObjectFormat::Sha1;
    let sha256 = GitObjectFormat::Sha256;
    w.branch_ref = None;
    assert_eq!(w.check_contract(sha1), Err(Error::MissingIdentity));
    for fmt in [sha1, sha256] {
        for value in ["a", "0", "g", "A", "9"] {
            let hex = value.repeat(fmt.hex_len());
            let oid = GitObjectId::parse(fmt, &hex);
            assert_eq!(oid.is_ok(), matches!(value, "a" | "0" | "9"));
            if let Ok(oid) = oid {
                assert_eq!(oid.is_null(), value == "0");
                w.head_oid = Some(oid);
                assert!(w.check_contract(fmt).is_ok());
            }
            assert!(GitObjectId::parse(fmt, value).is_err());
        }
    }
    assert_eq!(w.check_contract(sha1), Err(Error::ObjectFormatMismatch));
    w.head_oid = None;
    for name in [
        "",
        "refs/heads/",
        "refs/heads/a\nnext",
        "refs/heads/a\u{2028}b",
        "main",
    ] {
        w.branch_ref = Some(name.to_owned());
        assert_eq!(w.check_contract(sha1), Err(Error::InvalidBranchRef));
    }
    w.branch_ref = Some("refs/heads/demo".to_owned());
    for x in [vec![GitOperation::Merge; 2], vec![GitOperation::Merge; 5]] {
        w.operations = x;
        assert_eq!(w.check_contract(sha1), Err(Error::InvalidOperations));
    }
    for (op, key, origin) in [
        (
            GitOperation::Rebase,
            ReservedBranchOperation::Rebase,
            OperationBranchProvenance::RebaseMetadata,
        ),
        (
            GitOperation::Bisect,
            ReservedBranchOperation::Bisect,
            OperationBranchProvenance::BisectMetadata,
        ),
    ] {
        w.operation_branches.clear();
        w.operations = vec![op];
        assert_eq!(
            w.check_contract(sha1),
            Err(Error::InconsistentOperationBranch)
        );
        w.operation_branches_complete = false;
        assert!(w.is_uncertain() && w.is_branch_observation_uncertain());
        assert!(w.check_contract(sha1).is_ok());
        w.operation_branches_complete = true;
        let association = OperationBranch {
            operation: key,
            branch_ref: "refs/heads/demo".into(),
            provenance: origin,
        };
        w.operation_branches = vec![association.clone()];
        assert!(!w.is_uncertain() && !w.is_branch_observation_uncertain());
        assert!(w.check_contract(sha1).is_ok());
        w.operation_branches[0].branch_ref = "demo".into();
        assert_eq!(
            w.check_contract(sha1),
            Err(Error::InconsistentOperationBranch)
        );
        w.operation_branches[0].branch_ref = "refs/heads/demo".into();
        w.operation_branches[0].provenance = match op {
            GitOperation::Rebase => OperationBranchProvenance::BisectMetadata,
            _ => OperationBranchProvenance::RebaseMetadata,
        };
        assert_eq!(
            w.check_contract(sha1),
            Err(Error::InconsistentOperationBranch)
        );
        w.operation_branches[0].provenance = origin;
        w.operations.clear();
        assert_eq!(
            w.check_contract(sha1),
            Err(Error::InconsistentOperationBranch)
        );
        w.operations = vec![op];
        w.operation_branches = vec![association.clone(); 2];
        assert_eq!(
            w.check_contract(sha1),
            Err(Error::InconsistentOperationBranch)
        );
        w.operation_branches = vec![association; 3];
        assert_eq!(
            w.check_contract(sha1),
            Err(Error::InconsistentOperationBranch)
        );
    }
    w.operations_complete = false;
    assert!(w.is_uncertain() && w.is_branch_observation_uncertain());
}
