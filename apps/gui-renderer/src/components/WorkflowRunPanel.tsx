// SPDX-License-Identifier: Apache-2.0
import {
  type SubmitEvent,
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { Button } from "react-aria-components";
import { useI18n, t, createLocalizedMap } from "../i18n";
import { NavigationTargetContext } from "../ipc/navigationTarget";
import { ProjectContext } from "../ipc/projectContext";
import { useRuntimeContext } from "../ipc/runtimeContext";
import { list, number, record, text } from "../ipc/projections";
import type { GuiCommandInput, GuiQueryInput, TransportAdapter } from "../ipc/types";
import { type Reading, useIpcRead } from "../ipc/useIpcRead";
import { newUuid, UUID_PATTERN } from "../ipc/uuid";
import {
  InlineConfirmDialog,
  RunControlFeedbackBanner,
  type RunControlFeedbackState,
  executeRunControlWithRetry,
  decodeRecordList,
  asOptionalRecord,
  readString,
  readNumber,
  formatEnumLabel,
  inspectRunControlReceipt,
  isValidUuid,
  openShellContextSelector,
  readUrlSearchParam,
  syncUrlSearchParams,
  useProjectDirectory,
  useUrlSearchParamSync,
} from "../spaces/shared";
import { GitBranch } from "lucide-react";
import { SmartField } from "./SmartField";
import {
  WorkflowRunFlowChart,
  type LiveWorkflowStepProgress,
  type LiveWorkflowStepState,
} from "./charts/WorkflowRunFlowChart";
import { EmptyState } from "./ui/EmptyState";
import { AiGuardBlockCta } from "./suite/AiGuardBlockCta";
import { StructuredDataView, StructuredDetailModal } from "./ui/StructuredDetailModal";
import { PublishedWorkflowGraph } from "./workflows/PublishedWorkflowGraph";
import { workflowLabel } from "./workflows/workflowGraphModel";
import { WorkflowRunCreateForm } from "./WorkflowRunCreateForm";
import "./WorkflowRunPanel.css";

const RUN_STATES = createLocalizedMap([
  ["prepared", "ui.components.WorkflowRunPanel.prepare_b243d7"],
  ["running", "ui.components.WorkflowRunPanel.en_cours_bc9b53"],
  ["paused", "ui.components.WorkflowRunPanel.en_pause_3a366d"],
  ["blocked", "ui.components.WorkflowRunPanel.bloque_70f90b"],
  ["cancelling", "ui.components.WorkflowRunPanel.annulation_en_cours_bad5db"],
  ["cancelled", "ui.components.WorkflowRunPanel.annule_34cd87"],
  ["succeeded", "ui.components.WorkflowRunPanel.reussi_7f3423"],
  ["failed", "ui.components.WorkflowRunPanel.echec_0ff45f"],
]);
const RUN_PURPOSES = createLocalizedMap([
  ["operational", "ui.components.WorkflowRunPanel.operationnel_f4036a"],
  ["evaluation", "ui.components.WorkflowRunPanel.evaluation_9aa96c"],
]);
const AUTOMATION_MODES = createLocalizedMap([
  ["replay", "ui.components.WorkflowRunPanel.rejeu_deterministe_e00a5e"],
  ["supervised", "ui.components.WorkflowRunPanel.supervise_par_blocs_94a960"],
  ["review", "ui.components.WorkflowRunPanel.revue_controlee_569a4b"],
]);
const OPAQUE_SEAL_ID_PATTERN = /^(?:av|dr)-[0-9a-f]{24,}$/i;

function formatAutomationMode(raw: string): string {
  return AUTOMATION_MODES.get(raw.toLowerCase()) ?? formatEnumLabel(raw);
}

type ForEachCursorView = {
  readonly key: string;
  readonly loopId: string;
  readonly stepId: string;
  readonly nextIndex: number;
  readonly itemCount: number;
  readonly phase: string;
};

function focusedBatch(cursors: readonly ForEachCursorView[]) {
  if (cursors.length === 1) return cursors[0];
  const pending = cursors.filter((c) => c.phase === "after_batch" || c.nextIndex < c.itemCount);
  return pending.length === 1 ? pending[0] : undefined;
}

function normalizeLiveStepState(raw: string, approvalRequired = false): LiveWorkflowStepState {
  if (approvalRequired) return "awaiting_approval";
  const value = raw.toLowerCase();
  if (
    value === "succeeded" ||
    value === "completed" ||
    value === "observed_success" ||
    value === "done"
  ) {
    return "succeeded";
  }
  if (
    value === "failed" ||
    value === "observed_failure" ||
    value === "cancelled" ||
    value === "revoked"
  ) {
    return "failed";
  }
  if (
    value === "approval_required" ||
    value === "awaiting_approval" ||
    value === "approval_pending"
  ) {
    return "awaiting_approval";
  }
  if (
    value === "awaiting_decision" ||
    value === "waiting_evidence" ||
    value === "blocked" ||
    value === "paused" ||
    value === "outcome_unknown"
  ) {
    return value;
  }
  if (
    value === "running" ||
    value === "dispatching" ||
    value === "dispatched" ||
    value === "in_flight" ||
    value === "awaiting_observation"
  ) {
    return "running";
  }
  return "pending";
}

// Active work takes precedence. A node is complete only when all its iterations succeeded.
function iterationPriority(state: LiveWorkflowStepState): number {
  if (state === "succeeded") return 0;
  if (state === "pending") return 1;
  if (state === "failed") return 2;
  return 3;
}

function extractLiveSteps(
  fields: Record<string, unknown>,
  forEachCursors: readonly ForEachCursorView[],
): LiveWorkflowStepProgress[] {
  const byId = new Map<string, LiveWorkflowStepProgress>();
  const stepIdToNodeId = new Map<string, string>();
  const rawSteps = Array.isArray(fields.steps) ? fields.steps : [];
  // Keep history in the graph, and show the latest attempt for each iteration in the strip.
  const latestAttempts = new Map<string, Record<string, unknown>>();
  for (const entry of rawSteps) {
    const rec = asOptionalRecord(entry);
    if (!rec) continue;
    const id = readString(rec, "definition_node_id") || readString(rec, "step_id");
    const key = JSON.stringify([id, rec.iteration_vector ?? rec.iteration_id ?? null]);
    const previous = latestAttempts.get(key);
    if (!previous || readNumber(rec, "step_attempt", 0) >= readNumber(previous, "step_attempt", 0))
      latestAttempts.set(key, rec);
  }
  for (const rec of latestAttempts.values()) {
    const rawStepId = readString(rec, "step_id");
    const defNodeId = readString(rec, "definition_node_id");
    if (rawStepId && defNodeId) {
      stepIdToNodeId.set(rawStepId, defNodeId);
    }
    const nodeId = defNodeId || rawStepId;
    if (!nodeId) continue;
    const state = normalizeLiveStepState(
      readString(rec, "state", "pending"),
      rec.approval_required === true,
    );
    const prev = byId.get(nodeId);
    if (!prev || iterationPriority(state) >= iterationPriority(prev.state)) {
      byId.set(nodeId, {
        id: nodeId,
        label: isValidUuid(nodeId)
          ? t("ui.components.WorkflowRunPanel.etape_d_execution_744cf0")
          : workflowLabel(nodeId),
        state,
      });
    }
  }
  const stepNodes = new Set(byId.keys());
  const rawActions = Array.isArray(fields.replay_actions) ? fields.replay_actions : [];
  for (const entry of rawActions) {
    const rec = asOptionalRecord(entry);
    if (!rec) continue;
    const nodeId = readString(
      rec,
      "definition_node_id",
      readString(rec, "action_type", readString(rec, "action_id")),
    );
    // Replay actions arrive in recorded order. A previous action on the same node is not a step projection.
    if (!nodeId || stepNodes.has(nodeId)) continue;
    byId.set(nodeId, {
      id: nodeId,
      label: workflowLabel(nodeId),
      state: normalizeLiveStepState(readString(rec, "state", "pending")),
    });
  }
  const runTerminalSucceeded =
    readString(fields, "state").toLowerCase() === "succeeded" ||
    readString(fields, "state").toLowerCase() === "completed";
  const byOwner = new Map<string, ForEachCursorView[]>();
  for (const cursor of forEachCursors) {
    const owner = stepIdToNodeId.get(cursor.stepId) ?? cursor.stepId;
    const group = byOwner.get(owner) ?? [];
    group.push(cursor);
    byOwner.set(owner, group);
  }
  for (const [resolvedKey, group] of byOwner) {
    const cursor = focusedBatch(group);
    if (!cursor) continue;
    const existing = byId.get(resolvedKey);
    const detail = [cursor.loopId, `${String(cursor.nextIndex)} / ${String(cursor.itemCount)}`]
      .filter(Boolean)
      .join(" · ");
    // next_index only counts consumed items. The final after_batch work
    // can still be active or have failed at this exact position.
    const cursorDone =
      runTerminalSucceeded ||
      (!existing &&
        cursor.phase === "body" &&
        cursor.itemCount > 0 &&
        cursor.nextIndex >= cursor.itemCount);
    const humanLabel =
      existing?.label ??
      (isValidUuid(resolvedKey) ? "Traitement par lot" : workflowLabel(resolvedKey));
    byId.set(resolvedKey, {
      id: resolvedKey,
      label: humanLabel,
      state: cursorDone ? "succeeded" : (existing?.state ?? normalizeLiveStepState(cursor.phase)),
      detail,
    });
  }
  return Array.from(byId.values());
}

type RunTarget = { projectId: string; runId: string; navigationNonce?: number | undefined };

function runDetails(value: unknown, target: RunTarget | null) {
  const fields = record(value);
  if (target === null || fields.project_id !== target.projectId || fields.run_id !== target.runId) {
    throw new Error(t("ui.components.WorkflowRunPanel.projection_du_run_hors_de_la_828162"));
  }
  const state = text(fields.state);
  const purpose = text(fields.purpose);
  const isPrepared = state === "prepared";
  const forEachCursors: ForEachCursorView[] = Array.isArray(fields.for_each_cursors)
    ? fields.for_each_cursors.flatMap((entry) => {
        if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
          return [];
        }
        const cur = entry as Record<string, unknown>;
        const stepId =
          typeof cur.step_id === "string"
            ? cur.step_id
            : t("ui.components.WorkflowRunPanel.etape_4605a3");
        const loopId = typeof cur.loop_id === "string" ? cur.loop_id : "";
        return [
          {
            stepId,
            loopId,
            key: JSON.stringify([target.runId, stepId, loopId]),
            nextIndex: typeof cur.next_index === "number" ? cur.next_index : 0,
            itemCount: typeof cur.item_count === "number" ? cur.item_count : 0,
            phase: typeof cur.phase === "string" ? cur.phase : "running",
          },
        ];
      })
    : [];
  const replayWorkersCount = Array.isArray(fields.replay_workers)
    ? fields.replay_workers.length
    : 0;
  const previewDigest =
    typeof fields.preview_digest === "string" && fields.preview_digest.length > 0
      ? fields.preview_digest
      : null;
  const stepsCoverageTruncated = asOptionalRecord(fields.steps_coverage)?.status === "truncated";
  return {
    runId: target.runId,
    rawState: state,
    state: RUN_STATES.get(state) ?? state,
    isPrepared,
    purpose: RUN_PURPOSES.get(purpose) ?? purpose,
    revision: number(fields.revision),
    missionId: text(fields.mission_id),
    workflowVersion: text(fields.workflow_version_id),
    definitionHash: text(fields.definition_hash),
    bundleHash: text(fields.effective_bundle_hash),
    previewDigest,
    forEachCursors,
    liveSteps: extractLiveSteps(fields, forEachCursors),
    stepsCoverageTruncated,
    replayWorkersCount,
    snapshot: fields,
    offersStart:
      isPrepared &&
      purpose === "operational" &&
      ((typeof fields.plan === "object" && fields.plan !== null && !Array.isArray(fields.plan)) ||
        (typeof fields.automation === "object" &&
          fields.automation !== null &&
          !Array.isArray(fields.automation))),
  };
}

