// SPDX-License-Identifier: Apache-2.0

import { useEffect, useRef, useState } from "react";
import { Button } from "react-aria-components";
import { AiGuardBlockCta } from "./suite/AiGuardBlockCta";
import { useRuntimeContext } from "../ipc/runtimeContext";
import type { AgentGovernance } from "./hierarchyData";
import { InlineConfirmDialog, type useSpaceCommand } from "../spaces/shared";
import { isOrchestrationCommandLocked } from "../spaces/useOrchestrationCommand";
import { t, useI18n, createLocalizedMap } from "../i18n";

const PROPAGATION_LABELS: ReadonlyMap<string, string> = createLocalizedMap([
  ["local_only", "ui.components.AgentGovernanceActions.locale_uniquement_aucun_gard_36a151"],
  ["propagated", "ui.components.AgentGovernanceActions.propagee_au_garde_externe_po_8891e2"],
  [
    "unnegotiated_warning",
    "ui.components.AgentGovernanceActions.locale_uniquement_avertissem_a997b0",
  ],
  ["confirmed", "ui.components.AgentGovernanceActions.confirmee_225807"],
  [
    "pending_propagation",
    "ui.components.AgentGovernanceActions.propagation_en_cours_prise_e_4ae628",
  ],
  ["failed", "ui.components.AgentGovernanceActions.echec_de_propagation_prise_e_05c95d"],
  ["unconfirmed", "ui.components.AgentGovernanceActions.non_confirmee_prise_en_compt_c8fdeb"],
]);

function formatPropagationState(state: string): string {
  return (
    PROPAGATION_LABELS.get(state) ??
    t("ui.components.AgentGovernanceActions.etat_de_propagation_non_reco_817ef0")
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
  useI18n();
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
        t("ui.components.AgentGovernanceActions.l_etat_de_cet_agent_a_change_b103d8"),
      );
    }
  }, [confirmRevokeOpen, currentRevision, currentStatus]);

  if (!governance) return null;
  const globalBlock = globalGovernance && globalGovernance.status !== "active";
  const locked =
    isReadOnly || !fresh || !reason.trim() || isOrchestrationCommandLocked(command.state);
  const lockReason = isReadOnly
    ? t("ui.components.AgentGovernanceActions.session_en_lecture_seule_les_a390ef")
    : !fresh
      ? t("ui.components.AgentGovernanceActions.actualisation_de_l_etat_en_c_3bb218")
      : !reason.trim()
        ? t("ui.components.AgentGovernanceActions.saisissez_un_motif_obligatoi_ef72dc")
        : isOrchestrationCommandLocked(command.state)
          ? t("ui.components.AgentGovernanceActions.une_commande_de_gouvernance__ed0343")
          : null;
  const scopeLabel = governance.scopeKind === "global" ? "dans tous les projets" : "dans ce projet";
  const shortAgentId = agentId.slice(0, 8);
  const targetIdentity = agentName
    ? `${agentName} (${shortAgentId})`
    : t("ui.components.AgentGovernanceActions.l_agent_p0_8f4b65", { p0: shortAgentId });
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
    <section
      className="hierarchy-governance"
      aria-label={t("ui.components.AgentGovernanceActions.acces_de_cet_agent_14e902")}
    >
      <h5>{t("ui.components.AgentGovernanceActions.acces_de_cet_agent_14e902")}</h5>
      <p>
        {governance.status === "suspended"
          ? "Suspendu"
          : governance.status === "revoked"
            ? t("ui.components.AgentGovernanceActions.revoque_4298ba")
            : t("ui.components.AgentGovernanceActions.actif_2eb75f")}{" "}
        ·{" "}
        {governance.scopeKind === "global"
          ? t("ui.components.AgentGovernanceActions.tous_les_projets_92b88c")
          : "Ce projet"}
      </p>
      {governance.reason ? <p className="space-muted">{governance.reason}</p> : null}
      {globalBlock ? (
        <p className="space-muted">
          {t("ui.components.AgentGovernanceActions.une_restriction_globale_s_ap_0eb859")}{" "}
          {globalGovernance.status === "revoked"
            ? t("ui.components.AgentGovernanceActions.revocation_5b501a")
            : "suspension"}
          {globalGovernance.reason ? ` · ${globalGovernance.reason}` : ""}.
        </p>
      ) : null}
      {governance.status !== "revoked" ? (
        <>
          <label className="space-field">
            <span>
              {t("ui.components.AgentGovernanceActions.motif_de_la_modification_d_a_825aea")}
            </span>
            <input
              className="control-input"
              required
              disabled={isReadOnly}
              value={reason}
              placeholder={t(
                "ui.components.AgentGovernanceActions.motif_obligatoire_audit_de_g_9dfa4c",
              )}
              onChange={(event) => {
                setReason(event.currentTarget.value);
              }}
              data-testid="agent-governance-actions-input-item-l149"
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
                data-testid="agent-governance-actions-btn-reprendre-cet-agent"
              >
                {t("ui.components.AgentGovernanceActions.reprendre_cet_agent_3b2e96")}{" "}
              </Button>
            ) : (
              <Button
                className="control-button"
                isDisabled={locked}
                onPress={() => {
                  act("SuspendSubject");
                }}
                data-testid="agent-governance-actions-btn-suspendre-cet-agent"
              >
                {t("ui.components.AgentGovernanceActions.suspendre_cet_agent_f65ee3")}{" "}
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
              data-testid="agent-governance-actions-btn-revoquer-l-acces-de-cet-agen"
            >
              {t("ui.components.AgentGovernanceActions.revoquer_l_acces_de_cet_agen_22b403")}{" "}
            </Button>
          </div>
          {revokeNotice ? (
            <p className="space-muted" role="status" data-testid="agent-revoke-notice">
              {revokeNotice}
            </p>
          ) : null}
          <InlineConfirmDialog
            open={confirmRevokeOpen && !isReadOnly}
            title={t("ui.components.AgentGovernanceActions.confirmer_la_revocation_defi_c40dc6", {
              p0: targetIdentity,
            })}
            description={
              !fresh
                ? t("ui.components.AgentGovernanceActions.la_revocation_retire_definit_a138a6", {
                    p0: targetIdentity,
                    p1: scopeLabel,
                  })
                : t("ui.components.AgentGovernanceActions.la_revocation_retire_definit_c50844", {
                    p0: targetIdentity,
                    p1: scopeLabel,
                  })
            }
            confirmLabel={t(
              "ui.components.AgentGovernanceActions.confirmer_la_revocation_de_c_53b595",
            )}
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
          {t("ui.components.AgentGovernanceActions.propagation_ai_guard_654bc9")}{" "}
          {formatPropagationState(governance.guardPropagationState)}
        </p>
      ) : null}
      <AiGuardBlockCta kind="kill" inspect={targetIdentity} compact />
    </section>
  );
}
