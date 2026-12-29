// SPDX-License-Identifier: Apache-2.0

import { useCallback, useContext, useEffect, useId, useMemo, useRef, useState } from "react";
import { NavigationTargetContext } from "../ipc/navigationTarget";
import { FileText } from "lucide-react";
import { Button } from "react-aria-components";
import { DiffAndReportPanel } from "../components/DiffAndReportPanel";
import { SmartField } from "../components/SmartField";
import { EmptyState } from "../components/ui/EmptyState";
import { buildInitialReportAst, buildTenThousandLineDiff } from "../data/m0Fixtures";
import { reportSnapshotToMarkdownAst } from "../ipc/connectedProjections";
import { pushUnleashRoute } from "../ipc/router";
import { useRuntimeContext } from "../ipc/runtimeContext";
import type {
  DiffDocument,
  GuiQueryInput,
  MarkdownDocumentAst,
  TransportAdapter,
} from "../ipc/types";
import { useIpcRead } from "../ipc/useIpcRead";
import { ReportComparison } from "./ReportComparison";
import { CatalogDetails, CatalogHeader, CatalogMeta, CatalogStatus } from "./catalogPresentation";
import {
  decodeReportChoices,
  decodeReportSnapshot,
  reportDate,
  reportReference,
  reportScopeLabel,
  reportSectionLabel,
  reportStatusLabel,
  reportTitle,
  type ReportChoice,
  type ReportSection,
  type ReportSnapshot,
} from "./reportPresentation";
import {
  downloadJsonFile,
  downloadMarkdownFile,
  sanitizeFilenameSegment,
} from "../utils/markdownExport";
import {
  CommandFeedbackBox,
  ParityOperationDrawer,
  QueryStateView,
  asOptionalRecord,
  asRecord,
  decodeRecordList,
  extractErrorDetails,
  isRemoteRuntimeSession,
  useProjectDirectory,
  useSpaceCommand,
  formatEnumLabel,
  readNumber,
  readOptionalNumber,
  readOptionalString,
  readString,
  readUrlSearchParam,
  useUrlSearchParamSync,
} from "./shared";

const REPORT_WINDOW_SIZE = 100;
const MAX_AUTOMATION_AUTO_HOPS = 10;
const EXPORT_ARTIFACT_CHUNK_BYTES = 1_048_576;
const MAX_EXPORT_ARTIFACT_CHUNKS = 64;

const COMPACT_REPORT_DATE = new Intl.DateTimeFormat("fr-FR", {
  day: "2-digit",
  month: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
});

function compactReportDate(timestamp: number | null): string | null {
  if (timestamp === null) return null;
  const date = new Date(timestamp);
  if (!Number.isFinite(date.getTime())) return null;
  return COMPACT_REPORT_DATE.format(date);
}

function formatReportSearchLabel(report: ReportChoice, projectName: string | null): string {
  const title = reportTitle(report.title, report.scope, report.reportId, projectName);
  const compactDate = compactReportDate(report.capturedAt);
  const ref = reportReference(report.reportId);
  return compactDate ? `${compactDate} · ${title} · ${ref}` : `${title} · ${ref}`;
}

type RepairAutomationOption = {
  readonly key: string;
  readonly entryId: string;
  readonly displayName: string;
  readonly mode: string | null;
  readonly version: number;
  readonly status: string;
  readonly updatedAtMs: number | null;
};

type RepairAutomationsPage = {
  readonly items: readonly RepairAutomationOption[];
  readonly nextCursor: string | null;
};

type ExportedReportArtifact = {
  readonly exportSeq: number;
  readonly reportId: string;
  readonly projectId: string;
  readonly title: string;
  readonly format: "markdown" | "json";
  readonly resultRef: string | null;
  readonly receiptId: string;
  readonly report: ReportChoice;
  readonly snapshot: ReportSnapshot | null;
  readonly projectName: string | null;
};

function exportArtifactKey(artifact: ExportedReportArtifact): string {
  return `${String(artifact.exportSeq)}:${artifact.reportId}:${artifact.receiptId}:${artifact.resultRef ?? ""}`;
}

