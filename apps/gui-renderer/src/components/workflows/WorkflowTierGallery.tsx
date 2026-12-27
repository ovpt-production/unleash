// SPDX-License-Identifier: Apache-2.0

import { memo, useState } from "react";
import { Button } from "react-aria-components";
import { Flame, GitBranch, Layers, Sparkles } from "lucide-react";
import { InlineConfirmDialog } from "../../spaces/shared";
import { WORKFLOW_TIER_PRESETS, type WorkflowTierPresetSpec } from "./workflowTierPresets";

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
  const [pendingPreset, setPendingPreset] = useState<WorkflowTierPresetSpec | null>(null);

  return (
    <section
      className="wf-tier-gallery"
      aria-label="Galerie de modèles prêts à l’emploi"
      data-testid="workflow-tier-gallery"
    >
      <div className="wf-tier-gallery-header">
        <div>
          <h4>Modèles prêts à l’emploi (4 paliers)</h4>
          <p className="space-muted">
            Chargez en 1 clic du démarrage 2 étapes jusqu’à la configuration complète 26 étapes.
            {willCreateInProject
              ? " Le chargement crée un nouveau brouillon dans le projet actif."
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
                    Modèle actuel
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
                aria-label={`Charger en 1 clic — ${preset.title}`}
                isDisabled={disabled}
                onPress={() => {
                  if (hasUnsavedChanges && !confirmExternally) {
                    setPendingPreset(preset);
                    return;
                  }
                  onLoadPreset(preset);
                }}
              >
                Charger en 1 clic
              </Button>
            </article>
          );
        })}
      </div>
      <InlineConfirmDialog
        open={pendingPreset !== null}
        title="Remplacer les modifications non enregistrées ?"
        description={
          pendingPreset
            ? `Charger « ${pendingPreset.title} » remplacera vos modifications locales non enregistrées${willCreateInProject ? " et créera un nouveau brouillon dans le projet actif" : ""}.`
            : ""
        }
        confirmLabel="Remplacer sans enregistrer"
        cancelLabel="Annuler"
        tone="warning"
        testId="tier-gallery-replace-confirm"
        onConfirm={() => {
          const target = pendingPreset;
          setPendingPreset(null);
          if (target) onLoadPreset(target);
        }}
        onCancel={() => {
          setPendingPreset(null);
        }}
      />
    </section>
  );
});
