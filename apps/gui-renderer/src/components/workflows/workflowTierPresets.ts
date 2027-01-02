// SPDX-License-Identifier: Apache-2.0

import { formatUsdMicros } from "../../ipc/usdAmount";
import {
  asOptionalRecord,
  readNumber,
  readOptionalNumber,
  readOptionalString,
  readString,
} from "../../spaces/shared";
import {
  canAddWorkflowBranch,
  estimateStaticStepActivations,
  moveWorkflowNode,
  remapWorkflowReferences,
  suggestedActivations,
  type WorkflowDocument,
} from "./visualWorkflowEditorModel";
import { t } from "../../i18n";

export type WorkflowTierId = "tier-1-debutant" | "tier-2-pro" | "tier-3-avance" | "tier-4-audit-26";

export type WorkflowTierPolicy = "forbidden" | "local_only" | "allowed_bounded";

export type WorkflowTierPresetSpec = {
  readonly id: WorkflowTierId;
  readonly tierNumber: 1 | 2 | 3 | 4;
  readonly tierLabel: string;
  readonly title: string;
  readonly workflowIdBase: string;
  readonly summary: string;
  readonly badge: string;
  readonly defaultPolicy: WorkflowTierPolicy;
  readonly stepCountHint: number;
  readonly highlightPoints: readonly string[];
  readonly buildBody: () => WorkflowDocument;
  readonly completionSuccessPath: string;
  readonly maxConcurrentActions: number;
};

function makeActionNode(
  stepId: string,
  operationId: string,
  label: string,
  timeoutSeconds = 30,
): WorkflowDocument {
  return {
    id: stepId,
    kind: "action",
    operation: { id: operationId, version: 1 },
    contract_profile: { id: "demo.contract.v1", version: 1 },
    scope_key: "default",
    inputs: { label: { source: "literal", value: label } },
    timeout_seconds: timeoutSeconds,
    max_attempts: 1,
    retry_policy: "never",
  };
}