function decodeRepairAutomationsPage(value: unknown): RepairAutomationsPage {
  const seen = new Set<string>();
  const rows: RepairAutomationOption[] = [];
  for (const row of decodeRecordList(value, ["automations", "items"])) {
    const entryId = readOptionalString(row, "automation_id") ?? readOptionalString(row, "id");
    const status = readString(row, "status", "draft");
    if (!entryId || (status !== "published" && status !== "deprecated")) continue;
    const version = readNumber(row, "version", 1);
    const key = `${entryId}@${String(version)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const rawName =
      readOptionalString(row, "name")?.trim() ||
      readOptionalString(row, "title")?.trim() ||
      readOptionalString(row, "display_name")?.trim() ||
      null;
    const mode = readOptionalString(row, "mode");
    const updatedAtMs = readOptionalNumber(row, "updated_at_ms");
    rows.push({
      key,
      entryId,
      displayName: rawName ?? entryId,
      mode,
      version,
      status,
      updatedAtMs: updatedAtMs !== null && updatedAtMs > 0 ? updatedAtMs : null,
    });
  }
  const container = asOptionalRecord(value);
  return {
    items: rows,
    nextCursor: container ? readOptionalString(container, "next_cursor") : null,
  };
}

function decodeBase64Bytes(encoded: string): Uint8Array {
  const binary = atob(encoded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

type ExportArtifactReadResult =
  | { readonly kind: "ok"; readonly text: string }
  | {
      readonly kind: "truncated";
      readonly nextOffsetBytes: number;
      readonly bytesRead: number;
    }
  | { readonly kind: "unavailable" };

type ExtractedReportContentResult =
  { readonly kind: "ok"; readonly content: string } | { readonly kind: "missing_content" };

/**
 * AUI-4518 : le service sérialise un objet JSON `report_export` dont `report_content`
 * porte le texte Markdown ou JSON demandé. Extrait et valide ce champ tout en conservant
 * le support si le contenu déjà extrait est renvoyé tel quel.
 */
function extractExportedReportContent(
  rawText: string,
  format: "markdown" | "json",
): ExtractedReportContentResult {
  const trimmed = rawText.trim();
  if (trimmed.length === 0) {
    return { kind: "missing_content" };
  }
  if (trimmed.startsWith("{")) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      const envelope = asOptionalRecord(parsed);
      if (envelope) {
        const hasEnvelopeMarkers =
          Object.hasOwn(envelope, "report_content") ||
          Object.hasOwn(envelope, "export_id") ||
          envelope.kind === "report_export" ||
          (format === "markdown" &&
            Object.hasOwn(envelope, "report_id") &&
            Object.hasOwn(envelope, "format"));
        if (hasEnvelopeMarkers) {
          const inner = envelope.report_content;
          if (typeof inner === "string" && inner.length > 0) {
            return { kind: "ok", content: inner };
          }
          if (format === "json" && typeof inner === "object" && inner !== null) {
            return { kind: "ok", content: JSON.stringify(inner, null, 2) };
          }
          return { kind: "missing_content" };
        }
      }
    } catch {
      // Pas du JSON valide : traiter comme du Markdown brut déjà extrait.
    }
  }
  return { kind: "ok", content: rawText };
}

async function readExportedArtifactContent(
  transport: TransportAdapter,
  projectId: string,
  artifactRef: string,
  initialOffsetBytes = 0,
): Promise<ExportArtifactReadResult> {
  const chunks: Uint8Array[] = [];
  let offsetBytes = initialOffsetBytes;
  let reachedEnd = false;
  for (let guard = 0; guard < MAX_EXPORT_ARTIFACT_CHUNKS; guard += 1) {
    const response = await transport.executeQuery("ReadArtifact", {
      project_id: projectId,
      payload: {
        artifact_ref: artifactRef,
        offset_bytes: offsetBytes,
        limit_bytes: EXPORT_ARTIFACT_CHUNK_BYTES,
      },
    });
    const rec = asOptionalRecord(response.result);
    if (!rec) return { kind: "unavailable" };
    const b64 = readOptionalString(rec, "data_base64");
    if (b64 !== null) {
      chunks.push(decodeBase64Bytes(b64));
    } else if (typeof rec.text === "string") {
      return { kind: "ok", text: rec.text };
    } else {
      return { kind: "unavailable" };
    }
    const nextOffset = readOptionalNumber(rec, "next_offset_bytes");
    if (nextOffset === null || nextOffset <= offsetBytes) {
      reachedEnd = true;
      break;
    }
    offsetBytes = nextOffset;
  }
  const totalLen = chunks.reduce((sum, part) => sum + part.byteLength, 0);
  if (!reachedEnd) {
    return {
      kind: "truncated",
      nextOffsetBytes: offsetBytes,
      bytesRead: totalLen,
    };
  }
  const merged = new Uint8Array(totalLen);
  let cursor = 0;
  for (const part of chunks) {
    merged.set(part, cursor);
    cursor += part.byteLength;
  }
  return { kind: "ok", text: new TextDecoder("utf-8").decode(merged) };
}

function buildCompleteReportMarkdown(
  report: ReportChoice,
  snapshot: ReportSnapshot,
  projectName: string | null,
): string {
  const heading = reportTitle(
    snapshot.title || report.title,
    snapshot.scope,
    snapshot.id,
    projectName,
  );
  const lines: string[] = [
    `# ${heading}`,
    "",
    `- **Portée** : ${reportScopeLabel(snapshot.scope)}`,
    `- **Statut** : ${reportStatusLabel(snapshot.status || report.status)}`,
  ];
  const capturedLabel = reportDate(snapshot.capturedAt ?? report.capturedAt);
  if (capturedLabel) {
    lines.push(`- **Capturé le** : ${capturedLabel}`);
  }
  lines.push("");

  if (snapshot.unavailableSections.length > 0 || snapshot.missing.length > 0) {
    lines.push("## Limites et couverture", "");
    if (snapshot.unavailableSections.length > 0) {
      lines.push(
        `- **Sections indisponibles** : ${snapshot.unavailableSections.map(reportSectionLabel).join(", ")}`,
      );
    }
    if (snapshot.missing.length > 0) {
      lines.push(
        `- **Sources indisponibles (${String(snapshot.missing.length)})** : ${snapshot.missing.join(", ")}`,
      );
    }
    lines.push("");
  }

  if (snapshot.rows.length > 0) {
    lines.push("## Verdicts", "");
    for (const row of snapshot.rows) {
      const refParts = [
        row.actionRef ? `action ${row.actionRef}` : null,
        row.evidenceRef ? `preuve ${row.evidenceRef}` : null,
      ].filter(Boolean);
      const suffix = refParts.length > 0 ? ` (${refParts.join(" · ")})` : "";
      lines.push(`- **${row.label}** : ${formatEnumLabel(row.verdict)}${suffix}`);
    }
    lines.push("");
  }

  for (const section of snapshot.sections) {
    const title = section.label || reportSectionLabel(section.key);
    lines.push(`## ${title}`);
    if (section.status && section.status !== "complete") {
      lines.push(`- **Statut de section** : ${reportStatusLabel(section.status)}`);
    }
    if (section.measures.length > 0) {
      for (const m of section.measures) {
        lines.push(`- **${m.label}** : ${String(m.value)}`);
      }
    } else {
      lines.push("_Aucune mesure projetée pour cette section._");
    }
    lines.push("");
  }

  return lines.join("\n");
}

function buildCompleteReportJson(
  report: ReportChoice,
  snapshot: ReportSnapshot,
  projectName: string | null,
): string {
  return JSON.stringify(
    {
      report_id: report.reportId,
      title: reportTitle(snapshot.title || report.title, snapshot.scope, snapshot.id, projectName),
      scope: snapshot.scope,
      status: snapshot.status || report.status,
      revision: report.revision,
      captured_at_ms: snapshot.capturedAt ?? report.capturedAt,
      missing_sources: snapshot.missing,
      unavailable_sections: snapshot.unavailableSections,
      rows: snapshot.rows,
      sections: snapshot.sections,
      snapshot,
    },
    null,
    2,
  );
}

function exportBaseFilename(report: ReportChoice): string {
  const idFallback = sanitizeFilenameSegment(report.reportId, "rapport");
  return sanitizeFilenameSegment(report.title, idFallback);
}

function ReportStatus({ status }: { status: string }) {
  return (
    <CatalogStatus
      label={reportStatusLabel(status)}
      tone={status === "complete" ? "success" : "attention"}
    />
  );
}

function readReportPage(value: unknown) {
  return {
    items: decodeReportChoices(value),
    next: Array.isArray(value) ? null : readOptionalString(asRecord(value), "next_cursor"),
  };
}

