// SPDX-License-Identifier: Apache-2.0

import { t } from "../i18n";
import { getDateTimeFormatter, getRelativeTimeFormatter } from "../i18n/formatters";
import { decodeAgentTreeNodes } from "../ipc/connectedProjections";
import type { AgentNode, TimelineEventItem } from "../ipc/types";
import {
  asRecord,
  asOptionalRecord,
  decodeRecordList,
  isValidUuid,
  readOptionalNumber,
  readOptionalString,
  readString,
} from "../spaces/shared";
import { civilDayIndex } from "../utils/civilDay";

export type HierarchyAgent = {
  node: AgentNode;
  name: string;
  projectId: string | null;
  revision: number | null;
  roleVersionId?: string | null;
  governance?: AgentGovernance | null;
  globalGovernance?: AgentGovernance | null;
};

export type AgentGovernance = {
  status: "active" | "suspended" | "revoked";
  scopeKind: "project" | "global";
  scopeId: string;
  revision: number;
  reason: string | null;
  guardPropagationState: string | null;
};

export function decodeAgentGovernance(value: unknown): AgentGovernance | null {
  const row = asOptionalRecord(value);
  if (!row) return null;
  const revision = readOptionalNumber(row, "revision");
  const scopeId = readOptionalString(row, "scope_id");
  if (
    (row.status !== "active" && row.status !== "suspended" && row.status !== "revoked") ||
    (row.scope_kind !== "project" && row.scope_kind !== "global") ||
    !scopeId ||
    revision === null
  )
    return null;
  return {
    status: row.status,
    scopeKind: row.scope_kind,
    scopeId,
    revision,
    reason: readOptionalString(row, "reason"),
    guardPropagationState: readOptionalString(row, "guard_propagation_state"),
  };
}

export const HIERARCHY_LEVELS = ["N+2", "N+1", "N"] as const;

export const LEVEL_ROLE = {
  get "N+2"() {
    return t("ui.components.hierarchyData.strategie_2594c4");
  },
  "N+1": "Pilotage",
  get N() {
    return t("ui.components.WorkflowRunPanel.execution_9b1e0b");
  },
} as const;

const ROLE_NAMES = {
  get "N+2"() {
    return t("ui.components.hierarchyData.stratege_7c97dc");
  },
  "N+1": "Responsable",
  get N() {
    return t("ui.components.hierarchyData.executant_201f04");
  },
} as const;

export function toHierarchyAgents(
  agents: readonly AgentNode[],
  metadata = new Map<
    string,
    {
      projectId: string | null;
      revision: number | null;
      roleVersionId?: string | null;
      governance?: AgentGovernance | null;
      globalGovernance?: AgentGovernance | null;
    }
  >(),
): HierarchyAgent[] {
  const count = { "N+2": 0, "N+1": 0, N: 0 };
  return agents.map((node) => {
    const knownName = node.name.trim() !== "" && node.name !== node.id && !isValidUuid(node.name);
    const ordinal = ++count[node.level];
    return {
      node,
      name: knownName ? node.name : `${ROLE_NAMES[node.level]} ${String(ordinal)}`,
      projectId: metadata.get(node.id)?.projectId ?? null,
      revision: metadata.get(node.id)?.revision ?? null,
      roleVersionId: metadata.get(node.id)?.roleVersionId ?? null,
      governance: metadata.get(node.id)?.governance ?? null,
      globalGovernance: metadata.get(node.id)?.globalGovernance ?? null,
    };
  });
}

export function decodeHierarchyAgentPage(value: unknown) {
  const records = decodeRecordList(value, ["items", "agents"]);
  const metadata = new Map(
    records.flatMap((row) => {
      const id = readOptionalString(row, "agent_id") ?? readOptionalString(row, "id");
      return id
        ? [
            [
              id,
              {
                projectId: readOptionalString(row, "project_id"),
                revision: readOptionalNumber(row, "revision"),
                roleVersionId: readOptionalString(row, "role_version_id"),
                governance: decodeAgentGovernance(row.governance),
                globalGovernance: decodeAgentGovernance(row.global_governance),
              },
            ] as const,
          ]
        : [];
    }),
  );
  return {
    items: toHierarchyAgents(decodeAgentTreeNodes(records), metadata),
    nextCursor: Array.isArray(value) ? null : readOptionalString(asRecord(value), "next_cursor"),
  };
}

