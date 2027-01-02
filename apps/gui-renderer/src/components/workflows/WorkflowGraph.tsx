// SPDX-License-Identifier: Apache-2.0

import { t, useI18n, createLocalizedMap } from "../../i18n";
import { getNumberFormatter } from "../../i18n/formatters";
import {
  type CSSProperties,
  type PointerEvent,
  type ReactNode,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { Button } from "react-aria-components";
import { StructuredDataView } from "../ui/StructuredDetailModal";
import {
  asOptionalRecord,
  decodeRecordList,
  readOptionalNumber,
  readOptionalString,
  readString,
} from "../../spaces/shared";
import {
  type WorkflowGraphData,
  type WorkflowGraphEdge,
  type WorkflowGraphNode,
  type WorkflowNodeKind,
  workflowNodeKinds,
  workflowStateLabel,
} from "./workflowGraphModel";
import "./workflowGraph.css";

const NODE_WIDTH = 200;
const NODE_HEIGHT = 88;
const COLUMN_GAP = 112;
const ROW_GAP = 32;
const PAD = 26;
const DATA_PORT_OFFSET = 23;

const icons: Record<WorkflowNodeKind, string> = {
  input: "M3 9h10m-3-3 3 3-3 3M5 4H3v10h2",
  task: "M9 8a3 3 0 1 0 0-6 3 3 0 0 0 0 6ZM3 16v-2a6 6 0 0 1 12 0v2",
  action: "m10 2-6 8h5l-1 6 6-8H9z",
  sequence: "M3 5h12M3 9h12M3 13h12",
  parallel: "M3 9h4m0 0V4h8m-8 5v5h8",
  choice: "m9 2 7 7-7 7-7-7 7-7Zm0 5v4",
  loop: "M14 6V3l3 3-3 3V6H6a3 3 0 1 0 0 6h6",
  decision: "M3 9h3l2 3 5-6m2-2v10H3V4z",
  output: "M5 9h10m-3-3 3 3-3 3M13 4h3v10h-3",
  fail: "M9 2 2 15h14L9 2Zm0 5v4m0 2v.1",
  run: "m6 3 9 6-9 6V3Z",
  unknown: "M4 4h10v10H4z",
};

export function WorkflowIcon({ kind }: { kind: WorkflowNodeKind }) {
  useI18n();
  return (
    <svg
      viewBox="0 0 18 18"
      width={18}
      height={18}
      fill="none"
      stroke="currentColor"
      aria-hidden="true"
    >
      <path
        d={icons[kind]}
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function position(node: WorkflowGraphNode, scale = 1) {
  return {
    x: (PAD + node.column * (NODE_WIDTH + COLUMN_GAP)) * scale,
    y: (PAD + node.row * (NODE_HEIGHT + ROW_GAP)) * scale,
  };
}

function edgePlacement(from: WorkflowGraphNode, to: WorkflowGraphNode, edge: WorkflowGraphEdge) {
  const start = position(from);
  const end = position(to);
  const labelX = (start.x + NODE_WIDTH + end.x) / 2;
  const labelY = (start.y + end.y) / 2 + NODE_HEIGHT / 2;
  if (edge.loop) {
    return {
      d: `M${String(start.x + NODE_WIDTH / 2)} ${String(start.y + NODE_HEIGHT)} C${String(start.x + NODE_WIDTH / 2)} ${String(start.y + NODE_HEIGHT + 35)}, ${String(end.x + NODE_WIDTH / 2)} ${String(end.y + NODE_HEIGHT + 35)}, ${String(end.x + NODE_WIDTH / 2)} ${String(end.y + NODE_HEIGHT)}`,
      labelX,
      labelY: labelY + 33,
    };
  }
  const x = start.x + NODE_WIDTH;
  const portOffset = edge.bindings ? DATA_PORT_OFFSET : 0;
  const y = start.y + NODE_HEIGHT / 2 + portOffset;
  const endY = end.y + NODE_HEIGHT / 2 + portOffset;
  if (edge.bindings && to.column > from.column + 1) {
    // Keep long data links in the gaps so intermediate nodes do not cover the link.
    const laneY = end.y + NODE_HEIGHT + ROW_GAP / 2;
    const bend = COLUMN_GAP / 2;
    return {
      d: `M${String(x)} ${String(y)} C${String(x + bend / 2)} ${String(y)}, ${String(x + bend / 2)} ${String(laneY)}, ${String(x + bend)} ${String(laneY)} H${String(end.x - bend)} C${String(end.x - bend / 2)} ${String(laneY)}, ${String(end.x - bend / 2)} ${String(endY)}, ${String(end.x)} ${String(endY)}`,
      labelX,
      labelY: laneY - 3,
    };
  }
  return {
    d: `M${String(x)} ${String(y)} C${String(labelX)} ${String(y)}, ${String(labelX)} ${String(endY)}, ${String(end.x)} ${String(endY)}`,
    labelX,
    labelY: labelY + portOffset - 8,
  };
}

const MIN_ZOOM = 0.2;
const MAX_ZOOM = 2;
const ZOOM_STEP = 0.2;

function stepZoom(current: number, delta: number): number {
  const nextPct = Math.round(current * 100) + Math.round(delta * 100);
  return Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, nextPct / 100));
}

function formatListItem(item: unknown): string {
  if (typeof item === "string") {
    return item === ""
      ? t("ui.components.workflows.WorkflowGraph.texte_vide_1ad8fa")
      : t("ui.components.workflows.AutomationDataTools.p0_e45d26", { p0: item });
  }
  return JSON.stringify(item);
}

function valueLabel(value: unknown): string {
  if (typeof value === "string")
    return value === "" ? t("ui.components.workflows.WorkflowGraph.texte_vide_1ad8fa") : value;
  if (value === undefined || value === null) return "—";
  if (Array.isArray(value)) {
    if (value.length === 0)
      return t("ui.components.workflows.WorkflowGraph.liste_vide_0_element_fa209b");
    const countLabel = t("ui.components.workflows.WorkflowGraph.p0_element_p1_2077a8", {
      p0: String(value.length),
      p1: value.length > 1 ? "s" : "",
    });
    return t("ui.components.workflows.WorkflowGraph.liste_p0_p1_405227", {
      p0: countLabel,
      p1: value.map(formatListItem).join(" · "),
    });
  }
  return JSON.stringify(value);
}

// Les entrées de tâche et les objets à l’intérieur d’un littéral sont des données.
function inputBindingLabel(value: unknown): string {
  const binding = asOptionalRecord(value);
  if (binding?.source === "literal") return valueLabel(binding.value);
  if (binding?.source === "path" && typeof binding.path === "string") {
    switch (binding.path.split("/", 2)[1]) {
      case "input":
        return "Données fournies au lancement";
      case "items":
        return "Données de l’itération";
      case "facts":
        return "Faits de l’exécution";
      case "results":
        return "Résultat d’une étape précédente";
    }
  }
  return valueLabel(value);
}

function observedValueLabel(value: unknown): string {
  return typeof value === "string" ? value : JSON.stringify(value);
}

function NodeValues({
  title,
  values,
  formatValue = valueLabel,
}: {
  title?: string;
  values: Record<string, unknown>;
  formatValue?: (value: unknown) => string;
}) {
  useI18n();
  const entries = Object.entries(values);
  return (
    <div>
      {title ? <h5>{title}</h5> : null}
      {entries.length === 0 ? (
        <p className="space-muted">
          {t("ui.components.workflows.WorkflowGraph.aucune_information_disponibl_33553c")}
        </p>
      ) : (
        <dl className="workflow-graph-values">
          {entries.map(([key, value]) => (
            <div key={key}>
              <dt>{key}</dt>
              <dd>{formatValue(value)}</dd>
            </div>
          ))}
        </dl>
      )}
    </div>
  );
}

function nodeActivity(node: WorkflowGraphNode) {
  const technical = node.technical;
  const attempts =
    node.observation && Array.isArray(technical?.instances)
      ? decodeRecordList(technical.instances)
      : [];
  const actions =
    node.observation && Array.isArray(technical?.actions)
      ? decodeRecordList(technical.actions)
      : node.kind === "action" && typeof technical?.action_id === "string"
        ? [technical]
        : [];
  return { attempts, actions };
}

function durationLabel(observation: Record<string, unknown> | undefined): string | undefined {
  const milliseconds = observation?.duration_ms;
  return typeof milliseconds === "number" && Number.isSafeInteger(milliseconds) && milliseconds >= 0
    ? `${String(milliseconds)} ms`
    : undefined;
}

function attemptLabel(attempt: Record<string, unknown>): string {
  const number = readOptionalNumber(attempt, "step_attempt");
  return number === null ? "Tentative" : `Tentative ${String(number)}`;
}

function activitySummary({ attempts, actions }: ReturnType<typeof nodeActivity>) {
  if (attempts.length > 1) return `${String(attempts.length)} tentatives`;
  const attempt = attempts[0];
  if (attempt) return [attemptLabel(attempt), durationLabel(attempt)].filter(Boolean).join(" · ");
  if (actions.length > 1) return `${String(actions.length)} actions`;
  return durationLabel(actions[0]);
}

function ObservedActionOutputs({
  action,
  node,
}: {
  action: Record<string, unknown>;
  node: WorkflowGraphNode;
}) {
  useI18n();
  const definitionId = node.technical?.id;
  if (
    node.kind !== "action" ||
    typeof definitionId !== "string" ||
    action.definition_node_id !== definitionId ||
    action.state !== "observed_success"
  ) {
    return null;
  }
  const outputs = asOptionalRecord(action.outputs);
  if (!outputs || Object.keys(outputs).length === 0) {
    return (
      <p className="space-muted">
        {t("ui.components.workflows.WorkflowGraph.aucune_sortie_disponible_dan_42b806")}
      </p>
    );
  }
  return (
    <details className="q20-tech-details">
      <summary data-testid="workflow-graph-disclosure-sorties-observees">
        {t("ui.components.workflows.WorkflowGraph.sorties_observees_b8f73a")}
      </summary>
      <NodeValues values={outputs} formatValue={observedValueLabel} />
    </details>
  );
}

const FAILURE_CODE_LABELS = createLocalizedMap<string>([
  ["SOURCE_INCOMPLETE", "ui.components.workflows.WorkflowGraph.source_incomplete_d0aaa1"],
  ["DONE_NOT_MET", "ui.components.workflows.WorkflowGraph.condition_de_succes_non_sati_4b209a"],
  ["BUDGET_EXCEEDED", "ui.components.workflows.WorkflowGraph.budget_epuise_4b5947"],
  ["APPROVAL_DENIED", "ui.components.workflows.WorkflowGraph.approbation_refusee_6ae239"],
  ["APPROVAL_TIMEOUT", "ui.components.workflows.WorkflowGraph.delai_d_approbation_depasse_1747f9"],
  ["STEP_TIMEOUT", "ui.components.workflows.WorkflowGraph.delai_d_execution_depasse_6b2301"],
  ["TIMEOUT", "ui.components.workflows.WorkflowGraph.delai_d_execution_depasse_6b2301"],
  ["ACTION_FAILED", "ui.components.workflows.WorkflowGraph.echec_de_l_action_33ae19"],
  ["POLICY_DENIED", "ui.components.workflows.WorkflowGraph.bloque_par_la_politique_de_s_bd5fa9"],
  [
    "CONTRACT_VIOLATION",
    "ui.components.workflows.WorkflowGraph.violation_du_contrat_de_sort_39dfc0",
  ],
  ["OUTCOME_UNKNOWN", "ui.components.workflows.WorkflowGraph.issue_inconnue_reconciliatio_6a123a"],
  ["CANCELLED", "ui.components.TimelinePanel.execution_annulee_4e9d0d"],
  ["VALIDATION_FAILED", "ui.components.workflows.WorkflowGraph.validation_echouee_250442"],
]);

const ACTION_TYPE_LABELS = createLocalizedMap<string>([
  ["write_report", "ui.components.workflows.WorkflowGraph.ecriture_du_rapport_9d8b8f"],
  ["read_file", "ui.components.workflows.WorkflowGraph.lecture_de_fichier_76f5c0"],
  ["write_file", "ui.components.workflows.WorkflowGraph.ecriture_de_fichier_ed9562"],
  ["csv_reconcile", "ui.components.workflows.WorkflowGraph.rapprochement_csv_3f50d1"],
  ["reconcile_csv", "ui.components.workflows.WorkflowGraph.rapprochement_csv_3f50d1"],
  ["csv_import", "ui.components.workflows.WorkflowGraph.import_de_donnees_csv_6866df"],
  ["import_csv", "ui.components.workflows.WorkflowGraph.import_de_donnees_csv_6866df"],
  ["csv_validate", "ui.components.workflows.WorkflowGraph.validation_des_donnees_csv_bbff2c"],
  ["validate_csv", "ui.components.workflows.WorkflowGraph.validation_des_donnees_csv_bbff2c"],
  ["http_request", "ui.components.workflows.WorkflowGraph.requete_http_277fc0"],
  ["shell_command", "ui.components.workflows.WorkflowGraph.commande_locale_ddda9b"],
  ["browser_action", "ui.components.workflows.WorkflowGraph.action_navigateur_0c6b01"],
  ["model_call", "ui.components.workflows.WorkflowGraph.appel_modele_borne_4cd452"],
  ["llm_call", "ui.components.workflows.WorkflowGraph.appel_modele_borne_4cd452"],
]);

function formatFailureCodeLabel(code: string): string {
  const normalized = code.trim().toUpperCase();
  return (
    FAILURE_CODE_LABELS.get(normalized) ??
    t("ui.components.workflows.WorkflowGraph.motif_technique_non_repertor_e59d2a")
  );
}

function formatActionTypeLabel(actionType: string): string {
  const normalized = actionType.trim().toLowerCase();
  return (
    ACTION_TYPE_LABELS.get(normalized) ??
    t("ui.components.workflows.WorkflowGraph.action_technique_non_reperto_9cb570")
  );
}

function ObservedActivity({ node }: { node: WorkflowGraphNode }) {
  useI18n();
  const terminal = asOptionalRecord(node.technical?.terminal_observation);
  const terminalState = terminal ? readOptionalString(terminal, "state") : null;
  const terminalMessage = terminal ? readOptionalString(terminal, "message") : null;
  const { attempts, actions } = nodeActivity(node);
  return (
    <>
      {node.observation ? (
        <NodeValues
          title={t("ui.components.workflows.WorkflowGraph.activite_observee_0c5ffc")}
          values={{
            Instances: node.observation.instances,
            Traitements: node.observation.workers,
            Actions: node.observation.actions,
          }}
        />
      ) : null}
      {node.progress ? (
        <NodeValues
          title={t("ui.components.workflows.WorkflowGraph.avancement_observe_1d17a7")}
          values={node.progress}
        />
      ) : null}
      {attempts.length ? (
        <div className="workflow-graph-activity">
          <h5>{t("ui.components.workflows.WorkflowGraph.tentatives_observees_44a373")}</h5>
          <ul aria-label={t("ui.components.workflows.WorkflowGraph.tentatives_observees_44a373")}>
            {attempts.map((attempt) => {
              const iteration = Array.isArray(attempt.iteration_vector)
                ? attempt.iteration_vector.join(".")
                : "";
              const failure = readOptionalString(attempt, "failure_code");
              const state = readOptionalString(attempt, "state");
              return (
                <li key={readString(attempt, "step_id")} className="workflow-graph-attempt">
                  <strong>
                    {attemptLabel(attempt)}
                    {iteration
                      ? t("ui.components.workflows.WorkflowGraph.iteration_p0_1611e4", {
                          p0: iteration,
                        })
                      : null}
                  </strong>
                  <span>
                    {state ? (
                      <>
                        <span className="workflow-graph-node-state" data-state={state}>
                          {workflowStateLabel(state)}
                        </span>
                        {" · "}
                      </>
                    ) : null}
                    {durationLabel(attempt) ??
                      t("ui.components.workflows.WorkflowGraph.duree_non_observee_b4bd3f")}
                  </span>
                  {attempt.approval_required === true ? (
                    <span className="workflow-graph-approval">
                      {workflowStateLabel("approval_required")}
                    </span>
                  ) : null}
                  {failure ? (
                    <span className="workflow-graph-failure-reason">
                      {formatFailureCodeLabel(failure)} (
                      <code
                        title={t("ui.components.workflows.WorkflowGraph.code_technique_770d25")}
                      >
                        {failure}
                      </code>
                      )
                    </span>
                  ) : null}
                </li>
              );
            })}
          </ul>
        </div>
      ) : null}
      {actions.length ? (
        <div className="workflow-graph-activity">
          <h5>{t("ui.components.workflows.WorkflowGraph.actions_enregistrees_70279a")}</h5>
          <ul>
            {actions.map((action) => {
              const actionType = readString(action, "action_type");
              return (
                <li key={readString(action, "action_id")}>
                  {formatActionTypeLabel(actionType)}{" "}
                  <code
                    title={t(
                      "ui.components.workflows.WorkflowGraph.type_d_action_technique_86e4b4",
                    )}
                  >
                    {actionType}
                  </code>{" "}
                  · {workflowStateLabel(readString(action, "state"))} ·{" "}
                  {durationLabel(action) ??
                    t("ui.components.workflows.WorkflowGraph.duree_non_observee_b4bd3f")}
                  <ObservedActionOutputs action={action} node={node} />
                </li>
              );
            })}
          </ul>
        </div>
      ) : null}
      {terminal && terminalState ? (
        <div role={terminalState === "failed" ? "note" : undefined}>
          <h5>{t("ui.components.workflows.WorkflowGraph.issue_observee_2a42bb")}</h5>
          <p className="workflow-graph-node-state" data-state={terminalState}>
            {workflowStateLabel(terminalState)}
          </p>
          {terminalMessage ? <p>{terminalMessage}</p> : null}
          {typeof terminal.code === "string" && terminal.code.trim().length > 0 ? (
            <p className="workflow-graph-terminal-code">
              {formatFailureCodeLabel(terminal.code)} (
              <code title={t("ui.components.workflows.WorkflowGraph.code_technique_770d25")}>
                {terminal.code}
              </code>
              )
            </p>
          ) : null}
        </div>
      ) : null}
    </>
  );
}

function GraphLinkLabel({
  label,
  x,
  y,
  readable,
  renderedFontSize,
}: {
  label: string;
  x: number;
  y: number;
  readable: boolean;
  renderedFontSize: number;
}) {
  useI18n();
  const text = useRef<SVGTextElement>(null);
  const [bounds, setBounds] = useState<{
    x: number;
    y: number;
    width: number;
    height: number;
  } | null>(null);
  useLayoutEffect(() => {
    const node = text.current;
    if (!node || typeof node.getBBox !== "function") return;
    const box = node.getBBox();
    if (
      [box.x, box.y, box.width, box.height].every(Number.isFinite) &&
      box.width > 0 &&
      box.height > 0
    )
      setBounds({ x: box.x, y: box.y, width: box.width, height: box.height });
  }, [label, x, y, readable]);
  return (
    <g
      className="workflow-graph-link-label-group"
      style={{ display: readable ? "inline" : "none" }}
      data-readable={readable}
      data-rendered-font-size={renderedFontSize}
    >
      {bounds ? (
        <rect
          className="workflow-graph-link-label-background"
          aria-hidden="true"
          rx={4}
          x={bounds.x - 3}
          y={bounds.y - 3}
          width={bounds.width + 6}
          height={bounds.height + 6}
        />
      ) : null}
      <text className="workflow-graph-link-label" ref={text} x={x} y={y} textAnchor="middle">
        {label}
      </text>
    </g>
  );
}

type Selection = { kind: "node"; id: string } | { kind: "edge"; edge: WorkflowGraphEdge };

const ACTIVE_NODE_STATES = new Set([
  "running",
  "dispatching",
  "dispatched",
  "in_flight",
  "queued",
  "ready",
  "waiting_evidence",
  "awaiting_observation",
  "approval_required",
  "awaiting_approval",
  "approval_pending",
  "awaiting_decision",
]);

const DONE_NODE_STATES = new Set(["succeeded", "completed", "observed_success"]);
const FAILED_NODE_STATES = new Set(["failed", "observed_failure", "outcome_unknown", "revoked"]);

function resolveEdgeRuntimeState(
  from: WorkflowGraphNode,
  to: WorkflowGraphNode,
): "active" | "done" | "failed" | "idle" {
  const toState = to.state ?? "";
  const fromState = from.state ?? "";
  if (FAILED_NODE_STATES.has(toState)) return "failed";
  if (ACTIVE_NODE_STATES.has(toState)) return "active";
  if (
    DONE_NODE_STATES.has(toState) &&
    (from.kind === "input" || from.kind === "run" || DONE_NODE_STATES.has(fromState))
  ) {
    return "done";
  }
  return "idle";
}

function isActiveWorkflowNode(node: WorkflowGraphNode): boolean {
  return (
    node.kind !== "input" &&
    node.kind !== "output" &&
    (ACTIVE_NODE_STATES.has(node.state ?? "") ||
      nodeActivity(node).attempts.some((attempt) => attempt.state === "running"))
  );
}

function resolveFitAnchorActiveNode(
  nodes: readonly WorkflowGraphNode[],
): WorkflowGraphNode | undefined {
  return (
    nodes.find(isActiveWorkflowNode) ??
    nodes.find(
      (node) =>
        node.kind !== "input" &&
        node.kind !== "output" &&
        (node.state === "blocked" || node.state === "outcome_unknown"),
    )
  );
}

export function WorkflowGraph({
  graph,
  title,
  description,
  actionsForNode,
  toolbarActions,
  onSelectNode,
  selectedNodeId,
  onSelectionChange,
}: {
  graph: WorkflowGraphData;
  title: string;
  description?: string;
  actionsForNode?: (node: WorkflowGraphNode) => ReactNode;
  toolbarActions?: ReactNode;
  onSelectNode?: (node: WorkflowGraphNode) => void;
  selectedNodeId?: string | null;
  onSelectionChange?: (id: string | null) => void;
}) {
  useI18n();
  const id = useId();
  const marker = `${id}-arrow`;
  const section = useRef<HTMLElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const inspector = useRef<HTMLElement>(null);
  const textMeter = useRef<HTMLSpanElement>(null);
  const [textScale, setTextScale] = useState(1);
  const origin = useRef<HTMLElement | SVGElement | null>(null);
  const drag = useRef<{ id: number; x: number; y: number; left: number; top: number } | null>(null);
  const [zoom, setZoom] = useState(1);
  const [hintEdge, setHintEdge] = useState<WorkflowGraphEdge | null>(null);
  const renderedLabelSize = 12 * textScale * zoom;
  const labelsReadable = renderedLabelSize >= 10.8 - 0.0001;
  const [fitLimit, setFitLimit] = useState<string | null>(null);
  const [fitAnchor, setFitAnchor] = useState<{ left: number; top: number } | null>(null);
  const [followActive, setFollowActive] = useState(true);
  const lastFollowedNodeId = useRef<string | null>(null);
  const [selection, setSelection] = useState<Selection | null>(null);
  const byId = new Map(graph.nodes.map((node) => [node.id, node]));
  const liveActiveNode = graph.nodes.find(isActiveWorkflowNode);
  const zoomPercentText = t("units.percent", {
    value: getNumberFormatter("wf-zoom", { maximumFractionDigits: 2 }).format(zoom * 100),
  });
  const lowZoomHitExpand = NODE_HEIGHT * textScale * zoom < 24;
  const linkTargetStrokeWidth = Math.max(14, Math.ceil(24 / zoom));
  const hasRuntimeStates = graph.nodes.some(
    (node) => node.kind !== "input" && node.kind !== "output" && Boolean(node.state),
  );
  const selectedId =
    selectedNodeId !== undefined
      ? selectedNodeId
      : selection?.kind === "node"
        ? selection.id
        : null;
  const edgeSelection = selection?.kind === "edge" ? selection.edge : undefined;
  const selectedEdge = edgeSelection
    ? graph.edges.find(
        (edge) =>
          edge.from === edgeSelection.from &&
          edge.to === edgeSelection.to &&
          edge.label === edgeSelection.label,
      )
    : undefined;
  const selectedNode = selectedId && !selectedEdge ? byId.get(selectedId) : undefined;
  const inspectorOpen = Boolean(selectedEdge || (!onSelectNode && selectedNode));
  useEffect(() => {
    const meter = textMeter.current;
    if (!meter) return;
    const measure = () => {
      const size = meter.getBoundingClientRect().height;
      if (size > 0) setTextScale(size / 16);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(meter);
    return () => {
      observer.disconnect();
    };
  }, []);

  useLayoutEffect(() => {
    const surface = scroller.current;
    if (!surface || !fitAnchor) return;
    surface.scrollLeft = fitAnchor.left;
    surface.scrollTop = fitAnchor.top;
  }, [fitAnchor]);

  useEffect(() => {
    if (!followActive) {
      lastFollowedNodeId.current = null;
      return;
    }
    const surface = scroller.current;
    if (!surface || !liveActiveNode || drag.current) return;
    if (lastFollowedNodeId.current === liveActiveNode.id) return;
    lastFollowedNodeId.current = liveActiveNode.id;
    const pt = position(liveActiveNode, textScale);
    const targetLeft = Math.max(
      0,
      pt.x * zoom - Math.max(0, (surface.clientWidth - NODE_WIDTH * textScale * zoom) / 2),
    );
    const targetTop = Math.max(
      0,
      pt.y * zoom - Math.max(0, (surface.clientHeight - NODE_HEIGHT * textScale * zoom) / 2),
    );
    const reduced =
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (typeof surface.scrollTo === "function") {
      surface.scrollTo({
        left: targetLeft,
        top: targetTop,
        behavior: reduced ? "auto" : "smooth",
      });
    } else {
      surface.scrollLeft = targetLeft;
      surface.scrollTop = targetTop;
    }
  }, [followActive, liveActiveNode, textScale, zoom]);

  useEffect(() => {
    const graphRegion = section.current;
    if (!inspectorOpen || !graphRegion) return;
    inspector.current?.focus({ preventScroll: true });
    const handleEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      event.stopPropagation();
      setSelection(null);
      onSelectionChange?.(null);
      origin.current?.focus();
    };
    graphRegion.addEventListener("keydown", handleEscape);
    return () => {
      graphRegion.removeEventListener("keydown", handleEscape);
    };
  }, [inspectorOpen, onSelectionChange, selection]);
  const maxColumn = graph.nodes.reduce((maximum, node) => Math.max(node.column, maximum), 0);
  const maxRow = graph.nodes.reduce((maximum, node) => Math.max(node.row, maximum), 0);
  const width = (PAD * 2 + NODE_WIDTH + maxColumn * (NODE_WIDTH + COLUMN_GAP)) * textScale;
  const height =
    (PAD * 2 +
      NODE_HEIGHT +
      maxRow * (NODE_HEIGHT + ROW_GAP) +
      (graph.edges.some((edge) => edge.loop) ? 45 : 0)) *
    textScale;

  function closeInspector() {
    setSelection(null);
    onSelectionChange?.(null);
    origin.current?.focus();
  }

  function selectNode(node: WorkflowGraphNode, target: HTMLElement) {
    origin.current = target;
    setSelection({ kind: "node", id: node.id });
    onSelectionChange?.(node.id);
    onSelectNode?.(node);
  }

  function selectEdge(edge: WorkflowGraphEdge, target: SVGElement) {
    origin.current = target;
    onSelectionChange?.(null);
    setSelection({ kind: "edge", edge });
  }

  function focusNeighbour(node: WorkflowGraphNode, key: string) {
    const direction = {
      ArrowRight: [1, 0],
      ArrowLeft: [-1, 0],
      ArrowDown: [0, 1],
      ArrowUp: [0, -1],
    }[key];
    if (!direction) return false;
    const [dx = 0, dy = 0] = direction;
    const candidates = graph.nodes.filter((other) =>
      dx ? (other.column - node.column) * dx > 0 : (other.row - node.row) * dy > 0,
    );
    candidates.sort((a, b) => {
      const distance = (other: WorkflowGraphNode) =>
        Math.abs(other.column - node.column) * (dx ? 1 : 3) +
        Math.abs(other.row - node.row) * (dy ? 1 : 3);
      return distance(a) - distance(b);
    });
    const target = candidates[0];
    const button = Array.from(
      section.current?.querySelectorAll<HTMLButtonElement>("[data-workflow-node]") ?? [],
    ).find((element) => element.dataset.workflowNode === target?.id);
    button?.focus({ preventScroll: true });
    button?.scrollIntoView({ block: "nearest", inline: "nearest" });
    return true;
  }

  function moveCanvas(event: PointerEvent<HTMLDivElement>) {
    const active = drag.current;
    if (active?.id !== event.pointerId) return;
    event.currentTarget.scrollLeft = active.left + active.x - event.clientX;
    event.currentTarget.scrollTop = active.top + active.y - event.clientY;
  }

  function endPan(event: PointerEvent<HTMLDivElement>, releaseCapture: boolean) {
    if (drag.current?.id !== event.pointerId) return;
    drag.current = null;
    if (!releaseCapture) return;
    const surface = event.currentTarget as Partial<
      Pick<HTMLDivElement, "hasPointerCapture" | "releasePointerCapture">
    >;
    if (surface.hasPointerCapture?.(event.pointerId)) {
      surface.releasePointerCapture?.(event.pointerId);
    }
  }

  function beginPan(event: PointerEvent<HTMLDivElement>) {
    const target = event.target;
    if (
      event.pointerType !== "mouse" ||
      event.button !== 0 ||
      !(target instanceof Element) ||
      target.closest("button, [role=button]")
    )
      return;
    const surface = event.currentTarget;
    surface.setPointerCapture(event.pointerId);
    drag.current = {
      id: event.pointerId,
      x: event.clientX,
      y: event.clientY,
      left: surface.scrollLeft,
      top: surface.scrollTop,
    };
  }

  return (
    <section className="workflow-graph" aria-labelledby={`${id}-title`} ref={section}>
      <span ref={textMeter} className="workflow-graph-text-meter" aria-hidden="true" />
      <div className="workflow-graph-header">
        <div>
          <h3 id={`${id}-title`}>{title}</h3>
          {description ? <p className="space-muted">{description}</p> : null}
        </div>
        {toolbarActions ? (
          <div className="workflow-graph-header-actions">{toolbarActions}</div>
        ) : null}
      </div>
      <p className="workflow-graph-legend">
        {t("ui.components.workflows.WorkflowGraph.fleches_pour_parcourir_entre_6aa2c9")}{" "}
      </p>
      {!labelsReadable ? (
        <p id={`${id}-edge-label-help`} className="workflow-graph-label-help">
          {t("ui.components.workflows.WorkflowGraph.les_libelles_des_liaisons_re_7eee94")}{" "}
        </p>
      ) : null}
      <div className="workflow-graph-edge-hint-slot">
        {hintEdge ? (
          <p id={`${id}-edge-hint`} className="workflow-graph-edge-hint" role="tooltip">
            {hintEdge.label} ·{" "}
            {hintEdge.bindings
              ? t("ui.components.workflows.WorkflowGraph.liaison_de_donnees_entree_po_c6eac3")
              : t("ui.components.workflows.WorkflowGraph.liaison_de_parcours_entree_p_f8d593")}
          </p>
        ) : null}
      </div>
      {fitLimit ? (
        <p
          className="space-muted"
          role="status"
          data-testid="workflow-graph-alert-vue-partielle-a-20-centree-s"
        >
          {t("ui.components.workflows.WorkflowGraph.vue_partielle_a_20_centree_s_70f9c7")}{" "}
          {fitLimit}
          {t("ui.components.workflows.WorkflowGraph.le_graphe_est_trop_etendu_po_b50dcf")}{" "}
        </p>
      ) : null}
      {graph.truncated ? (
        <p className="space-muted">
          {t("ui.components.workflows.WorkflowGraph.une_partie_du_graphe_est_mas_7a06ea")}{" "}
        </p>
      ) : null}
      <div className="workflow-graph-layout" data-inspecting={inspectorOpen}>
        <div className="workflow-graph-stage">
          {/* The scrollable canvas implements arrow-key and pointer panning. */}
          {/* eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions */}
          <div
            className="workflow-graph-canvas"
            ref={scroller}
            // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- La surface défilable se parcourt avec les flèches.
            tabIndex={0}
            role="group"
            aria-label={t(
              "ui.components.workflows.WorkflowGraph.surface_du_graphe_defilement_be72d7",
            )}
            onKeyDown={(event) => {
              if (event.target !== event.currentTarget) return;
              const offset = {
                ArrowLeft: [-80, 0],
                ArrowRight: [80, 0],
                ArrowUp: [0, -80],
                ArrowDown: [0, 80],
              }[event.key];
              if (!offset) return;
              event.preventDefault();
              event.currentTarget.scrollLeft += offset[0] ?? 0;
              event.currentTarget.scrollTop += offset[1] ?? 0;
            }}
            onPointerUp={(event) => {
              endPan(event, true);
            }}
            onPointerCancel={(event) => {
              endPan(event, true);
            }}
            onPointerDown={beginPan}
            onPointerMove={moveCanvas}
            onLostPointerCapture={(event) => {
              endPan(event, false);
            }}
          >
            <div
              className="workflow-graph-zoom"
              style={{ width: width * zoom, height: height * zoom }}
            >
              <div
                className="workflow-graph-plane"
                style={
                  {
                    width,
                    height,
                    transform: `scale(${String(zoom)})`,
                    "--graph-zoom": String(zoom),
                    "--wf-zoom": String(zoom),
                  } as CSSProperties
                }
              >
                <svg
                  className="workflow-graph-edges"
                  width={width}
                  height={height}
                  aria-label={t(
                    "ui.components.workflows.WorkflowGraph.liaisons_du_workflow_e712d7",
                  )}
                >
                  <defs>
                    <marker
                      id={marker}
                      viewBox="0 0 8 8"
                      refX={7}
                      refY={4}
                      markerWidth={6}
                      markerHeight={6}
                      orient="auto-start-reverse"
                    >
                      <path d="M0 0L8 4L0 8Z" fill="currentColor" />
                    </marker>
                  </defs>
                  <g transform={`scale(${String(textScale)})`}>
                    {graph.edges.map((edge) => {
                      const from = byId.get(edge.from);
                      const to = byId.get(edge.to);
                      if (!from || !to) return null;
                      const { d, labelX, labelY } = edgePlacement(from, to, edge);
                      const open = selectedEdge === edge;
                      const edgeState = resolveEdgeRuntimeState(from, to);
                      const describedByIds = [
                        hintEdge === edge ? `${id}-edge-hint` : null,
                        !labelsReadable ? `${id}-edge-label-help` : null,
                      ].filter((value): value is string => value !== null);
                      return (
                        <g
                          key={`${edge.from}>${edge.to}:${edge.label}`}
                          className="workflow-graph-link"
                          role="button"
                          data-edge-kind={edge.bindings ? "data" : "control"}
                          data-edge-state={edgeState}
                          tabIndex={0}
                          aria-label={`${from.label} → ${to.label} · ${edge.label}`}
                          aria-pressed={open}
                          aria-describedby={
                            describedByIds.length > 0 ? describedByIds.join(" ") : undefined
                          }
                          onMouseEnter={() => {
                            setHintEdge(edge);
                          }}
                          onMouseLeave={(event) => {
                            if (document.activeElement !== event.currentTarget) setHintEdge(null);
                          }}
                          onFocus={() => {
                            setHintEdge(edge);
                          }}
                          onBlur={() => {
                            setHintEdge(null);
                          }}
                          onClick={(event) => {
                            selectEdge(edge, event.currentTarget);
                          }}
                          onKeyDown={(event) => {
                            if (event.key !== "Enter" && event.key !== " ") return;
                            event.preventDefault();
                            selectEdge(edge, event.currentTarget);
                          }}
                          data-testid="workflow-graph-btn-from-label-to-label-edge-lab"
                        >
                          <path
                            className="workflow-graph-link-line"
                            d={d}
                            strokeDasharray={edge.bindings ? "3 3" : edge.loop ? "5 4" : undefined}
                            markerEnd={`url(#${marker})`}
                          />
                          <path
                            className="workflow-graph-link-target"
                            d={d}
                            strokeWidth={linkTargetStrokeWidth}
                          />
                          <GraphLinkLabel
                            label={edge.label}
                            readable={labelsReadable}
                            renderedFontSize={renderedLabelSize}
                            x={labelX}
                            y={labelY}
                          />
                        </g>
                      );
                    })}
                  </g>
                </svg>
                {graph.nodes.map((node) => {
                  const { x, y } = position(node, textScale);
                  const activity = nodeActivity(node);
                  const approvalRequired =
                    activity.attempts.some((attempt) => attempt.approval_required === true) ||
                    activity.actions.some((action) => action.state === "approval_required");
                  const showApproval = approvalRequired && node.state !== "approval_required";
                  const isActive =
                    node.kind !== "input" &&
                    node.kind !== "output" &&
                    (ACTIVE_NODE_STATES.has(node.state ?? "") ||
                      activity.attempts.some((attempt) => attempt.state === "running"));
                  const summary = showApproval
                    ? workflowStateLabel("approval_required")
                    : activitySummary(activity);
                  const summaryId = summary ? `${id}-activity-${node.id}` : undefined;
                  return (
                    <button
                      key={node.id}
                      className="workflow-graph-node"
                      data-workflow-node={node.id}
                      data-kind={node.kind}
                      data-state={node.state}
                      data-low-zoom={lowZoomHitExpand || undefined}
                      data-approval={
                        approvalRequired || node.state === "approval_required" || undefined
                      }
                      data-active={isActive || undefined}
                      type="button"
                      aria-label={`${node.label} · ${workflowNodeKinds[node.kind]}${node.state ? ` · ${workflowStateLabel(node.state)}` : ""}`}
                      aria-describedby={summaryId}
                      aria-pressed={selectedNode?.id === node.id}
                      style={{
                        left: x,
                        top: y,
                        width: NODE_WIDTH * textScale,
                        height: NODE_HEIGHT * textScale,
                      }}
                      onClick={(event) => {
                        selectNode(node, event.currentTarget);
                      }}
                      onKeyDown={(event) => {
                        if (focusNeighbour(node, event.key)) event.preventDefault();
                      }}
                      data-testid="workflow-graph-btn-node-label-workflow-node-kin"
                    >
                      <span className="workflow-graph-node-icon" data-kind={node.kind}>
                        <WorkflowIcon kind={node.kind} />
                      </span>
                      <span className="workflow-graph-node-label">
                        <strong>{node.label}</strong>
                        <span className="workflow-graph-node-state" data-state={node.state}>
                          {node.state
                            ? workflowStateLabel(node.state)
                            : workflowNodeKinds[node.kind]}
                        </span>
                        {summaryId ? (
                          <span
                            id={summaryId}
                            className={
                              showApproval
                                ? "workflow-graph-observation workflow-graph-approval"
                                : "workflow-graph-observation"
                            }
                          >
                            {summary}
                          </span>
                        ) : null}
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>
          </div>
          <div
            className="workflow-graph-toolbar"
            role="group"
            aria-label={`Zoom du graphe (${zoomPercentText})`}
          >
            <Button
              className="control-button"
              isDisabled={zoom <= MIN_ZOOM + 1e-6}
              aria-label={t("ui.components.workflows.WorkflowGraph.reduire_le_graphe_b75be6")}
              onPress={() => {
                setFitLimit(null);
                setZoom((level) => stepZoom(level, -ZOOM_STEP));
              }}
              data-testid="workflow-graph-btn-item-l1058"
            >
              −
            </Button>
            <Button
              className="control-button"
              aria-label={t(
                "ui.components.workflows.WorkflowGraph.p0_reinitialiser_la_vue_du_g_c94920",
                { p0: zoomPercentText },
              )}
              onPress={() => {
                setFitLimit(null);
                setZoom(1);
                if (scroller.current) {
                  scroller.current.scrollLeft = 0;
                  scroller.current.scrollTop = 0;
                }
              }}
              data-testid="workflow-graph-btn-p0-reinitialiser-la-vue-du-g"
            >
              {zoomPercentText}
            </Button>
            <Button
              className="control-button"
              isDisabled={zoom >= MAX_ZOOM - 1e-6}
              aria-label={t("ui.components.workflows.WorkflowGraph.agrandir_le_graphe_347be5")}
              onPress={() => {
                setFitLimit(null);
                setZoom((level) => stepZoom(level, ZOOM_STEP));
              }}
              data-testid="workflow-graph-btn-item-l1086"
            >
              +
            </Button>
            <Button
              className="control-button"
              onPress={() => {
                const surface = scroller.current;
                if (!surface) return;
                const padBottom =
                  Number.parseFloat(window.getComputedStyle(surface).paddingBottom) || 0;
                const usableHeight = Math.max(1, surface.clientHeight - padBottom);
                const requested = Math.min(
                  1,
                  (surface.clientWidth - 8) / width,
                  (usableHeight - 8) / height,
                );
                const fitted = Math.max(MIN_ZOOM, requested);
                const active = resolveFitAnchorActiveNode(graph.nodes);
                const anchor = selectedNode ?? active ?? graph.nodes[0];
                const limited = requested < MIN_ZOOM && anchor !== undefined;
                setFitLimit(limited ? anchor.label : null);
                setZoom(fitted);
                const point = anchor ? position(anchor, textScale) : { x: 0, y: 0 };
                setFitAnchor({
                  left: limited
                    ? Math.max(
                        0,
                        point.x * fitted -
                          Math.max(0, (surface.clientWidth - NODE_WIDTH * textScale * fitted) / 2),
                      )
                    : 0,
                  top: limited
                    ? Math.max(
                        0,
                        point.y * fitted -
                          Math.max(0, (usableHeight - NODE_HEIGHT * textScale * fitted) / 2),
                      )
                    : 0,
                });
              }}
              data-testid="workflow-graph-btn-ajuster-a-la-vue"
            >
              {t("ui.components.workflows.WorkflowGraph.ajuster_a_la_vue_7612be")}{" "}
            </Button>
            {hasRuntimeStates ? (
              <Button
                className="control-button"
                data-testid="workflow-graph-follow-toggle"
                onPress={() => {
                  setFollowActive((prev) => !prev);
                }}
              >
                {followActive
                  ? t("ui.components.workflows.WorkflowGraph.figer_la_vue")
                  : t("ui.components.workflows.WorkflowGraph.suivre_l_etape_active_7f15dd")}
              </Button>
            ) : null}
          </div>
        </div>
        {inspectorOpen ? (
          <aside
            className="workflow-graph-inspector"
            aria-label={t("ui.components.workflows.WorkflowGraph.detail_du_graphe_82169e")}
            tabIndex={-1}
            ref={inspector}
            data-testid="workflow-graph-inspector"
          >
            <div className="workflow-graph-inspector-head">
              <div>
                <span className="space-muted">
                  {selectedNode ? workflowNodeKinds[selectedNode.kind] : "Liaison"}
                </span>
                <h4>{selectedNode?.label ?? selectedEdge?.label}</h4>
              </div>
              <Button
                className="control-button"
                aria-label={t(
                  "ui.components.workflows.WorkflowGraph.fermer_le_detail_du_graphe_1151a2",
                )}
                onPress={closeInspector}
                data-testid="workflow-graph-btn-close"
              >
                {t("shell.close")}{" "}
              </Button>
            </div>
            {selectedNode ? (
              <>
                {selectedNode.state ? (
                  <span className="workflow-graph-node-state" data-state={selectedNode.state}>
                    {workflowStateLabel(selectedNode.state)}
                  </span>
                ) : null}
                <ObservedActivity node={selectedNode} />
                <NodeValues
                  title={
                    graph.fromDefinition
                      ? t("ui.components.workflows.WorkflowGraph.entrees_declarees_696b53")
                      : t("ui.components.workflows.WorkflowGraph.entrees_f41ca4")
                  }
                  values={selectedNode.inputs ?? {}}
                  formatValue={
                    selectedNode.kind === "action" || selectedNode.kind === "loop"
                      ? inputBindingLabel
                      : valueLabel
                  }
                />
                <NodeValues
                  title={
                    graph.fromDefinition
                      ? t("ui.components.workflows.WorkflowGraph.sorties_declarees_43aebd")
                      : "Sorties"
                  }
                  values={selectedNode.outputs ?? {}}
                />
                {actionsForNode?.(selectedNode)}
                {selectedNode.technical ? (
                  <details className="q20-tech-details">
                    <summary data-testid="workflow-graph-disclosure-technical-details">
                      {t("topbar.technicalDetails")}
                    </summary>
                    <StructuredDataView
                      compact
                      fields={[
                        {
                          label: "Propriétés techniques",
                          value: String(Object.keys(selectedNode.technical).length),
                        },
                      ]}
                      data={selectedNode.technical}
                    />
                  </details>
                ) : null}
              </>
            ) : selectedEdge ? (
              <>
                <NodeValues
                  title={
                    selectedEdge.bindings
                      ? t("ui.components.workflows.WorkflowGraph.liaison_declaree_701565")
                      : t("ui.components.workflows.WorkflowGraph.parcours_declare_d01ff1")
                  }
                  values={{
                    Départ: byId.get(selectedEdge.from)?.label,
                    Destination: byId.get(selectedEdge.to)?.label,
                  }}
                />
                {selectedEdge.bindings ? (
                  <NodeValues
                    title={t("ui.components.workflows.WorkflowGraph.entrees_de_l_action_fe1b76")}
                    values={Object.fromEntries(
                      selectedEdge.bindings.map(({ input, path }) => [input, path]),
                    )}
                  />
                ) : null}
              </>
            ) : null}
          </aside>
        ) : null}
      </div>
      {graph.nodes.length > 0 ? (
        <details className="ovpt-disclosure workflow-graph-accessible-list">
          <summary data-testid="workflow-graph-disclosure-liste-accessible-des-etapes">
            {t("ui.components.workflows.WorkflowGraph.liste_accessible_des_etapes_f8851a")}
            {String(graph.nodes.length)})
          </summary>
          <ul>
            {graph.nodes.map((node) => (
              <li key={node.id}>
                <button
                  type="button"
                  className="control-button workflow-graph-accessible-item"
                  aria-pressed={selectedNode?.id === node.id}
                  onClick={(event) => {
                    selectNode(node, event.currentTarget);
                  }}
                  data-testid="workflow-graph-btn-item-l1258"
                >
                  <span>{node.label}</span>
                  <span className="space-muted">
                    {node.state ? workflowStateLabel(node.state) : workflowNodeKinds[node.kind]}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        </details>
      ) : null}
    </section>
  );
}