function ReportList({
  reports,
  selectedReport,
  projectName,
  onSelect,
}: {
  reports: readonly ReportChoice[];
  selectedReport: ReportChoice | null;
  projectName: string | null;
  onSelect: (id: string | null) => void;
}) {
  const [windowIndex, setWindowIndex] = useState(0);
  const [searchText, setSearchText] = useState("");
  const totalPages = Math.max(1, Math.ceil(reports.length / REPORT_WINDOW_SIZE));
  const safeWindowIndex = Math.min(windowIndex, totalPages - 1);
  const start = safeWindowIndex * REPORT_WINDOW_SIZE;
  const visibleReports = useMemo(
    () => reports.slice(start, start + REPORT_WINDOW_SIZE),
    [reports, start],
  );
  const smartFieldOptions = useMemo(() => {
    const query = searchText.trim().toLowerCase();
    const matched = query
      ? reports.filter((report) => {
          const title = reportTitle(report.title, report.scope, report.reportId, projectName);
          const dateText = reportDate(report.capturedAt) ?? "";
          const compactDate = compactReportDate(report.capturedAt) ?? "";
          return (
            report.reportId.toLowerCase().includes(query) ||
            reportReference(report.reportId).toLowerCase().includes(query) ||
            title.toLowerCase().includes(query) ||
            dateText.toLowerCase().includes(query) ||
            compactDate.toLowerCase().includes(query)
          );
        })
      : visibleReports;
    const bounded = matched.slice(0, REPORT_WINDOW_SIZE);
    if (selectedReport && !bounded.some((item) => item.reportId === selectedReport.reportId)) {
      bounded.unshift(selectedReport);
    }
    return bounded.map((report) => {
      const fullDate = reportDate(report.capturedAt);
      const compactDate = compactReportDate(report.capturedAt);
      const ref = reportReference(report.reportId);
      return {
        value: report.reportId,
        label: formatReportSearchLabel(report, projectName),
        description: fullDate
          ? `${fullDate} · ${ref}`
          : `${reportScopeLabel(report.scope)} · ${ref}`,
        keywords: [report.reportId, ref, compactDate ?? "", fullDate ?? ""],
      };
    });
  }, [projectName, reports, searchText, selectedReport, visibleReports]);

  return (
    <>
      {reports.length > 1 ? (
        <SmartField
          label="Rechercher un rapport"
          options={smartFieldOptions}
          value={selectedReport?.reportId ?? ""}
          onInputChange={setSearchText}
          onValueChange={(value) => {
            if (value) {
              const idx = reports.findIndex((item) => item.reportId === value);
              if (idx >= 0) {
                setWindowIndex(Math.floor(idx / REPORT_WINDOW_SIZE));
              }
            }
            onSelect(value || null);
          }}
        />
      ) : null}
      {totalPages > 1 ? (
        <div
          className="space-actions space-mt-1"
          role="navigation"
          aria-label="Pagination de la liste des rapports"
          data-testid="reports-window-pagination"
        >
          <span className="catalog-caption">
            Rapports {String(start + 1)} à{" "}
            {String(Math.min(start + REPORT_WINDOW_SIZE, reports.length))} sur{" "}
            {String(reports.length)}
          </span>
          <Button
            className="control-button"
            isDisabled={safeWindowIndex === 0}
            onPress={() => {
              setWindowIndex((n) => Math.max(0, n - 1));
            }}
          >
            Afficher les précédents
          </Button>
          <Button
            className="control-button"
            isDisabled={safeWindowIndex >= totalPages - 1}
            onPress={() => {
              setWindowIndex((n) => Math.min(totalPages - 1, n + 1));
            }}
          >
            Afficher les suivants
          </Button>
        </div>
      ) : null}
      <ul className="catalog-list">
        {visibleReports.map((item) => (
          <li key={item.reportId}>
            <Button
              className="catalog-row"
              aria-pressed={selectedReport?.reportId === item.reportId}
              onPress={() => {
                onSelect(item.reportId);
              }}
            >
              <span className="catalog-row-name">
                <strong>{reportTitle(item.title, item.scope, item.reportId, projectName)}</strong>
                <span className="catalog-caption">
                  {reportDate(item.capturedAt) ?? reportScopeLabel(item.scope)}
                </span>
              </span>
              <ReportStatus
                status={
                  selectedReport?.reportId === item.reportId ? selectedReport.status : item.status
                }
              />
            </Button>
          </li>
        ))}
      </ul>
    </>
  );
}

function SnapshotSectionView({ section }: { section: ReportSection }) {
  return (
    <section className="catalog-pane" aria-label={section.label}>
      <h3>{section.label}</h3>
      {section.status && section.status !== "complete" ? (
        <ReportStatus status={section.status} />
      ) : null}
      {section.measures.length > 0 ? (
        <CatalogMeta rows={section.measures.map((item) => [item.label, item.value])} />
      ) : (
        <p className="catalog-caption">Aucune mesure projetée pour cette section.</p>
      )}
    </section>
  );
}

