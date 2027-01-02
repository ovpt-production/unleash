// SPDX-License-Identifier: Apache-2.0

import {
  asOptionalRecord,
  asRecord,
  decodeRecordList,
  readOptionalString,
  readString,
} from "../../spaces/shared";
import { t, createLocalizedMap } from "../../i18n";

export type WorkflowNodeKind =
  | "input"
  | "task"
  | "action"
  | "sequence"
  | "parallel"
  | "choice"
  | "loop"
  | "decision"
  | "output"
  | "fail"
  | "run"
  | "unknown";

export const workflowNodeKinds: Record<WorkflowNodeKind, string> = {
  get input() {
    return t("ui.components.charts.ModelCostComparisonChart.entree_0ab59c");
  },
  get task() {
    return t("ui.components.workflows.WorkflowScaleWorkbench.etape_agent_4eef13");
  },
  action: "Action",
  get sequence() {
    return t("ui.components.workflows.WorkflowScaleWorkbench.sequence_74f70e");
  },
  get parallel() {
    return t("ui.components.workflows.WorkflowScaleWorkbench.branches_paralleles_55ffb6");
  },
  choice: "Condition",
  loop: "Boucle",
  get decision() {
    return t("ui.components.ui.StructuredDetailModal.decision_288791");
  },
  output: "Sortie",
  get fail() {
    return t("ui.components.workflows.workflowGraphModel.arret_declare_773162");
  },
  get run() {
    return t("ui.components.WorkflowRunPanel.execution_9b1e0b");
  },
  get unknown() {
    return t("ui.components.ui.StructuredDetailModal.etape_13146b");
  },
};

const stateLabels: ReadonlyMap<string, string> = createLocalizedMap([
  ["prepared", "ui.components.ProviderProfilesPanel.pret_c5e3c2"],
  ["multiple", "ui.components.workflows.workflowGraphModel.etats_multiples_3672a6"],
  ["awaiting_decision", "ui.components.workflows.workflowGraphModel.decision_requise_135658"],
  ["waiting_evidence", "ui.components.workflows.workflowGraphModel.preuve_attendue_d7787c"],
  ["queued", "ui.components.workflows.workflowGraphModel.en_file_2ff6cd"],
  ["waiting", "ui.components.ProviderProfilesPanel.en_attente_523115"],
  ["running", "ui.components.WorkflowRunPanel.en_cours_bc9b53"],
  ["paused", "ui.components.WorkflowRunPanel.en_pause_3a366d"],
  ["blocked", "ui.components.WorkflowRunPanel.bloque_70f90b"],
  ["cancelling", "ui.components.WorkflowRunPanel.annulation_en_cours_bad5db"],
  ["cancelled", "ui.components.WorkflowRunPanel.annule_34cd87"],
  ["succeeded", "ui.components.charts.WorkflowRunFlowChart.termine_3bc597"],
  ["completed", "ui.components.charts.WorkflowRunFlowChart.termine_3bc597"],
  ["ended", "ui.components.charts.WorkflowRunFlowChart.termine_3bc597"],
  ["failed", "ui.components.workflows.workflowGraphModel.en_erreur_10a2e3"],
  [
    "awaiting_approval",
    "ui.components.workflows.workflowGraphModel.en_attente_d_approbation_e4c9cb",
  ],
  [
    "approval_pending",
    "ui.components.workflows.workflowGraphModel.en_attente_d_approbation_e4c9cb",
  ],
  [
    "waiting_approval",
    "ui.components.workflows.workflowGraphModel.en_attente_d_approbation_e4c9cb",
  ],
  [
    "awaiting_human",
    "ui.components.workflows.workflowGraphModel.en_attente_d_une_interventio_d7082e",
  ],
  ["approval_required", "ui.components.workflows.workflowGraphModel.approbation_requise_0ce085"],
  ["authorizing", "ui.components.workflows.workflowGraphModel.autorisation_en_cours_c00ca8"],
  ["authorized", "ui.components.workflows.workflowGraphModel.autorise_240772"],
  ["denied", "ui.components.workflows.workflowGraphModel.refuse_340218"],
  ["preparing", "ui.components.workflows.workflowGraphModel.en_preparation_d904d0"],
  ["ready", "ui.components.ProviderProfilesPanel.pret_c5e3c2"],
  ["observed_success", "ui.components.workflows.workflowGraphModel.succes_observe_9f8320"],
  ["observed_failure", "ui.components.workflows.workflowGraphModel.echec_observe_924710"],
  ["outcome_unknown", "ui.components.TimelinePanel.issue_inconnue_e189f4"],
  ["dispatching", "ui.components.workflows.workflowGraphModel.envoi_en_cours_066b70"],
  ["in_flight", "ui.components.WorkflowRunPanel.en_cours_bc9b53"],
  ["cancel_requested", "ui.components.workflows.workflowGraphModel.annulation_demandee_b7b78e"],
  ["draft", "ui.components.workflows.workflowGraphModel.brouillon_57d2d7"],
  ["valid", "ui.components.workflows.workflowGraphModel.verifie_9d41e5"],
  ["published", "ui.components.workflows.workflowGraphModel.publie_40c44c"],
  ["deprecated", "ui.components.workflows.workflowGraphModel.deprecie_00514b"],
  ["revoked", "ui.components.AgentGovernanceActions.revoque_4298ba"],
]);

