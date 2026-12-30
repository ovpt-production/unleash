// SPDX-License-Identifier: Apache-2.0
//! Mandat M314 — Tests défensifs permanents pour `unleash-aifm-bootstrap`
//! (Axe 8 : rejet déterministe des arguments cross-workspace / cross-tenant hallucinés).

#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    clippy::too_many_lines,
    clippy::doc_markdown
)]

use unleash_aifm_bootstrap::{BootstrapError, DataWorkspaceScope};
use uuid::Uuid;

/// H15 (Axe 8 — PROTEGE_TEST_AJOUTE) : un argument d'outil halluciné ou injecté référençant un
/// autre workspace ou un autre tenant est rejeté localement avant tout appel réseau.
#[test]
fn m314_h15_workspace_scope_blocks_hallucinated_cross_workspace_and_cross_tenant_targets() {
    let tenant_a = Uuid::from_u128(0xaaaa_1111_2222_4333_8444_5555_6666_7777);
    let tenant_b = Uuid::from_u128(0xbbbb_1111_2222_4333_8444_5555_6666_7777);
    let ws_finance = Uuid::from_u128(0x1111_1111_1111_4111_8111_1111_1111_1111);
    let ws_hr = Uuid::from_u128(0x2222_2222_2222_4222_8222_2222_2222_2222);
    let ws_public = Uuid::from_u128(0x3333_3333_3333_4333_8333_3333_3333_3333);

    let scope = DataWorkspaceScope::new(ws_finance, "ws-finance", true, Some(ws_public))
        .expect("valid workspace scope");

    // 1. Hallucination / injection cross-workspace (UUID ou slug) -> rejet déterministe.
    assert!(matches!(
        scope.enforce_target_workspace(Some(ws_hr), None, false),
        Err(BootstrapError::ConfigValidation { .. })
    ));
    assert!(matches!(
        scope.enforce_target_workspace(None, Some("ws-hr"), false),
        Err(BootstrapError::ConfigValidation { .. })
    ));
    assert!(matches!(
        scope.enforce_target_workspace(Some(Uuid::nil()), None, false),
        Err(BootstrapError::ConfigValidation { .. })
    ));

    // 2. Écriture sur le workspace `public` toujours refusée même quand la lecture publique est active.
    assert!(matches!(
        scope.enforce_target_workspace(Some(ws_public), Some("public"), true),
        Err(BootstrapError::ConfigValidation { .. })
    ));

    // 3. Reprise checkpoint cross-tenant ou cross-workspace -> IntegrityViolation.
    assert!(matches!(
        scope.verify_checkpoint_identity(
            Some(tenant_a),
            Some(&tenant_b.hyphenated().to_string()),
            Some(&ws_finance.hyphenated().to_string()),
        ),
        Err(BootstrapError::IntegrityViolation { .. })
    ));
    assert!(matches!(
        scope.verify_checkpoint_identity(
            Some(tenant_a),
            Some(&tenant_a.hyphenated().to_string()),
            Some(&ws_hr.hyphenated().to_string()),
        ),
        Err(BootstrapError::IntegrityViolation { .. })
    ));
}