export function withVisibleAncestors(
  primary: readonly HierarchyAgent[],
  candidates: readonly HierarchyAgent[],
): HierarchyAgent[] {
  const byId = new Map(candidates.map((agent) => [agent.node.id, agent]));
  const result = new Map(primary.map((agent) => [agent.node.id, agent]));
  for (const agent of primary) {
    let parentId = agent.node.parentId;
    while (parentId && !result.has(parentId)) {
      const parent = byId.get(parentId);
      if (!parent) {
        break;
      }
      result.set(parentId, parent);
      parentId = parent.node.parentId;
    }
  }
  return [...result.values()];
}

export type InvocationRow = {
  readonly id: string;
  readonly agentId: string;
  readonly sessionId: string | null;
  readonly runId: string | null;
  readonly waitReason: string | null;
  readonly state: string;
  readonly attempt: number | null;
  readonly revision: number | null;
};

export function decodeInvocations(value: unknown): InvocationRow[] {
  return decodeRecordList(value, ["items", "invocations"]).flatMap((record) => {
    const id = readOptionalString(record, "invocation_id");
    const agentId = readOptionalString(record, "agent_id");
    if (!id || !agentId) {
      return [];
    }
    return [
      {
        id,
        agentId,
        sessionId: readOptionalString(record, "session_id"),
        runId: readOptionalString(record, "run_id"),
        waitReason: readOptionalString(record, "wait_reason"),
        state: readString(record, "state", "unknown"),
        attempt: readOptionalNumber(record, "attempt"),
        revision: readOptionalNumber(record, "revision"),
      },
    ];
  });
}

