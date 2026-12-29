// SPDX-License-Identifier: Apache-2.0

import { useMemo, useState } from "react";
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

const comparisonLabels = new Map([
  ["unchanged", "Inchangée"],
  ["modified", "Modifiée"],
  ["added", "Présente dans le second rapport"],
  ["removed", "Présente dans le premier rapport"],
  ["unavailable", "Indisponible"],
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
    ["modified", "modifiée", "modifiées"],
    ["unchanged", "inchangée", "inchangées"],
    ["added", "ajoutée", "ajoutées"],
    ["removed", "retirée", "retirées"],
    ["unavailable", "indisponible", "indisponibles"],
  ].flatMap(([status, singular, plural]) => {
    const count = entries.filter((entry) => entry.status === status).length;
    return count
      ? [
          `${String(count)} section${count === 1 ? "" : "s"} ${count === 1 ? (singular ?? "") : (plural ?? "")}`,
        ]
      : [];
  });
  return counts.length ? counts.join(" · ") : "Aucune variation classée sur cette page.";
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
  const [selection, setSelection] = useState<{
    rightId: string;
    cursor: string | null;
    cursorHistory: readonly (string | null)[];
  }>(() => {
    const initialRightId = readUrlSearchParam("compareReport") ?? "";
    const initialCursor = initialRightId ? readUrlSearchParam("compareCursor") : null;
    return { rightId: initialRightId, cursor: initialCursor, cursorHistory: [] };
  });
  const { rightId, cursor, cursorHistory } = selection;
  const [detailsOpen, setDetailsOpen] = useState(() => {
    const initialRightId = readUrlSearchParam("compareReport");
    return Boolean(
      initialRightId && initialRightId.trim().length > 0 && initialRightId !== reportId,
    );
  });
  const [retry, setRetry] = useState(0);
  const [snapshotRetry, setSnapshotRetry] = useState(0);
  const candidates = reports.filter((report) => report.reportId !== reportId);
  // AUI-1073 : résoudre le second rapport par identifiant même s'il n'est pas encore dans la page courante.
  const rightSelected = rightId.trim().length > 0 && rightId !== reportId;
  useUrlSearchParamSync({
    compareReport: rightSelected ? rightId : null,
    compareCursor: rightSelected ? cursor : null,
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

  return (
    <details
      className="catalog-details"
      open={detailsOpen}
      onToggle={(event) => {
        setDetailsOpen(event.currentTarget.open);
      }}
    >
      <summary>Comparer avec un autre rapport</summary>
      <div className="catalog-details-body">
        <SmartField
          label="Rapport de comparaison"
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
                      ? reportTitle(rightSnapshot.title, rightSnapshot.scope, rightId, projectName)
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
            setSelection({ rightId: id, cursor: null, cursorHistory: [] });
          }}
        />
        {request ? (
          <QueryStateView
            reading={comparison}
            emptyCheck={() => false}
            emptyLabel=""
            loadingLabel="Comparaison en cours…"
            errorLabel="Impossible de comparer ces deux rapports."
            onRetry={() => {
              setRetry((number) => number + 1);
            }}
          >
            {(page) => (
              <section className="catalog-stack" aria-label="Résultats de la comparaison">
                <p
                  className="report-comparison-summary"
                  aria-label="Bilan de cette page de comparaison"
                >
                  {comparisonSummary(page.entries)}
                </p>
                <p className="space-subtitle">
                  Évolution du rapport ouvert vers le rapport de comparaison, même si ce dernier est
                  plus ancien.
                </p>
                <p className="space-subtitle" aria-label="Instantanés comparés">
                  {reportReference(reportId)} (
                  {reportDate(left?.capturedAt ?? null) ?? "date non renseignée"}){" → "}
                  {reportReference(rightId)} (
                  {reportDate(rightSnapshot?.capturedAt ?? null) ?? "date non renseignée"})
                </p>
                {page.missing.length > 0 ? (
                  <p role="status">
                    {page.missing.length === 1
                      ? "Une source indisponible pour la comparaison."
                      : `${String(page.missing.length)} sources indisponibles pour la comparaison.`}
                  </p>
                ) : null}
                {page.truncated ? <p role="status">Comparaison partielle.</p> : null}
                {!rightSnapshot ? (
                  comparisonSnapshot.state === "error" ? (
                    <div
                      role="alert"
                      className="space-error-box"
                      data-testid="comparison-snapshot-error"
                    >
                      <span>Mesures du second rapport indisponibles.</span>
                      <Button
                        className="control-button"
                        onPress={() => {
                          setSnapshotRetry((number) => number + 1);
                        }}
                      >
                        Réessayer les mesures du second rapport
                      </Button>
                    </div>
                  ) : (
                    <p role="status">Lecture des mesures du second rapport…</p>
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
                                      {measure.before ?? "Non renseigné"} →{" "}
                                      {measure.after ?? "Non renseigné"}
                                    </span>
                                    {measure.delta !== null ? (
                                      <span
                                        className="report-delta"
                                        data-direction={measure.delta > 0 ? "increase" : "decrease"}
                                        data-tone={deltaTone(measure.key, measure.delta)}
                                        aria-label={`Évolution de ${measure.label}`}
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
                  <p>Aucun écart observé dans cette page.</p>
                )}
                {page.nextCursor || cursor || cursorHistory.length > 0 ? (
                  <div className="space-actions">
                    {cursor ? (
                      <Button
                        className="control-button"
                        onPress={() => {
                          setSelection({ rightId, cursor: null, cursorHistory: [] });
                        }}
                      >
                        Première page
                      </Button>
                    ) : null}
                    {cursorHistory.length > 0 ? (
                      <Button
                        className="control-button"
                        onPress={() => {
                          const previousCursor = cursorHistory.at(-1) ?? null;
                          setSelection({
                            rightId,
                            cursor: previousCursor,
                            cursorHistory: cursorHistory.slice(0, -1),
                          });
                        }}
                      >
                        Page précédente
                      </Button>
                    ) : null}
                    {page.nextCursor ? (
                      <Button
                        className="control-button"
                        onPress={() => {
                          setSelection({
                            rightId,
                            cursor: page.nextCursor,
                            cursorHistory: [...cursorHistory, cursor],
                          });
                        }}
                      >
                        Page suivante
                      </Button>
                    ) : null}
                  </div>
                ) : null}
                {page.missing.length > 0 ||
                page.entries.some((entry) => entry.before || entry.after) ? (
                  <CatalogDetails title="Détails techniques de la comparaison">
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
            aria-label="Retour aux pages précédentes de la comparaison"
          >
            {cursor ? (
              <Button
                className="control-button"
                onPress={() => {
                  setSelection({ rightId, cursor: null, cursorHistory: [] });
                }}
              >
                Première page
              </Button>
            ) : null}
            {cursorHistory.length > 0 ? (
              <Button
                className="control-button"
                onPress={() => {
                  const previousCursor = cursorHistory.at(-1) ?? null;
                  setSelection({
                    rightId,
                    cursor: previousCursor,
                    cursorHistory: cursorHistory.slice(0, -1),
                  });
                }}
              >
                Page précédente
              </Button>
            ) : null}
          </div>
        ) : null}
      </div>
    </details>
  );
}
