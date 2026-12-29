// SPDX-License-Identifier: Apache-2.0

import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { Button } from "react-aria-components";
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
import { PublishedWorkflowGraph } from "./PublishedWorkflowGraph";
import { workflowLabel } from "./workflowGraphModel";
import { modeBadge } from "./automationLabels";
import "./automationDataTools.css";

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
  if (target === "fixture" || target === "simulation") return "Simulation sans effet";
  if (target === "test_service") return "Service de test";
  if (target === "live") return "Cible réelle";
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
    reason: `Déclaration d’unicité redondante dans le schéma : la colonne « ${name} » comporte plusieurs règles unique=true. Supprimez la redondance dans le schéma JSON.`,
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
  const { remoteSession } = useRuntimeContext();
  const readOnlySession = remoteSession?.read_only === true;
  const maxRowsHintId = useId();
  const stepIdInputId = useId();
  const stepIdHintId = useId();
  const stepRevInputId = useId();
  const stepRevHintId = useId();
  const publishing = useRef<{ entry: string; version: number } | null>(null);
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
  const pendingEvalContextRef = useRef<EvaluationContext | null>(null);
  const [evaluationQueryError, setEvaluationQueryError] = useState<string | null>(null);

  const [attempt, setAttempt] = useState(0);
  const [catalogAttempt, setCatalogAttempt] = useState(0);
  const [workflowAttempt, setWorkflowAttempt] = useState(0);

  // Réinitialise les contextes dépendants du projet lors d'un changement de projet
  const previousProjectRef = useRef(projectId);
  useEffect(() => {
    if (previousProjectRef.current === projectId) {
      return;
    }
    previousProjectRef.current = projectId;
    setKnownDrafts(loadKnownDrafts(transport, projectId));
    setConfirmedRealTargetKey(null);
    setEvaluationView(null);
    setEvaluationContext(null);
    setEvaluationQueryError(null);
    setRestoredData(null);
    setRestoreError(null);
    setValidatedData(null);
    setImportedOrigin(null);
    setDataRevisionId("");
    setCsvRevisionView(null);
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
          if (!page.nextCursor || page.nextCursor === cursor) {
            cursor = null;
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

  // AUI-1149 : charge les brouillons d’automatisation depuis SearchAutomations(status="draft") côté daemon
  useEffect(() => {
    if (!active || !projectId) {
      setRemoteDraftsLoad({ state: "idle", items: [] });
      return;
    }
    let cancelled = false;
    setRemoteDraftsLoad((prev) => ({ state: "loading", items: prev.items }));
    const queryTerm = draftSearchQuery.trim();
    void transport
      .executeQuery("SearchAutomations", {
        project_id: projectId,
        payload: {
          status: "draft",
          page_size: 100,
          ...(queryTerm ? { query: queryTerm } : {}),
        },
      })
      .then((response) => {
        if (cancelled) return;
        const page = decodeAutomationDraftsPage(response.result);
        setRemoteDraftsLoad({
          state: "ready",
          items: page.items,
          nextCursor: page.nextCursor,
        });
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        setRemoteDraftsLoad((prev) => ({
          state: "error",
          items: prev.items,
          message: extractErrorDetails(error).message,
        }));
      });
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
        "Le brouillon CSV a été modifié. Conservez ou enregistrez vos modifications avant de reprendre une révision enregistrée.",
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
        "Choisissez la version publiée et son mode avant de reprendre cette révision.",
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
          "La révision relue ne possède pas de validation scellée et de références de schéma vérifiables.",
        );
      }
      if (!stillCurrent())
        throw new Error(
          "Le contexte ou le brouillon a changé pendant la relecture. Relisez la révision dans le contexte actuel.",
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
          "Le rapport lié ne valide pas cette révision pour la version et le mode sélectionnés.",
        );
      }
      if (!stillCurrent())
        throw new Error(
          "Le contexte ou le brouillon a changé pendant la relecture. Relisez la révision dans le contexte actuel.",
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
    evaluationView !== null &&
    evaluationContext !== null &&
    evaluationContext.projectId === projectId &&
    evaluationContext.draftId === evalId &&
    evaluationContext.draftRevision === evalRevision &&
    (evaluationView.state.toLowerCase() === "passed" ||
      evaluationView.state.toLowerCase() === "succeeded" ||
      evaluationView.state.toLowerCase() === "completed");
  const hasPassedEvaluation = draftProjectionEvaluationPassed || localEvaluationPassed;
  const publishMissingPrerequisites: string[] = [];
  if (evalDraft && !isDraftTerminal) {
    if (!evalDraftDiscoveryReceipt) publishMissingPrerequisites.push("reçu de découverte");
    if (!evalDraftValidationReportId) {
      publishMissingPrerequisites.push("validation du brouillon");
    } else if (!evalDraftValidationValid) {
      publishMissingPrerequisites.push("validation réussie du brouillon");
    }
    if (!hasPassedEvaluation) publishMissingPrerequisites.push("évaluation réussie");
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
      setCatalogVersion(`${publishing.current.entry}@${String(publishing.current.version)}`);
      setAutomationVersionId("");
      setModeKey("");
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
      if (evaluationId) {
        const sequence = ++evaluationReadSequence.current;
        setEvaluationView(null);
        setEvaluationContext(null);
        setEvaluationQueryError(null);
        void transport
          .executeQuery("GetAutomationEvaluation", {
            project_id: projectId,
            payload: { evaluation_id: evaluationId },
          })
          .then((resp) => {
            if (sequence !== evaluationReadSequence.current) return;
            setEvaluationView(decodeAutomationEvaluationView(resp.result));
            setEvaluationContext(capturedContext);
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
        error: "max_rows doit être un entier >= 1 (et <= 10000).",
      };
    }
    const num = Number.parseInt(trimmed, 10);
    if (!Number.isSafeInteger(num) || num < 1 || num > MAX_CSV_EDITOR_ROWS) {
      return {
        ok: false,
        value: null,
        error: `max_rows doit être un entier >= 1 (et <= ${String(MAX_CSV_EDITOR_ROWS)}).`,
      };
    }
    return { ok: true, value: num, error: null };
  }, [csvMaxRowsText, parsedCsvSchema.schema?.max_rows]);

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
        reason: `Nombre de colonnes (${String(parsedCsv.table.headers.length)}) supérieur à la limite du service (${String(MAX_CSV_COLUMNS)}) — réduisez d’au moins ${String(parsedCsv.table.headers.length - MAX_CSV_COLUMNS)} colonne(s).`,
      });
    }
    // AUI-4575 : contrôler le plafond d’envoi en ligne MAX_CLIENT_UPLOAD_BYTES (10 Mio UTF-8).
    if (effectiveCsvBytes > MAX_CLIENT_UPLOAD_BYTES) {
      extraIssues.push({
        rowIndex: -1,
        colIndex: -1,
        columnName: "size_bytes",
        value: String(effectiveCsvBytes),
        reason: `Taille UTF-8 du CSV (${effectiveCsvBytes.toLocaleString("fr-FR")} octets) supérieure au plafond d’envoi en ligne (${MAX_CLIENT_UPLOAD_BYTES.toLocaleString("fr-FR")} octets / 10 Mio). Réduisez le contenu ou importez un fichier projet.`,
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
    if (!projectId || !evalId || !evalRevision || !canPublishDraft) return;
    setPublishVersionWarning(null);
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
          if (!page.nextCursor || page.nextCursor === cursor) {
            cursor = null;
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
            "Impossible de confirmer la dernière version publiée sur un catalogue tronqué : publication suspendue par sécurité.",
          );
          return;
        }
      }
      if (resolutionTruncated) {
        setPublishVersionWarning(
          `Résolution de la dernière version de « ${entry} » tronquée au-delà de ${String(MAX_CATALOG_PAGES)} pages : publication suspendue par sécurité.`,
        );
        return;
      }
    }
    publishing.current = { entry, version: previousVersion + 1 };
    void cmd.submit("PublishAutomationVersion", {
      projectId,
      aggregateId: evalId,
      expectedRevision: evalRevision,
      payload: { expected_previous_version: previousVersion },
    });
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
        label: `${displayName} · rév ${String(item.revision)} (${formatEnumLabel(item.state)})`,
        description: item.entryId,
        keywords: [item.draftId, item.entryId, displayName, workflowLabel(item.entryId)],
      };
    });
  }, [knownDrafts, remoteDraftsLoad.items]);

  const selectedDraftHumanLabel = evalDraftEntryId
    ? `${workflowLabel(evalDraftEntryId)} · rév ${String(evalRevision)}`
    : "";

  return (
    <section className="space-subcard" aria-label="Automatisations, données CSV et supervision">
      <h3>Fichiers CSV et évaluation</h3>
      <div className="space-form-grid">
        <SmartField
          label="Version à examiner"
          className="csv-version-picker"
          {...(selectedVersion
            ? {
                description: `${workflowLabel(selectedVersion.id)} · Version ${String(selectedVersion.version)}`,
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
              ? "Catalogue indisponible (erreur de lecture)."
              : "Aucune automatisation publiée disponible."
          }
          clearable
          onValueChange={(value) => {
            setCatalogVersion(value);
            setModeKey("");
            setAutomationVersionId("");
          }}
        />
        {catalogLoad.state === "ready" && catalogLoad.truncated ? (
          <p
            className="space-warning-box"
            role="status"
            data-testid="automation-catalog-truncated-warning"
          >
            Catalogue partiel : plus de {String(MAX_CATALOG_PAGES)} pages d’automatisations existent
            dans ce projet ({String(catalog.length)} entrées chargées). Certaines versions anciennes
            peuvent ne pas apparaître dans ce sélecteur ; la publication interroge le service pour
            vérifier la dernière version.
          </p>
        ) : null}
        {modes.length > 1 ? (
          <SmartField
            label="Mode de la version"
            options={modes.map((mode) => ({
              value: readString(mode, "automation_mode"),
              label: modeBadge(readString(mode, "automation_mode")).label,
            }))}
            value={selectedMode ? readString(selectedMode, "automation_mode") : ""}
            onValueChange={setModeKey}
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
            Impossible de charger le catalogue des automatisations : {catalogLoad.message}
          </span>
          <Button
            className="control-button"
            onPress={() => {
              setCatalogAttempt((n) => n + 1);
            }}
          >
            Réessayer le catalogue
          </Button>
        </div>
      ) : null}
      {versionRead.state === "error" ? (
        <p className="space-empty-note" role="status">
          Impossible de lire la définition de cette automatisation.
        </p>
      ) : null}
      {workflowRequest !== null && workflowRead.state === "error" ? (
        <div
          className="space-error-box space-actions space-mt-2"
          role="alert"
          data-testid="workflow-version-error"
        >
          <span>
            Impossible de lire la version du workflow associée ({workflowRead.message}) — la
            vérification de révision CSV reste indisponible tant que son empreinte n’est pas relue.
          </span>
          <Button className="control-button" onPress={retryWorkflowVersion}>
            Relire la version du workflow
          </Button>
        </div>
      ) : null}
      <details className="ovpt-disclosure q20-tech-details">
        <summary>Reprendre une révision CSV enregistrée</summary>
        <p>
          Relisez sa référence et son rapport de validation dans ce projet. Les lignes CSV restent
          dans le service ; aucune réimportation ni revalidation n’est lancée.
        </p>
        <label className="space-field">
          <span>Référence de révision CSV enregistrée</span>
          <input
            className="control-input mono"
            value={sealedRevisionRef}
            onChange={(event) => {
              setSealedRevisionRef(event.currentTarget.value);
            }}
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
        >
          {restoreBusy ? "Relecture de la révision…" : "Relire et vérifier la révision"}
        </Button>
        {!projectId || !selectedVersion || !sealedRevisionRef.trim() || !workflowDigest ? (
          <p className="space-muted space-mt-1">
            {!projectId
              ? "Sélectionnez un projet actif."
              : !selectedVersion
                ? "Choisissez d’abord une version publiée ci-dessus."
                : !sealedRevisionRef.trim()
                  ? "Renseignez la référence de la révision CSV enregistrée."
                  : workflowRead.state === "error"
                    ? "La version du workflow associée n’a pas pu être relue ; relancez sa lecture ci-dessus."
                    : "Lecture de l’empreinte du workflow associé en cours…"}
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
              ? "Révision enregistrée vérifiée pour cette version et ce mode (consultation seule — la préparation d’exécution nécessite un rôle opérateur)."
              : "Révision enregistrée vérifiée pour cette version et ce mode. Vous pouvez préparer l’exécution avec la mission et la portée relues."}
          </p>
        ) : null}
      </details>
      {workflowVersionId && projectId ? (
        <PublishedWorkflowGraph
          key={`${workflowVersionId}-${String(workflowAttempt)}`}
          transport={sharedWorkflowTransport}
          projectId={projectId}
          versionId={workflowVersionId}
          title="Étapes de l’automatisation"
        />
      ) : null}

      <div className="space-receipt-card space-mt-3" data-testid="csv-interactive-editor">
        <h4>Vérifier et corriger un CSV</h4>

        <div className="space-form-grid space-mt-2">
          <label className="space-field">
            <span>Charger un fichier CSV local</span>
            <input
              type="file"
              accept=".csv,text/csv"
              className="control-input"
              onChange={(e) => {
                const file = e.currentTarget.files?.[0];
                if (!file) {
                  return;
                }
                const request = ++localFileRead.current;
                // AUI-1194 : réinitialise immédiatement l’ancienne révision avant même la fin de lecture locale
                csvRevisionReadSequence.current += 1;
                setDataRevisionId("");
                setCsvRevisionView(null);
                setCsvRevisionQueryError(null);
                setValidatedData(null);
                setImportedOrigin(null);
                setSourceBindingId("");
                setParentDataRevisionId("");
                setRestoredData(null);
                setRestoreError(null);
                setLocalFileLoadState({ kind: "reading", fileName: file.name });
                void file
                  .text()
                  .then((text) => {
                    if (request !== localFileRead.current) return;
                    setEditedTable(null);
                    setEditedCsvBytes(null);
                    setCsvContent(text);
                    setCsvPage(0);
                    setLastRemovedRow(null);
                    setSourceBindingId("");
                    setParentDataRevisionId("");
                    // AUI-1194 : le nouveau fichier invalide l'ancienne révision active
                    setDataRevisionId("");
                    setCsvRevisionView(null);
                    setValidatedData(null);
                    setImportedOrigin(null);
                    setLocalFileLoadState({ kind: "idle" });
                  })
                  .catch((error: unknown) => {
                    if (request === localFileRead.current) {
                      setLocalFileLoadState({
                        kind: "error",
                        fileName: file.name,
                        message: extractErrorDetails(error).message,
                      });
                    }
                  });
              }}
            />
          </label>
          <label className="space-field">
            <span>Profil d&apos;analyse CSV</span>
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
            >
              <option value="rfc4180">RFC 4180 (virgule)</option>
              <option value="csv_semicolon">CSV point-virgule (;)</option>
            </select>
          </label>
          <div className="space-field">
            <label className="space-field">
              <span>Nombre maximal de lignes</span>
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
              />
            </label>
            <span id={maxRowsHintId} className="space-muted" data-testid="csv-max-rows-source">
              {!parsedCsvMaxRows.ok
                ? `Bornes autorisées : 1 à ${String(MAX_CSV_EDITOR_ROWS)} lignes.`
                : maxRowsOverridesSchema
                  ? `Plafond appliqué : ${String(parsedCsvMaxRows.value)} lignes (remplace la limite du schéma de ${String(schemaMaxRows)} lignes ; videz ce champ pour appliquer celle du schéma).`
                  : csvMaxRowsText.trim()
                    ? `Plafond appliqué : ${String(parsedCsvMaxRows.value)} lignes (saisie locale ; videz le champ pour utiliser celle du schéma, borne max ${String(MAX_CSV_EDITOR_ROWS)}).`
                    : schemaMaxRows !== null
                      ? `Plafond appliqué : ${String(schemaMaxRows)} lignes (issu du schéma CSV).`
                      : `Aucun plafond local (borne du service : ${String(MAX_CSV_EDITOR_ROWS)} lignes).`}
            </span>
            {maxRowsOverridesSchema ? (
              <Button
                className="control-button space-mt-1"
                onPress={() => {
                  setCsvMaxRowsText("");
                }}
              >
                Utiliser la limite du schéma ({String(schemaMaxRows)})
              </Button>
            ) : null}
          </div>
        </div>

        {localFileLoadState.kind === "reading" ? (
          <p className="badge space-mt-2" role="status" data-testid="csv-file-reading-status">
            Lecture du fichier « {localFileLoadState.fileName} » en cours… L’enregistrement du
            contenu précédent est suspendu.
          </p>
        ) : null}
        {localFileLoadState.kind === "error" ? (
          <div
            className="space-error-box space-actions space-mt-2"
            role="alert"
            data-testid="csv-file-read-error"
          >
            <span>
              Échec de lecture de « {localFileLoadState.fileName} » : {localFileLoadState.message}
            </span>
            {hasCsvPayload ? (
              <Button
                className="control-button"
                onPress={() => {
                  setLocalFileLoadState({ kind: "idle" });
                }}
              >
                Conserver le contenu précédent
              </Button>
            ) : null}
          </div>
        ) : null}
        {editedTable !== null ? (
          <div className="space-actions space-mt-2" data-testid="csv-raw-text-deferred">
            <span className="space-muted" role="status">
              Mode grille actif ({String(editedTable.rows.length)} lignes) : la synchronisation en
              texte brut est différée jusqu’à l’enregistrement ou la demande explicite.
            </span>
            <Button
              className="control-button"
              onPress={() => {
                setCsvContent(serializeCsvTable(editedTable, csvSeparator));
                setEditedTable(null);
                setEditedCsvBytes(null);
              }}
            >
              Éditer en texte brut
            </Button>
          </div>
        ) : (
          <label className="space-field space-mt-2">
            <span>Contenu CSV à éditer</span>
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
            />
          </label>
        )}

        {!hasCsvPayload ? (
          <p className="space-empty-note">
            Charger un fichier ou coller son contenu pour afficher le tableau.
          </p>
        ) : !parsedCsv.ok ? (
          <div
            className="space-error-box space-mt-2"
            role="alert"
            data-testid="csv-validation-issues"
          >
            <span>Erreur de syntaxe CSV : {parsedCsv.error}</span>
          </div>
        ) : !parsedCsvSchema.ok ? (
          <div
            className="space-error-box space-stack space-mt-2"
            role="alert"
            data-testid="csv-validation-issues"
          >
            <span>Schéma CSV invalide : {parsedCsvSchema.error}</span>
            <div className="space-actions">
              <Button
                className="control-button"
                onPress={() => {
                  setCsvSchemaJson(JSON.stringify(buildSchemaFromTable(parsedCsv.table), null, 2));
                }}
              >
                Déduire les colonnes du fichier
              </Button>
              <span className="space-muted">
                Remplace le schéma actuel à partir des en-têtes lus pour rouvrir le tableau.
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
                  <strong>{String(csvIssues.length)} anomalie(s) CSV détectée(s) :</strong>
                  <ul className="space-list space-mt-1">
                    {visibleCsvIssues.map((issue, idx) => (
                      <li
                        key={`${String(issue.rowIndex)}-${String(issue.colIndex)}-${String(idx)}`}
                      >
                        {issue.rowIndex >= 0 ? (
                          <>
                            Ligne {String(issue.rowIndex + 1)}, colonne{" "}
                            <code>{issue.columnName}</code> : {issue.reason}
                          </>
                        ) : (
                          <>
                            En-tête / schéma (<code>{issue.columnName}</code>) : {issue.reason}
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
                    >
                      {showAllCsvIssues
                        ? `Réduire aux ${String(CSV_ISSUES_PAGE_SIZE)} premières anomalies`
                        : `Afficher toutes les anomalies (${String(csvIssues.length)})`}
                    </Button>
                  ) : null}
                </div>
              </div>
            ) : (
              <p className="badge badge-success space-mt-2" role="status">
                Tableau CSV conforme ({String(parsedCsv.table.rows.length)} ligne(s))
              </p>
            )}

            {totalCsvRows > CSV_GRID_PAGE_SIZE ? (
              <div className="csv-grid-pagination space-mt-2" data-testid="csv-grid-pagination">
                <span className="space-muted">
                  Lignes {String(pageRowStart + 1)}–
                  {String(Math.min(pageRowStart + CSV_GRID_PAGE_SIZE, totalCsvRows))} sur{" "}
                  {totalCsvRows.toLocaleString("fr-FR")} (page {String(clampedCsvPage + 1)}/
                  {String(totalCsvPages)})
                </span>
                <div className="space-actions">
                  <Button
                    className="control-button"
                    isDisabled={clampedCsvPage === 0}
                    onPress={() => {
                      setCsvPage((p) => Math.max(0, p - 1));
                    }}
                  >
                    Page précédente
                  </Button>
                  <Button
                    className="control-button"
                    isDisabled={clampedCsvPage >= totalCsvPages - 1}
                    onPress={() => {
                      setCsvPage((p) => Math.min(totalCsvPages - 1, p + 1));
                    }}
                  >
                    Page suivante
                  </Button>
                </div>
              </div>
            ) : null}

            <div className="csv-grid-wrap space-mt-2">
              <table className="csv-grid-table" aria-label="Tableau interactif des lignes CSV">
                <thead>
                  <tr>
                    <th>#</th>
                    {parsedCsv.table.headers.map((header, colIdx) => {
                      const sensitive = whitespaceSensitiveHeaders.has(colIdx);
                      return (
                        <th key={`${header}-${String(colIdx)}`}>
                          <span className="csv-header-literal">
                            {sensitive ? `« ${header.replace(/ /g, "·")} »` : header}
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
                            ? `Cellule L${String(rowIdx + 1)} colonne ${String(colIdx + 1)} « ${header.replace(/ /g, "␣")} »`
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
                              />
                            </td>
                          );
                        })}
                        <td>
                          <Button
                            className="control-button"
                            aria-label={`Retirer la ligne ${String(rowIdx + 1)}`}
                            onPress={() => {
                              removeCsvRow(rowIdx);
                            }}
                          >
                            Retirer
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
                <span>Ligne {String(lastRemovedRow.rowIndex + 1)} retirée.</span>
                <Button
                  ref={undoRemoveBtnRef}
                  className="control-button"
                  onPress={undoRemoveCsvRow}
                >
                  Annuler le retrait
                </Button>
              </div>
            ) : null}

            <div className="space-actions space-mt-2">
              <Button className="control-button" onPress={addCsvRow}>
                Ajouter une ligne CSV
              </Button>
              <Button
                className="control-button"
                onPress={() => {
                  setCsvSchemaJson(JSON.stringify(buildSchemaFromTable(parsedCsv.table), null, 2));
                }}
              >
                Déduire les colonnes du fichier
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
                  setRestoredData(null);
                  setRestoreBusy(false);
                  ++restoreSequence.current;
                  inlineImport.current = true;
                  importingOrigin.current = { kind: "inline", snapshot: editorSnapshot };
                  void cmd.submit("ImportAutomationData", {
                    projectId,
                    aggregateId: newUuid(),
                    expectedRevision: 0,
                    payload: importPayload,
                  });
                }}
              >
                Enregistrer révision CSV corrigée
              </Button>
            </div>
          </>
        )}

        <details className="q20-tech-details space-mt-2">
          <summary>Options avancées schéma, liaison &amp; lignée CSV</summary>
          <div className="space-form-grid space-mt-2">
            <label className="space-field">
              <span>Provenance de correction</span>
              <input
                className="control-input mono"
                value={correctionProvenance}
                onChange={(e) => {
                  setCorrectionProvenance(e.currentTarget.value);
                }}
              />
            </label>
            <label className="space-field">
              <span>Schéma JSON des colonnes (schema_ref)</span>
              <textarea
                className="control-input mono"
                rows={4}
                value={csvSchemaJson}
                onChange={(e) => {
                  setCsvSchemaJson(e.currentTarget.value);
                }}
              />
            </label>
            <label className="space-field">
              <span>Liaison source (source_binding_id)</span>
              <input
                className="control-input mono"
                value={sourceBindingId}
                onChange={(e) => {
                  setSourceBindingId(e.currentTarget.value);
                }}
              />
            </label>
            <label className="space-field">
              <span>Révision parente (parent_data_revision_ref)</span>
              <input
                className="control-input mono"
                value={parentDataRevisionId}
                onChange={(e) => {
                  setParentDataRevisionId(e.currentTarget.value);
                }}
              />
            </label>
            <label className="space-field">
              <span>Révision de données active (data_revision_id)</span>
              <input
                className="control-input mono"
                value={dataRevisionId}
                onChange={(e) => {
                  const nextId = e.currentTarget.value;
                  ++csvRevisionReadSequence.current;
                  setDataRevisionId(nextId);
                  setImportedOrigin(null);
                  setValidatedData(null);
                  setCsvRevisionQueryError(null);
                  if (csvRevisionView && csvRevisionView.dataRevisionId !== nextId.trim()) {
                    setCsvRevisionView(null);
                  }
                }}
              />
            </label>
          </div>
        </details>

        {csvRevisionQueryError ? (
          <p className="badge badge-danger space-mt-2" role="alert">
            Lecture révision CSV impossible : {csvRevisionQueryError}
          </p>
        ) : null}
        {projectId && dataRevisionId.trim().length > 0 && visibleCsvRevisionView === null ? (
          <div
            className="space-warning-box space-actions space-mt-2"
            role="status"
            data-testid="csv-revision-stale-notice"
          >
            <span>
              Révision active modifiée (<code>{dataRevisionId.trim()}</code>) : son résumé n’est pas
              encore relu.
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
              Relire cette révision
            </Button>
          </div>
        ) : null}
        {visibleCsvRevisionView ? (
          <div
            className="space-receipt-card space-mt-2"
            role="status"
            data-testid="csv-revision-summary"
          >
            <strong>Révision de données enregistrée</strong>{" "}
            <p className="space-mt-2">
              {String(visibleCsvRevisionView.rowCount)}{" "}
              {visibleCsvRevisionView.rowCount === 1 ? "ligne enregistrée" : "lignes enregistrées"}
            </p>
            <details className="ovpt-disclosure q20-tech-details">
              <summary>Détails de la révision</summary>
              <label className="space-field">
                <span>Référence de la révision CSV</span>
                <input
                  className="control-input mono"
                  value={visibleCsvRevisionView.dataRevisionId}
                  readOnly
                  onFocus={(event) => {
                    event.currentTarget.select();
                  }}
                />
              </label>
              <div className="mono space-muted">
                Révision {visibleCsvRevisionView.dataRevisionId} · liaison=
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
          label="Fichier CSV du projet"
          options={[...new Set([...projectPaths, ...knownPaths])].map((path) => ({
            value: path,
            label: path,
          }))}
          allowCustomValue
          clearable
          value={csvPath}
          onValueChange={setCsvPath}
          placeholder="data/ventes.csv"
          description="Chemin du fichier dans le projet ou source déjà importée."
        />
        <label className="space-field">
          <span>Cible d&apos;évaluation</span>
          <select
            className="control-input"
            value={evalTarget}
            onChange={(e) => {
              const v = e.currentTarget.value;
              if (v === "fixture" || v === "test_service" || v === "live") {
                setEvalTarget(v);
                setConfirmedRealTargetKey(null);
              }
            }}
          >
            <option value="fixture">Simulation sans effet (données d’essai)</option>
            <option value="test_service">Service de test (effets de test)</option>
            <option value="live">Cible réelle (effets externes explicites)</option>
          </select>
        </label>
      </div>
      {projectFilePathChanged ? (
        <p className="badge badge-attention space-mt-2" role="status">
          Le chemin affiché diffère du fichier importé (« {importedOrigin.path} ») — importez et
          validez le nouveau fichier avant de préparer l’exécution.
        </p>
      ) : null}
      {inlineEditsUnsavedSinceImport ? (
        <p className="badge badge-attention space-mt-2" role="status">
          Le tableau CSV a été modifié depuis le dernier enregistrement — enregistrez une nouvelle
          révision avant de valider.
        </p>
      ) : null}

      {evalId ? (
        <p className="space-muted">
          Brouillon sélectionné · {selectedDraftHumanLabel} ({formatEnumLabel(evalDraftState)})
          {dataRevisionId.trim() ? " · révision CSV associée" : ""}
        </p>
      ) : (
        <p className="space-muted">
          Pour évaluer, choisissez d’abord un brouillon dans le volet « Brouillon, publication et
          références avancées ».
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
            Attention : la cible « {evalTargetFrenchLabel(evalTarget)} » peut exécuter de véritables
            effets externes ; elle n&apos;est pas une simulation sans effet.{" "}
            {confirmRealTarget
              ? "Cible confirmée pour cette tentative : "
              : "Cible proposée (confirmation requise) : "}
            {selectedDraftHumanLabel}
            {dataRevisionId.trim() ? " avec la révision CSV active" : " sans révision CSV"}.
          </span>
          {readOnlySession ? (
            <p className="space-muted space-mt-1" data-testid="real-target-readonly-note">
              Session en lecture seule : la confirmation et le lancement d’une évaluation sur cible
              réelle nécessitent un rôle opérateur.
            </p>
          ) : (
            <label className="space-checkbox">
              <input
                type="checkbox"
                checked={confirmRealTarget}
                onChange={(e) => {
                  setConfirmedRealTargetKey(e.currentTarget.checked ? evalConfirmationKey : null);
                }}
              />
              <span>Confirmer l&apos;évaluation sur cible réelle</span>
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
        >
          Importer données CSV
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
        >
          Valider données CSV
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
        >
          {isRealEvalTarget
            ? "Lancer l’évaluation sur cible réelle (effets explicites)"
            : "Lancer la simulation sans effet"}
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
            ? "Import, validation et évaluation sont désactivés en session lecture seule."
            : !projectId
              ? "Sélectionnez un projet actif pour importer ou évaluer des données CSV."
              : !canEvaluateDraft
                ? isDraftTerminal
                  ? "Le brouillon sélectionné est déjà publié ou archivé : créez ou choisissez un brouillon modifiable."
                  : "Sélectionnez d’abord un brouillon d’automatisation évaluable avant de confirmer une cible ou lancer l’évaluation."
                : isRealEvalTarget && !confirmRealTarget
                  ? "Cochez la confirmation explicite ci-dessus pour autoriser une évaluation sur cible réelle."
                  : !csvPath.trim()
                    ? "Renseignez un chemin de fichier CSV pour activer l’importation depuis le projet."
                    : inlineEditsUnsavedSinceImport
                      ? "Enregistrez vos dernières corrections CSV avant de valider la révision."
                      : "Importez une révision CSV et choisissez une version publiée pour activer la validation."}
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
        <summary>Brouillon, publication et références avancées</summary>
        <p>
          La référence de découverte est facultative pour créer et évaluer un brouillon, mais
          obligatoire avant toute publication (avec validation et évaluation réussie).
        </p>
        <label className="space-field">
          Référence de découverte (facultatif pour un brouillon, obligatoire pour publier)
          <input
            className="control-input"
            value={discoveryReceipt}
            onChange={(event) => {
              setDiscoveryReceipt(event.currentTarget.value);
            }}
          />
        </label>
        {evalDraft ? (
          <div className="space-receipt-card space-mt-2" data-testid="draft-discovery-status">
            <p>
              État du brouillon : <strong>{formatEnumLabel(evalDraftState)}</strong> · Reçu de
              découverte :{" "}
              <strong>
                {evalDraftDiscoveryReceipt
                  ? `présent (${evalDraftDiscoveryReceipt})`
                  : "absent — requis pour publier"}
              </strong>
              {" · "}Validation :{" "}
              <strong>
                {evalDraftValidationValid
                  ? "valide"
                  : evalDraftValidationReportId
                    ? "non valide"
                    : "à lancer"}
              </strong>
              {" · "}Évaluation :{" "}
              <strong>{hasPassedEvaluation ? "réussie" : "non confirmée"}</strong>
            </p>
            {!evalDraftDiscoveryReceipt && !isDraftTerminal ? (
              <div className="space-actions space-mt-1">
                <Button
                  className="control-button"
                  isDisabled={!canCreateDraftCommon || !discoveryReceipt.trim()}
                  onPress={() => {
                    submitCreateDraft(evalDraftEntryId, discoveryReceipt.trim());
                  }}
                >
                  Créer un brouillon avec ce reçu de découverte
                </Button>
                {partialReconcileSources ? (
                  <span
                    className="space-muted"
                    role="status"
                    data-testid="receipt-create-partial-reconcile-note"
                  >
                    Renseignez les deux sources CSV (gauche et droite) ou videz-les pour créer ce
                    brouillon.
                  </span>
                ) : !discoveryReceipt.trim() ? (
                  <span className="space-muted">
                    Renseignez la référence de découverte ci-dessus pour créer un brouillon
                    publiable.
                  </span>
                ) : null}
              </div>
            ) : null}
          </div>
        ) : null}
        {template === "template.reconcile-csv" ? (
          <div className="space-form-grid">
            <label className="space-field">
              Source CSV gauche
              <input
                className="control-input"
                value={leftSource}
                onChange={(event) => {
                  setLeftSource(event.currentTarget.value);
                }}
                placeholder="ventes.csv"
              />
            </label>
            <label className="space-field">
              Source CSV droite
              <input
                className="control-input"
                value={rightSource}
                onChange={(event) => {
                  setRightSource(event.currentTarget.value);
                }}
                placeholder="factures.csv"
              />
            </label>
            <label className="space-field">
              Colonne de rapprochement
              <input
                className="control-input"
                value={joinKey}
                onChange={(event) => {
                  setJoinKey(event.currentTarget.value);
                }}
              />
            </label>
            <label className="space-field">
              Colonnes à comparer
              <input
                className="control-input"
                value={compareColumns}
                onChange={(event) => {
                  setCompareColumns(event.currentTarget.value);
                }}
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
            Renseignez les deux sources CSV (gauche et droite) pour le rapprochement, ou laissez les
            deux vides pour utiliser les paramètres structurés par défaut.
          </p>
        ) : template === "template.reconcile-csv" && hasLeftReconcile && hasRightReconcile ? (
          <p className="space-muted space-mt-1">
            Paramètres retenus : gauche=<code>{leftSource.trim()}</code> · droite=
            <code>{rightSource.trim()}</code> · clé=<code>{joinKey}</code> · colonnes=
            <code>{compareColumns}</code>
          </p>
        ) : null}
        <div className="space-form-grid">
          <SmartField
            label="Identifiant du brouillon"
            value={automationEntryId}
            options={Array.from(new Set(catalog.map((item) => item.id)), (id) => ({
              value: id,
              label: workflowLabel(id),
              keywords: [id],
            }))}
            onValueChange={setAutomationEntryId}
            allowCustomValue
            placeholder="auto.rapprochement"
          />
          <SmartField
            label="Brouillon à évaluer ou publier"
            options={draftPickerOptions}
            value={automationDraftRef}
            loading={remoteDraftsLoad.state === "loading"}
            onInputChange={setDraftSearchQuery}
            onValueChange={setAutomationDraftRef}
            clearable
            emptyMessage={
              remoteDraftsLoad.state === "error"
                ? "Impossible de lire les brouillons du projet."
                : "Aucun brouillon trouvé dans ce projet."
            }
            placeholder="Rechercher un brouillon par nom…"
          />
          <details
            className="ovpt-disclosure space-field"
            data-testid="automation-draft-uuid-details"
          >
            <summary>Saisir un identifiant technique (UUID) de brouillon</summary>
            <label className="space-field space-mt-1">
              <span>Identifiant UUID du brouillon</span>
              <input
                className="control-input mono"
                placeholder="xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx"
                value={automationDraftRef}
                onChange={(event) => {
                  setAutomationDraftRef(event.currentTarget.value);
                }}
              />
            </label>
          </details>
          {publishVersionWarning ? (
            <p className="space-warning-box" role="alert" data-testid="publish-version-warning">
              {publishVersionWarning}
            </p>
          ) : null}
          {draftRead.state === "error" && draftRequest ? (
            <p className="space-muted" role="status">
              Brouillon indisponible dans ce projet.
            </p>
          ) : null}
          <div className="space-field">
            <label htmlFor={stepIdInputId}>Identifiant de l’étape à accepter</label>
            <input
              id={stepIdInputId}
              className="control-input mono"
              placeholder="xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx (UUID)"
              aria-describedby={stepIdHintId}
              aria-invalid={stepIdInvalid ? "true" : undefined}
              value={stepId}
              onChange={(event) => {
                setStepId(event.currentTarget.value);
              }}
            />
            {stepIdInvalid ? (
              <span
                id={stepIdHintId}
                className="space-error-box"
                role="alert"
                data-testid="step-id-format-hint"
              >
                Format UUID requis (ex. 550e8400-e29b-41d4-a716-446655440000).
              </span>
            ) : (
              <span id={stepIdHintId} className="space-muted" data-testid="step-id-format-hint">
                Format attendu : identifiant UUID de l’étape en attente.
              </span>
            )}
          </div>
          <div className="space-field">
            <label htmlFor={stepRevInputId}>Révision de l’étape</label>
            <input
              id={stepRevInputId}
              type="number"
              min={1}
              placeholder="Entier ≥ 1"
              aria-describedby={stepRevInvalid ? stepRevHintId : undefined}
              aria-invalid={stepRevInvalid ? "true" : undefined}
              className="control-input"
              value={stepRevision}
              onChange={(event) => {
                setStepRevision(event.currentTarget.value);
              }}
            />
            {stepRevInvalid ? (
              <span
                id={stepRevHintId}
                className="space-error-box"
                role="alert"
                data-testid="step-revision-format-hint"
              >
                La révision de l’étape doit être un entier positif (≥ 1).
              </span>
            ) : null}
          </div>
          <label className="space-field">
            <span>Identifiant technique de la version</span>
            <input
              className="control-input mono"
              value={automationVersionId}
              onChange={(event) => {
                setAutomationVersionId(event.currentTarget.value);
              }}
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
          >
            Créer brouillon d&apos;automatisation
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
          >
            Valider le brouillon d’automatisation
          </Button>
          <Button
            className="control-button"
            isDisabled={!canPublishDraft || commandBusy}
            onPress={() => {
              void handlePublishVersion();
            }}
          >
            Publier la version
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
          >
            Reprendre après étape humaine
          </Button>
        </div>
        {!readOnlySession &&
        evalDraft &&
        !isDraftTerminal &&
        publishMissingPrerequisites.length > 0 ? (
          <p className="space-muted space-mt-1" data-testid="publish-prerequisites-hint">
            Prérequis manquants avant publication : {publishMissingPrerequisites.join(", ")}.
          </p>
        ) : null}
        {!readOnlySession && projectId && !hasStep ? (
          <p className="space-muted space-mt-1" data-testid="accept-step-requirements-hint">
            {stepIdInvalid && stepRevInvalid
              ? "Reprise bloquée : l’identifiant d’étape doit être un UUID valide et la révision un entier ≥ 1."
              : stepIdInvalid
                ? "Reprise bloquée : l’identifiant d’étape saisi n’est pas un UUID valide."
                : stepRevInvalid
                  ? "Reprise bloquée : la révision d’étape doit être un entier positif (≥ 1)."
                  : !stepIdTrimmed
                    ? "Pour reprendre après étape humaine, saisissez un identifiant d’étape au format UUID et une révision ≥ 1."
                    : "Pour reprendre après étape humaine, renseignez la révision entière positive (≥ 1) de l’étape."}
          </p>
        ) : null}
      </details>

      {evaluationQueryError ? (
        <p className="badge badge-danger space-mt-2" role="alert">
          Lecture évaluation impossible : {evaluationQueryError}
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
                ? "Simulation sans effet"
                : `Évaluation sur ${evalTargetFrenchLabel(evaluationView.targetCategory)} (effets réels)`}{" "}
              : {formatEnumLabel(evaluationView.state)}
            </strong>
            {evaluationStale ? (
              <span className="badge badge-attention" data-testid="evaluation-stale-badge">
                Résultat antérieur (contexte modifié)
              </span>
            ) : null}
          </div>
          {evaluationContext ? (
            <p className="space-muted space-mt-1">
              Brouillon évalué : {evaluationContext.draftLabel}
              {evaluationContext.dataRevisionId ? " · avec révision CSV" : " · sans révision CSV"}
            </p>
          ) : null}
          <p className="space-muted space-mt-1">
            Appels modèle : {String(evaluationView.modelDispatchCount)} · Refus modèle :{" "}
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
            >
              Masquer ce bilan antérieur
            </Button>
          ) : null}
          <details className="ovpt-disclosure q20-tech-details space-mt-1">
            <summary>Détails techniques de l’évaluation</summary>
            <div className="mono space-muted">
              eval={evaluationView.evaluationId} · cible={evaluationView.targetCategory}
              {evaluationView.dataRevisionId ? ` · données=${evaluationView.dataRevisionId}` : ""}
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