const EVENT_LABELS: Readonly<Record<string, string>> = {
  get AgentCreated() {
    return t("ui.components.hierarchyData.agent_cree_135653");
  },
  get ProjectLeaderBootstrapped() {
    return t("ui.components.hierarchyData.responsable_du_projet_cree_4a8f3e");
  },
  get AgentReassignmentRequested() {
    return t("ui.components.hierarchyData.reaffectation_demandee_eb28b8");
  },
  get ApprovalRequested() {
    return t("ui.components.TimelinePanel.approbation_demandee_17830f");
  },
  get DecisionRecorded() {
    return t("ui.components.hierarchyData.decision_enregistree_6f3100");
  },
  get ActionDispatchCommitted() {
    return t("ui.components.hierarchyData.envoi_de_l_action_enregistre_4861db");
  },
  get ActionDispatchStarted() {
    return t("ui.components.hierarchyData.envoi_de_l_action_demarre_6d5754");
  },
  get ActionObservedSuccess() {
    return t("ui.components.hierarchyData.reussite_de_l_action_observe_391356");
  },
  get ActionIntentRecorded() {
    return t("ui.components.hierarchyData.intention_d_action_enregistr_529a97");
  },
  get ActionAuthorized() {
    return t("ui.components.TimelinePanel.action_autorisee_619891");
  },
  get ActionAuthorizationRequested() {
    return t("ui.components.hierarchyData.autorisation_de_l_action_dem_085637");
  },
  get ActionObserved() {
    return t("ui.components.hierarchyData.resultat_de_l_action_observe_9ecc26");
  },
  get ActionOutcomeObserved() {
    return t("ui.components.hierarchyData.resultat_de_l_action_observe_9ecc26");
  },
  get ActionOutcomeUnknown() {
    return t("ui.components.hierarchyData.resultat_de_l_action_inconnu_aced58");
  },
  get ActionReconciled() {
    return t("ui.components.hierarchyData.action_reconciliee_e61079");
  },
  get GoalCreated() {
    return t("ui.components.hierarchyData.objectif_cree_3171e4");
  },
  get HumanMessageSent() {
    return t("ui.components.hierarchyData.message_envoye_341487");
  },
  get InvocationAdmitted() {
    return t("ui.components.hierarchyData.execution_admise_5407a4");
  },
  get InvocationQueued() {
    return t("ui.components.hierarchyData.execution_mise_en_file_a595f3");
  },
  get InvocationStarted() {
    return t("ui.components.TimelinePanel.execution_demarree_73ce03");
  },
  get InvocationCompleted() {
    return t("ui.components.TimelinePanel.execution_terminee_87930a");
  },
  get InvocationFailed() {
    return t("ui.components.hierarchyData.echec_d_execution_987778");
  },
  get MissionAssigned() {
    return t("ui.components.hierarchyData.mission_affectee_81a51f");
  },
  get MissionCancelled() {
    return t("ui.components.hierarchyData.mission_annulee_642a8f");
  },
  MissionPaused: "Mission mise en pause",
  MissionResumed: "Mission reprise",
  get ProjectCreated() {
    return t("ui.components.TimelinePanel.projet_cree_5867c8");
  },
  get ProjectRevised() {
    return t("ui.components.TimelinePanel.projet_mis_a_jour_cc40b0");
  },
  get ProviderProfileConfigured() {
    return t("ui.components.hierarchyData.profil_modele_configure_34045a");
  },
  ProviderProbeAdmitted: "Test du fournisseur admis",
  get ProviderProbeCompleted() {
    return t("ui.components.hierarchyData.test_du_fournisseur_termine_594887");
  },
  get ProviderProbeFailed() {
    return t("ui.components.hierarchyData.echec_du_test_du_fournisseur_5dc994");
  },
  get ProcessStarted() {
    return t("ui.components.hierarchyData.processus_demarre_6e6e22");
  },
  get ProcessLaunchPrepared() {
    return t("ui.components.hierarchyData.lancement_du_processus_prepa_95e3be");
  },
  get ProcessStopRequested() {
    return t("ui.components.hierarchyData.arret_du_processus_demande_9824dc");
  },
  get ProcessStopObserved() {
    return t("ui.components.hierarchyData.arret_du_processus_observe_3a5a6c");
  },
  get ProcessExited() {
    return t("ui.components.hierarchyData.processus_termine_dbabc8");
  },
  get TerminalAcquired() {
    return t("ui.components.hierarchyData.controle_du_terminal_obtenu_d59f22");
  },
  get TerminalReleased() {
    return t("ui.components.hierarchyData.controle_du_terminal_libere_e14504");
  },
  get TerminalCapacityReleased() {
    return t("ui.components.hierarchyData.capacite_du_terminal_liberee_053c1d");
  },
  get TerminalInputPrepared() {
    return t("ui.components.hierarchyData.saisie_du_terminal_preparee_80d136");
  },
  get TerminalInputWritePrepared() {
    return t("ui.components.hierarchyData.ecriture_dans_le_terminal_pr_0f704d");
  },
  get WorkflowVersionPublished() {
    return t("ui.components.TimelinePanel.version_du_workflow_publiee_713a35");
  },
  get RunCreated() {
    return t("ui.components.hierarchyData.execution_du_workflow_creee_5fde6f");
  },
  get GuidedSetupDraftCreated() {
    return t("ui.components.hierarchyData.preparation_creee_af6774");
  },
  get GuidedSetupDraftApplied() {
    return t("ui.components.hierarchyData.preparation_appliquee_0fa7b5");
  },
  get RunStarted() {
    return t("ui.components.hierarchyData.workflow_lance_af9aac");
  },
  get RunCompleted() {
    return t("ui.components.hierarchyData.workflow_termine_71a228");
  },
  get RunFailed() {
    return t("ui.components.hierarchyData.echec_du_workflow_3f2c8a");
  },
  get RunBlocked() {
    return t("ui.components.hierarchyData.workflow_bloque_540545");
  },
  RunPaused: "Workflow mis en pause",
  RunResumed: "Workflow repris",
  get NodeActivated() {
    return t("ui.components.hierarchyData.etape_activee_3faf4b");
  },
  ReplayWorkerAdmitted: "Relecture admise",
  ReplayWorkerQueued: "Relecture mise en file",
  get ReplayWorkerStarted() {
    return t("ui.components.hierarchyData.relecture_demarree_7aa676");
  },
  get ReplayWorkerEnded() {
    return t("ui.components.hierarchyData.relecture_terminee_827cd8");
  },
  get ReplayWorkerCheckpointed() {
    return t("ui.components.hierarchyData.point_de_reprise_de_relectur_4d50ed");
  },
  get RunCancelRequested() {
    return t("ui.components.hierarchyData.annulation_du_workflow_deman_ea52b5");
  },
  get RunTerminated() {
    return t("ui.components.hierarchyData.workflow_arrete_721a39");
  },
  get BundleExported() {
    return t("ui.components.hierarchyData.paquet_exporte_fd0d98");
  },
  get SourceSnapshotCaptured() {
    return t("ui.components.hierarchyData.instantane_de_source_cree_e207f2");
  },
  get IndexGenerationPublished() {
    return t("ui.components.hierarchyData.index_de_recherche_publie_6617ae");
  },
  get RoleEvaluationCompleted() {
    return t("ui.components.hierarchyData.evaluation_du_role_terminee_610db9");
  },
  get RoleValidationCompleted() {
    return t("ui.components.hierarchyData.validation_du_role_terminee_ab0e3f");
  },
  get AutomationDraftCreated() {
    return t("ui.components.hierarchyData.brouillon_d_automatisation_c_9fbdcf");
  },
  get AutomationDataImported() {
    return t("ui.components.hierarchyData.donnees_d_automatisation_imp_cab4cb");
  },
  get AutomationDataValidated() {
    return t("ui.components.hierarchyData.donnees_d_automatisation_val_8a201f");
  },
  get AutomationEvaluationCompleted() {
    return t("ui.components.hierarchyData.evaluation_de_l_automatisati_8c8541");
  },
  get AutomationValidationCompleted() {
    return t("ui.components.hierarchyData.validation_de_l_automatisati_3a6e34");
  },
  get AutomationVersionPublished() {
    return t("ui.components.hierarchyData.automatisation_publiee_751608");
  },
  get GuidedSetupApplied() {
    return t("ui.components.hierarchyData.configuration_guidee_appliqu_d6d358");
  },
  get GuidedSetupDraftSaved() {
    return t("ui.components.hierarchyData.configuration_guidee_enregis_346bc4");
  },
  get GuidedSetupValidated() {
    return t("ui.components.hierarchyData.configuration_guidee_validee_72fb1b");
  },
  get WorkflowDraftCreatedFromIntent() {
    return t("ui.components.hierarchyData.brouillon_de_workflow_prepar_f6a18f");
  },
  get TaskAssigned() {
    return t("ui.components.hierarchyData.tache_affectee_63091c");
  },
  get ReportSnapshotCreated() {
    return t("ui.components.hierarchyData.instantane_de_rapport_cree_6e36cd");
  },
  get RoleVersionPublished() {
    return t("ui.components.HierarchyDiagram.role_publie_8bb2bc");
  },
  get RoleValidated() {
    return t("ui.components.hierarchyData.role_valide_638435");
  },
  get RoleDraftCreated() {
    return t("ui.components.hierarchyData.brouillon_de_role_cree_134f11");
  },
  get SkillVersionPublished() {
    return t("ui.components.hierarchyData.competence_publiee_b31182");
  },
  get SkillValidated() {
    return t("ui.components.hierarchyData.competence_validee_c4b5ac");
  },
  get SkillDraftCreated() {
    return t("ui.components.hierarchyData.brouillon_de_competence_cree_287217");
  },
  get DiscoveryReceiptRecorded() {
    return t("ui.components.hierarchyData.recherche_prise_en_compte_71fd89");
  },
  get DiscoveryQueryExecuted() {
    return t("ui.components.hierarchyData.recherche_effectuee_353bfc");
  },
  get DiscoveryQueryRecorded() {
    return t("ui.components.hierarchyData.recherche_enregistree_0af305");
  },
  get WorkIntentDeclared() {
    return t("ui.components.hierarchyData.intention_de_travail_enregis_0805e0");
  },
  get SubjectSuspended() {
    return t("ui.components.hierarchyData.acces_suspendu_d5df1a");
  },
  get SubjectResumed() {
    return t("ui.components.hierarchyData.acces_retabli_6898d4");
  },
  get SubjectRevoked() {
    return t("ui.components.hierarchyData.acces_revoque_b94d44");
  },
};