export const WORKFLOW_TIER_PRESETS: readonly [WorkflowTierPresetSpec, ...WorkflowTierPresetSpec[]] =
  [
    {
      id: "tier-1-debutant",
      tierNumber: 1,
      get tierLabel() {
        return t("ui.components.workflows.workflowTierPresets.debutant_8ead10");
      },
      get title() {
        return t("ui.components.workflows.workflowTierPresets.analyse_synthese_rapide_2_et_5f70a6");
      },
      workflowIdBase: "wf.palier1.debutant",
      get summary() {
        return t("ui.components.workflows.workflowTierPresets.prise_en_main_immediate_en_2_5263e1");
      },
      get badge() {
        return t("ui.components.workflows.workflowTierPresets.palier_1_2_etapes_3d59dc");
      },
      defaultPolicy: "forbidden",
      stepCountHint: 2,
      highlightPoints: ["Collecte FinOps / dépôt", "Synthèse structurée en 1 clic"],
      maxConcurrentActions: 2,
      completionSuccessPath: "/results/step_2_synthese",
      buildBody: () => ({
        id: "palier1_seq",
        kind: "sequence",
        steps: [
          makeActionNode(
            "step_1_collecte",
            "demo.data.observe",
            t("ui.components.workflows.workflowTierPresets.collecte_des_donnees_finops_f7a497"),
          ),
          makeActionNode(
            "step_2_synthese",
            "demo.data.observe",
            t("ui.components.workflows.workflowTierPresets.synthese_rapide_prete_a_audi_23726e"),
          ),
        ],
      }),
    },
    {
      id: "tier-2-pro",
      tierNumber: 2,
      tierLabel: "Pro",
      title: "Conditionnel, outil & revue (Pro)",
      workflowIdBase: "wf.palier2.pro",
      get summary() {
        return t("ui.components.workflows.workflowTierPresets.ingestion_controlee_branchem_14e768");
      },
      badge: "Palier 2 · Conditionnel",
      defaultPolicy: "forbidden",
      stepCountHint: 4,
      highlightPoints: ["Branchement conditionnel", "Contrôle outillé + revue"],
      maxConcurrentActions: 2,
      completionSuccessPath: "/results/step_p4_audit",
      buildBody: () => ({
        id: "palier2_pro_root",
        kind: "sequence",
        steps: [
          makeActionNode(
            "step_p1_ingest",
            "demo.data.observe",
            t("ui.components.workflows.workflowTierPresets.chargement_et_controle_factu_a96418"),
          ),
          {
            id: "step_p2_condition",
            kind: "choice",
            cases: [
              {
                when: {
                  op: "eq",
                  path: "/results/step_p1_ingest/status",
                  value: "succeeded",
                },
                then: makeActionNode(
                  "step_p3_reconcile",
                  "demo.data.observe",
                  t(
                    "ui.components.workflows.workflowTierPresets.rapprochement_comptable_outi_8f6106",
                  ),
                ),
              },
            ],
            otherwise: makeActionNode(
              "step_p3_revue",
              "demo.data.observe",
              t("ui.components.workflows.workflowTierPresets.revue_manuelle_des_ecarts_de_6a5cc3"),
            ),
          },
          makeActionNode(
            "step_p4_audit",
            "demo.data.observe",
            t("ui.components.workflows.workflowTierPresets.consolidation_et_cloture_aud_36715c"),
          ),
        ],
      }),
    },
    {
      id: "tier-3-avance",
      tierNumber: 3,
      get tierLabel() {
        return t("nav.advanced");
      },
      get title() {
        return t("ui.components.workflows.workflowTierPresets.multi_branches_paralleles_en_ec45e9");
      },
      workflowIdBase: "wf.palier3.avance",
      get summary() {
        return t("ui.components.workflows.workflowTierPresets.orchestration_parallele_cout_b43b76");
      },
      badge: "Palier 3 · Multi-branches",
      defaultPolicy: "forbidden",
      stepCountHint: 7,
      highlightPoints: [
        "2 branches parallèles simultanées",
        "Réconciliation & verdict de gouvernance",
      ],
      maxConcurrentActions: 3,
      completionSuccessPath: "/results/step_a3_verdict",
      buildBody: () => ({
        id: "palier3_avance_root",
        kind: "sequence",
        steps: [
          makeActionNode(
            "step_a1_init",
            "demo.data.observe",
            t("ui.components.workflows.workflowTierPresets.initialisation_perimetre_ent_1006ee"),
          ),
          {
            id: "step_a2_parallel",
            kind: "parallel",
            join: "all",
            branches: [
              {
                id: "branche_finops_p3",
                kind: "sequence",
                steps: [
                  makeActionNode(
                    "step_a2a_quotas",
                    "demo.data.observe",
                    t("ui.components.workflows.workflowTierPresets.controle_quotas_jetons_63b665"),
                  ),
                  makeActionNode(
                    "step_a2b_plafond",
                    "demo.data.observe",
                    "Rapprochement plafond quotidien",
                  ),
                ],
              },
              {
                id: "branche_conformite_p3",
                kind: "sequence",
                steps: [
                  makeActionNode(
                    "step_a2c_policy",
                    "demo.data.observe",
                    t(
                      "ui.components.workflows.workflowTierPresets.controle_de_politique_de_sec_203289",
                    ),
                  ),
                  makeActionNode(
                    "step_a2d_egress",
                    "demo.data.observe",
                    t(
                      "ui.components.workflows.workflowTierPresets.controle_allowlist_egress_bfa4dd",
                    ),
                  ),
                ],
              },
            ],
          },
          {
            id: "step_a3_verdict",
            kind: "choice",
            cases: [
              {
                when: {
                  op: "eq",
                  path: "/results/step_a1_init/status",
                  value: "succeeded",
                },
                then: makeActionNode(
                  "step_a4_validation",
                  "demo.data.observe",
                  t(
                    "ui.components.workflows.workflowTierPresets.validation_finale_multi_zone_b4a30f",
                  ),
                ),
              },
            ],
            otherwise: makeActionNode(
              "step_a4_escalade",
              "demo.data.observe",
              t("ui.components.workflows.workflowTierPresets.escalade_controle_gouvernanc_d041f8"),
            ),
          },
        ],
      }),
    },
    {
      id: "tier-4-audit-26",
      tierNumber: 4,
      get tierLabel() {
        return t("ui.components.workflows.workflowTierPresets.audit_complet_multi_equipes_947fcf");
      },
      get title() {
        return t("ui.components.workflows.workflowTierPresets.audit_complet_multi_equipes__5ae60d");
      },
      workflowIdBase: "wf.palier4.audit.multi.equipes",
      get summary() {
        return t("ui.components.workflows.workflowTierPresets.orchestration_grande_echelle_452eeb");
      },
      get badge() {
        return t("ui.components.workflows.workflowTierPresets.palier_4_26_etapes_9c0a6c");
      },
      defaultPolicy: "forbidden",
      stepCountHint: 26,
      highlightPoints: [
        "4 branches parallèles (FinOps, Sécurité, Registres, Agents)",
        "Traitement par lots + branchement conditionnel + validation humaine",
      ],
      maxConcurrentActions: 4,
      completionSuccessPath: "/results/step_26_attestation_finale",
      buildBody: () => ({
        id: "root_audit_multi_equipes_26",
        kind: "sequence",
        steps: [
          makeActionNode(
            "step_01_init_contexte_v2",
            "demo.data.observe",
            "Initialisation contexte immuable",
          ),
          makeActionNode(
            "step_02_chargement_referentiel",
            "demo.data.observe",
            t("ui.components.workflows.workflowTierPresets.chargement_referentiel_dora_2daa91"),
          ),
          makeActionNode(
            "step_03_preaudit_guardport",
            "demo.data.observe",
            t("ui.components.workflows.workflowTierPresets.pre_verification_politiques__8e644b"),
          ),
          {
            id: "par_quatre_zones",
            kind: "parallel",
            join: "all",
            branches: [
              {
                id: "branche_finops_v2",
                kind: "sequence",
                steps: [
                  makeActionNode(
                    "step_04_plafonds_globaux",
                    "demo.data.observe",
                    t(
                      "ui.components.workflows.workflowTierPresets.controle_plafonds_globaux_4add31",
                    ),
                  ),
                  makeActionNode(
                    "step_05_quotas_projets",
                    "demo.data.observe",
                    t("ui.components.workflows.workflowTierPresets.controle_quotas_projets_82d4a5"),
                  ),
                  makeActionNode(
                    "step_06_derive_couts",
                    "demo.data.observe",
                    t(
                      "ui.components.workflows.workflowTierPresets.rapprochement_derives_couts_e98f93",
                    ),
                  ),
                  makeActionNode(
                    "step_07_journal_ecarts_v2",
                    "demo.data.observe",
                    t(
                      "ui.components.workflows.workflowTierPresets.journalisation_ecarts_finops_2ecb01",
                    ),
                  ),
                ],
              },
              {
                id: "branche_securite_v2",
                kind: "sequence",
                steps: [
                  makeActionNode(
                    "step_08_isolation_tenants",
                    "demo.data.observe",
                    t(
                      "ui.components.workflows.workflowTierPresets.controle_isolation_multi_org_730b07",
                    ),
                  ),
                  makeActionNode(
                    "step_09_audit_secrets",
                    "demo.data.observe",
                    t(
                      "ui.components.workflows.workflowTierPresets.verification_zero_secret_en__2d4083",
                    ),
                  ),
                  makeActionNode(
                    "step_10_signatures_guardport",
                    "demo.data.observe",
                    t(
                      "ui.components.workflows.workflowTierPresets.validation_signatures_guardp_1b17de",
                    ),
                  ),
                  makeActionNode(
                    "step_11_matrice_egress",
                    "demo.data.observe",
                    t(
                      "ui.components.workflows.workflowTierPresets.controle_allowlist_egress_bfa4dd",
                    ),
                  ),
                ],
              },
              {
                id: "branche_registres_v2",
                kind: "sequence",
                steps: [
                  makeActionNode(
                    "step_12_inventaire_skills_v2",
                    "demo.data.observe",
                    t(
                      "ui.components.workflows.workflowTierPresets.inventaire_skills_signes_441295",
                    ),
                  ),
                  makeActionNode(
                    "step_13_contrats_hierarchie",
                    "demo.data.observe",
                    t(
                      "ui.components.workflows.workflowTierPresets.validation_contrats_n_2_n_1__3e7497",
                    ),
                  ),
                  makeActionNode(
                    "step_14_coherence_git",
                    "demo.data.observe",
                    t("ui.components.workflows.workflowTierPresets.coherence_git_worktrees_2e297c"),
                  ),
                  makeActionNode(
                    "step_15_index_knowledge_v2",
                    "demo.data.observe",
                    t(
                      "ui.components.workflows.workflowTierPresets.controle_index_connaissances_241f0d",
                    ),
                  ),
                ],
              },
              {
                id: "branche_agents_outils_v2",
                kind: "sequence",
                steps: [
                  makeActionNode(
                    "step_16_outil_parse_csv",
                    "demo.data.observe",
                    t(
                      "ui.components.workflows.workflowTierPresets.outil_reconciliation_lots_cs_175f77",
                    ),
                  ),
                  makeActionNode(
                    "step_17_sous_agent_n1",
                    "demo.data.observe",
                    "Sous-agent N+1 consolidation",
                  ),
                  makeActionNode(
                    "step_18_sous_agent_n0",
                    "demo.data.observe",
                    t(
                      "ui.components.workflows.workflowTierPresets.sous_agent_n_controle_terrai_bd1240",
                    ),
                  ),
                  makeActionNode(
                    "step_19_preuve_terminale",
                    "demo.data.observe",
                    t(
                      "ui.components.workflows.workflowTierPresets.collecte_preuves_d_execution_824b2e",
                    ),
                  ),
                ],
              },
            ],
          },
          {
            id: "boucle_lots_conformite",
            kind: "for_each",
            items: { source: "path", path: "/input/lots" },
            max_items: 25,
            batch_size: 5,
            body: makeActionNode(
              "step_20_verification_lot",
              "demo.data.observe",
              t("ui.components.workflows.workflowTierPresets.verification_lot_unitaire_ea6a1e"),
            ),
            after_batch: makeActionNode(
              "step_21_consolidation_lot",
              "demo.data.observe",
              t("ui.components.workflows.workflowTierPresets.consolidation_lot_periodique_e9adf0"),
            ),
          },
          {
            id: "choix_escalade_garde",
            kind: "choice",
            cases: [
              {
                when: { op: "exists", path: "/results/step_03_preaudit_guardport" },
                then: {
                  id: "seq_cloture_nominale",
                  kind: "sequence",
                  steps: [
                    makeActionNode(
                      "step_22_agregation_croisee_v2",
                      "demo.data.observe",
                      t(
                        "ui.components.workflows.workflowTierPresets.agregation_croisee_4_zones_d86d9d",
                      ),
                    ),
                    makeActionNode(
                      "step_23_empreinte_sha256",
                      "demo.data.observe",
                      t(
                        "ui.components.workflows.workflowTierPresets.controle_d_integrite_sha_256_6895dd",
                      ),
                    ),
                    makeActionNode(
                      "step_24_checkpoint_validation",
                      "demo.data.observe",
                      t(
                        "ui.components.workflows.workflowTierPresets.point_de_controle_validation_6487ba",
                      ),
                    ),
                  ],
                },
              },
            ],
            otherwise: makeActionNode(
              "step_25_repli_controle_v2",
              "demo.data.observe",
              t("ui.components.workflows.workflowTierPresets.branche_repli_deterministe_b302d9"),
            ),
          },
          makeActionNode(
            "step_26_attestation_finale",
            "demo.data.observe",
            "Attestation finale & archive ledger",
          ),
        ],
      }),
    },
  ];