const leafLabels: ReadonlyMap<string, string> = createLocalizedMap([
  ["project:new", "chat.quickstart.step1CtaCreate"],
  ["goal:new", "ui.components.workflows.workflowGraphModel.creer_un_objectif_ce3932"],
  ["mission:new", "ui.components.workflows.workflowGraphModel.creer_une_mission_e97aab"],
  [
    "create_run_from_published_source",
    "ui.components.WorkflowRunPreparationFields.preparer_l_execution_cbf565",
  ],
  ["start_run", "ui.components.workflows.workflowGraphModel.demarrer_sur_demande_80cd93"],
  [
    "acquire_csv_inputs",
    "ui.components.workflows.workflowGraphModel.charger_les_entrees_csv_569727",
  ],
  [
    "acquire_invoice_sources",
    "ui.components.workflows.workflowGraphModel.charger_les_factures_6c71fe",
  ],
  [
    "acquire_invoice_batch",
    "ui.components.workflows.workflowGraphModel.charger_les_factures_6c71fe",
  ],
  [
    "invoice_date_classification_pipeline",
    "ui.components.workflows.workflowGraphModel.classer_les_factures_par_dat_c1a41e",
  ],
  [
    "extract_invoice_dates",
    "ui.components.workflows.workflowGraphModel.lire_les_dates_de_facture_d1f55a",
  ],
  [
    "sort_invoices_by_date",
    "ui.components.workflows.workflowGraphModel.trier_les_factures_par_date_3e9442",
  ],
  [
    "verify_sorted_invoices",
    "ui.components.workflows.workflowGraphModel.verifier_l_ordre_des_dates_c9a022",
  ],
  [
    "table_row_counting_pipeline",
    "ui.components.workflows.workflowGraphModel.compter_les_lignes_des_table_ff4a1f",
  ],
  ["discover_tables", "ui.components.workflows.workflowGraphModel.rechercher_les_tableaux_8e47db"],
  ["count_each_table", "ui.components.workflows.workflowGraphModel.parcourir_les_tableaux_2591f8"],
  ["count_table_rows", "ui.components.workflows.workflowGraphModel.compter_les_lignes_ffce1e"],
  [
    "summarize_table_counts",
    "ui.components.workflows.workflowGraphModel.resumer_le_comptage_du_lot_d925dd",
  ],
  [
    "render_row_count_summary",
    "ui.components.workflows.workflowGraphModel.produire_le_rapport_de_compt_4183e6",
  ],
  [
    "reconcile_csv_tables",
    "ui.components.workflows.workflowGraphModel.rapprocher_les_tableaux_csv_a24328",
  ],
  ["verify_output", "ui.components.workflows.workflowGraphModel.verifier_le_resultat_7e937c"],
]);

