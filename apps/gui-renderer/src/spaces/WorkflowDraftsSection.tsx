// SPDX-License-Identifier: Apache-2.0

import {
  type ReactNode,
  type RefObject,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { Button, Dialog, Heading, Modal, ModalOverlay } from "react-aria-components";
import { CopyPlus, Download } from "lucide-react";
import { useWorkflowCommand } from "../components/workflows/useWorkflowCommand";
import { SmartField } from "../components/SmartField";
import { AiLogicAssistButton } from "../components/ui/AiLogicAssistModal";
import { StructuredDataView } from "../components/ui/StructuredDetailModal";
import {
  buildWorkflowMarkdown,
  downloadJsonFile,
  downloadMarkdownFile,
  sanitizeFilenameSegment,
} from "../utils/markdownExport";
import { PublishedWorkflowGraph } from "../components/workflows/PublishedWorkflowGraph";
import { VisualWorkflowEditor } from "../components/workflows/VisualWorkflowEditor";
import {
  decodeWorkflowActionCatalogue,
  workflowNodeAt,
  type WorkflowDocument,
} from "../components/workflows/visualWorkflowEditorModel";
import {
  WorkflowScaleWorkbench,
  type WorkbenchSimulationView,
} from "../components/workflows/WorkflowScaleWorkbench";
import { WorkflowTierGallery } from "../components/workflows/WorkflowTierGallery";
import {
  buildWorkflowTierSource,
  flattenWorkflowSteps,
  type WorkflowTierPresetSpec,
} from "../components/workflows/workflowTierPresets";
import {
  parseWorkflowSource,
  disambiguateWorkflowAccessibleNames,
  workflowAccessibleName,
  workflowLabel,
  workflowStateLabel,
} from "../components/workflows/workflowGraphModel";
import { NavigationTargetContext } from "../ipc/navigationTarget";
import { pushUnleashRoute } from "../ipc/router";
import { useRuntimeContext } from "../ipc/runtimeContext";
import { formatReadableWorkspaceLabel, formatWorkspaceScopeTooltip } from "../ipc/webBridge";
import type { GuiQueryInput, TransportAdapter } from "../ipc/types";
import type { Reading } from "../ipc/useIpcRead";
import { newUuid } from "../ipc/uuid";
import {
  CommandFeedbackBox,
  InlineConfirmDialog,
  ParityOperationDrawer,
  QueryStateView,
  RunControlFeedbackBanner,
  type RunControlFeedbackState,
  asOptionalRecord,
  asRecord,
  decodeRecordList,
  executeRunControlWithRetry,
  extractErrorDetails,
  formatEnumLabel,
  isValidUuid,
  readNumber,
  readOptionalNumber,
  readOptionalString,
  readString,
  readUrlSearchParam,
  useUrlSearchParamSync,
} from "./shared";
import { t, useI18n } from "../i18n";
import { UiDisclosure, UiDisclosureSummary } from "../components/ui/UiDisclosure";

const CATALOG_PAGE_SIZE = 60;

const DEFAULT_WORKFLOW_DRAFT_SOURCE = JSON.stringify(
  {
    schema_version: "unleash.workflow.v1.2",
    workflow_id: "wf.sample",
    version: 1,
    name: "workflow sample",
    get description() {
      return t("ui.spaces.WorkflowDraftsSection.workflow_sample_deterministe_b7fa29");
    },
    model_policy: "forbidden",
    bindings: {},
    budget: {
      max_duration_seconds: 60,
      max_step_activations: 1,
      max_llm_calls: 0,
      max_output_tokens: 0,
      max_cost_microusd: 0,
      max_agent_executions: 0,
      max_concurrent_action_executions: 0,
    },
    body: {
      id: "root",
      kind: "fail",
      code: "DONE",
      get message() {
        return t("ui.spaces.WorkflowDraftsSection.terminaison_bornee_c26ea2");
      },
    },
    completion: {
      success_when: { op: "exists", path: "/results/root/status" },
    },
  },
  null,
  2,
);

type WorkflowCatalogRow = {
  readonly id: string;
  readonly versionId: string;
  readonly version: number;
  readonly status: string;
  readonly digest: string;
};

type RunSummaryRow = {
  readonly runId: string;
  readonly workflowId: string;
  readonly state: string;
  readonly revision: number;
  readonly availableActions: readonly string[] | null;
};

type WorkflowValidationDiagnosticView = {
  readonly code: string;
  readonly severity: string;
  readonly pointer: string;
  readonly message: string;
  readonly suggestion: string | null;
};

type WorkflowValidationReportView = {
  readonly validationReportId: string;
  readonly status: "valid" | "invalid" | "unknown";
  readonly normalizedDigest: string | null;
  readonly draftRevision: number | null;
  readonly diagnostics: readonly WorkflowValidationDiagnosticView[];
};

type WorkflowSimulationView = WorkbenchSimulationView;

type DraftConflictState = {
  readonly projectId: string;
  readonly draftId: string;
  readonly failedRevision: number;
  readonly localText: string;
  readonly reloadedServerText: string | null;
  readonly reloadedRevision: number | null;
};

type LoopFixtureEntry = {
  readonly mode: "absent" | "empty" | "custom";
  readonly jsonText: string;
};

export type DraftStage = "goal" | "graph" | "review" | "publish";

export type LocalDraftSnapshot = {
  readonly draftId: string;
  readonly draftRevision: number;
  readonly draftSource: string;
  readonly workflowId: string;
  readonly expectedPrevVersion: number;
  readonly dirty: boolean;
  readonly stage: DraftStage;
  readonly intent: string;
  readonly intentSource: string | null;
  readonly intentEditedFromChat?: boolean | undefined;
};

function decodeWorkflows(value: unknown): WorkflowCatalogRow[] {
  return decodeRecordList(value, ["workflows", "items"]).map((rec, idx) => ({
    id: readString(rec, "workflow_id", readString(rec, "id", `wf-${String(idx)}`)),
    versionId: readString(rec, "workflow_version_id"),
    version: readNumber(rec, "version", 1),
    status: readString(rec, "status", "published"),
    digest: readString(rec, "digest", "—"),
  }));
}

function decodeDrafts(value: unknown) {
  return {
    workflows: decodeWorkflows(value),
    actionCatalogue: decodeWorkflowActionCatalogue(value),
  };
}

type ProgressiveReading<T> = Reading<T> & {
  readonly complete: boolean;
  readonly loadingMore: boolean;
};

function mergeWorkflowRows(
  prev: WorkflowCatalogRow[],
  nextPage: WorkflowCatalogRow[],
): WorkflowCatalogRow[] {
  return [...prev, ...nextPage];
}

function mergeDraftsPage(
  prev: ReturnType<typeof decodeDrafts>,
  nextPage: ReturnType<typeof decodeDrafts>,
): ReturnType<typeof decodeDrafts> {
  return {
    workflows: [...prev.workflows, ...nextPage.workflows],
    actionCatalogue: prev.actionCatalogue,
  };
}

// AUI-1185 & AUI-4596 : publie la première page dès qu’elle arrive et ne décode que les nouvelles entrées par page (O(N)).
function useProgressiveWorkflowPages<T>(
  transport: TransportAdapter,
  request: GuiQueryInput | null,
  decode: (value: unknown) => T,
  merge: (prev: T, nextPage: T) => T,
  attempt: number,
): ProgressiveReading<T> {
  const [settled, setSettled] = useState<{
    request: GuiQueryInput;
    transport: TransportAdapter;
    attempt: number;
    reading: ProgressiveReading<T>;
    lastValid: {
      transport: TransportAdapter;
      projectId: string | null;
      data: T;
    } | null;
  } | null>(null);

  useEffect(() => {
    if (request === null) return;
    const requested = request;
    const scopeProjectId = requested.project_id ?? null;
    let active = true;
    const isActive = () => active;

    const commit = (reading: ProgressiveReading<T>) => {
      if (!isActive()) return;
      setSettled((prev) => {
        const preserved =
          prev?.lastValid &&
          prev.lastValid.transport === transport &&
          prev.lastValid.projectId === scopeProjectId
            ? prev.lastValid
            : null;
        const lastValid =
          reading.state === "ready"
            ? { transport, projectId: scopeProjectId, data: reading.data }
            : preserved;
        return { request: requested, transport, attempt, reading, lastValid };
      });
    };

    void (async () => {
      try {
        const firstReply = await transport.executeQuery("ListWorkflows", requested);
        if (!isActive()) return;
        const firstRec = asOptionalRecord(firstReply.result);
        const firstItems = decodeRecordList(firstReply.result, ["workflows", "items"]);
        let cursor = readOptionalString(firstRec ?? {}, "next_cursor");
        let accumulated = decode(firstReply.result);
        commit({
          state: "ready",
          data: accumulated,
          complete: !cursor,
          loadingMore: Boolean(cursor),
        });
        if (!cursor) return;

        const ids = new Set(
          firstItems
            .map((item) => item.workflow_version_id)
            .filter((id): id is string => typeof id === "string" && id.length > 0),
        );
        const seen = new Set<string>();
        while (cursor) {
          if (seen.has(cursor)) {
            throw new Error(t("ui.spaces.WorkflowDraftsSection.page_de_workflows_repetee_838ac8"));
          }
          seen.add(cursor);
          const page = await transport.executeQuery("ListWorkflows", {
            ...requested,
            payload: { ...requested.payload, opaque_cursor: cursor },
          });
          if (!isActive()) return;
          const freshEntries: Record<string, unknown>[] = [];
          for (const entry of decodeRecordList(page.result, ["workflows", "items"])) {
            const id =
              typeof entry.workflow_version_id === "string" ? entry.workflow_version_id : "";
            if (id && ids.has(id)) continue;
            if (id) ids.add(id);
            freshEntries.push(entry);
          }
          cursor = readOptionalString(asOptionalRecord(page.result) ?? {}, "next_cursor");
          if (freshEntries.length > 0) {
            const pageDecoded = decode({
              items: freshEntries,
              action_catalogue: firstRec?.action_catalogue,
            });
            accumulated = merge(accumulated, pageDecoded);
          }
          commit({
            state: "ready",
            data: accumulated,
            complete: !cursor,
            loadingMore: Boolean(cursor),
          });
        }
      } catch (error: unknown) {
        const details = extractErrorDetails(error);
        commit({
          state: "error",
          ...(details.code ? { code: details.code } : {}),
          message: details.message,
          complete: false,
          loadingMore: false,
        });
      }
    })();

    return () => {
      active = false;
    };
  }, [attempt, decode, merge, request, transport]);

  const currentProjectId = request?.project_id ?? null;
  const previousData =
    settled?.lastValid &&
    settled.lastValid.transport === transport &&
    settled.lastValid.projectId === currentProjectId
      ? settled.lastValid.data
      : undefined;

  if (
    settled === null ||
    settled.request !== request ||
    settled.transport !== transport ||
    settled.attempt !== attempt
  ) {
    return previousData !== undefined
      ? { state: "loading", previousData, complete: false, loadingMore: false }
      : { state: "loading", complete: false, loadingMore: false };
  }
  if (settled.reading.state === "error" && previousData !== undefined) {
    return { ...settled.reading, previousData };
  }
  return settled.reading;
}

function decodeRunListPage(value: unknown): {
  readonly items: RunSummaryRow[];
  readonly nextCursor: string | null;
} {
  const rec = asOptionalRecord(value);
  const nextCursor = rec ? readOptionalString(rec, "next_cursor") : null;
  const items = decodeRecordList(value, ["items", "runs"]).flatMap((entry) => {
    const runId = readOptionalString(entry, "run_id");
    if (!runId) return [];
    const rawActions = Array.isArray(entry.available_actions)
      ? entry.available_actions
      : Array.isArray(entry.allowed_actions)
        ? entry.allowed_actions
        : null;
    const availableActions = rawActions
      ? rawActions.filter((item): item is string => typeof item === "string")
      : null;
    return [
      {
        runId,
        workflowId:
          readOptionalString(entry, "workflow_id") ??
          readOptionalString(entry, "workflow_version_id") ??
          "workflow",
        state: readString(entry, "state", "prepared"),
        revision: readNumber(entry, "revision", 1),
        availableActions,
      },
    ];
  });
  return { items, nextCursor };
}

function decodeWorkflowValidationReport(
  value: unknown,
  fallbackReportId: string,
): WorkflowValidationReportView {
  const rec = asRecord(value);
  const rawStatus = readString(rec, "status", "unknown").toLowerCase();
  const status: WorkflowValidationReportView["status"] =
    rawStatus === "valid" ? "valid" : rawStatus === "invalid" ? "invalid" : "unknown";
  const normalizedDigest = readOptionalString(rec, "normalized_digest");
  const diagnostics = Array.isArray(rec.diagnostics)
    ? rec.diagnostics.flatMap((entry) => {
        const d = asOptionalRecord(entry);
        if (!d) return [];
        return [
          {
            code: readString(d, "code", "DIAGNOSTIC"),
            severity: readString(d, "severity", "error"),
            pointer: readString(d, "pointer", ""),
            message: readString(d, "message", ""),
            suggestion: readOptionalString(d, "suggestion"),
          },
        ];
      })
    : [];
  return {
    validationReportId: readOptionalString(rec, "validation_report_id") ?? fallbackReportId,
    status,
    normalizedDigest,
    draftRevision: readOptionalNumber(rec, "draft_revision"),
    diagnostics,
  };
}

const MAX_EXPECTED_PREV_VERSION = 4_294_967_295;

function isValidExpectedPrevVersion(value: number): boolean {
  return Number.isInteger(value) && value >= 0 && value <= MAX_EXPECTED_PREV_VERSION;
}

function isValidWorkflowPublishId(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.startsWith(".") || trimmed.endsWith(".") || trimmed.includes("..")) {
    return false;
  }
  return trimmed.split(".").every((segment) => segment.length > 0 && !/\s/.test(segment));
}

function extractWorkflowValidationReportId(
  receipt: { readonly result_ref?: string | null; readonly aggregate_id: string },
  fallbackId: string,
): string {
  const rawRef = receipt.result_ref?.trim() ?? "";
  const stripped = rawRef.startsWith("workflow-validation:")
    ? rawRef.slice("workflow-validation:".length).trim()
    : rawRef;
  if (isValidUuid(stripped)) return stripped;
  if (isValidUuid(receipt.aggregate_id)) return receipt.aggregate_id;
  return fallbackId;
}

function decodeWorkflowSimulationView(value: unknown, fallbackId: string): WorkflowSimulationView {
  const rec = asRecord(value);
  const traceRec = asOptionalRecord(rec.trace);
  const steps = traceRec?.steps;
  const visited = Array.isArray(steps)
    ? steps.flatMap((step: unknown) => {
        const id = readOptionalString(asOptionalRecord(step) ?? {}, "node_id");
        return id ? [id] : [];
      })
    : [];
  // AUI-2938 : lire explicitement trace.completion_satisfied séparément de result_status.
  const completionSatisfied =
    typeof traceRec?.completion_satisfied === "boolean" ? traceRec.completion_satisfied : null;
  const failureCode = traceRec ? readOptionalString(traceRec, "failure_code") : null;
  const keys = asOptionalRecord(rec.assumptions)?.fixture_keys;
  const fixtureKeys = Array.isArray(keys)
    ? keys.filter((k: unknown): k is string => typeof k === "string" && k.length > 0)
    : [];
  const unexploredBranches = Array.isArray(rec.unexplored_branches)
    ? rec.unexplored_branches.filter((b): b is string => typeof b === "string")
    : [];
  const limitations = Array.isArray(rec.limitations)
    ? rec.limitations.filter((l): l is string => typeof l === "string" && l.length > 0)
    : [];
  return {
    simulationId: readOptionalString(rec, "simulation_id") ?? fallbackId,
    resultStatus: readOptionalString(rec, "result_status") ?? "unknown",
    completionSatisfied,
    failureCode,
    exploredPathsCount: readNumber(rec, "explored_paths_count", 0),
    maxPaths: readOptionalNumber(rec, "max_paths"),
    fixtureKeys,
    visited,
    unexploredBranches,
    limitations,
  };
}

// AUI-2940 : extrait les chemins de collections /input/... attendus par les boucles for_each.
function extractForEachInputPaths(doc: WorkflowDocument | null): string[] {
  if (!doc) return [];
  const root = asOptionalRecord(doc.body);
  if (!root) return [];
  const found = new Set<string>();
  const visit = (node: unknown) => {
    const rec = asOptionalRecord(node);
    if (!rec) return;
    if (rec.kind === "for_each") {
      const itemsRec = asOptionalRecord(rec.items);
      const rawPath =
        (itemsRec && readOptionalString(itemsRec, "path")) ?? readOptionalString(rec, "items_path");
      if (rawPath && rawPath.startsWith("/input/")) {
        found.add(rawPath);
      }
    }
    for (const key of ["steps", "branches"]) {
      const arr = rec[key];
      if (Array.isArray(arr)) arr.forEach(visit);
    }
    if (Array.isArray(rec.cases)) {
      rec.cases.forEach((c) => {
        visit(asOptionalRecord(c)?.then);
      });
    }
    visit(rec.otherwise);
    visit(rec.body);
    visit(rec.after_batch);
  };
  visit(root);
  return [...found];
}

const FORBIDDEN_POINTER_SEGMENTS = new Set(["__proto__", "constructor", "prototype"]);

function setNestedPointer(
  target: Record<string, unknown>,
  pointer: string,
  value: unknown,
): string | null {
  if (!pointer.startsWith("/")) {
    return t("ui.spaces.WorkflowDraftsSection.chemin_collection_incompatible", { p0: pointer });
  }
  const rawSegments = pointer.slice(1).split("/");
  if (rawSegments.length === 0) {
    return t("ui.spaces.WorkflowDraftsSection.chemin_collection_incompatible", { p0: pointer });
  }
  const segments: string[] = [];
  for (const part of rawSegments) {
    if (/~(?![01])/u.test(part)) {
      return t("ui.spaces.WorkflowDraftsSection.chemin_collection_incompatible", { p0: pointer });
    }
    const decoded = part.replaceAll("~1", "/").replaceAll("~0", "~");
    if (FORBIDDEN_POINTER_SEGMENTS.has(decoded)) {
      return t("ui.spaces.WorkflowDraftsSection.chemin_collection_incompatible", { p0: pointer });
    }
    segments.push(decoded);
  }
  let current: Record<string, unknown> = target;
  for (let i = 0; i < segments.length - 1; i += 1) {
    const key = segments[i] ?? "";
    if (Object.prototype.hasOwnProperty.call(current, key)) {
      const existing = asOptionalRecord(current[key]);
      if (!existing) {
        return t("ui.spaces.WorkflowDraftsSection.chemin_collection_incompatible", { p0: pointer });
      }
      current = existing;
    } else {
      const next: Record<string, unknown> = {};
      current[key] = next;
      current = next;
    }
  }
  const leaf = segments[segments.length - 1] ?? "";
  if (Object.prototype.hasOwnProperty.call(current, leaf)) {
    return t("ui.spaces.WorkflowDraftsSection.chemin_collection_incompatible", { p0: pointer });
  }
  current[leaf] = value;
  return null;
}

function computeLoopFixturesSignature(
  forEachPaths: readonly string[],
  overrides: ReadonlyMap<string, LoopFixtureEntry>,
): string {
  return JSON.stringify(
    forEachPaths.map((path) => {
      const entry = overrides.get(path);
      return [path, entry?.mode ?? "absent", entry?.mode === "custom" ? entry.jsonText : ""];
    }),
  );
}

function buildSimulationFixtures(
  forEachPaths: readonly string[],
  overrides: ReadonlyMap<string, LoopFixtureEntry>,
): { readonly fixtures: Record<string, unknown>; readonly error: string | null } {
  const fixtures: Record<string, unknown> = { results: { root: { status: "ok" } } };
  for (const path of forEachPaths) {
    const entry = overrides.get(path);
    if (!entry || entry.mode === "absent") continue;
    if (entry.mode === "empty") {
      const pointerError = setNestedPointer(fixtures, path, []);
      if (pointerError) {
        return { fixtures, error: pointerError };
      }
      continue;
    }
    try {
      const check = { unsafeNumber: false };
      const parsed: unknown = JSON.parse(entry.jsonText, (_key: string, value: unknown) => {
        if (
          typeof value === "number" &&
          (!Number.isFinite(value) || (Number.isInteger(value) && !Number.isSafeInteger(value)))
        ) {
          check.unsafeNumber = true;
        }
        return value;
      });
      if (check.unsafeNumber) {
        return {
          fixtures,
          error: t(
            "ui.components.WorkflowRunPreparationFields.nombre_json_non_representabl_890f8b",
          ),
        };
      }
      if (!Array.isArray(parsed)) {
        return {
          fixtures,
          error: t("ui.spaces.WorkflowDraftsSection.la_collection_de_test_p0_doi_f5f4ea", {
            p0: path,
          }),
        };
      }
      const pointerError = setNestedPointer(fixtures, path, parsed);
      if (pointerError) {
        return { fixtures, error: pointerError };
      }
    } catch {
      return {
        fixtures,
        error: `JSON invalide pour la collection de test ${path}.`,
      };
    }
  }
  return { fixtures, error: null };
}