export function buildWorkflowTierDocument(
  preset: WorkflowTierPresetSpec,
  options?: {
    readonly name?: string;
    readonly description?: string;
    readonly policy?: WorkflowTierPolicy;
    readonly workflowId?: string;
  },
): WorkflowDocument {
  const policy = options?.policy ?? preset.defaultPolicy;
  const allowModel = policy !== "forbidden";
  const body = preset.buildBody();
  const title = options?.name?.trim() || preset.title;
  const desc = options?.description?.trim() || preset.summary;
  const slug =
    title
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, ".")
      .slice(0, 32)
      .replace(/^\.+|\.+$/g, "") || preset.workflowIdBase;
  const workflowId =
    options?.workflowId?.trim() || (options?.name?.trim() ? `wf.${slug}` : preset.workflowIdBase);
  return {
    schema_version: "unleash.workflow.v1.2",
    workflow_id: workflowId,
    version: 1,
    name: title,
    description: desc,
    model_policy: allowModel ? "allowed_bounded" : "forbidden",
    bindings: {},
    budget: {
      max_duration_seconds: preset.tierNumber === 4 ? 300 : 120,
      max_step_activations: Math.max(preset.stepCountHint * 4, 25),
      max_llm_calls: allowModel ? 8 : 0,
      max_output_tokens: allowModel ? 4096 : 0,
      max_cost_microusd: allowModel ? 250_000 : 0,
      max_agent_executions: 0,
      max_concurrent_action_executions: preset.maxConcurrentActions,
    },
    body,
    completion: {
      success_when: { op: "exists", path: preset.completionSuccessPath },
    },
  };
}

