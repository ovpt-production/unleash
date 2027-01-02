// SPDX-License-Identifier: Apache-2.0

import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { Button } from "react-aria-components";
import { formatLocalizedNumber } from "../../i18n/formatters";
import { useWorkflowCommand } from "./useWorkflowCommand";
import {
  MAX_CSV_EDITOR_ROWS,
  buildSchemaFromTable,
  parseCsvSchemaJson,
  parseCsvText,
  serializeCsvTable,
  validateCsvTable,
  type CsvCellIssue,
  type CsvColumnRule,
  type CsvSchemaSpec,
  type ParsedCsvTable,
} from "../../ipc/csvEditor";
import { useRuntimeContext } from "../../ipc/runtimeContext";
import type { GuiQueryInput, QueryResponse, TransportAdapter } from "../../ipc/types";
import { useIpcRead } from "../../ipc/useIpcRead";
import { newUuid } from "../../ipc/uuid";
import {
  CommandFeedbackBox,
  asRecord,
  decodeRecordList,
  extractErrorDetails,
  decodeProjectList,
  formatEnumLabel,
  isSuccessReceiptState,
  isValidUuid,
  readNumber,
  readOptionalString,
  readString,
  readUrlSearchParam,
  useUrlSearchParamSync,
} from "../../spaces/shared";
import type { AutomationRunSource } from "../WorkflowRunPreparationFields";
import { WorkflowRunCreateForm } from "../WorkflowRunCreateForm";
import { WorkflowRunViewer } from "../WorkflowRunPanel";
import { SmartField } from "../SmartField";
import { UiFileInput } from "../ui/UiFileInput";
import { PublishedWorkflowGraph } from "./PublishedWorkflowGraph";
import { workflowLabel } from "./workflowGraphModel";
import { modeBadge } from "./automationLabels";
import "./automationDataTools.css";
import { t, useI18n } from "../../i18n";

/** Aligné sur `crates/unleash-harness/src/engine/automation/csv.rs::MAX_CSV_COLUMNS`. */
const MAX_CSV_COLUMNS = 64;
/** Aligné sur `crates/unleash-protocol/src/envelopes.rs::MAX_CLIENT_UPLOAD_BYTES` (10 Mio). */
const MAX_CLIENT_UPLOAD_BYTES = 10 * 1024 * 1024;
const CSV_GRID_PAGE_SIZE = 50;
const CSV_ISSUES_PAGE_SIZE = 25;
const CSV_INLINE_SYNC_ROW_THRESHOLD = 200;
const MAX_CATALOG_PAGES = 20;

function utf8ByteLength(text: string): number {
  let bytes = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code <= 0x7f) {
      bytes += 1;
    } else if (code <= 0x7ff) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i += 1;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

type AutomationRow = {
  readonly id: string;
  readonly version: number;
  readonly mode: string | null;
  readonly status: string;
};

type AutomationsPage = {
  readonly items: readonly AutomationRow[];
  readonly nextCursor: string | null;
};

type CatalogLoadState =
  | { readonly state: "loading"; readonly items: readonly AutomationRow[] }
  | {
      readonly state: "ready";
      readonly items: readonly AutomationRow[];
      readonly truncated: boolean;
    }
  | { readonly state: "error"; readonly items: readonly AutomationRow[]; readonly message: string };

type KnownAutomationDraft = {
  readonly draftId: string;
  readonly entryId: string;
  readonly name?: string | null;
  readonly revision: number;
  readonly state: string;
};

type RemoteDraftsLoadState =
  | { readonly state: "idle"; readonly items: readonly KnownAutomationDraft[] }
  | { readonly state: "loading"; readonly items: readonly KnownAutomationDraft[] }
  | {
      readonly state: "ready";
      readonly items: readonly KnownAutomationDraft[];
      readonly nextCursor: string | null;
    }
  | {
      readonly state: "error";
      readonly items: readonly KnownAutomationDraft[];
      readonly message: string;
    };

type CsvRevisionView = {
  readonly dataRevisionId: string;
  readonly sourceBindingId: string;
  readonly parentDataRevisionId: string | null;
  readonly correctionProvenanceRef: string | null;
  readonly rowCount: number;
  readonly contentHash: string;
  readonly validationReportId: string | null;
};

type AutomationEvaluationView = {
  readonly evaluationId: string;
  readonly state: string;
  readonly targetCategory: string;
  readonly dataRevisionId: string | null;
  readonly modelDispatchCount: number;
  readonly modelDeniedAttemptCount: number;
  readonly evaluationRunId: string | null;
  readonly limitations: readonly string[];
};

type EvaluationContext = {
  readonly projectId: string | null;
  readonly draftId: string;
  readonly draftLabel: string;
  readonly draftRevision: number;
  readonly dataRevisionId: string | null;
  readonly target: "fixture" | "test_service" | "live";
};

type ImportedOrigin =
  | { readonly kind: "inline"; readonly snapshot: string }
  | { readonly kind: "project_file"; readonly path: string; readonly snapshot: string };

type LocalFileLoadState =
  | { readonly kind: "idle" }
  | { readonly kind: "reading"; readonly fileName: string }
  | { readonly kind: "error"; readonly fileName: string; readonly message: string };

const knownDraftsByTransport = new WeakMap<
  TransportAdapter,
  Map<string, readonly KnownAutomationDraft[]>
>();

function draftStorageKey(projectId: string | null): string {
  return `unleash:m309:known-auto-drafts:${projectId ?? "__global__"}`;
}

function loadKnownDrafts(
  transport: TransportAdapter,
  projectId: string | null,
): readonly KnownAutomationDraft[] {
  const byProject = knownDraftsByTransport.get(transport);
  const key = projectId ?? "__global__";
  const inMem = byProject?.get(key);
  if (inMem) {
    return inMem;
  }
  if (typeof window === "undefined") {
    return [];
  }
  try {
    const raw = window.sessionStorage.getItem(draftStorageKey(projectId));
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const rows = parsed.flatMap((entry): KnownAutomationDraft[] => {
      if (typeof entry !== "object" || entry === null) return [];
      const rec = entry as Record<string, unknown>;
      const draftId = readOptionalString(rec, "draftId");
      const entryId = readOptionalString(rec, "entryId");
      if (!draftId || !entryId) return [];
      return [
        {
          draftId,
          entryId,
          revision: readNumber(rec, "revision", 1),
          state: readString(rec, "state", "draft"),
        },
      ];
    });
    return rows;
  } catch {
    return [];
  }
}

function saveKnownDraft(
  transport: TransportAdapter,
  projectId: string | null,
  draft: KnownAutomationDraft,
): readonly KnownAutomationDraft[] {
  let byProject = knownDraftsByTransport.get(transport);
  if (!byProject) {
    byProject = new Map();
    knownDraftsByTransport.set(transport, byProject);
  }
  const key = projectId ?? "__global__";
  const existing = loadKnownDrafts(transport, projectId);
  const next = [draft, ...existing.filter((item) => item.draftId !== draft.draftId)].slice(0, 30);
  byProject.set(key, next);
  if (typeof window !== "undefined") {
    try {
      window.sessionStorage.setItem(draftStorageKey(projectId), JSON.stringify(next));
    } catch {
      // Ignore storage quota or sandbox restrictions
    }
  }
  return next;
}

function decodeCsvRevisionView(value: unknown): CsvRevisionView {
  const rec = asRecord(value);
  return {
    dataRevisionId: readString(rec, "data_revision_id", ""),
    sourceBindingId: readString(rec, "source_binding_id", ""),
    parentDataRevisionId: readOptionalString(rec, "parent_data_revision_id"),
    correctionProvenanceRef: readOptionalString(rec, "correction_provenance_ref"),
    rowCount: readNumber(rec, "row_count", 0),
    contentHash: readString(rec, "content_hash", ""),
    validationReportId: readOptionalString(rec, "validation_report_id"),
  };
}

function decodeAutomationEvaluationView(value: unknown): AutomationEvaluationView {
  const rec = asRecord(value);
  const limitations = Array.isArray(rec.limitations)
    ? rec.limitations.filter((item): item is string => typeof item === "string" && item.length > 0)
    : [];
  return {
    evaluationId: readString(rec, "evaluation_id", ""),
    state: readString(rec, "state", "inconclusive"),
    targetCategory: readString(rec, "target_category", "fixture"),
    dataRevisionId: readOptionalString(rec, "data_revision_id"),
    modelDispatchCount: readNumber(rec, "model_dispatch_count", 0),
    modelDeniedAttemptCount: readNumber(rec, "model_denied_attempt_count", 0),
    evaluationRunId: readOptionalString(rec, "evaluation_run_id"),
    limitations,
  };
}

function decodeAutomationsPage(value: unknown): AutomationsPage {
  const rows = decodeRecordList(value, ["automations", "items"]);
  const nextCursor =
    typeof value === "object" && value !== null && !Array.isArray(value)
      ? readOptionalString(value as Record<string, unknown>, "next_cursor")
      : null;
  const items = rows.map((row) => {
    const id = readOptionalString(row, "automation_id") ?? readOptionalString(row, "id");
    if (!id) {
      throw new Error("automation_id absent");
    }
    const mode = readOptionalString(row, "mode") ?? readOptionalString(row, "model_policy");
    return {
      id,
      version: readNumber(row, "version", 1),
      mode,
      status: readString(row, "status", "draft"),
    };
  });
  return { items, nextCursor };
}

function decodeAutomationDraftsPage(value: unknown): {
  readonly items: readonly KnownAutomationDraft[];
  readonly nextCursor: string | null;
} {
  const rows = decodeRecordList(value, ["automations", "items"]);
  const nextCursor =
    typeof value === "object" && value !== null && !Array.isArray(value)
      ? readOptionalString(value as Record<string, unknown>, "next_cursor")
      : null;
  const items = rows.flatMap((row): KnownAutomationDraft[] => {
    const draftId = readOptionalString(row, "draft_id");
    const entryId = readOptionalString(row, "automation_id") ?? readOptionalString(row, "id");
    if (!draftId || !entryId) return [];
    const name = readOptionalString(row, "name");
    const revision = readNumber(row, "revision", readNumber(row, "version", 1));
    const state = readString(row, "status", "draft");
    return [{ draftId, entryId, name, revision, state }];
  });
  return { items, nextCursor };
}

function estimateCsvTableBytes(table: ParsedCsvTable): number {
  let bytes = 0;
  for (let c = 0; c < table.headers.length; c += 1) {
    bytes += utf8ByteLength(table.headers[c] ?? "") + 1;
  }
  for (let r = 0; r < table.rows.length; r += 1) {
    const row = table.rows[r];
    if (!row) continue;
    for (let c = 0; c < row.length; c += 1) {
      bytes += utf8ByteLength(row[c] ?? "") + 1;
    }
  }
  return bytes;
}

function decodeCsvSources(value: unknown): string[] {
  const project = decodeProjectList([value])[0];
  if (!project) return [];
  const roots = [project.primaryRootPath, ...project.repositories.map((repo) => repo.rootPath)]
    .filter((root): root is string => root !== null)
    .map((root) => (root.endsWith("/") ? root : `${root}/`));
  return project.sources.flatMap((source) => {
    const path = source.pathOrUri;
    if (!/\.csv$/iu.test(path) || path.includes("://")) return [];
    if (!path.startsWith("/")) return [path];
    const root = roots.find((candidate) => path.startsWith(candidate));
    return root ? [path.slice(root.length)] : [];
  });
}

function evalTargetFrenchLabel(target: string): string {
  if (target === "fixture" || target === "simulation")
    return t("ui.components.workflows.AutomationDataTools.simulation_sans_effet_d43f57");
  if (target === "test_service")
    return t("ui.components.workflows.AutomationDataTools.service_de_test_2d3966");
  if (target === "live")
    return t("ui.components.workflows.AutomationDataTools.cible_reelle_104c54");
  return formatEnumLabel(target);
}

// Le navigateur expose LF dans une zone de texte. Les parties inchangées de la cellule
// peuvent contenir CR ou CRLF, qui font partie du texte de la révision.
function editedCsvCell(before: string, value: string): string {
  if (!before.includes("\r")) return value;
  const shown = before.replace(/\r\n?/g, "\n");
  const common = Math.min(shown.length, value.length);
  let head = 0;
  while (head < common && shown[head] === value[head]) head += 1;
  let tail = 0;
  while (head + tail < common && shown.at(-tail - 1) === value.at(-tail - 1)) tail += 1;
  function offset(end: number) {
    let raw = 0;
    for (let i = 0; i < end; i += 1) raw += before.startsWith("\r\n", raw) ? 2 : 1;
    return raw;
  }
  const fragments = [
    before.slice(0, offset(head)),
    value.slice(head, value.length - tail),
    before.slice(offset(shown.length - tail)),
  ];
  // Un CR et un LF de fragments distincts sont deux retours visibles.
  // Compléter ici le CR évite qu’ils deviennent une seule fin de ligne.
  return fragments.reduce(
    (left, right) => left + (left.endsWith("\r") && right.startsWith("\n") ? "\n" : "") + right,
  );
}

function deduplicateSchemaForValidation(schema: CsvSchemaSpec | null): {
  readonly schema: CsvSchemaSpec | null;
  readonly redundancyIssues: readonly CsvCellIssue[];
} {
  if (!schema) {
    return { schema: null, redundancyIssues: [] };
  }
  const uniqueCounts = new Map<string, number>();
  const duplicateUniqueNames = new Set<string>();
  const dedupedColumns: CsvColumnRule[] = [];
  for (const rule of schema.columns) {
    if (rule.unique) {
      const count = (uniqueCounts.get(rule.name) ?? 0) + 1;
      uniqueCounts.set(rule.name, count);
      if (count > 1) {
        duplicateUniqueNames.add(rule.name);
        // Garde la vérification de type mais évite la double insertion dans l'ensemble d'unicité
        dedupedColumns.push({ ...rule, unique: false });
        continue;
      }
    }
    dedupedColumns.push(rule);
  }
  if (duplicateUniqueNames.size === 0) {
    return { schema, redundancyIssues: [] };
  }
  const redundancyIssues: CsvCellIssue[] = Array.from(duplicateUniqueNames, (name) => ({
    rowIndex: -1,
    colIndex: -1,
    columnName: name,
    value: name,
    reason: t("ui.components.workflows.AutomationDataTools.declaration_d_unicite_redond_6c57ce", {
      p0: name,
    }),
  }));
  return {
    schema: { ...schema, columns: dedupedColumns },
    redundancyIssues,
  };
}

