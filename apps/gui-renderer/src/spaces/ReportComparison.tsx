// SPDX-License-Identifier: Apache-2.0

import { useEffect, useMemo, useState } from "react";
import { Button } from "react-aria-components";
import { SmartField } from "../components/SmartField";
import type { GuiQueryInput, TransportAdapter } from "../ipc/types";
import { useIpcRead } from "../ipc/useIpcRead";
import { CatalogDetails, CatalogMeta, CatalogStatus } from "./catalogPresentation";
import "./reportsV2.css";
import {
  decodeReportSnapshot,
  reportChoiceLabel,
  reportReference,
  reportDate,
  reportSectionLabel,
  reportTitle,
  type ReportChoice,
  type ReportSnapshot,
} from "./reportPresentation";
import {
  QueryStateView,
  asRecord,
  decodeRecordList,
  readOptionalString,
  readString,
  readUrlSearchParam,
  useUrlSearchParamSync,
} from "./shared";
import { t, useI18n, createLocalizedMap } from "../i18n";
import { UiDisclosure, UiDisclosureSummary } from "../components/ui/UiDisclosure";

const comparisonLabels = createLocalizedMap([
  ["unchanged", "ui.spaces.ReportComparison.inchangee_9aa81a"],
  ["modified", "ui.spaces.ReportComparison.modifiee_69d9d5"],
  ["added", "ui.spaces.ReportComparison.presente_dans_le_second_rapp_19e5bf"],
  ["removed", "ui.spaces.ReportComparison.presente_dans_le_premier_rap_2dca68"],
  ["unavailable", "ui.components.DiffAndReportPanel.indisponible_c04980"],
]);

function decodeComparison(value: unknown) {
  const page = asRecord(value);
  return {
    entries: decodeRecordList(value, ["entries"]).map((record) => {
      const key = readString(record, "key", "Ligne");
      const summary = readString(record, "summary");
      const prefix = `${key} (`;
      const status =
        summary.startsWith(prefix) && summary.endsWith(")") ? summary.slice(prefix.length, -1) : "";
      return {
        key,
        label: reportSectionLabel(key),
        status,
        statusLabel: comparisonLabels.get(status),
        summary,
        before: readOptionalString(record, "left_verdict"),
        after: readOptionalString(record, "right_verdict"),
      };
    }),
    missing: Array.isArray(page.missing_sections)
      ? page.missing_sections.filter((item): item is string => typeof item === "string")
      : [],
    truncated: page.truncated === true,
    nextCursor: readOptionalString(page, "next_cursor"),
  };
}

function changedMeasures(
  section: string,
  left: ReportSnapshot | null,
  right: ReportSnapshot | null,
) {
  const before = left?.sections.find((item) => item.key === section)?.measures ?? [];
  const after = right?.sections.find((item) => item.key === section)?.measures ?? [];
  const keys = new Set([...before, ...after].map((measure) => measure.key));
  return [...keys].flatMap((key) => {
    const original = before.find((item) => item.key === key);
    const compared = after.find((item) => item.key === key);
    const measure = original ?? compared;
    const imprecise = typeof original?.value === "string" || typeof compared?.value === "string";
    return measure && (imprecise || compared?.value !== original?.value)
      ? [
          {
            key: measure.key,
            label: measure.label,
            before: original?.value ?? null,
            after: compared?.value ?? null,
            delta:
              typeof original?.value === "number" && typeof compared?.value === "number"
                ? compared.value - original.value
                : null,
          },
        ]
      : [];
  });
}

function comparisonSummary(entries: readonly { status: string }[]): string {
  const counts = [
    [
      "modified",
      t("ui.spaces.ReportComparison.modifiee_ceda76"),
      t("ui.spaces.ReportComparison.modifiees_746287"),
    ],
    [
      "unchanged",
      t("ui.spaces.ReportComparison.inchangee_b01cb3"),
      t("ui.spaces.ReportComparison.inchangees_0f2585"),
    ],
    [
      "added",
      t("ui.spaces.ReportComparison.ajoutee_ca0325"),
      t("ui.spaces.ReportComparison.ajoutees_d6322a"),
    ],
    [
      "removed",
      t("ui.spaces.ReportComparison.retiree_37ecef"),
      t("ui.spaces.ReportComparison.retirees_8487ec"),
    ],
    ["unavailable", "indisponible", "indisponibles"],
  ].flatMap(([status, singular, plural]) => {
    const count = entries.filter((entry) => entry.status === status).length;
    return count
      ? [
          `${String(count)} section${count === 1 ? "" : "s"} ${count === 1 ? (singular ?? "") : (plural ?? "")}`,
        ]
      : [];
  });
  return counts.length
    ? counts.join(" · ")
    : t("ui.spaces.ReportComparison.aucune_variation_classee_sur_0d4aab");
}

