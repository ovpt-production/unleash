// SPDX-License-Identifier: Apache-2.0

import { memo, useEffect, useState } from "react";
import { Button } from "react-aria-components";
import { Flame, GitBranch, Layers, Sparkles } from "lucide-react";
import { InlineConfirmDialog } from "../../spaces/shared";
import { WORKFLOW_TIER_PRESETS, type WorkflowTierPresetSpec } from "./workflowTierPresets";
import { t, useI18n } from "../../i18n";

function tierIcon(tierNumber: 1 | 2 | 3 | 4) {
  switch (tierNumber) {
    case 1:
      return <Sparkles size={16} strokeWidth={1.85} aria-hidden="true" />;
    case 2:
      return <GitBranch size={16} strokeWidth={1.85} aria-hidden="true" />;
    case 3:
      return <Layers size={16} strokeWidth={1.85} aria-hidden="true" />;
    case 4:
      return <Flame size={16} strokeWidth={1.85} aria-hidden="true" />;
  }
}

export const WorkflowTierGallery = memo(function WorkflowTierGallery({
  onLoadPreset,
  disabled = false,
  activeWorkflowId = "",
  hasUnsavedChanges = false,
  willCreateInProject = false,
  confirmExternally = false,
}: {
  readonly onLoadPreset: (preset: WorkflowTierPresetSpec) => void;
  readonly disabled?: boolean;
  readonly activeWorkflowId?: string;
  readonly hasUnsavedChanges?: boolean;
  readonly willCreateInProject?: boolean;
  readonly confirmExternally?: boolean;
}) {
  useI18n();
  const [pendingPreset, setPendingPreset] = useState<WorkflowTierPresetSpec | null>(null);

  useEffect(() => {
    if (disabled) {
      setPendingPreset(null);
    }
  }, [disabled]);

  return (
    <section
      className="wf-tier-gallery"
      aria-label={t(
        "ui.components.workflows.WorkflowTierGallery.galerie_de_modeles_prets_a_l_f3a75e",
      )}
      data-testid="workflow-tier-gallery"
    >
      <div className="wf-tier-gallery-header">
        <div>
          <h4>
            {t("ui.components.workflows.WorkflowTierGallery.modeles_prets_a_l_emploi_4_p_70bdac")}
          </h4>
          <p className="space-muted">
            {t("ui.components.workflows.WorkflowTierGallery.chargez_en_1_clic_du_demarra_c0fe7c")}{" "}
            {willCreateInProject
              ? t("ui.components.workflows.WorkflowTierGallery.le_chargement_cree_un_nouvea_138641")
              : ""}
          </p>
        </div>
      </div>
      <div className="wf-tier-grid">
        {WORKFLOW_TIER_PRESETS.map((preset) => {
          const isCurrent = activeWorkflowId === preset.workflowIdBase;
          return (
            <article
              key={preset.id}
              className={isCurrent ? "wf-tier-card wf-tier-card-active" : "wf-tier-card"}
              aria-current={isCurrent ? "true" : undefined}
              data-testid={`tier-preset-card-${preset.id}`}
            >
              <div className="wf-tier-card-top">
                <span className="wf-tier-badge">
                  {tierIcon(preset.tierNumber)}
                  <span>{preset.badge}</span>
                </span>
                {isCurrent ? (
                  <span
                    className="badge badge-info"
                    data-testid={`tier-preset-current-${preset.id}`}
                  >
                    {t("ui.components.workflows.WorkflowTierGallery.modele_actuel_8d6367")}{" "}
                  </span>
                ) : null}
              </div>
              <strong>{preset.title}</strong>
              <p>{preset.summary}</p>
              <ul className="wf-tier-highlights">
                {preset.highlightPoints.map((point) => (
                  <li key={point}>{point}</li>
                ))}
              </ul>
              <Button
                className="control-button control-button-primary wf-tier-load-btn"
                data-testid={`tier-preset-load-${preset.id}`}
                aria-label={t(
                  "ui.components.workflows.WorkflowTierGallery.charger_en_1_clic_p0_1e1056",
                  { p0: preset.title },
                )}
                isDisabled={disabled}
                onPress={() => {
                  if (disabled) return;
                  if (hasUnsavedChanges && !confirmExternally) {
                    setPendingPreset(preset);
                    return;
                  }
                  onLoadPreset(preset);
                }}
              >
                {t("ui.components.workflows.WorkflowTierGallery.charger_en_1_clic_eea71c")}{" "}
              </Button>
            </article>
          );
        })}
      </div>
      <InlineConfirmDialog
        open={!disabled && pendingPreset !== null}
        title={t("ui.components.workflows.WorkflowTierGallery.remplacer_les_modifications__51d9f5")}
        description={
          pendingPreset
            ? t("ui.components.workflows.WorkflowTierGallery.charger_p0_remplacera_vos_mo_e18ec8", {
                p0: pendingPreset.title,
                p1: willCreateInProject
                  ? " et créera un nouveau brouillon dans le projet actif"
                  : "",
              })
            : ""
        }
        confirmLabel={t(
          "ui.components.workflows.WorkflowTierGallery.remplacer_sans_enregistrer_0a0f83",
        )}
        cancelLabel={t("ui.components.ui.AiLogicAssistModal.annuler_49ba32")}
        tone="warning"
        testId="tier-gallery-replace-confirm"
        onConfirm={() => {
          const target = pendingPreset;
          setPendingPreset(null);
          if (!disabled && target) onLoadPreset(target);
        }}
        onCancel={() => {
          setPendingPreset(null);
        }}
      />
    </section>
  );
});