type StartFeedback =
  | { kind: "submitting" }
  | { kind: "observing"; previousRevision: number }
  | { kind: "retryable"; command: GuiCommandInput }
  | { kind: "conflict" | "refreshing" }
  | { kind: "stale" }
  | { kind: "outcome_unknown"; commandId: string; reason: string }
  | { kind: "refused"; explanation: string | null };

function ObservedCsvReports({ snapshot }: { snapshot: Record<string, unknown> }) {
  useI18n();
  const reports = (Array.isArray(snapshot.replay_actions) ? snapshot.replay_actions : []).flatMap(
    (entry) => {
      const action = asOptionalRecord(entry);
      const outputs = asOptionalRecord(action?.outputs);
      const summary = asOptionalRecord(outputs?.summary);
      return action &&
        outputs &&
        summary &&
        typeof outputs.report_complete === "boolean" &&
        typeof outputs.all_matched === "boolean"
        ? [{ action, outputs, summary }]
        : [];
    },
  );
  const count = (value: unknown) =>
    typeof value === "number" && Number.isFinite(value)
      ? String(value)
      : typeof value === "string" && /^-?\d+$/.test(value)
        ? value
        : t("ui.components.WorkflowRunPanel.non_observe_d0b3a9");
  return reports.map(({ action, outputs, summary }, index) => (
    <section
      key={typeof action.action_id === "string" ? action.action_id : index}
      className="workflow-run-csv-report"
      aria-label={t("ui.components.WorkflowRunPanel.resultat_du_rapprochement_cs_e362aa")}
      data-testid="csv-run-report"
    >
      <h4>{t("ui.components.WorkflowRunPanel.resultat_du_rapprochement_cs_e362aa")}</h4>
      <p>
        {outputs.report_complete === true
          ? t("ui.components.WorkflowRunPanel.rapport_complet_bec9af")
          : outputs.report_complete === false
            ? t("ui.components.WorkflowRunPanel.rapport_incomplet_43ba1b")
            : t("ui.components.WorkflowRunPanel.fin_du_rapport_non_observee_a5f749")}
      </p>
      <p>
        {outputs.all_matched === true
          ? t("ui.components.WorkflowRunPanel.toutes_les_lignes_concordent_b3178c")
          : outputs.all_matched === false
            ? t("ui.components.WorkflowRunPanel.ecarts_detectes_71834a")
            : t("ui.components.WorkflowRunPanel.concordance_non_observee_167c3c")}
      </p>
      <dl>
        <dt>{t("ui.components.WorkflowRunPanel.lignes_a_gauche_f807bc")}</dt>
        <dd>{count(summary.left_row_count)}</dd>
        <dt>{t("ui.components.WorkflowRunPanel.lignes_a_droite_5c04b2")}</dt>
        <dd>{count(summary.right_row_count)}</dd>
        <dt>{t("ui.components.WorkflowRunPanel.lignes_concordantes_ab8316")}</dt>
        <dd>{count(summary.matched_count)}</dd>
        <dt>{t("ui.components.WorkflowRunPanel.absentes_a_gauche_3725b8")}</dt>
        <dd>{count(summary.missing_left_count)}</dd>
        <dt>{t("ui.components.WorkflowRunPanel.absentes_a_droite_6fd212")}</dt>
        <dd>{count(summary.missing_right_count)}</dd>
        <dt>{t("ui.components.WorkflowRunPanel.ecarts_de_colonnes_ou_de_mon_936d0b")}</dt>
        <dd>{count(summary.mismatch_count)}</dd>
        <dt>{t("ui.components.WorkflowRunPanel.groupes_de_cles_en_doublon_cbd37f")}</dt>
        <dd>{count(summary.duplicate_count)}</dd>
        <dt>{t("ui.components.WorkflowRunPanel.mutations_appliquees_f8cd34")}</dt>
        <dd>{count(outputs.mutation_count)}</dd>
      </dl>
      {Array.isArray(summary.amount_totals)
        ? summary.amount_totals.map((entry, totalIndex) => {
            const total = asOptionalRecord(entry);
            return total ? (
              <div key={totalIndex}>
                <h5>
                  {t("ui.components.WorkflowRunPanel.totaux_c299ce")}{" "}
                  {typeof total.column === "string"
                    ? total.column
                    : t("ui.components.WorkflowRunPanel.colonne_non_observee_fb1bb6")}
                </h5>
                <p>{t("ui.components.WorkflowRunPanel.valeurs_en_unites_mineures_120fec")}</p>
                <dl>
                  <dt>{t("ui.components.WorkflowRunPanel.total_a_gauche_fe09a2")}</dt>
                  <dd>{count(total.left_total_minor)}</dd>
                  <dt>{t("ui.components.WorkflowRunPanel.total_a_droite_c966ab")}</dt>
                  <dd>{count(total.right_total_minor)}</dd>
                  <dt>{t("ui.components.WorkflowRunPanel.ecart_observe_30ed78")}</dt>
                  <dd>{count(total.delta_minor)}</dd>
                </dl>
              </div>
            ) : null;
          })
        : null}
      <details className="workflow-run-expert">
        <summary data-testid="workflow-run-disclosure-references-du-rapport-observ">
          {t("ui.components.WorkflowRunPanel.references_du_rapport_observ_11f65e")}
        </summary>
        <dl>
          {[
            [t("ui.components.WorkflowRunPanel.revision_des_donnees_6c71ef"), "data_revision_id"],
            ["Empreinte de la source gauche", "left_source_digest"],
            ["Empreinte de la source droite", "right_source_digest"],
            ["Empreinte du rapport", "report_digest"],
            [t("ui.components.WorkflowRunPanel.contenu_conserve_827be5"), "report_content_hash"],
          ].map(([label, key]) =>
            typeof outputs[key ?? ""] === "string" ? (
              <div key={key}>
                <dt>{label}</dt>
                <dd>
                  <code>{String(outputs[key ?? ""])}</code>
                </dd>
              </div>
            ) : null,
          )}
        </dl>
      </details>
    </section>
  ));
}

function classifyInspectedRunReceipt(
  receipt: unknown,
  expectedCommandId: string,
  expectedAggregateId?: string,
): "applied" | "refused" | "inconclusive" {
  const outer = asOptionalRecord(receipt);
  if (!outer) return "inconclusive";
  const lineageStatus = readString(outer, "lineage_status");
  if (lineageStatus !== "current") {
    return "inconclusive";
  }
  const rec = asOptionalRecord(outer.receipt);
  if (!rec) return "inconclusive";
  const receiptCommandId = readString(rec, "command_id");
  if (
    !receiptCommandId ||
    !isValidUuid(receiptCommandId) ||
    receiptCommandId !== expectedCommandId
  ) {
    return "inconclusive";
  }
  if (expectedAggregateId) {
    const receiptAggregateId = readString(rec, "aggregate_id");
    if (!receiptAggregateId || receiptAggregateId !== expectedAggregateId) {
      return "inconclusive";
    }
  }
  const state = readString(rec, "state").toLowerCase();
  if (
    state === "accepted" ||
    state === "applied" ||
    state === "completed" ||
    state === "succeeded"
  ) {
    return "applied";
  }
  if (state === "rejected" || state === "blocked" || state === "refused" || state === "failed") {
    return "refused";
  }
  return "inconclusive";
}

type RunControlStatusUpdater =
  | RunControlFeedbackState
  | null
  | ((prev: RunControlFeedbackState | null) => RunControlFeedbackState | null);