export function eventLabel({ envelope }: TimelineEventItem): string {
  const known = Object.hasOwn(EVENT_LABELS, envelope.event_type)
    ? EVENT_LABELS[envelope.event_type]
    : undefined;
  if (known) return known;
  const excerpt =
    readOptionalString(envelope.payload, "title") ??
    readOptionalString(envelope.payload, "summary") ??
    readOptionalString(envelope.payload, "reason");
  if (excerpt) {
    return `${t("events.projectEvent")} · ${excerpt}`;
  }
  return t("events.projectEvent");
}

export function eventDescription({ envelope }: TimelineEventItem): string | null {
  return (
    readOptionalString(envelope.payload, "title") ??
    readOptionalString(envelope.payload, "summary") ??
    readOptionalString(envelope.payload, "reason")
  );
}

export function eventRelatesToAgent({ envelope }: TimelineEventItem, agentId: string): boolean {
  return [
    envelope.aggregate_id,
    envelope.payload.agent_id,
    envelope.payload.recipient_agent_id,
    envelope.payload.organization_parent_id,
    envelope.payload.created_by_agent_id,
    envelope.payload.owner_agent_id,
    envelope.payload.leader_agent_id,
    envelope.payload.source_agent_id,
    envelope.payload.target_agent_id,
    envelope.payload.sender_agent_id,
    envelope.payload.subject_kind === "agent" ? envelope.payload.subject_id : null,
    envelope.actor_ref === `agent:${agentId}` ? agentId : null,
  ].includes(agentId);
}