export function workflowLabel(id: string): string {
  if (/^wf\.intent\./u.test(id))
    return t("ui.components.workflows.workflowGraphModel.workflow_cree_depuis_un_obje_00b458");
  if (/^wv[-_.]auto[-_.]/iu.test(id)) {
    return /replay/iu.test(id)
      ? t("ui.components.workflows.workflowGraphModel.automatisation_deterministe__5c7944")
      : t("ui.components.workflows.workflowGraphModel.automatisation_deterministe_c9a041");
  }
  if (/^wv[-_.]qual[-_.]/iu.test(id))
    return t("ui.components.workflows.workflowGraphModel.controle_qualite_systeme_9d2a82");
  const cleaned = id.replace(/[._-]+/g, " ").trim();
  return leafLabels.get(id) ?? cleaned.charAt(0).toUpperCase() + cleaned.slice(1);
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

/**
 * AUI-1189 : construit un libellé accessible distinctif pour les boutons « Voir le graphe »,
 * incluant un suffixe court pour les identifiants génériques (`wf.intent.*`, `wv-auto-*`, UUID).
 */
export function workflowAccessibleName(
  id: string,
  version: number,
  versionId?: string | null,
): string {
  const isUuid = UUID_PATTERN.test(id);
  const baseTitle = isUuid
    ? t("ui.components.WorkflowRunPreparationFields.workflow_publie_dda47c")
    : workflowLabel(id);
  const needsSuffix =
    isUuid ||
    /^wf\.intent\./u.test(id) ||
    /^wv[-_.]auto[-_.]/iu.test(id) ||
    /^wv[-_.]qual[-_.]/iu.test(id);
  if (!needsSuffix) {
    return `${baseTitle} v${String(version)}`;
  }
  const shortRef = isUuid
    ? id.slice(0, 8)
    : id.slice(-8) || (versionId ? versionId.slice(0, 8) : "");
  return shortRef
    ? t("ui.components.workflows.workflowGraphModel.p0_v_p1_reference_p2_13d023", {
        p0: baseTitle,
        p1: String(version),
        p2: shortRef,
      })
    : `${baseTitle} v${String(version)}`;
}

export function disambiguateWorkflowAccessibleNames(
  rows: readonly {
    readonly id: string;
    readonly version: number;
    readonly versionId?: string | null;
  }[],
): readonly string[] {
  const baseNames = rows.map((row) => workflowAccessibleName(row.id, row.version, row.versionId));
  const counts = new Map<string, number>();
  for (const name of baseNames) {
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  const idCounts = new Map<string, number>();
  for (const row of rows) {
    const key = `${row.id}\0${String(row.version)}`;
    idCounts.set(key, (idCounts.get(key) ?? 0) + 1);
  }
  return rows.map((row, index) => {
    const base = baseNames[index] ?? `${row.id} v${String(row.version)}`;
    if ((counts.get(base) ?? 0) <= 1) {
      return base;
    }
    const idKey = `${row.id}\0${String(row.version)}`;
    const qualifier =
      (idCounts.get(idKey) ?? 0) > 1 && row.versionId ? `${row.id} · ${row.versionId}` : row.id;
    return `${base} (${qualifier})`;
  });
}

export function workflowStateLabel(state: string): string {
  return stateLabels.get(state) ?? workflowLabel(state);
}

export type WorkflowGraphNode = {
  id: string;
  label: string;
  kind: WorkflowNodeKind;
  column: number;
  row: number;
  state?: string;
  inputs?: Record<string, unknown>;
  outputs?: Record<string, unknown>;
  progress?: Record<string, unknown>;
  technical?: Record<string, unknown>;
  observation?: { attempts?: number; workers: number; actions: number; instances: number };
};

export type WorkflowGraphEdge = {
  from: string;
  to: string;
  label: string;
  loop?: boolean;
  bindings?: readonly { input: string; path: string }[];
};

export type WorkflowGraphData = {
  nodes: readonly WorkflowGraphNode[];
  edges: readonly WorkflowGraphEdge[];
  fromDefinition?: true;
  availableResults?: readonly string[];
  truncated?: boolean;
};

type Segment = { exits: string[]; right: number; height: number };
type Child = { path: string; node: unknown; label: string };
type ResultProducer = { id: string; scope: string; completedAt: number };
type ResultConsumer = {
  id: string;
  scope: string;
  visitedAt: number;
  inputs: Record<string, unknown>;
};

export function parseWorkflowSource(source: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(source);
    return asOptionalRecord(value);
  } catch {
    return null;
  }
}

function astKind(node: Record<string, unknown>): WorkflowNodeKind {
  switch (node.kind) {
    case "task":
      return node.task_type === "leader_decision" ? "decision" : "task";
    case "action":
    case "sequence":
    case "parallel":
    case "choice":
    case "fail":
      return node.kind;
    case "for_each":
    case "repeat":
      return "loop";
    default:
      return "unknown";
  }
}

function astChildren(node: Record<string, unknown>, path: string): Child[] {
  if (node.kind === "sequence" || node.kind === "parallel") {
    const key = node.kind === "sequence" ? "steps" : "branches";
    const children = node[key];
    return Array.isArray(children)
      ? children.map((child: unknown, index) => ({
          node: child,
          path: `${path}/${key}/${String(index)}`,
          label: node.kind === "parallel" ? `Branche ${String(index + 1)}` : "Puis",
        }))
      : [];
  }
  if (node.kind === "choice") {
    const cases = Array.isArray(node.cases) ? node.cases : [];
    return [
      ...cases.map((entry: unknown, index) => ({
        node: asOptionalRecord(entry)?.then,
        path: `${path}/cases/${String(index)}/then`,
        label: `Condition ${String(index + 1)}`,
      })),
      { node: node.otherwise, path: `${path}/otherwise`, label: "Sinon" },
    ].filter((branch) => asOptionalRecord(branch.node) !== null);
  }
  if (node.kind === "repeat" || node.kind === "for_each") {
    return [
      {
        node: node.body,
        path: `${path}/body`,
        label:
          node.kind === "for_each"
            ? t("ui.components.workflows.workflowGraphModel.par_element_da68cc")
            : t("ui.components.workflows.workflowGraphModel.repeter_22cadb"),
      },
      {
        node: node.after_batch,
        path: `${path}/after_batch`,
        label: t("ui.components.workflows.workflowGraphModel.apres_le_lot_77d762"),
      },
    ].filter((child) => child.node !== undefined && child.node !== null);
  }
  return [];
}

function nodeInputs(node: Record<string, unknown>): Record<string, unknown> {
  const inputs = asOptionalRecord(node.inputs) ?? {};
  if (node.kind === "for_each") {
    return {
      Collection: node.items ?? node.items_path,
      "Éléments par lot":
        node.batch_size ?? t("ui.components.ui.StructuredDetailModal.non_renseigne_9ccfe1"),
    };
  }
  if (node.kind === "task" && typeof node.binding === "string") {
    return { Rôle: node.binding, ...inputs };
  }
  return inputs;
}

function resultSource(value: unknown): { producer: string; path: string } | undefined {
  const binding = asOptionalRecord(value);
  const path = binding?.path;
  if (binding?.source !== "path" || typeof path !== "string" || !path.startsWith("/results/"))
    return undefined;
  const producer = path.split("/", 4)[2];
  // Node identifiers cannot contain JSON Pointer escapes. Field selectors may contain them.
  if (
    !producer ||
    producer.length > 128 ||
    /^[a-z0-9]+(?:[._-][a-z0-9]+)*$/u.exec(producer)?.[0] !== producer ||
    /~(?![01])/u.test(path) ||
    (path.length > 1024 && Array.from(path).length > 1024)
  )
    return undefined;
  return { producer, path };
}

function visibleProducer(
  consumer: ResultConsumer,
  producer: ResultProducer | null | undefined,
): producer is ResultProducer {
  return (
    !!producer &&
    producer.completedAt <= consumer.visitedAt &&
    consumer.scope.startsWith(producer.scope)
  );
}

function declaredDataLinks(
  consumers: readonly ResultConsumer[],
  producers: ReadonlyMap<string, ResultProducer | null>,
): WorkflowGraphEdge[] {
  const edges: WorkflowGraphEdge[] = [];
  for (const consumer of consumers) {
    const byProducer = new Map<string, { input: string; path: string }[]>();
    for (const [input, value] of Object.entries(consumer.inputs)) {
      const source = resultSource(value);
      if (!source) continue;
      const producer = producers.get(source.producer);
      if (!visibleProducer(consumer, producer)) continue;
      const binding = { input, path: source.path };
      const bindings = byProducer.get(producer.id);
      if (bindings) bindings.push(binding);
      else byProducer.set(producer.id, [binding]);
    }
    for (const [from, bindings] of byProducer) {
      edges.push({
        from,
        to: consumer.id,
        label: t("ui.components.workflows.workflowGraphModel.donnees_e3e0c5"),
        bindings,
      });
    }
  }
  return edges;
}

export function buildWorkflowGraph(
  document: unknown,
  state = "draft",
  selectedPath?: string | null,
): WorkflowGraphData | null {
  const definition = asOptionalRecord(document);
  const body = asOptionalRecord(definition?.body);
  if (!definition || !body) return null;
  const nodes: WorkflowGraphNode[] = [];
  const edges: WorkflowGraphEdge[] = [];
  const coverage = { truncated: false };
  const stops: string[] = [];
  const producers = new Map<string, ResultProducer | null>();
  const consumers: ResultConsumer[] = [];

  function visit(
    child: Child,
    column: number,
    row: number,
    depth: number,
    incoming: string[],
    scope: string,
  ): Segment {
    const node = asOptionalRecord(child.node);
    if (!node) return { exits: incoming, right: column - 1, height: 1 };
    if (depth > 64 || nodes.length >= 1000) {
      coverage.truncated = true;
      return { exits: incoming, right: column - 1, height: 1 };
    }
    const reference = readString(node, "id");
    const containers = new Set(["steps", "branches", "cases", "otherwise", "body", "after_batch"]);
    const technical = Object.fromEntries(
      Object.entries(node).filter(([key]) => !containers.has(key)),
    );
    if (node.kind === "choice" && Array.isArray(node.cases)) {
      technical.conditions = node.cases.map(
        (entry: unknown) => asOptionalRecord(entry)?.when ?? null,
      );
    }
    const kind = astKind(node);
    const id = child.path;
    const inputs = nodeInputs(node);
    if (kind === "action") consumers.push({ id, scope, visitedAt: nodes.length, inputs });
    const producer = { id, scope, completedAt: Number.POSITIVE_INFINITY };
    if (reference) producers.set(reference, producers.has(reference) ? null : producer);
    nodes.push({
      id,
      column,
      row,
      kind,
      state,
      label: reference ? workflowLabel(reference) : workflowNodeKinds[kind],
      inputs,
      ...(asOptionalRecord(node.outputs) ? { outputs: asOptionalRecord(node.outputs) ?? {} } : {}),
      technical: { ...technical, chemin: child.path },
    });
    for (const from of incoming) edges.push({ from, to: id, label: child.label });
    const children = astChildren(node, id);
    if (kind === "fail") stops.push(id);
    const continuation = kind !== "fail" ? [id] : [];
    function finish(segment: Segment) {
      if (kind !== "unknown" && segment.exits.length > 0) producer.completedAt = nodes.length;
      return segment;
    }
    if (children.length === 0) return finish({ exits: continuation, right: column, height: 1 });
    if (kind === "sequence" || kind === "loop") {
      let segment = { exits: continuation, right: column, height: 1 };
      for (const [index, next] of children.entries()) {
        if (segment.exits.length === 0) break;
        const previousHeight = segment.height;
        // A sequence is transparent. Body and after_batch are distinct lexical scopes.
        const childScope = kind === "loop" ? `${next.path}/` : scope;
        segment = visit(next, segment.right + 1, row, depth + 1, segment.exits, childScope);
        segment.height = Math.max(previousHeight, segment.height);
        if (kind === "loop" && index === children.length - 1) {
          const label =
            next.label === "Après le lot"
              ? "Lot suivant"
              : t("ui.components.workflows.workflowGraphModel.iteration_suivante_a83036");
          for (const from of segment.exits) {
            if (from !== id) edges.push({ from, to: id, label, loop: true });
          }
        }
      }
      return finish(kind === "loop" ? { ...segment, exits: [id] } : segment);
    }
    let right = column;
    let height = 0;
    const exits: string[] = [];
    for (const branch of children) {
      const segment = visit(
        branch,
        column + 1,
        row + height,
        depth + 1,
        continuation,
        `${branch.path}/`,
      );
      right = Math.max(right, segment.right);
      height += segment.height;
      exits.push(...segment.exits);
    }
    return finish({ exits, right, height });
  }

  nodes.push({
    id: "input",
    label: t("ui.components.workflows.workflowGraphModel.entrees_du_workflow_152a1b"),
    kind: "input",
    column: 0,
    row: 0,
    inputs: asOptionalRecord(definition.bindings) ?? {},
    technical: {
      workflow_id: definition.workflow_id,
      schema_version: definition.schema_version,
      version: definition.version,
    },
  });
  const result = visit(
    {
      path: "/body",
      node: body,
      label: t("ui.components.workflows.workflowGraphModel.debut_f09553"),
    },
    1,
    0,
    0,
    ["input"],
    "",
  );
  if (!coverage.truncated) {
    nodes.push({
      id: "output",
      label: t("ui.components.workflows.VisualWorkflowEditor.resultat_attendu_2bee37"),
      kind: "output",
      column: result.right + 1,
      row: 0,
      outputs: asOptionalRecord(definition.completion) ?? {},
    });
    for (const from of result.exits)
      edges.push({
        from,
        to: "output",
        label: t("ui.components.workflows.workflowGraphModel.fin_de_parcours_68d3dd"),
      });
    for (const from of stops)
      edges.push({
        from,
        to: "output",
        label: t("ui.components.workflows.workflowGraphModel.arret_declare_773162"),
      });
  }
  const consumer = selectedPath ? consumers.find((entry) => entry.id === selectedPath) : null;
  return {
    nodes,
    edges: [...edges, ...declaredDataLinks(consumers, producers)],
    ...(consumer
      ? {
          availableResults: [...producers].flatMap(([name, producer]) =>
            visibleProducer(consumer, producer) ? [name] : [],
          ),
        }
      : {}),
    fromDefinition: true,
    truncated: coverage.truncated,
  };
}

export function setupWorkflowGraph(
  template: string,
  goal: string,
  selectedSources: readonly string[],
  plannedSteps: readonly string[],
): WorkflowGraphData {
  const steps: Array<Pick<WorkflowGraphNode, "label" | "kind" | "inputs" | "technical">> = [
    {
      label: t("ui.components.workflows.workflowGraphModel.donnees_choisies_7b1d1d"),
      kind: "input",
      inputs: { Sources: selectedSources },
    },
    { label: template, kind: "sequence", inputs: { Objectif: goal } },
    ...plannedSteps.map<Pick<WorkflowGraphNode, "label" | "kind" | "technical">>((step) => ({
      label: workflowLabel(step),
      kind: step === "start_run" ? "output" : "action",
      technical: { étape: step },
    })),
  ];
  return {
    nodes: steps.map((step, index) => ({ ...step, id: String(index), row: 0, column: index })),
    edges: steps.slice(1).map((_, index) => ({
      from: String(index),
      to: String(index + 1),
      label: t("ui.components.charts.WorkflowRunFlowChart.preparation_33e1f3"),
    })),
  };
}

export function buildRunObservationGraph(snapshot: unknown): WorkflowGraphData {
  const run = asRecord(snapshot);
  const workers = decodeRecordList(Array.isArray(run.replay_workers) ? run.replay_workers : [], []);
  const actions = decodeRecordList(Array.isArray(run.replay_actions) ? run.replay_actions : [], []);
  const cursors = decodeRecordList(
    Array.isArray(run.for_each_cursors) ? run.for_each_cursors : [],
    [],
  );
  const automation = asOptionalRecord(run.automation) ?? {};
  const nodes: WorkflowGraphNode[] = [
    {
      id: "run",
      label: t("ui.components.WorkflowRunPanel.execution_9b1e0b"),
      kind: "run",
      column: 0,
      row: 0,
      state: readString(run, "state"),
      inputs: {
        Mission: run.mission_id
          ? t("ui.components.workflows.workflowGraphModel.mission_enregistree_cb0af0")
          : t("ui.components.workflows.WorkflowScaleWorkbench.non_renseignee_d6a3c5"),
        ...(automation.data_revision_id
          ? {
              Données: t(
                "ui.components.workflows.workflowGraphModel.revision_de_donnees_engagee_c9d9b0",
              ),
            }
          : {}),
      },
      technical: {
        run_id: run.run_id,
        revision: run.revision,
        mission_id: run.mission_id,
        definition_hash: run.definition_hash,
        workflow_version_id: run.workflow_version_id,
        data_revision_id: automation.data_revision_id,
      },
    },
  ];
  const edges: WorkflowGraphEdge[] = [];
  const workerRows = new Map<string, number>();
  let row = 0;
  for (const [index, worker] of workers.entries()) {
    const id = readOptionalString(worker, "replay_worker_id");
    if (!id) continue;
    const label = `Traitement ${String(index + 1)}`;
    nodes.push({
      id,
      label,
      kind: "task",
      column: 1,
      row,
      state: readString(worker, "state"),
      technical: worker,
    });
    edges.push({
      from: "run",
      to: id,
      label: t("ui.components.workflows.workflowGraphModel.travail_confie_7b2fda"),
    });
    workerRows.set(id, row);
    row += 1;
  }
  const actionColumns = new Map<string, number>();
  for (const action of actions) {
    const id = readOptionalString(action, "action_id");
    if (!id) continue;
    const workerId = readString(action, "replay_worker_id");
    const workerRow = workerRows.get(workerId);
    const column = workerRow === undefined ? 1 : (actionColumns.get(workerId) ?? 2);
    nodes.push({
      id,
      label: workflowLabel(readString(action, "action_type", "Action")),
      kind: "action",
      column,
      row: workerRow ?? row++,
      state: readString(action, "state"),
      technical: action,
    });
    if (workerRow !== undefined) actionColumns.set(workerId, column + 1);
    edges.push({
      from: workerRow === undefined ? "run" : workerId,
      to: id,
      label: t("ui.components.workflows.workflowGraphModel.action_enregistree_ec4c32"),
    });
  }
  for (const cursor of cursors) {
    const stepId = readOptionalString(cursor, "step_id");
    if (!stepId) continue;
    const loopId = readOptionalString(cursor, "loop_id");
    const id = loopId ? `${stepId}/loop/${loopId}` : stepId;
    nodes.push({
      id,
      label: loopId ? `Traitement par ligne · ${loopId}` : "Traitement par ligne",
      kind: "loop",
      column: 1,
      row: row++,
      outputs: { Traitées: cursor.next_index, Total: cursor.item_count },
      technical: cursor,
    });
    edges.push({
      from: "run",
      to: id,
      label: t("ui.components.workflows.workflowGraphModel.avancement_enregistre_e286a6"),
    });
  }
  return { nodes, edges };
}

/** Joins only identities supplied by the daemon. Unobserved steps keep no runtime state. */
export function overlayRunObservations(
  graph: WorkflowGraphData,
  snapshot: unknown,
): WorkflowGraphData {
  const run = asRecord(snapshot);
  const steps = decodeRecordList(Array.isArray(run.steps) ? run.steps : [], []);
  const workers = decodeRecordList(Array.isArray(run.replay_workers) ? run.replay_workers : [], []);
  const actions = decodeRecordList(Array.isArray(run.replay_actions) ? run.replay_actions : [], []);
  const cursors = decodeRecordList(
    Array.isArray(run.for_each_cursors) ? run.for_each_cursors : [],
    [],
  );
  const stepsByDefinition = new Map<string, typeof steps>();
  for (const step of steps) {
    const id = step.definition_node_id;
    if (typeof id !== "string" || !id) continue;
    const instances = stepsByDefinition.get(id);
    if (instances) instances.push(step);
    else stepsByDefinition.set(id, [step]);
  }
  const terminal = asOptionalRecord(run.terminal_observation);
  return {
    ...graph,
    nodes: graph.nodes.map((node) => {
      const definition = { ...node };
      delete definition.state;
      if (node.kind === "input")
        return {
          ...definition,
          state: readString(run, "state"),
          technical: {
            ...node.technical,
            run_id: run.run_id,
            run_revision: run.revision,
          },
        };
      if (node.kind === "output") return definition;
      const definitionId = node.technical?.id;
      if (typeof definitionId !== "string" || !definitionId) return definition;
      const nodeTerminal = terminal?.definition_node_id === definitionId ? terminal : null;
      const technical = {
        ...node.technical,
        ...(nodeTerminal ? { terminal_observation: nodeTerminal } : {}),
      };
      const instances = stepsByDefinition.get(definitionId) ?? [];
      if (!instances.length) {
        const exactActions = actions.filter((action) => action.definition_node_id === definitionId);
        if (exactActions.length) {
          const workerIds = new Set(exactActions.map((action) => action.replay_worker_id));
          const exactWorkers = workers.filter((worker) => workerIds.has(worker.replay_worker_id));
          const states = [...new Set(exactActions.map((action) => readString(action, "state")))];
          return {
            ...definition,
            state: states.length === 1 ? (states[0] ?? "") : "multiple",
            observation: {
              workers: exactWorkers.length,
              actions: exactActions.length,
              instances: 0,
            },
            technical: {
              ...technical,
              instances: [],
              workers: exactWorkers,
              actions: exactActions,
            },
          };
        }
        return nodeTerminal
          ? {
              ...definition,
              state: readString(nodeTerminal, "state", readString(run, "state")),
              technical,
            }
          : definition;
      }
      const identities = new Set(instances.map((step) => step.step_id));
      const relatedWorkers = workers.filter((worker) => identities.has(worker.step_id));
      // Une étape de replay peut porter tout un sous-arbre. La feuille identifiée
      // par le daemon possède son observation, même si le step_id est partagé.
      const relatedActions = actions.filter(
        (action) =>
          identities.has(action.step_id) &&
          (action.definition_node_id == null || action.definition_node_id === definitionId),
      );
      const relatedCursors = cursors.filter((cursor) => identities.has(cursor.step_id));
      const cursor = relatedCursors.length === 1 ? relatedCursors[0] : undefined;
      const states = [...new Set(instances.map((step) => readString(step, "state")))];
      const attempts = instances.reduce(
        (maximum, step) =>
          Math.max(maximum, typeof step.step_attempt === "number" ? step.step_attempt : 0),
        0,
      );
      return {
        ...definition,
        state: states.length === 1 ? (states[0] ?? "") : "multiple",
        observation: {
          attempts,
          workers: relatedWorkers.length,
          actions: relatedActions.length,
          instances: instances.length,
        },
        technical: {
          ...technical,
          instances,
          workers: relatedWorkers,
          actions: relatedActions,
          cursors: relatedCursors,
        },
        ...(cursor
          ? {
              progress: {
                "Éléments traités": cursor.next_index,
                "Éléments au total": cursor.item_count,
              },
            }
          : {}),
      };
    }),
  };
}
