// SPDX-License-Identifier: Apache-2.0

import { useId } from "react";
import { Button } from "react-aria-components";
import { LayoutGrid, RefreshCw } from "lucide-react";
import { WorkflowIcon } from "./WorkflowGraph";
import "./workflowSpaces.css";
import { t, useI18n } from "../../i18n";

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
  useI18n();
  const intentDescId = useId();
  const templateDescId = useId();
  const templateDisabled =
    templateStatus === "loading" ||
    templateStatus === "empty" ||
    (templateStatus === "error" && !onRetryTemplates);
  const templateTitle =
    templateStatus === "error"
      ? t("ui.components.workflows.WorkflowStartChoices.modeles_d_automatisation_ind_c5e10c")
      : templateStatus === "loading"
        ? t("ui.components.workflows.WorkflowStartChoices.chargement_des_modeles_d_aut_062d73")
        : templateStatus === "empty"
          ? t("ui.components.workflows.WorkflowStartChoices.aucun_modele_d_automatisatio_ae9af9")
          : t("ui.components.workflows.WorkflowStartChoices.preparer_une_automatisation__8e06b3");
  const templateDescription =
    templateStatus === "error"
      ? t("ui.components.workflows.WorkflowStartChoices.impossible_de_charger_le_cat_d49ee3")
      : templateStatus === "loading"
        ? t("ui.components.workflows.WorkflowStartChoices.lecture_du_catalogue_des_mod_946aa4")
        : templateStatus === "empty"
          ? t("ui.components.workflows.WorkflowStartChoices.aucun_modele_pret_a_l_emploi_686ef6")
          : activeMode === "template"
            ? t("ui.components.workflows.WorkflowStartChoices.parcours_affiche_ci_dessous__7a65b7")
            : t("ui.components.workflows.WorkflowStartChoices.ouvre_automatisations_partez_3022c3");

  return (
    <div className="workflow-start-grid">
      <Button
        className={
          activeMode === "intent"
            ? "workflow-start-card workflow-start-primary"
            : "workflow-start-card"
        }
        {...(activeMode === "intent" ? { "aria-current": "location" as const } : {})}
        aria-label={t(
          "ui.components.workflows.WorkflowStartChoices.decrire_ce_que_je_veux_autom_271e08",
        )}
        aria-describedby={intentDescId}
        data-testid="workflow-start-intent"
        onPress={onIntent}
      >
        <span className="workflow-start-icon">
          <WorkflowIcon kind="choice" />
        </span>
        <span>
          <strong>
            {t("ui.components.workflows.WorkflowStartChoices.decrire_ce_que_je_veux_autom_271e08")}
          </strong>
          <span id={intentDescId} className="workflow-start-description">
            {t(
              "ui.components.workflows.WorkflowStartChoices.ouvre_brouillons_validation__0b9ff9",
            )}{" "}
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