export function buildWorkflowTierSource(
  preset: WorkflowTierPresetSpec,
  options?: Parameters<typeof buildWorkflowTierDocument>[1],
): string {
  return JSON.stringify(buildWorkflowTierDocument(preset, options), null, 2);
}

export type WorkflowFilterKind = "all" | "action" | "choice" | "parallel" | "loop";

export type FlatWorkflowStep = {
  readonly path: string;
  readonly id: string;
  readonly label: string;
  readonly kind: string;
  readonly filterCategory: Exclude<WorkflowFilterKind, "all"> | "other";
  readonly depth: number;
  readonly operationId: string | null;
  readonly timeoutSeconds: number | null;
  readonly maxAttempts: number | null;
  readonly retryPolicy: string | null;
  readonly summary: string;
  readonly canDuplicate: boolean;
  readonly canMoveUp: boolean;
  readonly canMoveDown: boolean;
};

function stepFilterCategory(kind: string): FlatWorkflowStep["filterCategory"] {
  if (kind === "action" || kind === "task") return "action";
  if (kind === "choice") return "choice";
  if (kind === "parallel") return "parallel";
  if (kind === "for_each" || kind === "repeat") return "loop";
  return "other";
}

function escapePointerSegment(segment: string): string {
  return segment.replaceAll("~", "~0").replaceAll("/", "~1");
}

