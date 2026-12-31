// SPDX-License-Identifier: Apache-2.0

import { Button } from "react-aria-components";
import type { Reading } from "../../ipc/useIpcRead";
import { formatEnumLabel, QueryStateView } from "../../spaces/shared";
import { modeBadge } from "./automationLabels";
import type { TemplateRow } from "./guidedSetupViews";
import { t, useI18n, createLocalizedMap } from "../../i18n";

const prerequisiteLabels = createLocalizedMap([
  [
    "registered_repository",
    "ui.components.workflows.GuidedTemplatePicker.depot_git_enregistre_a8d04b",
  ],
  [
    "active_provider_profile",
    "ui.components.workflows.GuidedTemplatePicker.profil_de_modele_actif_f5fdc0",
  ],
  ["browser_runtime", "ui.components.workflows.GuidedTemplatePicker.navigateur_configure_2cd24f"],
  ["published_workflow", "ui.components.WorkflowRunPreparationFields.workflow_publie_dda47c"],
]);

function prerequisiteLabel(reference: string) {
  return prerequisiteLabels.get(reference) ?? formatEnumLabel(reference);
}

function normalizeSearchText(value: string): string {
  return value
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .trim()
    .toLocaleLowerCase("fr");
}

export function GuidedTemplatePicker({
  reading,
  selectedId,
  templateSearch,
  onSearch,
  onSelect,
  onRetry,
  readOnly = false,
}: {
  reading: Reading<TemplateRow[]>;
  selectedId: string;
  templateSearch: string;
  onSearch: (value: string) => void;
  onSelect: (id: string) => void;
  onRetry: () => void;
  readOnly?: boolean;
}) {
  useI18n();
  const availableTemplates = reading.state === "ready" ? reading.data : reading.previousData;
  // AUI-1135 : conserver le champ de recherche tant qu’un filtre est actif même si le catalogue rétrécit.
  const showSearchField =
    (availableTemplates !== undefined && availableTemplates.length > 2) ||
    templateSearch.length > 0;

  return (
    <>
      <h3>
        {t("ui.components.workflows.GuidedTemplatePicker.choisir_un_gabarit_de_workfl_e52220")}
      </h3>
      {showSearchField ? (
        <div className="space-actions workflow-template-search">
          <label className="space-field">
            <span>
              {t(
                "ui.components.workflows.GuidedTemplatePicker.rechercher_un_gabarit_de_wor_e7e389",
              )}
            </span>
            <input
              type="search"
              className="control-input"
              value={templateSearch}
              onChange={(event) => {
                onSearch(event.currentTarget.value);
              }}
              data-testid="guided-template-picker-input-item-l72"
            />
          </label>
          {templateSearch.length > 0 ? (
            <Button
              className="control-button"
              onPress={() => {
                onSearch("");
              }}
              data-testid="guided-template-picker-btn-effacer-la-recherche"
            >
              {t("ui.components.workflows.GuidedTemplatePicker.effacer_la_recherche_189351")}{" "}
            </Button>
          ) : null}
        </div>
      ) : null}
      <QueryStateView
        reading={reading}
        emptyCheck={(items) => items.length === 0}
        emptyLabel={t(
          "ui.components.workflows.GuidedTemplatePicker.aucun_gabarit_disponible_58b932",
        )}
        onRetry={onRetry}
        testId="guided-template-picker-query-item-l93"
      >
        {(templates) => {
          const query = normalizeSearchText(templateSearch);
          const matches = query
            ? templates.filter((template) =>
                normalizeSearchText(`${template.label} ${template.summary}`).includes(query),
              )
            : templates;
          const activeTemplate = templates.find((tpl) => tpl.id === selectedId) ?? null;
          const selectedHiddenByFilter = Boolean(
            query && activeTemplate && !matches.some((tpl) => tpl.id === selectedId),
          );
          const firstMatch = matches[0] ?? null;

          const hiddenSelectionNotice =
            selectedHiddenByFilter && activeTemplate ? (
              <div
                className="space-warning-box space-stack space-mb-2"
                role="status"
                data-testid="guided-template-hidden-selection"
              >
                <p>
                  {t(
                    "ui.components.workflows.GuidedTemplatePicker.le_gabarit_actuellement_choi_c32275",
                  )}{" "}
                  {activeTemplate.label}{" "}
                  {t(
                    "ui.components.workflows.GuidedTemplatePicker.est_masque_par_le_filtre_act_bee096",
                  )}{" "}
                </p>
                <div className="space-actions">
                  <Button
                    className="control-button"
                    onPress={() => {
                      onSearch("");
                    }}
                    data-testid="guided-template-picker-btn-effacer-le-filtre"
                  >
                    {t("ui.components.AgentTreePanel.effacer_le_filtre_46f23a")}{" "}
                  </Button>
                  {firstMatch ? (
                    <Button
                      className="control-button control-button-primary"
                      isDisabled={readOnly}
                      onPress={() => {
                        if (!readOnly) onSelect(firstMatch.id);
                      }}
                      data-testid="guided-template-picker-btn-choisir"
                    >
                      {t("ui.components.workflows.GuidedTemplatePicker.choisir_98b9ad")}{" "}
                      {firstMatch.label} »
                    </Button>
                  ) : null}
                  <Button
                    className="control-button"
                    isDisabled={readOnly}
                    onPress={() => {
                      if (!readOnly) onSelect("");
                    }}
                    data-testid="guided-template-picker-btn-retirer-la-selection-hors-fi"
                  >
                    {t(
                      "ui.components.workflows.GuidedTemplatePicker.retirer_la_selection_hors_fi_ff1ecc",
                    )}{" "}
                  </Button>
                </div>
                {readOnly ? (
                  <p
                    className="space-muted"
                    role="status"
                    data-testid="guided-template-picker-alert-session-lecture-seule-seul-l"
                  >
                    {t(
                      "ui.components.workflows.GuidedTemplatePicker.session_lecture_seule_seul_l_b23058",
                    )}{" "}
                  </p>
                ) : null}
              </div>
            ) : null;

          if (matches.length === 0) {
            return (
              <div className="space-stack">
                {hiddenSelectionNotice}
                <p
                  className="space-empty-note"
                  data-testid="guided-template-picker-view-aucun-gabarit-correspondant"
                >
                  {t(
                    "ui.components.workflows.GuidedTemplatePicker.aucun_gabarit_correspondant_bebc5e",
                  )}
                </p>
                {query ? (
                  <Button
                    className="control-button"
                    onPress={() => {
                      onSearch("");
                    }}
                    data-testid="guided-template-picker-btn-effacer-le-filtre-2"
                  >
                    {t("ui.components.AgentTreePanel.effacer_le_filtre_46f23a")}{" "}
                  </Button>
                ) : null}
              </div>
            );
          }

          const mainTemplate = matches.find((tpl) => tpl.id === selectedId) ?? matches[0];
          const visiblePrimary = query ? matches : mainTemplate ? [mainTemplate] : [];
          const primaryIds = new Set(visiblePrimary.map((tpl) => tpl.id));
          const otherTemplates = matches.filter((tpl) => !primaryIds.has(tpl.id));
          const renderTemplateRow = (tpl: TemplateRow) => {
            const badge = modeBadge(tpl.mode);
            const isSelected = selectedId === tpl.id;
            const visibleAction = isSelected
              ? "Choisi"
              : t("ui.components.workflows.GuidedTemplatePicker.choisir_b030d5");
            return (
              <li
                key={tpl.id}
                className="space-list-row workflow-template-card"
                data-selected={isSelected}
              >
                <div className="space-row-main">
                  <strong>{tpl.label}</strong>
                  <span className="space-muted">{tpl.summary}</span>
                  {tpl.prerequisites.length > 0 ? (
                    <span className="space-muted">
                      {t("ui.components.workflows.GuidedTemplatePicker.prerequis_c3b689")}{" "}
                      {tpl.prerequisites.map(prerequisiteLabel).join(", ")}
                    </span>
                  ) : null}
                </div>
                <div className="header-meta">
                  <span
                    className={badge.className}
                    data-testid="guided-template-picker-badge-item-l223"
                  >
                    {badge.label}
                  </span>
                  <Button
                    className="control-button"
                    aria-pressed={isSelected}
                    aria-label={`${visibleAction} ${tpl.label}`}
                    isDisabled={readOnly}
                    onPress={() => {
                      if (!readOnly) onSelect(tpl.id);
                    }}
                    data-testid="guided-template-picker-btn-visible-action-tpl-label"
                  >
                    {visibleAction}
                  </Button>
                </div>
              </li>
            );
          };
          return (
            <>
              {readOnly ? (
                <p
                  className="space-muted space-mb-2"
                  role="status"
                  data-testid="guided-template-readonly-note"
                >
                  {t(
                    "ui.components.workflows.GuidedTemplatePicker.consultation_seule_vous_pouv_e01b55",
                  )}{" "}
                </p>
              ) : null}
              {hiddenSelectionNotice}
              <ul className="space-list">{visiblePrimary.map(renderTemplateRow)}</ul>
              {otherTemplates.length > 0 ? (
                <section className="space-mt-2" data-testid="q20-other-templates">
                  <h4 className="space-muted">
                    {t(
                      "ui.components.workflows.GuidedTemplatePicker.autres_gabarits_disponibles_9785c8",
                    )}
                    {String(otherTemplates.length)})
                  </h4>
                  <ul className="space-list space-mt-2">{otherTemplates.map(renderTemplateRow)}</ul>
                </section>
              ) : null}
            </>
          );
        }}
      </QueryStateView>
    </>
  );
}
