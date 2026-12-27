// SPDX-License-Identifier: Apache-2.0

import { Button } from "react-aria-components";
import type { Reading } from "../../ipc/useIpcRead";
import { formatEnumLabel, QueryStateView } from "../../spaces/shared";
import { modeBadge } from "./automationLabels";
import type { TemplateRow } from "./guidedSetupViews";

const prerequisiteLabels = new Map([
  ["registered_repository", "Dépôt Git enregistré"],
  ["active_provider_profile", "Profil de modèle actif"],
  ["browser_runtime", "Navigateur configuré"],
  ["published_workflow", "Workflow publié"],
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
  const availableTemplates = reading.state === "ready" ? reading.data : reading.previousData;
  // AUI-1135 : conserver le champ de recherche tant qu’un filtre est actif même si le catalogue rétrécit.
  const showSearchField =
    (availableTemplates !== undefined && availableTemplates.length > 2) ||
    templateSearch.length > 0;

  return (
    <>
      <h3>Choisir un gabarit de workflow</h3>
      {showSearchField ? (
        <div className="space-actions workflow-template-search">
          <label className="space-field">
            <span>Rechercher un gabarit de workflow</span>
            <input
              type="search"
              className="control-input"
              value={templateSearch}
              onChange={(event) => {
                onSearch(event.currentTarget.value);
              }}
            />
          </label>
          {templateSearch.length > 0 ? (
            <Button
              className="control-button"
              onPress={() => {
                onSearch("");
              }}
            >
              Effacer la recherche
            </Button>
          ) : null}
        </div>
      ) : null}
      <QueryStateView
        reading={reading}
        emptyCheck={(items) => items.length === 0}
        emptyLabel="Aucun gabarit disponible."
        onRetry={onRetry}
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
                  Le gabarit actuellement choisi (« {activeTemplate.label} ») est masqué par le
                  filtre actif. Choisissez un résultat visible ou effacez le filtre avant de
                  continuer.
                </p>
                <div className="space-actions">
                  <Button
                    className="control-button"
                    onPress={() => {
                      onSearch("");
                    }}
                  >
                    Effacer le filtre
                  </Button>
                  {firstMatch ? (
                    <Button
                      className="control-button control-button-primary"
                      isDisabled={readOnly}
                      onPress={() => {
                        if (!readOnly) onSelect(firstMatch.id);
                      }}
                    >
                      Choisir « {firstMatch.label} »
                    </Button>
                  ) : null}
                  <Button
                    className="control-button"
                    isDisabled={readOnly}
                    onPress={() => {
                      if (!readOnly) onSelect("");
                    }}
                  >
                    Retirer la sélection hors filtre
                  </Button>
                </div>
                {readOnly ? (
                  <p className="space-muted" role="status">
                    Session lecture seule : seul l’effacement du filtre est disponible.
                  </p>
                ) : null}
              </div>
            ) : null;

          if (matches.length === 0) {
            return (
              <div className="space-stack">
                {hiddenSelectionNotice}
                <p className="space-empty-note">Aucun gabarit correspondant.</p>
                {query ? (
                  <Button
                    className="control-button"
                    onPress={() => {
                      onSearch("");
                    }}
                  >
                    Effacer le filtre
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
            const visibleAction = isSelected ? "Choisi" : "Choisir";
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
                      Prérequis · {tpl.prerequisites.map(prerequisiteLabel).join(", ")}
                    </span>
                  ) : null}
                </div>
                <div className="header-meta">
                  <span className={badge.className}>{badge.label}</span>
                  <Button
                    className="control-button"
                    aria-pressed={isSelected}
                    aria-label={`${visibleAction} ${tpl.label}`}
                    isDisabled={readOnly}
                    onPress={() => {
                      if (!readOnly) onSelect(tpl.id);
                    }}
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
                  Consultation seule : vous pouvez rechercher et consulter les gabarits, mais le
                  changement de sélection est désactivé.
                </p>
              ) : null}
              {hiddenSelectionNotice}
              <ul className="space-list">{visiblePrimary.map(renderTemplateRow)}</ul>
              {otherTemplates.length > 0 ? (
                <section className="space-mt-2" data-testid="q20-other-templates">
                  <h4 className="space-muted">
                    Autres gabarits disponibles ({String(otherTemplates.length)})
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
