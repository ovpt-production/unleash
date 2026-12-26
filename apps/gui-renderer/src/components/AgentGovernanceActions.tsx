// SPDX-License-Identifier: Apache-2.0

import { useState } from "react";
import { Button } from "react-aria-components";
import type { AgentGovernance } from "./hierarchyData";
import { InlineConfirmDialog, formatEnumLabel, type useSpaceCommand } from "../spaces/shared";
import { isOrchestrationCommandLocked } from "../spaces/useOrchestrationCommand";

const PROPAGATION_LABELS: Readonly<Record<string, string>> = {
  local_only: "locale uniquement",
  confirmed: "confirmée",
  pending_propagation: "propagation en cours",
  failed: "échec de propagation",
  unconfirmed: "non confirmée",
};

export function AgentGovernanceActions({
  agentId,
  governance,
  globalGovernance,
  command,
  fresh,
}: {
  agentId: string;
  governance: AgentGovernance | null;
  globalGovernance: AgentGovernance | null;
  command: ReturnType<typeof useSpaceCommand>;
  fresh: boolean;
}) {
  const [reason, setReason] = useState("");
  const [confirmRevokeOpen, setConfirmRevokeOpen] = useState(false);
  if (!governance) return null;
  const globalBlock = globalGovernance && globalGovernance.status !== "active";
  const locked = !fresh || !reason.trim() || isOrchestrationCommandLocked(command.state);
  const lockReason = !fresh
    ? "Actualisation de l’état en cours avant toute modification."
    : !reason.trim()
      ? "Saisissez un motif obligatoire pour activer la modification d’accès."
      : isOrchestrationCommandLocked(command.state)
        ? "Une commande de gouvernance est déjà en cours."
        : null;
  function act(operation: "SuspendSubject" | "ResumeSubject" | "RevokeSubject") {
    if (!governance || locked) return;
    void command.submit(operation, {
      projectId: governance.scopeKind === "project" ? governance.scopeId : null,
      aggregateId: agentId,
      expectedRevision: governance.revision,
      payload: {
        subject_kind: "agent",
        subject_id: agentId,
        scope_kind: governance.scopeKind,
        scope_id: governance.scopeId,
        reason: reason.trim(),
      },
    });
  }
  return (
    <section className="hierarchy-governance" aria-label="Accès de cet agent">
      <h5>Accès de cet agent</h5>
      <p>
        {governance.status === "suspended"
          ? "Suspendu"
          : governance.status === "revoked"
            ? "Révoqué"
            : "Actif"}{" "}
        · {governance.scopeKind === "global" ? "Tous les projets" : "Ce projet"}
      </p>
      {governance.reason ? <p className="space-muted">{governance.reason}</p> : null}
      {globalBlock ? (
        <p className="space-muted">
          Une restriction globale s’applique également à cet agent ·{" "}
          {globalGovernance.status === "revoked" ? "révocation" : "suspension"}
          {globalGovernance.reason ? ` · ${globalGovernance.reason}` : ""}.
        </p>
      ) : null}
      {governance.status !== "revoked" ? (
        <>
          <label className="space-field">
            <span>Motif de la modification d’accès</span>
            <input
              className="control-input"
              required
              value={reason}
              placeholder="Motif obligatoire (audit de gouvernance)"
              onChange={(event) => {
                setReason(event.currentTarget.value);
              }}
            />
          </label>
          {lockReason ? <p className="space-muted">{lockReason}</p> : null}
          <div className="space-actions">
            {governance.status === "suspended" ? (
              <Button
                className="control-button"
                isDisabled={locked}
                onPress={() => {
                  act("ResumeSubject");
                }}
              >
                Reprendre cet agent
              </Button>
            ) : (
              <Button
                className="control-button"
                isDisabled={locked}
                onPress={() => {
                  act("SuspendSubject");
                }}
              >
                Suspendre cet agent
              </Button>
            )}
            <Button
              className="control-button control-button-danger"
              isDisabled={locked}
              onPress={() => {
                setConfirmRevokeOpen(true);
              }}
            >
              Révoquer l’accès de cet agent
            </Button>
          </div>
          <InlineConfirmDialog
            open={confirmRevokeOpen}
            title="Confirmer la révocation définitive ?"
            description={`La révocation retire l’autorisation d’agir ${governance.scopeKind === "global" ? "dans tous les projets" : "dans ce projet"}. Cette action est irréversible.`}
            confirmLabel="Confirmer la révocation de cet agent"
            testId="agent-revoke-confirm"
            onConfirm={() => {
              setConfirmRevokeOpen(false);
              act("RevokeSubject");
            }}
            onCancel={() => {
              setConfirmRevokeOpen(false);
            }}
          />
        </>
      ) : null}
      {governance.guardPropagationState ? (
        <p className="space-muted">
          Propagation AI-Guard ·{" "}
          {PROPAGATION_LABELS[governance.guardPropagationState] ??
            formatEnumLabel(governance.guardPropagationState)}
        </p>
      ) : null}
    </section>
  );
}
