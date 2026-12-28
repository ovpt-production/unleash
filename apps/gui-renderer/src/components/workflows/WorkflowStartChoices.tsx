// SPDX-License-Identifier: Apache-2.0

import { useId } from "react";
import { Button } from "react-aria-components";
import { LayoutGrid, RefreshCw } from "lucide-react";
import { WorkflowIcon } from "./WorkflowGraph";
import "./workflowSpaces.css";

export type WorkflowTemplateCatalogStatus = "ready" | "loading" | "error" | "empty";

export function WorkflowStartChoices({
  onIntent,
  onTemplate,
  activeMode = "neutral",
  templateStatus = "ready",
  onRetryTemplates,
}: {
  readonly onIntent: () => void;
  readonly onTemplate: () => void;
  readonly activeMode?: "intent" | "template" | "neutral";
  readonly templateStatus?: WorkflowTemplateCatalogStatus;
  readonly onRetryTemplates?: (() => void) | undefined;
}) {
  const intentDescId = useId();
  const templateDescId = useId();
  const templateDisabled =
    templateStatus === "loading" ||
    templateStatus === "empty" ||
    (templateStatus === "error" && !onRetryTemplates);
  const templateTitle =
    templateStatus === "error"
      ? "Modèles d’automatisation indisponibles"
      : templateStatus === "loading"
        ? "Chargement des modèles d’automatisation…"
        : templateStatus === "empty"
          ? "Aucun modèle d’automatisation disponible"
          : "Préparer une automatisation avec mes données";
  const templateDescription =
    templateStatus === "error"
      ? "Impossible de charger le catalogue des modèles. Relancez la lecture pour choisir un gabarit."
      : templateStatus === "loading"
        ? "Lecture du catalogue des modèles prêts à l’emploi en cours."
        : templateStatus === "empty"
          ? "Aucun modèle prêt à l’emploi n’a été renvoyé pour ce projet."
          : activeMode === "template"
            ? "Parcours affiché ci-dessous : choisissez un gabarit et associez vos données."
            : "Ouvre Automatisations : partez d’un gabarit prêt à l’emploi et choisissez vos données.";

  return (
    <div className="workflow-start-grid">
      <Button
        className={
          activeMode === "intent"
            ? "workflow-start-card workflow-start-primary"
            : "workflow-start-card"
        }
        {...(activeMode === "intent" ? { "aria-current": "location" as const } : {})}
        aria-label="Décrire ce que je veux automatiser"
        aria-describedby={intentDescId}
        data-testid="workflow-start-intent"
        onPress={onIntent}
      >
        <span className="workflow-start-icon">
          <WorkflowIcon kind="choice" />
        </span>
        <span>
          <strong>Décrire ce que je veux automatiser</strong>
          <span id={intentDescId} className="workflow-start-description">
            Ouvre Brouillons &amp; Validation : écrivez votre objectif et examinez les étapes
            proposées.
          </span>
        </span>
        <span className="workflow-start-arrow" aria-hidden="true">
          →
        </span>
      </Button>
      <Button
        className={
          activeMode === "template" && templateStatus === "ready"
            ? "workflow-start-card workflow-start-primary"
            : "workflow-start-card"
        }
        {...(activeMode === "template" ? { "aria-current": "location" as const } : {})}
        aria-label={templateTitle}
        aria-describedby={templateDescId}
        data-testid="workflow-start-template"
        data-template-status={templateStatus}
        isDisabled={templateDisabled}
        onPress={() => {
          if (templateStatus === "error") {
            onRetryTemplates?.();
            return;
          }
          if (templateStatus === "ready") {
            onTemplate();
          }
        }}
      >
        <span className="workflow-start-icon">
          {templateStatus === "error" ? (
            <RefreshCw size={18} strokeWidth={1.85} aria-hidden="true" />
          ) : (
            <LayoutGrid size={18} strokeWidth={1.85} aria-hidden="true" />
          )}
        </span>
        <span>
          <strong>{templateTitle}</strong>
          <span id={templateDescId} className="workflow-start-description">
            {templateDescription}
          </span>
        </span>
        {templateStatus === "ready" || templateStatus === "error" ? (
          <span className="workflow-start-arrow" aria-hidden="true">
            {templateStatus === "error" ? "↻" : "→"}
          </span>
        ) : null}
      </Button>
    </div>
  );
}
