// SPDX-License-Identifier: Apache-2.0

import { useCallback, useContext, useEffect, useId, useMemo, useRef, useState } from "react";
import { formatLocalizedNumber, getDateTimeFormatter } from "../i18n/formatters";
import { NavigationTargetContext } from "../ipc/navigationTarget";
import { FileText } from "lucide-react";
import { Button } from "react-aria-components";
import { DiffAndReportPanel } from "../components/DiffAndReportPanel";
import { SmartField } from "../components/SmartField";
import {
  buildUnleashToHectorArtifactLink,
  buildUnleashToScribeDeepLink,
  parseSuiteInboundContext,
  resolveOvptSuiteContext,
} from "../components/suite/ovptSuiteContext";
import { EmptyState } from "../components/ui/EmptyState";
import { buildInitialReportAst, buildTenThousandLineDiff } from "../data/m0Fixtures";
import { reportSnapshotToMarkdownAst } from "../ipc/connectedProjections";
import { pushUnleashRoute } from "../ipc/router";
import { useRuntimeContext } from "../ipc/runtimeContext";
import { publishArtifactToDam, sendArtifactToHector } from "../ipc/suiteApi";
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
import { t, useI18n } from "../i18n";
import { UiSelect } from "../components/ui/UiSelect";

const REPORT_WINDOW_SIZE = 100;
const MAX_AUTOMATION_AUTO_HOPS = 10;
const EXPORT_ARTIFACT_CHUNK_BYTES = 1_048_576;
const MAX_EXPORT_ARTIFACT_CHUNKS = 64;

const COMPACT_REPORT_DATE = {
  format(value: Date | number): string {
    return getDateTimeFormatter("compact-report-date", {
      day: "2-digit",
      month: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    }).format(value);
  },
};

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
  | {
      readonly kind: "cursor_stalled";
      readonly offsetBytes: number;
      readonly bytesRead: number;
    }
  | { readonly kind: "unavailable" };

type ExtractedReportContentResult =
  | { readonly kind: "ok"; readonly content: string }
  | { readonly kind: "missing_content" }
  | { readonly kind: "mismatched_envelope" }
  | { readonly kind: "invalid_json" };

function normalizeExportFormat(raw: string): "markdown" | "json" | null {
  const lower = raw.trim().toLowerCase();
  if (lower === "markdown" || lower === "md") return "markdown";
  if (lower === "json") return "json";
  return null;
}

/**
 * AUI-4518 : le service sérialise un objet JSON `report_export` dont `report_content`
 * porte le texte Markdown ou JSON demandé. Extrait et valide ce champ (identité du rapport,
 * format, contenu non blanc et intégrité JSON) tout en conservant le support si le contenu
 * déjà extrait est renvoyé tel quel.
 */
function extractExportedReportContent(
  rawText: string,
  format: "markdown" | "json",
  expectedReportId: string,
): ExtractedReportContentResult {
  const trimmed = rawText.trim();
  if (trimmed.length === 0) {
    return { kind: "missing_content" };
  }
  let parsedRoot: unknown;
  let parsedRootValid = false;
  if (trimmed.startsWith("{")) {
    try {
      parsedRoot = JSON.parse(trimmed);
      parsedRootValid = true;
    } catch {
      // Pas du JSON valide : rejeté plus bas si format === "json", sinon conservé comme Markdown brut.
    }
  }
  if (parsedRootValid) {
    const envelope = asOptionalRecord(parsedRoot);
    if (envelope) {
      const hasEnvelopeMarkers =
        Object.hasOwn(envelope, "report_content") ||
        Object.hasOwn(envelope, "export_id") ||
        envelope.kind === "report_export" ||
        (format === "markdown" &&
          Object.hasOwn(envelope, "report_id") &&
          Object.hasOwn(envelope, "format"));
      if (hasEnvelopeMarkers) {
        const envelopeReportId = envelope.report_id;
        if (
          envelopeReportId !== undefined &&
          envelopeReportId !== null &&
          (typeof envelopeReportId !== "string" || envelopeReportId.trim() !== expectedReportId)
        ) {
          return { kind: "mismatched_envelope" };
        }
        const envelopeFormat = envelope.format;
        if (envelopeFormat !== undefined && envelopeFormat !== null) {
          const normalized =
            typeof envelopeFormat === "string" ? normalizeExportFormat(envelopeFormat) : null;
          if (normalized !== format) {
            return { kind: "mismatched_envelope" };
          }
        }
        const inner = envelope.report_content;
        if (typeof inner === "string") {
          if (inner.trim().length === 0) {
            return { kind: "missing_content" };
          }
          if (format === "json") {
            try {
              JSON.parse(inner);
            } catch {
              return { kind: "invalid_json" };
            }
          }
          return { kind: "ok", content: inner };
        }
        if (format === "json" && typeof inner === "object" && inner !== null) {
          return { kind: "ok", content: JSON.stringify(inner, null, 2) };
        }
        return { kind: "missing_content" };
      }
      if (format === "json") {
        const docReportId = envelope.report_id;
        if (
          docReportId !== undefined &&
          docReportId !== null &&
          (typeof docReportId !== "string" || docReportId.trim() !== expectedReportId)
        ) {
          return { kind: "mismatched_envelope" };
        }
      }
    }
  }
  if (format === "json" && !parsedRootValid) {
    try {
      JSON.parse(trimmed);
    } catch {
      return { kind: "invalid_json" };
    }
  }
  return { kind: "ok", content: rawText };
}

const SUITE_LANES = new Set<string>(["cloud", "airgap", "standalone"]);
const SUITE_APP_PREFIXES = new Set<string>([
  "scribe-dam-standalone",
  "dam-standalone",
  "scribe-standalone",
  "ws-ai-guard-airgap",
  "ai-guard-airgap",
  "unleash-airgap",
  "aifm-airgap",
  "hector-airgap",
  "dam-airgap",
  "scribe-airgap",
  "models-hector",
  "insights-hector",
  "app-hector",
  "ops-console",
  "ws-ai-guard",
  "ai-guard",
  "unleash",
  "aifm",
  "hector",
  "scribe",
  "dam",
  "ops",
]);