function humanizeStepLabel(node: WorkflowDocument, fallbackId: string): string {
  const inputs = asOptionalRecord(node.inputs);
  if (inputs) {
    const inputLabel = readOptionalString(inputs, "label");
    if (inputLabel) return inputLabel;
    const labelBinding = asOptionalRecord(inputs.label);
    const literalValue = labelBinding ? readOptionalString(labelBinding, "value") : null;
    if (literalValue) return literalValue;
  }
  const directLabel = readOptionalString(node, "label");
  if (directLabel) return directLabel;
  const message = readOptionalString(node, "message");
  if (message) return message;
  return fallbackId.replaceAll("_", " ").replaceAll(".", " ");
}

function collectionSummary(node: WorkflowDocument): string {
  const max = readOptionalNumber(node, "max_items");
  const size = readOptionalNumber(node, "batch_size");
  const bound =
    max === null
      ? t("ui.components.workflows.workflowTierPresets.maximum_non_renseigne_260c02")
      : String(max) +
        (max === 1
          ? t("ui.components.workflows.workflowTierPresets.element_au_plus_b6808d")
          : t("ui.components.workflows.workflowTierPresets.elements_au_plus_b9b5f1"));
  return size === null ? bound : bound + " · " + String(size) + " par lot";
}

function repeatSummary(node: WorkflowDocument): string {
  const max = readOptionalNumber(node, "max_iterations");
  return max === null
    ? t("ui.components.workflows.workflowTierPresets.repetition_maximum_non_rense_74f474")
    : t("ui.components.workflows.workflowTierPresets.repetition_max_p0_080be5", {
        p0: String(max),
      });
}

function canMoveSibling(
  path: string,
  index: number,
  siblingCount: number,
  direction: -1 | 1,
): boolean {
  if (siblingCount < 2) return false;
  if (!path.includes("/steps/") && !path.includes("/branches/")) return false;
  return index + direction >= 0 && index + direction < siblingCount;
}

export function flattenWorkflowSteps(doc: WorkflowDocument | null): FlatWorkflowStep[] {
  if (!doc) return [];
  const root = asOptionalRecord(doc.body);
  if (!root) return [];
  const result: FlatWorkflowStep[] = [];

  function visit(
    node: WorkflowDocument,
    path: string,
    depth: number,
    siblingIndex: number,
    siblingCount: number,
  ) {
    const kind = readString(node, "kind", "action");
    const id = readString(node, "id", "étape");
    const operation = asOptionalRecord(node.operation);
    const operationId = operation ? readOptionalString(operation, "id") : null;
    const isTopLevelRootSequence = path === "/body" && kind === "sequence";

    if (!isTopLevelRootSequence) {
      const timeoutSeconds = readOptionalNumber(node, "timeout_seconds");
      const maxAttempts = readOptionalNumber(node, "max_attempts");
      const retryPolicy = readOptionalString(node, "retry_policy");
      const branchCount = Array.isArray(node.branches) ? node.branches.length : 0;
      const summary =
        kind === "parallel"
          ? t("ui.components.workflows.workflowTierPresets.p0_branches_paralleles_7ebb26", {
              p0: String(branchCount),
            })
          : kind === "choice"
            ? `${String(Array.isArray(node.cases) ? node.cases.length : 0)} condition(s)`
            : kind === "for_each"
              ? collectionSummary(node)
              : kind === "repeat"
                ? repeatSummary(node)
                : operationId
                  ? t("ui.components.workflows.workflowTierPresets.operation_p0_999774", {
                      p0: operationId,
                    })
                  : readString(node, "task_type", readString(node, "code", "Étape structurée"));

      result.push({
        path,
        id,
        label: humanizeStepLabel(node, id),
        kind,
        filterCategory: stepFilterCategory(kind),
        depth,
        operationId,
        timeoutSeconds,
        maxAttempts,
        retryPolicy,
        summary,
        canDuplicate:
          path !== "/body" &&
          (!/\/branches\/\d+$/u.test(path) || canAddWorkflowBranch(siblingCount)),
        canMoveUp: canMoveSibling(path, siblingIndex, siblingCount, -1),
        canMoveDown: canMoveSibling(path, siblingIndex, siblingCount, 1),
      });
    }

    const nextDepth = isTopLevelRootSequence ? depth : depth + 1;
    const stepsList = node.steps;
    if (Array.isArray(stepsList)) {
      stepsList.forEach((child, idx) => {
        const rec = asOptionalRecord(child);
        if (rec) visit(rec, `${path}/steps/${String(idx)}`, nextDepth, idx, stepsList.length);
      });
    }
    const branchesList = node.branches;
    if (Array.isArray(branchesList)) {
      branchesList.forEach((child, idx) => {
        const rec = asOptionalRecord(child);
        if (rec) visit(rec, `${path}/branches/${String(idx)}`, nextDepth, idx, branchesList.length);
      });
    }
    if (Array.isArray(node.cases)) {
      node.cases.forEach((caseItem, idx) => {
        const caseRec = asOptionalRecord(caseItem);
        const thenRec = caseRec ? asOptionalRecord(caseRec.then) : null;
        if (thenRec) visit(thenRec, `${path}/cases/${String(idx)}/then`, nextDepth, 0, 1);
      });
    }
    const otherwiseRec = asOptionalRecord(node.otherwise);
    if (otherwiseRec) visit(otherwiseRec, `${path}/otherwise`, nextDepth, 0, 1);
    const bodyRec = asOptionalRecord(node.body);
    if (bodyRec) visit(bodyRec, `${path}/body`, nextDepth, 0, 1);
    const afterBatchRec = asOptionalRecord(node.after_batch);
    if (afterBatchRec) visit(afterBatchRec, `${path}/after_batch`, nextDepth, 0, 1);
  }

  visit(root, "/body", 0, 0, 1);
  return result;
}