export function ReportsSpace({
  transport,
  diff: providedDiff,
  reportAst: providedAst,
  demoMode = false,
  daemonReady = true,
}: {
  transport: TransportAdapter;
  diff?: DiffDocument | null;
  reportAst?: MarkdownDocumentAst | null;
  demoMode?: boolean;
  daemonReady?: boolean;
}) {
  const headingId = useId();
  const runtime = useRuntimeContext();
  const readOnlySession = runtime.remoteSession?.read_only === true;
  const [attempt, setAttempt] = useState(0);
  const [automationsAttempt, setAutomationsAttempt] = useState(0);
  const target = useContext(NavigationTargetContext);
  const [selection, setSelection] = useState<{ id: string | null; nonce: number | null }>(() => ({
    id: readUrlSearchParam("report"),
    nonce: null,
  }));
  const [pinnedReport, setPinnedReport] = useState<{
    readonly project: string;
    readonly report: ReportChoice;
  } | null>(null);
  const [exportFormat, setExportFormat] = useState<"markdown" | "json">(() =>
    readUrlSearchParam("reportFormat") === "json" ? "json" : "markdown",
  );
  const [exportedArtifact, setExportedArtifact] = useState<ExportedReportArtifact | null>(null);
  const [exportDownloadBusy, setExportDownloadBusy] = useState(false);
  // AUI-5210 : état unifié de téléchargement (évite d’afficher simultanément succès et échec).
  const [exportDownloadFeedback, setExportDownloadFeedback] = useState<
    | { readonly kind: "notice"; readonly message: string }
    | { readonly kind: "error"; readonly message: string }
    | null
  >(null);
  const [exportLocalFallbackOffer, setExportLocalFallbackOffer] = useState(false);
  // AUI-5211 : lier l’état de copie à la clé du reçu affiché et ignorer les résolutions obsolètes.
  const exportSeqRef = useRef(0);
  const currentExportKeyRef = useRef<string | null>(null);
  const copyAttemptSeqRef = useRef(0);
  const [exportRefCopyState, setExportRefCopyState] = useState<{
    readonly key: string;
    readonly status: "copied" | "error";
    readonly errorMessage: string | null;
  } | null>(null);
  const [demoCreateNotice, setDemoCreateNotice] = useState<string | null>(null);
  const [selectedRepairAutomationKey, setSelectedRepairAutomationKey] = useState<string | null>(
    () => readUrlSearchParam("repairAuto"),
  );
  const [createdRepairDraft, setCreatedRepairDraft] = useState<{
    readonly draftRef: string;
    readonly targetLabel: string;
    readonly projectId: string | null;
    readonly reportId: string | null;
  } | null>(null);
  const lastRepairSourceRef = useRef<{
    readonly projectId: string | null;
    readonly reportId: string | null;
  }>({ projectId: null, reportId: null });
  const reportReaderRef = useRef<HTMLDivElement | null>(null);
  const reportListRef = useRef<HTMLElement | null>(null);
  const demoDiff = useMemo(() => (demoMode ? buildTenThousandLineDiff(40) : null), [demoMode]);
  const demoAst = useMemo(() => (demoMode ? buildInitialReportAst() : null), [demoMode]);
  const projectsDir = useProjectDirectory(transport, null, attempt, daemonReady);
  const activeProject = projectsDir.selectedProjectId;
  const projectName = projectsDir.selectedProject?.name ?? null;
  const scrollToReportReader = useCallback(() => {
    const reader = reportReaderRef.current;
    if (!reader) return;
    if (typeof reader.scrollIntoView === "function") {
      reader.scrollIntoView({ behavior: "smooth", block: "start" });
    }
    reader.focus();
  }, []);
  const scrollToReportList = useCallback(() => {
    const list = reportListRef.current;
    if (!list) return;
    if (typeof list.scrollIntoView === "function") {
      list.scrollIntoView({ behavior: "smooth", block: "start" });
    }
    const activeBtn = list.querySelector<HTMLButtonElement>('button[aria-pressed="true"]');
    if (activeBtn) {
      activeBtn.focus();
    } else {
      list.focus();
    }
  }, []);
  function setSelectedReportId(id: string | null) {
    setSelection({ id, nonce: target?.nonce ?? null });
    if (id && typeof window !== "undefined" && window.innerWidth <= 900) {
      window.requestAnimationFrame(() => {
        scrollToReportReader();
      });
    }
  }
  const selectedReportId =
    target?.kind === "report" &&
    target.projectId === activeProject &&
    target.nonce !== selection.nonce
      ? (target.id ?? null)
      : selection.id;
  useUrlSearchParamSync({
    report: selectedReportId,
    reportFormat: exportFormat === "json" ? "json" : null,
    repairAuto: selectedRepairAutomationKey,
  });
  const [continuation, setContinuation] = useState<{
    project: string;
    cursor: string;
    previous: readonly ReportChoice[];
  } | null>(null);
  const [automationsContinuation, setAutomationsContinuation] = useState<{
    project: string;
    cursor: string;
    previous: readonly RepairAutomationOption[];
    autoHops: number;
  } | null>(null);
  const page = continuation?.project === activeProject ? continuation : null;
  const autoPage =
    automationsContinuation?.project === activeProject ? automationsContinuation : null;
  const req = useMemo<GuiQueryInput | null>(
    () =>
      daemonReady && activeProject
        ? {
            project_id: activeProject,
            payload: page ? { opaque_cursor: page.cursor } : {},
          }
        : null,
    [activeProject, daemonReady, page],
  );
  const reportsRead = useIpcRead(transport, "ListReports", req, readReportPage, attempt);
  const refresh = useCallback(() => {
    setContinuation(null);
    setAutomationsContinuation(null);
    setAttempt((number) => number + 1);
  }, []);
  const softRefresh = useCallback(() => {
    setAttempt((number) => number + 1);
  }, []);
  const cmd = useSpaceCommand(transport, (operation, receipt) => {
    if (operation === "CreateReportSnapshot") {
      setSelectedReportId(receipt.aggregate_id);
      refresh();
      return;
    }
    if (operation === "RepairAutomation") {
      setCreatedRepairDraft({
        draftRef: receipt.result_ref ?? receipt.aggregate_id,
        targetLabel: selectedRepairAutomationKey ?? receipt.aggregate_id,
        projectId: lastRepairSourceRef.current.projectId,
        reportId: lastRepairSourceRef.current.reportId,
      });
    }
    // Conserver la pagination courante après export ou réparation pour ne pas perdre un rapport de page > 1.
    softRefresh();
  });
  const resultPage = reportsRead.state === "ready" ? reportsRead.data : reportsRead.previousData;
  const reports = useMemo(() => {
    const byId = new Map((page?.previous ?? []).map((report) => [report.reportId, report]));
    for (const report of resultPage?.items ?? []) byId.set(report.reportId, report);
    return [...byId.values()];
  }, [page, resultPage]);
  const listedReport = selectedReportId
    ? (reports.find((report) => report.reportId === selectedReportId) ?? null)
    : (reports[0] ?? null);

  useEffect(() => {
    if (activeProject && listedReport) {
      setPinnedReport((prev) =>
        prev?.project === activeProject &&
        prev.report.reportId === listedReport.reportId &&
        prev.report.revision === listedReport.revision &&
        prev.report.status === listedReport.status
          ? prev
          : { project: activeProject, report: listedReport },
      );
    }
  }, [activeProject, listedReport]);

  const activePinnedReport =
    selectedReportId &&
    pinnedReport &&
    pinnedReport.project === activeProject &&
    pinnedReport.report.reportId === selectedReportId
      ? pinnedReport.report
      : null;
  const resolvedReport = listedReport ?? activePinnedReport;
  const reportId = resolvedReport?.reportId ?? null;

  const snapshotReq = useMemo<GuiQueryInput | null>(
    () =>
      daemonReady && !demoMode && providedAst === undefined && activeProject && reportId
        ? { project_id: activeProject, payload: { report_id: reportId } }
        : null,
    [activeProject, daemonReady, demoMode, providedAst, reportId],
  );
  const snapshotRead = useIpcRead(
    transport,
    "GetReportSnapshot",
    snapshotReq,
    decodeReportSnapshot,
    attempt,
  );
  const snapshot =
    snapshotRead.state === "ready" && snapshotRead.data.id === reportId ? snapshotRead.data : null;
  const selectedReport =
    resolvedReport && snapshot?.status
      ? { ...resolvedReport, status: snapshot.status }
      : resolvedReport;

  const automationsReq = useMemo<GuiQueryInput | null>(
    () =>
      daemonReady && activeProject && reportId
        ? {
            project_id: activeProject,
            payload: autoPage ? { opaque_cursor: autoPage.cursor } : {},
          }
        : null,
    [activeProject, autoPage, daemonReady, reportId],
  );
  const automationsRead = useIpcRead(
    transport,
    "SearchAutomations",
    automationsReq,
    decodeRepairAutomationsPage,
    attempt + automationsAttempt,
  );
  const automationsPageData =
    automationsRead.state === "ready" ? automationsRead.data : automationsRead.previousData;
  const repairTargets = useMemo(() => {
    const byKey = new Map((autoPage?.previous ?? []).map((item) => [item.key, item]));
    for (const item of automationsPageData?.items ?? []) {
      byKey.set(item.key, item);
    }
    return [...byKey.values()];
  }, [autoPage, automationsPageData]);
  const automationsNextCursor = automationsPageData?.nextCursor ?? null;

  // Si la première page ne contient que des brouillons mais qu’une suite existe, avancer automatiquement.
  useEffect(() => {
    if (
      !activeProject ||
      automationsRead.state !== "ready" ||
      repairTargets.length > 0 ||
      !automationsNextCursor ||
      automationsNextCursor === autoPage?.cursor ||
      (autoPage?.autoHops ?? 0) >= MAX_AUTOMATION_AUTO_HOPS
    ) {
      return;
    }
    setAutomationsContinuation({
      project: activeProject,
      cursor: automationsNextCursor,
      previous: repairTargets,
      autoHops: (autoPage?.autoHops ?? 0) + 1,
    });
  }, [activeProject, autoPage, automationsNextCursor, automationsRead.state, repairTargets]);

  // N’auto-sélectionner une cible de réparation que si elle correspond explicitement au rapport d’automatisation.
  const matchedAutomationTarget = useMemo(() => {
    if (snapshot?.scope !== "automation" || !snapshot.subject) {
      return null;
    }
    return (
      repairTargets.find(
        (item) => item.entryId === snapshot.subject || item.key === snapshot.subject,
      ) ?? null
    );
  }, [repairTargets, snapshot]);

  const selectedRepairTarget =
    selectedRepairAutomationKey === null
      ? matchedAutomationTarget
      : (repairTargets.find((item) => item.key === selectedRepairAutomationKey) ?? null);
  const repairTargetEntryId = selectedRepairTarget?.entryId ?? null;
  const repairTargetVersion = selectedRepairTarget?.version ?? null;

  // Attendre un catalogue prêt et stabiliser la requête sur des clés primitives (zéro double lecture).
  const repairVersionReq = useMemo<GuiQueryInput | null>(
    () =>
      daemonReady &&
      activeProject &&
      automationsRead.state === "ready" &&
      repairTargetEntryId !== null &&
      repairTargetVersion !== null
        ? {
            project_id: activeProject,
            payload: {
              entry_id: repairTargetEntryId,
              version: repairTargetVersion,
            },
          }
        : null,
    [activeProject, automationsRead.state, daemonReady, repairTargetEntryId, repairTargetVersion],
  );
  const repairVersionRead = useIpcRead(
    transport,
    "GetAutomationVersion",
    repairVersionReq,
    asRecord,
    attempt,
  );
  const repairAutomationVersionId =
    repairVersionRead.state === "ready"
      ? readOptionalString(repairVersionRead.data, "automation_version_id")
      : null;
  const noPublishedAutomation =
    automationsRead.state === "ready" && repairTargets.length === 0 && !automationsNextCursor;
  const outcome = snapshot?.sections.find((section) => section.key === "outcome");
  const supportingSections =
    snapshot?.sections.filter((section) => section.key !== "outcome") ?? [];
  const snapshotRows = snapshot?.rows.filter((row) => row.actionRef || row.evidenceRef) ?? [];
  const effectiveDiff = providedDiff !== undefined ? providedDiff : demoDiff;
  const effectiveAst =
    providedAst !== undefined
      ? providedAst
      : demoMode
        ? demoAst
        : snapshot
          ? reportSnapshotToMarkdownAst({
              title: reportTitle(snapshot.title, snapshot.scope, snapshot.id, projectName),
              scope: reportScopeLabel(snapshot.scope),
              status: reportStatusLabel(snapshot.status),
              rows: snapshot.rows.map((row) => ({
                key: row.label,
                verdict: formatEnumLabel(row.verdict),
              })),
            })
          : null;
  const busy = cmd.state.kind === "submitting";
  const pendingOperation = cmd.state.kind === "submitting" ? cmd.state.operation : null;
  const actionsEnabled = Boolean(
    !readOnlySession && activeProject && selectedReport && reportsRead.state === "ready" && !busy,
  );
  const canRequestRepair =
    actionsEnabled && automationsRead.state === "ready" && repairAutomationVersionId !== null;

  const triggerLocalProjectionDownload = useCallback((artifact: ExportedReportArtifact) => {
    setExportDownloadFeedback(null);
    if (!artifact.snapshot) {
      setExportDownloadFeedback({
        kind: "error",
        message:
          "La projection complète du rapport n’est pas disponible pour produire une copie locale.",
      });
      return;
    }
    const content =
      artifact.format === "json"
        ? buildCompleteReportJson(artifact.report, artifact.snapshot, artifact.projectName)
        : buildCompleteReportMarkdown(artifact.report, artifact.snapshot, artifact.projectName);
    const baseName = exportBaseFilename(artifact.report);
    const ok =
      artifact.format === "json"
        ? downloadJsonFile(`${baseName}.json`, content)
        : downloadMarkdownFile(`${baseName}.md`, content);
    if (!ok) {
      setExportDownloadFeedback({
        kind: "error",
        message:
          "Le navigateur n’a pas pu lancer le téléchargement du fichier. Vérifiez les autorisations puis utilisez le bouton de reprise ci-dessous.",
      });
      return;
    }
    setExportDownloadFeedback({
      kind: "notice",
      message:
        "Copie locale générée depuis la projection de l’interface (distincte du fichier exporté côté service).",
    });
  }, []);

  const triggerExportDownload = useCallback(
    async (artifact: ExportedReportArtifact) => {
      setExportDownloadBusy(true);
      setExportDownloadFeedback(null);
      setExportLocalFallbackOffer(false);
      try {
        let content: string | null = null;
        if (artifact.resultRef && artifact.resultRef.startsWith("export:")) {
          let readResult: ExportArtifactReadResult;
          try {
            readResult = await readExportedArtifactContent(
              transport,
              artifact.projectId,
              artifact.resultRef,
            );
          } catch {
            readResult = { kind: "unavailable" };
          }
          if (readResult.kind === "truncated") {
            setExportDownloadFeedback({
              kind: "error",
              message: `Le document exporté dépasse la limite de lecture navigateur (${String(MAX_EXPORT_ARTIFACT_CHUNKS)} blocs, ${readResult.bytesRead.toLocaleString("fr-FR")} octets lus, suite à l’octet ${String(readResult.nextOffsetBytes)}). Téléchargement interrompu pour éviter un fichier tronqué.`,
            });
            setExportLocalFallbackOffer(artifact.snapshot !== null);
            return;
          }
          if (readResult.kind === "unavailable") {
            setExportDownloadFeedback({
              kind: "error",
              message: artifact.snapshot
                ? "Impossible de relire le document exporté depuis le service. Vous pouvez réessayer la lecture du service ou télécharger explicitement une copie locale générée depuis la projection."
                : "Le document exporté est enregistré côté service mais sa lecture directe et la projection complète du rapport sont actuellement indisponibles. Réessayez après actualisation.",
            });
            setExportLocalFallbackOffer(artifact.snapshot !== null);
            return;
          }
          const extracted = extractExportedReportContent(readResult.text, artifact.format);
          if (extracted.kind === "missing_content") {
            setExportDownloadFeedback({
              kind: "error",
              message:
                "L’enveloppe renvoyée par le service ne contient pas le contenu du rapport demandé (report_content absent). Aucun fichier brut n’a été enregistré.",
            });
            setExportLocalFallbackOffer(artifact.snapshot !== null);
            return;
          }
          content = extracted.content;
        } else {
          if (!artifact.snapshot) {
            setExportDownloadFeedback({
              kind: "error",
              message:
                "La projection complète du rapport n’est pas disponible pour produire le fichier localement.",
            });
            return;
          }
          content =
            artifact.format === "json"
              ? buildCompleteReportJson(artifact.report, artifact.snapshot, artifact.projectName)
              : buildCompleteReportMarkdown(
                  artifact.report,
                  artifact.snapshot,
                  artifact.projectName,
                );
        }
        const baseName = exportBaseFilename(artifact.report);
        const ok =
          artifact.format === "json"
            ? downloadJsonFile(`${baseName}.json`, content)
            : downloadMarkdownFile(`${baseName}.md`, content);
        if (!ok) {
          setExportDownloadFeedback({
            kind: "error",
            message:
              "Le navigateur n’a pas pu lancer le téléchargement du fichier. Vérifiez les autorisations puis utilisez le bouton de reprise ci-dessous.",
          });
        } else if (!artifact.resultRef?.startsWith("export:")) {
          setExportDownloadFeedback({
            kind: "notice",
            message:
              "Copie locale générée depuis la projection de l’interface (aucune référence d’export distante fournie).",
          });
        }
      } catch (err) {
        setExportDownloadFeedback({
          kind: "error",
          message: `Impossible de récupérer le document exporté : ${extractErrorDetails(err).message}`,
        });
      } finally {
        setExportDownloadBusy(false);
      }
    },
    [transport],
  );

  const exportDisabledMessage = readOnlySession
    ? "Export désactivé en session lecture seule."
    : busy
      ? "Une commande est en cours d’exécution sur ce rapport…"
      : reportsRead.state !== "ready"
        ? "Attendez la fin de la lecture du catalogue des rapports avant d’exporter."
        : "Sélectionnez un rapport dans un projet actif pour l’exporter.";

  const activeExportArtifact =
    exportedArtifact && exportedArtifact.reportId === selectedReport?.reportId
      ? exportedArtifact
      : null;
  const activeExportKey = activeExportArtifact ? exportArtifactKey(activeExportArtifact) : null;
  currentExportKeyRef.current = activeExportKey;
  const exportRefCopied =
    activeExportKey !== null &&
    exportRefCopyState?.key === activeExportKey &&
    exportRefCopyState.status === "copied";
  const exportRefCopyError =
    activeExportKey !== null &&
    exportRefCopyState?.key === activeExportKey &&
    exportRefCopyState.status === "error"
      ? exportRefCopyState.errorMessage
      : null;

  const isIndependentDemoReport = Boolean(
    effectiveAst && (demoMode || (providedAst !== undefined && !snapshot)),
  );
  const selectedCapturedLabel = reportDate(
    snapshot?.capturedAt ?? selectedReport?.capturedAt ?? null,
  );
  const reportReaderSubtitle = isIndependentDemoReport
    ? "Exemple de démonstration indépendant de la liste des rapports du projet."
    : selectedReport
      ? selectedCapturedLabel
        ? `Capturé le ${selectedCapturedLabel} · ${reportStatusLabel(selectedReport.status)}`
        : `Date de capture non renseignée · ${reportReference(selectedReport.reportId)} · ${reportStatusLabel(selectedReport.status)}`
      : null;

  const activeRepairDraft =
    createdRepairDraft &&
    createdRepairDraft.projectId === activeProject &&
    createdRepairDraft.reportId === selectedReport?.reportId
      ? createdRepairDraft
      : null;

  return (
    <section className="catalog-page reports-space" aria-labelledby={headingId}>
      <CatalogHeader
        id={headingId}
        title="Rapports"
        description="Consultez et comparez les résultats de votre projet."
        actions={
          <>
            <Button className="control-button" onPress={refresh}>
              Actualiser
            </Button>
            <Button
              className="control-button control-button-primary"
              isDisabled={readOnlySession || !activeProject || busy}
              onPress={() => {
                if (demoMode) {
                  setDemoCreateNotice(
                    "Mode démonstration : la création de rapport est simulée sans enregistrer de nouvel instantané ; le rapport d’exemple reste affiché.",
                  );
                  return;
                }
                if (!readOnlySession && activeProject)
                  void cmd.submit("CreateReportSnapshot", {
                    projectId: activeProject,
                    payload: { scope: "project" },
                  });
              }}
            >
              Créer un rapport
            </Button>
          </>
        }
      />
      {demoCreateNotice ? (
        <div className="space-warning-box" role="status" data-testid="report-demo-create-notice">
          <span>{demoCreateNotice}</span>
        </div>
      ) : null}
      <CommandFeedbackBox
        state={cmd.state}
        testId="reports-command-feedback"
        onRetryPreserved={() => {
          void cmd.retryPreserved();
        }}
        onInspectReceipt={() => {
          void cmd.inspectReceipt();
        }}
      />
      <div className={reportId || effectiveAst ? "catalog-layout" : "catalog-stack"}>
        <section
          ref={reportListRef}
          tabIndex={-1}
          className="catalog-pane"
          aria-label="Rapports disponibles"
        >
          <div className="panel-header">
            <h3>Rapports du projet</h3>
            {selectedReport || effectiveAst ? (
              <Button
                className="control-button"
                data-testid="jump-to-report-reader"
                onPress={scrollToReportReader}
              >
                Lire le rapport sélectionné
              </Button>
            ) : null}
          </div>
          {isIndependentDemoReport ? (
            <p
              className="catalog-caption"
              role="status"
              data-testid="report-demo-provenance-notice"
            >
              Le rapport affiché dans le lecteur est un exemple de démonstration indépendant de
              cette liste.
            </p>
          ) : null}
          {selectedReportId && !listedReport && reportsRead.state === "ready" ? (
            <p role="status">
              Le rapport demandé est absent de cette page. Sélectionnez un rapport ou chargez les
              rapports suivants.
            </p>
          ) : null}
          {!activeProject ? (
            demoMode ? (
              <p className="catalog-caption">Le rapport d’exemple est ouvert.</p>
            ) : projectsDir.projectsRead.state === "error" ? (
              <div role="alert" className="space-error-box">
                <span>Impossible de charger les projets.</span>
                <Button className="control-button" onPress={refresh}>
                  Réessayer
                </Button>
              </div>
            ) : (
              <p className="catalog-empty">
                Sélectionnez un projet pour créer ou consulter un rapport.
              </p>
            )
          ) : (
            <QueryStateView
              reading={reportsRead}
              emptyCheck={() => false}
              emptyLabel="Aucun rapport pour ce projet."
              loadingLabel="Chargement des rapports…"
              errorLabel="Impossible de charger les rapports."
              onRetry={() => {
                setAttempt((n) => n + 1);
              }}
            >
              {({ next }) =>
                reports.length === 0 ? (
                  <div data-testid="reports-empty-state">
                    <EmptyState
                      icon={<FileText size={20} strokeWidth={1.75} />}
                      title="Aucun rapport pour ce projet."
                      description="Les rapports capturent les résultats, verdicts et métriques de vos missions pour suivre la qualité et comparer vos exécutions."
                      action={
                        <Button
                          className="control-button control-button-primary"
                          data-testid="reports-empty-launch-mission"
                          onPress={() => {
                            if (typeof window !== "undefined") {
                              pushUnleashRoute({ destination: "conversations" });
                              window.dispatchEvent(new PopStateEvent("popstate"));
                            }
                          }}
                        >
                          Lancer une mission pour générer un rapport
                        </Button>
                      }
                    />
                  </div>
                ) : (
                  <>
                    <ReportList
                      reports={reports}
                      selectedReport={selectedReport}
                      projectName={projectName}
                      onSelect={setSelectedReportId}
                    />
                    {next && next !== page?.cursor ? (
                      <Button
                        className="control-button"
                        onPress={() => {
                          setContinuation({
                            project: activeProject,
                            cursor: next,
                            previous: reports,
                          });
                        }}
                      >
                        Charger les rapports suivants
                      </Button>
                    ) : null}
                  </>
                )
              }
            </QueryStateView>
          )}
        </section>

        {reportId || effectiveAst ? (
          <div ref={reportReaderRef} tabIndex={-1} className="catalog-stack">
            {outcome ? <SnapshotSectionView section={outcome} /> : null}
            {reportId && snapshotReq && snapshotRead.state === "loading" && !effectiveAst ? (
              <p role="status" className="catalog-pane">
                Chargement du rapport…
              </p>
            ) : (
              <DiffAndReportPanel
                mode="report"
                diff={null}
                reportAst={effectiveAst}
                reportSubtitle={reportReaderSubtitle}
                reportDetailsTitle="Détails du rendu"
                reportHeaderAction={
                  reports.length > 0 ? (
                    <Button
                      className="control-button"
                      data-testid="return-to-report-list"
                      onPress={scrollToReportList}
                    >
                      Retour à la liste
                    </Button>
                  ) : null
                }
                reportErrorLabel={
                  snapshotReq && snapshotRead.state === "error"
                    ? "Impossible d’ouvrir ce rapport."
                    : null
                }
              />
            )}
            {snapshot?.unavailableSections.length ? (
              <p className="catalog-pane" role="status">
                Sections indisponibles dans cette projection.{" "}
                {snapshot.unavailableSections.map(reportSectionLabel).join(", ")}.
              </p>
            ) : null}
            {snapshot?.missing.length ? (
              <p className="catalog-pane" role="status">
                {snapshot.missing.length === 1
                  ? "Une source indisponible pour ce rapport."
                  : `${String(snapshot.missing.length)} sources indisponibles pour ce rapport.`}
              </p>
            ) : null}
            {supportingSections.length > 0 ? (
              <CatalogDetails title="Autres sections du rapport">
                {supportingSections.map((section) => (
                  <SnapshotSectionView key={section.key} section={section} />
                ))}
              </CatalogDetails>
            ) : null}
            {selectedReport ? (
              <section className="catalog-pane" aria-label="Actions pour le rapport sélectionné">
                <div className="space-actions space-actions-align-end">
                  <label className="space-field">
                    <span>Format d’export</span>
                    <select
                      className="control-input"
                      value={exportFormat}
                      onChange={(event) => {
                        setExportFormat(event.currentTarget.value === "json" ? "json" : "markdown");
                      }}
                    >
                      <option value="markdown">Markdown (.md)</option>
                      <option value="json">JSON (.json)</option>
                    </select>
                  </label>
                  <Button
                    className="control-button"
                    isPending={pendingOperation === "ExportReport"}
                    isDisabled={!actionsEnabled}
                    onPress={() => {
                      if (!actionsEnabled || !activeProject) return;
                      const capturedReport = selectedReport;
                      const capturedFormat = exportFormat;
                      const capturedSnapshot =
                        snapshot && snapshot.id === capturedReport.reportId ? snapshot : null;
                      const capturedProjectId = activeProject;
                      const capturedProjectName = projectName;
                      setExportDownloadFeedback(null);
                      setExportLocalFallbackOffer(false);
                      void (async () => {
                        const receipt = await cmd.submitReceipt("ExportReport", {
                          projectId: capturedProjectId,
                          aggregateId: capturedReport.reportId,
                          expectedRevision: capturedReport.revision,
                          payload: { format: capturedFormat },
                        });
                        if (!receipt) {
                          // Ne jamais déclencher de téléchargement tant que le reçu n’est pas confirmé.
                          return;
                        }
                        exportSeqRef.current += 1;
                        const artifact: ExportedReportArtifact = {
                          exportSeq: exportSeqRef.current,
                          reportId: capturedReport.reportId,
                          projectId: capturedProjectId,
                          title: capturedReport.title,
                          format: capturedFormat,
                          resultRef: receipt.result_ref ?? null,
                          receiptId: receipt.receipt_id,
                          report: capturedReport,
                          snapshot: capturedSnapshot,
                          projectName: capturedProjectName,
                        };
                        currentExportKeyRef.current = exportArtifactKey(artifact);
                        copyAttemptSeqRef.current += 1;
                        setExportRefCopyState(null);
                        setExportDownloadFeedback(null);
                        setExportLocalFallbackOffer(false);
                        setExportedArtifact(artifact);
                        if (
                          isRemoteRuntimeSession(runtime) &&
                          (artifact.resultRef?.startsWith("export:") || artifact.snapshot !== null)
                        ) {
                          await triggerExportDownload(artifact);
                        }
                      })();
                    }}
                  >
                    Exporter
                  </Button>
                </div>
                {!actionsEnabled ? (
                  <p className="space-muted" data-testid="report-export-disabled-hint">
                    {exportDisabledMessage}
                  </p>
                ) : null}
                {activeExportArtifact ? (
                  <div
                    className="space-receipt-card space-mt-2"
                    role="region"
                    aria-label="Document exporté prêt"
                    data-testid="report-export-ready"
                  >
                    <p className="space-subtitle">
                      <strong>
                        Export {activeExportArtifact.format === "json" ? "JSON" : "Markdown"} prêt
                      </strong>
                      {activeExportArtifact.resultRef ? (
                        <>
                          {" · "}Référence :{" "}
                          <span className="mono">{activeExportArtifact.resultRef}</span>
                        </>
                      ) : (
                        <> · Copie locale uniquement (projection)</>
                      )}
                    </p>
                    <div className="space-actions space-mt-1">
                      <Button
                        className="control-button control-button-primary"
                        isPending={exportDownloadBusy}
                        isDisabled={exportDownloadBusy}
                        onPress={() => {
                          void triggerExportDownload(activeExportArtifact);
                        }}
                      >
                        {activeExportArtifact.resultRef?.startsWith("export:")
                          ? "Télécharger le document exporté"
                          : "Télécharger la copie locale (projection)"}
                      </Button>
                      {exportLocalFallbackOffer && activeExportArtifact.snapshot ? (
                        <Button
                          className="control-button"
                          data-testid="report-export-local-fallback"
                          onPress={() => {
                            triggerLocalProjectionDownload(activeExportArtifact);
                          }}
                        >
                          Télécharger une copie locale (projection)
                        </Button>
                      ) : null}
                      {activeExportArtifact.resultRef ? (
                        <Button
                          className="control-button"
                          onPress={() => {
                            const ref = activeExportArtifact.resultRef;
                            if (!ref) return;
                            const targetKey = exportArtifactKey(activeExportArtifact);
                            copyAttemptSeqRef.current += 1;
                            const attemptSeq = copyAttemptSeqRef.current;
                            setExportRefCopyState((prev) =>
                              prev?.key === targetKey && prev.status === "error" ? null : prev,
                            );
                            try {
                              const clipboard =
                                typeof navigator !== "undefined" ? navigator.clipboard : undefined;
                              if (clipboard && typeof clipboard.writeText === "function") {
                                void clipboard.writeText(ref).then(
                                  () => {
                                    if (
                                      copyAttemptSeqRef.current !== attemptSeq ||
                                      currentExportKeyRef.current !== targetKey
                                    ) {
                                      return;
                                    }
                                    setExportRefCopyState({
                                      key: targetKey,
                                      status: "copied",
                                      errorMessage: null,
                                    });
                                  },
                                  () => {
                                    if (
                                      copyAttemptSeqRef.current !== attemptSeq ||
                                      currentExportKeyRef.current !== targetKey
                                    ) {
                                      return;
                                    }
                                    setExportRefCopyState({
                                      key: targetKey,
                                      status: "error",
                                      errorMessage:
                                        "Copie automatique refusée par le navigateur. Sélectionnez et copiez la référence manuellement ci-dessous.",
                                    });
                                  },
                                );
                              } else {
                                setExportRefCopyState({
                                  key: targetKey,
                                  status: "error",
                                  errorMessage:
                                    "Presse-papiers indisponible dans ce contexte. Sélectionnez et copiez la référence manuellement ci-dessous.",
                                });
                              }
                            } catch {
                              setExportRefCopyState({
                                key: targetKey,
                                status: "error",
                                errorMessage:
                                  "Presse-papiers indisponible dans ce contexte. Sélectionnez et copiez la référence manuellement ci-dessous.",
                              });
                            }
                          }}
                        >
                          {exportRefCopied ? "Référence copiée" : "Copier la référence"}
                        </Button>
                      ) : null}
                    </div>
                    {exportDownloadFeedback?.kind === "notice" ? (
                      <p
                        role="status"
                        aria-live="polite"
                        className="space-subtitle space-mt-1"
                        data-testid="report-export-download-notice"
                      >
                        {exportDownloadFeedback.message}
                      </p>
                    ) : null}
                    {exportDownloadFeedback?.kind === "error" ? (
                      <div
                        role="alert"
                        className="space-error-box space-mt-1"
                        data-testid="report-export-download-error"
                      >
                        <span>{exportDownloadFeedback.message}</span>
                      </div>
                    ) : null}
                    {exportRefCopyError && activeExportArtifact.resultRef ? (
                      <div
                        role="alert"
                        className="space-error-box space-mt-1"
                        data-testid="report-export-copy-error"
                      >
                        <span>{exportRefCopyError}</span>
                        <input
                          type="text"
                          readOnly
                          className="control-input mono"
                          aria-label="Référence d’export à copier manuellement"
                          value={activeExportArtifact.resultRef}
                          onFocus={(event) => {
                            event.currentTarget.select();
                          }}
                        />
                      </div>
                    ) : null}
                  </div>
                ) : null}
                {activeProject &&
                (reports.length > 1 || Boolean(readUrlSearchParam("compareReport"))) ? (
                  <ReportComparison
                    key={selectedReport.reportId}
                    transport={transport}
                    projectId={activeProject}
                    projectName={projectName}
                    reportId={selectedReport.reportId}
                    leftSnapshot={snapshot}
                    reports={reports}
                    attempt={attempt}
                  />
                ) : null}
                <CatalogDetails title="Réparation d’automatisation">
                  <p className="catalog-caption">
                    La demande crée un brouillon de réparation d’automatisation relié au rapport
                    sélectionné, consultable dans l’espace Automatisations.
                  </p>
                  {automationsRead.state === "loading" ? (
                    <p role="status">Lecture du catalogue…</p>
                  ) : automationsRead.state === "error" ? (
                    <div role="alert" className="space-error-box">
                      <span>
                        Lecture du catalogue impossible.
                        {repairTargets.length > 0
                          ? " Dernière lecture connue affichée (non vérifiée)."
                          : " Actualisez les rapports ou réessayez le catalogue."}
                      </span>
                      <Button
                        className="control-button"
                        onPress={() => {
                          setAutomationsAttempt((n) => n + 1);
                        }}
                      >
                        Réessayer le catalogue
                      </Button>
                    </div>
                  ) : !noPublishedAutomation &&
                    (selectedRepairAutomationKey !== null ||
                      (snapshot?.scope === "automation" && Boolean(snapshot.subject))) &&
                    !selectedRepairTarget ? (
                    automationsNextCursor && automationsNextCursor !== autoPage?.cursor ? (
                      <p role="status" data-testid="repair-target-not-loaded-yet">
                        La version cible n’est pas encore chargée dans les pages suivantes du
                        catalogue. Chargez les automatisations suivantes pour la retrouver ou
                        choisissez une autre version.
                      </p>
                    ) : selectedRepairAutomationKey !== null ? (
                      <p role="alert">
                        La version choisie ne figure plus dans le catalogue. Choisissez une autre
                        version.
                      </p>
                    ) : (
                      <p role="status" className="catalog-caption">
                        Choisissez explicitement l’automatisation publiée à réparer pour ce rapport.
                      </p>
                    )
                  ) : !noPublishedAutomation &&
                    selectedRepairAutomationKey === null &&
                    !selectedRepairTarget &&
                    repairTargets.length > 0 ? (
                    <p role="status" className="catalog-caption">
                      Choisissez explicitement l’automatisation publiée à réparer pour ce rapport.
                    </p>
                  ) : selectedRepairTarget && repairVersionRead.state === "loading" ? (
                    <p role="status">Lecture de la version source…</p>
                  ) : selectedRepairTarget && !repairAutomationVersionId ? (
                    <p role="alert">Version source indisponible. Actualisez les rapports.</p>
                  ) : null}
                  {repairTargets.length > 0 ? (
                    <SmartField
                      label="Automatisation à réparer"
                      disabled={automationsRead.state === "error"}
                      options={repairTargets.map((item) => {
                        const updatedLabel = compactReportDate(item.updatedAtMs);
                        const descriptionParts = [
                          formatEnumLabel(item.status),
                          ...(updatedLabel ? [`Mis à jour le ${updatedLabel}`] : []),
                          ...(item.displayName !== item.entryId ? [item.entryId] : []),
                        ];
                        return {
                          value: item.key,
                          label: `${item.displayName} · v${String(item.version)}${
                            item.mode ? ` · ${formatEnumLabel(item.mode)}` : ""
                          }`,
                          description: descriptionParts.join(" · "),
                          keywords: [item.entryId, item.displayName, item.mode ?? ""],
                        };
                      })}
                      value={selectedRepairTarget?.key ?? ""}
                      onValueChange={(value) => {
                        setSelectedRepairAutomationKey(value || null);
                      }}
                    />
                  ) : noPublishedAutomation ? (
                    <p className="catalog-caption">
                      Aucune automatisation publiée dans ce projet — publiez une automatisation
                      avant de lancer une réparation.
                    </p>
                  ) : null}
                  {automationsNextCursor && automationsNextCursor !== autoPage?.cursor ? (
                    <div className="space-actions space-mt-1">
                      <Button
                        className="control-button"
                        isDisabled={automationsRead.state === "loading"}
                        onPress={() => {
                          if (!activeProject) return;
                          setAutomationsContinuation({
                            project: activeProject,
                            cursor: automationsNextCursor,
                            previous: repairTargets,
                            autoHops: autoPage?.autoHops ?? 0,
                          });
                        }}
                      >
                        Charger les automatisations suivantes
                      </Button>
                    </div>
                  ) : null}
                  <div className="space-actions">
                    <Button
                      className="control-button"
                      isPending={pendingOperation === "RepairAutomation"}
                      isDisabled={!canRequestRepair}
                      onPress={() => {
                        if (!repairAutomationVersionId) return;
                        lastRepairSourceRef.current = {
                          projectId: activeProject,
                          reportId: selectedReport.reportId,
                        };
                        void cmd.submit("RepairAutomation", {
                          projectId: activeProject,
                          payload: {
                            source_automation_version_id: repairAutomationVersionId,
                            source_report_id: selectedReport.reportId,
                            reason: "Réparation séparée après dérive observée",
                          },
                        });
                      }}
                    >
                      Demander une réparation
                    </Button>
                  </div>
                  {activeRepairDraft ? (
                    <div
                      className="space-receipt-card space-mt-2"
                      role="status"
                      data-testid="repair-draft-created"
                    >
                      <p className="space-subtitle">
                        Brouillon de réparation créé :{" "}
                        <span className="mono">{activeRepairDraft.draftRef}</span>. Retrouvez-le
                        dans l’espace Automatisations pour le relire et le publier.
                      </p>
                    </div>
                  ) : null}
                </CatalogDetails>
                <CatalogDetails title="Références et métadonnées du rapport">
                  <CatalogMeta
                    rows={[
                      ["Identifiant", selectedReport.reportId],
                      ["Sujet", snapshot?.subject],
                      ["Empreinte", snapshot?.contentHash],
                      ["Séquence de capture", snapshot?.sequence],
                      ["Portée", selectedReport.scope],
                      ["Révision", selectedReport.revision],
                      ["Format", selectedReport.format],
                      ["Statut", selectedReport.status],
                      ["Verdict", selectedReport.verdict],
                      ["Coût rapporté", selectedReport.costSummary],
                    ]}
                  />
                  {snapshot?.missing.length ? (
                    <ul>
                      {snapshot.missing.map((source) => (
                        <li key={source}>{source}</li>
                      ))}
                    </ul>
                  ) : null}
                  {snapshotRows.map((row) => (
                    <CatalogMeta
                      key={row.label}
                      rows={[
                        [`${row.label} · Action`, row.actionRef],
                        [`${row.label} · Preuve`, row.evidenceRef],
                      ]}
                    />
                  ))}
                </CatalogDetails>
              </section>
            ) : null}
          </div>
        ) : null}
      </div>
      {effectiveDiff ? (
        <CatalogDetails title="Modifications Git associées">
          <DiffAndReportPanel mode="diff" diff={effectiveDiff} reportAst={null} />
        </CatalogDetails>
      ) : null}
      <ParityOperationDrawer
        spaceId="reports"
        transport={transport}
        projectId={activeProject}
        defaultAggregateId={reportId}
      />
    </section>
  );
}
