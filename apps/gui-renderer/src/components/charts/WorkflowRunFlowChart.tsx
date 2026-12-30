// SPDX-License-Identifier: Apache-2.0

import { useEffect, useRef, useState } from "react";
import { Bar, BarChart, Tooltip, XAxis, YAxis } from "recharts";
import { CheckCircle2, Circle, Clock, PauseCircle, ShieldAlert, XCircle } from "lucide-react";
import { workflowStateLabel } from "../workflows/workflowGraphModel";
import { ChartFrame } from "./ChartFrame";
import {
  CHART_TOOLTIP_ITEM_STYLE,
  CHART_TOOLTIP_LABEL_STYLE,
  CHART_TOOLTIP_STYLE,
  prefersReducedMotion,
} from "./chartHelpers";
import { t, useI18n } from "../../i18n";

export type LiveWorkflowStepState =
  | "pending"
  | "running"
  | "awaiting_approval"
  | "succeeded"
  | "failed"
  | "awaiting_decision"
  | "waiting_evidence"
  | "blocked"
  | "paused"
  | "outcome_unknown";

export function isLiveStepWaiting(state: LiveWorkflowStepState): boolean {
  return state !== "running" && state !== "succeeded" && state !== "failed" && state !== "pending";
}

export type LiveWorkflowStepProgress = {
  readonly id: string;
  readonly label: string;
  readonly state: LiveWorkflowStepState;
  readonly detail?: string;
};

const LIVE_STEP_STATE_LABELS: Readonly<Record<LiveWorkflowStepState, string>> = {
  pending: "En attente",
  get running() {
    return t("ui.components.WorkflowRunPanel.en_cours_bc9b53");
  },
  awaiting_approval: "Approbation requise",
  awaiting_decision: workflowStateLabel("awaiting_decision"),
  waiting_evidence: workflowStateLabel("waiting_evidence"),
  blocked: workflowStateLabel("blocked"),
  paused: workflowStateLabel("paused"),
  outcome_unknown: workflowStateLabel("outcome_unknown"),
  get succeeded() {
    return t("ui.components.charts.WorkflowRunFlowChart.termine_3bc597");
  },
  get failed() {
    return t("ui.components.WorkflowRunPanel.echec_0ff45f");
  },
};

const STAGE_ORDER = [
  {
    key: "prepared",
    get label() {
      return t("ui.components.charts.WorkflowRunFlowChart.preparation_33e1f3");
    },
  },
  {
    key: "running",
    get label() {
      return t("ui.components.WorkflowRunPanel.execution_9b1e0b");
    },
  },
  {
    key: "completed",
    get label() {
      return t("ui.components.charts.WorkflowRunFlowChart.termine_3bc597");
    },
  },
] as const;

function resolveStageIndex(state: string): number {
  const s = state.toLowerCase();
  if (s === "completed" || s === "succeeded" || s === "réussi" || s === "terminé") return 2;
  if (
    s === "running" ||
    s === "cancelling" ||
    s === "annulation en cours" ||
    s === "active" ||
    s === "paused" ||
    s === "waiting_approval" ||
    s === "blocked" ||
    s === "en cours" ||
    s === "en pause" ||
    s === "bloqué" ||
    s === "en attente d’approbation"
  )
    return 1;
  if (
    s === "failed" ||
    s === "cancelled" ||
    s === "aborted" ||
    s === "en erreur" ||
    s === "échec" ||
    s === "annulé"
  )
    return 1;
  return 0;
}