function classifyDraftRunReceipt(
  receipt: unknown,
  expectedCommandId: string,
  expectedRunId: string,
): { readonly verdict: "applied" | "refused" | "inconclusive"; readonly rawState: string } {
  const outer = asOptionalRecord(receipt);
  if (!outer) return { verdict: "inconclusive", rawState: "inconnu" };
  const lineageStatus = readString(outer, "lineage_status");
  if (lineageStatus && lineageStatus !== "current") {
    return { verdict: "inconclusive", rawState: lineageStatus };
  }
  const rec = asOptionalRecord(outer.receipt) ?? outer;
  const receiptCommandId = readString(rec, "command_id").trim();
  if (!expectedCommandId || !receiptCommandId || receiptCommandId !== expectedCommandId) {
    return {
      verdict: "inconclusive",
      rawState: t("ui.spaces.WorkflowDraftsSection.commande_differente_1f71b6"),
    };
  }
  const receiptAggregateId = readString(rec, "aggregate_id").trim();
  if (!expectedRunId || !receiptAggregateId || receiptAggregateId !== expectedRunId) {
    return {
      verdict: "inconclusive",
      rawState: t("ui.spaces.WorkflowDraftsSection.execution_differente_d351c2"),
    };
  }
  const rawState = readString(rec, "state", "inconnu");
  const normalized = rawState.toLowerCase();
  if (
    normalized === "accepted" ||
    normalized === "applied" ||
    normalized === "completed" ||
    normalized === "succeeded"
  ) {
    return { verdict: "applied", rawState };
  }
  if (
    normalized === "rejected" ||
    normalized === "blocked" ||
    normalized === "refused" ||
    normalized === "failed"
  ) {
    return { verdict: "refused", rawState };
  }
  return { verdict: "inconclusive", rawState };
}