function detectHostnameLane(hostname: string): "cloud" | "airgap" | "standalone" | null {
  const h = hostname.trim().toLowerCase().replace(/\.$/, "");
  if (
    !h ||
    h === "localhost" ||
    h.endsWith(".localhost") ||
    /^\d{1,3}(\.\d{1,3}){3}$/.test(h) ||
    h.includes(":") ||
    h.startsWith("[")
  ) {
    return null;
  }
  const rawParts = h.split(".").filter(Boolean);
  const parts =
    rawParts.length >= 4 &&
    /^w-[0-9a-f]+$/i.test(rawParts[0] ?? "") &&
    rawParts[1] !== undefined &&
    (SUITE_APP_PREFIXES.has(rawParts[1]) || rawParts[1].startsWith("ws-ai-guard"))
      ? rawParts.slice(1)
      : rawParts;
  const second = parts[1];
  if (parts.length >= 4 && second !== undefined && SUITE_LANES.has(second)) {
    return second as "cloud" | "airgap" | "standalone";
  }
  const first = parts[0];
  if (parts.length >= 3 && first !== undefined) {
    if (first.endsWith("-standalone")) return "standalone";
    if (first.endsWith("-airgap") || first.endsWith("-onprem")) return "airgap";
  }
  return null;
}

function resolveLaneScopedUrl(
  overrideUrl: string | null | undefined,
  expectedLane: "cloud" | "airgap" | "standalone",
  fallbackUrl: string | null,
): string | null {
  if (overrideUrl) {
    const trimmed = overrideUrl.trim();
    if (trimmed.length > 0 && trimmed.length <= 2048) {
      try {
        const parsed = new URL(trimmed);
        if (
          (parsed.protocol === "http:" || parsed.protocol === "https:") &&
          !parsed.username &&
          !parsed.password
        ) {
          const detectedLane = detectHostnameLane(parsed.hostname);
          if (detectedLane === null || detectedLane === expectedLane) {
            return parsed.toString().replace(/\/+$/, "");
          }
        }
      } catch {
        // URL de surcharge invalide : repli sur le résolveur de suite.
      }
    }
  }
  return fallbackUrl;
}