export type WorkflowScaleSummary = {
  readonly totalSteps: number;
  readonly actionSteps: number;
  readonly parallelGroups: number;
  readonly parallelBranches: number;
  readonly choiceCount: number;
  readonly loopCount: number;
  readonly modelPolicy: string;
  readonly modelPolicyLabel: string;
  readonly maxLlmCalls: number;
  readonly maxOutputTokens: number;
  readonly maxDurationSeconds: number;
  readonly maxCostUsd: string;
  readonly criticalPathLabels: readonly string[];
};

export function summarizeWorkflowScale(doc: WorkflowDocument | null): WorkflowScaleSummary {
  const flat = flattenWorkflowSteps(doc);
  const actionSteps = flat.filter((s) => s.kind === "action" || s.kind === "task").length;
  const parallelGroups = flat.filter((s) => s.kind === "parallel").length;
  const choiceCount = flat.filter((s) => s.kind === "choice").length;
  const loopCount = flat.filter((s) => s.kind === "for_each" || s.kind === "repeat").length;

  // Every direct child of a parallel block contributes one branch, including nested groups.
  const parallelBranches = flat.filter((step) => /\/branches\/\d+$/u.test(step.path)).length;

  const budget = asOptionalRecord(doc?.budget);
  const modelPolicy = readString(doc ?? {}, "model_policy", "forbidden");
  const maxLlmCalls = budget ? readNumber(budget, "max_llm_calls", 0) : 0;
  const maxOutputTokens = budget ? readNumber(budget, "max_output_tokens", 0) : 0;
  const maxDurationSeconds = budget ? readNumber(budget, "max_duration_seconds", 60) : 60;
  const maxCostMicroUsd = budget ? readNumber(budget, "max_cost_microusd", 0) : 0;
  const costUsd = formatUsdMicros(Math.max(0, maxCostMicroUsd));

  const criticalSteps = flat.filter((s) => s.kind !== "sequence");
  const criticalPathLabels = criticalSteps.map((s) => s.label);

  return {
    totalSteps: flat.length,
    actionSteps,
    parallelGroups,
    parallelBranches,
    choiceCount,
    loopCount,
    modelPolicy,
    modelPolicyLabel:
      modelPolicy === "forbidden"
        ? t("ui.components.workflows.workflowTierPresets.sans_modele_deterministe_cd9f03")
        : t("ui.components.workflows.workflowTierPresets.ia_bornee_par_budget_39b00d"),
    maxLlmCalls,
    maxOutputTokens,
    maxDurationSeconds,
    maxCostUsd: costUsd,
    criticalPathLabels,
  };
}

// Follow only the workflow tree. Literal inputs may themselves contain kind, id and inputs.
const workflowChildKeys = [
  "steps",
  "branches",
  "cases",
  "then",
  "otherwise",
  "body",
  "after_batch",
];