function deltaTone(key: string, delta: number): "neutral" | "success" | "danger" {
  if (key === "runs.succeeded") return delta > 0 ? "success" : "neutral";
  if (
    [
      "runs.failed",
      "unknown_actions_count",
      "blocking_alerts_count",
      "missing_sources_count",
      "missing_count",
      "unknown_count",
    ].includes(key)
  )
    return delta > 0 ? "danger" : "success";
  return "neutral";
}

type ComparisonSelection = {
  readonly leftId: string;
  readonly rightId: string;
  readonly cursor: string | null;
  readonly cursorHistory: readonly (string | null)[];
};

function comparisonPairKey(leftId: string, rightId: string): string {
  return `${leftId}:${rightId}`;
}

function readComparisonSelectionFromUrl(reportId: string): ComparisonSelection {
  const urlRightId = readUrlSearchParam("compareReport") ?? "";
  const validRight = urlRightId.trim().length > 0 && urlRightId !== reportId;
  const urlPair = readUrlSearchParam("comparePair");
  const pairMatches =
    validRight && (urlPair === null || urlPair === comparisonPairKey(reportId, urlRightId));
  const urlCursor = pairMatches ? readUrlSearchParam("compareCursor") : null;
  return {
    leftId: reportId,
    rightId: validRight ? urlRightId : "",
    cursor: urlCursor,
    cursorHistory: [],
  };
}

function selectPreviousCandidate(
  reports: readonly ReportChoice[],
  reportId: string,
  left: ReportSnapshot | null,
): ReportChoice | null {
  const currentIndex = reports.findIndex((report) => report.reportId === reportId);
  const currentReport = currentIndex >= 0 ? (reports[currentIndex] ?? null) : null;
  const currentScope = left?.scope ?? currentReport?.scope ?? null;
  const currentCapturedAt = left?.capturedAt ?? currentReport?.capturedAt ?? null;
  const candidates = reports.filter((report) => report.reportId !== reportId);
  const scoped = currentScope
    ? candidates.filter((report) => report.scope === currentScope)
    : candidates;
  if (scoped.length === 0) {
    return null;
  }
  if (currentCapturedAt !== null) {
    let bestEarlier: ReportChoice | null = null;
    for (const candidate of scoped) {
      if (candidate.capturedAt !== null && candidate.capturedAt < currentCapturedAt) {
        if (
          bestEarlier === null ||
          (bestEarlier.capturedAt !== null && candidate.capturedAt > bestEarlier.capturedAt)
        ) {
          bestEarlier = candidate;
        }
      }
    }
    if (bestEarlier !== null) {
      return bestEarlier;
    }
    if (currentIndex >= 0) {
      return (
        scoped.find(
          (candidate) =>
            candidate.capturedAt === currentCapturedAt && reports.indexOf(candidate) > currentIndex,
        ) ?? null
      );
    }
    return null;
  }
  if (currentIndex >= 0) {
    return scoped.find((candidate) => reports.indexOf(candidate) > currentIndex) ?? null;
  }
  return scoped[0] ?? null;
}