function reportContentVersionKey(report: ReportChoice, snapshot: ReportSnapshot): string {
  const rowSig = snapshot.rows
    .map((r) => `${r.label}:${r.verdict}:${r.actionRef ?? ""}:${r.evidenceRef ?? ""}`)
    .join("|");
  const sectionSig = snapshot.sections
    .map(
      (s) =>
        `${s.key}:${s.status ?? ""}:${s.measures.map((m) => `${m.key}=${String(m.value)}`).join(",")}`,
    )
    .join("|");
  return [
    String(report.revision),
    snapshot.contentHash ?? "",
    snapshot.sequence !== null ? String(snapshot.sequence) : "",
    snapshot.capturedAt !== null ? String(snapshot.capturedAt) : "",
    snapshot.title,
    snapshot.status,
    rowSig,
    sectionSig,
  ].join("::");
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
    const rawNextOffset = rec.next_offset_bytes;
    if (rawNextOffset === undefined || rawNextOffset === null) {
      reachedEnd = true;
      break;
    }
    const nextOffset = readOptionalNumber(rec, "next_offset_bytes");
    if (nextOffset === null || nextOffset <= offsetBytes) {
      const bytesRead = chunks.reduce((sum, part) => sum + part.byteLength, 0);
      return {
        kind: "cursor_stalled",
        offsetBytes: nextOffset ?? offsetBytes,
        bytesRead,
      };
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
    t("ui.spaces.ReportsSpace.portee_p0_9ac613", { p0: reportScopeLabel(snapshot.scope) }),
    t("ui.spaces.ReportsSpace.statut_p0_00e664", {
      p0: reportStatusLabel(snapshot.status || report.status),
    }),
  ];
  const capturedLabel = reportDate(snapshot.capturedAt ?? report.capturedAt);
  if (capturedLabel) {
    lines.push(t("ui.spaces.ReportsSpace.capture_le_p0_0fd296", { p0: capturedLabel }));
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
        t("ui.spaces.ReportsSpace.sources_indisponibles_p0_p1_8faff6", {
          p0: String(snapshot.missing.length),
          p1: snapshot.missing.join(", "),
        }),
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
      lines.push(
        t("ui.spaces.ReportsSpace.statut_de_section_p0_8efab1", {
          p0: reportStatusLabel(section.status),
        }),
      );
    }
    if (section.measures.length > 0) {
      for (const m of section.measures) {
        lines.push(`- **${m.label}** : ${String(m.value)}`);
      }
    } else {
      lines.push(t("ui.spaces.ReportsSpace.aucune_mesure_projetee_pour__829032"));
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
  useI18n();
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
  useI18n();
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
          label={t("ui.spaces.ReportsSpace.rechercher_un_rapport_9bea51")}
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
          testId="reports-field-rechercher-un-rapport"
        />
      ) : null}
      {totalPages > 1 ? (
        <div
          className="space-actions space-mt-1"
          role="navigation"
          aria-label={t("ui.spaces.ReportsSpace.pagination_de_la_liste_des_r_9a9b63")}
          data-testid="reports-window-pagination"
        >
          <span className="catalog-caption">
            {t("ui.ipc.router.rapports_db7d9f")} {String(start + 1)} à{" "}
            {String(Math.min(start + REPORT_WINDOW_SIZE, reports.length))} sur{" "}
            {String(reports.length)}
          </span>
          <Button
            className="control-button"
            isDisabled={safeWindowIndex === 0}
            onPress={() => {
              setWindowIndex((n) => Math.max(0, n - 1));
            }}
            data-testid="reports-btn-afficher-les-precedents"
          >
            {t("ui.spaces.ReportsSpace.afficher_les_precedents_1980d2")}{" "}
          </Button>
          <Button
            className="control-button"
            isDisabled={safeWindowIndex >= totalPages - 1}
            onPress={() => {
              setWindowIndex((n) => Math.min(totalPages - 1, n + 1));
            }}
            data-testid="reports-btn-afficher-les-suivants"
          >
            {t("ui.spaces.ReportsSpace.afficher_les_suivants_8cf364")}{" "}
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
              data-testid="reports-btn-item-l517"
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
  useI18n();
  return (
    <section className="catalog-pane" aria-label={section.label}>
      <h3>{section.label}</h3>
      {section.status && section.status !== "complete" ? (
        <ReportStatus status={section.status} />
      ) : null}
      {section.measures.length > 0 ? (
        <CatalogMeta rows={section.measures.map((item) => [item.label, item.value])} />
      ) : (
        <p className="catalog-caption">
          {t("ui.spaces.ReportsSpace.aucune_mesure_projetee_pour__59a8ae")}
        </p>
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
  const { t, locale } = useI18n();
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
  const [exportUnavailableState, setExportUnavailableState] = useState<{
    readonly projectId: string;
    readonly reportId: string;
    readonly message: string;
  } | null>(null);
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
    setExportUnavailableState(null);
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
  const [damPublishBusy, setDamPublishBusy] = useState(false);
  const [damPublishStatus, setDamPublishStatus] = useState<{
    readonly projectId: string | null;
    readonly reportId: string;
    readonly versionKey: string;
    readonly text: string;
    readonly scribeUrl: string | null;
  } | null>(null);
  const [hectorSendBusy, setHectorSendBusy] = useState(false);
  const [hectorSendStatus, setHectorSendStatus] = useState<{
    readonly projectId: string | null;
    readonly reportId: string;
    readonly versionKey: string;
    readonly missionId: string;
    readonly text: string;
    readonly hectorUrl: string | null;
  } | null>(null);
  const suiteContext = useMemo(() => resolveOvptSuiteContext({ currentApp: "unleash" }), []);
  const [locationSearch, setLocationSearch] = useState(() =>
    typeof window !== "undefined" ? window.location.search : "",
  );
  useEffect(() => {
    if (typeof window === "undefined") {
      return;
    }
    const handlePopState = () => {
      setLocationSearch(window.location.search);
    };
    window.addEventListener("popstate", handlePopState);
    return () => {
      window.removeEventListener("popstate", handlePopState);
    };
  }, []);
  const currentLocationSearch =
    typeof window !== "undefined" ? window.location.search : locationSearch;
  const hectorHandoff = useMemo(() => {
    if (!currentLocationSearch) return null;
    const inbound = parseSuiteInboundContext(currentLocationSearch, suiteContext);
    return inbound.from === "hector" && inbound.inspect ? { missionId: inbound.inspect } : null;
  }, [currentLocationSearch, suiteContext]);
  const hectorBaseUrl = suiteContext.byId.hector ?? null;
  const scribeBaseUrl = resolveLaneScopedUrl(
    runtime.scribePublicUrl,
    suiteContext.lane,
    suiteContext.byId.scribe ?? null,
  );
  const activeLocale = locale;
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
  const selectedReportVersionKey =
    selectedReport && snapshot && snapshot.id === selectedReport.reportId
      ? reportContentVersionKey(selectedReport, snapshot)
      : null;
  const handoffMissionId = hectorHandoff?.missionId.trim() || null;
  const catalogMissionId = selectedReport?.missionId?.trim() || null;
  const snapshotMissionId = snapshot?.missionId?.trim() || null;
  const hasHectorMissionConflict =
    !handoffMissionId &&
    Boolean(catalogMissionId && snapshotMissionId && catalogMissionId !== snapshotMissionId);
  const effectiveHectorMissionId =
    handoffMissionId ?? (hasHectorMissionConflict ? null : (catalogMissionId ?? snapshotMissionId));
  const selectedReportTargetRef = useRef<{
    readonly projectId: string | null;
    readonly reportId: string | null;
    readonly versionKey: string | null;
    readonly missionId: string | null;
  }>({
    projectId: activeProject,
    reportId: selectedReport?.reportId ?? null,
    versionKey: selectedReportVersionKey,
    missionId: effectiveHectorMissionId,
  });
  selectedReportTargetRef.current = {
    projectId: activeProject,
    reportId: selectedReport?.reportId ?? null,
    versionKey: selectedReportVersionKey,
    missionId: effectiveHectorMissionId,
  };
  const visibleDamPublishStatus =
    damPublishStatus &&
    damPublishStatus.projectId === activeProject &&
    damPublishStatus.reportId === selectedReport?.reportId &&
    selectedReportVersionKey !== null &&
    damPublishStatus.versionKey === selectedReportVersionKey
      ? damPublishStatus
      : null;
  const visibleHectorSendStatus =
    hectorSendStatus &&
    hectorSendStatus.projectId === activeProject &&
    hectorSendStatus.reportId === selectedReport?.reportId &&
    selectedReportVersionKey !== null &&
    hectorSendStatus.versionKey === selectedReportVersionKey &&
    hectorSendStatus.missionId === effectiveHectorMissionId
      ? hectorSendStatus
      : null;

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

  const triggerLocalProjectionDownload = useCallback(
    (artifact: ExportedReportArtifact) => {
      setExportDownloadFeedback(null);
      if (!artifact.snapshot) {
        setExportDownloadFeedback({
          kind: "error",
          message: t("ui.spaces.ReportsSpace.la_projection_complete_du_ra_0ec650"),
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
          message: t("ui.spaces.ReportsSpace.le_navigateur_n_a_pas_pu_lan_a60e80"),
        });
        return;
      }
      setExportDownloadFeedback({
        kind: "notice",
        message: t("ui.spaces.ReportsSpace.copie_locale_generee_depuis__fbf1d1"),
      });
    },
    [t],
  );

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
              message: t("ui.spaces.ReportsSpace.le_document_exporte_depasse__7ee199", {
                p0: String(MAX_EXPORT_ARTIFACT_CHUNKS),
                p1: formatLocalizedNumber(readResult.bytesRead),
                p2: String(readResult.nextOffsetBytes),
              }),
            });
            setExportLocalFallbackOffer(artifact.snapshot !== null);
            return;
          }
          if (readResult.kind === "cursor_stalled") {
            setExportDownloadFeedback({
              kind: "error",
              message: t("m321.reports.exportCursorStalled", {
                offset: String(readResult.offsetBytes),
              }),
            });
            setExportLocalFallbackOffer(artifact.snapshot !== null);
            return;
          }
          if (readResult.kind === "unavailable") {
            setExportDownloadFeedback({
              kind: "error",
              message: artifact.snapshot
                ? t("ui.spaces.ReportsSpace.impossible_de_relire_le_docu_7b35ed")
                : t("ui.spaces.ReportsSpace.le_document_exporte_est_enre_91bb71"),
            });
            setExportLocalFallbackOffer(artifact.snapshot !== null);
            return;
          }
          const extracted = extractExportedReportContent(
            readResult.text,
            artifact.format,
            artifact.reportId,
          );
          if (extracted.kind === "mismatched_envelope") {
            setExportDownloadFeedback({
              kind: "error",
              message: t("m321.reports.exportEnvelopeMismatch"),
            });
            setExportLocalFallbackOffer(artifact.snapshot !== null);
            return;
          }
          if (extracted.kind === "invalid_json") {
            setExportDownloadFeedback({
              kind: "error",
              message: t("m321.reports.exportInvalidJson"),
            });
            setExportLocalFallbackOffer(artifact.snapshot !== null);
            return;
          }
          if (extracted.kind === "missing_content") {
            setExportDownloadFeedback({
              kind: "error",
              message: t("ui.spaces.ReportsSpace.l_enveloppe_renvoyee_par_le__580d41"),
            });
            setExportLocalFallbackOffer(artifact.snapshot !== null);
            return;
          }
          content = extracted.content;
        } else {
          if (!artifact.snapshot) {
            setExportDownloadFeedback({
              kind: "error",
              message: t("ui.spaces.ReportsSpace.la_projection_complete_du_ra_1a3b3b"),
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
            message: t("ui.spaces.ReportsSpace.le_navigateur_n_a_pas_pu_lan_a60e80"),
          });
        } else if (!artifact.resultRef?.startsWith("export:")) {
          setExportDownloadFeedback({
            kind: "notice",
            message: t("ui.spaces.ReportsSpace.copie_locale_generee_depuis__ed3cdb"),
          });
        }
      } catch (err) {
        setExportDownloadFeedback({
          kind: "error",
          message: t("ui.spaces.ReportsSpace.impossible_de_recuperer_le_d_4137c5", {
            p0: extractErrorDetails(err).message,
          }),
        });
      } finally {
        setExportDownloadBusy(false);
      }
    },
    [transport, t],
  );

  const exportDisabledMessage = readOnlySession
    ? t("ui.spaces.ReportsSpace.export_desactive_en_session__0852de")
    : busy
      ? t("ui.spaces.ReportsSpace.une_commande_est_en_cours_d__75ce71")
      : reportsRead.state !== "ready"
        ? t("ui.spaces.ReportsSpace.attendez_la_fin_de_la_lectur_81c7d8")
        : t("ui.spaces.ReportsSpace.selectionnez_un_rapport_dans_98c1e1");

  const activeExportArtifact =
    exportedArtifact && exportedArtifact.reportId === selectedReport?.reportId
      ? exportedArtifact
      : null;
  const visibleExportUnavailableError =
    exportUnavailableState &&
    exportUnavailableState.projectId === activeProject &&
    exportUnavailableState.reportId === selectedReport?.reportId
      ? exportUnavailableState.message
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
    ? t("ui.spaces.ReportsSpace.exemple_de_demonstration_ind_6891a1")
    : selectedReport
      ? selectedCapturedLabel
        ? t("ui.spaces.ReportsSpace.capture_le_p0_p1_caa85f", {
            p0: selectedCapturedLabel,
            p1: reportStatusLabel(selectedReport.status),
          })
        : t("ui.spaces.ReportsSpace.date_de_capture_non_renseign_e6088b", {
            p0: reportReference(selectedReport.reportId),
            p1: reportStatusLabel(selectedReport.status),
          })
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
        title={t("ui.ipc.router.rapports_db7d9f")}
        description={t("ui.spaces.ReportsSpace.consultez_et_comparez_les_re_860406")}
        actions={
          <>
            <Button
              className="control-button"
              onPress={refresh}
              data-testid="reports-btn-actualiser"
            >
              {t("ui.components.HierarchyPanel.actualiser_9d3b2a")}{" "}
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
              data-testid="reports-btn-creer-un-rapport"
            >
              {t("ui.spaces.ReportsSpace.creer_un_rapport_753ede")}{" "}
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
          aria-label={t("ui.spaces.ReportsSpace.rapports_disponibles_60ff3a")}
        >
          <div className="panel-header">
            <h3>{t("ui.spaces.ReportsSpace.rapports_du_projet_9dbff5")}</h3>
            {selectedReport || effectiveAst ? (
              <Button
                className="control-button"
                data-testid="jump-to-report-reader"
                onPress={scrollToReportReader}
              >
                {t("ui.spaces.ReportsSpace.lire_le_rapport_selectionne_2c1fab")}{" "}
              </Button>
            ) : null}
          </div>
          {isIndependentDemoReport ? (
            <p
              className="catalog-caption"
              role="status"
              data-testid="report-demo-provenance-notice"
            >
              {t("ui.spaces.ReportsSpace.le_rapport_affiche_dans_le_l_05db8a")}{" "}
            </p>
          ) : null}
          {selectedReportId && !listedReport && reportsRead.state === "ready" ? (
            <p role="status" data-testid="reports-alert-le-rapport-demande-est-absen">
              {t("ui.spaces.ReportsSpace.le_rapport_demande_est_absen_84c93e")}{" "}
            </p>
          ) : null}
          {!activeProject ? (
            demoMode ? (
              <p className="catalog-caption">
                {t("ui.spaces.ReportsSpace.le_rapport_d_exemple_est_ouv_76a682")}
              </p>
            ) : projectsDir.projectsRead.state === "error" ? (
              <div role="alert" className="space-error-box" data-testid="reports-alert-item-l1185">
                <span>{t("ui.spaces.ReportsSpace.impossible_de_charger_les_pr_f8c705")}</span>
                <Button
                  className="control-button"
                  onPress={refresh}
                  data-testid="reports-btn-retry"
                >
                  {t("errorBoundary.retry")}{" "}
                </Button>
              </div>
            ) : (
              <p className="catalog-empty" data-testid="reports-view-selectionnez-un-projet-pour">
                {t("ui.spaces.ReportsSpace.selectionnez_un_projet_pour__400e48")}{" "}
              </p>
            )
          ) : (
            <QueryStateView
              reading={reportsRead}
              emptyCheck={() => false}
              emptyLabel={t("ui.spaces.ReportsSpace.aucun_rapport_pour_ce_projet_7d62a0")}
              loadingLabel={t("ui.spaces.ReportsSpace.chargement_des_rapports_e30eef")}
              errorLabel={t("ui.spaces.ReportsSpace.impossible_de_charger_les_ra_2d26a8")}
              onRetry={() => {
                setAttempt((n) => n + 1);
              }}
              testId="reports-query-item-l1197"
            >
              {({ next }) =>
                reports.length === 0 ? (
                  <div data-testid="reports-empty-state">
                    <EmptyState
                      icon={<FileText size={20} strokeWidth={1.75} />}
                      title={t("ui.spaces.ReportsSpace.aucun_rapport_pour_ce_projet_7d62a0")}
                      description={t("ui.spaces.ReportsSpace.les_rapports_capturent_les_r_c3ab98")}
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
                          {t("ui.spaces.ReportsSpace.lancer_une_mission_pour_gene_e390d9")}{" "}
                        </Button>
                      }
                      testId="reports-empty-aucun-rapport-pour-ce-projet"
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
                        data-testid="reports-btn-charger-les-rapports-suivant"
                      >
                        {t("ui.spaces.ReportsSpace.charger_les_rapports_suivant_281cb5")}{" "}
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
              <p
                role="status"
                className="catalog-pane"
                data-testid="reports-alert-chargement-du-rapport"
              >
                {t("ui.spaces.ReportsSpace.chargement_du_rapport_e62fe7")}{" "}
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
                      {t("ui.spaces.ReportsSpace.retour_a_la_liste_7753f5")}{" "}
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
              <p
                className="catalog-pane"
                role="status"
                data-testid="reports-alert-sections-indisponibles-dans"
              >
                {t("ui.spaces.ReportsSpace.sections_indisponibles_dans__5a7aa1")}{" "}
                {snapshot.unavailableSections.map(reportSectionLabel).join(", ")}.
              </p>
            ) : null}
            {snapshot?.missing.length ? (
              <p className="catalog-pane" role="status" data-testid="reports-alert-item-l1298">
                {snapshot.missing.length === 1
                  ? "Une source indisponible pour ce rapport."
                  : `${String(snapshot.missing.length)} sources indisponibles pour ce rapport.`}
              </p>
            ) : null}
            {supportingSections.length > 0 ? (
              <CatalogDetails title={t("ui.spaces.ReportsSpace.autres_sections_du_rapport_8d4f0b")}>
                {supportingSections.map((section) => (
                  <SnapshotSectionView key={section.key} section={section} />
                ))}
              </CatalogDetails>
            ) : null}
            {selectedReport ? (
              <section
                className="catalog-pane"
                aria-label={t("ui.spaces.ReportsSpace.actions_pour_le_rapport_sele_c8e8b0")}
              >
                <div className="space-actions space-actions-align-end">
                  <label className="space-field">
                    <span>{t("ui.spaces.ReportsSpace.format_d_export_86f0ee")}</span>
                    <UiSelect
                      className="control-input"
                      value={exportFormat}
                      onChange={(event) => {
                        setExportFormat(event.currentTarget.value === "json" ? "json" : "markdown");
                      }}
                      data-testid="reports-select-item-l1319"
                    >
                      <option value="markdown">
                        {t("ui.spaces.ReportsSpace.markdown_md_b8306d")}
                      </option>
                      <option value="json">{t("ui.spaces.ReportsSpace.json_json_d49304")}</option>
                    </UiSelect>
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
                      setExportUnavailableState(null);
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
                        const rawResultRef =
                          typeof receipt.result_ref === "string" &&
                          receipt.result_ref.trim().length > 0
                            ? receipt.result_ref.trim()
                            : null;
                        const hasExploitableRef = Boolean(
                          rawResultRef && rawResultRef.startsWith("export:"),
                        );
                        if (!hasExploitableRef && capturedSnapshot === null) {
                          currentExportKeyRef.current = null;
                          copyAttemptSeqRef.current += 1;
                          setExportRefCopyState(null);
                          setExportDownloadFeedback(null);
                          setExportLocalFallbackOffer(false);
                          setExportedArtifact(null);
                          setExportUnavailableState({
                            projectId: capturedProjectId,
                            reportId: capturedReport.reportId,
                            message: t(
                              "ui.spaces.ReportsSpace.le_document_exporte_est_enre_91bb71",
                            ),
                          });
                          return;
                        }
                        exportSeqRef.current += 1;
                        const artifact: ExportedReportArtifact = {
                          exportSeq: exportSeqRef.current,
                          reportId: capturedReport.reportId,
                          projectId: capturedProjectId,
                          title: capturedReport.title,
                          format: capturedFormat,
                          resultRef: rawResultRef,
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
                        setExportUnavailableState(null);
                        setExportedArtifact(artifact);
                        if (
                          isRemoteRuntimeSession(runtime) &&
                          (artifact.resultRef?.startsWith("export:") || artifact.snapshot !== null)
                        ) {
                          await triggerExportDownload(artifact);
                        }
                      })();
                    }}
                    data-testid="reports-btn-exporter"
                  >
                    {t("ui.spaces.ReportsSpace.exporter_0cd84b")}{" "}
                  </Button>
                  <Button
                    className="control-button control-button-primary"
                    data-testid="publish-artifact-dam-btn"
                    isPending={damPublishBusy}
                    isDisabled={
                      !actionsEnabled ||
                      damPublishBusy ||
                      !snapshot ||
                      snapshot.id !== selectedReport.reportId
                    }
                    onPress={() => {
                      const targetVersionKey =
                        typeof selectedReportVersionKey !== "undefined"
                          ? selectedReportVersionKey
                          : selectedReport.reportId;
                      if (
                        !actionsEnabled ||
                        damPublishBusy ||
                        !snapshot ||
                        snapshot.id !== selectedReport.reportId ||
                        !targetVersionKey
                      ) {
                        return;
                      }
                      const targetProjectId = activeProject;
                      const targetReportId = selectedReport.reportId;
                      const title = reportTitle(
                        selectedReport.title,
                        selectedReport.scope,
                        selectedReport.reportId,
                        projectName,
                      );
                      const mdContent = buildCompleteReportMarkdown(
                        selectedReport,
                        snapshot,
                        projectName,
                      );
                      const damWorkspaceId =
                        runtime.dataWorkspaceScope?.slug.trim() || activeProject || "default";
                      setDamPublishBusy(true);
                      setDamPublishStatus(null);
                      void (async () => {
                        try {
                          const res = await publishArtifactToDam({
                            title,
                            format: "md",
                            content_markdown: mdContent,
                            dam_workspace_id: damWorkspaceId,
                            open_in_scribe: true,
                          });
                          if (
                            typeof selectedReportTargetRef !== "undefined" &&
                            (selectedReportTargetRef.current.projectId !== targetProjectId ||
                              selectedReportTargetRef.current.reportId !== targetReportId ||
                              selectedReportTargetRef.current.versionKey !== targetVersionKey)
                          ) {
                            return;
                          }
                          const verifiedAssetId =
                            typeof res.asset_id === "string" && res.asset_id.trim().length > 0
                              ? res.asset_id.trim()
                              : null;
                          if (res.status === "queued") {
                            const trackingId =
                              verifiedAssetId ??
                              (typeof res.correlation_id === "string" &&
                              res.correlation_id.trim().length > 0
                                ? res.correlation_id.trim()
                                : null);
                            setDamPublishStatus({
                              projectId: targetProjectId,
                              reportId: targetReportId,
                              versionKey: targetVersionKey,
                              text: trackingId
                                ? t("m321.dam.queuedWithRef", { id: trackingId })
                                : t("m321.dam.queued"),
                              scribeUrl: null,
                            });
                            return;
                          }
                          if (res.status === "published") {
                            const scribeUrl = buildUnleashToScribeDeepLink(scribeBaseUrl, {
                              ...(verifiedAssetId ? { docId: verifiedAssetId } : {}),
                              action: "publish",
                              query: res.title,
                              workspace: res.dam_workspace_id,
                              lang: activeLocale,
                            });
                            setDamPublishStatus({
                              projectId: targetProjectId,
                              reportId: targetReportId,
                              versionKey: targetVersionKey,
                              text: verifiedAssetId
                                ? t("m321.dam.publishedOk", { id: verifiedAssetId })
                                : t("m321.dam.publishedUnverified"),
                              scribeUrl,
                            });
                            return;
                          }
                          const scribeUrl = buildUnleashToScribeDeepLink(scribeBaseUrl, {
                            action: "publish",
                            query: res.title || title,
                            workspace: res.dam_workspace_id || damWorkspaceId,
                            lang: activeLocale,
                          });
                          setDamPublishStatus({
                            projectId: targetProjectId,
                            reportId: targetReportId,
                            versionKey: targetVersionKey,
                            text: scribeUrl
                              ? t("m321.dam.publishedFallback")
                              : t("m321.dam.unavailableNoDestination"),
                            scribeUrl,
                          });
                        } catch (err) {
                          if (
                            typeof selectedReportTargetRef !== "undefined" &&
                            (selectedReportTargetRef.current.projectId !== targetProjectId ||
                              selectedReportTargetRef.current.reportId !== targetReportId ||
                              selectedReportTargetRef.current.versionKey !== targetVersionKey)
                          ) {
                            return;
                          }
                          const statusDescriptor =
                            typeof err === "object" && err !== null
                              ? Object.getOwnPropertyDescriptor(err, "status")
                              : undefined;
                          const isConflict = statusDescriptor?.value === 409;
                          if (isConflict) {
                            setDamPublishStatus({
                              projectId: targetProjectId,
                              reportId: targetReportId,
                              versionKey: targetVersionKey,
                              text: t("m321.dam.conflictError"),
                              scribeUrl: null,
                            });
                            return;
                          }
                          const scribeUrl = buildUnleashToScribeDeepLink(scribeBaseUrl, {
                            action: "publish",
                            query: title,
                            workspace: damWorkspaceId,
                            lang: activeLocale,
                          });
                          setDamPublishStatus({
                            projectId: targetProjectId,
                            reportId: targetReportId,
                            versionKey: targetVersionKey,
                            text: scribeUrl
                              ? t("m321.dam.publishedFallback")
                              : t("m321.dam.unavailableNoDestination"),
                            scribeUrl,
                          });
                        } finally {
                          setDamPublishBusy(false);
                        }
                      })();
                    }}
                  >
                    {damPublishBusy ? t("m321.dam.publishing") : t("m321.dam.publishAndScribe")}
                  </Button>
                  <Button
                    className="control-button"
                    data-testid="report-send-to-hector"
                    isPending={hectorSendBusy}
                    isDisabled={
                      !actionsEnabled ||
                      hectorSendBusy ||
                      !snapshot ||
                      snapshot.id !== selectedReport.reportId ||
                      (typeof hasHectorMissionConflict !== "undefined" &&
                        hasHectorMissionConflict) ||
                      !(typeof effectiveHectorMissionId !== "undefined"
                        ? effectiveHectorMissionId
                        : hectorHandoff?.missionId.trim() ||
                          selectedReport.missionId?.trim() ||
                          snapshot.missionId?.trim() ||
                          null)
                    }
                    onPress={() => {
                      const missionConflict =
                        typeof hasHectorMissionConflict !== "undefined" && hasHectorMissionConflict;
                      const targetMissionId =
                        typeof effectiveHectorMissionId !== "undefined"
                          ? effectiveHectorMissionId
                          : hectorHandoff?.missionId.trim() ||
                            selectedReport.missionId?.trim() ||
                            snapshot?.missionId?.trim() ||
                            null;
                      const targetVersionKey =
                        typeof selectedReportVersionKey !== "undefined"
                          ? selectedReportVersionKey
                          : selectedReport.reportId;
                      if (
                        !actionsEnabled ||
                        hectorSendBusy ||
                        !snapshot ||
                        snapshot.id !== selectedReport.reportId ||
                        !targetVersionKey ||
                        missionConflict ||
                        !targetMissionId
                      ) {
                        return;
                      }
                      const targetProjectId = activeProject;
                      const targetReportId = selectedReport.reportId;
                      const title = reportTitle(
                        selectedReport.title,
                        selectedReport.scope,
                        selectedReport.reportId,
                        projectName,
                      );
                      const mdContent = buildCompleteReportMarkdown(
                        selectedReport,
                        snapshot,
                        projectName,
                      );
                      const workspaceSlug =
                        runtime.dataWorkspaceScope?.slug.trim() || activeProject || "default";
                      setHectorSendBusy(true);
                      setHectorSendStatus(null);
                      const missionLink = buildUnleashToHectorArtifactLink(suiteContext, {
                        missionId: targetMissionId,
                        title,
                        workspace: workspaceSlug,
                        lang: activeLocale,
                      });
                      const fallbackHectorUrl = missionLink ?? hectorBaseUrl;
                      void (async () => {
                        try {
                          const res = await sendArtifactToHector({
                            mission_id: targetMissionId,
                            title,
                            content_markdown: mdContent,
                            artifact_kind: "report",
                            workspace: workspaceSlug,
                          });
                          if (
                            typeof selectedReportTargetRef !== "undefined" &&
                            (selectedReportTargetRef.current.projectId !== targetProjectId ||
                              selectedReportTargetRef.current.reportId !== targetReportId ||
                              selectedReportTargetRef.current.versionKey !== targetVersionKey ||
                              selectedReportTargetRef.current.missionId !== targetMissionId)
                          ) {
                            return;
                          }
                          const verifiedArtifactId =
                            typeof res.artifact_id === "string" && res.artifact_id.trim().length > 0
                              ? res.artifact_id.trim()
                              : null;
                          const receivedMissionId =
                            typeof res.mission_id === "string" && res.mission_id.trim().length > 0
                              ? res.mission_id.trim()
                              : null;
                          const missionMatches = receivedMissionId === targetMissionId;
                          let statusText = "";
                          if (res.status === "ingested") {
                            if (!missionMatches) {
                              statusText = verifiedArtifactId
                                ? t("m321.hector.missionMismatchWithRef", {
                                    received: receivedMissionId ?? "—",
                                    expected: targetMissionId,
                                    id: verifiedArtifactId,
                                  })
                                : t("m321.hector.missionMismatch", {
                                    received: receivedMissionId ?? "—",
                                    expected: targetMissionId,
                                  });
                            } else if (verifiedArtifactId) {
                              statusText = t("m321.hector.ingestedOk", { id: verifiedArtifactId });
                            } else {
                              statusText = t("m321.hector.ingestedUnverified");
                            }
                          } else {
                            statusText = fallbackHectorUrl
                              ? t("m321.hector.ingestedFallback")
                              : t("m321.hector.unavailableNoDestination");
                          }
                          setHectorSendStatus({
                            projectId: targetProjectId,
                            reportId: targetReportId,
                            versionKey: targetVersionKey,
                            missionId: targetMissionId,
                            text: statusText,
                            hectorUrl: fallbackHectorUrl,
                          });
                        } catch (err) {
                          if (
                            typeof selectedReportTargetRef !== "undefined" &&
                            (selectedReportTargetRef.current.projectId !== targetProjectId ||
                              selectedReportTargetRef.current.reportId !== targetReportId ||
                              selectedReportTargetRef.current.versionKey !== targetVersionKey ||
                              selectedReportTargetRef.current.missionId !== targetMissionId)
                          ) {
                            return;
                          }
                          const statusDescriptor =
                            typeof err === "object" && err !== null
                              ? Object.getOwnPropertyDescriptor(err, "status")
                              : undefined;
                          const isConflict = statusDescriptor?.value === 409;
                          setHectorSendStatus({
                            projectId: targetProjectId,
                            reportId: targetReportId,
                            versionKey: targetVersionKey,
                            missionId: targetMissionId,
                            text: isConflict
                              ? t("m321.hector.conflictError")
                              : fallbackHectorUrl
                                ? t("m321.hector.ingestedFallback")
                                : t("m321.hector.unavailableNoDestination"),
                            hectorUrl: isConflict ? null : fallbackHectorUrl,
                          });
                        } finally {
                          setHectorSendBusy(false);
                        }
                      })();
                    }}
                  >
                    {hectorSendBusy
                      ? t("m321.hector.sending")
                      : t("m321.hector.sendReportToMission")}
                  </Button>
                  <Button
                    className="control-button"
                    data-testid="report-discuss-chat"
                    onPress={() => {
                      const title = reportTitle(
                        selectedReport.title,
                        selectedReport.scope,
                        selectedReport.reportId,
                        projectName,
                      );
                      if (typeof window !== "undefined") {
                        pushUnleashRoute({
                          destination: "chat",
                          query: {
                            compose: `${title} (${selectedReport.reportId})`,
                          },
                        });
                        window.dispatchEvent(new PopStateEvent("popstate"));
                      }
                    }}
                  >
                    {t("m321.reports.discussInChat")}
                  </Button>
                  <Button
                    className="control-button"
                    data-testid="report-inspect-timeline"
                    onPress={() => {
                      if (typeof window !== "undefined") {
                        pushUnleashRoute({
                          destination: "activity",
                          query: {
                            timelineFilter: selectedReport.reportId,
                            eventSearch: selectedReport.reportId,
                          },
                        });
                        window.dispatchEvent(new PopStateEvent("popstate"));
                      }
                    }}
                  >
                    {t("m321.reports.inspectInTimeline")}
                  </Button>
                </div>
                {visibleDamPublishStatus ? (
                  <div
                    className="space-receipt-card space-actions space-mt-2"
                    role="status"
                    data-testid="report-dam-publish-status"
                  >
                    <span>{visibleDamPublishStatus.text}</span>
                    {visibleDamPublishStatus.scribeUrl ? (
                      <a
                        href={visibleDamPublishStatus.scribeUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="control-button control-button-primary"
                        data-testid="report-dam-open-scribe"
                      >
                        {t("m321.dam.openInScribe")}
                      </a>
                    ) : null}
                  </div>
                ) : null}
                {!actionsEnabled ? (
                  <p className="space-muted" data-testid="report-export-disabled-hint">
                    {exportDisabledMessage}
                  </p>
                ) : null}
                {hasHectorMissionConflict ? (
                  <div
                    role="alert"
                    className="space-warning-box space-actions space-mt-2"
                    data-testid="report-hector-mission-mismatch"
                  >
                    <span>
                      {t("m321.hector.catalogSnapshotMismatch", {
                        catalog: catalogMissionId ?? "",
                        snapshot: snapshotMissionId ?? "",
                      })}
                    </span>
                    <Button
                      className="control-button"
                      onPress={refresh}
                      data-testid="report-hector-refresh-mission"
                    >
                      {t("ui.components.HierarchyPanel.actualiser_9d3b2a")}
                    </Button>
                  </div>
                ) : null}
                {visibleHectorSendStatus ? (
                  <div
                    className="space-receipt-card space-actions space-mt-2"
                    role="status"
                    data-testid="report-hector-ingest-status"
                  >
                    <span>{visibleHectorSendStatus.text}</span>
                    {visibleHectorSendStatus.hectorUrl ? (
                      <a
                        href={visibleHectorSendStatus.hectorUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="control-button control-button-primary"
                        data-testid="report-hector-open-mission"
                      >
                        {t("m321.hector.returnMission")}
                      </a>
                    ) : null}
                  </div>
                ) : null}
                {visibleExportUnavailableError ? (
                  <div
                    role="alert"
                    className="space-error-box space-actions space-mt-2"
                    data-testid="report-export-unavailable-error"
                  >
                    <span>{visibleExportUnavailableError}</span>
                    <Button
                      className="control-button"
                      onPress={refresh}
                      data-testid="report-export-unavailable-refresh"
                    >
                      {t("ui.components.HierarchyPanel.actualiser_9d3b2a")}
                    </Button>
                  </div>
                ) : null}
                {activeExportArtifact ? (
                  <div
                    className="space-receipt-card space-mt-2"
                    role="region"
                    aria-label={t("ui.spaces.ReportsSpace.document_exporte_pret_0a177f")}
                    data-testid="report-export-ready"
                  >
                    <p className="space-subtitle">
                      <strong>
                        Export {activeExportArtifact.format === "json" ? "JSON" : "Markdown"}{" "}
                        {t("ui.spaces.ReportsSpace.pret_1c8236")}{" "}
                      </strong>
                      {activeExportArtifact.resultRef ? (
                        <>
                          {" · "}
                          {t("ui.spaces.ReportsSpace.reference_d3ebb8")}{" "}
                          <span className="mono">{activeExportArtifact.resultRef}</span>
                        </>
                      ) : (
                        <> {t("ui.spaces.ReportsSpace.copie_locale_uniquement_proj_28ec83")}</>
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
                        data-testid="reports-btn-telecharger-le-document-expo"
                      >
                        {activeExportArtifact.resultRef?.startsWith("export:")
                          ? t("ui.spaces.ReportsSpace.telecharger_le_document_expo_0771b6")
                          : t("ui.spaces.ReportsSpace.telecharger_la_copie_locale__ffcf0d")}
                      </Button>
                      {exportLocalFallbackOffer && activeExportArtifact.snapshot ? (
                        <Button
                          className="control-button"
                          data-testid="report-export-local-fallback"
                          onPress={() => {
                            triggerLocalProjectionDownload(activeExportArtifact);
                          }}
                        >
                          {t("ui.spaces.ReportsSpace.telecharger_une_copie_locale_878899")}{" "}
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
                          data-testid="reports-btn-reference-copiee"
                        >
                          {exportRefCopied
                            ? t("ui.spaces.ReportsSpace.reference_copiee_7265cc")
                            : t("ui.spaces.ReportsSpace.copier_la_reference_6b9646")}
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
                          aria-label={t(
                            "ui.spaces.ReportsSpace.reference_d_export_a_copier__6fa580",
                          )}
                          value={activeExportArtifact.resultRef}
                          onFocus={(event) => {
                            event.currentTarget.select();
                          }}
                          data-testid="reports-input-reference-d-export-a-copier"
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
                <CatalogDetails
                  title={t("ui.spaces.ReportsSpace.reparation_d_automatisation_c51851")}
                >
                  <p className="catalog-caption">
                    {t("ui.spaces.ReportsSpace.la_demande_cree_un_brouillon_943f7f")}{" "}
                  </p>
                  {automationsRead.state === "loading" ? (
                    <p role="status" data-testid="reports-alert-lecture-du-catalogue">
                      {t("ui.spaces.ReportsSpace.lecture_du_catalogue_b72276")}
                    </p>
                  ) : automationsRead.state === "error" ? (
                    <div
                      role="alert"
                      className="space-error-box"
                      data-testid="reports-alert-item-l1768"
                    >
                      <span>
                        {t("ui.spaces.ReportsSpace.lecture_du_catalogue_impossi_105442")}{" "}
                        {repairTargets.length > 0
                          ? t("ui.spaces.ReportsSpace.derniere_lecture_connue_affi_490b2c")
                          : t("ui.spaces.ReportsSpace.actualisez_les_rapports_ou_r_a9e4ae")}
                      </span>
                      <Button
                        className="control-button"
                        onPress={() => {
                          setAutomationsAttempt((n) => n + 1);
                        }}
                        data-testid="reports-btn-reessayer-le-catalogue"
                      >
                        {t(
                          "ui.components.workflows.AutomationDataTools.reessayer_le_catalogue_c4b0ac",
                        )}{" "}
                      </Button>
                    </div>
                  ) : !noPublishedAutomation &&
                    (selectedRepairAutomationKey !== null ||
                      (snapshot?.scope === "automation" && Boolean(snapshot.subject))) &&
                    !selectedRepairTarget ? (
                    automationsNextCursor && automationsNextCursor !== autoPage?.cursor ? (
                      <p role="status" data-testid="repair-target-not-loaded-yet">
                        {t("ui.spaces.ReportsSpace.la_version_cible_n_est_pas_e_0b8964")}{" "}
                      </p>
                    ) : selectedRepairAutomationKey !== null ? (
                      <p role="alert" data-testid="reports-alert-la-version-choisie-ne-figure">
                        {t("ui.spaces.ReportsSpace.la_version_choisie_ne_figure_ac5935")}{" "}
                      </p>
                    ) : (
                      <p
                        role="status"
                        className="catalog-caption"
                        data-testid="reports-alert-choisissez-explicitement-l-a"
                      >
                        {t("ui.spaces.ReportsSpace.choisissez_explicitement_l_a_735b63")}{" "}
                      </p>
                    )
                  ) : !noPublishedAutomation &&
                    selectedRepairAutomationKey === null &&
                    !selectedRepairTarget &&
                    repairTargets.length > 0 ? (
                    <p
                      role="status"
                      className="catalog-caption"
                      data-testid="reports-alert-choisissez-explicitement-l-a-2"
                    >
                      {t("ui.spaces.ReportsSpace.choisissez_explicitement_l_a_735b63")}{" "}
                    </p>
                  ) : selectedRepairTarget && repairVersionRead.state === "loading" ? (
                    <p role="status" data-testid="reports-alert-lecture-de-la-version-source">
                      {t("ui.spaces.ReportsSpace.lecture_de_la_version_source_f88c1d")}
                    </p>
                  ) : selectedRepairTarget && !repairAutomationVersionId ? (
                    <p role="alert" data-testid="reports-alert-version-source-indisponible">
                      {t("ui.spaces.ReportsSpace.version_source_indisponible__fae1e5")}
                    </p>
                  ) : null}
                  {repairTargets.length > 0 ? (
                    <SmartField
                      label={t("ui.spaces.ReportsSpace.automatisation_a_reparer_26f9c9")}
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
                      testId="reports-field-automatisation-a-reparer"
                    />
                  ) : noPublishedAutomation ? (
                    <p className="catalog-caption">
                      {t("ui.spaces.ReportsSpace.aucune_automatisation_publie_ac697a")}{" "}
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
                        data-testid="reports-btn-charger-les-automatisations"
                      >
                        {t("ui.spaces.ReportsSpace.charger_les_automatisations__fcaf8c")}{" "}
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
                      data-testid="reports-btn-demander-une-reparation"
                    >
                      {t("ui.spaces.ReportsSpace.demander_une_reparation_b7695d")}{" "}
                    </Button>
                  </div>
                  {activeRepairDraft ? (
                    <div
                      className="space-receipt-card space-mt-2"
                      role="status"
                      data-testid="repair-draft-created"
                    >
                      <p className="space-subtitle">
                        {t("ui.spaces.ReportsSpace.brouillon_de_reparation_cree_482e46")}{" "}
                        <span className="mono">{activeRepairDraft.draftRef}</span>
                        {t("ui.spaces.ReportsSpace.retrouvez_le_dans_l_espace_a_24f569")}{" "}
                      </p>
                    </div>
                  ) : null}
                </CatalogDetails>
                <CatalogDetails
                  title={t("ui.spaces.ReportsSpace.references_et_metadonnees_du_d2084c")}
                >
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
        <CatalogDetails title={t("ui.spaces.ReportsSpace.modifications_git_associees_f74864")}>
          <DiffAndReportPanel mode="diff" diff={effectiveDiff} reportAst={null} />
        </CatalogDetails>
      ) : null}
      <ParityOperationDrawer
        requireDiagnosticMode
        spaceId="reports"
        transport={transport}
        projectId={activeProject}
        defaultAggregateId={reportId}
      />
    </section>
  );
}