function collectAllNodeIds(value: unknown, ids: Set<string>) {
  if (Array.isArray(value)) {
    value.forEach((item) => {
      collectAllNodeIds(item, ids);
    });
    return;
  }
  const rec = asOptionalRecord(value);
  if (!rec) return;
  const id = readOptionalString(rec, "id");
  if (id) ids.add(id);
  for (const key of workflowChildKeys) {
    if (Object.hasOwn(rec, key)) collectAllNodeIds(rec[key], ids);
  }
}

function makeUniqueCopyId(baseId: string, existingIds: Set<string>): string {
  const cleanBase = baseId.replace(/_copie(_\d+)?$/u, "");
  const copyId = (suffix: string) => {
    const prefix = cleanBase.slice(0, Math.max(0, 128 - suffix.length)).replace(/[._-]+$/u, "");
    return prefix ? `${prefix}${suffix}` : suffix.replace(/^_+/u, "");
  };
  let candidate = copyId("_copie");
  let counter = 2;
  while (existingIds.has(candidate)) {
    candidate = copyId(`_copie_${String(counter)}`);
    counter += 1;
  }
  existingIds.add(candidate);
  return candidate;
}

function cloneNodeWithUniqueIds(
  node: WorkflowDocument,
  existingIds: Set<string>,
): WorkflowDocument {
  const cloned = JSON.parse(JSON.stringify(node)) as WorkflowDocument;
  const copies = new Map<string, string>();
  const branchParents = new Map<string, string>();
  function rewrite(val: unknown) {
    if (Array.isArray(val)) {
      val.forEach(rewrite);
      return;
    }
    const rec = asOptionalRecord(val);
    if (!rec) return;
    // Seuls les nœuds AST (`kind` présent) doivent recevoir un nouvel ID et un suffixe `(copie)`.
    // Ne jamais renommer `operation.id` (ex. `demo.data.observe`) ni `contract_profile.id` (ex. `demo.contract.v1`),
    // sinon la validation `ValidateWorkflowDraft` rejette la capacité inconnue en 403.
    if (typeof rec.kind === "string") {
      if (typeof rec.id === "string" && rec.id.length > 0) {
        const before = rec.id;
        if (rec.kind === "parallel" && Array.isArray(rec.branches)) {
          for (const child of rec.branches as unknown[]) {
            const branchId = readOptionalString(asOptionalRecord(child) ?? {}, "id");
            if (branchId) branchParents.set(branchId, before);
          }
        }
        const after = makeUniqueCopyId(before, existingIds);
        copies.set(before, after);
        rec.id = after;
      }
      const inputs = asOptionalRecord(rec.inputs);
      if (inputs) {
        if (typeof inputs.label === "string" && !inputs.label.endsWith("(copie)")) {
          inputs.label = `${inputs.label} (copie)`;
        } else {
          const labelBinding = asOptionalRecord(inputs.label);
          if (
            labelBinding &&
            typeof labelBinding.value === "string" &&
            !labelBinding.value.endsWith("(copie)")
          ) {
            labelBinding.value = `${labelBinding.value} (copie)`;
          }
        }
      }
    }
    for (const key of workflowChildKeys) {
      if (Object.hasOwn(rec, key)) rewrite(rec[key]);
    }
  }
  rewrite(cloned);
  return remapWorkflowReferences(cloned, copies, branchParents) as WorkflowDocument;
}

function pointerParts(path: string): string[] {
  return path.startsWith("/body")
    ? path
        .slice(1)
        .split("/")
        .map((key) => key.replaceAll("~1", "/").replaceAll("~0", "~"))
    : [];
}

function atPointer(value: unknown, keys: readonly string[]): unknown {
  let current = value;
  for (const key of keys) {
    if (Array.isArray(current)) current = current[Number(key)];
    else {
      const rec = asOptionalRecord(current);
      current = rec && Object.hasOwn(rec, key) ? rec[key] : undefined;
    }
  }
  return current;
}

function replaceAtPointer(value: unknown, keys: readonly string[], replacement: unknown): unknown {
  const key = keys[0];
  if (key === undefined) return replacement;
  if (Array.isArray(value)) {
    return value.map((child: unknown, index) =>
      String(index) === key ? replaceAtPointer(child, keys.slice(1), replacement) : child,
    );
  }
  const rec = asOptionalRecord(value);
  if (!rec || !Object.hasOwn(rec, key)) return value;
  return { ...rec, [key]: replaceAtPointer(rec[key], keys.slice(1), replacement) };
}