export function ReportComparison({
  transport,
  reports,
  reportId,
  projectId,
  projectName,
  leftSnapshot,
  attempt,
}: {
  transport: TransportAdapter;
  reports: readonly ReportChoice[];
  reportId: string;
  projectId: string;
  projectName: string | null;
  leftSnapshot: ReportSnapshot | null;
  attempt: number;
}) {
  useI18n();
  const [selection, setSelection] = useState<ComparisonSelection>(() =>
    readComparisonSelectionFromUrl(reportId),
  );
  const sameLeft = selection.leftId === reportId;
  const rightId = selection.rightId === reportId ? "" : selection.rightId;
  const cursor = sameLeft && rightId ? selection.cursor : null;
  const cursorHistory = sameLeft && rightId ? selection.cursorHistory : [];
  const [detailsOpen, setDetailsOpen] = useState(() => {
    const initialRightId = readUrlSearchParam("compareReport");
    return Boolean(
      initialRightId && initialRightId.trim().length > 0 && initialRightId !== reportId,
    );
  });
  const [retry, setRetry] = useState(0);
  const [snapshotRetry, setSnapshotRetry] = useState(0);
  useEffect(() => {
    setSelection((prev) =>
      prev.leftId === reportId
        ? prev
        : {
            leftId: reportId,
            rightId: prev.rightId === reportId ? "" : prev.rightId,
            cursor: null,
            cursorHistory: [],
          },
    );
  }, [reportId]);
  useEffect(() => {
    if (typeof window === "undefined") {
      return;
    }
    const handlePopState = () => {
      const next = readComparisonSelectionFromUrl(reportId);
      setSelection(next);
      setDetailsOpen(Boolean(next.rightId));
    };
    window.addEventListener("popstate", handlePopState);
    return () => {
      window.removeEventListener("popstate", handlePopState);
    };
  }, [reportId]);
  const candidates = reports.filter((report) => report.reportId !== reportId);
  // AUI-1073 : résoudre le second rapport par identifiant même s'il n'est pas encore dans la page courante.
  const rightSelected = rightId.trim().length > 0 && rightId !== reportId;
  useUrlSearchParamSync({
    compareReport: rightSelected ? rightId : null,
    compareCursor: rightSelected ? cursor : null,
    comparePair: rightSelected && cursor ? comparisonPairKey(reportId, rightId) : null,
  });
  const request = useMemo<GuiQueryInput | null>(
    () =>
      rightSelected
        ? {
            project_id: projectId,
            payload: {
              left_report_id: reportId,
              right_report_id: rightId,
              ...(cursor ? { opaque_cursor: cursor } : {}),
            },
          }
        : null,
    [cursor, projectId, reportId, rightId, rightSelected],
  );
  const comparison = useIpcRead(
    transport,
    "CompareReports",
    request,
    decodeComparison,
    attempt + retry,
  );
  const comparisonSnapshotReq = useMemo<GuiQueryInput | null>(
    () => (rightSelected ? { project_id: projectId, payload: { report_id: rightId } } : null),
    [projectId, rightId, rightSelected],
  );
  const comparisonSnapshot = useIpcRead(
    transport,
    "GetReportSnapshot",
    comparisonSnapshotReq,
    decodeReportSnapshot,
    attempt + retry + snapshotRetry,
  );
  const rightSnapshot =
    comparisonSnapshot.state === "ready" && comparisonSnapshot.data.id === rightId
      ? comparisonSnapshot.data
      : null;
  const left = leftSnapshot?.id === reportId ? leftSnapshot : null;

  const previousCandidate = selectPreviousCandidate(reports, reportId, left);

  return (
    <div className="catalog-stack">
      {candidates.length > 0 ? (
        <div className="space-actions">
          <Button
            className="control-button"
            data-testid="report-compare-previous"
            isDisabled={!previousCandidate}
            onPress={() => {
              if (!previousCandidate) return;
              setSelection({
                leftId: reportId,
                rightId: previousCandidate.reportId,
                cursor: null,
                cursorHistory: [],
              });
              setDetailsOpen(true);
            }}
          >
            {t("m321.reports.comparePrevious")}
          </Button>
        </div>
      ) : null}
      <UiDisclosure
        className="catalog-details"
        open={detailsOpen}
        onToggle={(event) => {
          setDetailsOpen(event.currentTarget.open);
        }}
      >
        <UiDisclosureSummary data-testid="report-comparison-disclosure-comparer-avec-un-autre-rappo">
          {t("ui.spaces.ReportComparison.comparer_avec_un_autre_rappo_cca251")}
        </UiDisclosureSummary>
        <div className="catalog-details-body">
          <SmartField
            label={t("ui.spaces.ReportComparison.rapport_de_comparaison_59d49c")}
            options={[
              ...candidates.map((report) => ({
                value: report.reportId,
                label: reportChoiceLabel(report, projectName),
                description: reportDate(report.capturedAt),
                keywords: [report.reportId],
              })),
              ...(rightSelected && !candidates.some((report) => report.reportId === rightId)
                ? [
                    {
                      value: rightId,
                      label: rightSnapshot
                        ? reportTitle(
                            rightSnapshot.title,
                            rightSnapshot.scope,
                            rightId,
                            projectName,
                          )
                        : reportReference(rightId),
                      description: rightSnapshot
                        ? reportDate(rightSnapshot.capturedAt)
                        : "Sélectionné depuis l’URL (hors page courante)",
                      keywords: [rightId],
                    },
                  ]
                : []),
            ]}
            value={rightSelected ? rightId : ""}
            onValueChange={(id) => {
              setSelection({ leftId: reportId, rightId: id, cursor: null, cursorHistory: [] });
            }}
            testId="report-comparison-field-rapport-de-comparaison"
          />
          {request ? (
            <QueryStateView
              reading={comparison}
              emptyCheck={() => false}
              emptyLabel=""
              loadingLabel={t("ui.spaces.ReportComparison.comparaison_en_cours_d92b87")}
              errorLabel={t("ui.spaces.ReportComparison.impossible_de_comparer_ces_d_f449a6")}
              onRetry={() => {
                setRetry((number) => number + 1);
              }}
              testId="report-comparison-query-item-l295"
            >
              {(page) => (
                <section
                  className="catalog-stack"
                  aria-label={t("ui.spaces.ReportComparison.resultats_de_la_comparaison_a409f9")}
                >
                  <p
                    className="report-comparison-summary"
                    aria-label={t("ui.spaces.ReportComparison.bilan_de_cette_page_de_compa_ccbe6e")}
                  >
                    {comparisonSummary(page.entries)}
                  </p>
                  <p className="space-subtitle">
                    {t("ui.spaces.ReportComparison.evolution_du_rapport_ouvert__db1b3a")}{" "}
                  </p>
                  <p
                    className="space-subtitle"
                    aria-label={t("ui.spaces.ReportComparison.instantanes_compares_81a416")}
                  >
                    {reportReference(reportId)} (
                    {reportDate(left?.capturedAt ?? null) ??
                      t("ui.spaces.ReportComparison.date_non_renseignee_e50281")}
                    ){" → "}
                    {reportReference(rightId)} (
                    {reportDate(rightSnapshot?.capturedAt ?? null) ??
                      t("ui.spaces.ReportComparison.date_non_renseignee_e50281")}
                    )
                  </p>
                  {page.missing.length > 0 ? (
                    <p role="status" data-testid="report-comparison-alert-item-l333">
                      {page.missing.length === 1
                        ? "Une source indisponible pour la comparaison."
                        : `${String(page.missing.length)} sources indisponibles pour la comparaison.`}
                    </p>
                  ) : null}
                  {page.truncated ? (
                    <p role="status" data-testid="report-comparison-alert-comparaison-partielle">
                      {t("ui.spaces.ReportComparison.comparaison_partielle_1c29b6")}
                    </p>
                  ) : null}
                  {!rightSnapshot ? (
                    comparisonSnapshot.state === "error" ? (
                      <div
                        role="alert"
                        className="space-error-box"
                        data-testid="comparison-snapshot-error"
                      >
                        <span>
                          {t("ui.spaces.ReportComparison.mesures_du_second_rapport_in_c6e4ad")}
                        </span>
                        <Button
                          className="control-button"
                          onPress={() => {
                            setSnapshotRetry((number) => number + 1);
                          }}
                          data-testid="report-comparison-btn-reessayer-les-mesures-du-sec"
                        >
                          {t("ui.spaces.ReportComparison.reessayer_les_mesures_du_sec_f1f4c7")}{" "}
                        </Button>
                      </div>
                    ) : (
                      <p
                        role="status"
                        data-testid="report-comparison-alert-lecture-des-mesures-du-secon"
                      >
                        {t("ui.spaces.ReportComparison.lecture_des_mesures_du_secon_e7650d")}
                      </p>
                    )
                  ) : null}
                  {page.entries.length > 0 ? (
                    <ul className="catalog-list">
                      {page.entries.map((entry, index) => {
                        const measures =
                          left &&
                          rightSnapshot &&
                          ["modified", "added", "removed"].includes(entry.status)
                            ? changedMeasures(entry.key, left, rightSnapshot)
                            : [];
                        return (
                          <li key={`${entry.key}-${String(index)}`}>
                            <div className="catalog-row">
                              <div className="catalog-row-name">
                                <strong>{entry.label}</strong>
                                {entry.statusLabel ? null : (
                                  <span className="catalog-caption">{entry.summary}</span>
                                )}
                              </div>
                              {entry.statusLabel ? (
                                <CatalogStatus
                                  label={entry.statusLabel}
                                  tone={entry.status === "unchanged" ? "neutral" : "attention"}
                                />
                              ) : null}
                            </div>
                            {measures.length > 0 ? (
                              <dl className="report-deltas">
                                {measures.map((measure) => (
                                  <div key={measure.label}>
                                    <dt>{measure.label}</dt>
                                    <dd>
                                      <span>
                                        {measure.before ??
                                          t(
                                            "ui.components.ui.StructuredDetailModal.non_renseigne_9ccfe1",
                                          )}{" "}
                                        →{" "}
                                        {measure.after ??
                                          t(
                                            "ui.components.ui.StructuredDetailModal.non_renseigne_9ccfe1",
                                          )}
                                      </span>
                                      {measure.delta !== null ? (
                                        <span
                                          className="report-delta"
                                          data-direction={
                                            measure.delta > 0 ? "increase" : "decrease"
                                          }
                                          data-tone={deltaTone(measure.key, measure.delta)}
                                          aria-label={t(
                                            "ui.spaces.ReportComparison.evolution_de_p0_a68424",
                                            { p0: measure.label },
                                          )}
                                        >
                                          {measure.delta > 0 ? "+" : "−"}
                                          {Math.abs(measure.delta)}
                                        </span>
                                      ) : null}
                                    </dd>
                                  </div>
                                ))}
                              </dl>
                            ) : null}
                          </li>
                        );
                      })}
                    </ul>
                  ) : (
                    <p>{t("ui.spaces.ReportComparison.aucun_ecart_observe_dans_cet_c897ba")}</p>
                  )}
                  {page.nextCursor || cursor || cursorHistory.length > 0 ? (
                    <div className="space-actions">
                      {cursor ? (
                        <Button
                          className="control-button"
                          onPress={() => {
                            setSelection({
                              leftId: reportId,
                              rightId,
                              cursor: null,
                              cursorHistory: [],
                            });
                          }}
                          data-testid="report-comparison-btn-premiere-page"
                        >
                          {t("ui.components.ProviderProfilesPanel.premiere_page_809f48")}{" "}
                        </Button>
                      ) : null}
                      {cursorHistory.length > 0 ? (
                        <Button
                          className="control-button"
                          onPress={() => {
                            const previousCursor = cursorHistory.at(-1) ?? null;
                            setSelection({
                              leftId: reportId,
                              rightId,
                              cursor: previousCursor,
                              cursorHistory: cursorHistory.slice(0, -1),
                            });
                          }}
                          data-testid="report-comparison-btn-page-precedente"
                        >
                          {t("ui.components.TimelinePanel.page_precedente_9e15de")}{" "}
                        </Button>
                      ) : null}
                      {page.nextCursor ? (
                        <Button
                          className="control-button"
                          onPress={() => {
                            setSelection({
                              leftId: reportId,
                              rightId,
                              cursor: page.nextCursor,
                              cursorHistory: [...cursorHistory, cursor],
                            });
                          }}
                          data-testid="report-comparison-btn-page-suivante"
                        >
                          {t("ui.components.TimelinePanel.page_suivante_86b1be")}{" "}
                        </Button>
                      ) : null}
                    </div>
                  ) : null}
                  {page.missing.length > 0 ||
                  page.entries.some((entry) => entry.before || entry.after) ? (
                    <CatalogDetails
                      title={t("ui.spaces.ReportComparison.details_techniques_de_la_com_5f083c")}
                    >
                      {page.entries.map((entry, index) => (
                        <div className="catalog-stack" key={`${entry.key}-${String(index)}`}>
                          <strong>{entry.label}</strong>
                          <CatalogMeta
                            rows={[
                              ["Rapport ouvert", entry.before],
                              ["Second rapport", entry.after],
                            ]}
                          />
                        </div>
                      ))}
                      {page.missing.length > 0 ? (
                        <ul>
                          {page.missing.map((source, index) => (
                            <li key={index}>{source}</li>
                          ))}
                        </ul>
                      ) : null}
                    </CatalogDetails>
                  ) : null}
                </section>
              )}
            </QueryStateView>
          ) : null}
          {request && comparison.state !== "ready" && (cursor || cursorHistory.length > 0) ? (
            <div
              className="space-actions space-mt-2"
              data-testid="comparison-error-pagination"
              role="navigation"
              aria-label={t("ui.spaces.ReportComparison.retour_aux_pages_precedentes_92ee40")}
            >
              {cursor ? (
                <Button
                  className="control-button"
                  onPress={() => {
                    setSelection({ leftId: reportId, rightId, cursor: null, cursorHistory: [] });
                  }}
                  data-testid="report-comparison-btn-premiere-page-2"
                >
                  {t("ui.components.ProviderProfilesPanel.premiere_page_809f48")}{" "}
                </Button>
              ) : null}
              {cursorHistory.length > 0 ? (
                <Button
                  className="control-button"
                  onPress={() => {
                    const previousCursor = cursorHistory.at(-1) ?? null;
                    setSelection({
                      leftId: reportId,
                      rightId,
                      cursor: previousCursor,
                      cursorHistory: cursorHistory.slice(0, -1),
                    });
                  }}
                  data-testid="report-comparison-btn-page-precedente-2"
                >
                  {t("ui.components.TimelinePanel.page_precedente_9e15de")}{" "}
                </Button>
              ) : null}
            </div>
          ) : null}
        </div>
      </UiDisclosure>
    </div>
  );
}
