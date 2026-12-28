// SPDX-License-Identifier: Apache-2.0

import { useEffect, useRef, useState } from "react";
import { Button } from "react-aria-components";
import { useRuntimeContext } from "../ipc/runtimeContext";
import type { AgentGovernance } from "./hierarchyData";
import { InlineConfirmDialog, type useSpaceCommand } from "../spaces/shared";
import { isOrchestrationCommandLocked } from "../spaces/useOrchestrationCommand";

const PROPAGATION_LABELS: ReadonlyMap<string, string> = new Map([
  ["local_only", "locale uniquement (aucun garde externe actif)"],
  ["propagated", "propagée au garde externe (portée distante confirmée)"],
  [
    "unnegotiated_warning",
    "locale uniquement — avertissement : propagation non négociée avec le garde distant",
  ],
  ["confirmed", "confirmée"],
  ["pending_propagation", "propagation en cours (prise en compte locale uniquement confirmée)"],
  ["failed", "échec de propagation (prise en compte locale uniquement confirmée)"],
  ["unconfirmed", "non confirmée (prise en compte locale uniquement confirmée)"],
]);

function formatPropagationState(state: string): string {
  return (
    PROPAGATION_LABELS.get(state) ??
    "état de propagation non reconnu (prise en compte locale uniquement confirmée)"
  );
}

export function AgentGovernanceActions({
  agentId,
  agentName = null,
  governance,
  globalGovernance,
  command,
  fresh,
  readOnly = false,
}: {
  agentId: string;
  agentName?: string | null;
  governance: AgentGovernance | null;
  globalGovernance: AgentGovernance | null;
  command: ReturnType<typeof useSpaceCommand>;
  fresh: boolean;
  readOnly?: boolean;
}) {
  const runtime = useRuntimeContext();
  const isReadOnly = readOnly || runtime.remoteSession?.read_only === true;
  const [reason, setReason] = useState("");
  const [confirmRevokeOpen, setConfirmRevokeOpen] = useState(false);
  const [revokeNotice, setRevokeNotice] = useState<string | null>(null);
  const openedRevisionRef = useRef<number | null>(null);
  const currentRevision = governance?.revision ?? null;
  const currentStatus = governance?.status ?? null;

  // AUI-4504 : si la révision ou le statut évolue pendant que la confirmation est ouverte,
  // fermer explicitement le dialogue et prévenir l’opérateur plutôt que de soumettre à l’aveugle.
  useEffect(() => {
    if (!confirmRevokeOpen) {
      openedRevisionRef.current = null;
      return;
    }
    if (
      currentStatus === "revoked" ||
      (openedRevisionRef.current !== null &&
        currentRevision !== null &&
        currentRevision !== openedRevisionRef.current)
    ) {
      setConfirmRevokeOpen(false);
      openedRevisionRef.current = null;
      setRevokeNotice(
        "L’état de cet agent a changé pendant l’actualisation : vérifiez sa fiche puis confirmez à nouveau si nécessaire.",
      );
    }
  }, [confirmRevokeOpen, currentRevision, currentStatus]);

  if (!governance) return null;
  const globalBlock = globalGovernance && globalGovernance.status !== "active";
  const locked =
    isReadOnly || !fresh || !reason.trim() || isOrchestrationCommandLocked(command.state);
  const lockReason = isReadOnly
    ? "Session en lecture seule : les modifications d’accès sont désactivées."
    : !fresh
      ? "Actualisation de l’état en cours avant toute modification."
      : !reason.trim()
        ? "Saisissez un motif obligatoire pour activer la modification d’accès."
        : isOrchestrationCommandLocked(command.state)
          ? "Une commande de gouvernance est déjà en cours."
          : null;
  const scopeLabel = governance.scopeKind === "global" ? "dans tous les projets" : "dans ce projet";
  const shortAgentId = agentId.slice(0, 8);
  const targetIdentity = agentName ? `${agentName} (${shortAgentId})` : `l’agent ${shortAgentId}`;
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
              disabled={isReadOnly}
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
                if (locked) return;
                setRevokeNotice(null);
                openedRevisionRef.current = governance.revision;
                setConfirmRevokeOpen(true);
              }}
            >
              Révoquer l’accès de cet agent
            </Button>
          </div>
          {revokeNotice ? (
            <p className="space-muted" role="status" data-testid="agent-revoke-notice">
              {revokeNotice}
            </p>
          ) : null}
          <InlineConfirmDialog
            open={confirmRevokeOpen && !isReadOnly}
            title={`Confirmer la révocation définitive de ${targetIdentity} ?`}
            description={
              !fresh
                ? `La révocation retire définitivement l’autorisation d’agir de ${targetIdentity} ${scopeLabel}. Actualisation de l’état en cours : patientez avant de confirmer.`
                : `La révocation retire définitivement l’autorisation d’agir de ${targetIdentity} ${scopeLabel}. Cette action est irréversible.`
            }
            confirmLabel="Confirmer la révocation de cet agent"
            isPending={!fresh || isOrchestrationCommandLocked(command.state)}
            testId="agent-revoke-confirm"
            onConfirm={() => {
              if (!fresh || locked) {
                setRevokeNotice(
                  "Actualisation en cours : patientez jusqu’à la fin de la relecture avant de confirmer la révocation.",
                );
                return;
              }
              setRevokeNotice(null);
              openedRevisionRef.current = null;
              setConfirmRevokeOpen(false);
              act("RevokeSubject");
            }}
            onCancel={() => {
              openedRevisionRef.current = null;
              setConfirmRevokeOpen(false);
            }}
          />
        </>
      ) : null}
      {governance.guardPropagationState ? (
        <p className="space-muted">
          Propagation AI-Guard · {formatPropagationState(governance.guardPropagationState)}
        </p>
      ) : null}
    </section>
  );
}