function RunDetail({
  headingId,
  read,
  target,
  refresh,
  onConfirmed,
  transport,
  daemonReady = false,
  onMutation,
  externalControlStatus,
  onExternalControlStatusChange,
}: {
  headingId: string;
  read: Reading<ReturnType<typeof runDetails>>;
  target: RunTarget;
  refresh: () => void;
  onConfirmed: () => void;
  transport: TransportAdapter;
  daemonReady?: boolean;
  onMutation?: (() => void) | undefined;
  externalControlStatus?: RunControlFeedbackState | null | undefined;
  onExternalControlStatusChange?: ((next: RunControlStatusUpdater) => void) | undefined;
}) {
  useI18n();
  const { remoteSession } = useRuntimeContext();
  const readOnlySession = remoteSession?.read_only === true;
  const [feedback, setFeedback] = useState<StartFeedback | null>(null);
  const [startReconcileNotice, setStartReconcileNotice] = useState<string | null>(null);
  const [localControlStatus, setLocalControlStatus] = useState<RunControlFeedbackState | null>(
    null,
  );
  const controlStatus = onExternalControlStatusChange
    ? (externalControlStatus ?? null)
    : localControlStatus;
  const setControlStatus = useCallback(
    (next: RunControlStatusUpdater) => {
      if (onExternalControlStatusChange) {
        onExternalControlStatusChange(next);
      } else {
        setLocalControlStatus(next);
      }
    },
    [onExternalControlStatusChange],
  );
  const [controlling, setControlling] = useState(false);
  const [batchKey, setBatchKey] = useState("");
  const controlLockRef = useRef(false);
  const [inspectingRun, setInspectingRun] = useState(false);
  const [plannedSteps, setPlannedSteps] = useState<{
    readonly versionId: string;
    readonly count: number;
  } | null>(null);
  const sending = useRef(false);
  const lastConfirmedStart = useRef<number | null>(null);
  const controls = useRef<HTMLDivElement>(null);
  const verified = read.state === "ready" ? read.data : null;
  const previous = read.state === "ready" ? undefined : read.previousData;
  const detail = verified ?? (previous?.runId === target.runId ? previous : null);
  // Keep run controls interactive across background SSE refreshes while detail matches this run;
  // executeRunControlWithRetry reconciles the latest revision cleanly on the server.
  const controllable = verified ?? (read.state === "loading" ? detail : null);
  const waiting =
    feedback?.kind === "observing" &&
    (verified === null || verified.isPrepared || verified.revision <= feedback.previousRevision);
  const confirmedStart =
    feedback?.kind === "observing" && !waiting ? feedback.previousRevision : null;
  const canStart = verified?.offersStart === true && !waiting && feedback?.kind !== "refused";
  const retry =
    feedback?.kind === "retryable" &&
    detail !== null &&
    feedback.command.expected_revision === detail.revision &&
    (feedback.command.payload.expected_preview_digest ?? null) === detail.previewDigest
      ? feedback.command
      : null;
  const submitting = feedback?.kind === "submitting";
  const rawState = detail?.rawState ?? null;
  const readPending = useRef(read.state === "loading");
  useLayoutEffect(() => {
    readPending.current = read.state === "loading";
  }, [read.state]);

  useEffect(() => {
    if (confirmedStart === null || lastConfirmedStart.current === confirmedStart) return;
    lastConfirmedStart.current = confirmedStart;
    onConfirmed();
  }, [confirmedStart, onConfirmed]);

  useEffect(() => {
    const watchable =
      rawState === "prepared" ||
      rawState === "running" ||
      rawState === "paused" ||
      rawState === "blocked" ||
      rawState === "cancelling";
    if (!daemonReady || !watchable) {
      return;
    }
    let active = true;
    let sub: { close: () => void } | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const scheduleRefresh = () => {
      if (!active || timer !== null) {
        return;
      }
      timer = setTimeout(() => {
        timer = null;
        // A new attempt invalidates the response still in flight. Let it settle
        // before polling again, even if several events arrived in the meantime.
        if (active && !readPending.current) {
          refresh();
        }
      }, 40);
    };
    void transport
      .subscribeEvents(
        { project_id: target.projectId, aggregate_id: null, batch_limit: 20 },
        (notif) => {
          if (
            active &&
            notif.kind === "events" &&
            notif.events.some(
              (event) =>
                event.aggregate_id === target.runId ||
                asOptionalRecord(event.payload)?.run_id === target.runId,
            )
          ) {
            scheduleRefresh();
          }
        },
      )
      .then((created) => {
        if (active) {
          sub = created;
        } else {
          created.close();
        }
      })
      .catch(() => {
        // The bounded polling below keeps observations current while the stream reconnects.
      });
    const pollingMs = rawState === "running" || rawState === "cancelling" ? 400 : 1500;
    const polling = setInterval(scheduleRefresh, pollingMs);
    return () => {
      clearInterval(polling);
      active = false;
      if (timer !== null) {
        clearTimeout(timer);
      }
      sub?.close();
    };
  }, [daemonReady, rawState, refresh, target.projectId, target.runId, transport]);

  const [confirmCancelOpen, setConfirmCancelOpen] = useState(false);
  const [cancelDialogNotice, setCancelDialogNotice] = useState<string | null>(null);
  const isCancellable =
    detail !== null && (detail.rawState === "running" || detail.rawState === "paused");
  const outcomeUnknownLocked = controlStatus?.kind === "outcome_unknown";
  const inspectedReceiptVerdict =
    controlStatus?.kind === "outcome_unknown" && controlStatus.inspectionStatus === "loaded"
      ? classifyInspectedRunReceipt(
          controlStatus.inspectedReceipt,
          controlStatus.commandId,
          target.runId,
        )
      : null;

  useEffect(() => {
    if (confirmCancelOpen && !isCancellable) {
      setConfirmCancelOpen(false);
      setCancelDialogNotice(
        t("ui.components.WorkflowRunPanel.la_confirmation_d_arret_a_et_cdb314"),
      );
    }
  }, [confirmCancelOpen, isCancellable]);

  async function sendRunControl(op: "PauseRun" | "ResumeRun" | "CancelRun") {
    // AUD-P5-UNLEASH-015 : verrou useRef synchrone contre le double-clic same-tick.
    if (readOnlySession || !controllable || controlLockRef.current || outcomeUnknownLocked) {
      return;
    }
    if (op === "PauseRun" && detail?.rawState !== "running") return;
    if (op === "ResumeRun" && detail?.rawState !== "paused") return;
    if (op === "CancelRun" && detail?.rawState !== "running" && detail?.rawState !== "paused") {
      setCancelDialogNotice(
        t("ui.components.WorkflowRunPanel.cette_execution_est_deja_ter_4fb083"),
      );
      return;
    }
    setCancelDialogNotice(null);
    controlLockRef.current = true;
    setControlling(true);
    try {
      await executeRunControlWithRetry(transport, {
        op,
        projectId: target.projectId,
        runId: target.runId,
        initialRevision: controllable.revision,
        reason:
          op === "CancelRun"
            ? t("ui.components.WorkflowRunPanel.annulation_demandee_depuis_l_8f5730")
            : op === "PauseRun"
              ? t("ui.components.WorkflowRunPanel.pause_demandee_depuis_la_fic_c4d853")
              : t("ui.components.WorkflowRunPanel.reprise_demandee_depuis_la_f_c0a75a"),
        setFeedback: setControlStatus,
        onSuccess: () => {
          refresh();
          onConfirmed();
          onMutation?.();
        },
      });
    } finally {
      controlLockRef.current = false;
      setControlling(false);
    }
  }

  async function start() {
    if (readOnlySession || !verified || !canStart || sending.current) return;
    const reusableRetry =
      retry !== null && retry.aggregate_id === target.runId && retry.project_id === target.projectId
        ? retry
        : null;
    const command = reusableRetry ?? {
      command_id: newUuid(),
      project_id: target.projectId,
      aggregate_id: target.runId,
      expected_revision: verified.revision,
      payload: verified.previewDigest ? { expected_preview_digest: verified.previewDigest } : {},
    };
    sending.current = true;
    setStartReconcileNotice(null);
    setFeedback({ kind: "submitting" });
    try {
      const receipt = await transport.submitCommand("StartRun", command);
      if (
        receipt.command_id === command.command_id &&
        receipt.aggregate_id === command.aggregate_id &&
        (receipt.state === "blocked" || receipt.state === "rejected")
      ) {
        setFeedback({ kind: "refused", explanation: null });
        return;
      }
    } catch (error) {
      if (typeof error === "object" && error !== null) {
        const code = "code" in error ? error.code : null;
        const reasonCode = "reason_code" in error ? error.reason_code : null;
        const retryClass = "retry_class" in error ? error.retry_class : null;
        if (
          code === "ContractViolation" &&
          reasonCode === "STALE_EVIDENCE" &&
          retryClass === "after_refresh"
        ) {
          setFeedback({ kind: "stale" });
          refresh();
          return;
        }
        if (code === "RevisionConflict") {
          setFeedback({ kind: "conflict" });
          refresh();
          return;
        }
        if (retryClass === "after_backoff") {
          setFeedback({ kind: "retryable", command });
          return;
        }
        if (retryClass === "never" || retryClass === "after_human_decision") {
          const explanation =
            code === "BudgetExceeded"
              ? t("ui.components.WorkflowRunPanel.budget_d_activation_epuise_e3506c")
              : retryClass === "after_human_decision"
                ? t("ui.components.WorkflowRunPanel.une_decision_est_requise_be3d63")
                : null;
          setFeedback({ kind: "refused", explanation });
          return;
        }
        // AUD-P5-UNLEASH-016 + T-F005-009 : préserver l'observation de démarrage non confirmé
        // tout en exposant explicitement l'issue inconnue (`OutcomeUnknown`) et l'inspection du reçu.
        if (code === "OutcomeUnknown" || retryClass === "after_reconciliation") {
          const msg =
            "message" in error &&
            typeof error.message === "string" &&
            error.message.trim().length > 0
              ? error.message.trim()
              : t("ui.components.WorkflowRunPanel.issue_inconnue_inspectez_le__fc3eed");
          setControlStatus({
            kind: "outcome_unknown",
            operation: "StartRun",
            commandId: command.command_id,
            projectId: target.projectId,
            expectedRevision: verified.revision,
            reason: msg,
            inspectedReceipt: null,
          });
          setFeedback({ kind: "observing", previousRevision: verified.revision });
          refresh();
          return;
        }
      }
    } finally {
      sending.current = false;
    }
    setFeedback({ kind: "observing", previousRevision: verified.revision });
    refresh();
  }

  if (detail === null && feedback === null) return null;
  const batches = detail?.forEachCursors ?? [];
  const sameName = new Set(batches.map((c) => c.loopId)).size !== batches.length;
  const batchLabel = (c: ForEachCursorView) =>
    sameName && c.loopId ? c.loopId + " · " + c.stepId : c.loopId || c.stepId;
  const automatic = focusedBatch(batches);
  const selected = batches.find((c) => c.key === batchKey);
  const batch = selected ?? automatic;
  const startingAction = canStart || submitting;
  const label = waiting
    ? t("ui.components.WorkflowRunPanel.relire_le_resultat_du_demarr_973961")
    : startingAction
      ? retry === null
        ? t("ui.components.WorkflowRunPanel.demarrer_l_execution_d85838")
        : t("ui.components.WorkflowRunPanel.reprendre_le_demarrage_bda677")
      : t("ui.components.WorkflowRunPanel.actualiser_l_execution_0de55a");
  const cancelTargetLabel = detail
    ? `${isValidUuid(detail.workflowVersion) ? "Exécution" : workflowLabel(detail.workflowVersion)} (#${detail.runId.slice(-8)})`
    : t("ui.components.WorkflowRunPanel.execution_p0_21aef9", { p0: target.runId.slice(-8) });

  return (
    <section className="workflow-run-detail" aria-labelledby={headingId}>
      <div className="workflow-run-detail-head">
        <h3 id={headingId}>{t("ui.components.WorkflowRunPanel.detail_de_l_execution_739bc0")}</h3>
        {detail ? (
          <span className="badge" data-testid="workflow-run-state">
            {detail.state}
          </span>
        ) : null}
        {detail && !verified ? (
          <span className="space-muted">
            {t("ui.components.ProviderProfilesPanel.derniere_observation_d40b77")}
          </span>
        ) : null}
      </div>
      {batches.length > 1 ? (
        <div className="space-stack" style={{ minWidth: 0, maxWidth: "100%" }}>
          <label className="space-field" style={{ minWidth: 0, maxWidth: "100%" }}>
            <span>{t("ui.components.WorkflowRunPanel.lot_du_diagramme_806e7a")}</span>
            <select
              className="control-input ovpt-select"
              style={{ width: "100%", maxWidth: "100%", minWidth: 0, textOverflow: "ellipsis" }}
              value={selected?.key ?? ""}
              onChange={(event) => {
                setBatchKey(event.currentTarget.value);
              }}
              data-testid="workflow-run-select-item-l806"
            >
              <option value="">
                {automatic
                  ? t("ui.components.WorkflowRunPanel.automatique_0ce9c3") + batchLabel(automatic)
                  : t("ui.components.WorkflowRunPanel.choisir_un_lot_aa4133")}
              </option>
              {batches.map((c) => (
                <option key={c.key} value={c.key}>
                  {batchLabel(c)}
                </option>
              ))}
            </select>
          </label>
          {batch ? (
            <p
              className="space-muted"
              data-testid="workflow-run-batch-full-name"
              style={{ overflowWrap: "anywhere", margin: 0 }}
            >
              {t("ui.components.WorkflowRunPanel.lot_affiche_49e1f8")}{" "}
              <strong>{batchLabel(batch)}</strong>
            </p>
          ) : null}
        </div>
      ) : null}
      {detail !== null ? (
        <WorkflowRunFlowChart
          runId={detail.runId}
          state={detail.rawState}
          stateLabel={detail.state}
          stepCount={Math.max(
            plannedSteps !== null && plannedSteps.versionId === detail.workflowVersion
              ? plannedSteps.count
              : 0,
            detail.liveSteps.length,
            detail.forEachCursors.length,
          )}
          liveSteps={detail.liveSteps}
          stepsCoverageTruncated={detail.stepsCoverageTruncated}
          {...(batch
            ? {
                batchProcessed: batch.nextIndex,
                batchPhase: batch.phase,
                batchTotal: batch.itemCount,
              }
            : {})}
        />
      ) : null}
      {detail &&
      (detail.rawState === "blocked" ||
        detail.liveSteps.some((step) => step.state === "awaiting_approval") ||
        feedback?.kind === "refused") ? (
        <AiGuardBlockCta kind="approval" inspect={detail.runId} compact />
      ) : null}
      {detail && detail.liveSteps.length > 0 ? (
        <div
          className="space-subcard space-stack"
          data-testid="workflow-inline-step-logs"
          role="region"
          aria-label={t("m321.workflows.inlineStepLogsTitle")}
        >
          <strong>{t("m321.workflows.inlineStepLogsTitle")}</strong>
          <ul className="space-list">
            {detail.liveSteps.slice(-6).map((step) => (
              <li key={step.id} className="space-list-row">
                <span>{step.label}</span>
                <span className="badge" data-testid="workflow-run-badge-item-l879">
                  {formatEnumLabel(step.state)}
                </span>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {detail === null ? null : (
        <details className="ovpt-disclosure workflow-run-expert">
          <summary data-testid="workflow-run-disclosure-informations-techniques-de-l">
            {t("ui.components.WorkflowRunPanel.informations_techniques_de_l_005f67")}
          </summary>
          <dl>
            <dt>{t("auth.username")}</dt>
            <dd>
              <code>{target.runId}</code>
            </dd>
            <dt>{t("ui.components.WorkflowRunPanel.version_engagee_0b24e1")}</dt>
            <dd>
              <code>{detail.workflowVersion}</code>
            </dd>
            <dt>{t("ui.components.WorkflowRunPanel.revision_de_l_execution_63de50")}</dt>
            <dd>{detail.revision}</dd>
            <dt>Usage</dt>
            <dd>{detail.purpose}</dd>
            <dt>Mission</dt>
            <dd>
              <code>{detail.missionId}</code>
            </dd>
            <dt>{t("ui.components.WorkflowRunPanel.empreinte_de_la_definition_261276")}</dt>
            <dd>
              <code>{detail.definitionHash}</code>
            </dd>
            <dt>{t("ui.components.WorkflowRunPanel.empreinte_du_plan_effectif_2b71f6")}</dt>
            <dd>
              <code>{detail.bundleHash}</code>
            </dd>
            {detail.forEachCursors.length > 0 ? (
              <>
                <dt>{t("ui.components.WorkflowRunPanel.progression_par_element_f97e87")}</dt>
                <dd data-testid="run-foreach-progress">
                  {detail.forEachCursors.map((c) => (
                    <div key={c.key} aria-current={c === batch ? "true" : undefined}>
                      {batches.length > 1 && c === batch ? (
                        <strong>
                          {t("ui.components.WorkflowRunPanel.lot_selectionne_7e5e8d")}{" "}
                        </strong>
                      ) : null}
                      <code>{c.stepId}</code>
                      {c.loopId ? " · " + c.loopId : ""} : {String(c.nextIndex)} /{" "}
                      {String(c.itemCount)} ({formatEnumLabel(c.phase)})
                    </div>
                  ))}
                </dd>
              </>
            ) : null}
            {detail.replayWorkersCount > 0 ? (
              <>
                <dt>{t("ui.components.WorkflowRunPanel.workers_de_replay_observes_8df215")}</dt>
                <dd>{String(detail.replayWorkersCount)}</dd>
              </>
            ) : null}
          </dl>
        </details>
      )}
      {detail &&
      typeof detail.snapshot.automation === "object" &&
      detail.snapshot.automation !== null &&
      !Array.isArray(detail.snapshot.automation)
        ? (() => {
            const automation = record(detail.snapshot.automation);
            const versionId = text(automation.automation_version_id);
            const revisionId = text(automation.data_revision_id);
            const modeLabel = formatAutomationMode(text(automation.automation_mode));
            const versionOpaque = OPAQUE_SEAL_ID_PATTERN.test(versionId);
            const revisionOpaque = OPAQUE_SEAL_ID_PATTERN.test(revisionId);
            return (
              <section
                aria-label={t("ui.components.WorkflowRunPanel.donnees_engagees_de_l_execut_4a3da0")}
              >
                <h4>{t("ui.components.WorkflowRunPanel.donnees_engagees_de_l_execut_4a3da0")}</h4>
                <dl>
                  <dt>{t("ui.components.WorkflowRunPanel.version_de_la_procedure_e0db5f")}</dt>
                  <dd>
                    {versionOpaque ? (
                      t("ui.components.WorkflowRunPanel.procedure_scellee_verifiee_2c3169")
                    ) : (
                      <code>{versionId}</code>
                    )}
                  </dd>
                  <dt>{t("ui.components.WorkflowRunPanel.revision_des_donnees_6c71ef")}</dt>
                  <dd>
                    {revisionOpaque ? (
                      t("ui.components.WorkflowRunPanel.revision_validee_scellee_6b9fb5")
                    ) : (
                      <code>{revisionId}</code>
                    )}
                  </dd>
                  <dt>{t("ui.components.WorkflowRunPanel.mode_engage_a753b2")}</dt>
                  <dd>{modeLabel}</dd>
                </dl>
                {versionOpaque || revisionOpaque ? (
                  <details className="workflow-run-expert">
                    <summary data-testid="workflow-run-disclosure-empreintes-techniques-de-sce">
                      {t("ui.components.WorkflowRunPanel.empreintes_techniques_de_sce_db0c94")}
                    </summary>
                    <dl>
                      {versionOpaque ? (
                        <>
                          <dt>{t("ui.components.WorkflowRunPanel.empreinte_procedure_dab07d")}</dt>
                          <dd>
                            <code>{versionId}</code>
                          </dd>
                        </>
                      ) : null}
                      {revisionOpaque ? (
                        <>
                          <dt>{t("ui.components.WorkflowRunPanel.empreinte_revision_93027a")}</dt>
                          <dd>
                            <code>{revisionId}</code>
                          </dd>
                        </>
                      ) : null}
                    </dl>
                  </details>
                ) : null}
              </section>
            );
          })()
        : null}
      {detail ? <ObservedCsvReports snapshot={detail.snapshot} /> : null}
      {detail &&
      typeof detail.snapshot.plan === "object" &&
      detail.snapshot.plan !== null &&
      !Array.isArray(detail.snapshot.plan) ? (
        <details className="workflow-run-expert">
          <summary data-testid="workflow-run-disclosure-plan-engage-relu">
            {t("ui.components.WorkflowRunPanel.plan_engage_relu_4cc6c3")}
          </summary>
          <div data-testid="run-committed-plan">
            <StructuredDataView compact includeIdentifiers data={detail.snapshot.plan} />
          </div>
        </details>
      ) : null}
      <div
        ref={controls}
        className="workflow-run-controls"
        tabIndex={-1}
        aria-label={t("ui.components.WorkflowRunPanel.commandes_de_l_execution_ffaff5")}
      >
        {canStart || feedback !== null ? (
          <Button
            className={startingAction ? "control-button control-button-primary" : "control-button"}
            isDisabled={(readOnlySession || outcomeUnknownLocked) && canStart}
            isPending={submitting || read.state === "loading"}
            onPress={() => {
              if (canStart) {
                void start();
              } else {
                if (feedback?.kind === "refused") setFeedback({ kind: "refreshing" });
                refresh();
              }
            }}
            data-testid="workflow-run-btn-item-l1027"
          >
            {label}
          </Button>
        ) : null}
        {detail ? (
          <Button
            className="control-button"
            data-testid="structured-detail-open-run"
            onPress={() => {
              setInspectingRun(true);
            }}
          >
            {t("ui.components.WorkflowRunPanel.inspecter_la_fiche_d7f26b")}{" "}
          </Button>
        ) : null}
        {detail && (detail.rawState === "running" || detail.rawState === "paused") ? (
          <div className="space-actions space-mt-2">
            {detail.rawState === "running" ? (
              <Button
                className="control-button"
                isDisabled={readOnlySession || controlling || !controllable || outcomeUnknownLocked}
                onPress={() => {
                  void sendRunControl("PauseRun");
                }}
                data-testid="workflow-run-btn-mettre-en-pause"
              >
                {t("ui.components.WorkflowRunPanel.mettre_en_pause_4515da")}{" "}
              </Button>
            ) : (
              <Button
                className="control-button"
                isDisabled={readOnlySession || controlling || !controllable || outcomeUnknownLocked}
                onPress={() => {
                  void sendRunControl("ResumeRun");
                }}
                data-testid="workflow-run-btn-reprendre-l-execution"
              >
                {t("ui.components.WorkflowRunPanel.reprendre_l_execution_32c618")}{" "}
              </Button>
            )}
            <Button
              className="control-button control-button-danger"
              isDisabled={readOnlySession || controlling || !controllable || outcomeUnknownLocked}
              onPress={() => {
                setCancelDialogNotice(null);
                setConfirmCancelOpen(true);
              }}
              data-testid="workflow-run-btn-annuler-l-execution"
            >
              {t("ui.components.WorkflowRunPanel.annuler_l_execution_6bb017")}{" "}
            </Button>
          </div>
        ) : null}
        {detail &&
        (detail.rawState === "running" || detail.rawState === "paused") &&
        (readOnlySession || !controllable || outcomeUnknownLocked) ? (
          <p className="space-muted space-mt-1" role={outcomeUnknownLocked ? "status" : undefined}>
            {readOnlySession
              ? t("ui.components.WorkflowRunPanel.controles_d_execution_indisp_72df68")
              : outcomeUnknownLocked
                ? t("ui.components.WorkflowRunPanel.commandes_verrouillees_tant__e7227d")
                : t("ui.components.WorkflowRunPanel.controles_indisponibles_tant_7f35e6")}
          </p>
        ) : null}
        {cancelDialogNotice ? (
          <p
            className="space-muted space-mt-1"
            role="status"
            data-testid="workflow-run-alert-item-l1101"
          >
            {cancelDialogNotice}
          </p>
        ) : null}
        <InlineConfirmDialog
          open={confirmCancelOpen && isCancellable}
          title={t("ui.components.WorkflowRunPanel.arreter_l_execution_p0_1fb72c", {
            p0: cancelTargetLabel,
          })}
          description={t("ui.components.WorkflowRunPanel.cette_action_demande_l_arret_415158", {
            p0: cancelTargetLabel,
            p1: detail?.state ?? "en cours",
          })}
          confirmLabel={t("ui.components.WorkflowRunPanel.arreter_cette_execution_56fcca")}
          cancelLabel={
            detail?.rawState === "paused"
              ? "Garder en pause"
              : t("ui.components.WorkflowRunPanel.continuer_l_execution_aaa6fa")
          }
          isPending={controlling}
          testId="workflow-run-cancel-confirm"
          onConfirm={() => {
            setConfirmCancelOpen(false);
            if (!isCancellable) {
              setCancelDialogNotice(
                "La confirmation d’arrêt a été fermée car l’exécution n’est plus annulable.",
              );
              return;
            }
            void sendRunControl("CancelRun");
          }}
          onCancel={() => {
            setConfirmCancelOpen(false);
          }}
        />
      </div>
      <RunControlFeedbackBanner
        feedback={controlStatus}
        onInspectReceipt={() => {
          if (controlStatus?.kind === "outcome_unknown") {
            void inspectRunControlReceipt(transport, controlStatus, setControlStatus).then(() => {
              refresh();
            });
          }
        }}
      />
      {controlStatus?.kind === "outcome_unknown" && controlStatus.inspectionStatus === "loaded" ? (
        inspectedReceiptVerdict === "inconclusive" ? (
          <p
            className="space-warning-box space-mt-1"
            role="status"
            data-testid="workflow-run-receipt-inconclusive"
          >
            {t("ui.components.WorkflowRunPanel.le_recu_consulte_ne_tranche__fac303")}{" "}
          </p>
        ) : (
          <div className="space-actions space-mt-1">
            <Button
              className="control-button"
              onPress={() => {
                const wasStartRun = controlStatus.operation === "StartRun";
                const expectedRev = controlStatus.expectedRevision;
                setControlStatus(null);
                if (wasStartRun) {
                  if (inspectedReceiptVerdict === "refused") {
                    setFeedback(null);
                    setStartReconcileNotice(
                      "Le reçu confirme que le démarrage précédent n’a pas été appliqué : vous pouvez relancer le démarrage.",
                    );
                  } else if (verified && !verified.isPrepared) {
                    setFeedback(null);
                    setStartReconcileNotice(
                      "Le reçu confirme que le démarrage a bien été appliqué.",
                    );
                  } else {
                    setFeedback({
                      kind: "observing",
                      previousRevision: verified?.revision ?? expectedRev,
                    });
                    setStartReconcileNotice(
                      "Le reçu confirme l’acceptation du démarrage : relecture de l’état courant en cours…",
                    );
                  }
                }
                refresh();
              }}
              data-testid="workflow-run-btn-reactualiser-et-deverrouille"
            >
              {t("ui.components.WorkflowRunPanel.reactualiser_et_deverrouille_83fc4b")}{" "}
            </Button>
          </div>
        )
      ) : null}
      {startReconcileNotice ? (
        <p
          className="space-muted space-mt-1"
          role="status"
          data-testid="workflow-run-start-reconciled"
        >
          {startReconcileNotice}
        </p>
      ) : null}
      {submitting ? (
        <p role="status" data-testid="workflow-run-alert-demande-de-demarrage-en-cour">
          {t("ui.components.WorkflowRunPanel.demande_de_demarrage_en_cour_070373")}
        </p>
      ) : null}
      {waiting && read.state !== "loading" ? (
        <p role="alert" data-testid="workflow-run-alert-demarrage-non-confirme">
          {t("ui.components.WorkflowRunPanel.demarrage_non_confirme_2abfb4")}
        </p>
      ) : null}
      {feedback?.kind === "stale" ? (
        <p role="alert" data-testid="workflow-run-alert-l-apercu-prepare-de-l-execut">
          {t("ui.components.WorkflowRunPanel.l_apercu_prepare_de_l_execut_104458")}{" "}
        </p>
      ) : null}
      {feedback?.kind === "conflict" ? (
        <p role="alert" data-testid="workflow-run-alert-les-donnees-de-l-execution-o">
          {t("ui.components.WorkflowRunPanel.les_donnees_de_l_execution_o_b71e9a")}{" "}
        </p>
      ) : null}
      {feedback?.kind === "refused" ? (
        <p role="alert" data-testid="workflow-run-alert-demarrage-refuse">
          {t("ui.components.WorkflowRunPanel.demarrage_refuse_db0c56")} {feedback.explanation}
        </p>
      ) : null}
      {feedback?.kind === "outcome_unknown" ? (
        <p role="alert" data-testid="run-start-outcome-unknown">
          {t("ui.components.WorkflowRunPanel.issue_inconnue_reconciliatio_289454")}{" "}
          {feedback.reason}
        </p>
      ) : null}
      {retry !== null ? (
        <p role="alert" data-testid="workflow-run-alert-demarrage-temporairement-ind">
          {t("ui.components.WorkflowRunPanel.demarrage_temporairement_ind_feaaab")}
        </p>
      ) : null}
      {detail ? (
        <div className="workflow-run-detail-graphs">
          <PublishedWorkflowGraph
            transport={transport}
            projectId={target.projectId}
            versionId={detail.workflowVersion}
            digest={detail.definitionHash}
            title={t("ui.components.WorkflowRunPanel.graphe_de_l_execution_f87374")}
            runSnapshot={detail.snapshot}
            onPlannedStepCount={(count) => {
              setPlannedSteps((prev) =>
                prev?.versionId === detail.workflowVersion && prev.count === count
                  ? prev
                  : { versionId: detail.workflowVersion, count },
              );
            }}
            actionsForNode={(node) =>
              (node.kind === "run" || node.kind === "input") &&
              (canStart || detail.rawState === "running" || detail.rawState === "paused") ? (
                <Button
                  className="control-button"
                  onPress={() => {
                    controls.current?.focus();
                    controls.current?.scrollIntoView({ block: "nearest" });
                  }}
                  data-testid="workflow-run-btn-afficher-les-commandes-de-l"
                >
                  {t("ui.components.WorkflowRunPanel.afficher_les_commandes_de_l__64d195")}{" "}
                </Button>
              ) : null
            }
          />
        </div>
      ) : null}
      {detail ? (
        <StructuredDetailModal
          isOpen={inspectingRun}
          onClose={() => {
            setInspectingRun(false);
          }}
          title={t("ui.components.WorkflowRunPanel.detail_de_l_execution_739bc0")}
          subtitle={t("ui.components.WorkflowRunPanel.usage_p0_revision_p1_f1563d", {
            p0: detail.purpose,
            p1: String(detail.revision),
          })}
          badges={[
            {
              label: detail.state,
              tone:
                detail.rawState === "succeeded"
                  ? "success"
                  : detail.rawState === "failed" || detail.rawState === "blocked"
                    ? "danger"
                    : detail.rawState === "running"
                      ? "info"
                      : "default",
            },
            { label: detail.purpose, tone: "default" },
          ]}
          fields={[
            { label: "État", value: detail.state },
            { label: "Usage", value: detail.purpose },
            { label: "Révision", value: String(detail.revision) },
            { label: "Étapes suivies", value: String(detail.liveSteps.length) },
            { label: "Exécuteurs de replay observés", value: String(detail.replayWorkersCount) },
          ]}
          rawData={detail.snapshot}
        />
      ) : null}
    </section>
  );
}

function runPage(value: unknown, projectId: string) {
  const fields = record(value);
  if (fields.project_id !== projectId || record(fields.coverage).status !== "complete") {
    throw new Error(t("ui.components.WorkflowRunPanel.page_de_runs_hors_de_la_port_147f3b"));
  }
  return {
    nextCursor: fields.next_cursor === null ? null : text(fields.next_cursor),
    items: list(fields.items).map((item) => {
      const run = record(item);
      const state = text(run.state);
      return {
        id: text(run.run_id),
        version: text(run.workflow_version_id),
        state: RUN_STATES.get(state) ?? state,
        rawState: state,
      };
    }),
  };
}

function decodeVersionNames(value: unknown): Map<string, string> {
  const items = decodeRecordList(value, ["items", "workflows"]);
  return new Map(
    items.flatMap((item) => {
      const logicalId = readString(item, "workflow_id");
      const id = readString(item, "workflow_version_id");
      const version = readNumber(item, "version", 0);
      if (!logicalId || !id || isValidUuid(logicalId) || !version) return [];
      return [[id, `${workflowLabel(logicalId)} · v${String(version)}`]];
    }),
  );
}

function WorkflowRunList({
  id,
  projectId,
  onOpen,
  onDescribeWorkflow,
  onCreateWorkflow,
  onRunCountChange,
  attempt,
  refresh,
  transport,
  activeOnly = false,
}: {
  id: string;
  activeOnly?: boolean;
  projectId: string;
  onOpen: (runId: string) => void;
  onDescribeWorkflow?: (() => void) | undefined;
  onCreateWorkflow?: (() => void) | undefined;
  onRunCountChange?: ((count: number) => void) | undefined;
  attempt: number;
  refresh: () => void;
  transport: TransportAdapter;
}) {
  useI18n();
  const { remoteSession } = useRuntimeContext();
  const readOnlySession = remoteSession?.read_only === true;
  const [cursor, setCursor] = useState<string | null>(() =>
    readUrlSearchParam("runCursorProject") === projectId ? readUrlSearchParam("runCursor") : null,
  );
  const [showActive, setShowActive] = useState<boolean>(() => {
    const fromUrl = readUrlSearchParam("activeOnly");
    if (fromUrl === "1" || fromUrl === "true") return true;
    if (fromUrl === "0" || fromUrl === "false") return false;
    return activeOnly;
  });
  const [nameFilter, setNameFilter] = useState<string>(() => readUrlSearchParam("runQuery") ?? "");
  useUrlSearchParamSync({
    runCursor: cursor,
    runCursorProject: cursor ? projectId : null,
    activeOnly: showActive ? "1" : null,
    runQuery: nameFilter.trim() || null,
  });
  const request = useMemo<GuiQueryInput>(
    () => ({
      project_id: projectId,
      payload: cursor === null ? { page_size: 20 } : { page_size: 20, opaque_cursor: cursor },
    }),
    [cursor, projectId],
  );
  const decode = useCallback((value: unknown) => runPage(value, projectId), [projectId]);
  const read = useIpcRead(transport, "ListRuns", request, decode, attempt);
  const page = read.state === "ready" ? read.data : null;
  const hasRows = Boolean(
    (page ?? (read.state !== "ready" ? read.previousData : undefined))?.items.length,
  );
  const versionNamesRequest = useMemo<GuiQueryInput | null>(
    () => (hasRows ? { project_id: projectId, payload: { page_size: 50 } } : null),
    [hasRows, projectId],
  );
  const versionNames = useIpcRead(
    transport,
    "ListWorkflows",
    versionNamesRequest,
    decodeVersionNames,
    attempt,
  );
  const names = versionNames.state === "ready" ? versionNames.data : versionNames.previousData;
  const nextCursor = page?.nextCursor ?? null;
  const expired = read.state === "error" && read.code === "ResyncRequired" && cursor !== null;
  const normalizedNameFilter = nameFilter
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .trim()
    .toLocaleLowerCase("fr");
  const labeledItems = (page?.items ?? []).map((run, pageIndex) => {
    const rowNumber = pageIndex + 1;
    const displayName =
      names?.get(run.version) ??
      (isValidUuid(run.version)
        ? t("ui.components.WorkflowRunPanel.execution_p0_cc1a0b", { p0: String(rowNumber) })
        : workflowLabel(run.version));
    return { ...run, rowNumber, displayName };
  });
  const rows = labeledItems.filter((run) => {
    if (showActive && ["succeeded", "failed", "cancelled"].includes(run.rawState)) return false;
    if (!normalizedNameFilter) return true;
    return `${run.displayName} Exécution ${String(run.rowNumber)} ${run.state} ${run.id}`
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .toLocaleLowerCase("fr")
      .includes(normalizedNameFilter);
  });
  const totalOnPage = page?.items.length ?? 0;
  const hasTextFilter = normalizedNameFilter.length > 0;
  const filtersUnavailable = read.state === "error" && page === null;
  const showFilters =
    filtersUnavailable || totalOnPage > 0 || cursor !== null || hasTextFilter || showActive;

  useEffect(() => {
    if (page !== null) {
      onRunCountChange?.(page.items.length);
    }
  }, [onRunCountChange, page]);

  return (
    <section
      className="workflow-run-list"
      id={id}
      aria-label={t("ui.components.WorkflowRunPanel.executions_du_projet_d2a4fc")}
    >
      {read.state === "loading" ? (
        <p role="status" data-testid="workflow-run-alert-lecture-des-executions">
          {t("ui.components.WorkflowRunPanel.lecture_des_executions_cb9d22")}
        </p>
      ) : null}
      {read.state === "error" ? (
        <div>
          <p role="alert" data-testid="workflow-run-alert-la-liste-des-executions-doit">
            {expired
              ? t("ui.components.WorkflowRunPanel.la_liste_des_executions_doit_515e97")
              : t("ui.components.WorkflowRunPanel.impossible_de_lire_les_execu_18b3cf")}
          </p>
          {expired ? null : (
            <Button
              className="control-button"
              onPress={refresh}
              data-testid="workflow-run-btn-relire-la-page"
            >
              {t("ui.components.WorkflowRunPanel.relire_la_page_4d4b7a")}{" "}
            </Button>
          )}
        </div>
      ) : null}
      {showFilters ? (
        <div className="space-form-grid" data-testid="workflow-run-filters">
          <label className="space-checkbox">
            <input
              type="checkbox"
              checked={showActive}
              disabled={filtersUnavailable}
              onChange={(event) => {
                setShowActive(event.target.checked);
              }}
              data-testid="workflow-run-toggle-executions-non-terminees"
            />{" "}
            {t("ui.components.WorkflowRunPanel.executions_non_terminees_39ce33")}{" "}
          </label>
          <label className="space-field">
            <span>{t("ui.components.WorkflowRunPanel.filtrer_par_nom_ou_etat_621d19")}</span>
            <input
              type="search"
              className="control-input"
              value={nameFilter}
              disabled={filtersUnavailable}
              placeholder={t("ui.components.WorkflowRunPanel.nom_du_workflow_ou_etat_dd9965")}
              onChange={(event) => {
                setNameFilter(event.currentTarget.value);
              }}
              data-testid="workflow-run-input-item-l1483"
            />
          </label>
        </div>
      ) : null}
      {filtersUnavailable ? (
        <p
          className="space-muted"
          role="status"
          data-testid="workflow-run-filters-unavailable-note"
        >
          {t("ui.components.WorkflowRunPanel.filtres_en_attente_vos_choix_930d9c")}{" "}
        </p>
      ) : null}
      {showActive && !filtersUnavailable ? (
        <p className="space-muted">
          {t("ui.components.WorkflowRunPanel.executions_non_terminees_de__89aede")}
        </p>
      ) : null}
      {page && rows.length === 0 ? (
        totalOnPage > 0 && hasTextFilter ? (
          <EmptyState
            compact
            icon={<GitBranch size={18} strokeWidth={1.75} />}
            title={t("ui.components.WorkflowRunPanel.aucune_execution_ne_correspo_da69cd")}
            description={
              showActive
                ? t("ui.components.WorkflowRunPanel.aucun_resultat_pour_ce_texte_2e53f6")
                : t("ui.components.WorkflowRunPanel.aucun_resultat_pour_ce_texte_23b180")
            }
            action={
              <Button
                className="control-button"
                onPress={() => {
                  setNameFilter("");
                  if (showActive) setShowActive(false);
                }}
                data-testid="workflow-run-btn-effacer-les-filtres"
              >
                {t("ui.components.WorkflowRunPanel.effacer_les_filtres_2e0dbb")}{" "}
              </Button>
            }
            testId="workflow-run-empty-aucune-execution-ne-correspo"
          />
        ) : totalOnPage > 0 && showActive ? (
          <EmptyState
            compact
            icon={<GitBranch size={18} strokeWidth={1.75} />}
            title={t("ui.components.WorkflowRunPanel.aucune_execution_active_sur__b3c2bd")}
            description={t("ui.components.WorkflowRunPanel.toutes_les_executions_de_cet_e2da8e")}
            action={
              <Button
                className="control-button"
                onPress={() => {
                  setShowActive(false);
                }}
                data-testid="workflow-run-btn-afficher-toutes-les-executio"
              >
                {t("ui.components.WorkflowRunPanel.afficher_toutes_les_executio_3484cc")}{" "}
              </Button>
            }
            testId="workflow-run-empty-aucune-execution-active-sur"
          />
        ) : (
          <EmptyState
            compact
            icon={<GitBranch size={18} strokeWidth={1.75} />}
            title={
              showActive
                ? t("ui.components.WorkflowRunPanel.aucune_execution_active_sur__b3c2bd")
                : t("ui.components.WorkflowRunPanel.aucune_execution_sur_cette_p_185a37")
            }
            description={t("ui.components.WorkflowRunPanel.decrivez_un_workflow_a_autom_15ddca")}
            {...(!readOnlySession && (onDescribeWorkflow || onCreateWorkflow)
              ? {
                  action: (
                    <div className="space-actions">
                      {onDescribeWorkflow ? (
                        <Button
                          className="control-button control-button-primary"
                          onPress={onDescribeWorkflow}
                          data-testid="workflow-run-btn-decrire-un-workflow"
                        >
                          {t("ui.components.WorkflowRunPanel.decrire_un_workflow_7879c0")}{" "}
                        </Button>
                      ) : null}
                      {onCreateWorkflow ? (
                        <Button
                          className="control-button"
                          onPress={onCreateWorkflow}
                          data-testid="workflow-run-btn-creer-depuis-un-modele"
                        >
                          {t("ui.components.WorkflowRunPanel.creer_depuis_un_modele_e0f524")}{" "}
                        </Button>
                      ) : null}
                    </div>
                  ),
                }
              : {})}
            testId="workflow-run-empty-aucune-execution-active-sur-2"
          />
        )
      ) : null}
      {page && rows.length > 0 ? (
        // eslint-disable-next-line jsx-a11y/no-redundant-roles -- WebKit omet les listes sans puces de l’arbre d’accessibilité.
        <ul className="workflow-run-rows" role="list">
          {rows.map((run) => (
            <li key={run.id}>
              <div className="workflow-run-row">
                <div className="workflow-run-row-text">
                  <details className="ovpt-disclosure workflow-run-identity">
                    <summary data-testid="workflow-run-disclosure-item-l1592">
                      <span className="workflow-run-identity-marker" aria-hidden="true" />
                      <strong>{run.displayName}</strong>
                    </summary>
                    <dl>
                      <dt>
                        {t("ui.components.WorkflowRunPanel.identifiant_de_l_execution_392cc6")}
                      </dt>
                      <dd>
                        <code>{run.id}</code>
                      </dd>
                      <dt>{t("ui.components.WorkflowRunPanel.reference_de_la_version_6daf4c")}</dt>
                      <dd>
                        <code>{run.version}</code>
                      </dd>
                    </dl>
                  </details>
                  <span className="space-muted">
                    {t("ui.components.WorkflowRunPanel.execution_9b1e0b")} {String(run.rowNumber)} ·{" "}
                    <span>{run.state}</span>
                  </span>
                </div>
                <Button
                  className="control-button"
                  aria-label={t("ui.components.WorkflowRunPanel.ouvrir_p0_p1_p2_da9f95", {
                    p0: run.displayName,
                    p1: run.state,
                    p2: run.id.slice(-8),
                  })}
                  onPress={() => {
                    onOpen(run.id);
                  }}
                  data-testid="workflow-run-btn-ouvrir"
                >
                  {t("ui.components.HierarchyPanel.ouvrir_42c077")}{" "}
                </Button>
              </div>
            </li>
          ))}
        </ul>
      ) : null}
      {cursor !== null || nextCursor !== null ? (
        <div
          className="workflow-run-actions"
          role="group"
          aria-label={t("ui.components.WorkflowRunPanel.pages_d_executions_78fec8")}
        >
          <Button
            className="control-button"
            isDisabled={cursor === null}
            isPending={read.state === "loading"}
            onPress={() => {
              setCursor(null);
            }}
            data-testid="workflow-run-btn-premiere-page"
          >
            {t("ui.components.ProviderProfilesPanel.premiere_page_809f48")}{" "}
          </Button>
          <Button
            className="control-button"
            isDisabled={nextCursor === null}
            isPending={read.state === "loading"}
            onPress={() => {
              setCursor(nextCursor);
            }}
            data-testid="workflow-run-btn-page-suivante"
          >
            {t("ui.components.TimelinePanel.page_suivante_86b1be")}{" "}
          </Button>
        </div>
      ) : null}
    </section>
  );
}

type AllProjectsRunItem = {
  readonly id: string;
  readonly projectId: string;
  readonly projectName: string;
  readonly version: string;
  readonly displayName: string;
  readonly state: string;
  readonly rawState: string;
  readonly rowNumber: number;
};

function AllProjectsWorkflowRunList({
  id,
  projects,
  activeOnly = false,
  attempt,
  refresh,
  transport,
  onOpen,
  onLimitToCurrentProject,
  onDescribeWorkflow,
  onCreateWorkflow,
  onRunCountChange,
  hasActiveProject,
}: {
  id: string;
  projects: readonly { readonly id: string; readonly name: string }[];
  activeOnly?: boolean;
  attempt: number;
  refresh: () => void;
  transport: TransportAdapter;
  onOpen: (runProjectId: string, runId: string) => void;
  onLimitToCurrentProject: () => void;
  onDescribeWorkflow?: (() => void) | undefined;
  onCreateWorkflow?: (() => void) | undefined;
  onRunCountChange?: ((count: number) => void) | undefined;
  hasActiveProject: boolean;
}) {
  useI18n();
  const { remoteSession } = useRuntimeContext();
  const readOnlySession = remoteSession?.read_only === true;
  const [showActive, setShowActive] = useState<boolean>(activeOnly);
  const [nameFilter, setNameFilter] = useState<string>("");
  const [state, setState] = useState<{
    readonly status: "loading" | "ready" | "error";
    readonly items: readonly AllProjectsRunItem[];
    readonly partialFailure: boolean;
    readonly hasMore: boolean;
  }>({ status: "loading", items: [], partialFailure: false, hasMore: false });

  useEffect(() => {
    setShowActive(activeOnly);
  }, [activeOnly]);

  const projectSignature = useMemo(
    () => projects.map((p) => `${p.id}:${p.name}`).join("|"),
    [projects],
  );

  useEffect(() => {
    let active = true;
    if (projects.length === 0) {
      setState({ status: "ready", items: [], partialFailure: false, hasMore: false });
      onRunCountChange?.(0);
      return;
    }
    setState((prev) => ({ ...prev, status: "loading" }));
    void Promise.allSettled(
      projects.map(async (proj) => {
        const res = await transport.executeQuery("ListRuns", {
          project_id: proj.id,
          payload: { page_size: 20 },
        });
        const decoded = runPage(res.result, proj.id);
        let versionNames: Map<string, string> | null = null;
        if (decoded.items.length > 0) {
          try {
            const wfRes = await transport.executeQuery("ListWorkflows", {
              project_id: proj.id,
              payload: { page_size: 50 },
            });
            versionNames = decodeVersionNames(wfRes.result);
          } catch {
            versionNames = null;
          }
        }
        return {
          project: proj,
          items: decoded.items,
          versionNames,
          hasMore: decoded.nextCursor !== null,
        };
      }),
    ).then((results) => {
      if (!active) return;
      const aggregated: AllProjectsRunItem[] = [];
      let failures = 0;
      let hasMore = false;
      let rowCounter = 0;
      for (const settled of results) {
        if (settled.status === "rejected") {
          failures += 1;
          continue;
        }
        const { project, items, versionNames, hasMore: projectHasMore } = settled.value;
        if (projectHasMore) {
          hasMore = true;
        }
        for (const run of items) {
          rowCounter += 1;
          const displayName =
            versionNames?.get(run.version) ??
            (isValidUuid(run.version)
              ? t("ui.components.WorkflowRunPanel.execution_p0_cc1a0b", { p0: String(rowCounter) })
              : workflowLabel(run.version));
          aggregated.push({
            id: run.id,
            projectId: project.id,
            projectName: project.name,
            version: run.version,
            displayName,
            state: run.state,
            rawState: run.rawState,
            rowNumber: rowCounter,
          });
        }
      }
      const allFailed = failures === projects.length;
      setState({
        status: allFailed ? "error" : "ready",
        items: aggregated,
        partialFailure: !allFailed && failures > 0,
        hasMore,
      });
      if (!allFailed) {
        onRunCountChange?.(aggregated.length);
      }
    });
    return () => {
      active = false;
    };
  }, [attempt, onRunCountChange, projectSignature, projects, transport]);

  const normalizedNameFilter = nameFilter
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .trim()
    .toLocaleLowerCase("fr");
  const rows = state.items.filter((run) => {
    if (showActive && ["succeeded", "failed", "cancelled"].includes(run.rawState)) return false;
    if (!normalizedNameFilter) return true;
    return `${run.displayName} ${run.projectName} Exécution ${String(run.rowNumber)} ${run.state} ${run.id}`
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .toLocaleLowerCase("fr")
      .includes(normalizedNameFilter);
  });
  const totalLoaded = state.items.length;
  const hasTextFilter = normalizedNameFilter.length > 0;
  const filtersUnavailable = state.status === "error" && totalLoaded === 0;
  const showFilters = filtersUnavailable || totalLoaded > 0 || hasTextFilter || showActive;

  return (
    <section
      className="workflow-run-list"
      id={id}
      aria-label={t("ui.components.WorkflowRunPanel.executions_de_tous_les_proje_3f8e78")}
    >
      <div className="space-actions" data-testid="workflow-run-scope-banner">
        <span className="badge" data-testid="workflow-run-badge-portee-tous-les-projets">
          {t("ui.components.WorkflowRunPanel.portee_tous_les_projets_d65789")}
          {String(projects.length)})
        </span>
        {hasActiveProject ? (
          <Button
            className="control-button"
            onPress={onLimitToCurrentProject}
            data-testid="workflow-run-btn-limiter-au-projet-actif"
          >
            {t("ui.components.WorkflowRunPanel.limiter_au_projet_actif_c6ebed")}{" "}
          </Button>
        ) : null}
      </div>
      {state.status === "loading" ? (
        <p role="status" data-testid="workflow-run-alert-lecture-des-executions-sur-t">
          {t("ui.components.WorkflowRunPanel.lecture_des_executions_sur_t_e6c729")}
        </p>
      ) : null}
      {state.status === "error" ? (
        <div>
          <p role="alert" data-testid="workflow-run-alert-impossible-de-lire-les-execu">
            {t("ui.components.WorkflowRunPanel.impossible_de_lire_les_execu_7cf93a")}
          </p>
          <Button
            className="control-button"
            onPress={refresh}
            data-testid="workflow-run-btn-relire-la-page-2"
          >
            {t("ui.components.WorkflowRunPanel.relire_la_page_4d4b7a")}{" "}
          </Button>
        </div>
      ) : null}
      {state.partialFailure ? (
        <p
          className="space-muted"
          role="status"
          data-testid="workflow-run-alert-certains-projets-n-ont-pas-p"
        >
          {t("ui.components.WorkflowRunPanel.certains_projets_n_ont_pas_p_03779a")}{" "}
        </p>
      ) : null}
      {state.status === "ready" && state.hasMore ? (
        <p
          className="space-muted"
          role="status"
          data-testid="workflow-run-alert-pages-suivantes-partiel"
        >
          {t("ui.components.WorkflowRunPanel.couverture_partielle_pages_suivantes")}
        </p>
      ) : null}
      {showFilters ? (
        <div className="space-form-grid" data-testid="workflow-run-filters">
          <label className="space-checkbox">
            <input
              type="checkbox"
              checked={showActive}
              disabled={filtersUnavailable}
              onChange={(event) => {
                setShowActive(event.target.checked);
              }}
              data-testid="workflow-run-toggle-executions-non-terminees-2"
            />{" "}
            {t("ui.components.WorkflowRunPanel.executions_non_terminees_39ce33")}{" "}
          </label>
          <label className="space-field">
            <span>{t("ui.components.WorkflowRunPanel.filtrer_par_nom_projet_ou_et_ec15e3")}</span>
            <input
              type="search"
              className="control-input"
              value={nameFilter}
              disabled={filtersUnavailable}
              placeholder={t("ui.components.WorkflowRunPanel.nom_du_workflow_projet_ou_et_fb4368")}
              onChange={(event) => {
                setNameFilter(event.currentTarget.value);
              }}
              data-testid="workflow-run-input-item-l1867"
            />
          </label>
        </div>
      ) : null}
      {state.status === "ready" && rows.length === 0 ? (
        <EmptyState
          compact
          icon={<GitBranch size={18} strokeWidth={1.75} />}
          title={
            hasTextFilter
              ? t("ui.components.WorkflowRunPanel.aucune_execution_correspondante")
              : showActive
                ? t("ui.components.WorkflowRunPanel.aucune_execution_active_sur__a30b55")
                : t("ui.components.WorkflowRunPanel.aucune_execution_enregistree_597cca")
          }
          description={
            hasTextFilter
              ? t("ui.components.WorkflowRunPanel.aucune_execution_correspondante_desc")
              : t("ui.components.WorkflowRunPanel.lancez_une_execution_dans_un_235107")
          }
          {...((showActive || hasTextFilter) && totalLoaded > 0
            ? {
                action: (
                  <div className="space-actions">
                    <Button
                      className="control-button"
                      onPress={() => {
                        setShowActive(false);
                        setNameFilter("");
                      }}
                      data-testid="workflow-run-btn-afficher-toutes-les-executio-2"
                    >
                      {t("ui.components.WorkflowRunPanel.afficher_toutes_les_executio_3484cc")}{" "}
                    </Button>
                    {!readOnlySession && onDescribeWorkflow ? (
                      <Button
                        className="control-button control-button-primary"
                        onPress={onDescribeWorkflow}
                        data-testid="workflow-run-btn-decrire-un-workflow-filter-empty"
                      >
                        {t("ui.components.WorkflowRunPanel.decrire_un_workflow_7879c0")}{" "}
                      </Button>
                    ) : null}
                  </div>
                ),
              }
            : !readOnlySession && (onDescribeWorkflow || onCreateWorkflow)
              ? {
                  action: (
                    <div className="space-actions">
                      {onDescribeWorkflow ? (
                        <Button
                          className="control-button control-button-primary"
                          onPress={onDescribeWorkflow}
                          data-testid="workflow-run-btn-decrire-un-workflow-2"
                        >
                          {t("ui.components.WorkflowRunPanel.decrire_un_workflow_7879c0")}{" "}
                        </Button>
                      ) : null}
                    </div>
                  ),
                }
              : {})}
          testId="workflow-run-empty-aucune-execution-active-sur-3"
        />
      ) : null}
      {state.status === "ready" && rows.length > 0 ? (
        // eslint-disable-next-line jsx-a11y/no-redundant-roles -- WebKit omet les listes sans puces de l’arbre d’accessibilité.
        <ul className="workflow-run-rows" role="list">
          {rows.map((run) => (
            <li key={`${run.projectId}/${run.id}`}>
              <div className="workflow-run-row">
                <div className="workflow-run-row-text">
                  <details className="ovpt-disclosure workflow-run-identity">
                    <summary data-testid="workflow-run-disclosure-item-l1928">
                      <span className="workflow-run-identity-marker" aria-hidden="true" />
                      <strong>{run.displayName}</strong>
                    </summary>
                    <dl>
                      <dt>{t("ui.components.WorkflowRunPanel.projet_a9de3a")}</dt>
                      <dd>{run.projectName}</dd>
                      <dt>
                        {t("ui.components.WorkflowRunPanel.identifiant_de_l_execution_392cc6")}
                      </dt>
                      <dd>
                        <code>{run.id}</code>
                      </dd>
                      <dt>{t("ui.components.WorkflowRunPanel.reference_de_la_version_6daf4c")}</dt>
                      <dd>
                        <code>{run.version}</code>
                      </dd>
                    </dl>
                  </details>
                  <span className="space-muted">
                    <span className="badge" data-testid="workflow-run-badge-item-l1948">
                      {run.projectName}
                    </span>{" "}
                    {t("ui.components.WorkflowRunPanel.execution_516010")} {String(run.rowNumber)} ·{" "}
                    <span>{run.state}</span>
                  </span>
                </div>
                <Button
                  className="control-button"
                  aria-label={t("ui.components.WorkflowRunPanel.ouvrir_p0_p1_p2_p3_a7fac0", {
                    p0: run.displayName,
                    p1: run.projectName,
                    p2: run.state,
                    p3: run.id.slice(-8),
                  })}
                  onPress={() => {
                    onOpen(run.projectId, run.id);
                  }}
                  data-testid="workflow-run-btn-ouvrir-2"
                >
                  {t("ui.components.HierarchyPanel.ouvrir_42c077")}{" "}
                </Button>
              </div>
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}

export function WorkflowRunPanel({
  transport,
  daemonReady = false,
  onMutation,
  onOpenMissions,
  onPublishWorkflow,
  onCreateWorkflow,
}: {
  transport: TransportAdapter;
  daemonReady?: boolean;
  onOpenMissions?: () => void;
  onPublishWorkflow?: () => void;
  onCreateWorkflow?: () => void;
  onMutation?: (() => void) | undefined;
}) {
  const { t } = useI18n();
  const formId = useId();
  const selectionView = useRef<HTMLDivElement>(null);
  const requestedFocus = useRef<RunTarget | null>(null);
  const listId = `${formId}-runs`;
  const navigation = useContext(NavigationTargetContext);
  const [targetValue, setTarget] = useState<RunTarget | null>(null);
  const [controlStatusByRun, setControlStatusByRun] = useState<
    ReadonlyMap<string, RunControlFeedbackState>
  >(() => new Map());
  const [knownRunCount, setKnownRunCount] = useState(0);
  const [allProjectsScope, setAllProjectsScope] = useState<boolean>(
    () => navigation?.kind === "run" && navigation.projectId === null && !navigation.id,
  );
  const [pendingUrlRun, setPendingUrlRun] = useState<{
    readonly runId: string;
    readonly projectId: string | null;
  } | null>(() => {
    const runId = readUrlSearchParam("run");
    if (!runId) return null;
    return { runId, projectId: readUrlSearchParam("runProject") };
  });
  const [projectsAttempt, setProjectsAttempt] = useState(0);
  const [runsAttempt, setRunsAttempt] = useState(0);
  const [detailAttempt, setDetailAttempt] = useState(0);
  const useLocalContext = useContext(ProjectContext) === null;
  const { projects, projectsRead, selectedProjectId, setSelectedProjectId } = useProjectDirectory(
    transport,
    pendingUrlRun?.projectId ?? null,
    projectsAttempt,
    useLocalContext || allProjectsScope || Boolean(pendingUrlRun?.projectId),
  );
  const projectId = selectedProjectId ?? "";
  const previousProjectIdRef = useRef<string>("");
  const urlSyncingProjectRef = useRef<string | null>(null);
  const attemptedUrlProjectSyncRef = useRef<string | null>(null);
  const lastNavNonceRef = useRef<number | undefined>(navigation?.nonce);

  const updateRunControlStatus = useCallback((runKey: string, next: RunControlStatusUpdater) => {
    setControlStatusByRun((prev) => {
      const current = prev.get(runKey) ?? null;
      const resolved = typeof next === "function" ? next(current) : next;
      if (resolved === current) return prev;
      const updated = new Map(prev);
      if (resolved === null) {
        updated.delete(runKey);
      } else {
        updated.set(runKey, resolved);
      }
      return updated;
    });
  }, []);

  useEffect(() => {
    if (navigation?.nonce === lastNavNonceRef.current) return;
    lastNavNonceRef.current = navigation?.nonce;
    if (navigation?.kind === "run" && navigation.projectId === null && !navigation.id) {
      setAllProjectsScope(true);
    } else if (navigation?.kind === "run" && navigation.projectId !== null) {
      setAllProjectsScope(false);
    }
  }, [navigation]);

  useEffect(() => {
    if (!projectId) return;
    const isUrlDrivenSwitch =
      urlSyncingProjectRef.current === projectId ||
      (pendingUrlRun !== null && pendingUrlRun.projectId === projectId);
    if (
      previousProjectIdRef.current !== "" &&
      previousProjectIdRef.current !== projectId &&
      !isUrlDrivenSwitch
    ) {
      setAllProjectsScope(false);
      setKnownRunCount(0);
      setTarget(null);
      setPendingUrlRun(null);
      syncUrlSearchParams({
        run: null,
        runProject: null,
        runCursor: null,
        runCursorProject: null,
      });
    }
    previousProjectIdRef.current = projectId;
  }, [pendingUrlRun, projectId]);

  useEffect(() => {
    if (pendingUrlRun === null) {
      attemptedUrlProjectSyncRef.current = null;
      return;
    }
    const requestedProject = pendingUrlRun.projectId;
    if (requestedProject !== null && requestedProject !== projectId) {
      if (projectsRead.state === "loading") {
        return;
      }
      if (
        projectsRead.state === "ready" &&
        projects.length > 0 &&
        !projects.some((p) => p.id === requestedProject)
      ) {
        urlSyncingProjectRef.current = null;
        setPendingUrlRun(null);
        return;
      }
      const syncKey = `${requestedProject}:${pendingUrlRun.runId}`;
      if (attemptedUrlProjectSyncRef.current !== syncKey) {
        attemptedUrlProjectSyncRef.current = syncKey;
        urlSyncingProjectRef.current = requestedProject;
        setSelectedProjectId(requestedProject);
      }
      return;
    }
    if (!projectId) return;
    urlSyncingProjectRef.current = null;
    setTarget((prev) =>
      prev?.projectId === projectId && prev.runId === pendingUrlRun.runId
        ? prev
        : { projectId, runId: pendingUrlRun.runId, navigationNonce: navigation?.nonce },
    );
    setPendingUrlRun(null);
  }, [
    navigation?.nonce,
    pendingUrlRun,
    projectId,
    projects,
    projectsRead.state,
    setSelectedProjectId,
  ]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const handlePopState = () => {
      const nextRunId = readUrlSearchParam("run");
      const nextRunProject = readUrlSearchParam("runProject");
      if (!nextRunId) {
        setTarget(null);
        setPendingUrlRun(null);
        return;
      }
      if (projectId && (nextRunProject === null || nextRunProject === projectId)) {
        setTarget({ projectId, runId: nextRunId, navigationNonce: navigation?.nonce });
        setPendingUrlRun(null);
      } else {
        attemptedUrlProjectSyncRef.current = null;
        setPendingUrlRun({ runId: nextRunId, projectId: nextRunProject });
      }
    };
    window.addEventListener("popstate", handlePopState);
    return () => {
      window.removeEventListener("popstate", handlePopState);
    };
  }, [navigation?.nonce, projectId]);

  const requestedTarget = useMemo<RunTarget | null>(
    () =>
      navigation?.kind === "run" &&
      navigation.id &&
      (!navigation.projectId || navigation.projectId === projectId) &&
      navigation.nonce !== targetValue?.navigationNonce
        ? { projectId, runId: navigation.id, navigationNonce: navigation.nonce }
        : null,
    [navigation, projectId, targetValue?.navigationNonce],
  );
  const urlTarget = useMemo<RunTarget | null>(
    () =>
      targetValue === null &&
      !requestedTarget &&
      pendingUrlRun !== null &&
      projectId &&
      (pendingUrlRun.projectId === null || pendingUrlRun.projectId === projectId)
        ? { projectId, runId: pendingUrlRun.runId, navigationNonce: navigation?.nonce }
        : null,
    [navigation?.nonce, pendingUrlRun, projectId, requestedTarget, targetValue],
  );
  const target =
    requestedTarget ??
    (allProjectsScope || targetValue?.projectId === projectId ? targetValue : null) ??
    urlTarget;
  const activeRunKey = target ? `${target.projectId}/${target.runId}` : null;
  const handleActiveRunControlStatusChange = useCallback(
    (next: RunControlStatusUpdater) => {
      if (!activeRunKey) return;
      updateRunControlStatus(activeRunKey, next);
    },
    [activeRunKey, updateRunControlStatus],
  );
  useUrlSearchParamSync({
    run: target?.runId ?? pendingUrlRun?.runId ?? null,
    runProject: target ? target.projectId : (pendingUrlRun?.projectId ?? null),
  });
  const refreshRuns = useCallback(() => {
    setRunsAttempt((attempt) => attempt + 1);
  }, []);
  const request = useMemo<GuiQueryInput | null>(
    () =>
      target === null ? null : { project_id: target.projectId, payload: { run_id: target.runId } },
    [target],
  );
  const decode = useCallback((value: unknown) => runDetails(value, target), [target]);
  const read = useIpcRead(transport, "GetRun", request, decode, detailAttempt);
  useLayoutEffect(() => {
    const shouldFocus = target !== null && target === requestedFocus.current;
    requestedFocus.current = null;
    if (!shouldFocus) return;
    selectionView.current?.focus({ preventScroll: true });
    selectionView.current?.scrollIntoView({ block: "start" });
  }, [target]);

  const readingRun = target !== null && read.state === "loading";
  const initialRunLoading =
    target !== null && read.state === "loading" && read.previousData?.runId !== target.runId;
  const hasProject = projectId !== "";

  const refreshDetail = useCallback(() => {
    setDetailAttempt((attempt) => attempt + 1);
  }, []);

  function submit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    const id = new FormData(event.currentTarget).get("runId");
    if (projectId && typeof id === "string" && id && !readingRun) {
      setTarget({ projectId, runId: id.trim().toLowerCase(), navigationNonce: navigation?.nonce });
    }
  }

  return (
    <section className="workflow-run-panel" aria-labelledby={`${formId}-title`}>
      <div className="workflow-run-panel-head">
        <h3 id={`${formId}-title`} style={{ fontSize: "1.125rem", lineHeight: 1.3, margin: 0 }}>
          {t("ui.components.WorkflowRunPanel.executions_de_workflow_429dca")}{" "}
        </h3>
      </div>
      {useLocalContext && projectsRead.state === "loading" ? (
        <p role="status" data-testid="workflow-run-alert-lecture-des-projets">
          {t("ui.components.WorkflowRunPanel.lecture_des_projets_6419b0")}
        </p>
      ) : null}
      {useLocalContext && projectsRead.state === "error" ? (
        <div>
          <p role="alert" data-testid="workflow-run-alert-impossible-de-lire-les-proje">
            {t("ui.components.ProviderProfilesPanel.impossible_de_lire_les_proje_70c832")}
          </p>
          <Button
            className="control-button"
            onPress={() => {
              setProjectsAttempt((attempt) => attempt + 1);
            }}
            data-testid="workflow-run-btn-relire-les-projets"
          >
            {t("ui.components.WorkflowRunPanel.relire_les_projets_e22a9b")}{" "}
          </Button>
        </div>
      ) : null}
      {useLocalContext && projects.length ? (
        <SmartField
          label={t("ui.components.WorkflowRunPanel.projet_a9de3a")}
          options={projects.map((p) => ({ value: p.id, label: p.name, keywords: [p.id] }))}
          value={projectId}
          onValueChange={(id) => {
            syncUrlSearchParams({
              run: null,
              runProject: null,
              runCursor: null,
              runCursorProject: null,
            });
            setPendingUrlRun(null);
            setSelectedProjectId(id);
            setTarget(null);
          }}
          testId="workflow-run-field-projet"
        />
      ) : null}
      {hasProject ? (
        <>
          <div className="workflow-run-entry-actions">
            <WorkflowRunCreateForm
              {...(onOpenMissions ? { onOpenMissions } : {})}
              {...(onPublishWorkflow ? { onPublishWorkflow } : {})}
              projectId={projectId}
              transport={transport}
              onConfirmed={refreshRuns}
              onConsult={(createdRunId) => {
                setTarget({ projectId, runId: createdRunId, navigationNonce: navigation?.nonce });
              }}
            />
            {knownRunCount > 0 || target !== null ? (
              <details
                key={`${projectId}-lookup`}
                className="ovpt-disclosure workflow-run-expert"
                data-testid="workflow-run-open-by-id"
              >
                <summary data-testid="workflow-run-disclosure-ouvrir-par-identifiant">
                  {t("ui.components.WorkflowRunPanel.ouvrir_par_identifiant_c640fb")}
                </summary>
                <form
                  className="workflow-run-form"
                  onSubmit={submit}
                  data-testid="workflow-run-form-item-l2283"
                >
                  <label className="workflow-run-field" htmlFor={`${formId}-run`}>
                    {t("ui.components.WorkflowRunPanel.identifiant_de_l_execution_392cc6")}{" "}
                    <input
                      id={`${formId}-run`}
                      name="runId"
                      className="control-input"
                      autoComplete="off"
                      autoCapitalize="none"
                      spellCheck={false}
                      pattern={UUID_PATTERN}
                      required
                      data-testid="workflow-run-input-run-id"
                    />
                  </label>
                  <Button
                    className="control-button"
                    type="submit"
                    isPending={readingRun}
                    data-testid="workflow-run-btn-consulter-l-execution"
                  >
                    {t("ui.components.WorkflowRunPanel.consulter_l_execution_afc3c3")}{" "}
                  </Button>
                </form>
              </details>
            ) : null}
          </div>
        </>
      ) : allProjectsScope ? null : (
        <EmptyState
          compact
          title={t("empty.noProjectTitle")}
          description={t("empty.runsNoProject")}
          action={
            <Button
              className="control-button control-button-primary"
              data-testid="workflow-runs-empty-choose-project"
              onPress={() => {
                openShellContextSelector();
              }}
            >
              {t("empty.chooseProjectCta")}
            </Button>
          }
          testId="workflow-run-empty-no-project-title"
        />
      )}
      <div
        className="workflow-run-selection"
        role="group"
        aria-label={t("ui.components.WorkflowRunPanel.execution_selectionnee_9b6cce")}
        hidden={target === null}
        ref={selectionView}
        tabIndex={-1}
      >
        {initialRunLoading ? (
          <p role="status" data-testid="workflow-run-alert-lecture-de-l-execution">
            {t("ui.components.WorkflowRunPanel.lecture_de_l_execution_8c5f58")}
          </p>
        ) : null}
        {target !== null ? (
          <RunDetail
            key={`${target.projectId}/${target.runId}`}
            headingId={`${formId}-detail`}
            read={read}
            target={target}
            onConfirmed={refreshRuns}
            transport={transport}
            daemonReady={daemonReady}
            onMutation={onMutation}
            refresh={refreshDetail}
            externalControlStatus={
              activeRunKey ? (controlStatusByRun.get(activeRunKey) ?? null) : null
            }
            onExternalControlStatusChange={handleActiveRunControlStatusChange}
          />
        ) : null}
        {target !== null && read.state === "error" ? (
          <div
            className="space-error-box space-actions"
            role="alert"
            data-testid="workflow-run-alert-item-l2352"
          >
            <span>
              {read.code === "NotFoundOrHidden" || read.code === "ScopeDenied"
                ? t("ui.components.WorkflowRunPanel.execution_introuvable_ou_ina_83a41a")
                : t("ui.components.WorkflowRunPanel.impossible_de_lire_cette_exe_0e1d4e")}
            </span>
            <Button
              className="control-button"
              onPress={refreshDetail}
              data-testid="workflow-run-btn-relire-l-execution"
            >
              {t("ui.components.WorkflowRunPanel.relire_l_execution_e6f319")}{" "}
            </Button>
          </div>
        ) : null}
      </div>
      {allProjectsScope ? (
        <AllProjectsWorkflowRunList
          key={`all:${String(navigation?.nonce ?? 0)}`}
          id={listId}
          projects={projects}
          activeOnly={navigation?.kind === "run" && navigation.filter === "active"}
          attempt={runsAttempt}
          refresh={refreshRuns}
          transport={transport}
          hasActiveProject={hasProject}
          onRunCountChange={setKnownRunCount}
          onLimitToCurrentProject={() => {
            setAllProjectsScope(false);
          }}
          {...(onPublishWorkflow ? { onDescribeWorkflow: onPublishWorkflow } : {})}
          {...(onCreateWorkflow ? { onCreateWorkflow } : {})}
          onOpen={(selectedProject, selectedRun) => {
            const selection = {
              projectId: selectedProject,
              runId: selectedRun,
              navigationNonce: navigation?.nonce,
            };
            requestedFocus.current = selection;
            setTarget(selection);
          }}
        />
      ) : hasProject ? (
        <WorkflowRunList
          key={projectId + ":" + String(navigation?.nonce ?? 0)}
          id={listId}
          projectId={projectId}
          activeOnly={navigation?.kind === "run" && navigation.filter === "active"}
          attempt={runsAttempt}
          refresh={refreshRuns}
          transport={transport}
          onRunCountChange={setKnownRunCount}
          {...(onPublishWorkflow ? { onDescribeWorkflow: onPublishWorkflow } : {})}
          {...(onCreateWorkflow ? { onCreateWorkflow } : {})}
          onOpen={(selectedRun) => {
            const selection = { projectId, runId: selectedRun, navigationNonce: navigation?.nonce };
            requestedFocus.current = selection;
            setTarget(selection);
          }}
        />
      ) : null}
    </section>
  );
}

/** A focused read/control surface shared by workflows and prepared CSV procedures. */
export function WorkflowRunViewer({
  transport,
  projectId,
  runId,
  daemonReady = false,
  onMutation,
}: {
  transport: TransportAdapter;
  projectId: string;
  runId: string;
  daemonReady?: boolean;
  onMutation?: (() => void) | undefined;
}) {
  useI18n();
  const heading = useId();
  const target = useMemo<RunTarget>(() => ({ projectId, runId }), [projectId, runId]);
  const [attempt, setAttempt] = useState(0);
  const request = useMemo<GuiQueryInput>(
    () => ({ project_id: projectId, payload: { run_id: runId } }),
    [projectId, runId],
  );
  const decode = useCallback((value: unknown) => runDetails(value, target), [target]);
  const read = useIpcRead(transport, "GetRun", request, decode, attempt);
  const refresh = useCallback(() => {
    setAttempt((value) => value + 1);
  }, []);
  const confirmed = useCallback(() => {
    onMutation?.();
  }, [onMutation]);
  return (
    <>
      {read.state === "loading" && !read.previousData ? (
        <p role="status" data-testid="workflow-run-alert-lecture-de-l-execution-2">
          {t("ui.components.WorkflowRunPanel.lecture_de_l_execution_8c5f58")}
        </p>
      ) : null}
      <RunDetail
        key={`${projectId}/${runId}`}
        headingId={heading}
        read={read}
        target={target}
        refresh={refresh}
        onConfirmed={confirmed}
        transport={transport}
        daemonReady={daemonReady}
      />
      {read.state === "error" ? (
        <div>
          <p role="alert" data-testid="workflow-run-alert-impossible-de-lire-cette-exe">
            {read.message ??
              t("ui.components.WorkflowRunPanel.impossible_de_lire_cette_exe_0e1d4e")}
          </p>
          <Button
            className="control-button"
            onPress={refresh}
            data-testid="workflow-run-btn-relire-l-execution-2"
          >
            {t("ui.components.WorkflowRunPanel.relire_l_execution_e6f319")}{" "}
          </Button>
        </div>
      ) : null}
    </>
  );
}