export function duplicateWorkflowStepAtPath(
  doc: WorkflowDocument,
  path: string,
): { readonly document: WorkflowDocument; readonly insertedPath: string } | null {
  if (path === "/body") return null;
  const keys = pointerParts(path);
  if (keys.length < 2) return null;
  const target = asOptionalRecord(atPointer(doc, keys));
  if (!target) return null;

  const existingIds = new Set<string>();
  collectAllNodeIds(doc.body, existingIds);
  const cloned = cloneNodeWithUniqueIds(target, existingIds);

  const parentKeys = keys.slice(0, -1);
  const lastKey = keys[keys.length - 1] ?? "";
  const parent = atPointer(doc, parentKeys);

  let updatedDoc: WorkflowDocument;
  let insertedPath: string;
  if (Array.isArray(parent)) {
    if (parentKeys.at(-1) === "branches" && !canAddWorkflowBranch(parent.length)) return null;
    const parentItems: readonly unknown[] = parent;
    const idx = Number(lastKey);
    if (!Number.isSafeInteger(idx) || idx < 0 || idx >= parentItems.length) return null;
    const nextArray: unknown[] = [
      ...parentItems.slice(0, idx + 1),
      cloned,
      ...parentItems.slice(idx + 1),
    ];
    updatedDoc = replaceAtPointer(doc, parentKeys, nextArray) as WorkflowDocument;
    insertedPath = `/${[...parentKeys, String(idx + 1)].map(escapePointerSegment).join("/")}`;
  } else {
    const seqId = makeUniqueCopyId(`seq_${readString(target, "id", "copie")}`, existingIds);
    updatedDoc = replaceAtPointer(doc, keys, {
      id: seqId,
      kind: "sequence",
      steps: [target, cloned],
    }) as WorkflowDocument;
    insertedPath = `${path}/steps/1`;
  }

  const budget = asOptionalRecord(updatedDoc.budget);
  const flatCount = flattenWorkflowSteps(updatedDoc).length;
  const staticBound = estimateStaticStepActivations(updatedDoc.body);
  if (budget) {
    const prevActivations = readNumber(budget, "max_step_activations", 25);
    updatedDoc = {
      ...updatedDoc,
      budget: {
        ...budget,
        max_step_activations: Math.max(
          prevActivations,
          flatCount * 4,
          suggestedActivations(staticBound),
        ),
      },
    };
  }
  return { document: updatedDoc, insertedPath };
}

export function moveWorkflowStepAtPath(
  doc: WorkflowDocument,
  path: string,
  direction: -1 | 1,
): { readonly document: WorkflowDocument; readonly movedPath: string } | null {
  const updated = moveWorkflowNode(doc, path, direction);
  if (updated === doc) return null;
  const parts = path.split("/");
  const idx = Number(parts.at(-1));
  if (!Number.isSafeInteger(idx)) return null;
  parts[parts.length - 1] = String(idx + direction);
  return { document: updated, movedPath: parts.join("/") };
}

export function parseImportedWorkflowJson(
  rawText: string,
):
  | { readonly ok: true; readonly document: WorkflowDocument; readonly formattedJson: string }
  | { readonly ok: false; readonly error: string } {
  const trimmed = rawText.trim();
  if (!trimmed) {
    return {
      ok: false,
      error: t("ui.components.workflows.workflowTierPresets.collez_ou_chargez_d_abord_un_a507a1"),
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (err) {
    const message =
      err instanceof Error
        ? err.message
        : t("ui.components.workflows.workflowTierPresets.syntaxe_json_invalide");
    return {
      ok: false,
      error: t("ui.components.workflows.workflowTierPresets.json_invalide_detail", {
        p0: message,
      }),
    };
  }
  const rec = asOptionalRecord(parsed);
  if (!rec) {
    return {
      ok: false,
      error: t("ui.components.workflows.workflowTierPresets.le_workflow_importe_doit_etr_368dc4"),
    };
  }
  const schema = readOptionalString(rec, "schema_version");
  if (!schema || !schema.startsWith("unleash.workflow.")) {
    return {
      ok: false,
      error: t("ui.components.workflows.workflowTierPresets.champ_schema_version_attendu"),
    };
  }
  if (!readOptionalString(rec, "workflow_id")) {
    return {
      ok: false,
      error: t("ui.components.workflows.workflowTierPresets.champ_workflow_id_requis"),
    };
  }
  const body = asOptionalRecord(rec.body);
  if (!body || !readOptionalString(body, "kind")) {
    return {
      ok: false,
      error: t("ui.components.workflows.workflowTierPresets.champ_body_kind_requis"),
    };
  }
  if (!asOptionalRecord(rec.completion)) {
    return {
      ok: false,
      error: t("ui.components.workflows.workflowTierPresets.champ_completion_requis_cond_428bef"),
    };
  }
  return {
    ok: true,
    document: rec,
    formattedJson: JSON.stringify(rec, null, 2),
  };
}