// AUI-4597 : dialogue modal accessible avec titre, focus initial sur l’action de conservation et restitution au déclencheur.
function WorkflowActionConfirmModal({
  open,
  title,
  description,
  ariaLabel,
  testId,
  onClose,
  feedback,
  children,
}: {
  readonly open: boolean;
  readonly title: string;
  readonly description: string;
  readonly ariaLabel: string;
  readonly testId: string;
  readonly onClose: () => void;
  readonly feedback?: ReactNode;
  readonly children: (safeButtonRef: RefObject<HTMLButtonElement | null>) => ReactNode;
}) {
  useI18n();
  const openerRef = useRef<HTMLElement | null>(null);
  const safeButtonRef = useRef<HTMLButtonElement | null>(null);
  const wasOpenRef = useRef(false);

  useEffect(() => {
    if (open && !wasOpenRef.current) {
      wasOpenRef.current = true;
      openerRef.current =
        document.activeElement instanceof HTMLElement ? document.activeElement : null;
      const frame = window.requestAnimationFrame(() => {
        safeButtonRef.current?.focus();
      });
      return () => {
        window.cancelAnimationFrame(frame);
      };
    }
    if (!open && wasOpenRef.current) {
      wasOpenRef.current = false;
      const opener = openerRef.current;
      openerRef.current = null;
      if (opener && opener.isConnected) {
        opener.focus();
      }
    }
    return undefined;
  }, [open]);

  useEffect(() => {
    if (!open) return undefined;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [onClose, open]);

  if (!open) return null;

  return (
    <ModalOverlay
      className="ui-modal-backdrop"
      isOpen={open}
      isDismissable
      onOpenChange={(nextOpen) => {
        if (!nextOpen) onClose();
      }}
    >
      <Modal className="ui-modal-shell ui-modal-sm">
        <Dialog
          role="alertdialog"
          className="ui-modal-dialog space-stack"
          aria-label={ariaLabel}
          data-testid={testId}
        >
          <div className="ui-modal-header">
            <div className="ui-modal-heading">
              <Heading slot="title" className="ui-modal-title">
                {title}
              </Heading>
            </div>
          </div>
          <div className="ui-modal-body space-stack">
            <p className="space-muted">{description}</p>
            {feedback}
          </div>
          <div className="ui-modal-footer space-actions">{children(safeButtonRef)}</div>
        </Dialog>
      </Modal>
    </ModalOverlay>
  );
}

function formatRunStateActionsHint(state: string): string | null {
  switch (state) {
    case "cancelling":
      return "Annulation déjà en cours sur cette exécution (état transitoire).";
    case "succeeded":
    case "failed":
    case "cancelled":
      return "Cette exécution est dans un état terminal : aucune commande de pilotage n’est disponible.";
    case "prepared":
    case "blocked":
      return "Pause et reprise ne sont pas disponibles dans cet état ; seule l’annulation reste possible.";
    default:
      return null;
  }
}

const INTENT_SUGGESTIONS = [
  "Classer des factures par date",
  "Compter les lignes de chaque tableau",
  "Rapprocher deux exports CSV",
];

export function WorkflowDraftsSection({
  transport,
  projectId: activeProject,
  onNavigateRuns,
  onMutation,
  initialIntent,
  intentRequest,
  sourceRef,
  createdDraft,
  onCreatedDraftConsumed,
  initialSnapshot,
  onLocalSnapshotChange,
  onIntentConsumed,
  refreshSignal = 0,
  restoredSnapshot,
  onRestoredSnapshotConsumed,
}: {
  transport: TransportAdapter;
  projectId: string | null;
  onNavigateRuns: () => void;
  onMutation?: () => void;
  initialIntent?: string;
  intentRequest?: number;
  sourceRef?: string;
  createdDraft?: {
    readonly id: string;
    readonly source: string;
    readonly nonce: number;
    readonly forceReplace?: boolean;
  };
  onCreatedDraftConsumed?: (nonce: number) => void;
  initialSnapshot?: LocalDraftSnapshot | null | undefined;
  onLocalSnapshotChange?: ((snapshot: LocalDraftSnapshot) => void) | undefined;
  onIntentConsumed?: ((intentKey: string) => void) | undefined;
  refreshSignal?: number;
  restoredSnapshot?: { readonly snapshot: LocalDraftSnapshot; readonly nonce: number } | undefined;
  onRestoredSnapshotConsumed?: ((nonce: number) => void) | undefined;
}) {
  const { t } = useI18n();
  const navigationTarget = useContext(NavigationTargetContext);
  const { dataWorkspaceScope, remoteSession } = useRuntimeContext();
  const readOnlySession = remoteSession?.read_only === true;
  const library = useRef<HTMLElement>(null);
  const handledNavigation = useRef<number | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [draftsAttempt, setDraftsAttempt] = useState(0);
  const lastRefreshSignalRef = useRef(refreshSignal);

  const urlDraftProjectMismatch = useMemo(() => {
    const fromUrlProject = readUrlSearchParam("draftProject");
    return Boolean(fromUrlProject && activeProject && fromUrlProject !== activeProject);
  }, [activeProject]);

  // AUI-4595 : conserver la référence ?draft= demandée tant que la lecture n’a pas abouti ou été abandonnée.
  const [requestedUrlDraftId, setRequestedUrlDraftId] = useState<string | null>(() => {
    if (initialSnapshot || createdDraft || urlDraftProjectMismatch) return null;
    const fromUrl = readUrlSearchParam("draft");
    return fromUrl && isValidUuid(fromUrl) ? fromUrl : null;
  });

  const [urlDraftLoadState, setUrlDraftLoadState] = useState<
    "idle" | "loading" | "loaded" | "error"
  >(() => (requestedUrlDraftId ? "loading" : "idle"));

  const [draftSource, setDraftSource] = useState(
    () => initialSnapshot?.draftSource ?? DEFAULT_WORKFLOW_DRAFT_SOURCE,
  );
  const [markdownExportFailed, setMarkdownExportFailed] = useState(false);
  const [oneClickPipelineBusy, setOneClickPipelineBusy] = useState(false);
  const [oneClickPipelineNotice, setOneClickPipelineNotice] = useState<string | null>(null);
  const [intent, setIntent] = useState(() => initialSnapshot?.intent ?? "");
  const [intentSource, setIntentSource] = useState<string | null>(
    () => initialSnapshot?.intentSource ?? null,
  );
  // AUI-5216 : restaurer le témoin de retouche manuelle d’une intention issue du chat.
  const [intentEditedFromChat, setIntentEditedFromChat] = useState(
    () => initialSnapshot?.intentEditedFromChat ?? false,
  );
  const [pendingIntentSuggestion, setPendingIntentSuggestion] = useState<string | null>(null);
  const [pendingIntent, setPendingIntent] = useState<{
    text: string;
    source: string | null;
  } | null>(null);
  const handledIntent = useRef<string | null>(null);

  const [stage, setStage] = useState<DraftStage>(() => {
    if (initialSnapshot) return initialSnapshot.stage;
    if (urlDraftProjectMismatch) return "goal";
    const fromUrl = readUrlSearchParam("draftStage");
    return fromUrl === "goal" ||
      fromUrl === "graph" ||
      fromUrl === "review" ||
      fromUrl === "publish"
      ? fromUrl
      : "goal";
  });

  const runControlLockRef = useRef(false);
  const [draftId, setDraftId] = useState(() => {
    if (initialSnapshot) return initialSnapshot.draftId;
    return requestedUrlDraftId ?? newUuid();
  });
  const latestDraftIdRef = useRef(draftId);
  latestDraftIdRef.current = draftId;

  const [draftReadBusy, setDraftReadBusy] = useState(false);
  const [draftReadError, setDraftReadError] = useState<string | null>(null);
  const [draftConflict, setDraftConflict] = useState<DraftConflictState | null>(null);
  const [dirty, setDirty] = useState(() => initialSnapshot?.dirty ?? false);
  const [published, setPublished] = useState(false);
  const [publishedSnapshot, setPublishedSnapshot] = useState<{
    readonly draftId: string;
    readonly revision: number;
    readonly source: string;
  } | null>(null);
  const [createAttemptFailed, setCreateAttemptFailed] = useState(false);
  const [libraryFilter, setLibraryFilter] = useState(
    () => readUrlSearchParam("workflowFilter") ?? "",
  );
  const [visibleCatalogCount, setVisibleCatalogCount] = useState(CATALOG_PAGE_SIZE);
  const [selectedVersion, setSelectedVersion] = useState<{ id: string; visible: boolean } | null>(
    () => {
      const versionFromUrl = readUrlSearchParam("workflowVersion");
      return versionFromUrl ? { id: versionFromUrl, visible: true } : null;
    },
  );

  const [draftRevision, setDraftRevision] = useState<number>(
    () => initialSnapshot?.draftRevision ?? 0,
  );
  const latestRevisionRef = useRef<number>(draftRevision);
  latestRevisionRef.current = draftRevision;

  // AUI-1186, AUI-3110, AUI-3111 & AUI-4595 : synchroniser ?draft (+ draftProject pour isoler par projet), ?draftStage, ?workflowFilter et retirer ?workflowVersion quand masqué.
  useUrlSearchParamSync({
    draft: draftRevision > 0 ? draftId : requestedUrlDraftId,
    draftProject:
      (draftRevision > 0 || requestedUrlDraftId !== null) && activeProject ? activeProject : null,
    draftStage: stage === "goal" ? null : stage,
    workflowFilter: libraryFilter.trim() || null,
    workflowVersion: selectedVersion?.visible ? selectedVersion.id : null,
  });

  const expert = useRef<HTMLDetailsElement>(null);
  const sourceEditor = useRef<HTMLTextAreaElement>(null);
  const draftEpoch = useRef(0);
  const simulationFixtureEpochRef = useRef(0);
  const lastSubmittedFixturesSignatureRef = useRef<string | null>(null);
  const lastSubmittedFixturesEpochRef = useRef(0);
  const pendingCommittedImportRef = useRef<{
    readonly draftId: string;
    readonly source: string;
    readonly workflowId: string;
    readonly expectedPrevVersion: number;
  } | null>(null);
  const pendingValidateAfterSaveRef = useRef(false);
  const pendingSimulateAfterValidateRef = useRef(false);
  const [pendingSaveConsentIntent, setPendingSaveConsentIntent] = useState<
    "validate" | "simulate" | null
  >(null);
  const [dryRunVisible, setDryRunVisible] = useState(false);
  const [dryRunMissingProjectError, setDryRunMissingProjectError] = useState<string | null>(null);
  const [selectedEditorPath, setSelectedEditorPath] = useState<string | null>(null);
  const [validationReportId, setValidationReportId] = useState("");
  const [normalizedDigest, setNormalizedDigest] = useState("");
  const [workflowId, setWorkflowId] = useState(() => initialSnapshot?.workflowId ?? "wf.sample");
  const [expectedPrevVersion, setExpectedPrevVersion] = useState(
    () => initialSnapshot?.expectedPrevVersion ?? 0,
  );
  const projectScopeRef = useRef(activeProject);
  projectScopeRef.current = activeProject;
  const oneClickLockRef = useRef(false);
  const [selectedRunId, setSelectedRunId] = useState<string | null>(null);
  const [confirmCancelRunId, setConfirmCancelRunId] = useState<string | null>(null);
  const [validationReport, setValidationReport] = useState<WorkflowValidationReportView | null>(
    null,
  );
  const [validationReadNotice, setValidationReadNotice] = useState<string | null>(null);
  const [simulationView, setSimulationView] = useState<WorkflowSimulationView | null>(null);
  const [simulationFixturesSignature, setSimulationFixturesSignature] = useState<string | null>(
    null,
  );
  const [simulationFixturesEpoch, setSimulationFixturesEpoch] = useState<number | null>(null);
  const [loopFixturesEpoch, setLoopFixturesEpoch] = useState(0);
  const [simulationReadError, setSimulationReadError] = useState<string | null>(null);
  // AUI-4591 : isoler les données d’essai par brouillon et workflow_id dans une Map.
  const [loopFixturesByDraft, setLoopFixturesByDraft] = useState<
    ReadonlyMap<string, ReadonlyMap<string, LoopFixtureEntry>>
  >(() => new Map());
  const [loopFixtureError, setLoopFixtureError] = useState<string | null>(null);
  const [runControlFeedbackByRun, setRunControlFeedbackByRun] = useState<
    ReadonlyMap<string, RunControlFeedbackState>
  >(() => new Map());
  const [runControlBusy, setRunControlBusy] = useState(false);

  // Confirmations AUI-0779 (modèle), AUI-1180 (Nouveau brouillon), AUI-4589 (Import JSON), AUI-4590 (Retour conflit), AUI-4496 (Brouillon créé)
  const [pendingPresetReplace, setPendingPresetReplace] = useState<WorkflowTierPresetSpec | null>(
    null,
  );
  const [confirmResetOpen, setConfirmResetOpen] = useState(false);
  const [pendingImportReplace, setPendingImportReplace] = useState<string | null>(null);
  const [pendingSwitchDraft, setPendingSwitchDraft] = useState<{
    readonly targetDraftId: string;
    readonly label: string;
  } | null>(null);
  const [pendingCreatedDraftReplace, setPendingCreatedDraftReplace] = useState<{
    readonly id: string;
    readonly source: string;
    readonly nonce: number;
  } | null>(null);
  // AUI-5215 : retour explicite sur le téléchargement de sauvegarde locale (.json) dans les dialogues de remplacement.
  const [backupDownloadStatus, setBackupDownloadStatus] = useState<"idle" | "started" | "failed">(
    "idle",
  );
  const activeBackupDialogKey = pendingPresetReplace
    ? `preset:${pendingPresetReplace.id}`
    : confirmResetOpen
      ? "reset"
      : pendingImportReplace !== null
        ? "import"
        : pendingSwitchDraft
          ? `switch:${pendingSwitchDraft.targetDraftId}`
          : pendingCreatedDraftReplace
            ? `created:${pendingCreatedDraftReplace.id}:${String(pendingCreatedDraftReplace.nonce)}`
            : null;
  useEffect(() => {
    setBackupDownloadStatus("idle");
  }, [activeBackupDialogKey]);

  // Signale au parent (WorkflowsSpace) l’instantané local pour AUI-0941 & AUI-5216 (sauf pendant la lecture initiale ?draft=).
  useEffect(() => {
    if (urlDraftLoadState === "loading" || urlDraftLoadState === "error") return;
    onLocalSnapshotChange?.({
      draftId,
      draftRevision,
      draftSource,
      workflowId,
      expectedPrevVersion,
      dirty,
      stage,
      intent,
      intentSource,
      intentEditedFromChat,
    });
  }, [
    dirty,
    draftId,
    draftRevision,
    draftSource,
    expectedPrevVersion,
    intent,
    intentEditedFromChat,
    intentSource,
    onLocalSnapshotChange,
    stage,
    urlDraftLoadState,
    workflowId,
  ]);

  useEffect(() => {
    if (!initialIntent?.trim()) return;
    const key = `${String(intentRequest ?? 0)}:${initialIntent}`;
    if (handledIntent.current === key) return;
    handledIntent.current = key;
    if (draftRevision === 0 && !dirty) {
      setIntent(initialIntent);
      setIntentSource(sourceRef ?? null);
      setIntentEditedFromChat(false);
      setStage("goal");
    } else {
      setPendingIntent({ text: initialIntent, source: sourceRef ?? null });
    }
    onIntentConsumed?.(key);
  }, [initialIntent, intentRequest, sourceRef, draftRevision, dirty, onIntentConsumed]);

  const projectReq = useMemo<GuiQueryInput | null>(
    () => (activeProject ? { project_id: activeProject, payload: {} } : null),
    [activeProject],
  );
  const workflowsRead = useProgressiveWorkflowPages(
    transport,
    projectReq,
    decodeWorkflows,
    mergeWorkflowRows,
    attempt,
  );

  // AUI-1176 & AUI-4593 : lecture paginée de ListRuns distinguant chargement, erreur (en conservant la liste) et vide.
  const [runs, setRuns] = useState<readonly RunSummaryRow[]>([]);
  const [runsNextCursor, setRunsNextCursor] = useState<string | null>(null);
  const [runsStatus, setRunsStatus] = useState<"idle" | "loading" | "ready" | "error">("idle");
  const [runsError, setRunsError] = useState<string | null>(null);
  const [runsLoadMoreError, setRunsLoadMoreError] = useState<string | null>(null);
  const [runsAttempt, setRunsAttempt] = useState(0);
  const [runsLoadingMore, setRunsLoadingMore] = useState(false);
  const runsProjectRef = useRef<string | null>(activeProject);
  // AUI-5214 : associer chaque chargement supplémentaire au projet, à la génération et au curseur actifs.
  const runsEpochRef = useRef(0);
  const runsCursorRef = useRef<string | null>(null);
  runsCursorRef.current = runsNextCursor;

  useEffect(() => {
    const epoch = ++runsEpochRef.current;
    setRunsLoadingMore(false);
    if (!activeProject) {
      runsProjectRef.current = null;
      runsCursorRef.current = null;
      setRuns([]);
      setRunsNextCursor(null);
      setRunsStatus("idle");
      setRunsError(null);
      setRunsLoadMoreError(null);
      return;
    }
    if (runsProjectRef.current !== activeProject) {
      runsProjectRef.current = activeProject;
      runsCursorRef.current = null;
      setRuns([]);
      setRunsNextCursor(null);
    }
    let active = true;
    setRunsStatus("loading");
    setRunsError(null);
    setRunsLoadMoreError(null);
    void transport
      .executeQuery("ListRuns", { project_id: activeProject, payload: { page_size: 25 } })
      .then((resp) => {
        if (!active || runsEpochRef.current !== epoch) return;
        const page = decodeRunListPage(resp.result);
        runsCursorRef.current = page.nextCursor;
        setRuns(page.items);
        setRunsNextCursor(page.nextCursor);
        setRunsStatus("ready");
      })
      .catch((err: unknown) => {
        if (!active || runsEpochRef.current !== epoch) return;
        setRunsError(extractErrorDetails(err).message);
        setRunsStatus("error");
      });
    return () => {
      active = false;
      runsEpochRef.current += 1;
    };
  }, [activeProject, attempt, runsAttempt, transport]);

  const loadMoreRuns = useCallback(async () => {
    const requestedProject = activeProject;
    const requestedCursor = runsNextCursor;
    if (!requestedProject || !requestedCursor || runsLoadingMore || runsStatus === "loading")
      return;
    const requestedEpoch = runsEpochRef.current;
    setRunsLoadingMore(true);
    setRunsLoadMoreError(null);
    try {
      const resp = await transport.executeQuery("ListRuns", {
        project_id: requestedProject,
        payload: { page_size: 25, opaque_cursor: requestedCursor },
      });
      if (
        runsEpochRef.current !== requestedEpoch ||
        runsProjectRef.current !== requestedProject ||
        runsCursorRef.current !== requestedCursor
      ) {
        return;
      }
      const page = decodeRunListPage(resp.result);
      runsCursorRef.current = page.nextCursor;
      setRuns((prev) => {
        const seen = new Set(prev.map((r) => r.runId));
        return [...prev, ...page.items.filter((r) => !seen.has(r.runId))];
      });
      setRunsNextCursor(page.nextCursor);
      setRunsStatus("ready");
    } catch (err: unknown) {
      if (
        runsEpochRef.current !== requestedEpoch ||
        runsProjectRef.current !== requestedProject ||
        runsCursorRef.current !== requestedCursor
      ) {
        return;
      }
      setRunsLoadMoreError(extractErrorDetails(err).message);
    } finally {
      if (runsEpochRef.current === requestedEpoch) {
        setRunsLoadingMore(false);
      }
    }
  }, [activeProject, runsLoadingMore, runsNextCursor, runsStatus, transport]);

  useEffect(() => {
    if (
      navigationTarget?.kind !== "workflow" ||
      navigationTarget.projectId !== activeProject ||
      !navigationTarget.id ||
      workflowsRead.state !== "ready"
    )
      return;
    if (handledNavigation.current === navigationTarget.nonce) return;
    const matching = navigationTarget.workflowVersionId
      ? workflowsRead.data.find((row) => row.versionId === navigationTarget.workflowVersionId)
      : workflowsRead.data
          .filter((row) => row.versionId === navigationTarget.id || row.id === navigationTarget.id)
          .sort((left, right) => right.version - left.version)[0];
    if (!matching?.versionId) {
      setSelectedVersion(null);
      return;
    }
    handledNavigation.current = navigationTarget.nonce;
    setLibraryFilter(matching.id);
    setSelectedVersion({ id: matching.versionId, visible: true });
    library.current?.focus();
  }, [navigationTarget, activeProject, workflowsRead]);

  const refresh = useCallback(() => {
    setAttempt((n) => n + 1);
    setDraftsAttempt((n) => n + 1);
  }, []);

  useEffect(() => {
    if (refreshSignal !== lastRefreshSignalRef.current) {
      lastRefreshSignalRef.current = refreshSignal;
      refresh();
    }
  }, [refresh, refreshSignal]);

  const refreshDraftsOnly = useCallback(() => {
    setDraftsAttempt((n) => n + 1);
  }, []);

  const draftsReq = useMemo<GuiQueryInput | null>(
    () =>
      activeProject
        ? { project_id: activeProject, payload: { visibility: "draft", page_size: 50 } }
        : null,
    [activeProject],
  );
  const draftsRead = useProgressiveWorkflowPages(
    transport,
    draftsReq,
    decodeDrafts,
    mergeDraftsPage,
    draftsAttempt,
  );
  const actionCatalogue =
    draftsRead.state === "ready"
      ? draftsRead.data.actionCatalogue
      : draftsRead.previousData?.actionCatalogue;

  const clearValidation = useCallback(() => {
    draftEpoch.current += 1;
    pendingSimulateAfterValidateRef.current = false;
    setValidationReport(null);
    setValidationReportId("");
    setNormalizedDigest("");
    setValidationReadNotice(null);
    setSimulationView(null);
    setSimulationFixturesSignature(null);
    setSimulationFixturesEpoch(null);
    setSimulationReadError(null);
    setLoopFixtureError(null);
    setDryRunVisible(false);
    setDryRunMissingProjectError(null);
    setPendingSaveConsentIntent(null);
    setPublished(false);
  }, []);

  const resetDraft = useCallback(() => {
    const previousContextKey = `${latestDraftIdRef.current}::${workflowId}`;
    setLoopFixturesByDraft((prev) => {
      if (!prev.has(previousContextKey)) return prev;
      const next = new Map(prev);
      next.delete(previousContextKey);
      return next;
    });
    setMarkdownExportFailed(false);
    setStage("goal");
    const freshDraftId = newUuid();
    latestDraftIdRef.current = freshDraftId;
    setDraftId(freshDraftId);
    latestRevisionRef.current = 0;
    setDraftRevision(0);
    setDraftSource(DEFAULT_WORKFLOW_DRAFT_SOURCE);
    setWorkflowId("wf.sample");
    setExpectedPrevVersion(0);
    setDirty(false);
    setCreateAttemptFailed(false);
    setSelectedEditorPath(null);
    setDraftReadError(null);
    setDraftConflict(null);
    // AUI-1195 : vider le texte d’objectif avec sa provenance lors d’un nouveau brouillon.
    setIntent("");
    setIntentSource(null);
    setIntentEditedFromChat(false);
    setPendingIntentSuggestion(null);
    setRequestedUrlDraftId(null);
    setUrlDraftLoadState("idle");
    setPublishedSnapshot(null);
    pendingValidateAfterSaveRef.current = false;
    clearValidation();
  }, [clearValidation, workflowId]);

  const loadDraft = useCallback(
    async (target: string, revision?: number, options?: { readonly fromUrl?: boolean }) => {
      if (!activeProject) return;
      if (!options?.fromUrl && draftReadBusy) return;
      setDraftReadBusy(true);
      const loadEpoch = ++draftEpoch.current;
      setDraftReadError(null);
      try {
        const { result } = await transport.executeQuery("GetWorkflowDraft", {
          project_id: activeProject,
          payload: { draft_id: target },
        });
        if (draftEpoch.current !== loadEpoch) return;
        const row = asRecord(result);
        const latestRevision = readOptionalNumber(row, "revision");
        if (
          row.project_id !== activeProject ||
          row.draft_id !== target ||
          latestRevision === null ||
          latestRevision < 1 ||
          (revision !== undefined && latestRevision !== revision) ||
          typeof row.text !== "string"
        ) {
          throw new Error(t("ui.spaces.WorkflowDraftsSection.le_brouillon_relu_ne_corresp_9463b6"));
        }
        const loadedText = row.text;
        const source = parseWorkflowSource(loadedText);
        latestDraftIdRef.current = target;
        setDraftId(target);
        latestRevisionRef.current = latestRevision;
        setDraftRevision(latestRevision);
        setDraftSource(loadedText);
        setWorkflowId(readString(source ?? {}, "workflow_id"));
        setExpectedPrevVersion(Math.max(0, readNumber(source ?? {}, "version", 1) - 1));
        setDirty(false);
        setCreateAttemptFailed(false);
        setSelectedEditorPath(null);
        setRequestedUrlDraftId(null);
        setUrlDraftLoadState("loaded");
        setPublishedSnapshot((prev) =>
          prev && prev.draftId === target && prev.revision === latestRevision ? prev : null,
        );
        // AUI-1172 & AUI-1173 : rattacher la relecture au conflit du MÊME brouillon uniquement.
        setDraftConflict((prev) => {
          if (!prev) return null;
          if (prev.projectId === activeProject && prev.draftId === target) {
            return {
              ...prev,
              reloadedServerText: loadedText,
              reloadedRevision: latestRevision,
            };
          }
          return prev;
        });
        clearValidation();
        if (!options?.fromUrl) {
          setStage("graph");
        } else {
          setStage((currentStage) => (currentStage === "goal" ? "graph" : currentStage));
        }
      } catch (error) {
        if (draftEpoch.current !== loadEpoch) return;
        setDraftReadError(extractErrorDetails(error).message);
        if (options?.fromUrl) {
          setUrlDraftLoadState("error");
        }
      } finally {
        setDraftReadBusy(false);
      }
    },
    [activeProject, clearValidation, draftReadBusy, transport, t],
  );

  // AUI-3110 & AUI-4595 : relire automatiquement le brouillon ciblé par ?draft=<uuid> au montage sans afficher wf.sample.
  const urlDraftRequestedRef = useRef<string | null>(null);
  useEffect(() => {
    if (!requestedUrlDraftId || !activeProject) return;
    if (urlDraftRequestedRef.current === `${activeProject}:${requestedUrlDraftId}`) return;
    urlDraftRequestedRef.current = `${activeProject}:${requestedUrlDraftId}`;
    void loadDraft(requestedUrlDraftId, undefined, { fromUrl: true });
  }, [activeProject, loadDraft, requestedUrlDraftId]);

  const definition = useMemo(() => parseWorkflowSource(draftSource), [draftSource]);
  const forEachInputPaths = useMemo(() => extractForEachInputPaths(definition), [definition]);
  const loopFixtureContextKey = `${draftId}::${workflowId}`;
  const activeLoopFixtures = useMemo<ReadonlyMap<string, LoopFixtureEntry>>(
    () => loopFixturesByDraft.get(loopFixtureContextKey) ?? new Map(),
    [loopFixtureContextKey, loopFixturesByDraft],
  );
  const currentFixturesSignature = useMemo(
    () => computeLoopFixturesSignature(forEachInputPaths, activeLoopFixtures),
    [activeLoopFixtures, forEachInputPaths],
  );
  const forEachPathsRef = useRef<readonly string[]>(forEachInputPaths);
  forEachPathsRef.current = forEachInputPaths;
  const loopFixturesRef = useRef<ReadonlyMap<string, LoopFixtureEntry>>(activeLoopFixtures);
  loopFixturesRef.current = activeLoopFixtures;

  const updateLoopFixture = useCallback(
    (path: string, entry: LoopFixtureEntry) => {
      simulationFixtureEpochRef.current += 1;
      setLoopFixturesEpoch(simulationFixtureEpochRef.current);
      setLoopFixtureError(null);
      setLoopFixturesByDraft((prev) => {
        const next = new Map(prev);
        const existingForDraft = new Map(prev.get(loopFixtureContextKey) ?? []);
        existingForDraft.set(path, entry);
        next.set(loopFixtureContextKey, existingForDraft);
        return next;
      });
    },
    [loopFixtureContextKey],
  );

  const simulationIsStale =
    simulationView !== null &&
    ((simulationFixturesSignature !== null &&
      simulationFixturesSignature !== currentFixturesSignature) ||
      (simulationFixturesEpoch !== null && simulationFixturesEpoch !== loopFixturesEpoch));

  const cmd = useWorkflowCommand(
    activeProject,
    transport,
    (op, receipt) => {
      if (op === "DraftWorkflowFromIntent") {
        const currentDraftId = latestDraftIdRef.current;
        if (receipt.aggregate_id === currentDraftId && receipt.new_revision > 0) {
          void loadDraft(currentDraftId, receipt.new_revision);
        } else {
          setDraftReadError("Le reçu ne correspond pas au brouillon demandé.");
        }
      } else if (
        op === "CreateWorkflowDraft" ||
        op === "SaveWorkflowDraft" ||
        op === "NormalizeWorkflowDraft"
      ) {
        const committedImport =
          op === "CreateWorkflowDraft" &&
          pendingCommittedImportRef.current?.draftId === receipt.aggregate_id
            ? pendingCommittedImportRef.current
            : null;
        if (committedImport) {
          pendingCommittedImportRef.current = null;
          latestDraftIdRef.current = committedImport.draftId;
          setDraftId(committedImport.draftId);
          setDraftSource(committedImport.source);
          setWorkflowId(committedImport.workflowId);
          setExpectedPrevVersion(committedImport.expectedPrevVersion);
          setSelectedEditorPath(null);
          setDraftReadError(null);
          setDraftConflict(null);
          setRequestedUrlDraftId(null);
          setUrlDraftLoadState("idle");
          setStage("graph");
        }
        const rev = receipt.new_revision > 0 ? receipt.new_revision : 1;
        latestRevisionRef.current = rev;
        setDraftRevision(rev);
        setDirty(false);
        setCreateAttemptFailed(false);
        const keepDryRun = pendingValidateAfterSaveRef.current;
        const keepSimChain = pendingSimulateAfterValidateRef.current;
        clearValidation();
        if (keepDryRun) setDryRunVisible(true);
        if (keepSimChain) pendingSimulateAfterValidateRef.current = true;
        if (op === "NormalizeWorkflowDraft") {
          void loadDraft(latestDraftIdRef.current, rev);
        }
      } else if (op === "ValidateWorkflowDraft") {
        const validationEpoch = ++draftEpoch.current;
        const shouldSimulateAfter = pendingSimulateAfterValidateRef.current;
        pendingSimulateAfterValidateRef.current = false;
        const refId = receipt.result_ref?.startsWith("workflow-validation:")
          ? receipt.result_ref.slice("workflow-validation:".length).trim()
          : "";
        const reportId = isValidUuid(refId)
          ? refId
          : isValidUuid(receipt.aggregate_id)
            ? receipt.aggregate_id
            : "";
        if (reportId) {
          setValidationReportId(reportId);
          setValidationReadNotice(null);
          if (activeProject) {
            void transport
              .executeQuery("GetWorkflowValidation", {
                project_id: activeProject,
                payload: { validation_report_id: reportId },
              })
              .then((resp) => {
                if (draftEpoch.current !== validationEpoch) return;
                const report = asRecord(resp.result);
                if (
                  report.project_id !== activeProject ||
                  report.draft_id !== latestDraftIdRef.current ||
                  report.draft_revision !== latestRevisionRef.current ||
                  report.validation_report_id !== reportId
                ) {
                  throw new Error("Le rapport ne correspond pas à la révision du brouillon.");
                }
                const decoded = decodeWorkflowValidationReport(report, reportId);
                setValidationReport(decoded);
                if (
                  decoded.status === "valid" &&
                  decoded.normalizedDigest &&
                  /^sha256:[0-9a-f]{64}$/.test(decoded.normalizedDigest)
                ) {
                  setNormalizedDigest(decoded.normalizedDigest);
                  if (shouldSimulateAfter) {
                    const built = buildSimulationFixtures(
                      forEachPathsRef.current,
                      loopFixturesRef.current,
                    );
                    if (built.error) {
                      setLoopFixtureError(built.error);
                    } else {
                      setLoopFixtureError(null);
                      lastSubmittedFixturesSignatureRef.current = computeLoopFixturesSignature(
                        forEachPathsRef.current,
                        loopFixturesRef.current,
                      );
                      lastSubmittedFixturesEpochRef.current = simulationFixtureEpochRef.current;
                      void cmd.submit("SimulateWorkflow", {
                        projectId: activeProject,
                        aggregateId: newUuid(),
                        expectedRevision: 0,
                        payload: {
                          draft_id: latestDraftIdRef.current,
                          validation_report_id: reportId,
                          scenario_name: "default",
                          seed: 42,
                          max_paths: 8,
                          fixtures: built.fixtures,
                        },
                      });
                    }
                  }
                } else if (decoded.status !== "valid") {
                  setNormalizedDigest("");
                }
              })
              .catch((err: unknown) => {
                if (draftEpoch.current !== validationEpoch) return;
                setValidationReadNotice(
                  `Impossible de lire le rapport de validation. ${extractErrorDetails(err).message}`,
                );
              });
          }
        }
      } else if (op === "SimulateWorkflow") {
        const simulationEpoch = ++draftEpoch.current;
        const capturedFixtureEpoch = lastSubmittedFixturesEpochRef.current;
        const capturedFixtureSignature =
          lastSubmittedFixturesSignatureRef.current ??
          computeLoopFixturesSignature(forEachPathsRef.current, loopFixturesRef.current);
        const simId = receipt.result_ref?.startsWith("workflow-simulation:")
          ? receipt.result_ref.slice("workflow-simulation:".length).trim()
          : "";
        const expectedSimId =
          simId || (isValidUuid(receipt.aggregate_id) ? receipt.aggregate_id : "");
        const expectedValId = validationReportId.trim();
        setSimulationReadError(null);
        setSimulationView(null);
        const currentDraftId = latestDraftIdRef.current;
        if (activeProject && (simId || currentDraftId)) {
          void transport
            .executeQuery("GetWorkflowSimulation", {
              project_id: activeProject,
              payload: simId ? { simulation_id: simId } : { draft_id: currentDraftId },
            })
            .then((resp) => {
              if (
                draftEpoch.current === simulationEpoch &&
                simulationFixtureEpochRef.current === capturedFixtureEpoch
              ) {
                const simRec = asRecord(resp.result);
                const respSimId = readOptionalString(simRec, "simulation_id");
                const respProjectId = readOptionalString(simRec, "project_id");
                const respDraftId = readOptionalString(simRec, "draft_id");
                const respValId = readOptionalString(simRec, "validation_report_id");
                if (
                  (expectedSimId && respSimId !== null && respSimId !== expectedSimId) ||
                  (respProjectId !== null && respProjectId !== activeProject) ||
                  (respDraftId !== null && respDraftId !== currentDraftId) ||
                  (expectedValId && respValId !== null && respValId !== expectedValId)
                ) {
                  throw new Error("La trace de simulation ne correspond pas à la demande.");
                }
                setSimulationView(
                  decodeWorkflowSimulationView(resp.result, simId || currentDraftId),
                );
                setSimulationFixturesSignature(capturedFixtureSignature);
                setSimulationFixturesEpoch(capturedFixtureEpoch);
              }
            })
            .catch((err: unknown) => {
              const msg = extractErrorDetails(err).message;
              if (
                draftEpoch.current === simulationEpoch &&
                simulationFixtureEpochRef.current === capturedFixtureEpoch
              ) {
                setSimulationReadError(msg);
              }
            });
        }
      } else if (op === "PublishWorkflowVersion") {
        setPublished(true);
        setPublishedSnapshot({
          draftId: latestDraftIdRef.current,
          revision: latestRevisionRef.current,
          source: draftSource,
        });
        onMutation?.();
      }
      refresh();
    },
    (op, details) => {
      if (op === "SaveWorkflowDraft" && details.code === "RevisionConflict" && activeProject) {
        setDraftConflict({
          projectId: activeProject,
          draftId: latestDraftIdRef.current,
          failedRevision: latestRevisionRef.current,
          localText: draftSource,
          reloadedServerText: null,
          reloadedRevision: null,
        });
        setDraftReadError(
          "Le brouillon a changé depuis votre ouverture. Relisez sa version enregistrée avant de sauvegarder. Vos modifications locales sont conservées ci-dessous.",
        );
      } else if (op === "CreateWorkflowDraft") {
        if (pendingCommittedImportRef.current) {
          pendingCommittedImportRef.current = null;
          setDraftReadError(
            `L’import JSON n’a pas pu être créé (${details.message}) : votre brouillon local précédent est conservé.`,
          );
        } else {
          setCreateAttemptFailed(true);
        }
      }
    },
  );

  // AUI-1174 : aucune présélection silencieuse ni bascule involontaire vers runs[0] si la cible disparaît.
  const selectedRun = useMemo(() => {
    if (!selectedRunId) return null;
    return runs.find((r) => r.runId === selectedRunId) ?? null;
  }, [runs, selectedRunId]);
  const selectedRunMissing = selectedRunId !== null && selectedRun === null;

  useEffect(() => {
    if (confirmCancelRunId && selectedRun?.runId !== confirmCancelRunId) {
      setConfirmCancelRunId(null);
    }
  }, [confirmCancelRunId, selectedRun]);

  const activeRunFeedback = selectedRun
    ? (runControlFeedbackByRun.get(selectedRun.runId) ?? null)
    : null;
  const unresolvedUnknownRuns = useMemo(
    () =>
      Array.from(runControlFeedbackByRun.entries()).filter(
        ([, fb]) => fb.kind === "outcome_unknown",
      ),
    [runControlFeedbackByRun],
  );
  const displayedRunFeedback: {
    readonly runId: string;
    readonly feedback: RunControlFeedbackState;
  } | null = activeRunFeedback
    ? { runId: selectedRun?.runId ?? "", feedback: activeRunFeedback }
    : unresolvedUnknownRuns[0]
      ? { runId: unresolvedUnknownRuns[0][0], feedback: unresolvedUnknownRuns[0][1] }
      : null;

  const sendRunControlWithRetry = useCallback(
    async (op: "PauseRun" | "ResumeRun" | "CancelRun", targetRun: RunSummaryRow) => {
      if (!activeProject || runControlLockRef.current) return;
      if (runControlFeedbackByRun.get(targetRun.runId)?.kind === "outcome_unknown") return;
      runControlLockRef.current = true;
      setRunControlBusy(true);
      const setTargetFeedback = (
        next:
          | RunControlFeedbackState
          | ((prev: RunControlFeedbackState | null) => RunControlFeedbackState | null),
      ) => {
        setRunControlFeedbackByRun((prev) => {
          const currentFb = prev.get(targetRun.runId) ?? null;
          const resolved = typeof next === "function" ? next(currentFb) : next;
          const updated = new Map(prev);
          if (resolved === null) {
            updated.delete(targetRun.runId);
          } else {
            updated.set(targetRun.runId, resolved);
          }
          return updated;
        });
      };
      try {
        await executeRunControlWithRetry(transport, {
          op,
          projectId: activeProject,
          runId: targetRun.runId,
          initialRevision: targetRun.revision,
          reason:
            op === "CancelRun"
              ? t("ui.spaces.WorkflowDraftsSection.annulation_demandee_depuis_w_0968db")
              : op === "PauseRun"
                ? t("ui.spaces.WorkflowDraftsSection.pause_demandee_depuis_workfl_d39a0e")
                : t("ui.spaces.WorkflowDraftsSection.reprise_demandee_depuis_work_2506bb"),
          setFeedback: setTargetFeedback,
          onSuccess: () => {
            refresh();
            onMutation?.();
          },
        });
      } finally {
        runControlLockRef.current = false;
        setRunControlBusy(false);
      }
    },
    [activeProject, onMutation, refresh, runControlFeedbackByRun, transport, t],
  );

  // AUI-1175 & AUI-1196 : commandes d’exécution conditionnées à l’état de la cible et bloquées si outcome_unknown.
  const activeRunHasUnknownOutcome = activeRunFeedback?.kind === "outcome_unknown";
  const selectedRunState = selectedRun?.state ?? "";
  const canPauseRun = Boolean(
    !readOnlySession &&
    activeProject &&
    selectedRun &&
    !runControlBusy &&
    !activeRunHasUnknownOutcome &&
    (selectedRun.availableActions
      ? selectedRun.availableActions.includes("pause")
      : selectedRunState === "running"),
  );
  const canResumeRun = Boolean(
    !readOnlySession &&
    activeProject &&
    selectedRun &&
    !runControlBusy &&
    !activeRunHasUnknownOutcome &&
    (selectedRun.availableActions
      ? selectedRun.availableActions.includes("resume")
      : selectedRunState === "paused"),
  );
  const canCancelRun = Boolean(
    !readOnlySession &&
    activeProject &&
    selectedRun &&
    !runControlBusy &&
    !activeRunHasUnknownOutcome &&
    (selectedRun.availableActions
      ? selectedRun.availableActions.includes("cancel")
      : selectedRunState === "running" ||
        selectedRunState === "paused" ||
        selectedRunState === "prepared" ||
        selectedRunState === "blocked"),
  );
  const selectedRunStateHint = selectedRun ? formatRunStateActionsHint(selectedRun.state) : null;

  const activeDraftConflict =
    draftConflict && draftConflict.projectId === activeProject && draftConflict.draftId === draftId
      ? draftConflict
      : null;

  const validationFailed = validationReport !== null && validationReport.status !== "valid";
  const validationPassed =
    !dirty &&
    validationReport?.draftRevision === draftRevision &&
    validationReport.status === "valid" &&
    validationReport.validationReportId === validationReportId.trim() &&
    Boolean(validationReport.normalizedDigest) &&
    validationReport.normalizedDigest === normalizedDigest.trim();
  // AUI-1188 : désactiver la republication d’une révision déjà publiée ou sans diff effectif.
  const unchangedSincePublish =
    publishedSnapshot !== null &&
    publishedSnapshot.draftId === draftId &&
    (draftRevision <= publishedSnapshot.revision || draftSource === publishedSnapshot.source);
  const canPublish =
    !readOnlySession &&
    !published &&
    !unchangedSincePublish &&
    Boolean(activeProject) &&
    draftRevision > 0 &&
    !dirty &&
    !validationFailed &&
    validationPassed &&
    isValidUuid(validationReportId) &&
    /^sha256:[0-9a-f]{64}$/.test(normalizedDigest.trim()) &&
    isValidWorkflowPublishId(workflowId) &&
    isValidExpectedPrevVersion(expectedPrevVersion);

  const workflowRows = useMemo(
    () =>
      workflowsRead.state === "ready" ? workflowsRead.data : (workflowsRead.previousData ?? []),
    [workflowsRead],
  );
  const draftRows = useMemo(
    () =>
      draftsRead.state === "ready"
        ? draftsRead.data.workflows.filter(
            (wf) => wf.status === "draft" && isValidUuid(wf.versionId),
          )
        : (draftsRead.previousData?.workflows.filter(
            (wf) => wf.status === "draft" && isValidUuid(wf.versionId),
          ) ?? []),
    [draftsRead],
  );

  // AUI-1184 : calculer les résultats filtrés avant l’état vide et la réconciliation du graphe affiché.
  const filteredWorkflows = useMemo(() => {
    const needle = libraryFilter.trim().toLocaleLowerCase();
    return workflowRows.filter((wf) =>
      `${workflowLabel(wf.id)} ${wf.id} ${String(wf.version)}`.toLocaleLowerCase().includes(needle),
    );
  }, [libraryFilter, workflowRows]);
  const visibleCatalogRows = useMemo(
    () => filteredWorkflows.slice(0, visibleCatalogCount),
    [filteredWorkflows, visibleCatalogCount],
  );

  const selectedPublished = workflowRows.find((wf) => wf.versionId === selectedVersion?.id);
  const selectedPublishedIndex = selectedPublished
    ? filteredWorkflows.findIndex((wf) => wf.versionId === selectedPublished.versionId)
    : -1;
  const selectedPublishedInFilter = selectedPublishedIndex >= 0;
  const selectedPublishedInVisibleRows =
    selectedPublishedIndex >= 0 && selectedPublishedIndex < visibleCatalogRows.length;
  // AUI-1185 : catalogReady attend la fin complète des pages pour garantir l’incrément de version lors d’une création.
  const catalogReady =
    !activeProject || (workflowsRead.state === "ready" && workflowsRead.complete);
  const blockingCommand =
    cmd.state.kind === "submitting" ||
    cmd.state.kind === "outcome_unknown" ||
    cmd.state.kind === "stale_lineage" ||
    cmd.state.kind === "retryable";
  const canNormalize = Boolean(
    !readOnlySession &&
    activeProject &&
    draftRevision > 0 &&
    !dirty &&
    !blockingCommand &&
    !draftReadBusy,
  );
  const canCreateIntent = Boolean(
    !readOnlySession &&
    activeProject &&
    intent.trim() &&
    !draftReadBusy &&
    !blockingCommand &&
    draftRevision === 0,
  );

  // AUI-1178 & AUI-1179 : distinguer l’écran initial sur l’exemple wf.sample d’un vrai brouillon choisi.
  // AUI-1179 : étendre la garde d’exemple à tous les stades (y compris draftStage=graph).
  const isSamplePlaceholder =
    draftRevision === 0 && !dirty && draftSource.trim() === DEFAULT_WORKFLOW_DRAFT_SOURCE.trim();

  const updateSource = (source: string) => {
    const parsed = parseWorkflowSource(source);
    if (
      parsed &&
      typeof parsed.workflow_id === "string" &&
      parsed.workflow_id.length > 0 &&
      (!definition ||
        parsed.workflow_id !== definition.workflow_id ||
        parsed.version !== definition.version)
    ) {
      setWorkflowId(parsed.workflow_id);
      setExpectedPrevVersion(Math.max(0, readNumber(parsed, "version", 1) - 1));
    }
    setDraftSource(source);
    setDirty(true);
    clearValidation();
  };

  const applyCreatedDraftPayload = useCallback(
    (incoming: { readonly id: string; readonly source: string; readonly nonce: number }) => {
      const source = parseWorkflowSource(incoming.source);
      latestDraftIdRef.current = incoming.id;
      setDraftId(incoming.id);
      setDraftSource(incoming.source);
      setWorkflowId(readString(source ?? {}, "workflow_id", "wf.sample"));
      setExpectedPrevVersion(Math.max(0, readNumber(source ?? {}, "version", 1) - 1));
      latestRevisionRef.current = 1;
      setDraftRevision(1);
      setDirty(false);
      setCreateAttemptFailed(false);
      setRequestedUrlDraftId(null);
      setUrlDraftLoadState("loaded");
      setSelectedEditorPath(null);
      clearValidation();
      setStage("graph");
      setAttempt((n) => n + 1);
      onCreatedDraftConsumed?.(incoming.nonce);
    },
    [clearValidation, onCreatedDraftConsumed],
  );

  const handledCreatedNonceRef = useRef<number | null>(null);
  useEffect(() => {
    if (createdDraft && createdDraft.nonce !== handledCreatedNonceRef.current) {
      handledCreatedNonceRef.current = createdDraft.nonce;
      if (dirty && createdDraft.id !== draftId && !createdDraft.forceReplace) {
        setPendingCreatedDraftReplace({
          id: createdDraft.id,
          source: createdDraft.source,
          nonce: createdDraft.nonce,
        });
        return;
      }
      applyCreatedDraftPayload(createdDraft);
    }
  }, [applyCreatedDraftPayload, createdDraft, dirty, draftId]);

  const handledRestoredNonceRef = useRef<number | null>(null);
  useEffect(() => {
    if (restoredSnapshot && restoredSnapshot.nonce !== handledRestoredNonceRef.current) {
      handledRestoredNonceRef.current = restoredSnapshot.nonce;
      const snap = restoredSnapshot.snapshot;
      latestDraftIdRef.current = snap.draftId;
      setDraftId(snap.draftId);
      latestRevisionRef.current = snap.draftRevision;
      setDraftRevision(snap.draftRevision);
      setDraftSource(snap.draftSource);
      setWorkflowId(snap.workflowId);
      setExpectedPrevVersion(snap.expectedPrevVersion);
      setDirty(snap.dirty);
      setStage(snap.stage);
      setIntent(snap.intent);
      setIntentSource(snap.intentSource);
      setIntentEditedFromChat(snap.intentEditedFromChat ?? false);
      setSelectedEditorPath(null);
      clearValidation();
      onRestoredSnapshotConsumed?.(restoredSnapshot.nonce);
    }
  }, [clearValidation, onRestoredSnapshotConsumed, restoredSnapshot]);

  function activateDraftSource(
    nextSource: string,
    options?: {
      readonly validateOnCreate?: boolean;
      readonly preserveOnCreateFailure?: boolean;
    },
  ) {
    const parsed = parseWorkflowSource(nextSource);
    const nextWorkflowId = readString(parsed ?? {}, "workflow_id", "wf.sample");
    const publishedVersion = workflowRows
      .filter((row) => row.id === nextWorkflowId)
      .reduce((max, row) => Math.max(max, row.version), 0);
    const catalogKnown =
      (workflowsRead.state === "ready" && workflowsRead.complete) ||
      (workflowsRead.state === "loading" && workflowsRead.previousData !== undefined);
    const effectiveSource =
      parsed && catalogKnown && readNumber(parsed, "version", 1) !== publishedVersion + 1
        ? JSON.stringify({ ...parsed, version: publishedVersion + 1 }, null, 2)
        : nextSource;
    const freshDraftId = newUuid();
    const validateOnCreate = Boolean(options?.validateOnCreate);

    // AUI-4589 : en cas d’import JSON dans un projet actif, attendre la confirmation serveur avant d’écraser le brouillon local.
    if (options?.preserveOnCreateFailure && activeProject) {
      if (blockingCommand || draftReadBusy) {
        setDraftReadError(t("ui.spaces.WorkflowDraftsSection.une_autre_operation_est_en_c_74e238"));
        return;
      }
      pendingCommittedImportRef.current = {
        draftId: freshDraftId,
        source: effectiveSource,
        workflowId: nextWorkflowId,
        expectedPrevVersion: publishedVersion,
      };
      pendingValidateAfterSaveRef.current = validateOnCreate;
      if (validateOnCreate) setDryRunVisible(true);
      void cmd
        .submit("CreateWorkflowDraft", {
          projectId: activeProject,
          aggregateId: freshDraftId,
          expectedRevision: 0,
          payload: { source: { kind: "text", text: effectiveSource } },
        })
        .then((created) => {
          pendingValidateAfterSaveRef.current = false;
          if (!created) {
            if (pendingCommittedImportRef.current?.draftId === freshDraftId) {
              pendingCommittedImportRef.current = null;
              setDraftReadError(
                t("ui.spaces.WorkflowDraftsSection.la_creation_du_workflow_impo_9b461d"),
              );
            }
            return;
          }
          if (!validateOnCreate) return;
          void cmd.submit("ValidateWorkflowDraft", {
            projectId: activeProject,
            aggregateId: newUuid(),
            expectedRevision: 0,
            payload: {
              draft_id: freshDraftId,
              draft_revision: latestRevisionRef.current,
              catalogue_snapshot_ref: null,
            },
          });
        });
      return;
    }

    latestDraftIdRef.current = freshDraftId;
    setDraftId(freshDraftId);
    setDraftSource(effectiveSource);
    setWorkflowId(nextWorkflowId);
    setExpectedPrevVersion(publishedVersion);
    latestRevisionRef.current = 0;
    setDraftRevision(0);
    setDirty(!activeProject);
    setCreateAttemptFailed(false);
    setRequestedUrlDraftId(null);
    setUrlDraftLoadState("idle");
    setSelectedEditorPath(null);
    setDraftReadError(null);
    setDraftConflict(null);
    clearValidation();
    setStage("graph");
    if (activeProject && !blockingCommand && !draftReadBusy) {
      pendingValidateAfterSaveRef.current = validateOnCreate;
      if (validateOnCreate) setDryRunVisible(true);
      void cmd
        .submit("CreateWorkflowDraft", {
          projectId: activeProject,
          aggregateId: freshDraftId,
          expectedRevision: 0,
          payload: { source: { kind: "text", text: effectiveSource } },
        })
        .then((created) => {
          pendingValidateAfterSaveRef.current = false;
          if (!created) {
            setCreateAttemptFailed(true);
            return;
          }
          if (!validateOnCreate) return;
          void cmd.submit("ValidateWorkflowDraft", {
            projectId: activeProject,
            aggregateId: newUuid(),
            expectedRevision: 0,
            payload: {
              draft_id: freshDraftId,
              draft_revision: latestRevisionRef.current,
              catalogue_snapshot_ref: null,
            },
          });
        });
    }
  }

  function loadTierPreset(preset: WorkflowTierPresetSpec) {
    // AUI-0779 : demander confirmation avant de remplacer des modifications locales non enregistrées.
    if (dirty) {
      setPendingPresetReplace(preset);
      return;
    }
    const nextSource = buildWorkflowTierSource(preset);
    activateDraftSource(nextSource);
  }

  function handleImportWorkflowJson(formattedJson: string) {
    // AUI-4589 : protéger les modifications locales avant d’importer une nouvelle définition JSON.
    if (dirty) {
      setPendingImportReplace(formattedJson);
      return;
    }
    activateDraftSource(formattedJson, {
      validateOnCreate: true,
      preserveOnCreateFailure: true,
    });
  }

  function requestLoadDraft(targetDraftId: string, label: string) {
    // AUI-4590 : appliquer la même garde de modifications locales à tout changement de brouillon.
    if (dirty && targetDraftId !== draftId) {
      setPendingSwitchDraft({ targetDraftId, label });
      return;
    }
    void loadDraft(targetDraftId);
  }

  async function persistDraftSource(
    targetProjectId: string,
    options?: { readonly validateAfterSave?: boolean },
  ) {
    const targetDraftId = latestDraftIdRef.current;
    const keepDryRun = Boolean(options?.validateAfterSave);
    if (latestRevisionRef.current < 1) {
      pendingValidateAfterSaveRef.current = keepDryRun;
      const saved = await cmd.submit("CreateWorkflowDraft", {
        projectId: targetProjectId,
        aggregateId: targetDraftId,
        expectedRevision: 0,
        payload: { source: { kind: "text", text: draftSource } },
      });
      pendingValidateAfterSaveRef.current = false;
      if (!saved) setCreateAttemptFailed(true);
      return saved;
    }
    if (dirty) {
      pendingValidateAfterSaveRef.current = keepDryRun;
      const saved = await cmd.submit("SaveWorkflowDraft", {
        projectId: targetProjectId,
        aggregateId: targetDraftId,
        expectedRevision: latestRevisionRef.current,
        payload: { text: draftSource },
      });
      pendingValidateAfterSaveRef.current = false;
      return saved;
    }
    return true;
  }

  // AUI-0770 & AUI-4479 : Simuler / Valider ne sauvegardent JAMAIS silencieusement un brouillon neuf ou modifié.
  async function handleSimulateFromWorkbench() {
    if (!activeProject) {
      setDryRunMissingProjectError(
        t("ui.spaces.WorkflowDraftsSection.selectionnez_un_projet_pour__d77e17"),
      );
      return;
    }
    if (blockingCommand || draftReadBusy) return;
    setDryRunMissingProjectError(null);
    if (latestRevisionRef.current < 1 || dirty) {
      setPendingSaveConsentIntent("simulate");
      return;
    }
    setPendingSaveConsentIntent(null);
    setDryRunVisible(true);
    if (validationPassed && isValidUuid(validationReportId)) {
      const built = buildSimulationFixtures(forEachInputPaths, activeLoopFixtures);
      if (built.error) {
        setLoopFixtureError(built.error);
        return;
      }
      setLoopFixtureError(null);
      lastSubmittedFixturesSignatureRef.current = currentFixturesSignature;
      lastSubmittedFixturesEpochRef.current = simulationFixtureEpochRef.current;
      await cmd.submit("SimulateWorkflow", {
        projectId: activeProject,
        aggregateId: newUuid(),
        expectedRevision: 0,
        payload: {
          draft_id: latestDraftIdRef.current,
          validation_report_id: validationReportId.trim(),
          scenario_name: "default",
          seed: 42,
          max_paths: 8,
          fixtures: built.fixtures,
        },
      });
      return;
    }
    pendingSimulateAfterValidateRef.current = true;
    await cmd.submit("ValidateWorkflowDraft", {
      projectId: activeProject,
      aggregateId: newUuid(),
      expectedRevision: 0,
      payload: {
        draft_id: latestDraftIdRef.current,
        draft_revision: latestRevisionRef.current,
        catalogue_snapshot_ref: null,
      },
    });
  }

  async function handleValidateSyntaxFromWorkbench() {
    if (!activeProject) {
      setDryRunMissingProjectError(
        t("ui.spaces.WorkflowDraftsSection.selectionnez_un_projet_pour__d9f842"),
      );
      return;
    }
    if (blockingCommand || draftReadBusy) return;
    setDryRunMissingProjectError(null);
    if (latestRevisionRef.current < 1 || dirty) {
      setPendingSaveConsentIntent("validate");
      return;
    }
    setPendingSaveConsentIntent(null);
    setDryRunVisible(true);
    pendingSimulateAfterValidateRef.current = false;
    await cmd.submit("ValidateWorkflowDraft", {
      projectId: activeProject,
      aggregateId: newUuid(),
      expectedRevision: 0,
      payload: {
        draft_id: latestDraftIdRef.current,
        draft_revision: latestRevisionRef.current,
        catalogue_snapshot_ref: null,
      },
    });
  }

  async function handleConsentSaveAndRun() {
    if (!activeProject || blockingCommand || draftReadBusy) return;
    const shouldSimulate = pendingSaveConsentIntent !== "validate";
    setPendingSaveConsentIntent(null);
    setDryRunMissingProjectError(null);
    setDryRunVisible(true);
    pendingSimulateAfterValidateRef.current = shouldSimulate;
    const saved = await persistDraftSource(activeProject, { validateAfterSave: true });
    if (!saved) {
      pendingSimulateAfterValidateRef.current = false;
      return;
    }
    await cmd.submit("ValidateWorkflowDraft", {
      projectId: activeProject,
      aggregateId: newUuid(),
      expectedRevision: 0,
      payload: {
        draft_id: latestDraftIdRef.current,
        draft_revision: latestRevisionRef.current,
        catalogue_snapshot_ref: null,
      },
    });
  }

  function exportDraftMarkdown() {
    const title = readString(definition ?? {}, "name", workflowLabel(workflowId));
    const description = readOptionalString(definition ?? {}, "description");
    const policy = readOptionalString(definition ?? {}, "model_policy");
    const steps = flattenWorkflowSteps(definition).map(({ id, label, kind, summary }) => ({
      id,
      label,
      kind,
      detail: summary,
    }));
    const md = buildWorkflowMarkdown({
      name: title,
      description,
      modelPolicy: policy,
      steps,
      sourceJson: draftSource,
    });
    const started = downloadMarkdownFile(
      `unleash-workflow-${sanitizeFilenameSegment(title, "brouillon")}.md`,
      md,
    );
    setMarkdownExportFailed(!started);
  }

  function downloadLocalBackupJson(): void {
    const title = readString(definition ?? {}, "name", workflowLabel(workflowId));
    const slug = sanitizeFilenameSegment(title, "brouillon");
    const started = downloadJsonFile(`unleash-workflow-${slug}-copie-locale.json`, draftSource);
    setBackupDownloadStatus(started ? "started" : "failed");
  }

  const backupDownloadFeedback =
    backupDownloadStatus === "failed" ? (
      <div
        className="space-error-box space-actions"
        role="alert"
        data-testid="workflow-backup-download-error"
      >
        <span>{t("ui.spaces.WorkflowDraftsSection.impossible_de_lancer_le_tele_d84304")} </span>
        <Button
          className="control-button"
          onPress={() => {
            downloadLocalBackupJson();
          }}
          data-testid="workflow-drafts-section-btn-reessayer-la-sauvegarde-json"
        >
          {t("ui.spaces.WorkflowDraftsSection.reessayer_la_sauvegarde_json_d16647")}{" "}
        </Button>
      </div>
    ) : backupDownloadStatus === "started" ? (
      <p
        className="space-muted"
        role="status"
        aria-live="polite"
        data-testid="workflow-backup-download-started"
      >
        {t("ui.spaces.WorkflowDraftsSection.telechargement_de_la_copie_l_05c809")}{" "}
      </p>
    ) : null;

  function duplicateCurrentDraft() {
    if (!activeProject || blockingCommand || draftReadBusy || isSamplePlaceholder) return;
    let nextSource = draftSource;
    if (definition) {
      const baseName = readString(definition, "name", "Workflow");
      const suffix = " (copie)";
      const copyName =
        Array.from(baseName)
          .slice(0, 256 - suffix.length)
          .join("") + suffix;
      const stem = sanitizeFilenameSegment(baseName, "").replace(/-+$/u, "").replace(/-/g, ".");
      const slug = stem ? `${stem}.copie` : "copie";
      nextSource = JSON.stringify(
        {
          ...definition,
          workflow_id: `wf.${slug}`,
          name: copyName,
          version: 1,
        },
        null,
        2,
      );
    }
    activateDraftSource(nextSource);
  }

  const currentModelPolicy = readOptionalString(definition ?? {}, "model_policy") ?? "forbidden";
  const workflowWorkspaceLabel = dataWorkspaceScope
    ? formatReadableWorkspaceLabel(dataWorkspaceScope.label, dataWorkspaceScope.slug)
    : null;
  const workflowWorkspaceTooltip = dataWorkspaceScope
    ? formatWorkspaceScopeTooltip(dataWorkspaceScope)
    : null;
  const assistErrorSummary =
    validationReport && validationReport.diagnostics.length > 0
      ? validationReport.diagnostics.map((d) => d.message).join(" · ")
      : (draftReadError ??
        (definition === null
          ? t("ui.spaces.WorkflowDraftsSection.la_definition_json_du_workfl_a8dd2a")
          : t("ui.spaces.WorkflowDraftsSection.verifiez_la_coherence_des_et_7eef4b")));

  function openEditor(nodeId?: string) {
    if (!expert.current) return;
    expert.current.open = true;
    const field = sourceEditor.current;
    field?.focus();
    if (field && nodeId) {
      const match = field.value.indexOf(JSON.stringify(nodeId));
      if (match >= 0) field.setSelectionRange(match, match + nodeId.length + 2);
    }
  }

  const missingUrlVersionId =
    workflowsRead.state === "ready" &&
    workflowsRead.complete &&
    selectedVersion?.visible === true &&
    !selectedPublished
      ? selectedVersion.id
      : null;

  const showMissingNavVersionWarning =
    navigationTarget?.kind === "workflow" &&
    navigationTarget.projectId === activeProject &&
    Boolean(navigationTarget.workflowVersionId || navigationTarget.id) &&
    workflowsRead.state === "ready" &&
    workflowsRead.complete &&
    !selectedVersion &&
    !(navigationTarget.workflowVersionId
      ? workflowsRead.data.some((wf) => wf.versionId === navigationTarget.workflowVersionId)
      : workflowsRead.data.some(
          (wf) => wf.versionId === navigationTarget.id || wf.id === navigationTarget.id,
        ));

  return (
    <section
      className="panel-card space-panel workflow-draft-panel"
      aria-label={t("ui.spaces.WorkflowDraftsSection.brouillons_validation_et_pub_1bd734")}
    >
      <div className="panel-header">
        <div>
          <h3 className="panel-title">{t("ui.spaces.ChatSpace.creer_un_workflow_22f995")}</h3>
          {draftRevision > 0 ? (
            <p className="space-subtitle">
              {readString(definition ?? {}, "name", workflowLabel(workflowId))}
            </p>
          ) : null}
        </div>
        <div className="header-meta">
          <Button
            className="control-button"
            data-testid={`workflow-draft-duplicate-${draftId}`}
            isDisabled={
              readOnlySession ||
              !activeProject ||
              draftReadBusy ||
              blockingCommand ||
              !catalogReady ||
              isSamplePlaceholder
            }
            onPress={duplicateCurrentDraft}
          >
            <CopyPlus size={14} strokeWidth={1.85} aria-hidden="true" />
            <span>Dupliquer</span>
          </Button>
          <Button
            className="control-button"
            data-testid="workflow-export-markdown"
            onPress={exportDraftMarkdown}
          >
            <Download size={14} strokeWidth={1.85} aria-hidden="true" />
            <span>
              {isSamplePlaceholder
                ? t("ui.spaces.WorkflowDraftsSection.exporter_l_exemple_md_e09945")
                : t("ui.spaces.ChatSpace.exporter_md_98fea6")}
            </span>
          </Button>
          <AiLogicAssistButton
            transport={transport}
            projectId={activeProject}
            domain="workflow"
            errorSummary={assistErrorSummary}
            currentValue={draftSource}
            modelPolicy={currentModelPolicy}
            compact
            {...(readOnlySession
              ? {
                  buttonLabel: t(
                    "ui.spaces.WorkflowDraftsSection.consulter_le_diagnostic_hors_0b56fc",
                  ),
                }
              : {})}
            onApplyProposal={
              readOnlySession
                ? undefined
                : (nextValue) => {
                    updateSource(nextValue);
                    setStage("graph");
                  }
            }
          />
          {draftRevision > 0 || draftReadError || dirty ? (
            <Button
              className="control-button"
              isDisabled={readOnlySession || draftReadBusy || blockingCommand}
              onPress={() => {
                if (dirty) {
                  setConfirmResetOpen(true);
                  return;
                }
                resetDraft();
              }}
              data-testid="workflow-drafts-section-btn-nouveau-brouillon"
            >
              {t("ui.spaces.SkillDraftEditor.nouveau_brouillon_e5cde1")}{" "}
            </Button>
          ) : null}
        </div>
      </div>

      {/* AUI-0779, AUI-4597 & AUI-5215 : dialogue modal accessible avant remplacement par un autre modèle */}
      <WorkflowActionConfirmModal
        open={pendingPresetReplace !== null}
        title={t("ui.spaces.AutomationsSpace.modifications_locales_non_en_160147")}
        description={
          pendingPresetReplace
            ? t("ui.spaces.WorkflowDraftsSection.charger_p0_remplacera_vos_mo_d165d2", {
                p0: pendingPresetReplace.title,
                p1: activeProject ? " et créera un nouveau brouillon dans le projet actif" : "",
              })
            : ""
        }
        ariaLabel="Remplacer les modifications non enregistrées par un modèle"
        testId="workflow-preset-replace-confirm"
        feedback={backupDownloadFeedback}
        onClose={() => {
          setPendingPresetReplace(null);
        }}
      >
        {(safeButtonRef) => (
          <>
            {activeProject && pendingPresetReplace ? (
              <Button
                className="control-button control-button-primary"
                onPress={() => {
                  const preset = pendingPresetReplace;
                  setPendingPresetReplace(null);
                  void persistDraftSource(activeProject).then((saved) => {
                    if (saved) activateDraftSource(buildWorkflowTierSource(preset));
                  });
                }}
                data-testid="workflow-drafts-section-btn-enregistrer-puis-charger-ce"
              >
                {t("ui.spaces.WorkflowDraftsSection.enregistrer_puis_charger_ce__e3051c")}{" "}
              </Button>
            ) : null}
            <Button
              className="control-button"
              onPress={downloadLocalBackupJson}
              data-testid="workflow-drafts-section-btn-conserver-une-copie-json"
            >
              {t("ui.spaces.WorkflowDraftsSection.conserver_une_copie_json_c754da")}{" "}
            </Button>
            {pendingPresetReplace ? (
              <Button
                className="control-button control-button-danger"
                onPress={() => {
                  const preset = pendingPresetReplace;
                  setPendingPresetReplace(null);
                  activateDraftSource(buildWorkflowTierSource(preset));
                }}
                data-testid="workflow-drafts-section-btn-remplacer-sans-enregistrer"
              >
                {t(
                  "ui.components.workflows.WorkflowTierGallery.remplacer_sans_enregistrer_0a0f83",
                )}{" "}
              </Button>
            ) : null}
            <button
              ref={safeButtonRef}
              type="button"
              className="control-button"
              onClick={() => {
                setPendingPresetReplace(null);
              }}
              data-testid="workflow-drafts-section-btn-annuler"
            >
              {t("ui.components.ui.AiLogicAssistModal.annuler_49ba32")}{" "}
            </button>
          </>
        )}
      </WorkflowActionConfirmModal>

      {/* AUI-1180, AUI-4597 & AUI-5215 : dialogue modal accessible avant Nouveau brouillon si dirty */}
      <WorkflowActionConfirmModal
        open={confirmResetOpen}
        title={t("ui.spaces.WorkflowDraftsSection.modifications_non_enregistre_737002")}
        description={t("ui.spaces.WorkflowDraftsSection.creer_un_nouveau_brouillon_e_e7be9b")}
        ariaLabel="Confirmer la réinitialisation du brouillon"
        testId="workflow-reset-draft-confirm"
        feedback={backupDownloadFeedback}
        onClose={() => {
          setConfirmResetOpen(false);
        }}
      >
        {(safeButtonRef) => (
          <>
            {activeProject ? (
              <Button
                className="control-button control-button-primary"
                onPress={() => {
                  setConfirmResetOpen(false);
                  void persistDraftSource(activeProject).then((saved) => {
                    if (saved) resetDraft();
                  });
                }}
                data-testid="workflow-drafts-section-btn-enregistrer-puis-reinitialis"
              >
                {t("ui.spaces.WorkflowDraftsSection.enregistrer_puis_reinitialis_4f32f0")}{" "}
              </Button>
            ) : null}
            <Button
              className="control-button"
              onPress={downloadLocalBackupJson}
              data-testid="workflow-drafts-section-btn-conserver-une-copie-json-2"
            >
              {t("ui.spaces.WorkflowDraftsSection.conserver_une_copie_json_c754da")}{" "}
            </Button>
            <Button
              className="control-button control-button-danger"
              onPress={() => {
                setConfirmResetOpen(false);
                resetDraft();
              }}
              data-testid="workflow-drafts-section-btn-reinitialiser-sans-enregistr"
            >
              {t("ui.spaces.WorkflowDraftsSection.reinitialiser_sans_enregistr_728871")}{" "}
            </Button>
            <button
              ref={safeButtonRef}
              type="button"
              className="control-button"
              onClick={() => {
                setConfirmResetOpen(false);
              }}
              data-testid="workflow-drafts-section-btn-annuler-2"
            >
              {t("ui.components.ui.AiLogicAssistModal.annuler_49ba32")}{" "}
            </button>
          </>
        )}
      </WorkflowActionConfirmModal>

      {/* AUI-4589 & AUI-5215 : confirmation accessible avant import JSON sur un brouillon modifié */}
      <WorkflowActionConfirmModal
        open={pendingImportReplace !== null}
        title={t("ui.spaces.WorkflowDraftsSection.modifications_non_enregistre_cbf226")}
        description={t("ui.spaces.WorkflowDraftsSection.importer_cette_definition_js_982300")}
        ariaLabel="Confirmer l’import JSON sur un brouillon modifié"
        testId="workflow-import-replace-confirm"
        feedback={backupDownloadFeedback}
        onClose={() => {
          setPendingImportReplace(null);
        }}
      >
        {(safeButtonRef) => (
          <>
            {activeProject && pendingImportReplace ? (
              <Button
                className="control-button control-button-primary"
                onPress={() => {
                  const json = pendingImportReplace;
                  setPendingImportReplace(null);
                  void persistDraftSource(activeProject).then((saved) => {
                    if (saved) {
                      activateDraftSource(json, {
                        validateOnCreate: true,
                        preserveOnCreateFailure: true,
                      });
                    }
                  });
                }}
                data-testid="workflow-drafts-section-btn-enregistrer-puis-importer"
              >
                {t("ui.spaces.WorkflowDraftsSection.enregistrer_puis_importer_2b4b67")}{" "}
              </Button>
            ) : null}
            <Button
              className="control-button"
              onPress={downloadLocalBackupJson}
              data-testid="workflow-drafts-section-btn-conserver-une-copie-json-3"
            >
              {t("ui.spaces.WorkflowDraftsSection.conserver_une_copie_json_c754da")}{" "}
            </Button>
            {pendingImportReplace ? (
              <Button
                className="control-button control-button-danger"
                onPress={() => {
                  const json = pendingImportReplace;
                  setPendingImportReplace(null);
                  activateDraftSource(json, {
                    validateOnCreate: true,
                    preserveOnCreateFailure: true,
                  });
                }}
                data-testid="workflow-drafts-section-btn-importer-sans-enregistrer"
              >
                {t("ui.spaces.WorkflowDraftsSection.importer_sans_enregistrer_540c86")}{" "}
              </Button>
            ) : null}
            <button
              ref={safeButtonRef}
              type="button"
              className="control-button"
              onClick={() => {
                setPendingImportReplace(null);
              }}
              data-testid="workflow-drafts-section-btn-annuler-3"
            >
              {t("ui.components.ui.AiLogicAssistModal.annuler_49ba32")}{" "}
            </button>
          </>
        )}
      </WorkflowActionConfirmModal>

      {/* AUI-4590 & AUI-5215 : confirmation accessible avant de basculer vers un autre brouillon (y compris le brouillon en conflit) */}
      <WorkflowActionConfirmModal
        open={pendingSwitchDraft !== null}
        title={t("ui.spaces.WorkflowDraftsSection.modifications_non_enregistre_dfe2b6")}
        description={
          pendingSwitchDraft
            ? t("ui.spaces.WorkflowDraftsSection.ouvrir_p0_remplacera_vos_mod_325641", {
                p0: pendingSwitchDraft.label,
              })
            : ""
        }
        ariaLabel="Confirmer le changement de brouillon"
        testId="workflow-switch-draft-confirm"
        feedback={backupDownloadFeedback}
        onClose={() => {
          setPendingSwitchDraft(null);
        }}
      >
        {(safeButtonRef) => (
          <>
            {activeProject && pendingSwitchDraft ? (
              <Button
                className="control-button control-button-primary"
                onPress={() => {
                  const nextTarget = pendingSwitchDraft.targetDraftId;
                  setPendingSwitchDraft(null);
                  void persistDraftSource(activeProject).then((saved) => {
                    if (saved) void loadDraft(nextTarget);
                  });
                }}
                data-testid="workflow-drafts-section-btn-enregistrer-puis-ouvrir"
              >
                {t("ui.spaces.WorkflowDraftsSection.enregistrer_puis_ouvrir_abb1e5")}{" "}
              </Button>
            ) : null}
            <Button
              className="control-button"
              onPress={downloadLocalBackupJson}
              data-testid="workflow-drafts-section-btn-conserver-une-copie-json-4"
            >
              {t("ui.spaces.WorkflowDraftsSection.conserver_une_copie_json_c754da")}{" "}
            </Button>
            {pendingSwitchDraft ? (
              <Button
                className="control-button control-button-danger"
                onPress={() => {
                  const nextTarget = pendingSwitchDraft.targetDraftId;
                  setPendingSwitchDraft(null);
                  void loadDraft(nextTarget);
                }}
                data-testid="workflow-drafts-section-btn-ouvrir-sans-enregistrer"
              >
                {t("ui.spaces.WorkflowDraftsSection.ouvrir_sans_enregistrer_ddec20")}{" "}
              </Button>
            ) : null}
            <button
              ref={safeButtonRef}
              type="button"
              className="control-button"
              onClick={() => {
                setPendingSwitchDraft(null);
              }}
              data-testid="workflow-drafts-section-btn-annuler-4"
            >
              {t("ui.components.ui.AiLogicAssistModal.annuler_49ba32")}{" "}
            </button>
          </>
        )}
      </WorkflowActionConfirmModal>

      {/* AUI-4496 & AUI-5215 : garde défensive si une création externe arrive alors que le brouillon courant est modifié */}
      <WorkflowActionConfirmModal
        open={pendingCreatedDraftReplace !== null}
        title={t("ui.spaces.WorkflowDraftsSection.un_autre_brouillon_vient_d_e_ce9df8")}
        description={t("ui.spaces.WorkflowDraftsSection.votre_brouillon_courant_cont_f8aa87")}
        ariaLabel="Confirmer l’ouverture d’un brouillon créé"
        testId="workflow-drafts-created-replace-confirm"
        feedback={backupDownloadFeedback}
        onClose={() => {
          const cancelled = pendingCreatedDraftReplace;
          setPendingCreatedDraftReplace(null);
          if (cancelled) onCreatedDraftConsumed?.(cancelled.nonce);
        }}
      >
        {(safeButtonRef) => (
          <>
            {activeProject && pendingCreatedDraftReplace ? (
              <Button
                className="control-button control-button-primary"
                onPress={() => {
                  const incoming = pendingCreatedDraftReplace;
                  setPendingCreatedDraftReplace(null);
                  void persistDraftSource(activeProject).then((saved) => {
                    if (saved) applyCreatedDraftPayload(incoming);
                  });
                }}
                data-testid="workflow-drafts-section-btn-enregistrer-puis-ouvrir-le-n"
              >
                {t("ui.spaces.WorkflowDraftsSection.enregistrer_puis_ouvrir_le_n_fbf684")}{" "}
              </Button>
            ) : null}
            <Button
              className="control-button"
              onPress={downloadLocalBackupJson}
              data-testid="workflow-drafts-section-btn-conserver-une-copie-json-5"
            >
              {t("ui.spaces.WorkflowDraftsSection.conserver_une_copie_json_c754da")}{" "}
            </Button>
            {pendingCreatedDraftReplace ? (
              <Button
                className="control-button control-button-danger"
                onPress={() => {
                  const incoming = pendingCreatedDraftReplace;
                  setPendingCreatedDraftReplace(null);
                  applyCreatedDraftPayload(incoming);
                }}
                data-testid="workflow-drafts-section-btn-ouvrir-sans-enregistrer-2"
              >
                {t("ui.spaces.WorkflowDraftsSection.ouvrir_sans_enregistrer_ddec20")}{" "}
              </Button>
            ) : null}
            <button
              ref={safeButtonRef}
              type="button"
              className="control-button"
              onClick={() => {
                const cancelled = pendingCreatedDraftReplace;
                setPendingCreatedDraftReplace(null);
                if (cancelled) onCreatedDraftConsumed?.(cancelled.nonce);
              }}
              data-testid="workflow-drafts-section-btn-annuler-5"
            >
              {t("ui.components.ui.AiLogicAssistModal.annuler_49ba32")}{" "}
            </button>
          </>
        )}
      </WorkflowActionConfirmModal>

      {markdownExportFailed ? (
        <p
          className="space-error-box"
          role="alert"
          data-testid="workflow-drafts-section-alert-le-dernier-telechargement-ma"
        >
          {t("ui.spaces.WorkflowDraftsSection.le_dernier_telechargement_ma_7e9177")}{" "}
        </p>
      ) : null}

      {/* AUI-1187 : nommer la dernière étape « Publier » et non « Lancer » */}
      <ol
        className="workflow-stages"
        aria-label={t("ui.spaces.WorkflowDraftsSection.etapes_de_creation_8c0acf")}
      >
        {(
          [
            ["goal", t("ui.spaces.WorkflowDraftsSection.objectif_et_donnees_2b8b51")],
            ["graph", t("ui.spaces.WorkflowDraftsSection.etapes_sur_le_graphe_d8f551")],
            ["review", t("ui.spaces.WorkflowDraftsSection.verification_bb27ab")],
            ["publish", t("ui.spaces.WorkflowDraftsSection.publier_34e6b1")],
          ] as const
        ).map(([id, label]) => (
          <li key={id} aria-current={stage === id ? "step" : undefined}>
            {label}
          </li>
        ))}
      </ol>

      {workflowWorkspaceLabel && workflowWorkspaceTooltip ? (
        <div
          className="space-subtitle"
          data-testid="workflow-workspace-scope-badge"
          title={workflowWorkspaceTooltip}
        >
          <span className="badge" data-testid="workflow-drafts-section-badge-espace">
            {t("ui.spaces.WorkflowDraftsSection.espace_39ec26")} {workflowWorkspaceLabel}
          </span>{" "}
          <span>{workflowWorkspaceTooltip}</span>
        </div>
      ) : null}

      {!activeProject ? (
        <p
          className="space-empty-note"
          data-testid="workflow-drafts-section-view-choisissez-un-projet-dans-la"
        >
          {t("ui.spaces.WorkflowDraftsSection.choisissez_un_projet_dans_la_3279ce")}{" "}
        </p>
      ) : null}

      {pendingIntent ? (
        <div
          className="space-receipt-card"
          role="status"
          data-testid="workflow-drafts-section-alert-item-l2694"
        >
          <p>
            {t("ui.spaces.WorkflowDraftsSection.une_reponse_est_prete_a_deve_b0f9ac")}{" "}
            {dirty
              ? "Enregistrez vos modifications actuelles pour ouvrir le nouveau brouillon."
              : t("ui.spaces.WorkflowDraftsSection.votre_brouillon_actuel_reste_6d8cb9")}
          </p>
          <Button
            className="control-button"
            isDisabled={readOnlySession || dirty || draftReadBusy || blockingCommand}
            onPress={() => {
              resetDraft();
              setIntent(pendingIntent.text);
              setIntentSource(pendingIntent.source);
              setIntentEditedFromChat(false);
              setPendingIntent(null);
            }}
            data-testid="workflow-drafts-section-btn-utiliser-la-reponse-pour-un"
          >
            {t("ui.spaces.WorkflowDraftsSection.utiliser_la_reponse_pour_un__952bb4")}{" "}
          </Button>
        </div>
      ) : null}

      {/* AUI-3110 : distinguer attente / erreur d’un ?draft=<uuid> de la définition d’exemple */}
      {urlDraftLoadState === "loading" ? (
        <p className="space-muted" role="status" data-testid="workflow-url-draft-loading">
          {t("ui.spaces.WorkflowDraftsSection.chargement_du_brouillon_dema_2bf009")}{" "}
        </p>
      ) : urlDraftLoadState === "error" ? (
        <div
          className="space-error-box space-stack"
          role="alert"
          data-testid="workflow-url-draft-error"
        >
          <strong>
            {t("ui.spaces.WorkflowDraftsSection.impossible_de_relire_le_brou_d7f759")}
          </strong>
          <p>{draftReadError ?? "Ce brouillon est introuvable ou inaccessible dans ce projet."}</p>
          <div className="space-actions">
            {requestedUrlDraftId && activeProject ? (
              <Button
                className="control-button"
                onPress={() => {
                  setUrlDraftLoadState("loading");
                  void loadDraft(requestedUrlDraftId, undefined, { fromUrl: true });
                }}
                data-testid="workflow-drafts-section-btn-reessayer-la-lecture"
              >
                {t("ui.components.ProviderProfilesPanel.reessayer_la_lecture_709fcc")}{" "}
              </Button>
            ) : null}
            <Button
              className="control-button control-button-primary"
              onPress={resetDraft}
              data-testid="workflow-drafts-section-btn-creer-un-nouveau-brouillon"
            >
              {t("ui.spaces.WorkflowDraftsSection.creer_un_nouveau_brouillon_45c443")}{" "}
            </Button>
          </div>
        </div>
      ) : stage === "goal" ? (
        <div className="space-stack">
          <WorkflowTierGallery
            onLoadPreset={loadTierPreset}
            disabled={readOnlySession || draftReadBusy || blockingCommand || !catalogReady}
            activeWorkflowId={workflowId}
            hasUnsavedChanges={dirty}
            willCreateInProject={Boolean(activeProject)}
            confirmExternally
          />
          <form
            className="workflow-intent"
            onSubmit={(event) => {
              event.preventDefault();
              if (!canCreateIntent || !activeProject) return;
              void cmd.submit("DraftWorkflowFromIntent", {
                projectId: activeProject,
                aggregateId: draftId,
                payload: {
                  intent_text: intent.trim(),
                  target_workflow_id: `wf.intent.${draftId}`,
                },
              });
            }}
            data-testid="workflow-drafts-section-form-return-to-chat-session-lectu"
          >
            {intentSource ? (
              <div className="space-stack">
                <div className="space-actions">
                  <Button
                    className="control-button"
                    data-testid="workflow-return-to-chat"
                    onPress={() => {
                      if (typeof window !== "undefined") {
                        pushUnleashRoute({ destination: "chat" });
                        window.dispatchEvent(new PopStateEvent("popstate"));
                      }
                    }}
                  >
                    {t("m321.workflows.returnToChat")}
                  </Button>
                </div>
                <UiDisclosure className="q20-tech-details">
                  <UiDisclosureSummary data-testid="workflow-drafts-section-disclosure-intention-issue-d-une-repons">
                    {intentEditedFromChat
                      ? t("ui.spaces.WorkflowDraftsSection.intention_issue_d_une_repons_6b9781")
                      : t("ui.spaces.WorkflowDraftsSection.intention_issue_d_une_repons_2f341d")}
                  </UiDisclosureSummary>
                  <p>
                    {t("ui.spaces.WorkflowDraftsSection.message_source_428f7a")}{" "}
                    <code>{intentSource}</code>
                  </p>
                </UiDisclosure>
              </div>
            ) : null}
            <label className="space-field">
              <span>{t("ui.spaces.WorkflowDraftsSection.que_voulez_vous_automatiser_a6730d")}</span>
              <textarea
                className="control-input"
                rows={3}
                value={intent}
                readOnly={readOnlySession}
                placeholder={t(
                  "ui.spaces.WorkflowDraftsSection.decrivez_le_resultat_attendu_1a0f33",
                )}
                onChange={(event) => {
                  if (readOnlySession) return;
                  setIntent(event.currentTarget.value);
                  if (intentSource) setIntentEditedFromChat(true);
                }}
                data-testid="workflow-drafts-section-input-item-l2805"
              />
            </label>
            {readOnlySession ? (
              <p className="space-muted">
                {t("ui.spaces.WorkflowDraftsSection.session_lecture_seule_la_red_36c1ff")}{" "}
              </p>
            ) : null}
            <div
              className="workflow-intent-suggestions"
              role="group"
              aria-label={t("ui.spaces.WorkflowDraftsSection.exemples_d_objectifs_a831c2")}
            >
              {INTENT_SUGGESTIONS.map((suggestion) => (
                <Button
                  key={suggestion}
                  className="control-button"
                  type="button"
                  isDisabled={readOnlySession}
                  onPress={() => {
                    // AUI-1181 : confirmer avant d’écraser un texte personnel et retirer la provenance du chat.
                    const trimmed = intent.trim();
                    if (
                      trimmed.length > 0 &&
                      trimmed !== suggestion &&
                      !INTENT_SUGGESTIONS.includes(trimmed)
                    ) {
                      setPendingIntentSuggestion(suggestion);
                      return;
                    }
                    setIntent(suggestion);
                    setIntentSource(null);
                    setIntentEditedFromChat(false);
                  }}
                  data-testid="workflow-drafts-section-btn-item-l2831"
                >
                  {suggestion}
                </Button>
              ))}
            </div>
            <WorkflowActionConfirmModal
              open={pendingIntentSuggestion !== null}
              title={t("ui.spaces.WorkflowDraftsSection.remplacer_l_objectif_actuel_b9a4de")}
              description={
                pendingIntentSuggestion
                  ? t("ui.spaces.WorkflowDraftsSection.remplacer_votre_objectif_act_7b2440", {
                      p0: pendingIntentSuggestion,
                      p1: intentSource ? " La provenance issue du chat sera retirée." : "",
                    })
                  : ""
              }
              ariaLabel="Remplacer l’objectif actuel"
              testId="workflow-intent-replace-confirm"
              onClose={() => {
                setPendingIntentSuggestion(null);
              }}
            >
              {(safeButtonRef) => (
                <>
                  {pendingIntentSuggestion ? (
                    <Button
                      className="control-button control-button-primary"
                      onPress={() => {
                        setIntent(pendingIntentSuggestion);
                        setIntentSource(null);
                        setIntentEditedFromChat(false);
                        setPendingIntentSuggestion(null);
                      }}
                      data-testid="workflow-drafts-section-btn-remplacer-par-cet-exemple"
                    >
                      {t("ui.spaces.WorkflowDraftsSection.remplacer_par_cet_exemple_39f1a1")}{" "}
                    </Button>
                  ) : null}
                  <button
                    ref={safeButtonRef}
                    type="button"
                    className="control-button"
                    onClick={() => {
                      setPendingIntentSuggestion(null);
                    }}
                    data-testid="workflow-drafts-section-btn-conserver-mon-texte"
                  >
                    {t("ui.spaces.WorkflowDraftsSection.conserver_mon_texte_e0d523")}{" "}
                  </button>
                </>
              )}
            </WorkflowActionConfirmModal>
            <Button
              className="control-button control-button-primary"
              type="submit"
              isDisabled={!canCreateIntent}
              isPending={draftReadBusy || cmd.state.kind === "submitting"}
              data-testid="workflow-drafts-section-btn-creer-le-brouillon"
            >
              {t("ui.spaces.SkillDraftEditor.creer_le_brouillon_7e5d27")}{" "}
            </Button>
          </form>
        </div>
      ) : (
        <>
          <UiDisclosure className="q20-tech-details wf-tier-switcher">
            <UiDisclosureSummary data-testid="workflow-drafts-section-disclosure-charger-un-autre-modele-pret">
              {t("ui.spaces.WorkflowDraftsSection.charger_un_autre_modele_pret_bce258")}
            </UiDisclosureSummary>
            <WorkflowTierGallery
              onLoadPreset={loadTierPreset}
              disabled={readOnlySession || draftReadBusy || blockingCommand || !catalogReady}
              activeWorkflowId={workflowId}
              hasUnsavedChanges={dirty}
              willCreateInProject={Boolean(activeProject)}
              confirmExternally
            />
          </UiDisclosure>
          <VisualWorkflowEditor
            key={draftId}
            source={draftSource}
            onSourceChange={updateSource}
            transport={transport}
            projectId={activeProject}
            actionCatalogue={actionCatalogue ?? []}
            disabled={readOnlySession || draftReadBusy || blockingCommand || stage !== "graph"}
            validated={validationPassed}
            selectedPath={selectedEditorPath}
            onSelectedPathChange={setSelectedEditorPath}
            onOpenAdvanced={() => {
              openEditor();
            }}
          />
          {definition ? (
            <WorkflowScaleWorkbench
              definition={definition}
              sourceText={draftSource}
              onUpdateDocument={(nextDoc) => {
                // Inserting or moving a sibling can change the selected node's JSON pointer.
                if (selectedEditorPath && selectedEditorPath !== "/body") {
                  const selectedId = workflowNodeAt(definition, selectedEditorPath)?.id;
                  const matches = flattenWorkflowSteps(nextDoc).filter(
                    (step) => step.id === selectedId,
                  );
                  setSelectedEditorPath(matches.length === 1 ? (matches[0]?.path ?? null) : null);
                }
                updateSource(JSON.stringify(nextDoc, null, 2));
              }}
              onCloneWorkflow={duplicateCurrentDraft}
              onImportWorkflowJson={handleImportWorkflowJson}
              onDryRun={() => {
                void handleSimulateFromWorkbench();
              }}
              onValidateSyntax={() => {
                void handleValidateSyntaxFromWorkbench();
              }}
              saveConsentRequired={pendingSaveConsentIntent !== null}
              saveConsentIntent={pendingSaveConsentIntent}
              onConsentSaveAndSimulate={() => {
                void handleConsentSaveAndRun();
              }}
              onDismissSaveConsent={() => {
                setPendingSaveConsentIntent(null);
              }}
              loopFixtureError={loopFixtureError}
              onOpenLoopFixtures={
                forEachInputPaths.length > 0
                  ? () => {
                      setStage("review");
                    }
                  : undefined
              }
              onSelectStepOnGraph={(path) => {
                setSelectedEditorPath(path);
              }}
              dryRunReport={
                validationReport
                  ? {
                      status: validationReport.status === "valid" ? "valid" : "invalid",
                      validationReportId: validationReport.validationReportId,
                      normalizedDigest: validationReport.normalizedDigest,
                      diagnostics: validationReport.diagnostics,
                    }
                  : null
              }
              simulationReport={simulationIsStale ? null : simulationView}
              dryRunPending={blockingCommand}
              dryRunVisible={dryRunVisible}
              validationStatusLabel={
                validationPassed
                  ? "Validé"
                  : validationFailed
                    ? "Correctifs requis"
                    : dirty
                      ? "Modifié (à revalider)"
                      : "À vérifier"
              }
              disabled={readOnlySession || draftReadBusy || blockingCommand || stage !== "graph"}
              canEditProject={Boolean(activeProject) && !readOnlySession}
              catalogReady={catalogReady}
              hasUnsavedChanges={dirty}
            />
          ) : null}
          {dryRunMissingProjectError ? (
            <p
              className="space-error-box"
              role="alert"
              data-testid="workflow-drafts-section-alert-item-l3012"
            >
              {dryRunMissingProjectError}
            </p>
          ) : null}
          {createAttemptFailed && draftRevision < 1 ? (
            <div
              className="space-warning-box space-stack"
              role="alert"
              data-testid="workflow-drafts-section-alert-reessayer-la-creation-du-bro"
            >
              <span>
                {t("ui.spaces.WorkflowDraftsSection.la_creation_du_brouillon_cot_a97d2d")}{" "}
              </span>
              {activeProject && !readOnlySession ? (
                <Button
                  className="control-button"
                  isDisabled={blockingCommand || draftReadBusy}
                  onPress={() => {
                    void persistDraftSource(activeProject);
                  }}
                  data-testid="workflow-drafts-section-btn-reessayer-la-creation-du-bro"
                >
                  {t("ui.spaces.WorkflowDraftsSection.reessayer_la_creation_du_bro_d03104")}{" "}
                </Button>
              ) : null}
            </div>
          ) : null}
          {stage === "graph" ? (
            <div className="space-actions workflow-draft-title-row">
              {typeof definition?.name === "string" ? (
                <label className="space-field">
                  <span>{t("ui.spaces.WorkflowDraftsSection.titre_du_workflow_5cf66f")}</span>
                  {/* AUI-2953 : verrouiller aussi le titre pendant draftReadBusy */}
                  <input
                    className="control-input"
                    value={definition.name}
                    disabled={readOnlySession || draftReadBusy || blockingCommand}
                    onChange={(event) => {
                      updateSource(
                        JSON.stringify({ ...definition, name: event.currentTarget.value }, null, 2),
                      );
                    }}
                    data-testid="workflow-drafts-section-input-item-l3040"
                  />
                </label>
              ) : null}
              <Button
                className="control-button control-button-primary"
                isDisabled={
                  blockingCommand ||
                  draftReadBusy ||
                  activeDraftConflict !== null ||
                  (dirty && readOnlySession) ||
                  (draftRevision < 1 && (!activeProject || readOnlySession))
                }
                onPress={() => {
                  // AUI-2893 : créer le brouillon si draftRevision < 1 même sans retouche (dirty=false) avant d’ouvrir review.
                  if ((dirty || draftRevision < 1) && activeProject) {
                    void persistDraftSource(activeProject).then((saved) => {
                      if (saved) setStage("review");
                    });
                  } else if (draftRevision > 0) {
                    setStage("review");
                  }
                }}
                data-testid="workflow-drafts-section-btn-continuer-vers-la-verificati"
              >
                {t("ui.spaces.WorkflowDraftsSection.continuer_vers_la_verificati_d28bf6")}{" "}
              </Button>
            </div>
          ) : null}
          {stage === "review" || stage === "publish" ? (
            <div className="space-actions">
              <Button
                className="control-button"
                onPress={() => {
                  setStage("graph");
                }}
                data-testid="workflow-drafts-section-btn-revoir-les-etapes"
              >
                {t("ui.spaces.WorkflowDraftsSection.revoir_les_etapes_368b51")}{" "}
              </Button>
              {stage === "review" ? (
                <Button
                  className="control-button"
                  isDisabled={!canPublish || blockingCommand || draftReadBusy}
                  onPress={() => {
                    setStage("publish");
                  }}
                  data-testid="workflow-drafts-section-btn-continuer-vers-la-publicatio"
                >
                  {t("ui.spaces.WorkflowDraftsSection.continuer_vers_la_publicatio_28da20")}{" "}
                </Button>
              ) : null}
              {published ? (
                <>
                  <Button
                    className="control-button control-button-primary"
                    onPress={onNavigateRuns}
                    data-testid="workflow-drafts-section-btn-voir-les-executions"
                  >
                    {t("ui.spaces.WorkflowDraftsSection.voir_les_executions_0ffaf4")}{" "}
                  </Button>
                  <Button
                    className="control-button"
                    onPress={() => {
                      clearValidation();
                      setStage("graph");
                    }}
                    data-testid="workflow-drafts-section-btn-preparer-une-nouvelle-revisi"
                  >
                    {t("ui.spaces.WorkflowDraftsSection.preparer_une_nouvelle_revisi_6bf00a")}{" "}
                  </Button>
                </>
              ) : null}
            </div>
          ) : null}
          {/* AUI-2893 : reprise explicite si review/publish atteint sans révision enregistrée */}
          {(stage === "review" || stage === "publish") && draftRevision < 1 ? (
            <div
              className="space-warning-box space-stack"
              role="status"
              data-testid="workflow-drafts-section-alert-creer-et-enregistrer-le-brou"
            >
              <p>{t("ui.spaces.WorkflowDraftsSection.ce_brouillon_n_a_pas_encore__ebb7ad")} </p>
              {activeProject && !readOnlySession ? (
                <Button
                  className="control-button control-button-primary"
                  isDisabled={blockingCommand || draftReadBusy}
                  onPress={() => {
                    void persistDraftSource(activeProject);
                  }}
                  data-testid="workflow-drafts-section-btn-creer-et-enregistrer-le-brou"
                >
                  {t("ui.spaces.WorkflowDraftsSection.creer_et_enregistrer_le_brou_c68c71")}{" "}
                </Button>
              ) : null}
            </div>
          ) : null}
        </>
      )}

      {draftReadError && urlDraftLoadState !== "error" ? (
        <p
          role="alert"
          className="space-error-box"
          data-testid="workflow-drafts-section-alert-item-l3139"
        >
          {draftReadError}
        </p>
      ) : null}

      {/* AUI-1172 & AUI-1173 : ne jamais présenter le texte local comme « Version enregistrée » avant relecture, et isoler le conflit au brouillon concerné */}
      {activeDraftConflict ? (
        <div className="space-error-box space-stack" data-testid="workflow-draft-conflict-panel">
          <div className="space-actions">
            <Button
              className="control-button"
              isDisabled={draftReadBusy || blockingCommand}
              onPress={() => {
                void loadDraft(activeDraftConflict.draftId);
              }}
              data-testid="workflow-drafts-section-btn-relire-la-version-enregistre"
            >
              {t("ui.spaces.WorkflowDraftsSection.relire_la_version_enregistre_3d8dc1")}{" "}
            </Button>
            {!dirty && activeDraftConflict.reloadedServerText !== null ? (
              <Button
                className="control-button"
                onPress={() => {
                  setDraftConflict(null);
                }}
                data-testid="workflow-drafts-section-btn-j-ai-conserve-mes-modificati"
              >
                {t("ui.spaces.WorkflowDraftsSection.j_ai_conserve_mes_modificati_16d824")}{" "}
              </Button>
            ) : null}
          </div>
          {activeDraftConflict.reloadedServerText !== null ? (
            <StructuredDataView
              title={t("ui.spaces.WorkflowDraftsSection.mes_modifications_avant_le_c_d80f26")}
              diff={{
                before: activeDraftConflict.reloadedServerText,
                after: activeDraftConflict.localText,
                beforeLabel: `Version enregistrée (révision ${String(activeDraftConflict.reloadedRevision ?? draftRevision)})`,
                afterLabel: `Modifications locales (avant conflit, révision ${String(activeDraftConflict.failedRevision)})`,
              }}
              data={activeDraftConflict.localText}
              rawLabel="Copie locale conservée"
              compact
            />
          ) : (
            <StructuredDataView
              title={t("ui.spaces.WorkflowDraftsSection.mes_modifications_avant_le_c_d80f26")}
              data={activeDraftConflict.localText}
              rawLabel="Source locale conservée"
              compact
            />
          )}
        </div>
      ) : draftConflict && draftConflict.projectId === activeProject ? (
        <div
          className="space-warning-box space-actions"
          role="status"
          data-testid="workflow-drafts-section-alert-item-l3191"
        >
          <span>
            {t("ui.spaces.WorkflowDraftsSection.un_conflit_non_acquitte_rest_52453d")}{" "}
            {String(draftConflict.failedRevision)}).
          </span>
          <Button
            className="control-button"
            onPress={() => {
              requestLoadDraft(draftConflict.draftId, "le brouillon en conflit");
            }}
            data-testid="workflow-drafts-section-btn-revenir-au-brouillon-en-conf"
          >
            {t("ui.spaces.WorkflowDraftsSection.revenir_au_brouillon_en_conf_275144")}{" "}
          </Button>
          <Button
            className="control-button"
            onPress={() => {
              setDraftConflict(null);
            }}
            data-testid="workflow-drafts-section-btn-ecarter-la-copie-en-conflit"
          >
            {t("ui.spaces.WorkflowDraftsSection.ecarter_la_copie_en_conflit_3f7a20")}{" "}
          </Button>
        </div>
      ) : null}

      {/* AUI-1183 : afficher chargement, erreur (avec reprise locale) et catalogue des brouillons séparément */}
      {activeProject ? (
        <div className="space-stack" data-testid="workflow-drafts-catalog-status">
          {draftsRead.state === "loading" && draftRows.length === 0 ? (
            <p
              className="space-muted"
              role="status"
              data-testid="workflow-drafts-section-alert-chargement-des-brouillons-en"
            >
              {t("ui.spaces.WorkflowDraftsSection.chargement_des_brouillons_en_a26547")}{" "}
            </p>
          ) : draftsRead.state === "error" ? (
            <div
              className="space-error-box space-actions"
              role="alert"
              data-testid="workflow-drafts-section-alert-item-l3223"
            >
              <span>
                {t("ui.spaces.WorkflowDraftsSection.impossible_de_charger_la_lis_6d050c")}{" "}
                {draftsRead.message ?? "erreur de lecture"}.
              </span>
              <Button
                className="control-button"
                onPress={refreshDraftsOnly}
                data-testid="workflow-drafts-section-btn-reessayer-les-brouillons"
              >
                {t("ui.spaces.WorkflowDraftsSection.reessayer_les_brouillons_c93c69")}{" "}
              </Button>
            </div>
          ) : null}
          {draftRows.length > 0 ? (
            <SmartField
              label={t("ui.spaces.WorkflowDraftsSection.ouvrir_un_brouillon_enregist_5eb258")}
              value={draftRevision > 0 ? draftId : ""}
              options={draftRows.map((wf, index) => ({
                value: wf.versionId,
                label:
                  isValidUuid(wf.id) || wf.id.startsWith("wf.intent.")
                    ? `Brouillon de workflow ${String(index + 1)}`
                    : workflowLabel(wf.id),
                description: `Révision ${String(wf.version)}`,
                keywords: [wf.id, wf.versionId],
              }))}
              disabled={draftReadBusy || blockingCommand || dirty}
              onValueChange={(selectedId) => {
                if (selectedId) void loadDraft(selectedId);
              }}
              testId="workflow-drafts-section-field-ouvrir-un-brouillon-enregist"
            />
          ) : null}
        </div>
      ) : null}

      {draftRevision > 0 && stage !== "graph" ? (
        <div className="space-stack">
          {/* AUI-2940 : saisie des collections d’entrée attendues par les boucles for_each */}
          {forEachInputPaths.length > 0 ? (
            <div className="space-subcard space-stack" data-testid="workflow-sim-loop-fixtures">
              <strong>
                {t("ui.spaces.WorkflowDraftsSection.donnees_d_entree_pour_les_bo_d6da25")}
                {String(forEachInputPaths.length)})
              </strong>
              {forEachInputPaths.map((path) => {
                const entry = activeLoopFixtures.get(path) ?? {
                  mode: "absent",
                  jsonText: '[{"id": 1}]',
                };
                const statusBadge =
                  entry.mode === "absent"
                    ? t("ui.spaces.WorkflowDraftsSection.collection_absente_sera_sign_9f8596")
                    : entry.mode === "empty"
                      ? t("ui.spaces.WorkflowDraftsSection.tableau_vide_32e1cc")
                      : t("ui.spaces.WorkflowDraftsSection.collection_renseignee_json_a6c8bf");
                return (
                  <div key={path} className="space-stack">
                    <div className="space-actions">
                      <code className="mono">{path}</code>
                      <span
                        className="badge"
                        data-testid="workflow-drafts-section-badge-item-l3279"
                      >
                        {statusBadge}
                      </span>
                      <Button
                        className="control-button"
                        isDisabled={readOnlySession}
                        onPress={() => {
                          updateLoopFixture(path, {
                            mode: "custom",
                            jsonText: '[{"id": 1, "label": "exemple"}]',
                          });
                        }}
                        data-testid="workflow-drafts-section-btn-preremplir-1-element"
                      >
                        {t("ui.spaces.WorkflowDraftsSection.preremplir_1_element_2c9683")}{" "}
                      </Button>
                      <Button
                        className="control-button"
                        isDisabled={readOnlySession}
                        onPress={() => {
                          updateLoopFixture(path, { mode: "empty", jsonText: "[]" });
                        }}
                        data-testid="workflow-drafts-section-btn-tableau-vide"
                      >
                        {t("ui.spaces.WorkflowDraftsSection.tableau_vide_ed9367")}{" "}
                      </Button>
                      <Button
                        className="control-button"
                        isDisabled={readOnlySession}
                        onPress={() => {
                          updateLoopFixture(path, { mode: "absent", jsonText: entry.jsonText });
                        }}
                        data-testid="workflow-drafts-section-btn-laisser-absente"
                      >
                        {t("ui.spaces.WorkflowDraftsSection.laisser_absente_4c482f")}{" "}
                      </Button>
                    </div>
                    {entry.mode === "custom" ? (
                      <label className="space-field">
                        <span>
                          {t("ui.spaces.WorkflowDraftsSection.valeurs_json_pour_0a62e8")} {path}
                        </span>
                        <textarea
                          className="control-input mono"
                          rows={2}
                          value={entry.jsonText}
                          readOnly={readOnlySession}
                          onChange={(event) => {
                            if (readOnlySession) return;
                            updateLoopFixture(path, {
                              mode: "custom",
                              jsonText: event.currentTarget.value,
                            });
                          }}
                          data-testid="workflow-drafts-section-input-item-l3316"
                        />
                      </label>
                    ) : null}
                  </div>
                );
              })}
              {loopFixtureError ? (
                <p
                  className="space-error-box"
                  role="alert"
                  data-testid="workflow-drafts-section-alert-item-l3335"
                >
                  {loopFixtureError}
                </p>
              ) : null}
            </div>
          ) : null}

          <div className="space-actions workflow-draft-checks">
            <Button
              className={
                stage === "review" ? "control-button control-button-primary" : "control-button"
              }
              isDisabled={
                readOnlySession ||
                !activeProject ||
                draftRevision < 1 ||
                dirty ||
                draftReadBusy ||
                blockingCommand
              }
              onPress={() => {
                if (!activeProject || draftRevision < 1 || dirty) return;
                pendingSimulateAfterValidateRef.current = false;
                void cmd.submit("ValidateWorkflowDraft", {
                  projectId: activeProject,
                  aggregateId: newUuid(),
                  expectedRevision: 0,
                  payload: {
                    draft_id: draftId,
                    draft_revision: draftRevision,
                    catalogue_snapshot_ref: null,
                  },
                });
              }}
              data-testid="workflow-drafts-section-btn-valider-brouillon"
            >
              {t("ui.spaces.WorkflowDraftsSection.valider_brouillon_47ec94")}{" "}
            </Button>
            <Button
              className="control-button"
              isDisabled={
                readOnlySession ||
                !activeProject ||
                blockingCommand ||
                draftReadBusy ||
                draftRevision < 1 ||
                !isValidUuid(validationReportId) ||
                validationFailed ||
                !validationPassed
              }
              onPress={() => {
                if (!activeProject || draftRevision < 1 || !isValidUuid(validationReportId)) return;
                const built = buildSimulationFixtures(forEachInputPaths, activeLoopFixtures);
                if (built.error) {
                  setLoopFixtureError(built.error);
                  return;
                }
                setLoopFixtureError(null);
                lastSubmittedFixturesSignatureRef.current = currentFixturesSignature;
                lastSubmittedFixturesEpochRef.current = simulationFixtureEpochRef.current;
                void cmd.submit("SimulateWorkflow", {
                  projectId: activeProject,
                  aggregateId: newUuid(),
                  expectedRevision: 0,
                  payload: {
                    draft_id: draftId,
                    validation_report_id: validationReportId.trim(),
                    scenario_name: "default",
                    seed: 42,
                    max_paths: 8,
                    fixtures: built.fixtures,
                  },
                });
              }}
              data-testid="workflow-drafts-section-btn-simuler-fixtures"
            >
              {t("ui.spaces.WorkflowDraftsSection.simuler_fixtures_3fa3d5")}{" "}
            </Button>
            <Button
              className={
                stage === "publish" ? "control-button control-button-primary" : "control-button"
              }
              isDisabled={!canPublish || blockingCommand || draftReadBusy}
              onPress={() => {
                if (!activeProject || !canPublish) return;
                void cmd.submit("PublishWorkflowVersion", {
                  projectId: activeProject,
                  aggregateId: draftId,
                  expectedRevision: draftRevision,
                  payload: {
                    draft_id: draftId,
                    draft_revision: draftRevision,
                    validation_report_id: validationReportId.trim(),
                    normalized_digest: normalizedDigest.trim(),
                    workflow_id: workflowId.trim(),
                    expected_previous_version: expectedPrevVersion,
                  },
                });
              }}
              data-testid="workflow-drafts-section-btn-publier-version"
            >
              {t("ui.spaces.WorkflowDraftsSection.publier_version_417eb7")}{" "}
            </Button>
            {!readOnlySession && activeProject ? (
              <Button
                className="control-button control-button-primary"
                data-testid="workflow-one-click-pipeline"
                isPending={oneClickPipelineBusy}
                isDisabled={oneClickPipelineBusy || blockingCommand || draftReadBusy}
                onPress={() => {
                  if (!activeProject || oneClickPipelineBusy || oneClickLockRef.current) return;
                  if (
                    !isValidWorkflowPublishId(workflowId) ||
                    !isValidExpectedPrevVersion(expectedPrevVersion)
                  ) {
                    setOneClickPipelineNotice(t("m321.workflows.pipelineStoppedPublish"));
                    return;
                  }
                  oneClickLockRef.current = true;
                  setOneClickPipelineBusy(true);
                  setOneClickPipelineNotice(null);
                  const targetProject = activeProject;
                  const targetDraftId = latestDraftIdRef.current;
                  const stillCurrent = () =>
                    projectScopeRef.current === targetProject &&
                    latestDraftIdRef.current === targetDraftId;
                  void (async () => {
                    try {
                      let currentRev = latestRevisionRef.current;
                      if (currentRev < 1 || dirty) {
                        const saved = await persistDraftSource(targetProject);
                        if (!saved || !stillCurrent()) {
                          if (stillCurrent()) {
                            setOneClickPipelineNotice(t("m321.workflows.pipelineStoppedSave"));
                          }
                          return;
                        }
                        currentRev = latestRevisionRef.current;
                      }
                      let reportId = validationReportId.trim();
                      let digest = normalizedDigest.trim();
                      if (!isValidUuid(reportId) || !digest || !validationPassed) {
                        const valCmdId = newUuid();
                        const valId = newUuid();
                        const valReceipt = await transport.submitCommand("ValidateWorkflowDraft", {
                          command_id: valCmdId,
                          project_id: targetProject,
                          aggregate_id: valId,
                          expected_revision: 0,
                          payload: {
                            draft_id: targetDraftId,
                            draft_revision: currentRev,
                            catalogue_snapshot_ref: null,
                          },
                        });
                        if (!stillCurrent()) return;
                        if (
                          valReceipt.command_id !== valCmdId ||
                          valReceipt.aggregate_id !== valId ||
                          valReceipt.state !== "completed"
                        ) {
                          setOneClickPipelineNotice(t("m321.workflows.pipelineStoppedValidate"));
                          return;
                        }
                        reportId = extractWorkflowValidationReportId(valReceipt, valId);
                        let rep: { result: unknown };
                        try {
                          rep = await transport.executeQuery("GetWorkflowValidation", {
                            project_id: targetProject,
                            payload: { validation_report_id: reportId },
                          });
                        } catch {
                          if (stillCurrent()) {
                            setOneClickPipelineNotice(t("m321.workflows.pipelineStoppedValidate"));
                          }
                          return;
                        }
                        if (!stillCurrent()) return;
                        const repRec = asOptionalRecord(rep.result);
                        const repProjectId = repRec
                          ? readOptionalString(repRec, "project_id")
                          : null;
                        const repDraftId = repRec ? readOptionalString(repRec, "draft_id") : null;
                        const repDraftRev = repRec
                          ? readOptionalNumber(repRec, "draft_revision")
                          : null;
                        const repReportId = repRec
                          ? readOptionalString(repRec, "validation_report_id")
                          : null;
                        const repStatus = repRec ? readOptionalString(repRec, "status") : null;
                        const repDigest = repRec
                          ? readOptionalString(repRec, "normalized_digest")
                          : null;
                        if (
                          repProjectId !== targetProject ||
                          repDraftId !== targetDraftId ||
                          repDraftRev !== currentRev ||
                          repReportId !== reportId ||
                          repStatus !== "valid" ||
                          !repDigest ||
                          !/^sha256:[0-9a-f]{64}$/.test(repDigest)
                        ) {
                          setOneClickPipelineNotice(t("m321.workflows.pipelineStoppedValidate"));
                          return;
                        }
                        digest = repDigest;
                      }
                      if (!stillCurrent()) return;
                      const pubCmdId = newUuid();
                      const pubReceipt = await transport.submitCommand("PublishWorkflowVersion", {
                        command_id: pubCmdId,
                        project_id: targetProject,
                        aggregate_id: targetDraftId,
                        expected_revision: currentRev,
                        payload: {
                          draft_id: targetDraftId,
                          draft_revision: currentRev,
                          validation_report_id: reportId,
                          normalized_digest: digest,
                          workflow_id: workflowId.trim(),
                          expected_previous_version: expectedPrevVersion,
                        },
                      });
                      if (!stillCurrent()) return;
                      if (
                        pubReceipt.command_id !== pubCmdId ||
                        pubReceipt.aggregate_id !== targetDraftId ||
                        pubReceipt.state !== "completed"
                      ) {
                        setOneClickPipelineNotice(t("m321.workflows.pipelineStoppedPublish"));
                        return;
                      }
                      onMutation?.();
                      setOneClickPipelineNotice(t("m321.workflows.pipelineReadyToRun"));
                      onNavigateRuns();
                    } catch (err) {
                      if (stillCurrent()) {
                        setOneClickPipelineNotice(extractErrorDetails(err).message);
                      }
                    } finally {
                      oneClickLockRef.current = false;
                      setOneClickPipelineBusy(false);
                    }
                  })();
                }}
              >
                {oneClickPipelineBusy
                  ? t("m321.workflows.pipelineRunningGeneric")
                  : t("m321.workflows.oneClickPipeline")}
              </Button>
            ) : null}
            {published ? (
              <Button
                className="control-button control-button-primary"
                data-testid="workflow-launch-now-btn"
                onPress={onNavigateRuns}
              >
                {t("m321.workflows.launchNow")}
              </Button>
            ) : null}
          </div>
          {oneClickPipelineNotice ? (
            <p
              className="space-receipt-card space-mt-1"
              role="status"
              data-testid="workflow-one-click-status"
            >
              {oneClickPipelineNotice}
            </p>
          ) : null}
        </div>
      ) : null}

      {draftRevision > 0 && stage !== "graph" && (readOnlySession || dirty || !canPublish) ? (
        <p className="space-muted">
          {readOnlySession
            ? t("ui.spaces.WorkflowDraftsSection.validation_simulation_et_pub_7fdfd5")
            : published
              ? t("ui.spaces.WorkflowDraftsSection.cette_revision_p0_est_deja_p_ba016c", {
                  p0: String(draftRevision),
                })
              : unchangedSincePublish
                ? t("ui.spaces.WorkflowDraftsSection.modifiez_puis_enregistrez_un_b33fc1")
                : dirty
                  ? "Enregistrez vos modifications avant de valider, simuler ou publier."
                  : !validationPassed
                    ? "Validez le brouillon sans erreur pour activer la simulation et la publication."
                    : t("ui.spaces.WorkflowDraftsSection.verifiez_les_informations_du_bba444")}
        </p>
      ) : null}

      {validationReport ? (
        <div
          className={
            validationReport.status === "valid"
              ? "space-receipt-card space-mt-2"
              : "space-error-box space-mt-2"
          }
          role={validationReport.status === "valid" ? "status" : "alert"}
          data-testid="workflow-validation-report"
        >
          <div>
            <strong>
              {t("ui.spaces.WorkflowDraftsSection.rapport_de_validation_1b2ec7")}{" "}
              {validationReport.status === "valid"
                ? "Valide"
                : t("ui.spaces.WorkflowDraftsSection.invalide_publication_bloquee_6b4a16")}
            </strong>
            <UiDisclosure className="ovpt-disclosure q20-tech-details">
              <UiDisclosureSummary data-testid="workflow-drafts-section-disclosure-details-du-rapport">
                {t("ui.spaces.WorkflowDraftsSection.details_du_rapport_3a8433")}
              </UiDisclosureSummary>
              <p className="mono space-muted">{validationReport.validationReportId}</p>
              {validationReport.normalizedDigest ? (
                <p className="mono space-muted">{validationReport.normalizedDigest}</p>
              ) : null}
            </UiDisclosure>
            {validationReport.diagnostics.length > 0 ? (
              <ul className="space-list space-mt-1">
                {validationReport.diagnostics.map((diag, idx) => (
                  <li key={`${diag.code}-${String(idx)}`}>
                    <strong>{diag.message}</strong>
                    {diag.suggestion ? <p>{diag.suggestion}</p> : null}
                    <UiDisclosure className="ovpt-disclosure space-muted">
                      <UiDisclosureSummary data-testid="workflow-drafts-section-disclosure-detail-technique-du-diagnost">
                        {t("ui.spaces.WorkflowDraftsSection.detail_technique_du_diagnost_8e5b25")}
                      </UiDisclosureSummary>
                      <code>
                        [{diag.severity}] {diag.code} {diag.pointer}
                      </code>
                    </UiDisclosure>
                  </li>
                ))}
              </ul>
            ) : null}
          </div>
        </div>
      ) : null}

      {validationReadNotice ? (
        <p
          className="badge badge-attention space-mt-2"
          role="status"
          data-testid="workflow-drafts-section-alert-item-l3616"
        >
          {validationReadNotice}
        </p>
      ) : null}

      {simulationReadError ? (
        <p
          className="badge badge-danger space-mt-2"
          role="alert"
          data-testid="workflow-drafts-section-alert-lecture-simulation-impossibl"
        >
          {t("ui.spaces.WorkflowDraftsSection.lecture_simulation_impossibl_eb4f10")}{" "}
          {simulationReadError}
        </p>
      ) : null}

      {/* AUI-2938, AUI-2939 & AUI-4592 : distinguer statut d’exploration, condition de succès, borne d’étapes et péremption des fixtures */}
      {simulationIsStale ? (
        <p
          className="space-warning-box space-mt-2"
          role="status"
          data-testid="workflow-simulation-stale-warning"
        >
          {t("ui.spaces.WorkflowDraftsSection.les_donnees_de_test_des_bouc_e48b3b")}{" "}
        </p>
      ) : null}
      {simulationView ? (
        <div
          className={
            simulationIsStale ||
            simulationView.completionSatisfied === false ||
            simulationView.resultStatus === "failed"
              ? "space-warning-box space-mt-2"
              : "space-receipt-card space-mt-2"
          }
          data-stale={simulationIsStale ? "true" : undefined}
          role="status"
          data-testid="workflow-simulation-summary"
        >
          <strong>
            {t("ui.spaces.WorkflowDraftsSection.simulation_deterministe_1b09e4")}
            {simulationIsStale ? t("ui.spaces.WorkflowDraftsSection.perimee_ff2032") : ""} :{" "}
            {simulationView.resultStatus === "bounded_partial"
              ? "Partielle"
              : simulationView.resultStatus === "unknown"
                ? t("ui.spaces.AutomationsSpace.statut_inconnu_4797b4")
                : formatEnumLabel(simulationView.resultStatus)}
          </strong>
          <div data-testid="workflow-simulation-completion">
            {t("ui.components.workflows.WorkflowScaleWorkbench.condition_de_succes_be9cc4")}{" "}
            {simulationView.completionSatisfied === true
              ? "Satisfaite"
              : simulationView.completionSatisfied === false
                ? t("ui.components.workflows.WorkflowScaleWorkbench.non_satisfaite_bf9377")
                : t("ui.components.workflows.WorkflowScaleWorkbench.non_renseignee_d6a3c5")}
          </div>
          <div>
            {t("ui.components.workflows.WorkflowScaleWorkbench.scenario_explore_39dec9")}{" "}
            {String(simulationView.exploredPathsCount)}{" "}
            {simulationView.exploredPathsCount > 1 ? "chemins" : "chemin"}
            {simulationView.maxPaths !== null
              ? t("ui.components.workflows.WorkflowScaleWorkbench.plafond_d_etapes_p0_d6531b", {
                  p0: String(simulationView.maxPaths),
                })
              : ""}
          </div>
          {simulationView.fixtureKeys.length > 0 ? (
            <div>
              {t("ui.spaces.WorkflowDraftsSection.donnees_de_test_3d5c98")}{" "}
              {simulationView.fixtureKeys.join(" · ")}
            </div>
          ) : null}
          {simulationView.visited.length > 0 ? (
            <div>
              {t("ui.spaces.WorkflowDraftsSection.etapes_simulees_ecf60d")}
              {String(simulationView.visited.length)}) · {simulationView.visited.join(" · ")}
            </div>
          ) : null}
          {simulationView.unexploredBranches.length > 0 ? (
            <div>
              {t("ui.components.workflows.WorkflowScaleWorkbench.branches_non_explorees_a52611")}{" "}
              {simulationView.unexploredBranches.join(" · ")}
            </div>
          ) : null}
          {simulationView.limitations.length > 0 ? (
            <div className="space-muted">{simulationView.limitations.join(" · ")}</div>
          ) : null}
        </div>
      ) : null}

      <UiDisclosure className="ovpt-disclosure q20-tech-details workflow-editor" ref={expert}>
        <UiDisclosureSummary data-testid="workflow-drafts-section-disclosure-edition-avancee-et-controle">
          {t("ui.spaces.WorkflowDraftsSection.edition_avancee_et_controle__c0de71")}
        </UiDisclosureSummary>
        {runsStatus === "loading" && runs.length === 0 ? (
          <p className="space-muted" role="status" data-testid="workflow-drafts-runs-loading">
            {t("ui.spaces.WorkflowDraftsSection.lecture_des_executions_du_pr_402b8c")}{" "}
          </p>
        ) : null}
        {runsError ? (
          <div
            className="space-error-box space-actions"
            role="alert"
            data-testid="workflow-drafts-runs-error"
          >
            <span>
              {t("ui.spaces.WorkflowDraftsSection.impossible_de_lire_les_execu_1167ac")} {runsError}
            </span>
            <Button
              className="control-button"
              onPress={() => {
                setRunsAttempt((n) => n + 1);
              }}
              data-testid="workflow-drafts-section-btn-reessayer-la-lecture-des-exe"
            >
              {t("ui.spaces.WorkflowDraftsSection.reessayer_la_lecture_des_exe_d0ca18")}{" "}
            </Button>
          </div>
        ) : null}
        {runsStatus === "ready" && runs.length === 0 ? (
          <p className="space-muted" data-testid="workflow-drafts-runs-empty">
            {t("ui.spaces.WorkflowDraftsSection.aucune_execution_enregistree_17daf8")}{" "}
          </p>
        ) : null}
        {runs.length > 0 ? (
          <div className="space-stack">
            <SmartField
              label={t("ui.spaces.WorkflowDraftsSection.execution_a_controler_7c81ac")}
              value={selectedRun?.runId ?? ""}
              options={runs.map((run) => {
                const wfDisplay = isValidUuid(run.workflowId)
                  ? `Workflow ${run.workflowId.slice(0, 8)}`
                  : workflowLabel(run.workflowId);
                return {
                  value: run.runId,
                  label: `${wfDisplay} · ${workflowStateLabel(run.state)} · #${run.runId.slice(0, 8)}`,
                  description: `Révision ${String(run.revision)} · ${run.runId}`,
                  keywords: [run.runId, run.workflowId, run.state],
                };
              })}
              onValueChange={(nextId) => {
                setSelectedRunId(nextId || null);
              }}
              testId="workflow-drafts-section-field-execution-a-controler"
            />
            {selectedRunMissing ? (
              <p
                className="space-warning-box"
                role="status"
                data-testid="workflow-drafts-section-alert-l-execution-precedemment-cho"
              >
                {t("ui.spaces.WorkflowDraftsSection.l_execution_precedemment_cho_bd7682")}{" "}
              </p>
            ) : null}
            {runsLoadMoreError ? (
              <div
                className="space-error-box space-actions"
                role="alert"
                data-testid="workflow-drafts-runs-loadmore-error"
              >
                <span>
                  {t("ui.spaces.WorkflowDraftsSection.impossible_de_charger_la_pag_94cb82")}{" "}
                  {runsLoadMoreError}
                </span>
                <Button
                  className="control-button"
                  isDisabled={runsLoadingMore}
                  onPress={() => {
                    void loadMoreRuns();
                  }}
                  data-testid="workflow-drafts-section-btn-reessayer-la-page-suivante"
                >
                  {t("ui.spaces.WorkflowDraftsSection.reessayer_la_page_suivante_17bdba")}{" "}
                </Button>
              </div>
            ) : null}
            {runsNextCursor ? (
              <div className="space-actions">
                <span className="space-muted">
                  {t("ui.spaces.WorkflowDraftsSection.affichage_des_9d96ae")} {String(runs.length)}{" "}
                  {t("ui.spaces.WorkflowDraftsSection.premieres_executions_d_autre_844b2b")}{" "}
                </span>
                <Button
                  className="control-button"
                  isDisabled={runsLoadingMore || runsStatus === "loading"}
                  isPending={runsLoadingMore}
                  onPress={() => {
                    void loadMoreRuns();
                  }}
                  data-testid="workflow-drafts-section-btn-charger-plus-d-executions"
                >
                  {t("ui.components.HierarchyInspector.charger_plus_d_executions_636889")}{" "}
                </Button>
                <Button
                  className="control-button"
                  onPress={onNavigateRuns}
                  data-testid="workflow-drafts-section-btn-voir-toutes-les-executions"
                >
                  {t("ui.spaces.WorkflowDraftsSection.voir_toutes_les_executions_9fb27f")}{" "}
                </Button>
              </div>
            ) : null}
          </div>
        ) : null}

        <label className="space-field space-mt-3">
          <span>
            {t("ui.spaces.WorkflowDraftsSection.definition_du_workflow_revis_9bbf61")}{" "}
            {String(draftRevision)})
          </span>
          {/* AUI-2891 : utiliser readOnly (focalisable clavier) en lecture seule au lieu de disabled */}
          <textarea
            className="control-input mono"
            ref={sourceEditor}
            rows={8}
            value={draftSource}
            readOnly={readOnlySession}
            disabled={!readOnlySession && (draftReadBusy || blockingCommand)}
            onChange={(e) => {
              if (readOnlySession) return;
              updateSource(e.currentTarget.value);
            }}
            data-testid="workflow-drafts-section-input-item-l3809"
          />
        </label>

        {/* AUI-1177 : paramètres de publication en lecture seule pour le lecteur */}
        <div className="space-form-grid">
          <SmartField
            label={t("ui.spaces.WorkflowDraftsSection.identifiant_workflow_a_publi_e025aa")}
            options={Array.from(new Set(workflowRows.map((wf) => wf.id)), (id) => ({
              value: id,
              label: id,
            }))}
            value={workflowId}
            disabled={readOnlySession}
            onValueChange={(next) => {
              if (!readOnlySession) setWorkflowId(next);
            }}
            allowCustomValue
            testId="workflow-drafts-section-field-identifiant-workflow-a-publi"
          />
          <label className="space-field">
            <span>{t("ui.spaces.WorkflowDraftsSection.reference_du_rapport_de_vali_af2045")}</span>
            <input
              className="control-input mono"
              value={validationReportId}
              readOnly={readOnlySession}
              placeholder={t("ui.spaces.WorkflowDraftsSection.rempli_automatiquement_apres_db5d82")}
              onChange={(e) => {
                if (!readOnlySession) setValidationReportId(e.currentTarget.value);
              }}
              data-testid="workflow-drafts-section-input-item-l3840"
            />
          </label>
          <label className="space-field">
            <span>{t("ui.spaces.WorkflowDraftsSection.empreinte_de_validation_8a3338")}</span>
            <input
              className="control-input mono"
              value={normalizedDigest}
              readOnly={readOnlySession}
              placeholder={t("ui.spaces.WorkflowDraftsSection.remplie_automatiquement_apre_d141bc")}
              onChange={(e) => {
                if (!readOnlySession) setNormalizedDigest(e.currentTarget.value);
              }}
              data-testid="workflow-drafts-section-input-item-l3852"
            />
          </label>
          <label className="space-field">
            <span>{t("ui.spaces.WorkflowDraftsSection.version_precedente_attendue_8573d9")}</span>
            <input
              type="number"
              min={0}
              className="control-input mono"
              value={expectedPrevVersion}
              readOnly={readOnlySession}
              onChange={(e) => {
                if (!readOnlySession) {
                  const raw = e.currentTarget.value.trim();
                  setExpectedPrevVersion(raw === "" ? 0 : Number(raw));
                }
              }}
              data-testid="workflow-drafts-section-input-item-l3864"
            />
          </label>
        </div>

        <div className="space-actions space-mt-2">
          <Button
            className="control-button control-button-primary"
            isDisabled={
              readOnlySession ||
              !activeProject ||
              blockingCommand ||
              draftReadBusy ||
              draftRevision > 0
            }
            onPress={() => {
              if (!activeProject) return;
              void cmd.submit("CreateWorkflowDraft", {
                projectId: activeProject,
                aggregateId: draftId,
                expectedRevision: 0,
                payload: { source: { kind: "text", text: draftSource } },
              });
            }}
            data-testid="workflow-drafts-section-btn-creer-un-brouillon-workflow"
          >
            {t("ui.spaces.WorkflowDraftsSection.creer_un_brouillon_workflow_586789")}{" "}
          </Button>
          <Button
            className="control-button"
            isDisabled={
              readOnlySession ||
              !activeProject ||
              draftRevision < 1 ||
              blockingCommand ||
              draftReadBusy ||
              activeDraftConflict !== null
            }
            onPress={() => {
              if (!activeProject || draftRevision < 1) return;
              void cmd.submit("SaveWorkflowDraft", {
                projectId: activeProject,
                aggregateId: draftId,
                expectedRevision: draftRevision,
                payload: { text: draftSource },
              });
            }}
            data-testid="workflow-drafts-section-btn-sauvegarder-brouillon"
          >
            {t("ui.spaces.WorkflowDraftsSection.sauvegarder_brouillon_3e7c01")}{" "}
          </Button>
          <Button
            className="control-button"
            isDisabled={!canNormalize}
            onPress={() => {
              if (!activeProject || !canNormalize) return;
              void cmd.submit("NormalizeWorkflowDraft", {
                projectId: activeProject,
                aggregateId: draftId,
                expectedRevision: draftRevision,
                payload: {},
              });
            }}
            data-testid="workflow-drafts-section-btn-normaliser-le-brouillon"
          >
            {t("ui.spaces.WorkflowDraftsSection.normaliser_le_brouillon_c80bfd")}{" "}
          </Button>
          {draftRevision > 0 && dirty ? (
            <span className="space-muted">
              {t("ui.spaces.WorkflowDraftsSection.sauvegardez_vos_modification_58818a")}{" "}
            </span>
          ) : null}
          <Button
            className="control-button"
            isDisabled={!canPauseRun}
            onPress={() => {
              if (!activeProject || !selectedRun || !canPauseRun) return;
              void sendRunControlWithRetry("PauseRun", selectedRun);
            }}
            data-testid="workflow-drafts-section-btn-mettre-en-pause"
          >
            {t("ui.components.WorkflowRunPanel.mettre_en_pause_4515da")}{" "}
          </Button>
          <Button
            className="control-button"
            isDisabled={!canResumeRun}
            onPress={() => {
              if (!activeProject || !selectedRun || !canResumeRun) return;
              void sendRunControlWithRetry("ResumeRun", selectedRun);
            }}
            data-testid="workflow-drafts-section-btn-reprendre-l-execution"
          >
            {t("ui.components.WorkflowRunPanel.reprendre_l_execution_32c618")}{" "}
          </Button>
          <Button
            className="control-button control-button-danger"
            isDisabled={!canCancelRun}
            onPress={() => {
              if (!activeProject || !selectedRun || !canCancelRun) return;
              setConfirmCancelRunId(selectedRun.runId);
            }}
            data-testid="workflow-drafts-section-btn-annuler-l-execution"
          >
            {t("ui.components.WorkflowRunPanel.annuler_l_execution_6bb017")}{" "}
          </Button>
        </div>

        {activeRunHasUnknownOutcome ? (
          <p
            className="space-warning-box space-mt-1"
            role="status"
            data-testid="workflow-drafts-section-alert-une-commande-precedente-sur"
          >
            {t("ui.spaces.WorkflowDraftsSection.une_commande_precedente_sur__ca7d1f")}{" "}
          </p>
        ) : selectedRunStateHint ? (
          <p className="space-muted space-mt-1">{selectedRunStateHint}</p>
        ) : null}

        {/* AUI-1174 : confirmation explicite nommant le workflow, l’état et l’identifiant de l’exécution */}
        <InlineConfirmDialog
          open={Boolean(confirmCancelRunId && selectedRun?.runId === confirmCancelRunId)}
          title={t("ui.spaces.WorkflowDraftsSection.confirmer_l_annulation_de_l__65f95e")}
          description={
            selectedRun
              ? t("ui.spaces.WorkflowDraftsSection.demander_l_arret_de_l_execut_fee0d6", {
                  p0: selectedRun.runId.slice(0, 8),
                  p1: workflowLabel(selectedRun.workflowId),
                  p2: workflowStateLabel(selectedRun.state),
                  p3: String(selectedRun.revision),
                })
              : ""
          }
          confirmLabel={t("ui.spaces.WorkflowDraftsSection.confirmer_l_annulation_6a4ef2")}
          cancelLabel={t("ui.components.ui.AiLogicAssistModal.annuler_49ba32")}
          tone="danger"
          isPending={runControlBusy}
          testId="workflow-draft-cancel-run-confirm"
          onConfirm={() => {
            const target = selectedRun;
            setConfirmCancelRunId(null);
            if (target) void sendRunControlWithRetry("CancelRun", target);
          }}
          onCancel={() => {
            setConfirmCancelRunId(null);
          }}
        />
      </UiDisclosure>

      {activeProject ? (
        <section
          ref={library}
          tabIndex={-1}
          className="workflow-catalog"
          aria-label={t("ui.spaces.WorkflowDraftsSection.versions_publiees_5cf76f")}
        >
          <div className="panel-header">
            <h4>{t("ui.spaces.WorkflowDraftsSection.versions_publiees_5cf76f")}</h4>
            {workflowsRead.loadingMore ? (
              <span
                className="space-muted"
                role="status"
                data-testid="workflow-drafts-section-alert-chargement-des-pages-suivant"
              >
                {t("ui.spaces.WorkflowDraftsSection.chargement_des_pages_suivant_68a745")}{" "}
              </span>
            ) : null}
            {showMissingNavVersionWarning ? (
              <p
                className="space-muted"
                role="status"
                data-testid="workflow-drafts-section-alert-la-version-demandee-ne-figur"
              >
                {t("ui.spaces.WorkflowDraftsSection.la_version_demandee_ne_figur_2468d3")}{" "}
              </p>
            ) : null}
            <Button
              className="control-button"
              onPress={refresh}
              data-testid="workflow-drafts-section-btn-actualiser-workflows"
            >
              {t("ui.spaces.WorkflowDraftsSection.actualiser_workflows_85537f")}{" "}
            </Button>
          </div>
          {/* AUI-3112 : signaler une version absente reçue via ?workflowVersion=... */}
          {missingUrlVersionId ? (
            <div
              className="space-warning-box space-actions space-mb-2"
              role="status"
              data-testid="workflow-missing-url-version"
            >
              <span>
                {t("ui.spaces.WorkflowDraftsSection.la_version_demandee_bb8553")}
                {missingUrlVersionId}
                {t("ui.spaces.WorkflowDraftsSection.ne_figure_pas_dans_le_catalo_a87209")}{" "}
              </span>
              <Button
                className="control-button"
                onPress={() => {
                  setSelectedVersion(null);
                }}
                data-testid="workflow-drafts-section-btn-revenir-au-catalogue"
              >
                {t("ui.spaces.StudioSpace.revenir_au_catalogue_f91707")}{" "}
              </Button>
            </div>
          ) : null}
          <label className="space-field">
            {t("ui.spaces.WorkflowDraftsSection.rechercher_une_version_publi_fd6577")}{" "}
            <input
              className="control-input"
              type="search"
              value={libraryFilter}
              onChange={(event) => {
                setLibraryFilter(event.currentTarget.value);
                setVisibleCatalogCount(CATALOG_PAGE_SIZE);
              }}
              placeholder={t("ui.spaces.WorkflowDraftsSection.nom_ou_reference_du_workflow_2d2bd2")}
              data-testid="workflow-drafts-section-input-rechercher-une-version-publi"
            />
          </label>
          <QueryStateView
            reading={workflowsRead}
            emptyCheck={(items) => items.length === 0}
            emptyLabel={t("ui.spaces.WorkflowDraftsSection.aucune_version_publiee_dans__cedf36")}
            onRetry={refresh}
            testId="workflow-drafts-section-query-item-l4069"
          >
            {() => {
              if (filteredWorkflows.length === 0) {
                return (
                  <div
                    className="space-actions"
                    role="status"
                    data-testid="workflow-drafts-section-alert-effacer-le-filtre"
                  >
                    <p className="space-muted">
                      {t("ui.spaces.WorkflowDraftsSection.aucune_version_publiee_ne_co_651cd8")}
                    </p>
                    {libraryFilter.trim().length > 0 ? (
                      <Button
                        className="control-button"
                        onPress={() => {
                          setLibraryFilter("");
                        }}
                        data-testid="workflow-drafts-section-btn-effacer-le-filtre"
                      >
                        {t("ui.components.AgentTreePanel.effacer_le_filtre_46f23a")}{" "}
                      </Button>
                    ) : null}
                  </div>
                );
              }
              return (
                <>
                  <ul className="space-list workflow-catalog-list">
                    {(() => {
                      const accessibleTitles =
                        disambiguateWorkflowAccessibleNames(visibleCatalogRows);
                      return visibleCatalogRows.map((wf, rowIndex) => {
                        const isIntentRef = /^wf\.intent\./u.test(wf.id);
                        const displayTitle = isValidUuid(wf.id)
                          ? t("ui.components.WorkflowRunPreparationFields.workflow_publie_dda47c")
                          : workflowLabel(wf.id);
                        const isShown =
                          selectedVersion?.id === wf.versionId && selectedVersion.visible;
                        const actionVerb = isShown
                          ? t("ui.spaces.WorkflowDraftsSection.masquer_le_graphe_f8aef9")
                          : t("ui.spaces.WorkflowDraftsSection.voir_le_graphe_20d61b");
                        const accessibleWorkflowTitle =
                          accessibleTitles[rowIndex] ??
                          workflowAccessibleName(wf.id, wf.version, wf.versionId);
                        return (
                          <li key={`${wf.id}-${String(wf.version)}`} className="space-list-row">
                            <strong title={wf.id}>
                              {displayTitle} {t("ui.spaces.WorkflowDraftsSection.v_26c12f")}
                              {String(wf.version)}
                            </strong>
                            {isIntentRef ? (
                              <span className="space-muted" title={wf.id}>
                                {t(
                                  "ui.components.charts.ModelCostComparisonChart.reference_f8130b",
                                )}{" "}
                                {wf.id.slice(-8)}
                              </span>
                            ) : null}
                            <span
                              className="badge"
                              data-testid="workflow-drafts-section-badge-item-l4125"
                            >
                              {workflowStateLabel(wf.status)}
                            </span>
                            {wf.versionId ? (
                              <Button
                                className="control-button"
                                aria-pressed={isShown}
                                aria-label={`${actionVerb} — ${accessibleWorkflowTitle}`}
                                onPress={() => {
                                  if (
                                    navigationTarget?.kind === "workflow" &&
                                    navigationTarget.projectId === activeProject
                                  ) {
                                    handledNavigation.current = navigationTarget.nonce;
                                  }
                                  setSelectedVersion((current) => ({
                                    id: wf.versionId,
                                    visible: current?.id === wf.versionId ? !current.visible : true,
                                  }));
                                }}
                                data-testid="workflow-drafts-section-btn-action-verb-accessible-workf"
                              >
                                {actionVerb}
                              </Button>
                            ) : null}
                          </li>
                        );
                      });
                    })()}
                  </ul>
                  {filteredWorkflows.length > visibleCatalogRows.length ? (
                    <div className="space-actions space-mt-2">
                      <span className="space-muted">
                        {t("ui.components.workflows.WorkflowScaleWorkbench.affichage_de_a5fede")}{" "}
                        {String(visibleCatalogRows.length)} sur {String(filteredWorkflows.length)}{" "}
                        versions
                      </span>
                      <Button
                        className="control-button"
                        onPress={() => {
                          setVisibleCatalogCount((n) => n + CATALOG_PAGE_SIZE);
                        }}
                        data-testid="workflow-drafts-section-btn-afficher-plus-de-versions"
                      >
                        {t("ui.spaces.WorkflowDraftsSection.afficher_plus_de_versions_9de28b")}{" "}
                      </Button>
                    </div>
                  ) : null}
                </>
              );
            }}
          </QueryStateView>
          {/* AUI-1184 & AUI-4598 : signaler si la version ouverte est masquée par le filtre actif et fournir une fermeture indépendante de la pagination */}
          {selectedPublished && selectedVersion ? (
            <>
              <div hidden={!(selectedVersion.visible && selectedPublishedInFilter)}>
                <div
                  className="space-actions space-mb-2"
                  data-testid="workflow-published-graph-bar"
                >
                  <span>
                    {t("ui.spaces.WorkflowDraftsSection.graphe_affiche_8fcc3f")}{" "}
                    <strong>
                      {workflowLabel(selectedPublished.id)}{" "}
                      {t("ui.spaces.WorkflowDraftsSection.v_26c12f")}
                      {String(selectedPublished.version)}
                    </strong>
                  </span>
                  {!selectedPublishedInVisibleRows && selectedPublishedIndex >= 0 ? (
                    <Button
                      className="control-button"
                      data-testid="workflow-published-reveal-row"
                      onPress={() => {
                        setVisibleCatalogCount((current) =>
                          Math.max(current, selectedPublishedIndex + 1),
                        );
                      }}
                    >
                      {t(
                        "ui.spaces.WorkflowDraftsSection.afficher_cette_version_dans__99a3eb",
                      )}{" "}
                    </Button>
                  ) : null}
                  <Button
                    className="control-button"
                    data-testid="workflow-published-close-graph"
                    onPress={() => {
                      setSelectedVersion({ id: selectedPublished.versionId, visible: false });
                    }}
                  >
                    {t("ui.spaces.WorkflowDraftsSection.fermer_le_graphe_c70771")}{" "}
                  </Button>
                </div>
                <PublishedWorkflowGraph
                  transport={transport}
                  projectId={activeProject}
                  versionId={selectedPublished.versionId}
                  digest={selectedPublished.digest}
                />
              </div>
              {selectedVersion.visible && !selectedPublishedInFilter ? (
                <div
                  className="space-warning-box space-actions space-mt-2"
                  role="status"
                  data-testid="workflow-selected-hidden-by-filter"
                >
                  <span>
                    {t("ui.spaces.WorkflowDraftsSection.le_graphe_ouvert_4dd66d")}{" "}
                    {workflowLabel(selectedPublished.id)}{" "}
                    {t("ui.spaces.WorkflowDraftsSection.v_26c12f")}{" "}
                    {String(selectedPublished.version)}{" "}
                    {t("ui.spaces.WorkflowDraftsSection.est_masque_par_le_filtre_act_a0067a")}{" "}
                  </span>
                  <Button
                    className="control-button"
                    onPress={() => {
                      setLibraryFilter("");
                    }}
                    data-testid="workflow-drafts-section-btn-effacer-le-filtre-2"
                  >
                    {t("ui.components.AgentTreePanel.effacer_le_filtre_46f23a")}{" "}
                  </Button>
                  <Button
                    className="control-button"
                    onPress={() => {
                      setSelectedVersion({ id: selectedPublished.versionId, visible: false });
                    }}
                    data-testid="workflow-drafts-section-btn-masquer-le-graphe"
                  >
                    {t("ui.spaces.WorkflowDraftsSection.masquer_le_graphe_f8aef9")}{" "}
                  </Button>
                </div>
              ) : null}
            </>
          ) : null}
        </section>
      ) : null}

      <RunControlFeedbackBanner
        feedback={displayedRunFeedback?.feedback ?? null}
        testId="run-control-feedback"
        onInspectReceipt={() => {
          if (displayedRunFeedback?.feedback.kind !== "outcome_unknown") return;
          const targetRunId = displayedRunFeedback.runId;
          const targetFeedback = displayedRunFeedback.feedback;
          const targetCommandId = targetFeedback.commandId;
          const targetOperation = targetFeedback.operation;
          setRunControlFeedbackByRun((prev) => {
            const currentFb = prev.get(targetRunId);
            if (currentFb?.kind !== "outcome_unknown" || currentFb.commandId !== targetCommandId) {
              return prev;
            }
            const updated = new Map(prev);
            updated.set(targetRunId, {
              ...currentFb,
              inspectionStatus: "loading",
              inspectionError: null,
            });
            return updated;
          });
          void transport
            .executeQuery("GetCommandReceipt", {
              project_id: targetFeedback.projectId,
              payload: { command_id: targetCommandId },
            })
            .then((response) => {
              // AUI-4594 : rapprocher le reçu de la commande et de l’exécution, puis lever le verrou uniquement si l’issue est définitive.
              const classified = classifyDraftRunReceipt(
                response.result,
                targetCommandId,
                targetRunId,
              );
              setRunControlFeedbackByRun((prev) => {
                const currentFb = prev.get(targetRunId);
                if (
                  currentFb?.kind !== "outcome_unknown" ||
                  currentFb.commandId !== targetCommandId
                ) {
                  return prev;
                }
                const updated = new Map(prev);
                if (classified.verdict === "applied") {
                  updated.set(targetRunId, {
                    kind: "success",
                    message: `Reçu vérifié : la commande ${targetOperation} est confirmée (${classified.rawState}). Relecture de l’exécution en cours.`,
                    details: `cmd=${targetCommandId} · run=${targetRunId} · état=${classified.rawState}`,
                  });
                } else if (classified.verdict === "refused") {
                  updated.set(targetRunId, {
                    kind: "error",
                    message: `Reçu vérifié : la commande ${targetOperation} a été refusée (${classified.rawState}). Les commandes de pilotage sont déverrouillées.`,
                    details: `cmd=${targetCommandId} · run=${targetRunId} · état=${classified.rawState}`,
                  });
                } else {
                  updated.set(targetRunId, {
                    ...currentFb,
                    inspectedReceipt: response.result,
                    inspectionStatus: "loaded",
                    inspectionError: null,
                  });
                }
                return updated;
              });
              if (classified.verdict === "applied" || classified.verdict === "refused") {
                setRunsAttempt((n) => n + 1);
                refresh();
              }
            })
            .catch((error: unknown) => {
              const details = extractErrorDetails(error);
              setRunControlFeedbackByRun((prev) => {
                const currentFb = prev.get(targetRunId);
                if (
                  currentFb?.kind !== "outcome_unknown" ||
                  currentFb.commandId !== targetCommandId
                ) {
                  return prev;
                }
                const updated = new Map(prev);
                updated.set(targetRunId, {
                  ...currentFb,
                  inspectedReceipt: null,
                  inspectionStatus: "error",
                  inspectionError: details.message,
                });
                return updated;
              });
            });
        }}
      />
      {displayedRunFeedback?.feedback.kind === "outcome_unknown" &&
      displayedRunFeedback.feedback.inspectionStatus === "loaded" ? (
        <p
          className="space-warning-box space-mt-1"
          role="status"
          data-testid="workflow-drafts-receipt-inconclusive"
        >
          {t("ui.spaces.WorkflowDraftsSection.le_recu_consulte_ne_tranche__4ac7d5")}{" "}
        </p>
      ) : null}

      <CommandFeedbackBox
        state={cmd.state}
        testId="workflows-command-feedback"
        onRetryPreserved={() => {
          void cmd.retryPreserved();
        }}
        onInspectReceipt={() => {
          void cmd.inspectReceipt();
        }}
      />

      <ParityOperationDrawer
        requireDiagnosticMode
        spaceId="workflows"
        transport={transport}
        projectId={activeProject}
        defaultAggregateId={draftId}
      />
    </section>
  );
}
