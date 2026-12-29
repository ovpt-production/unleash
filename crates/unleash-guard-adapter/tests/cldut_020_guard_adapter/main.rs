// SPDX-License-Identifier: Apache-2.0
//! CLDUT-020 — Adaptateur AI-Guard : une décision ne compte que si elle est signée, encore valable
//! et liée exactement à la demande envoyée (REQ-SEC-007, REQ-SEC-008, REQ-SEC-010).
//!
//! `.claude/specs/ai-guard.md` : « Une réponse malformée est un échec, pas une autorisation. »

#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    clippy::too_many_lines
)]

mod approval;
mod decision;
mod negotiation;
mod revocation;
mod support;
mod transport;