export function eventDate(occurredAt: string): { relative: string; exact: string } | null {
  const timestamp = Date.parse(occurredAt);
  if (!Number.isFinite(timestamp)) {
    return null;
  }
  const relativeTimeFmt = getRelativeTimeFormatter("hierarchy-rel", { numeric: "auto" });
  const absoluteTimeFmt = getDateTimeFormatter("hierarchy-abs", {
    dateStyle: "medium",
    timeStyle: "short",
  });
  const nowMs = Date.now();
  const elapsedMinutes = Math.round((timestamp - nowMs) / 60_000);
  const magnitude = Math.abs(elapsedMinutes);
  const relative =
    magnitude < 1
      ? t("time.justNowCap")
      : magnitude < 60
        ? relativeTimeFmt.format(elapsedMinutes, "minute")
        : magnitude < 1_440
          ? relativeTimeFmt.format(Math.round(elapsedMinutes / 60), "hour")
          : relativeTimeFmt.format(civilDayIndex(timestamp) - civilDayIndex(nowMs), "day");
  return { relative, exact: absoluteTimeFmt.format(timestamp) };
}
export type MissionRow = {
  id: string;
  projectId: string;
  title: string;
  state: string;
  revision: number;
  ownerRef: string;
  ownerEpoch: number;
  leaderAgentId: string | null;
  ownerAgentId: string | null;
};

export function decodeMissionRows(value: unknown): MissionRow[] {
  return decodeRecordList(value, ["items", "missions"]).flatMap((record) => {
    const id = readOptionalString(record, "mission_id");
    const revision = readOptionalNumber(record, "revision");
    if (!id || revision === null) return [];
    const ownerRef = readString(record, "owner_ref", "user");
    return [
      {
        id,
        projectId: readString(record, "project_id", ""),
        title: readString(record, "title", ""),
        state: readString(record, "state", "unknown"),
        revision,
        ownerRef,
        ownerEpoch: readOptionalNumber(record, "owner_epoch") ?? 0,
        leaderAgentId: readOptionalString(record, "leader_agent_id"),
        ownerAgentId: record.owner_kind === "agent" ? ownerRef : null,
      },
    ];
  });
}

export function missionTitle(
  mission: MissionRow,
  index: number,
  projectName: string | undefined,
): string {
  const title = mission.title.trim();
  if (title && title !== mission.id && !isValidUuid(title)) return title;
  return projectName
    ? `Mission ${String(index + 1)} · ${projectName}`
    : `Mission ${String(index + 1)}`;
}