const RUN_FLOW_STATE_LABELS: Readonly<Record<string, string>> = {
  get prepared() {
    return t("ui.components.WorkflowRunPanel.prepare_b243d7");
  },
  get running() {
    return t("ui.components.WorkflowRunPanel.en_cours_bc9b53");
  },
  paused: "En pause",
  get blocked() {
    return t("ui.components.WorkflowRunPanel.bloque_70f90b");
  },
  cancelling: "Annulation en cours",
  get cancelled() {
    return t("ui.components.WorkflowRunPanel.annule_34cd87");
  },
  get succeeded() {
    return t("ui.components.WorkflowRunPanel.reussi_7f3423");
  },
  get completed() {
    return t("ui.components.charts.WorkflowRunFlowChart.termine_3bc597");
  },
  get failed() {
    return t("ui.components.WorkflowRunPanel.echec_0ff45f");
  },
};

function formatFlowStateLabel(state: string): string {
  const key = state.trim().toLowerCase();
  return RUN_FLOW_STATE_LABELS[key] ?? workflowStateLabel(state);
}

export function WorkflowRunFlowChart({
  runId,
  state,
  stateLabel,
  stepCount,
  batchCompleted,
  batchFailed,
  batchProcessed,
  batchPhase,
  batchTotal,
  stepsCoverageTruncated = false,
  liveSteps = [],
}: {
  readonly runId?: string;
  readonly state: string;
  readonly stateLabel?: string;
  readonly stepCount?: number;
  readonly batchCompleted?: number;
  readonly batchFailed?: number;
  readonly batchProcessed?: number;
  readonly batchPhase?: string;
  readonly batchTotal?: number;
  readonly stepsCoverageTruncated?: boolean;
  readonly liveSteps?: readonly LiveWorkflowStepProgress[];
}) {
  useI18n();
  const animate = !prefersReducedMotion();
  const stripRef = useRef<HTMLOListElement>(null);
  const activePillRef = useRef<HTMLLIElement>(null);
  const normalized = state.toLowerCase();
  const accessibleState = stateLabel ?? formatFlowStateLabel(state);
  const currentIdx = resolveStageIndex(normalized);
  const isTerminalFailure =
    normalized === "failed" ||
    normalized === "cancelled" ||
    normalized === "aborted" ||
    normalized === "en erreur" ||
    normalized === "échec" ||
    normalized === "annulé";
  const isPaused =
    normalized === "paused" ||
    normalized === "waiting_approval" ||
    normalized === "blocked" ||
    normalized === "en pause" ||
    normalized === "bloqué" ||
    normalized === "en attente d’approbation";

  const hasBatch = typeof batchTotal === "number" && batchTotal > 0;
  const hasObservedBatchCounts = batchCompleted !== undefined || batchFailed !== undefined;
  const completed = batchCompleted ?? 0;
  const failed = batchFailed ?? 0;
  const processed =
    batchProcessed !== undefined && hasBatch
      ? Math.max(0, Math.min(batchTotal, batchProcessed))
      : 0;
  const remaining = hasBatch
    ? hasObservedBatchCounts
      ? Math.max(0, batchTotal - completed - failed)
      : Math.max(0, batchTotal - processed)
    : 0;

  const hasLiveSteps = liveSteps.length > 0;
  const totalLiveSteps = Math.max(liveSteps.length, typeof stepCount === "number" ? stepCount : 0);
  const completedLiveSteps = liveSteps.filter((step) => step.state === "succeeded").length;
  const activeLiveStep =
    liveSteps.find((step) => step.state === "running" || isLiveStepWaiting(step.state)) ??
    liveSteps.find((step) => step.state === "failed") ??
    null;
  const isTerminalSuccess =
    normalized === "completed" ||
    normalized === "succeeded" ||
    normalized === "réussi" ||
    normalized === "terminé";
  const partialCoverage = stepsCoverageTruncated && !isTerminalSuccess;
  const rawProgressPercent = isTerminalSuccess
    ? 100
    : hasLiveSteps
      ? Math.min(95, Math.round((completedLiveSteps / Math.max(1, totalLiveSteps)) * 100))
      : hasBatch
        ? Math.min(
            95,
            Math.round(
              ((hasObservedBatchCounts ? completed : processed) / Math.max(1, batchTotal)) * 100,
            ),
          )
        : currentIdx === 1
          ? 5
          : 0;

  const [monotoneFloor, setMonotoneFloor] = useState<{
    readonly runId: string;
    readonly percent: number;
  } | null>(null);

  const sameRunFloor =
    runId !== undefined && monotoneFloor?.runId === runId && currentIdx > 0
      ? monotoneFloor.percent
      : 0;
  const progressPercent = isTerminalSuccess
    ? 100
    : runId !== undefined && currentIdx > 0
      ? Math.min(95, Math.max(rawProgressPercent, sameRunFloor))
      : rawProgressPercent;

  if (runId !== undefined) {
    if (currentIdx === 0) {
      if (
        monotoneFloor !== null &&
        (monotoneFloor.runId !== runId || monotoneFloor.percent !== 0)
      ) {
        setMonotoneFloor({ runId, percent: 0 });
      }
    } else if (
      !isTerminalSuccess &&
      (monotoneFloor?.runId !== runId || progressPercent > monotoneFloor.percent)
    ) {
      setMonotoneFloor({ runId, percent: progressPercent });
    }
  }

  useEffect(() => {
    const strip = stripRef.current;
    const el = activePillRef.current;
    if (!strip || !el) return;
    // AUI-4242 : limiter le défilement au seul bandeau horizontal sans jamais déplacer la page verticale.
    if (strip.scrollWidth <= strip.clientWidth) return;
    const targetLeft = Math.max(
      0,
      Math.min(
        strip.scrollWidth - strip.clientWidth,
        el.offsetLeft - (strip.clientWidth - el.offsetWidth) / 2,
      ),
    );
    if (typeof strip.scrollTo === "function") {
      strip.scrollTo({
        left: targetLeft,
        behavior: animate ? "smooth" : "auto",
      });
    } else {
      strip.scrollLeft = targetLeft;
    }
  }, [activeLiveStep?.id, animate]);

  const batchData = hasBatch
    ? hasObservedBatchCounts
      ? [
          {
            label: t("ui.components.charts.WorkflowRunFlowChart.reussis_c1731e"),
            count: completed,
            fill: "var(--color-success)",
          },
          {
            label: t("ui.components.charts.WorkflowRunFlowChart.echoues_ff2869"),
            count: failed,
            fill: "var(--color-danger)",
          },
          { label: "Restants", count: remaining, fill: "var(--color-text-secondary)" },
        ]
      : [
          { label: "Parcourus", count: processed, fill: "var(--chart-series-primary)" },
          { label: "Restants", count: remaining, fill: "var(--color-text-secondary)" },
        ]
    : [];
  const stepSummaryLabel = hasLiveSteps
    ? partialCoverage
      ? completedLiveSteps > 1
        ? t("ui.components.charts.WorkflowRunFlowChart.observedCompletedPlural", {
            count: String(completedLiveSteps),
          })
        : t("ui.components.charts.WorkflowRunFlowChart.observedCompletedSingular", {
            count: String(completedLiveSteps),
          })
      : completedLiveSteps > 1
        ? t("ui.components.charts.WorkflowRunFlowChart.completedOfTotalPlural", {
            completed: String(completedLiveSteps),
            total: String(totalLiveSteps),
          })
        : t("ui.components.charts.WorkflowRunFlowChart.completedOfTotalSingular", {
            completed: String(completedLiveSteps),
            total: String(totalLiveSteps),
          })
    : t("ui.components.charts.WorkflowRunFlowChart.p0_etape_p1_dans_le_flux_3464bd", {
        p0: String(totalLiveSteps),
        p1: totalLiveSteps > 1 ? "s" : "",
      });

  return (
    <figure
      className="ui-chart-card ui-chart-card-compact"
      data-testid="workflow-run-flow-chart"
      aria-label={t(
        "ui.components.charts.WorkflowRunFlowChart.progression_du_workflow_etat_891826",
        { p0: accessibleState },
      )}
    >
      <div className="ui-chart-header">
        <div>
          <span className="ui-chart-kicker">
            {t("ui.components.charts.WorkflowRunFlowChart.chronologie_d_execution_345418")}
          </span>
          {totalLiveSteps > 0 ? (
            <span className="ui-chart-metric-unit">{stepSummaryLabel}</span>
          ) : null}
        </div>
        <span className="ui-flow-progress-pct" aria-hidden="true">
          {partialCoverage
            ? t("ui.components.charts.WorkflowRunFlowChart.partiel_4a6472")
            : `${String(progressPercent)} %`}
        </span>
      </div>

      <div
        className="ui-flow-progress-track"
        role="progressbar"
        data-testid="workflow-run-progress-bar"
        data-indeterminate={partialCoverage ? "true" : undefined}
        aria-label={t(
          "ui.components.charts.WorkflowRunFlowChart.avancement_global_du_workflo_2cb346",
        )}
        aria-valuemin={0}
        aria-valuemax={100}
        {...(partialCoverage
          ? {
              "aria-valuetext": t(
                "ui.components.charts.WorkflowRunFlowChart.avancement_partiel_observati_727731",
              ),
            }
          : { "aria-valuenow": progressPercent })}
      >
        <div
          className="ui-flow-progress-fill"
          data-indeterminate={partialCoverage ? "true" : undefined}
          data-status={
            isTerminalFailure
              ? "failed"
              : isPaused
                ? "paused"
                : partialCoverage
                  ? "indeterminate"
                  : progressPercent >= 100
                    ? "done"
                    : "active"
          }
          style={
            partialCoverage
              ? {
                  width: "32%",
                  marginInline: "auto",
                  backgroundImage:
                    "repeating-linear-gradient(135deg, transparent 0 6px, rgba(255, 255, 255, 0.28) 6px 12px)",
                }
              : { width: `${String(progressPercent)}%` }
          }
        />
      </div>

      {partialCoverage ? (
        <p className="space-muted" role="status" data-testid="workflow-run-flow-coverage-warning">
          {t("ui.components.charts.WorkflowRunFlowChart.observations_d_etapes_partie_cb30f6")}{" "}
        </p>
      ) : null}

      {activeLiveStep ? (
        <div
          className="ui-flow-active-callout"
          data-testid="workflow-active-step-callout"
          data-step-state={activeLiveStep.state}
          data-step-waiting={isLiveStepWaiting(activeLiveStep.state)}
          role="status"
          aria-live="polite"
        >
          <span className="ui-flow-active-dot" aria-hidden="true" />
          <strong>{activeLiveStep.label}</strong>
          <span className="ui-flow-active-state-label">
            {LIVE_STEP_STATE_LABELS[activeLiveStep.state]}
            {activeLiveStep.detail ? ` · ${activeLiveStep.detail}` : ""}
          </span>
        </div>
      ) : null}

      <ol className="ui-flow-steps">
        {STAGE_ORDER.map((stage, index) => {
          const isDone =
            index < currentIdx ||
            (index === 2 &&
              (normalized === "completed" ||
                normalized === "succeeded" ||
                normalized === "réussi" ||
                normalized === "terminé"));
          const isCurrent = index === currentIdx && !isDone;
          const status = isDone
            ? "done"
            : isCurrent
              ? isTerminalFailure
                ? "failed"
                : isPaused
                  ? "paused"
                  : "active"
              : "upcoming";
          return (
            <li key={stage.key} className="ui-flow-step" data-status={status}>
              <span className="ui-flow-step-icon" aria-hidden="true">
                {status === "done" ? (
                  <CheckCircle2 size={16} strokeWidth={2} />
                ) : status === "failed" ? (
                  <XCircle size={16} strokeWidth={2} />
                ) : status === "paused" ? (
                  <PauseCircle size={16} strokeWidth={2} />
                ) : status === "active" ? (
                  <Clock size={16} strokeWidth={2} />
                ) : (
                  <Circle size={16} strokeWidth={1.75} />
                )}
              </span>
              <span className="ui-flow-step-label">{stage.label}</span>
            </li>
          );
        })}
      </ol>

      {hasLiveSteps ? (
        <ol
          ref={stripRef}
          className="ui-flow-live-strip"
          data-testid="workflow-live-steps-strip"
          aria-label={t(
            "ui.components.charts.WorkflowRunFlowChart.etapes_detaillees_en_cours_d_53cc46",
          )}
        >
          {liveSteps.map((step, idx) => {
            const isActiveTarget = activeLiveStep?.id === step.id;
            return (
              <li
                key={step.id}
                ref={isActiveTarget ? activePillRef : undefined}
                className="ui-flow-live-pill"
                data-step-id={step.id}
                data-step-state={step.state}
                data-step-waiting={isLiveStepWaiting(step.state)}
                title={`${step.label} — ${LIVE_STEP_STATE_LABELS[step.state]}${step.detail ? ` · ${step.detail}` : ""}`}
                aria-current={step.state === "running" ? "step" : undefined}
              >
                <span className="ui-flow-live-pill-icon" aria-hidden="true">
                  {step.state === "succeeded" ? (
                    <CheckCircle2 size={14} strokeWidth={2} />
                  ) : step.state === "failed" ? (
                    <XCircle size={14} strokeWidth={2} />
                  ) : step.state === "awaiting_approval" ? (
                    <ShieldAlert size={14} strokeWidth={2} />
                  ) : isLiveStepWaiting(step.state) ? (
                    <PauseCircle size={14} strokeWidth={2} />
                  ) : step.state === "running" ? (
                    <Clock size={14} strokeWidth={2} />
                  ) : (
                    <Circle size={14} strokeWidth={1.75} />
                  )}
                </span>
                <span className="ui-flow-live-pill-index">{String(idx + 1)}</span>
                <span className="ui-flow-live-pill-label">{step.label}</span>
              </li>
            );
          })}
        </ol>
      ) : null}

      {hasBatch && batchPhase === "after_batch" && !isTerminalSuccess ? (
        <p className="space-muted" role="status" data-testid="workflow-run-batch-phase-note">
          {isTerminalFailure
            ? t("ui.components.charts.WorkflowRunFlowChart.le_traitement_de_fin_de_lot__84ffe1")
            : "Traitement de fin de lot en attente ou en cours de confirmation."}
        </p>
      ) : null}

      {hasBatch ? (
        <ChartFrame height={110} defaultWidth={320}>
          {({ width, height }) => (
            <BarChart
              width={width}
              height={height}
              data={batchData}
              layout="vertical"
              margin={{ top: 4, right: 14, left: 0, bottom: 0 }}
            >
              <XAxis
                type="number"
                domain={[0, batchTotal]}
                allowDecimals={false}
                tick={{ fill: "var(--color-text-secondary)", fontSize: 11 }}
                axisLine={false}
                tickLine={false}
              />
              <YAxis
                type="category"
                dataKey="label"
                width={76}
                tick={{ fill: "var(--color-text-secondary)", fontSize: 11.5 }}
                axisLine={false}
                tickLine={false}
              />
              <Tooltip
                cursor={{ fill: "var(--color-surface-subtle)", opacity: 0.5 }}
                formatter={(val) => [String(val ?? 0), "Éléments"]}
                contentStyle={CHART_TOOLTIP_STYLE}
                labelStyle={CHART_TOOLTIP_LABEL_STYLE}
                itemStyle={CHART_TOOLTIP_ITEM_STYLE}
              />
              <Bar dataKey="count" radius={[0, 6, 6, 0]} barSize={16} isAnimationActive={false} />
            </BarChart>
          )}
        </ChartFrame>
      ) : null}
    </figure>
  );
}