export function AutomationDataTools({
  transport,
  projectId,
  setAutomationId,
  template,
  goal,
  parameters,
  modelPolicy,
  active = true,
}: {
  transport: TransportAdapter;
  projectId: string | null;
  setAutomationId: (id: string | null) => void;
  template: string;
  goal: string;
  parameters: Record<string, unknown>;
  modelPolicy: string | null;
  active?: boolean;
}) {
  const { t } = useI18n();
  const { remoteSession } = useRuntimeContext();
  const readOnlySession = remoteSession?.read_only === true;
  const maxRowsHintId = useId();
  const stepIdInputId = useId();
  const stepIdHintId = useId();
  const stepRevInputId = useId();
  const stepRevHintId = useId();
  const publishing = useRef<{
    entry: string;
    version: number;
    initialCatalogVersion: string;
  } | null>(null);
  const publishResolvingRef = useRef(false);
  const [publishResolving, setPublishResolving] = useState(false);
  const [sealedRevisionRef, setSealedRevisionRef] = useState("");
  const [restoredData, setRestoredData] = useState<{ context: string; revision: string } | null>(
    null,
  );
  const [restoreError, setRestoreError] = useState<string | null>(null);
  const [restoreBusy, setRestoreBusy] = useState(false);
  const restoreSequence = useRef(0);
  const csvRevisionReadSequence = useRef(0);
  const [discoveryReceipt, setDiscoveryReceipt] = useState("");
  const [leftSource, setLeftSource] = useState("");
  const [rightSource, setRightSource] = useState("");
  const [joinKey, setJoinKey] = useState("id");
  const [compareColumns, setCompareColumns] = useState("qty,currency");
  const [validatedData, setValidatedData] = useState<{
    revision: string;
    version: string;
    mode: string;
  } | null>(null);
  const validating = useRef<typeof validatedData>(null);
  const [importedOrigin, setImportedOrigin] = useState<ImportedOrigin | null>(null);
  const importingOrigin = useRef<ImportedOrigin | null>(null);
  const [consultedRun, setConsultedRun] = useState<string | null>(null);
  const [csvPath, setCsvPath] = useState("");
  const [knownPaths, setKnownPaths] = useState<readonly string[]>([]);
  const [localFileLoadState, setLocalFileLoadState] = useState<LocalFileLoadState>({
    kind: "idle",
  });
  const localFileRead = useRef(0);
  const inlineImport = useRef(true);
  const [csvContent, setCsvContent] = useState("");
  const [editedTable, setEditedTable] = useState<ParsedCsvTable | null>(null);
  const [editedCsvBytes, setEditedCsvBytes] = useState<number | null>(null);
  const [tableEditVersion, setTableEditVersion] = useState(0);
  const [csvPage, setCsvPage] = useState(0);
  const [showAllCsvIssues, setShowAllCsvIssues] = useState(false);
  const [lastRemovedRow, setLastRemovedRow] = useState<{
    readonly rowIndex: number;
    readonly values: readonly string[];
    readonly headers: readonly string[];
  } | null>(null);
  const undoRemoveBtnRef = useRef<HTMLButtonElement | null>(null);
  const [csvParserProfile, setCsvParserProfile] = useState<"rfc4180" | "csv_semicolon">("rfc4180");
  const [csvMaxRowsText, setCsvMaxRowsText] = useState("1000");
  const [csvSchemaJson, setCsvSchemaJson] = useState(
    JSON.stringify(
      {
        columns: [
          { name: "id", column_type: "identifier_string", required: true, unique: true },
          { name: "qty", column_type: "positive_quantity", required: true, unique: false },
          { name: "currency", column_type: "currency_code", required: false, unique: false },
        ],
        row_id_column: "id",
      },
      null,
      2,
    ),
  );
  const [dataRevisionId, setDataRevisionId] = useState("");
  const [parentDataRevisionId, setParentDataRevisionId] = useState("");
  const [sourceBindingId, setSourceBindingId] = useState("");
  const [correctionProvenance, setCorrectionProvenance] = useState("gui:csv-editor");
  const [csvRevisionView, setCsvRevisionView] = useState<CsvRevisionView | null>(null);
  const [csvRevisionReloadBusy, setCsvRevisionReloadBusy] = useState(false);
  const [csvRevisionQueryError, setCsvRevisionQueryError] = useState<string | null>(null);
  const [evalTarget, setEvalTarget] = useState<"fixture" | "test_service" | "live">(() => {
    const fromUrl = readUrlSearchParam("evalTarget");
    return fromUrl === "test_service" || fromUrl === "live" ? fromUrl : "fixture";
  });
  useUrlSearchParamSync({ evalTarget: evalTarget === "fixture" ? null : evalTarget });
  const [confirmedRealTargetKey, setConfirmedRealTargetKey] = useState<string | null>(null);
  const [automationEntryId, setAutomationEntryId] = useState("");
  const [catalogVersion, setCatalogVersion] = useState("");
  const catalogVersionRef = useRef(catalogVersion);
  catalogVersionRef.current = catalogVersion;
  const [modeKey, setModeKey] = useState("");
  const [automationDraftRef, setAutomationDraftRef] = useState("");
  const [knownDrafts, setKnownDrafts] = useState<readonly KnownAutomationDraft[]>(() =>
    loadKnownDrafts(transport, projectId),
  );
  const [draftSearchQuery, setDraftSearchQuery] = useState("");
  const [remoteDraftsLoad, setRemoteDraftsLoad] = useState<RemoteDraftsLoadState>({
    state: "idle",
    items: [],
  });
  const [publishVersionWarning, setPublishVersionWarning] = useState<string | null>(null);
  const [stepId, setStepId] = useState("");
  const [stepRevision, setStepRevision] = useState("");
  const [automationVersionId, setAutomationVersionId] = useState("");
  const evaluationReadSequence = useRef(0);
  const [evaluationView, setEvaluationView] = useState<AutomationEvaluationView | null>(null);
  const [evaluationContext, setEvaluationContext] = useState<EvaluationContext | null>(null);
  const [passedEvaluationProof, setPassedEvaluationProof] = useState<EvaluationContext | null>(
    null,
  );
  const pendingEvalContextRef = useRef<EvaluationContext | null>(null);
  const [evaluationQueryError, setEvaluationQueryError] = useState<string | null>(null);

  const [attempt, setAttempt] = useState(0);
  const [catalogAttempt, setCatalogAttempt] = useState(0);
  const [workflowAttempt, setWorkflowAttempt] = useState(0);

  // Réinitialise les contextes dépendants du projet lors d'un changement de projet
  const activeProjectRef = useRef(projectId);
  activeProjectRef.current = projectId;
  const previousProjectRef = useRef(projectId);
  useEffect(() => {
    if (previousProjectRef.current === projectId) {
      return;
    }
    previousProjectRef.current = projectId;
    localFileRead.current += 1;
    csvRevisionReadSequence.current += 1;
    setKnownDrafts(loadKnownDrafts(transport, projectId));
    setConfirmedRealTargetKey(null);
    setEvaluationView(null);
    setEvaluationContext(null);
    setPassedEvaluationProof(null);
    setEvaluationQueryError(null);
    setRestoredData(null);
    setRestoreError(null);
    setValidatedData(null);
    setImportedOrigin(null);
    setLocalFileLoadState({ kind: "idle" });
    setCsvPath("");
    setCsvContent("");
    setEditedTable(null);
    setEditedCsvBytes(null);
    setCsvPage(0);
    setSourceBindingId("");
    setParentDataRevisionId("");
    setCorrectionProvenance("gui:csv-editor");
    setDataRevisionId("");
    setCsvRevisionView(null);
    setCsvRevisionReloadBusy(false);
    setCsvRevisionQueryError(null);
    setLastRemovedRow(null);
    setCatalogVersion("");
    setModeKey("");
    setAutomationVersionId("");
    setAutomationDraftRef("");
  }, [projectId, transport]);

  // AUI-1145 & AUI-1146 : lecture paginée du catalogue SearchAutomations avec gestion d'erreur dédiée
  const [catalogLoad, setCatalogLoad] = useState<CatalogLoadState>({
    state: "loading",
    items: [],
  });
  useEffect(() => {
    if (!active) {
      return;
    }
    let cancelled = false;
    setCatalogLoad((prev) => ({ state: "loading", items: prev.items }));
    async function loadAllPages() {
      const merged = new Map<string, AutomationRow>();
      let cursor: string | null = null;
      let pages = 0;
      let truncated = false;
      try {
        while (pages < MAX_CATALOG_PAGES) {
          const payload: Record<string, unknown> = cursor ? { opaque_cursor: cursor } : {};
          const response = await transport.executeQuery("SearchAutomations", {
            project_id: projectId,
            payload,
          });
          if (cancelled) return;
          const page = decodeAutomationsPage(response.result);
          for (const item of page.items) {
            merged.set(`${item.id}@${String(item.version)}`, item);
          }
          pages += 1;
          if (!page.nextCursor) {
            cursor = null;
            break;
          }
          if (page.nextCursor === cursor) {
            truncated = true;
            break;
          }
          cursor = page.nextCursor;
        }
        if (cursor !== null) {
          truncated = true;
        }
        if (!cancelled) {
          setCatalogLoad({ state: "ready", items: Array.from(merged.values()), truncated });
        }
      } catch (error) {
        if (!cancelled) {
          setCatalogLoad({
            state: "error",
            items: [],
            message: extractErrorDetails(error).message,
          });
        }
      }
    }
    void loadAllPages();
    return () => {
      cancelled = true;
    };
  }, [active, attempt, catalogAttempt, projectId, transport]);

  // AUI-1149 / M338-UNL-C008 : charge toutes les pages de brouillons (jusqu'à la borne) et signale toute troncature
  useEffect(() => {
    if (!active || !projectId) {
      setRemoteDraftsLoad({ state: "idle", items: [] });
      return;
    }
    let cancelled = false;
    setRemoteDraftsLoad((prev) => ({ state: "loading", items: prev.items }));
    const queryTerm = draftSearchQuery.trim();
    async function loadAllDraftPages() {
      const merged = new Map<
        string,
        ReturnType<typeof decodeAutomationDraftsPage>["items"][number]
      >();
      let cursor: string | null = null;
      let pages = 0;
      let remainingCursor: string | null = null;
      try {
        while (pages < MAX_CATALOG_PAGES) {
          const response = await transport.executeQuery("SearchAutomations", {
            project_id: projectId,
            payload: {
              status: "draft",
              page_size: 100,
              ...(queryTerm ? { query: queryTerm } : {}),
              ...(cursor ? { opaque_cursor: cursor } : {}),
            },
          });
          if (cancelled) return;
          const page = decodeAutomationDraftsPage(response.result);
          for (const item of page.items) {
            merged.set(item.draftId, item);
          }
          pages += 1;
          if (!page.nextCursor) {
            remainingCursor = null;
            break;
          }
          if (page.nextCursor === cursor) {
            remainingCursor = page.nextCursor;
            break;
          }
          cursor = page.nextCursor;
          remainingCursor = page.nextCursor;
        }
        if (!cancelled) {
          setRemoteDraftsLoad({
            state: "ready",
            items: Array.from(merged.values()),
            nextCursor: remainingCursor,
          });
        }
      } catch (error: unknown) {
        if (!cancelled) {
          setRemoteDraftsLoad((prev) => ({
            state: "error",
            items: prev.items,
            message: extractErrorDetails(error).message,
          }));
        }
      }
    }
    void loadAllDraftPages();
    return () => {
      cancelled = true;
    };
  }, [active, attempt, catalogAttempt, draftSearchQuery, projectId, transport]);

  const catalog = useMemo(
    () => (catalogLoad.state === "ready" ? catalogLoad.items : []),
    [catalogLoad],
  );
  const selectedVersion = catalog.find(
    (item) => `${item.id}@${String(item.version)}` === catalogVersion,
  );
  const versionRequest = useMemo<GuiQueryInput | null>(
    () =>
      active && selectedVersion && projectId
        ? {
            project_id: projectId,
            payload: { entry_id: selectedVersion.id, version: selectedVersion.version },
          }
        : null,
    [active, projectId, selectedVersion],
  );
  const versionRead = useIpcRead(
    transport,
    "GetAutomationVersion",
    versionRequest,
    asRecord,
    attempt,
  );
  const version = versionRead.state === "ready" ? versionRead.data : null;
  const modes = version && Array.isArray(version.modes) ? decodeRecordList(version.modes, []) : [];
  const selectedMode = modes.find((mode) => mode.automation_mode === modeKey) ?? modes[0];
  const workflowVersionId = selectedMode
    ? readOptionalString(selectedMode, "workflow_version_id")
    : null;
  const targetVersionId =
    automationVersionId.trim() || (version ? readString(version, "automation_version_id") : "");
  const targetMode =
    selectedMode && !automationVersionId.trim()
      ? readString(selectedMode, "automation_mode", "replay")
      : modelPolicy === "allowed_bounded"
        ? "supervised"
        : "replay";

  // AUI-1148 : mutualise GetWorkflowVersion entre AutomationDataTools et PublishedWorkflowGraph
  const workflowQueryCacheRef = useRef<Map<string, Promise<QueryResponse>>>(new Map());
  const workflowCacheEpochRef = useRef(0);
  const sharedWorkflowTransport = useMemo<TransportAdapter>(() => {
    const cache = workflowQueryCacheRef.current;
    const base: TransportAdapter = {
      executeQuery: (operation, request) => {
        if (operation === "GetWorkflowVersion") {
          const wfId =
            typeof request.payload.workflow_version_id === "string"
              ? request.payload.workflow_version_id
              : "";
          if (wfId) {
            const key = `${String(workflowCacheEpochRef.current)}::${request.project_id ?? ""}::${wfId}`;
            const cached = cache.get(key);
            if (cached) {
              return cached;
            }
            const pending = transport.executeQuery(operation, request);
            cache.set(key, pending);
            return pending;
          }
        }
        return transport.executeQuery(operation, request);
      },
      submitCommand: (operation, request) => transport.submitCommand(operation, request),
      subscribeEvents: (request, onNotification) =>
        transport.subscribeEvents(request, onNotification),
      renderMarkdownAst: (markdown) => transport.renderMarkdownAst(markdown),
      listExposedOperations: () => transport.listExposedOperations(),
      ...(transport.completeNativeSecretImport
        ? {
            completeNativeSecretImport: (spec) =>
              transport.completeNativeSecretImport
                ? transport.completeNativeSecretImport(spec)
                : Promise.reject(new Error("Import de secret natif indisponible")),
          }
        : {}),
    };
    return base;
  }, [transport]);

  const retryWorkflowVersion = useCallback(() => {
    workflowCacheEpochRef.current += 1;
    workflowQueryCacheRef.current.clear();
    setWorkflowAttempt((n) => n + 1);
  }, []);

  const workflowRequest = useMemo<GuiQueryInput | null>(
    () =>
      active && workflowVersionId && projectId
        ? { project_id: projectId, payload: { workflow_version_id: workflowVersionId } }
        : null,
    [active, projectId, workflowVersionId],
  );
  const workflowRead = useIpcRead(
    sharedWorkflowTransport,
    "GetWorkflowVersion",
    workflowRequest,
    asRecord,
    workflowAttempt,
  );
  const workflowDigest =
    workflowRead.state === "ready" ? readString(workflowRead.data, "content_hash") : "";

  const editorSnapshot = useMemo(
    () =>
      JSON.stringify([
        editedTable ? `table-v${String(tableEditVersion)}` : csvContent,
        csvSchemaJson,
        csvParserProfile,
        csvMaxRowsText,
      ]),
    [csvContent, csvMaxRowsText, csvParserProfile, csvSchemaJson, editedTable, tableEditVersion],
  );
  const pristineEditor = useRef(editorSnapshot);
  const restoreContext = JSON.stringify([
    projectId,
    targetVersionId,
    targetMode,
    catalogVersion,
    workflowVersionId,
    sealedRevisionRef.trim(),
    dataRevisionId,
    csvPath,
    editorSnapshot,
  ]);
  const latestRestoreContext = useRef(restoreContext);
  latestRestoreContext.current = restoreContext;
  const restoredReady = restoredData?.context === restoreContext;

  // AUI-1193 : associe le chemin project_file à l'origine importée
  const originMatchesCurrentInput =
    importedOrigin !== null &&
    importedOrigin.snapshot === editorSnapshot &&
    (importedOrigin.kind === "inline" || importedOrigin.path === csvPath.trim());
  const projectFilePathChanged =
    importedOrigin?.kind === "project_file" && importedOrigin.path !== csvPath.trim();
  const inlineEditsUnsavedSinceImport =
    importedOrigin?.kind === "inline" && importedOrigin.snapshot !== editorSnapshot;

  const dataReady =
    restoredReady ||
    (validatedData?.revision === dataRevisionId &&
      validatedData.version === targetVersionId &&
      validatedData.mode === targetMode &&
      originMatchesCurrentInput);
  const runSource: AutomationRunSource | null =
    !readOnlySession &&
    dataReady &&
    version &&
    selectedVersion &&
    readString(version, "automation_version_id") === targetVersionId &&
    selectedMode?.automation_mode === targetMode &&
    workflowVersionId &&
    workflowDigest &&
    (targetMode === "replay" || targetMode === "supervised")
      ? {
          id: targetVersionId,
          version: selectedVersion.version,
          digest: readString(version, "content_hash"),
          mode: targetMode,
          dataRevisionRef: restoredReady ? restoredData.revision : dataRevisionId,
          workflowVersionId,
          workflowDigest,
          label: `${workflowLabel(selectedVersion.id)} · v${String(selectedVersion.version)}`,
        }
      : null;

  async function restoreSealedRevision() {
    setRestoreError(null);
    setRestoredData(null);
    if (editorSnapshot !== pristineEditor.current) {
      setRestoreError(
        t("ui.components.workflows.AutomationDataTools.le_brouillon_csv_a_ete_modif_bd8aca"),
      );
      return;
    }
    if (
      !projectId ||
      !targetVersionId ||
      !sealedRevisionRef.trim() ||
      !selectedVersion ||
      !workflowVersionId ||
      !workflowDigest
    )
      return;
    if (
      version?.automation_version_id !== targetVersionId ||
      selectedMode?.automation_mode !== targetMode
    ) {
      setRestoreError(
        t("ui.components.workflows.AutomationDataTools.choisissez_la_version_publie_73ee71"),
      );
      return;
    }
    const context = restoreContext;
    const sequence = ++restoreSequence.current;
    const revisionReadSequence = ++csvRevisionReadSequence.current;
    const revisionId = sealedRevisionRef.trim();
    const stillCurrent = () =>
      sequence === restoreSequence.current &&
      revisionReadSequence === csvRevisionReadSequence.current &&
      latestRestoreContext.current === context;
    setRestoreBusy(true);
    setCsvRevisionView(null);
    try {
      const response = await transport.executeQuery("GetAutomationDataRevision", {
        project_id: projectId,
        payload: { data_revision_id: revisionId },
      });
      const revision = asRecord(response.result);
      const reportId = readOptionalString(revision, "validation_report_id");
      if (
        revision.data_revision_id !== revisionId ||
        !reportId ||
        ![revision.schema_hash, revision.parser_profile_hash, revision.content_hash].every(
          (digest) => typeof digest === "string" && /^sha256:[a-f0-9]{64}$/u.test(digest),
        )
      ) {
        throw new Error(
          t("ui.components.workflows.AutomationDataTools.la_revision_relue_ne_possede_1c7663"),
        );
      }
      if (!stillCurrent())
        throw new Error(
          t("ui.components.workflows.AutomationDataTools.le_contexte_ou_le_brouillon__fbddb4"),
        );
      const report = asRecord(revision.validation_report);
      const binding = asRecord(report.validated_binding);
      if (
        report.schema_version !== 1 ||
        binding.schema_version !== 1 ||
        typeof report.content_hash !== "string" ||
        !/^sha256:[a-f0-9]{64}$/u.test(report.content_hash) ||
        report.evaluation_report_id !== reportId ||
        report.subject_kind !== "automation_data_revision" ||
        report.subject_id !== revisionId ||
        report.result !== "valid" ||
        report.judge_policy !== "deterministic.csv.v1" ||
        binding.automation_version_id !== targetVersionId ||
        binding.automation_mode !== targetMode ||
        binding.model_policy !== "forbidden"
      ) {
        throw new Error(
          t("ui.components.workflows.AutomationDataTools.le_rapport_lie_ne_valide_pas_62c823"),
        );
      }
      if (!stillCurrent())
        throw new Error(
          t("ui.components.workflows.AutomationDataTools.le_contexte_ou_le_brouillon__fbddb4"),
        );
      setCsvRevisionView(decodeCsvRevisionView(response.result));
      setRestoredData({ context, revision: revisionId });
    } catch (error) {
      if (sequence === restoreSequence.current) setRestoreError(extractErrorDetails(error).message);
    } finally {
      if (sequence === restoreSequence.current) setRestoreBusy(false);
    }
  }

  const draftRequest = useMemo<GuiQueryInput | null>(
    () =>
      active && projectId && isValidUuid(automationDraftRef)
        ? {
            project_id: projectId,
            payload: { draft_id: automationDraftRef.trim() },
          }
        : null,
    [active, projectId, automationDraftRef],
  );
  const draftRead = useIpcRead(transport, "GetAutomationDraft", draftRequest, asRecord, attempt);
  const evalDraft =
    draftRead.state === "ready" &&
    draftRead.data.project_id === projectId &&
    draftRead.data.draft_id === automationDraftRef.trim()
      ? draftRead.data
      : null;
  const evalId = evalDraft ? readString(evalDraft, "draft_id") : "";
  const evalRevision = evalDraft ? readNumber(evalDraft, "revision") : 0;
  const evalDraftEntryId = evalDraft ? readString(evalDraft, "entry_id", "") : "";
  const evalDraftState = evalDraft ? readString(evalDraft, "state", "draft") : "";
  const evalDraftDiscoveryReceipt = evalDraft
    ? readOptionalString(evalDraft, "discovery_receipt_id")
    : null;
  const evalDraftValidationReportId = evalDraft
    ? readOptionalString(evalDraft, "validation_report_id")
    : null;
  const isDraftTerminal =
    evalDraftState === "published" ||
    evalDraftState === "archived" ||
    evalDraftState === "discarded";

  // AUI-1149 : mémorise tout brouillon relu avec succès pour sélection nommée ultérieure
  useEffect(() => {
    if (!evalId || !evalDraftEntryId) {
      return;
    }
    const updated = saveKnownDraft(transport, projectId, {
      draftId: evalId,
      entryId: evalDraftEntryId,
      revision: evalRevision || 1,
      state: evalDraftState || "draft",
    });
    setKnownDrafts(updated);
  }, [evalDraftEntryId, evalDraftState, evalId, evalRevision, projectId, transport]);

  const canEvaluateDraft = Boolean(evalId && evalRevision > 0 && !isDraftTerminal);
  // AUI-4577 : aligner la disponibilité de publication sur les prérequis affichés (reçu, validation réussie et évaluation réussie).
  const evalDraftValidationValid = Boolean(
    evalDraftValidationReportId &&
    (evalDraftState === "validated" ||
      readOptionalString(evalDraft ?? {}, "validation_status") === "valid"),
  );
  const evalDraftEvaluationStatus = evalDraft
    ? (
        readOptionalString(evalDraft, "evaluation_status") ??
        readOptionalString(evalDraft, "latest_evaluation_state") ??
        ""
      ).toLowerCase()
    : "";
  const draftProjectionEvaluationPassed =
    evalDraft?.evaluation_passed === true ||
    evalDraftEvaluationStatus === "passed" ||
    evalDraftEvaluationStatus === "succeeded" ||
    evalDraftEvaluationStatus === "completed";
  const localEvaluationPassed =
    passedEvaluationProof !== null &&
    passedEvaluationProof.projectId === projectId &&
    passedEvaluationProof.draftId === evalId &&
    passedEvaluationProof.draftRevision === evalRevision &&
    passedEvaluationProof.target === evalTarget &&
    (passedEvaluationProof.dataRevisionId ?? "") === dataRevisionId.trim();
  const hasPassedEvaluation = draftProjectionEvaluationPassed || localEvaluationPassed;
  const publishMissingPrerequisites: string[] = [];
  if (evalDraft && !isDraftTerminal) {
    if (!evalDraftDiscoveryReceipt)
      publishMissingPrerequisites.push(
        t("ui.components.workflows.AutomationDataTools.recu_de_decouverte_f2c9d7"),
      );
    if (!evalDraftValidationReportId) {
      publishMissingPrerequisites.push("validation du brouillon");
    } else if (!evalDraftValidationValid) {
      publishMissingPrerequisites.push(
        t("ui.components.workflows.AutomationDataTools.validation_reussie_du_brouil_c876cc"),
      );
    }
    if (!hasPassedEvaluation)
      publishMissingPrerequisites.push(
        t("ui.components.workflows.AutomationDataTools.evaluation_reussie_0c8467"),
      );
  }
  const canPublishDraft = Boolean(
    !readOnlySession &&
    projectId &&
    evalId &&
    evalRevision > 0 &&
    !isDraftTerminal &&
    evalDraftDiscoveryReceipt &&
    evalDraftValidationValid &&
    hasPassedEvaluation,
  );
  const stepIdTrimmed = stepId.trim();
  const stepRevTrimmed = stepRevision.trim();
  const stepRev = Number(stepRevTrimmed);
  const stepIdValid = isValidUuid(stepIdTrimmed);
  const stepRevValid = stepRevTrimmed.length > 0 && Number.isSafeInteger(stepRev) && stepRev > 0;
  const stepIdInvalid = stepIdTrimmed.length > 0 && !stepIdValid;
  const stepRevInvalid = stepRevTrimmed.length > 0 && !stepRevValid;
  const hasStep = stepIdValid && stepRevValid;
  const projectQueryRequest = useMemo<GuiQueryInput | null>(
    () => (active && projectId ? { project_id: projectId, payload: {} } : null),
    [active, projectId],
  );
  const projectRead = useIpcRead(transport, "GetProject", projectQueryRequest, decodeCsvSources);
  const projectPaths = projectRead.state === "ready" ? projectRead.data : [];
  const refresh = useCallback(() => {
    setAttempt((n) => n + 1);
  }, []);

  const cmd = useWorkflowCommand(projectId, transport, (operation, receipt) => {
    if (!isSuccessReceiptState(receipt.state)) return;
    if (operation === "ImportAutomationData" || operation === "ValidateAutomationData") {
      setRestoredData(null);
      setRestoreBusy(false);
      ++restoreSequence.current;
    }
    if (operation === "CreateAutomationDraft" && receipt.aggregate_id) {
      setAutomationDraftRef(receipt.aggregate_id);
      setAutomationId(receipt.aggregate_id);
      const createdEntry = automationEntryId.trim() || evalDraftEntryId || "automatisation";
      const updated = saveKnownDraft(transport, projectId, {
        draftId: receipt.aggregate_id,
        entryId: createdEntry,
        revision: receipt.new_revision > 0 ? receipt.new_revision : 1,
        state: "draft",
      });
      setKnownDrafts(updated);
    } else if (operation === "PublishAutomationVersion" && publishing.current) {
      if (catalogVersionRef.current === publishing.current.initialCatalogVersion) {
        setCatalogVersion(`${publishing.current.entry}@${String(publishing.current.version)}`);
        setAutomationVersionId("");
        setModeKey("");
      }
      publishing.current = null;
    } else if (operation === "ImportAutomationData") {
      const drId = receipt.result_ref?.startsWith("automation-data:")
        ? receipt.result_ref.slice("automation-data:".length).trim()
        : "";
      if (drId) {
        const wasInline = inlineImport.current;
        const imported = csvPath.trim();
        if (!wasInline && imported) setKnownPaths((paths) => [...new Set([...paths, imported])]);
        // AUI-4572 : mettre à jour la référence du dernier contenu enregistré dès la confirmation d’import.
        if (importingOrigin.current?.snapshot !== undefined) {
          pristineEditor.current = importingOrigin.current.snapshot;
        }
        setCsvRevisionView(null);
        setDataRevisionId(drId);
        setImportedOrigin(importingOrigin.current);
        setValidatedData(null);
        if (wasInline) setParentDataRevisionId(drId);
        setCsvRevisionQueryError(null);
        const readSequence = ++csvRevisionReadSequence.current;
        void transport
          .executeQuery("GetAutomationDataRevision", {
            project_id: projectId,
            payload: { data_revision_id: drId },
          })
          .then((resp) => {
            if (readSequence !== csvRevisionReadSequence.current) return;
            const decoded = decodeCsvRevisionView(resp.result);
            setCsvRevisionView(decoded);
            if (wasInline && decoded.sourceBindingId) {
              setSourceBindingId(decoded.sourceBindingId);
            }
          })
          .catch((err: unknown) => {
            if (readSequence !== csvRevisionReadSequence.current) return;
            setCsvRevisionQueryError(extractErrorDetails(err).message);
          });
      }
    } else if (operation === "ValidateAutomationData" && dataRevisionId) {
      setValidatedData(validating.current);
      const readSequence = ++csvRevisionReadSequence.current;
      void transport
        .executeQuery("GetAutomationDataRevision", {
          project_id: projectId,
          payload: { data_revision_id: dataRevisionId },
        })
        .then((resp) => {
          if (readSequence !== csvRevisionReadSequence.current) return;
          setCsvRevisionView(decodeCsvRevisionView(resp.result));
          setCsvRevisionQueryError(null);
        })
        .catch(() => {
          // Relecture silencieuse optionnelle
        });
    } else if (operation === "EvaluateAutomationDraft") {
      const evaluationId = receipt.result_ref?.startsWith("automation-evaluation:")
        ? receipt.result_ref.slice("automation-evaluation:".length).trim()
        : "";
      const capturedContext = pendingEvalContextRef.current;
      const sequence = ++evaluationReadSequence.current;
      setEvaluationView(null);
      setEvaluationContext(null);
      setPassedEvaluationProof(null);
      if (!evaluationId) {
        setEvaluationQueryError(
          t("ui.components.workflows.AutomationDataTools.reference_evaluation_absente"),
        );
      } else {
        setEvaluationQueryError(null);
        void transport
          .executeQuery("GetAutomationEvaluation", {
            project_id: projectId,
            payload: { evaluation_id: evaluationId },
          })
          .then((resp) => {
            if (sequence !== evaluationReadSequence.current) return;
            const rawRec = asRecord(resp.result);
            const decoded = decodeAutomationEvaluationView(resp.result);
            const respProjectId = readOptionalString(rawRec, "project_id");
            const respDraftId = readOptionalString(rawRec, "draft_id");
            const respDraftRevision =
              typeof rawRec.draft_revision === "number" ? rawRec.draft_revision : null;
            const targetMatches =
              capturedContext !== null && decoded.targetCategory === capturedContext.target;
            const dataRevisionMatches =
              capturedContext !== null &&
              (capturedContext.dataRevisionId === null ||
                decoded.dataRevisionId === capturedContext.dataRevisionId);
            const scopeMatches =
              capturedContext !== null &&
              decoded.evaluationId === evaluationId &&
              targetMatches &&
              dataRevisionMatches &&
              (respProjectId === null || respProjectId === capturedContext.projectId) &&
              (respDraftId === null || respDraftId === capturedContext.draftId) &&
              (respDraftRevision === null || respDraftRevision === capturedContext.draftRevision);
            if (!scopeMatches) {
              setEvaluationView(null);
              setEvaluationContext(null);
              setPassedEvaluationProof(null);
              setEvaluationQueryError(
                t("ui.components.workflows.AutomationDataTools.evaluation_relue_incoherente"),
              );
              return;
            }
            setEvaluationView(decoded);
            setEvaluationContext(capturedContext);
            const normalizedState = decoded.state.toLowerCase();
            if (
              normalizedState === "passed" ||
              normalizedState === "succeeded" ||
              normalizedState === "completed"
            ) {
              setPassedEvaluationProof(capturedContext);
            } else {
              setPassedEvaluationProof(null);
            }
          })
          .catch((err: unknown) => {
            if (sequence !== evaluationReadSequence.current) return;
            setEvaluationQueryError(extractErrorDetails(err).message);
          });
      }
    }
    refresh();
  });

  const isRealEvalTarget = evalTarget === "live" || evalTarget === "test_service";
  // AUI-1139 : lie la confirmation cible réelle au contexte exact (projet, brouillon, révision, données, catégorie)
  const evalConfirmationKey = useMemo(
    () =>
      JSON.stringify([projectId ?? "", evalId, evalRevision, dataRevisionId.trim(), evalTarget]),
    [dataRevisionId, evalId, evalRevision, evalTarget, projectId],
  );
  const confirmRealTarget =
    !readOnlySession &&
    isRealEvalTarget &&
    canEvaluateDraft &&
    confirmedRealTargetKey === evalConfirmationKey;

  const csvSeparator = csvParserProfile === "csv_semicolon" ? ";" : ",";
  const parsedCsv = useMemo(() => {
    if (editedTable !== null) {
      return {
        ok: true as const,
        table: editedTable,
        error: null,
      };
    }
    try {
      return {
        ok: true as const,
        table: parseCsvText(csvContent, csvSeparator),
        error: null,
      };
    } catch (err) {
      return { ok: false as const, table: null, error: extractErrorDetails(err).message };
    }
  }, [csvContent, csvSeparator, editedTable]);

  const parsedCsvSchema = useMemo(() => {
    try {
      return {
        ok: true as const,
        schema: parseCsvSchemaJson(csvSchemaJson, parsedCsv.table?.headers),
        error: null,
      };
    } catch (err) {
      return { ok: false as const, schema: null, error: extractErrorDetails(err).message };
    }
  }, [csvSchemaJson, parsedCsv.table]);

  const parsedCsvMaxRows = useMemo<{
    ok: boolean;
    value: number | null;
    error: string | null;
  }>(() => {
    const trimmed = csvMaxRowsText.trim();
    if (!trimmed) {
      return { ok: true, value: parsedCsvSchema.schema?.max_rows ?? null, error: null };
    }
    if (!/^-?\d+$/.test(trimmed)) {
      return {
        ok: false,
        value: null,
        error: t("ui.components.workflows.AutomationDataTools.max_rows_doit_etre_un_entier_39723a"),
      };
    }
    const num = Number.parseInt(trimmed, 10);
    if (!Number.isSafeInteger(num) || num < 1 || num > MAX_CSV_EDITOR_ROWS) {
      return {
        ok: false,
        value: null,
        error: t(
          "ui.components.workflows.AutomationDataTools.max_rows_doit_etre_un_entier_bd8181",
          { p0: String(MAX_CSV_EDITOR_ROWS) },
        ),
      };
    }
    return { ok: true, value: num, error: null };
  }, [csvMaxRowsText, parsedCsvSchema.schema?.max_rows, t]);

  // AUI-1141 : évite toute sérialisation complète O(N) lors des frappes en grille (>200 lignes)
  const effectiveCsvBytes = useMemo(
    () =>
      editedTable !== null
        ? (editedCsvBytes ?? estimateCsvTableBytes(editedTable))
        : utf8ByteLength(csvContent),
    [csvContent, editedCsvBytes, editedTable],
  );

  const csvIssues = useMemo(() => {
    if (!parsedCsv.ok) {
      return [];
    }
    const extraIssues: CsvCellIssue[] = [];
    // AUI-2951 : borne de 64 colonnes alignée sur le moteur Rust
    if (parsedCsv.table.headers.length > MAX_CSV_COLUMNS) {
      extraIssues.push({
        rowIndex: -1,
        colIndex: -1,
        columnName: "columns",
        value: String(parsedCsv.table.headers.length),
        reason: t(
          "ui.components.workflows.AutomationDataTools.nombre_de_colonnes_p0_superi_5ed8b4",
          {
            p0: String(parsedCsv.table.headers.length),
            p1: String(MAX_CSV_COLUMNS),
            p2: String(parsedCsv.table.headers.length - MAX_CSV_COLUMNS),
          },
        ),
      });
    }
    // AUI-4575 : contrôler le plafond d’envoi en ligne MAX_CLIENT_UPLOAD_BYTES (10 Mio UTF-8).
    if (effectiveCsvBytes > MAX_CLIENT_UPLOAD_BYTES) {
      extraIssues.push({
        rowIndex: -1,
        colIndex: -1,
        columnName: "size_bytes",
        value: String(effectiveCsvBytes),
        reason: t(
          "ui.components.workflows.AutomationDataTools.taille_utf_8_du_csv_p0_octet_ad9c14",
          {
            p0: formatLocalizedNumber(effectiveCsvBytes),
            p1: formatLocalizedNumber(MAX_CLIENT_UPLOAD_BYTES),
          },
        ),
      });
    }
    if (!parsedCsvMaxRows.ok) {
      extraIssues.push({
        rowIndex: -1,
        colIndex: -1,
        columnName: "max_rows",
        value: csvMaxRowsText,
        reason: parsedCsvMaxRows.error ?? "max_rows invalide.",
      });
    }
    // AUI-2948 : détecte les règles de colonne redondantes avant la validation d'unicité
    const { schema: dedupedSchema, redundancyIssues } = deduplicateSchemaForValidation(
      parsedCsvSchema.schema,
    );
    extraIssues.push(...redundancyIssues);
    // AUI-4574 : toujours appliquer la limite du service (10 000 lignes) même sans plafond local ni max_rows de schéma.
    const effectiveMaxRows =
      parsedCsvMaxRows.ok && parsedCsvMaxRows.value !== null
        ? Math.min(parsedCsvMaxRows.value, MAX_CSV_EDITOR_ROWS)
        : MAX_CSV_EDITOR_ROWS;
    const tableIssues = validateCsvTable(parsedCsv.table, dedupedSchema, effectiveMaxRows);
    return [...extraIssues, ...tableIssues];
  }, [
    csvMaxRowsText,
    effectiveCsvBytes,
    parsedCsv,
    parsedCsvMaxRows.error,
    parsedCsvMaxRows.ok,
    parsedCsvMaxRows.value,
    parsedCsvSchema.schema,
    t,
  ]);

  const csvIssueByCell = useMemo(() => {
    const map = new Map<string, string>();
    for (const issue of csvIssues) {
      map.set(`${String(issue.rowIndex)}:${String(issue.colIndex)}`, issue.reason);
    }
    return map;
  }, [csvIssues]);

  // AUI-2947 : détecte les en-têtes qui se ressemblent ou comportent des espaces significatifs
  const whitespaceSensitiveHeaders = useMemo(() => {
    if (!parsedCsv.ok) return new Set<number>();
    const counts = new Map<string, number>();
    for (const h of parsedCsv.table.headers) {
      const normalized = h.trim().replace(/\s+/g, " ");
      counts.set(normalized, (counts.get(normalized) ?? 0) + 1);
    }
    const sensitive = new Set<number>();
    parsedCsv.table.headers.forEach((h, idx) => {
      const normalized = h.trim().replace(/\s+/g, " ");
      if ((counts.get(normalized) ?? 0) > 1 || h !== h.trim() || /\s{2,}/.test(h)) {
        sensitive.add(idx);
      }
    });
    return sensitive;
  }, [parsedCsv]);

  const commitTableMutation = useCallback(
    (nextTable: ParsedCsvTable, byteDelta?: number) => {
      ++localFileRead.current;
      setLocalFileLoadState({ kind: "idle" });
      if (nextTable.rows.length <= CSV_INLINE_SYNC_ROW_THRESHOLD) {
        setEditedTable(null);
        setEditedCsvBytes(null);
        setCsvContent(serializeCsvTable(nextTable, csvSeparator));
      } else {
        // AUI-1141 : évite de re-sérialiser + re-parser des milliers de lignes à chaque frappe
        setEditedTable(nextTable);
        setEditedCsvBytes((prev) => {
          if (byteDelta !== undefined && prev !== null) {
            return Math.max(0, prev + byteDelta);
          }
          if (byteDelta !== undefined && editedTable === null) {
            return Math.max(0, utf8ByteLength(csvContent) + byteDelta);
          }
          return estimateCsvTableBytes(nextTable);
        });
        setTableEditVersion((v) => v + 1);
      }
    },
    [csvContent, csvSeparator, editedTable],
  );

  const getEffectiveCsvContent = useCallback((): string => {
    if (editedTable !== null) {
      return serializeCsvTable(editedTable, csvSeparator);
    }
    return csvContent;
  }, [csvContent, csvSeparator, editedTable]);

  const updateCsvCell = useCallback(
    (rowIdx: number, colIdx: number, nextValue: string) => {
      if (!parsedCsv.ok) {
        return;
      }
      const targetRow = parsedCsv.table.rows[rowIdx];
      if (!targetRow) return;
      const oldCell = targetRow[colIdx] ?? "";
      const nextCell = editedCsvCell(oldCell, nextValue);
      const updatedRow = targetRow.map((cell, cIdx) => (cIdx === colIdx ? nextCell : cell));
      const nextRows = parsedCsv.table.rows.slice();
      nextRows[rowIdx] = updatedRow;
      commitTableMutation(
        { headers: parsedCsv.table.headers, rows: nextRows },
        utf8ByteLength(nextCell) - utf8ByteLength(oldCell),
      );
    },
    [commitTableMutation, parsedCsv],
  );

  const addCsvRow = useCallback(() => {
    if (!parsedCsv.ok) {
      return;
    }
    const blankRow = parsedCsv.table.headers.map(() => "");
    const nextRows = [...parsedCsv.table.rows, blankRow];
    commitTableMutation({ headers: parsedCsv.table.headers, rows: nextRows });
    const lastPage = Math.max(0, Math.ceil(nextRows.length / CSV_GRID_PAGE_SIZE) - 1);
    setCsvPage(lastPage);
  }, [commitTableMutation, parsedCsv]);

  const removeCsvRow = useCallback(
    (rowIdx: number) => {
      if (!parsedCsv.ok) {
        return;
      }
      const removed = parsedCsv.table.rows[rowIdx];
      if (!removed) return;
      setLastRemovedRow({
        rowIndex: rowIdx,
        values: [...removed],
        headers: [...parsedCsv.table.headers],
      });
      const nextRows = parsedCsv.table.rows.filter((_, idx) => idx !== rowIdx);
      commitTableMutation({ headers: parsedCsv.table.headers, rows: nextRows });
      const maxPage = Math.max(0, Math.ceil(nextRows.length / CSV_GRID_PAGE_SIZE) - 1);
      setCsvPage((prev) => Math.min(prev, maxPage));
      window.setTimeout(() => {
        undoRemoveBtnRef.current?.focus();
      }, 0);
    },
    [commitTableMutation, parsedCsv],
  );

  const undoRemoveCsvRow = useCallback(() => {
    if (!parsedCsv.ok || !lastRemovedRow) {
      return;
    }
    // AUI-4573 : ne réinsérer que si les en-têtes courants correspondent exactement au tableau d’origine.
    const sameHeaders =
      lastRemovedRow.headers.length === parsedCsv.table.headers.length &&
      lastRemovedRow.headers.every((header, idx) => header === parsedCsv.table.headers[idx]);
    if (!sameHeaders) {
      setLastRemovedRow(null);
      return;
    }
    const nextRows = parsedCsv.table.rows.slice();
    const insertAt = Math.min(lastRemovedRow.rowIndex, nextRows.length);
    const paddedValues = parsedCsv.table.headers.map((_, idx) => lastRemovedRow.values[idx] ?? "");
    nextRows.splice(insertAt, 0, paddedValues);
    setLastRemovedRow(null);
    commitTableMutation({ headers: parsedCsv.table.headers, rows: nextRows });
    setCsvPage(Math.floor(insertAt / CSV_GRID_PAGE_SIZE));
  }, [commitTableMutation, lastRemovedRow, parsedCsv]);

  const totalCsvRows = parsedCsv.ok ? parsedCsv.table.rows.length : 0;
  const totalCsvPages = Math.max(1, Math.ceil(totalCsvRows / CSV_GRID_PAGE_SIZE));
  const clampedCsvPage = Math.min(csvPage, totalCsvPages - 1);
  const pageRowStart = clampedCsvPage * CSV_GRID_PAGE_SIZE;
  const visibleCsvRows = parsedCsv.ok
    ? parsedCsv.table.rows.slice(pageRowStart, pageRowStart + CSV_GRID_PAGE_SIZE)
    : [];
  const visibleCsvIssues = showAllCsvIssues ? csvIssues : csvIssues.slice(0, CSV_ISSUES_PAGE_SIZE);

  const hasCsvPayload = editedTable !== null || csvContent.trim().length > 0;
  const localFileBlockingImport = localFileLoadState.kind !== "idle";
  const canImportInlineCsv = Boolean(
    projectId &&
    !localFileBlockingImport &&
    parsedCsv.ok &&
    parsedCsvSchema.ok &&
    parsedCsvMaxRows.ok &&
    csvIssues.length === 0 &&
    hasCsvPayload,
  );
  const canValidateCsvRevision = Boolean(
    projectId &&
    dataRevisionId.trim().length > 0 &&
    targetVersionId &&
    !inlineEditsUnsavedSinceImport,
  );
  const commandBusy =
    restoreBusy ||
    publishResolving ||
    cmd.state.kind === "submitting" ||
    cmd.state.kind === "outcome_unknown" ||
    cmd.state.kind === "stale_lineage" ||
    cmd.state.kind === "retryable";

  // AUI-1154 : vérifie la cohérence des deux sources CSV de rapprochement
  const hasLeftReconcile = leftSource.trim().length > 0;
  const hasRightReconcile = rightSource.trim().length > 0;
  const partialReconcileSources =
    template === "template.reconcile-csv" && hasLeftReconcile !== hasRightReconcile;
  // AUI-4578 : prédicat partagé pour les deux commandes de création de brouillon.
  const canCreateDraftCommon = Boolean(
    !readOnlySession && projectId && !partialReconcileSources && !commandBusy,
  );
  // AUI-4579 : relecture explicite de la révision CSV saisie manuellement.
  const reloadActiveCsvRevision = useCallback(
    async (targetRevisionId: string) => {
      const trimmed = targetRevisionId.trim();
      if (!projectId || !trimmed) return;
      const readSequence = ++csvRevisionReadSequence.current;
      setCsvRevisionReloadBusy(true);
      setCsvRevisionQueryError(null);
      try {
        const resp = await transport.executeQuery("GetAutomationDataRevision", {
          project_id: projectId,
          payload: { data_revision_id: trimmed },
        });
        if (readSequence !== csvRevisionReadSequence.current) return;
        const decoded = decodeCsvRevisionView(resp.result);
        setCsvRevisionView(decoded);
      } catch (err: unknown) {
        if (readSequence !== csvRevisionReadSequence.current) return;
        setCsvRevisionView(null);
        setCsvRevisionQueryError(extractErrorDetails(err).message);
      } finally {
        if (readSequence === csvRevisionReadSequence.current) {
          setCsvRevisionReloadBusy(false);
        }
      }
    },
    [projectId, transport],
  );
  const activeRevisionTargetId = restoredReady ? restoredData.revision : dataRevisionId.trim();
  const visibleCsvRevisionView =
    csvRevisionView !== null &&
    activeRevisionTargetId.length > 0 &&
    csvRevisionView.dataRevisionId === activeRevisionTargetId
      ? csvRevisionView
      : null;
  const effectiveReconcileParams = useMemo(
    () =>
      template === "template.reconcile-csv" && hasLeftReconcile && hasRightReconcile
        ? {
            ...parameters,
            left_source: leftSource.trim(),
            right_source: rightSource.trim(),
            join_key: joinKey,
            compare_columns: compareColumns
              .split(",")
              .map((column) => column.trim())
              .filter(Boolean),
            amount_columns: parameters.amount_columns ?? [],
            separator: parameters.separator ?? "comma",
            duplicate_policy: parameters.duplicate_policy ?? "block",
            max_items: parameters.max_items ?? 100,
            max_bytes: parameters.max_bytes ?? 1048576,
          }
        : parameters,
    [
      compareColumns,
      hasLeftReconcile,
      hasRightReconcile,
      joinKey,
      leftSource,
      parameters,
      rightSource,
      template,
    ],
  );

  // AUI-1151 : détecte si le bilan d'évaluation affiché concerne un autre contexte
  const evaluationStale =
    evaluationContext !== null &&
    (evaluationContext.projectId !== projectId ||
      evaluationContext.draftId !== evalId ||
      evaluationContext.draftRevision !== evalRevision ||
      evaluationContext.target !== evalTarget ||
      (evaluationContext.dataRevisionId ?? "") !== dataRevisionId.trim());

  const schemaMaxRows: number | null = parsedCsvSchema.ok
    ? (parsedCsvSchema.schema?.max_rows ?? null)
    : null;
  const maxRowsOverridesSchema =
    csvMaxRowsText.trim().length > 0 &&
    schemaMaxRows !== null &&
    parsedCsvMaxRows.ok &&
    parsedCsvMaxRows.value !== schemaMaxRows;

  const submitCreateDraft = useCallback(
    (entryIdOverride?: string, receiptOverride?: string) => {
      const targetEntry = (entryIdOverride ?? automationEntryId).trim();
      const targetReceipt = (receiptOverride ?? discoveryReceipt).trim();
      if (!projectId || !targetEntry || partialReconcileSources) {
        return;
      }
      void cmd.submit("CreateAutomationDraft", {
        projectId,
        aggregateId: newUuid(),
        expectedRevision: 0,
        payload: {
          entry_id: targetEntry,
          origin_kind: "manual",
          ...(targetReceipt ? { discovery_receipt_id: targetReceipt } : {}),
          supported_modes: ["replay"],
          content: JSON.stringify({
            template_id: template,
            goal,
            parameters: effectiveReconcileParams,
          }),
        },
      });
    },
    [
      automationEntryId,
      cmd,
      discoveryReceipt,
      effectiveReconcileParams,
      goal,
      partialReconcileSources,
      projectId,
      template,
    ],
  );

  // AUI-1146 : délègue la résolution de la dernière version publiée au service avant publication
  const handlePublishVersion = useCallback(async () => {
    if (publishResolvingRef.current || !projectId || !evalId || !evalRevision || !canPublishDraft) {
      return;
    }
    publishResolvingRef.current = true;
    setPublishResolving(true);
    setPublishVersionWarning(null);
    const initialCatalogVersion = catalogVersionRef.current;
    try {
      const entry = readString(evalDraft ?? {}, "entry_id");
      let previousVersion = Math.max(
        0,
        ...catalog
          .filter((row) => row.id === entry && row.status !== "draft")
          .map((row) => row.version),
      );
      if (entry) {
        let cursor: string | null = null;
        let pages = 0;
        let resolutionTruncated = false;
        try {
          while (pages < MAX_CATALOG_PAGES) {
            const response = await transport.executeQuery("SearchAutomations", {
              project_id: projectId,
              payload: cursor ? { query: entry, opaque_cursor: cursor } : { query: entry },
            });
            const page = decodeAutomationsPage(response.result);
            for (const row of page.items) {
              if (row.id === entry && row.status !== "draft" && row.version > previousVersion) {
                previousVersion = row.version;
              }
            }
            pages += 1;
            if (!page.nextCursor) {
              cursor = null;
              break;
            }
            if (page.nextCursor === cursor) {
              resolutionTruncated = true;
              break;
            }
            cursor = page.nextCursor;
          }
          if (cursor !== null) {
            resolutionTruncated = true;
          }
        } catch {
          if (catalogLoad.state === "ready" && catalogLoad.truncated) {
            setPublishVersionWarning(
              t("ui.components.workflows.AutomationDataTools.impossible_de_confirmer_la_d_67e295"),
            );
            return;
          }
        }
        if (resolutionTruncated) {
          setPublishVersionWarning(
            t("ui.components.workflows.AutomationDataTools.resolution_de_la_derniere_ve_31e362", {
              p0: entry,
              p1: String(MAX_CATALOG_PAGES),
            }),
          );
          return;
        }
      }
      publishing.current = { entry, version: previousVersion + 1, initialCatalogVersion };
      await cmd.submit("PublishAutomationVersion", {
        projectId,
        aggregateId: evalId,
        expectedRevision: evalRevision,
        payload: { expected_previous_version: previousVersion },
      });
    } finally {
      publishResolvingRef.current = false;
      setPublishResolving(false);
    }
  }, [
    canPublishDraft,
    catalog,
    catalogLoad,
    cmd,
    evalDraft,
    evalId,
    evalRevision,
    projectId,
    transport,
    t,
  ]);

  const draftPickerOptions = useMemo(() => {
    const merged = new Map<string, KnownAutomationDraft>();
    for (const item of remoteDraftsLoad.items) {
      merged.set(item.draftId, item);
    }
    for (const item of knownDrafts) {
      if (!merged.has(item.draftId)) {
        merged.set(item.draftId, item);
      }
    }
    return Array.from(merged.values(), (item) => {
      const displayName = item.name?.trim() || workflowLabel(item.entryId);
      return {
        value: item.draftId,
        label: t("ui.components.workflows.AutomationDataTools.p0_rev_p1_p2_48acf6", {
          p0: displayName,
          p1: String(item.revision),
          p2: formatEnumLabel(item.state),
        }),
        description: item.entryId,
        keywords: [item.draftId, item.entryId, displayName, workflowLabel(item.entryId)],
      };
    });
  }, [knownDrafts, remoteDraftsLoad.items, t]);

  const selectedDraftHumanLabel = evalDraftEntryId
    ? t("ui.components.workflows.AutomationDataTools.p0_rev_p1_b87ca2", {
        p0: workflowLabel(evalDraftEntryId),
        p1: String(evalRevision),
      })
    : "";

  return (
    <section
      className="space-subcard"
      aria-label={t(
        "ui.components.workflows.AutomationDataTools.automatisations_donnees_csv__e02991",
      )}
    >
      <h3>{t("ui.components.workflows.AutomationDataTools.fichiers_csv_et_evaluation_d68f1c")}</h3>
      <div className="space-form-grid">
        <SmartField
          label={t("ui.components.workflows.AutomationDataTools.version_a_examiner_209d48")}
          className="csv-version-picker"
          {...(selectedVersion
            ? {
                description: t("ui.components.workflows.AutomationDataTools.p0_version_p1_a7f494", {
                  p0: workflowLabel(selectedVersion.id),
                  p1: String(selectedVersion.version),
                }),
              }
            : {})}
          options={catalog
            .filter((item) => item.status !== "draft")
            .map((item) => ({
              value: `${item.id}@${String(item.version)}`,
              label: `${workflowLabel(item.id)} · v${String(item.version)}`,
              description: `Version ${String(item.version)} · ${modeBadge(item.mode).label}`,
              keywords: [item.id, workflowLabel(item.id), `v${String(item.version)}`],
            }))}
          value={catalogVersion}
          loading={catalogLoad.state === "loading"}
          emptyMessage={
            catalogLoad.state === "error"
              ? t("ui.components.workflows.AutomationDataTools.catalogue_indisponible_erreu_fd893f")
              : t("ui.components.workflows.AutomationDataTools.aucune_automatisation_publie_fc7f30")
          }
          clearable
          onValueChange={(value) => {
            setCatalogVersion(value);
            setModeKey("");
            setAutomationVersionId("");
          }}
          testId="automation-data-tools-field-version-a-examiner"
        />
        {catalogLoad.state === "ready" && catalogLoad.truncated ? (
          <p
            className="space-warning-box"
            role="status"
            data-testid="automation-catalog-truncated-warning"
          >
            {t("ui.components.workflows.AutomationDataTools.catalogue_partiel_plus_de_69a8a5")}{" "}
            {String(MAX_CATALOG_PAGES)}{" "}
            {t("ui.components.workflows.AutomationDataTools.pages_d_automatisations_exis_b9afe5")}
            {String(catalog.length)}{" "}
            {t(
              "ui.components.workflows.AutomationDataTools.entrees_chargees_certaines_v_9b1735",
            )}{" "}
          </p>
        ) : null}
        {modes.length > 1 ? (
          <SmartField
            label={t("ui.components.workflows.AutomationDataTools.mode_de_la_version_e14918")}
            options={modes.map((mode) => ({
              value: readString(mode, "automation_mode"),
              label: modeBadge(readString(mode, "automation_mode")).label,
            }))}
            value={selectedMode ? readString(selectedMode, "automation_mode") : ""}
            onValueChange={setModeKey}
            testId="automation-data-tools-field-mode-de-la-version"
          />
        ) : null}
      </div>
      {catalogLoad.state === "error" ? (
        <div
          className="space-error-box space-actions space-mt-2"
          role="alert"
          data-testid="automation-catalog-error"
        >
          <span>
            {t("ui.components.workflows.AutomationDataTools.impossible_de_charger_le_cat_0c6ace")}{" "}
            {catalogLoad.message}
          </span>
          <Button
            className="control-button"
            onPress={() => {
              setCatalogAttempt((n) => n + 1);
            }}
            data-testid="automation-data-tools-btn-reessayer-le-catalogue"
          >
            {t("ui.components.workflows.AutomationDataTools.reessayer_le_catalogue_c4b0ac")}{" "}
          </Button>
        </div>
      ) : null}
      {versionRead.state === "error" ? (
        <p
          className="space-empty-note"
          role="status"
          data-testid="automation-data-tools-alert-impossible-de-lire-la-defini"
        >
          {t(
            "ui.components.workflows.AutomationDataTools.impossible_de_lire_la_defini_8750ef",
          )}{" "}
        </p>
      ) : null}
      {workflowRequest !== null && workflowRead.state === "error" ? (
        <div
          className="space-error-box space-actions space-mt-2"
          role="alert"
          data-testid="workflow-version-error"
        >
          <span>
            {t("ui.components.workflows.AutomationDataTools.impossible_de_lire_la_versio_2899e1")}
            {workflowRead.message}
            {t(
              "ui.components.workflows.AutomationDataTools.la_verification_de_revision__46456e",
            )}{" "}
          </span>
          <Button
            className="control-button"
            onPress={retryWorkflowVersion}
            data-testid="automation-data-tools-btn-relire-la-version-du-workflo"
          >
            {t(
              "ui.components.workflows.AutomationDataTools.relire_la_version_du_workflo_594222",
            )}{" "}
          </Button>
        </div>
      ) : null}
      <details className="ovpt-disclosure q20-tech-details">
        <summary data-testid="automation-data-tools-disclosure-reprendre-une-revision-csv-e">
          {t("ui.components.workflows.AutomationDataTools.reprendre_une_revision_csv_e_46f417")}
        </summary>
        <p>
          {t(
            "ui.components.workflows.AutomationDataTools.relisez_sa_reference_et_son__d104b3",
          )}{" "}
        </p>
        <label className="space-field">
          <span>
            {t("ui.components.workflows.AutomationDataTools.reference_de_revision_csv_en_f111e6")}
          </span>
          <input
            className="control-input mono"
            value={sealedRevisionRef}
            onChange={(event) => {
              setSealedRevisionRef(event.currentTarget.value);
            }}
            data-testid="automation-data-tools-input-item-l1831"
          />
        </label>
        <Button
          className="control-button"
          isDisabled={
            commandBusy ||
            !projectId ||
            !selectedVersion ||
            !sealedRevisionRef.trim() ||
            !workflowDigest
          }
          onPress={() => {
            void restoreSealedRevision();
          }}
          data-testid="automation-data-tools-btn-relecture-de-la-revision"
        >
          {restoreBusy
            ? t("ui.components.workflows.AutomationDataTools.relecture_de_la_revision_ee3a19")
            : t("ui.components.workflows.AutomationDataTools.relire_et_verifier_la_revisi_9fae52")}
        </Button>
        {!projectId || !selectedVersion || !sealedRevisionRef.trim() || !workflowDigest ? (
          <p className="space-muted space-mt-1">
            {!projectId
              ? t("ui.components.workflows.AutomationDataTools.selectionnez_un_projet_actif_07a7e4")
              : !selectedVersion
                ? t(
                    "ui.components.workflows.AutomationDataTools.choisissez_d_abord_une_versi_9e3093",
                  )
                : !sealedRevisionRef.trim()
                  ? t(
                      "ui.components.workflows.AutomationDataTools.renseignez_la_reference_de_l_e6b4e4",
                    )
                  : workflowRead.state === "error"
                    ? t(
                        "ui.components.workflows.AutomationDataTools.la_version_du_workflow_assoc_002903",
                      )
                    : t(
                        "ui.components.workflows.AutomationDataTools.lecture_de_l_empreinte_du_wo_a2377d",
                      )}
          </p>
        ) : null}
        {restoreError ? (
          <p role="alert" data-testid="csv-restore-error">
            {restoreError}
          </p>
        ) : null}
        {restoredReady ? (
          <p role="status" data-testid="csv-restored-revision">
            {readOnlySession
              ? t("ui.components.workflows.AutomationDataTools.revision_enregistree_verifie_5b5e91")
              : t(
                  "ui.components.workflows.AutomationDataTools.revision_enregistree_verifie_d804b4",
                )}
          </p>
        ) : null}
      </details>
      {workflowVersionId && projectId ? (
        <PublishedWorkflowGraph
          key={`${workflowVersionId}-${String(workflowAttempt)}`}
          transport={sharedWorkflowTransport}
          projectId={projectId}
          versionId={workflowVersionId}
          title={t("ui.components.workflows.AutomationDataTools.etapes_de_l_automatisation_faed38")}
        />
      ) : null}

      <div className="space-receipt-card space-mt-3" data-testid="csv-interactive-editor">
        <h4>
          {t("ui.components.workflows.AutomationDataTools.verifier_et_corriger_un_csv_754907")}
        </h4>

        <div className="space-form-grid space-mt-2">
          <label className="space-field">
            <span>
              {t("ui.components.workflows.AutomationDataTools.charger_un_fichier_csv_local_1025bc")}
            </span>
            <UiFileInput
              accept=".csv,text/csv"
              className="control-input"
              onChange={(e) => {
                const file = e.currentTarget.files?.[0];
                if (!file) {
                  return;
                }
                const request = ++localFileRead.current;
                const originProjectId = projectId;
                // AUI-1194 : réinitialise immédiatement l’ancienne révision avant même la fin de lecture locale
                csvRevisionReadSequence.current += 1;
                setCsvRevisionReloadBusy(false);
                setDataRevisionId("");
                setCsvRevisionView(null);
                setCsvRevisionQueryError(null);
                setValidatedData(null);
                setImportedOrigin(null);
                setRestoredData(null);
                setRestoreError(null);
                setLocalFileLoadState({ kind: "reading", fileName: file.name });
                void file
                  .text()
                  .then((text) => {
                    if (
                      request !== localFileRead.current ||
                      activeProjectRef.current !== originProjectId
                    ) {
                      return;
                    }
                    setEditedTable(null);
                    setEditedCsvBytes(null);
                    setCsvContent(text);
                    setCsvPage(0);
                    setLastRemovedRow(null);
                    setSourceBindingId("");
                    setParentDataRevisionId("");
                    setCorrectionProvenance("gui:csv-editor");
                    // AUI-1194 : le nouveau fichier invalide l'ancienne révision active
                    setDataRevisionId("");
                    setCsvRevisionView(null);
                    setValidatedData(null);
                    setImportedOrigin(null);
                    setLocalFileLoadState({ kind: "idle" });
                  })
                  .catch((error: unknown) => {
                    if (
                      request === localFileRead.current &&
                      activeProjectRef.current === originProjectId
                    ) {
                      setLocalFileLoadState({
                        kind: "error",
                        fileName: file.name,
                        message: extractErrorDetails(error).message,
                      });
                    }
                  });
              }}
              data-testid="automation-data-tools-input-item-l1912"
            />
          </label>
          <label className="space-field">
            <span>
              {t("ui.components.workflows.AutomationDataTools.profil_d_analyse_csv_be3319")}
            </span>
            <select
              className="control-input"
              value={csvParserProfile}
              onChange={(e) => {
                const v = e.currentTarget.value;
                if (v === "rfc4180" || v === "csv_semicolon") {
                  if (editedTable !== null) {
                    setCsvContent(serializeCsvTable(editedTable, csvSeparator));
                    setEditedTable(null);
                    setEditedCsvBytes(null);
                  }
                  setLastRemovedRow(null);
                  setCsvParserProfile(v);
                }
              }}
              data-testid="automation-data-tools-select-item-l1968"
            >
              <option value="rfc4180">
                {t("ui.components.workflows.AutomationDataTools.rfc_4180_virgule_f80add")}
              </option>
              <option value="csv_semicolon">
                {t("ui.components.workflows.AutomationDataTools.csv_point_virgule_4a5081")}
              </option>
            </select>
          </label>
          <div className="space-field">
            <label className="space-field">
              <span>
                {t("ui.components.workflows.AutomationDataTools.nombre_maximal_de_lignes_2fb890")}
              </span>
              <input
                type="number"
                min={1}
                max={MAX_CSV_EDITOR_ROWS}
                aria-describedby={maxRowsHintId}
                className="control-input mono"
                value={csvMaxRowsText}
                onChange={(e) => {
                  setCsvMaxRowsText(e.currentTarget.value);
                }}
                data-testid="automation-data-tools-input-item-l1997"
              />
            </label>
            <span id={maxRowsHintId} className="space-muted" data-testid="csv-max-rows-source">
              {!parsedCsvMaxRows.ok
                ? t(
                    "ui.components.workflows.AutomationDataTools.bornes_autorisees_1_a_p0_lig_c2ccbb",
                    { p0: String(MAX_CSV_EDITOR_ROWS) },
                  )
                : maxRowsOverridesSchema
                  ? t(
                      "ui.components.workflows.AutomationDataTools.plafond_applique_p0_lignes_r_f247ba",
                      { p0: String(parsedCsvMaxRows.value), p1: String(schemaMaxRows) },
                    )
                  : csvMaxRowsText.trim()
                    ? t(
                        "ui.components.workflows.AutomationDataTools.plafond_applique_p0_lignes_s_9907bc",
                        { p0: String(parsedCsvMaxRows.value), p1: String(MAX_CSV_EDITOR_ROWS) },
                      )
                    : schemaMaxRows !== null
                      ? t(
                          "ui.components.workflows.AutomationDataTools.plafond_applique_p0_lignes_i_c6dbe9",
                          { p0: String(schemaMaxRows) },
                        )
                      : t(
                          "ui.components.workflows.AutomationDataTools.aucun_plafond_local_borne_du_4ffcaa",
                          { p0: String(MAX_CSV_EDITOR_ROWS) },
                        )}
            </span>
            {maxRowsOverridesSchema ? (
              <Button
                className="control-button space-mt-1"
                onPress={() => {
                  setCsvMaxRowsText("");
                }}
                data-testid="automation-data-tools-btn-utiliser-la-limite-du-schema"
              >
                {t(
                  "ui.components.workflows.AutomationDataTools.utiliser_la_limite_du_schema_b08137",
                )}
                {String(schemaMaxRows)})
              </Button>
            ) : null}
          </div>
        </div>

        {localFileLoadState.kind === "reading" ? (
          <p className="badge space-mt-2" role="status" data-testid="csv-file-reading-status">
            {t("ui.components.workflows.AutomationDataTools.lecture_du_fichier_af2f14")}{" "}
            {localFileLoadState.fileName}{" "}
            {t(
              "ui.components.workflows.AutomationDataTools.en_cours_l_enregistrement_du_3d255b",
            )}{" "}
          </p>
        ) : null}
        {localFileLoadState.kind === "error" ? (
          <div
            className="space-error-box space-actions space-mt-2"
            role="alert"
            data-testid="csv-file-read-error"
          >
            <span>
              {t("ui.components.workflows.AutomationDataTools.echec_de_lecture_de_93cc01")}{" "}
              {localFileLoadState.fileName} » : {localFileLoadState.message}
            </span>
            {hasCsvPayload ? (
              <Button
                className="control-button"
                onPress={() => {
                  setLocalFileLoadState({ kind: "idle" });
                }}
                data-testid="automation-data-tools-btn-conserver-le-contenu-precede"
              >
                {t(
                  "ui.components.workflows.AutomationDataTools.conserver_le_contenu_precede_e543e3",
                )}{" "}
              </Button>
            ) : null}
          </div>
        ) : null}
        {editedTable !== null ? (
          <div className="space-actions space-mt-2" data-testid="csv-raw-text-deferred">
            <span
              className="space-muted"
              role="status"
              data-testid="automation-data-tools-alert-mode-grille-actif-lignes-la"
            >
              {t("ui.components.workflows.AutomationDataTools.mode_grille_actif_240e97")}
              {String(editedTable.rows.length)}{" "}
              {t(
                "ui.components.workflows.AutomationDataTools.lignes_la_synchronisation_en_45f535",
              )}{" "}
            </span>
            <Button
              className="control-button"
              onPress={() => {
                setCsvContent(serializeCsvTable(editedTable, csvSeparator));
                setEditedTable(null);
                setEditedCsvBytes(null);
              }}
              data-testid="automation-data-tools-btn-editer-en-texte-brut"
            >
              {t("ui.components.workflows.AutomationDataTools.editer_en_texte_brut_778823")}{" "}
            </Button>
          </div>
        ) : (
          <label className="space-field space-mt-2">
            <span>
              {t("ui.components.workflows.AutomationDataTools.contenu_csv_a_editer_f30181")}
            </span>
            <textarea
              className="control-input mono"
              rows={4}
              placeholder={"id,qty,currency\narticle-1,2,EUR"}
              value={csvContent.replace(/\r\n?/g, "\n")}
              onChange={(e) => {
                ++localFileRead.current;
                setLocalFileLoadState({ kind: "idle" });
                setEditedTable(null);
                setEditedCsvBytes(null);
                setLastRemovedRow(null);
                setCsvContent(editedCsvCell(csvContent, e.currentTarget.value));
                setCsvPage(0);
              }}
              data-testid="automation-data-tools-input-item-l2109"
            />
          </label>
        )}

        {!hasCsvPayload ? (
          <p
            className="space-empty-note"
            data-testid="automation-data-tools-view-charger-un-fichier-ou-coller"
          >
            {t(
              "ui.components.workflows.AutomationDataTools.charger_un_fichier_ou_coller_cb415f",
            )}{" "}
          </p>
        ) : !parsedCsv.ok ? (
          <div
            className="space-error-box space-mt-2"
            role="alert"
            data-testid="csv-validation-issues"
          >
            <span>
              {t("ui.components.workflows.AutomationDataTools.erreur_de_syntaxe_csv_5d6c7f")}{" "}
              {parsedCsv.error}
            </span>
          </div>
        ) : !parsedCsvSchema.ok ? (
          <div
            className="space-error-box space-stack space-mt-2"
            role="alert"
            data-testid="csv-validation-issues"
          >
            <span>
              {t("ui.components.workflows.AutomationDataTools.schema_csv_invalide_1bf118")}{" "}
              {parsedCsvSchema.error}
            </span>
            <div className="space-actions">
              <Button
                className="control-button"
                onPress={() => {
                  setCsvSchemaJson(JSON.stringify(buildSchemaFromTable(parsedCsv.table), null, 2));
                }}
                data-testid="automation-data-tools-btn-deduire-les-colonnes-du-fich"
              >
                {t(
                  "ui.components.workflows.AutomationDataTools.deduire_les_colonnes_du_fich_97d27a",
                )}{" "}
              </Button>
              <span className="space-muted">
                {t(
                  "ui.components.workflows.AutomationDataTools.remplace_le_schema_actuel_a__f9c67e",
                )}{" "}
              </span>
            </div>
          </div>
        ) : (
          <>
            {csvIssues.length > 0 ? (
              <div
                className="space-error-box space-mt-2"
                role="alert"
                data-testid="csv-validation-issues"
              >
                <div>
                  <strong>
                    {String(csvIssues.length)}{" "}
                    {t(
                      "ui.components.workflows.AutomationDataTools.anomalie_s_csv_detectee_s_b17f2e",
                    )}
                  </strong>
                  <ul className="space-list space-mt-1">
                    {visibleCsvIssues.map((issue, idx) => (
                      <li
                        key={`${String(issue.rowIndex)}-${String(issue.colIndex)}-${String(idx)}`}
                      >
                        {issue.rowIndex >= 0 ? (
                          <>
                            {t("ui.components.workflows.AutomationDataTools.ligne_5f0238")}{" "}
                            {String(issue.rowIndex + 1)}
                            {t("ui.components.workflows.AutomationDataTools.colonne_74474b")}{" "}
                            <code>{issue.columnName}</code> : {issue.reason}
                          </>
                        ) : (
                          <>
                            {t("ui.components.workflows.AutomationDataTools.en_tete_schema_2abb92")}
                            <code>{issue.columnName}</code>) : {issue.reason}
                          </>
                        )}
                      </li>
                    ))}
                  </ul>
                  {csvIssues.length > CSV_ISSUES_PAGE_SIZE ? (
                    <Button
                      className="control-button space-mt-1"
                      onPress={() => {
                        setShowAllCsvIssues((prev) => !prev);
                      }}
                      data-testid="automation-data-tools-btn-reduire-aux-p0-premieres-ano"
                    >
                      {showAllCsvIssues
                        ? t(
                            "ui.components.workflows.AutomationDataTools.reduire_aux_p0_premieres_ano_b090e2",
                            { p0: String(CSV_ISSUES_PAGE_SIZE) },
                          )
                        : t(
                            "ui.components.workflows.AutomationDataTools.afficher_toutes_les_anomalie_200e39",
                            { p0: String(csvIssues.length) },
                          )}
                    </Button>
                  ) : null}
                </div>
              </div>
            ) : (
              <p
                className="badge badge-success space-mt-2"
                role="status"
                data-testid="automation-data-tools-alert-tableau-csv-conforme-ligne-s"
              >
                {t("ui.components.workflows.AutomationDataTools.tableau_csv_conforme_da9577")}
                {String(parsedCsv.table.rows.length)} ligne(s))
              </p>
            )}

            {totalCsvRows > CSV_GRID_PAGE_SIZE ? (
              <div className="csv-grid-pagination space-mt-2" data-testid="csv-grid-pagination">
                <span className="space-muted">
                  {t("ui.components.workflows.AutomationDataTools.pagination_lignes_csv", {
                    p0: String(pageRowStart + 1),
                    p1: String(Math.min(pageRowStart + CSV_GRID_PAGE_SIZE, totalCsvRows)),
                    p2: formatLocalizedNumber(totalCsvRows),
                    p3: String(clampedCsvPage + 1),
                    p4: String(totalCsvPages),
                  })}
                </span>
                <div className="space-actions">
                  <Button
                    className="control-button"
                    isDisabled={clampedCsvPage === 0}
                    onPress={() => {
                      setCsvPage((p) => Math.max(0, p - 1));
                    }}
                    data-testid="automation-data-tools-btn-page-precedente"
                  >
                    {t("ui.components.TimelinePanel.page_precedente_9e15de")}{" "}
                  </Button>
                  <Button
                    className="control-button"
                    isDisabled={clampedCsvPage >= totalCsvPages - 1}
                    onPress={() => {
                      setCsvPage((p) => Math.min(totalCsvPages - 1, p + 1));
                    }}
                    data-testid="automation-data-tools-btn-page-suivante"
                  >
                    {t("ui.components.TimelinePanel.page_suivante_86b1be")}{" "}
                  </Button>
                </div>
              </div>
            ) : null}

            <div className="csv-grid-wrap space-mt-2">
              <table
                className="csv-grid-table"
                aria-label={t(
                  "ui.components.workflows.AutomationDataTools.tableau_interactif_des_ligne_718e8c",
                )}
              >
                <thead>
                  <tr>
                    <th>#</th>
                    {parsedCsv.table.headers.map((header, colIdx) => {
                      const sensitive = whitespaceSensitiveHeaders.has(colIdx);
                      return (
                        <th key={`${header}-${String(colIdx)}`}>
                          <span className="csv-header-literal">
                            {sensitive
                              ? t("ui.components.workflows.AutomationDataTools.p0_e45d26", {
                                  p0: header.replace(/ /g, "·"),
                                })
                              : header}
                          </span>
                          {sensitive ? (
                            <span className="csv-header-col-badge">
                              (col. {String(colIdx + 1)})
                            </span>
                          ) : null}
                        </th>
                      );
                    })}
                    <th>Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {visibleCsvRows.map((row, localIdx) => {
                    const rowIdx = pageRowStart + localIdx;
                    return (
                      <tr key={rowIdx}>
                        <td className="mono">{String(rowIdx + 1)}</td>
                        {parsedCsv.table.headers.map((header, colIdx) => {
                          const value = (row[colIdx] ?? "").replace(/\r\n?/g, "\n");
                          const cellError = csvIssueByCell.get(
                            `${String(rowIdx)}:${String(colIdx)}`,
                          );
                          const sensitive = whitespaceSensitiveHeaders.has(colIdx);
                          const ariaLabel = sensitive
                            ? t(
                                "ui.components.workflows.AutomationDataTools.cellule_l_p0_colonne_p1_p2_ed8dcd",
                                {
                                  p0: String(rowIdx + 1),
                                  p1: String(colIdx + 1),
                                  p2: header.replace(/ /g, "␣"),
                                },
                              )
                            : `Cellule L${String(rowIdx + 1)} ${header}`;
                          return (
                            <td key={`${header}-${String(colIdx)}`}>
                              <textarea
                                rows={value.includes("\n") ? 3 : 1}
                                aria-label={ariaLabel}
                                className={`control-input mono csv-grid-input${
                                  cellError ? " csv-grid-cell-invalid" : ""
                                }`}
                                aria-invalid={cellError ? "true" : undefined}
                                title={cellError}
                                value={value}
                                onChange={(e) => {
                                  updateCsvCell(rowIdx, colIdx, e.currentTarget.value);
                                }}
                                data-testid="automation-data-tools-input-aria-label"
                              />
                            </td>
                          );
                        })}
                        <td>
                          <Button
                            className="control-button"
                            aria-label={t(
                              "ui.components.workflows.AutomationDataTools.retirer_la_ligne_p0_289aeb",
                              { p0: String(rowIdx + 1) },
                            )}
                            onPress={() => {
                              removeCsvRow(rowIdx);
                            }}
                            data-testid="automation-data-tools-btn-retirer"
                          >
                            {t("ui.components.workflows.AutomationDataTools.retirer_54ec24")}{" "}
                          </Button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            {lastRemovedRow ? (
              <div
                className="space-receipt-card space-actions space-mt-2"
                role="status"
                data-testid="csv-row-undo-banner"
              >
                <span>
                  {t("ui.components.workflows.AutomationDataTools.ligne_5f0238")}{" "}
                  {String(lastRemovedRow.rowIndex + 1)}{" "}
                  {t("ui.components.workflows.AutomationDataTools.retiree_7c9e46")}
                </span>
                <Button
                  ref={undoRemoveBtnRef}
                  className="control-button"
                  onPress={undoRemoveCsvRow}
                  data-testid="automation-data-tools-btn-annuler-le-retrait"
                >
                  {t("ui.components.workflows.AutomationDataTools.annuler_le_retrait_76cf24")}{" "}
                </Button>
              </div>
            ) : null}

            <div className="space-actions space-mt-2">
              <Button
                className="control-button"
                onPress={addCsvRow}
                data-testid="automation-data-tools-btn-ajouter-une-ligne-csv"
              >
                {t("ui.components.workflows.AutomationDataTools.ajouter_une_ligne_csv_9b96a0")}{" "}
              </Button>
              <Button
                className="control-button"
                onPress={() => {
                  setCsvSchemaJson(JSON.stringify(buildSchemaFromTable(parsedCsv.table), null, 2));
                }}
                data-testid="automation-data-tools-btn-deduire-les-colonnes-du-fich-2"
              >
                {t(
                  "ui.components.workflows.AutomationDataTools.deduire_les_colonnes_du_fich_97d27a",
                )}{" "}
              </Button>
              <Button
                className="control-button control-button-primary"
                isDisabled={readOnlySession || !canImportInlineCsv || commandBusy}
                onPress={() => {
                  if (!projectId || !canImportInlineCsv) {
                    return;
                  }
                  const serializedCsv = getEffectiveCsvContent();
                  const importPayload: Record<string, unknown> = {
                    source: { kind: "client_upload_inline", csv_utf8: serializedCsv },
                    parser_profile: csvParserProfile,
                  };
                  if (parsedCsvMaxRows.ok && parsedCsvMaxRows.value !== null) {
                    importPayload.max_rows = parsedCsvMaxRows.value;
                  }
                  if (parsedCsvSchema.schema) {
                    const { columns, row_id_column: rowId } = parsedCsvSchema.schema;
                    importPayload.schema_ref = JSON.stringify(
                      rowId ? { columns, row_id_column: rowId } : { columns },
                    );
                  }
                  if (sourceBindingId.trim()) {
                    importPayload.source_binding_id = sourceBindingId.trim();
                  }
                  if (parentDataRevisionId.trim()) {
                    importPayload.parent_data_revision_ref = parentDataRevisionId.trim();
                  }
                  if (correctionProvenance.trim()) {
                    importPayload.correction_provenance_ref = correctionProvenance.trim();
                  }
                  const aggregateId = newUuid();
                  const serializedBytes = new TextEncoder().encode(
                    JSON.stringify({
                      command_id: newUuid(),
                      project_id: projectId,
                      aggregate_id: aggregateId,
                      expected_revision: 0,
                      payload: importPayload,
                    }),
                  ).length;
                  if (serializedBytes > 1_048_576) {
                    setCsvRevisionQueryError(
                      t(
                        "ui.components.workflows.AutomationDataTools.charge_import_trop_volumineuse",
                        {
                          p0: "1048576",
                        },
                      ),
                    );
                    return;
                  }
                  setCsvRevisionQueryError(null);
                  setRestoredData(null);
                  setRestoreBusy(false);
                  ++restoreSequence.current;
                  inlineImport.current = true;
                  importingOrigin.current = { kind: "inline", snapshot: editorSnapshot };
                  void cmd.submit("ImportAutomationData", {
                    projectId,
                    aggregateId,
                    expectedRevision: 0,
                    payload: importPayload,
                  });
                }}
                data-testid="automation-data-tools-btn-enregistrer-revision-csv-cor"
              >
                {t(
                  "ui.components.workflows.AutomationDataTools.enregistrer_revision_csv_cor_a6b9ed",
                )}{" "}
              </Button>
            </div>
          </>
        )}

        <details className="q20-tech-details space-mt-2">
          <summary data-testid="automation-data-tools-disclosure-options-avancees-schema-liai">
            {t("ui.components.workflows.AutomationDataTools.options_avancees_schema_liai_3df894")}
          </summary>
          <div className="space-form-grid space-mt-2">
            <label className="space-field">
              <span>
                {t("ui.components.workflows.AutomationDataTools.provenance_de_correction_0bf087")}
              </span>
              <input
                className="control-input mono"
                value={correctionProvenance}
                onChange={(e) => {
                  setCorrectionProvenance(e.currentTarget.value);
                }}
                data-testid="automation-data-tools-input-item-l2455"
              />
            </label>
            <label className="space-field">
              <span>
                {t(
                  "ui.components.workflows.AutomationDataTools.schema_json_des_colonnes_sch_b9cb10",
                )}
              </span>
              <textarea
                className="control-input mono"
                rows={4}
                value={csvSchemaJson}
                onChange={(e) => {
                  setCsvSchemaJson(e.currentTarget.value);
                }}
                data-testid="automation-data-tools-input-item-l2469"
              />
            </label>
            <label className="space-field">
              <span>
                {t(
                  "ui.components.workflows.AutomationDataTools.liaison_source_source_bindin_302da0",
                )}
              </span>
              <input
                className="control-input mono"
                value={sourceBindingId}
                onChange={(e) => {
                  setSourceBindingId(e.currentTarget.value);
                }}
                data-testid="automation-data-tools-input-item-l2484"
              />
            </label>
            <label className="space-field">
              <span>
                {t(
                  "ui.components.workflows.AutomationDataTools.revision_parente_parent_data_10f02e",
                )}
              </span>
              <input
                className="control-input mono"
                value={parentDataRevisionId}
                onChange={(e) => {
                  setParentDataRevisionId(e.currentTarget.value);
                }}
                data-testid="automation-data-tools-input-item-l2498"
              />
            </label>
            <label className="space-field">
              <span>
                {t(
                  "ui.components.workflows.AutomationDataTools.revision_de_donnees_active_d_12f832",
                )}
              </span>
              <input
                className="control-input mono"
                value={dataRevisionId}
                onChange={(e) => {
                  const nextId = e.currentTarget.value;
                  ++csvRevisionReadSequence.current;
                  setCsvRevisionReloadBusy(false);
                  setDataRevisionId(nextId);
                  setImportedOrigin(null);
                  setValidatedData(null);
                  setCsvRevisionQueryError(null);
                  if (csvRevisionView && csvRevisionView.dataRevisionId !== nextId.trim()) {
                    setCsvRevisionView(null);
                  }
                }}
                data-testid="automation-data-tools-input-item-l2512"
              />
            </label>
          </div>
        </details>

        {csvRevisionQueryError ? (
          <p
            className="badge badge-danger space-mt-2"
            role="alert"
            data-testid="automation-data-tools-alert-lecture-revision-csv-impossi"
          >
            {t("ui.components.workflows.AutomationDataTools.lecture_revision_csv_impossi_d961ea")}{" "}
            {csvRevisionQueryError}
          </p>
        ) : null}
        {projectId && dataRevisionId.trim().length > 0 && visibleCsvRevisionView === null ? (
          <div
            className="space-warning-box space-actions space-mt-2"
            role="status"
            data-testid="csv-revision-stale-notice"
          >
            <span>
              {t("ui.components.workflows.AutomationDataTools.revision_active_modifiee_5ebc98")}
              <code>{dataRevisionId.trim()}</code>
              {t(
                "ui.components.workflows.AutomationDataTools.son_resume_n_est_pas_encore__23c6af",
              )}{" "}
            </span>
            <Button
              className="control-button"
              data-testid="csv-revision-reload-button"
              isPending={csvRevisionReloadBusy}
              isDisabled={csvRevisionReloadBusy}
              onPress={() => {
                void reloadActiveCsvRevision(dataRevisionId);
              }}
            >
              {t("ui.components.workflows.AutomationDataTools.relire_cette_revision_dd3546")}{" "}
            </Button>
          </div>
        ) : null}
        {visibleCsvRevisionView ? (
          <div
            className="space-receipt-card space-mt-2"
            role="status"
            data-testid="csv-revision-summary"
          >
            <strong>
              {t("ui.components.workflows.AutomationDataTools.revision_de_donnees_enregist_cb7255")}
            </strong>{" "}
            <p className="space-mt-2">
              {String(visibleCsvRevisionView.rowCount)}{" "}
              {visibleCsvRevisionView.rowCount === 1
                ? t("ui.components.workflows.AutomationDataTools.ligne_enregistree_b1cac5")
                : t("ui.components.workflows.AutomationDataTools.lignes_enregistrees_b8abe5")}
            </p>
            <details className="ovpt-disclosure q20-tech-details">
              <summary data-testid="automation-data-tools-disclosure-details-de-la-revision">
                {t("ui.components.workflows.AutomationDataTools.details_de_la_revision_c52638")}
              </summary>
              <label className="space-field">
                <span>
                  {t(
                    "ui.components.workflows.AutomationDataTools.reference_de_la_revision_csv_8aae7c",
                  )}
                </span>
                <input
                  className="control-input mono"
                  value={visibleCsvRevisionView.dataRevisionId}
                  readOnly
                  onFocus={(event) => {
                    event.currentTarget.select();
                  }}
                  data-testid="automation-data-tools-input-item-l2588"
                />
              </label>
              <div className="mono space-muted">
                {t("ui.components.VersionBadge.revision_d6cbfa")}{" "}
                {visibleCsvRevisionView.dataRevisionId}{" "}
                {t("ui.components.workflows.AutomationDataTools.liaison_5f6107")}
                {visibleCsvRevisionView.sourceBindingId}
                {visibleCsvRevisionView.parentDataRevisionId
                  ? ` · parent=${visibleCsvRevisionView.parentDataRevisionId}`
                  : ""}
                {visibleCsvRevisionView.correctionProvenanceRef
                  ? ` · provenance=${visibleCsvRevisionView.correctionProvenanceRef}`
                  : ""}
                {visibleCsvRevisionView.validationReportId
                  ? ` · rapport=${visibleCsvRevisionView.validationReportId}`
                  : ""}
              </div>
            </details>
          </div>
        ) : null}
      </div>

      <div className="space-form-grid space-mt-3">
        <SmartField
          label={t("ui.components.workflows.AutomationDataTools.fichier_csv_du_projet_95aab6")}
          options={[...new Set([...projectPaths, ...knownPaths])].map((path) => ({
            value: path,
            label: path,
          }))}
          allowCustomValue
          clearable
          value={csvPath}
          onValueChange={setCsvPath}
          placeholder="data/ventes.csv"
          description={t(
            "ui.components.workflows.AutomationDataTools.chemin_du_fichier_dans_le_pr_0b5709",
          )}
          testId="automation-data-tools-field-fichier-csv-du-projet"
        />
        <label className="space-field">
          <span>{t("ui.components.workflows.AutomationDataTools.cible_d_evaluation_d8a468")}</span>
          {/* ovpt-front-guard-allow: GUARD-RAW-HTML pre-existing evaluation target select targeted by AutomationDataTools tests */}
          <select
            className="control-input"
            value={evalTarget}
            onChange={(e) => {
              const v = e.currentTarget.value;
              if (v === "fixture" || v === "test_service" || v === "live") {
                setEvalTarget(v);
                setConfirmedRealTargetKey(null);
                setEvaluationQueryError(null);
              }
            }}
            data-testid="automation-data-tools-select-item-l2635"
          >
            <option value="fixture">
              {t("ui.components.workflows.AutomationDataTools.simulation_sans_effet_donnee_1e49b0")}
            </option>
            <option value="test_service">
              {t("ui.components.workflows.AutomationDataTools.service_de_test_effets_de_te_2a4cee")}
            </option>
            <option value="live">
              {t("ui.components.workflows.AutomationDataTools.cible_reelle_effets_externes_a243e9")}
            </option>
          </select>
        </label>
      </div>
      {projectFilePathChanged ? (
        <p
          className="badge badge-attention space-mt-2"
          role="status"
          data-testid="automation-data-tools-alert-le-chemin-affiche-differe-du"
        >
          {t("ui.components.workflows.AutomationDataTools.le_chemin_affiche_differe_du_1c7366")}{" "}
          {importedOrigin.path}{" "}
          {t(
            "ui.components.workflows.AutomationDataTools.importez_et_validez_le_nouve_45be28",
          )}{" "}
        </p>
      ) : null}
      {inlineEditsUnsavedSinceImport ? (
        <p
          className="badge badge-attention space-mt-2"
          role="status"
          data-testid="automation-data-tools-alert-le-tableau-csv-a-ete-modifie"
        >
          {t(
            "ui.components.workflows.AutomationDataTools.le_tableau_csv_a_ete_modifie_af61e3",
          )}{" "}
        </p>
      ) : null}

      {evalId ? (
        <p className="space-muted">
          {t("ui.components.workflows.AutomationDataTools.brouillon_selectionne_e6c8d9")}{" "}
          {selectedDraftHumanLabel} ({formatEnumLabel(evalDraftState)})
          {dataRevisionId.trim()
            ? t("ui.components.workflows.AutomationDataTools.revision_csv_associee_faa523")
            : ""}
        </p>
      ) : (
        <p className="space-muted">
          {t(
            "ui.components.workflows.AutomationDataTools.pour_evaluer_choisissez_d_ab_87f9a4",
          )}{" "}
        </p>
      )}
      {/* AUI-4576 & AUI-4580 : distinguer cible proposée vs confirmée et désactiver l’accord en lecture seule */}
      {isRealEvalTarget && canEvaluateDraft ? (
        <div
          className="space-warning-box space-mt-2"
          role="alert"
          data-testid="real-target-eval-warning"
        >
          <span>
            {t("ui.components.workflows.AutomationDataTools.attention_la_cible_2d4dfc")}{" "}
            {evalTargetFrenchLabel(evalTarget)}{" "}
            {t("ui.components.workflows.AutomationDataTools.peut_executer_de_veritables__5b0b05")}{" "}
            {confirmRealTarget
              ? t("ui.components.workflows.AutomationDataTools.cible_confirmee_pour_cette_t_175223")
              : t(
                  "ui.components.workflows.AutomationDataTools.cible_proposee_confirmation__b665ca",
                )}
            {selectedDraftHumanLabel}
            {dataRevisionId.trim()
              ? t("ui.components.workflows.AutomationDataTools.avec_la_revision_csv_active_ae8e9a")
              : t("ui.components.workflows.AutomationDataTools.sans_revision_csv_fefba5")}
            .
          </span>
          {readOnlySession ? (
            <p className="space-muted space-mt-1" data-testid="real-target-readonly-note">
              {t(
                "ui.components.workflows.AutomationDataTools.session_en_lecture_seule_la__bd73b2",
              )}{" "}
            </p>
          ) : (
            <label className="space-checkbox">
              <input
                type="checkbox"
                checked={confirmRealTarget}
                onChange={(e) => {
                  setConfirmedRealTargetKey(e.currentTarget.checked ? evalConfirmationKey : null);
                }}
                data-testid="automation-data-tools-toggle-item-l2720"
              />
              <span>
                {t(
                  "ui.components.workflows.AutomationDataTools.confirmer_l_evaluation_sur_c_ca539c",
                )}
              </span>
            </label>
          )}
        </div>
      ) : null}

      <div className="space-actions space-mt-3">
        <Button
          className="control-button"
          isDisabled={readOnlySession || !projectId || !csvPath.trim() || commandBusy}
          aria-description={
            readOnlySession
              ? "Indisponible en session lecture seule"
              : !projectId
                ? "Sélectionnez un projet actif"
                : !csvPath.trim()
                  ? "Renseignez un chemin de fichier CSV"
                  : undefined
          }
          onPress={() => {
            if (!projectId) {
              return;
            }
            const trimmedPath = csvPath.trim();
            setRestoredData(null);
            setRestoreBusy(false);
            ++restoreSequence.current;
            inlineImport.current = false;
            importingOrigin.current = {
              kind: "project_file",
              path: trimmedPath,
              snapshot: editorSnapshot,
            };
            void cmd.submit("ImportAutomationData", {
              projectId,
              aggregateId: newUuid(),
              expectedRevision: 0,
              payload: { source: { kind: "project_file", path: trimmedPath } },
            });
          }}
          data-testid="automation-data-tools-btn-importer-donnees-csv"
        >
          {t("ui.components.workflows.AutomationDataTools.importer_donnees_csv_560606")}{" "}
        </Button>
        <Button
          className="control-button"
          isDisabled={readOnlySession || !canValidateCsvRevision || commandBusy}
          onPress={() => {
            const targetVer = targetVersionId;
            if (!projectId || !dataRevisionId.trim() || !targetVer || !canValidateCsvRevision) {
              return;
            }
            setRestoredData(null);
            setRestoreBusy(false);
            ++restoreSequence.current;
            validating.current = {
              revision: dataRevisionId,
              version: targetVersionId,
              mode: targetMode,
            };
            void cmd.submit("ValidateAutomationData", {
              projectId,
              aggregateId: newUuid(),
              expectedRevision: 0,
              payload: {
                data_revision_id: dataRevisionId.trim(),
                automation_version_id: targetVer,
                automation_mode: targetMode,
              },
            });
          }}
          data-testid="automation-data-tools-btn-valider-donnees-csv"
        >
          {t("ui.components.workflows.AutomationDataTools.valider_donnees_csv_29b71e")}{" "}
        </Button>
        <Button
          className="control-button"
          isDisabled={
            readOnlySession ||
            !projectId ||
            !canEvaluateDraft ||
            commandBusy ||
            (isRealEvalTarget && !confirmRealTarget)
          }
          onPress={() => {
            if (!projectId || !canEvaluateDraft) return;
            const confirmedNow = isRealEvalTarget ? confirmRealTarget : false;
            ++evaluationReadSequence.current;
            setEvaluationView(null);
            setEvaluationContext(null);
            setEvaluationQueryError(null);
            setPassedEvaluationProof(null);
            pendingEvalContextRef.current = {
              projectId,
              draftId: evalId,
              draftLabel: selectedDraftHumanLabel,
              draftRevision: evalRevision,
              dataRevisionId: dataRevisionId.trim() || null,
              target: evalTarget,
            };
            // AUI-1139 : invalide la confirmation dès la tentative d'évaluation
            setConfirmedRealTargetKey(null);
            void cmd.submit("EvaluateAutomationDraft", {
              projectId,
              aggregateId: evalId,
              expectedRevision: evalRevision,
              payload: {
                ...(dataRevisionId.trim() ? { data_revision_id: dataRevisionId.trim() } : {}),
                target: evalTarget,
                dry_run: !isRealEvalTarget,
                explicit_real_target_confirmed: confirmedNow,
              },
            });
          }}
          data-testid="automation-data-tools-btn-lancer-l-evaluation-sur-cibl"
        >
          {isRealEvalTarget
            ? t("ui.components.workflows.AutomationDataTools.lancer_l_evaluation_sur_cibl_917f39")
            : t("ui.components.workflows.AutomationDataTools.lancer_la_simulation_sans_ef_63a7a5")}
        </Button>
      </div>
      {readOnlySession ||
      !projectId ||
      !canEvaluateDraft ||
      (isRealEvalTarget && !confirmRealTarget) ||
      !csvPath.trim() ||
      !canValidateCsvRevision ? (
        <p className="space-muted space-mt-1">
          {readOnlySession
            ? t("ui.components.workflows.AutomationDataTools.import_validation_et_evaluat_80eb66")
            : !projectId
              ? t("ui.components.workflows.AutomationDataTools.selectionnez_un_projet_actif_c6bde9")
              : !canEvaluateDraft
                ? isDraftTerminal
                  ? t(
                      "ui.components.workflows.AutomationDataTools.le_brouillon_selectionne_est_f2cfa1",
                    )
                  : t(
                      "ui.components.workflows.AutomationDataTools.selectionnez_d_abord_un_brou_4a736e",
                    )
                : isRealEvalTarget && !confirmRealTarget
                  ? t(
                      "ui.components.workflows.AutomationDataTools.cochez_la_confirmation_expli_f1f0a7",
                    )
                  : !csvPath.trim()
                    ? t(
                        "ui.components.workflows.AutomationDataTools.renseignez_un_chemin_de_fich_5515f7",
                      )
                    : inlineEditsUnsavedSinceImport
                      ? t(
                          "ui.components.workflows.AutomationDataTools.enregistrez_vos_dernieres_co_cd69e9",
                        )
                      : t(
                          "ui.components.workflows.AutomationDataTools.importez_une_revision_csv_et_87362f",
                        )}
        </p>
      ) : null}

      {runSource && projectId ? (
        <WorkflowRunCreateForm
          key={`${runSource.id}/${runSource.dataRevisionRef}`}
          transport={transport}
          projectId={projectId}
          automationSource={runSource}
          onConfirmed={() => {
            setConsultedRun(null);
          }}
          onConsult={setConsultedRun}
        />
      ) : null}
      {consultedRun && projectId ? (
        <WorkflowRunViewer
          transport={transport}
          projectId={projectId}
          runId={consultedRun}
          daemonReady
        />
      ) : null}
      <details className="ovpt-disclosure q20-tech-details">
        <summary data-testid="automation-data-tools-disclosure-brouillon-publication-et-ref">
          {t("ui.components.workflows.AutomationDataTools.brouillon_publication_et_ref_963d5b")}
        </summary>
        <p>
          {t(
            "ui.components.workflows.AutomationDataTools.la_reference_de_decouverte_e_4e0828",
          )}{" "}
        </p>
        <label className="space-field">
          {t("ui.components.workflows.AutomationDataTools.reference_de_decouverte_facu_33321a")}{" "}
          <input
            className="control-input"
            value={discoveryReceipt}
            onChange={(event) => {
              setDiscoveryReceipt(event.currentTarget.value);
            }}
            data-testid="automation-data-tools-input-reference-de-decouverte-facu"
          />
        </label>
        {evalDraft ? (
          <div className="space-receipt-card space-mt-2" data-testid="draft-discovery-status">
            <p>
              {t("ui.components.workflows.AutomationDataTools.etat_du_brouillon_173555")}{" "}
              <strong>{formatEnumLabel(evalDraftState)}</strong>{" "}
              {t("ui.components.workflows.AutomationDataTools.recu_de_decouverte_012c62")}{" "}
              <strong>
                {evalDraftDiscoveryReceipt
                  ? t("ui.components.workflows.AutomationDataTools.present_p0_c84709", {
                      p0: evalDraftDiscoveryReceipt,
                    })
                  : "absent — requis pour publier"}
              </strong>
              {" · "}
              {t("ui.components.workflows.AutomationDataTools.validation_fd75eb")}{" "}
              <strong>
                {evalDraftValidationValid
                  ? "valide"
                  : evalDraftValidationReportId
                    ? "non valide"
                    : t("ui.components.workflows.AutomationDataTools.a_lancer_975bd2")}
              </strong>
              {" · "}
              {t("ui.components.workflows.AutomationDataTools.evaluation_a55070")}{" "}
              <strong>
                {hasPassedEvaluation
                  ? t("ui.components.workflows.AutomationDataTools.reussie_b0b868")
                  : t("ui.components.workflows.AutomationDataTools.non_confirmee_7d8cf9")}
              </strong>
            </p>
            {!evalDraftDiscoveryReceipt && !isDraftTerminal ? (
              <div className="space-actions space-mt-1">
                <Button
                  className="control-button"
                  isDisabled={!canCreateDraftCommon || !discoveryReceipt.trim()}
                  onPress={() => {
                    submitCreateDraft(evalDraftEntryId, discoveryReceipt.trim());
                  }}
                  data-testid="automation-data-tools-btn-creer-un-brouillon-avec-ce-r"
                >
                  {t(
                    "ui.components.workflows.AutomationDataTools.creer_un_brouillon_avec_ce_r_7c414d",
                  )}{" "}
                </Button>
                {partialReconcileSources ? (
                  <span
                    className="space-muted"
                    role="status"
                    data-testid="receipt-create-partial-reconcile-note"
                  >
                    {t(
                      "ui.components.workflows.AutomationDataTools.renseignez_les_deux_sources__f8ee42",
                    )}{" "}
                  </span>
                ) : !discoveryReceipt.trim() ? (
                  <span className="space-muted">
                    {t(
                      "ui.components.workflows.AutomationDataTools.renseignez_la_reference_de_d_bf5d41",
                    )}{" "}
                  </span>
                ) : null}
              </div>
            ) : null}
          </div>
        ) : null}
        {template === "template.reconcile-csv" ? (
          <div className="space-form-grid">
            <label className="space-field">
              {t("ui.components.workflows.AutomationDataTools.source_csv_gauche_d084c5")}{" "}
              <input
                className="control-input"
                value={leftSource}
                onChange={(event) => {
                  setLeftSource(event.currentTarget.value);
                }}
                placeholder="ventes.csv"
                data-testid="automation-data-tools-input-source-csv-gauche"
              />
            </label>
            <label className="space-field">
              {t("ui.components.workflows.AutomationDataTools.source_csv_droite_89482b")}{" "}
              <input
                className="control-input"
                value={rightSource}
                onChange={(event) => {
                  setRightSource(event.currentTarget.value);
                }}
                placeholder="factures.csv"
                data-testid="automation-data-tools-input-source-csv-droite"
              />
            </label>
            <label className="space-field">
              {t("ui.components.workflows.AutomationDataTools.colonne_de_rapprochement_3b861a")}{" "}
              <input
                className="control-input"
                value={joinKey}
                onChange={(event) => {
                  setJoinKey(event.currentTarget.value);
                }}
                data-testid="automation-data-tools-input-colonne-de-rapprochement"
              />
            </label>
            <label className="space-field">
              {t("ui.components.workflows.AutomationDataTools.colonnes_a_comparer_d5542f")}{" "}
              <input
                className="control-input"
                value={compareColumns}
                onChange={(event) => {
                  setCompareColumns(event.currentTarget.value);
                }}
                data-testid="automation-data-tools-input-colonnes-a-comparer"
              />
            </label>
          </div>
        ) : null}
        {partialReconcileSources ? (
          <p
            className="space-error-box space-mt-2"
            role="alert"
            data-testid="reconcile-sources-warning"
          >
            {t(
              "ui.components.workflows.AutomationDataTools.renseignez_les_deux_sources__0072fa",
            )}{" "}
          </p>
        ) : template === "template.reconcile-csv" && hasLeftReconcile && hasRightReconcile ? (
          <p className="space-muted space-mt-1">
            {t("ui.components.workflows.AutomationDataTools.parametres_retenus_gauche_ec8aa9")}
            <code>{leftSource.trim()}</code>{" "}
            {t("ui.components.workflows.AutomationDataTools.droite_20054c")}{" "}
            <code>{rightSource.trim()}</code>{" "}
            {t("ui.components.workflows.AutomationDataTools.cle_a86eb2")}
            <code>{joinKey}</code>{" "}
            {t("ui.components.workflows.AutomationDataTools.colonnes_c43d92")}{" "}
            <code>{compareColumns}</code>
          </p>
        ) : null}
        <div className="space-form-grid">
          <SmartField
            label={t("ui.components.workflows.AutomationDataTools.identifiant_du_brouillon_e2083a")}
            value={automationEntryId}
            options={Array.from(new Set(catalog.map((item) => item.id)), (id) => ({
              value: id,
              label: workflowLabel(id),
              keywords: [id],
            }))}
            onValueChange={setAutomationEntryId}
            allowCustomValue
            placeholder="auto.rapprochement"
            testId="automation-data-tools-field-identifiant-du-brouillon"
          />
          <SmartField
            label={t(
              "ui.components.workflows.AutomationDataTools.brouillon_a_evaluer_ou_publi_70d592",
            )}
            options={draftPickerOptions}
            value={automationDraftRef}
            loading={remoteDraftsLoad.state === "loading"}
            onInputChange={setDraftSearchQuery}
            onValueChange={setAutomationDraftRef}
            clearable
            emptyMessage={
              remoteDraftsLoad.state === "error"
                ? t(
                    "ui.components.workflows.AutomationDataTools.impossible_de_lire_les_broui_a27591",
                  )
                : t(
                    "ui.components.workflows.AutomationDataTools.aucun_brouillon_trouve_dans__018ef9",
                  )
            }
            placeholder={t(
              "ui.components.workflows.AutomationDataTools.rechercher_un_brouillon_par__66f0ad",
            )}
            testId="automation-data-tools-field-brouillon-a-evaluer-ou-publi"
          />
          {remoteDraftsLoad.state === "ready" && remoteDraftsLoad.nextCursor !== null ? (
            <p
              className="space-warning-box"
              role="status"
              data-testid="automation-drafts-partial-notice"
            >
              {t("ui.components.workflows.AutomationDataTools.brouillons_liste_partielle")}
            </p>
          ) : null}
          <details
            className="ovpt-disclosure space-field"
            data-testid="automation-draft-uuid-details"
          >
            <summary data-testid="automation-data-tools-disclosure-saisir-un-identifiant-techni">
              {t("ui.components.workflows.AutomationDataTools.saisir_un_identifiant_techni_682ac8")}
            </summary>
            <label className="space-field space-mt-1">
              <span>
                {t(
                  "ui.components.workflows.AutomationDataTools.identifiant_uuid_du_brouillo_01623a",
                )}
              </span>
              <input
                className="control-input mono"
                placeholder="xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx"
                value={automationDraftRef}
                onChange={(event) => {
                  setAutomationDraftRef(event.currentTarget.value);
                }}
                data-testid="automation-data-tools-input-item-l3101"
              />
            </label>
          </details>
          {publishVersionWarning ? (
            <p className="space-warning-box" role="alert" data-testid="publish-version-warning">
              {publishVersionWarning}
            </p>
          ) : null}
          {draftRead.state === "error" && draftRequest ? (
            <p
              className="space-muted"
              role="status"
              data-testid="automation-data-tools-alert-brouillon-indisponible-dans"
            >
              {t(
                "ui.components.workflows.AutomationDataTools.brouillon_indisponible_dans__d83ee5",
              )}{" "}
            </p>
          ) : null}
          <div className="space-field">
            <label htmlFor={stepIdInputId}>
              {t("ui.components.workflows.AutomationDataTools.identifiant_de_l_etape_a_acc_2c94c6")}
            </label>
            <input
              id={stepIdInputId}
              className="control-input mono"
              placeholder={t(
                "ui.components.workflows.AutomationDataTools.xxxxxxxx_xxxx_xxxx_xxxx_xxxx_ae7641",
              )}
              aria-describedby={stepIdHintId}
              aria-invalid={stepIdInvalid ? "true" : undefined}
              value={stepId}
              onChange={(event) => {
                setStepId(event.currentTarget.value);
              }}
              data-testid="automation-data-tools-input-format-uuid-requis-ex-550e84"
            />
            {stepIdInvalid ? (
              <span
                id={stepIdHintId}
                className="space-error-box"
                role="alert"
                data-testid="step-id-format-hint"
              >
                {t(
                  "ui.components.workflows.AutomationDataTools.format_uuid_requis_ex_550e84_6980b3",
                )}{" "}
              </span>
            ) : (
              <span id={stepIdHintId} className="space-muted" data-testid="step-id-format-hint">
                {t(
                  "ui.components.workflows.AutomationDataTools.format_attendu_identifiant_u_114b0a",
                )}{" "}
              </span>
            )}
          </div>
          <div className="space-field">
            <label htmlFor={stepRevInputId}>
              {t("ui.components.workflows.AutomationDataTools.revision_de_l_etape_1fc7b3")}
            </label>
            <input
              id={stepRevInputId}
              type="number"
              min={1}
              placeholder={t("ui.components.workflows.AutomationDataTools.entier_1_29c6fa")}
              aria-describedby={stepRevInvalid ? stepRevHintId : undefined}
              aria-invalid={stepRevInvalid ? "true" : undefined}
              className="control-input"
              value={stepRevision}
              onChange={(event) => {
                setStepRevision(event.currentTarget.value);
              }}
              data-testid="automation-data-tools-input-la-revision-de-l-etape-doit"
            />
            {stepRevInvalid ? (
              <span
                id={stepRevHintId}
                className="space-error-box"
                role="alert"
                data-testid="step-revision-format-hint"
              >
                {t(
                  "ui.components.workflows.AutomationDataTools.la_revision_de_l_etape_doit__9171f0",
                )}{" "}
              </span>
            ) : null}
          </div>
          <label className="space-field">
            <span>
              {t("ui.components.workflows.AutomationDataTools.identifiant_technique_de_la__0fbcbf")}
            </span>
            <input
              className="control-input mono"
              value={automationVersionId}
              onChange={(event) => {
                setAutomationVersionId(event.currentTarget.value);
              }}
              data-testid="automation-data-tools-input-item-l3193"
            />
          </label>
        </div>
        <div className="space-actions space-mt-3">
          <Button
            className="control-button"
            isDisabled={!canCreateDraftCommon || !automationEntryId.trim()}
            onPress={() => {
              submitCreateDraft();
            }}
            data-testid="automation-data-tools-btn-creer-brouillon-d-automatisa"
          >
            {t(
              "ui.components.workflows.AutomationDataTools.creer_brouillon_d_automatisa_61fec9",
            )}{" "}
          </Button>
          <Button
            className="control-button"
            isDisabled={readOnlySession || !projectId || !canEvaluateDraft || commandBusy}
            onPress={() => {
              if (projectId && canEvaluateDraft)
                void cmd.submit("ValidateAutomationDraft", {
                  projectId,
                  aggregateId: evalId,
                  expectedRevision: evalRevision,
                  payload: {},
                });
            }}
            data-testid="automation-data-tools-btn-valider-le-brouillon-d-autom"
          >
            {t(
              "ui.components.workflows.AutomationDataTools.valider_le_brouillon_d_autom_a34beb",
            )}{" "}
          </Button>
          <Button
            className="control-button"
            isDisabled={!canPublishDraft || commandBusy}
            onPress={() => {
              void handlePublishVersion();
            }}
            data-testid="automation-data-tools-btn-publier-la-version"
          >
            {t("ui.components.workflows.AutomationDataTools.publier_la_version_a9d3ed")}{" "}
          </Button>
          <Button
            className="control-button"
            isDisabled={readOnlySession || !projectId || !hasStep || commandBusy}
            onPress={() => {
              if (!projectId || !hasStep) return;
              void cmd.submit("AcceptStep", {
                projectId,
                aggregateId: stepIdTrimmed,
                expectedRevision: stepRev,
                payload: { reason: "AUTOMATION_HUMAN_STEP_REQUIRED résolu par l'utilisateur" },
              });
            }}
            data-testid="automation-data-tools-btn-reprendre-apres-etape-humain"
          >
            {t(
              "ui.components.workflows.AutomationDataTools.reprendre_apres_etape_humain_66e750",
            )}{" "}
          </Button>
        </div>
        {!readOnlySession &&
        evalDraft &&
        !isDraftTerminal &&
        publishMissingPrerequisites.length > 0 ? (
          <p className="space-muted space-mt-1" data-testid="publish-prerequisites-hint">
            {t("ui.components.workflows.AutomationDataTools.prerequis_manquants_avant_pu_eb7972")}{" "}
            {publishMissingPrerequisites.join(", ")}.
          </p>
        ) : null}
        {!readOnlySession && projectId && !hasStep ? (
          <p className="space-muted space-mt-1" data-testid="accept-step-requirements-hint">
            {stepIdInvalid && stepRevInvalid
              ? t("ui.components.workflows.AutomationDataTools.reprise_bloquee_l_identifian_79d371")
              : stepIdInvalid
                ? t(
                    "ui.components.workflows.AutomationDataTools.reprise_bloquee_l_identifian_641a49",
                  )
                : stepRevInvalid
                  ? t(
                      "ui.components.workflows.AutomationDataTools.reprise_bloquee_la_revision__a03666",
                    )
                  : !stepIdTrimmed
                    ? t(
                        "ui.components.workflows.AutomationDataTools.pour_reprendre_apres_etape_h_9371c4",
                      )
                    : t(
                        "ui.components.workflows.AutomationDataTools.pour_reprendre_apres_etape_h_0f6566",
                      )}
          </p>
        ) : null}
      </details>

      {evaluationQueryError ? (
        <p
          className="badge badge-danger space-mt-2"
          role="alert"
          data-testid="automation-data-tools-alert-lecture-evaluation-impossibl"
        >
          {t("ui.components.workflows.AutomationDataTools.lecture_evaluation_impossibl_6696c6")}{" "}
          {evaluationQueryError}
        </p>
      ) : null}
      {evaluationView ? (
        <div
          className="space-receipt-card space-mt-2"
          role={evaluationView.state === "failed" ? "alert" : "status"}
          data-testid="automation-evaluation-summary"
        >
          <div className="space-actions">
            <strong>
              {evaluationView.targetCategory === "fixture"
                ? t("ui.components.workflows.AutomationDataTools.simulation_sans_effet_d43f57")
                : t(
                    "ui.components.workflows.AutomationDataTools.evaluation_sur_p0_effets_ree_60a7a1",
                    { p0: evalTargetFrenchLabel(evaluationView.targetCategory) },
                  )}{" "}
              : {formatEnumLabel(evaluationView.state)}
            </strong>
            {evaluationStale ? (
              <span className="badge badge-attention" data-testid="evaluation-stale-badge">
                {t(
                  "ui.components.workflows.AutomationDataTools.resultat_anterieur_contexte__8a8342",
                )}{" "}
              </span>
            ) : null}
          </div>
          {evaluationContext ? (
            <p className="space-muted space-mt-1">
              {t("ui.components.workflows.AutomationDataTools.brouillon_evalue_8ae509")}{" "}
              {evaluationContext.draftLabel}
              {evaluationContext.dataRevisionId
                ? t("ui.components.workflows.AutomationDataTools.avec_revision_csv_ee9f93")
                : t("ui.components.workflows.AutomationDataTools.sans_revision_csv_253b92")}
            </p>
          ) : null}
          <p className="space-muted space-mt-1">
            {t("ui.components.workflows.AutomationDataTools.appels_modele_66f68b")}{" "}
            {String(evaluationView.modelDispatchCount)}{" "}
            {t("ui.components.workflows.AutomationDataTools.refus_modele_beaa51")}{" "}
            {String(evaluationView.modelDeniedAttemptCount)}
          </p>
          {evaluationView.limitations.length > 0 ? (
            <div className="space-muted">{evaluationView.limitations.join(" · ")}</div>
          ) : null}
          {evaluationStale ? (
            <Button
              className="control-button space-mt-1"
              onPress={() => {
                setEvaluationView(null);
                setEvaluationContext(null);
              }}
              data-testid="automation-data-tools-btn-masquer-ce-bilan-anterieur"
            >
              {t(
                "ui.components.workflows.AutomationDataTools.masquer_ce_bilan_anterieur_b47b95",
              )}{" "}
            </Button>
          ) : null}
          <details className="ovpt-disclosure q20-tech-details space-mt-1">
            <summary data-testid="automation-data-tools-disclosure-details-techniques-de-l-eval">
              {t("ui.components.workflows.AutomationDataTools.details_techniques_de_l_eval_e659c0")}
            </summary>
            <div className="mono space-muted">
              eval={evaluationView.evaluationId}{" "}
              {t("ui.components.workflows.AutomationDataTools.cible_a2d6e9")}
              {evaluationView.targetCategory}
              {evaluationView.dataRevisionId
                ? t("ui.components.workflows.AutomationDataTools.donnees_p0_a293b8", {
                    p0: evaluationView.dataRevisionId,
                  })
                : ""}
              {evaluationView.evaluationRunId ? ` · run=${evaluationView.evaluationRunId}` : ""}
            </div>
          </details>
        </div>
      ) : null}
      <CommandFeedbackBox
        state={cmd.state}
        testId="automation-data-command-feedback"
        onRetryPreserved={() => {
          void cmd.retryPreserved();
        }}
        onInspectReceipt={() => {
          void cmd.inspectReceipt();
        }}
      />
    </section>
  );
}
