// SPDX-License-Identifier: Apache-2.0

import { operationToTauriCommand } from "../ipc/tauriBridge";
import type { OperationKind, OperationName, SpaceId } from "../ipc/types";
import { t } from "../i18n";

export type ParityGroupId =
  | "PAR-OVERVIEW-01"
  | "PAR-OVERVIEW-02"
  | "PAR-OVERVIEW-03"
  | "PAR-OVERVIEW-04"
  | "PAR-OVERVIEW-05"
  | "PAR-ONBOARDING-01"
  | "PAR-AGENTS-01"
  | "PAR-AGENTS-02"
  | "PAR-AGENTS-03"
  | "PAR-AGENTS-04"
  | "PAR-AGENTS-05"
  | "PAR-CONVERSATIONS-01"
  | "PAR-CONVERSATIONS-02"
  | "PAR-CONVERSATIONS-03"
  | "PAR-CONVERSATIONS-04"
  | "PAR-CONVERSATIONS-05"
  | "PAR-WORKSPACES-01"
  | "PAR-WORKSPACES-02"
  | "PAR-WORKSPACES-03"
  | "PAR-WORKSPACES-04"
  | "PAR-WORKSPACES-05"
  | "PAR-WORKFLOWS-01"
  | "PAR-WORKFLOWS-02"
  | "PAR-WORKFLOWS-03"
  | "PAR-WORKFLOWS-04"
  | "PAR-WORKFLOWS-05"
  | "PAR-AUTOMATION-01"
  | "PAR-AUTOMATION-02"
  | "PAR-AUTOMATION-03"
  | "PAR-AUTOMATION-04"
  | "PAR-AUTOMATION-05"
  | "PAR-AUTOMATION-06"
  | "PAR-SKILLS-01"
  | "PAR-SKILLS-02"
  | "PAR-SKILLS-03"
  | "PAR-SKILLS-04"
  | "PAR-SKILLS-05"
  | "PAR-KNOWLEDGE-01"
  | "PAR-KNOWLEDGE-02"
  | "PAR-KNOWLEDGE-03"
  | "PAR-KNOWLEDGE-04"
  | "PAR-KNOWLEDGE-05"
  | "PAR-ACTIVITY-01"
  | "PAR-ACTIVITY-02"
  | "PAR-ACTIVITY-03"
  | "PAR-ACTIVITY-04"
  | "PAR-ACTIVITY-05"
  | "PAR-REPORTS-01"
  | "PAR-REPORTS-02"
  | "PAR-REPORTS-03"
  | "PAR-REPORTS-04"
  | "PAR-REPORTS-05"
  | "PAR-SETTINGS-01"
  | "PAR-SETTINGS-02"
  | "PAR-SETTINGS-03"
  | "PAR-SETTINGS-04"
  | "PAR-SETTINGS-05"
  | "PAR-LOCAL-01";

export type SpaceComponentName =
  | "OverviewSpace"
  | "AgentsSpace"
  | "MissionsSpace"
  | "WorkspacesSpace"
  | "WorkflowsSpace"
  | "AutomationsSpace"
  | "StudioSpace"
  | "KnowledgeSpace"
  | "TerminalsSpace"
  | "ReportsSpace"
  | "ConnectorsSpace"
  | "SettingsSpace";

export type MappedOperation = {
  readonly operation: OperationName;
  readonly kind: OperationKind;
  readonly tauriCommand: string;
};

export type ParityGroupDefinition = {
  readonly id: ParityGroupId;
  readonly spaceId: SpaceId;
  readonly component: SpaceComponentName;
  readonly title: string;
  readonly operations: readonly MappedOperation[];
};

export type SpaceDefinition = {
  readonly id: SpaceId;
  readonly contractId: string;
  readonly label: string;
  readonly navSubtitle?: string;
  readonly groupCountLabel: string;
  readonly description: string;
  readonly shortcut: string;
  readonly primaryComponent: SpaceComponentName;
  readonly parityGroupIds: readonly ParityGroupId[];
};

function mapOps(
  entries: ReadonlyArray<readonly [OperationName, OperationKind]>,
): readonly MappedOperation[] {
  return entries.map(([operation, kind]) => ({
    operation,
    kind,
    tauriCommand: operationToTauriCommand(operation),
  }));
}

export const PARITY_GROUPS: readonly ParityGroupDefinition[] = [
  {
    id: "PAR-OVERVIEW-01",
    spaceId: "overview",
    component: "OverviewSpace",
    get title() {
      return t("ui.spaces.registry.projets_goals_missions_capac_390282");
    },
    operations: mapOps([
      ["CreateProject", "command"],
      ["GetGoal", "query"],
      ["GetMission", "query"],
      ["GetOverview", "query"],
      ["GetProject", "query"],
      ["GetStateSnapshot", "query"],
      ["ListGoals", "query"],
      ["ListMissions", "query"],
      ["ListProjects", "query"],
      ["ReviseProject", "command"],
    ]),
  },
  {
    id: "PAR-OVERVIEW-02",
    spaceId: "overview",
    component: "OverviewSpace",
    get title() {
      return t("ui.spaces.registry.goals_mandat_et_decision_de__966d8e");
    },
    operations: mapOps([
      ["CreateGoal", "command"],
      ["GetGoal", "query"],
      ["RecordGoalDecision", "command"],
      ["ReviseGoal", "command"],
    ]),
  },
  {
    id: "PAR-OVERVIEW-03",
    spaceId: "overview",
    component: "OverviewSpace",
    get title() {
      return t("ui.spaces.registry.affectation_revision_et_clot_998727");
    },
    operations: mapOps([
      ["AssignMission", "command"],
      ["GetMission", "query"],
      ["ListDependencies", "query"],
      ["RecordMissionDecision", "command"],
      ["ReviseMission", "command"],
    ]),
  },
  {
    id: "PAR-OVERVIEW-04",
    spaceId: "overview",
    component: "OverviewSpace",
    get title() {
      return t("ui.spaces.registry.pause_reprise_et_annulation__7bca2a");
    },
    operations: mapOps([
      ["CancelMission", "command"],
      ["GetCommandReceipt", "query"],
      ["GetOperation", "query"],
      ["PauseMission", "command"],
      ["ResumeMission", "command"],
    ]),
  },
  {
    id: "PAR-OVERVIEW-05",
    spaceId: "overview",
    component: "OverviewSpace",
    get title() {
      return t("ui.spaces.registry.alertes_decisions_en_attente_939d48");
    },
    operations: mapOps([
      ["GetCommandReceipt", "query"],
      ["GetDecision", "query"],
      ["GetOperation", "query"],
      ["ListAlerts", "query"],
      ["ListDecisions", "query"],
    ]),
  },
  {
    id: "PAR-ONBOARDING-01",
    spaceId: "overview",
    component: "AutomationsSpace",
    get title() {
      return t("ui.spaces.registry.demarrage_guide_q_20_et_prep_33add5");
    },
    operations: mapOps([
      ["ApplyGuidedSetup", "command"],
      ["CreateGuidedSetupDraft", "command"],
      ["GetGuidedSetupDraft", "query"],
      ["GetGuidedSetupValidation", "query"],
      ["GetOverview", "query"],
      ["GetSetupPreview", "query"],
      ["ListGuidedTemplates", "query"],
      ["SaveGuidedSetupDraft", "command"],
      ["ValidateGuidedSetup", "command"],
    ]),
  },
  {
    id: "PAR-AGENTS-01",
    spaceId: "agents",
    component: "AgentsSpace",
    get title() {
      return t("ui.spaces.registry.hierarchie_n_2_n_1_n_roles_s_ac6cb4");
    },
    operations: mapOps([
      ["CreateAgent", "command"],
      ["GetAgent", "query"],
      ["GetRoleVersion", "query"],
      ["GetSkillVersion", "query"],
      ["ListAgents", "query"],
    ]),
  },
  {
    id: "PAR-AGENTS-02",
    spaceId: "agents",
    component: "AgentsSpace",
    title: "Invocations, tentatives, dormance, file et affectation",
    operations: mapOps([
      ["AssignTask", "command"],
      ["GetAgent", "query"],
      ["GetInvocation", "query"],
      ["ListInvocations", "query"],
    ]),
  },
  {
    id: "PAR-AGENTS-03",
    spaceId: "agents",
    component: "AgentsSpace",
    get title() {
      return t("ui.spaces.registry.lignee_contexte_transmis_com_d4d9de");
    },
    operations: mapOps([
      ["CompareContexts", "query"],
      ["ExportBundle", "command"],
      ["GetContextManifest", "query"],
      ["GetInvocationManifest", "query"],
      ["RequestContextCompaction", "command"],
    ]),
  },
  {
    id: "PAR-AGENTS-04",
    spaceId: "agents",
    component: "AgentsSpace",
    get title() {
      return t("ui.spaces.registry.fil_de_conversation_et_visib_07cbda");
    },
    operations: mapOps([
      ["GetConversation", "query"],
      ["GetMessage", "query"],
      ["SendHumanMessage", "command"],
    ]),
  },
  {
    id: "PAR-AGENTS-05",
    spaceId: "agents",
    component: "AgentsSpace",
    get title() {
      return t("ui.spaces.registry.pause_reprise_reaffectation__8ff406");
    },
    operations: mapOps([
      ["GetProcess", "query"],
      ["PauseMission", "command"],
      ["RequestAgentReassignment", "command"],
      ["RequestInterruption", "command"],
      ["ResumeMission", "command"],
    ]),
  },
  {
    id: "PAR-CONVERSATIONS-01",
    spaceId: "conversations",
    component: "MissionsSpace",
    get title() {
      return t("ui.spaces.registry.liste_lecture_et_recherche_d_d4ee55");
    },
    operations: mapOps([
      ["GetConversation", "query"],
      ["ListConversations", "query"],
      ["SearchConversations", "query"],
    ]),
  },
  {
    id: "PAR-CONVERSATIONS-02",
    spaceId: "conversations",
    component: "MissionsSpace",
    get title() {
      return t("ui.spaces.registry.composition_multiligne_n_1_n_0822d5");
    },
    operations: mapOps([
      ["GetMessage", "query"],
      ["SendHumanMessage", "command"],
    ]),
  },
  {
    id: "PAR-CONVERSATIONS-03",
    spaceId: "conversations",
    component: "MissionsSpace",
    get title() {
      return t("ui.spaces.registry.citations_document_snapshot__0eb73d");
    },
    operations: mapOps([
      ["GetDecision", "query"],
      ["GetReportSnapshot", "query"],
      ["GetResource", "query"],
      ["GetSnapshot", "query"],
      ["ReadEvidence", "query"],
      ["SendHumanMessage", "command"],
    ]),
  },
  {
    id: "PAR-CONVERSATIONS-04",
    spaceId: "conversations",
    component: "MissionsSpace",
    get title() {
      return t("ui.spaces.registry.revisions_de_mission_et_deci_afa549");
    },
    operations: mapOps([
      ["GetDecision", "query"],
      ["ListDecisions", "query"],
      ["RecordGoalDecision", "command"],
      ["RecordMissionDecision", "command"],
      ["ReviseMission", "command"],
    ]),
  },
  {
    id: "PAR-CONVERSATIONS-05",
    spaceId: "conversations",
    component: "MissionsSpace",
    get title() {
      return t("ui.spaces.registry.brouillon_local_recu_apres_c_0399d7");
    },
    operations: mapOps([
      ["GetCommandReceipt", "query"],
      ["GetMessage", "query"],
      ["SendHumanMessage", "command"],
    ]),
  },
  {
    id: "PAR-WORKSPACES-01",
    spaceId: "workspaces",
    component: "WorkspacesSpace",
    get title() {
      return t("ui.spaces.registry.lots_espaces_de_travail_depe_b43d0e");
    },
    operations: mapOps([
      ["GetDependency", "query"],
      ["GetWorkspace", "query"],
      ["ListDependencies", "query"],
      ["ListWorkspaces", "query"],
    ]),
  },
  {
    id: "PAR-WORKSPACES-02",
    spaceId: "workspaces",
    component: "WorkspacesSpace",
    get title() {
      return t("ui.spaces.registry.branches_worktrees_snapshots_da00d9");
    },
    operations: mapOps([
      ["GetSnapshot", "query"],
      ["GetWorkspace", "query"],
      ["GetWorktree", "query"],
      ["ListWorktrees", "query"],
      ["RetireWorktree", "command"],
    ]),
  },
  {
    id: "PAR-WORKSPACES-03",
    spaceId: "workspaces",
    component: "WorkspacesSpace",
    get title() {
      return t("ui.spaces.registry.diff_integral_et_comparaison_2fd43b");
    },
    operations: mapOps([
      ["GetSnapshot", "query"],
      ["GetWorkspaceDiff", "query"],
    ]),
  },
  {
    id: "PAR-WORKSPACES-04",
    spaceId: "workspaces",
    component: "WorkspacesSpace",
    get title() {
      return t("ui.spaces.registry.preparation_et_publication_d_e086ab");
    },
    operations: mapOps([
      ["GetIntegration", "query"],
      ["PrepareIntegration", "command"],
      ["PublishIntegration", "command"],
    ]),
  },
  {
    id: "PAR-WORKSPACES-05",
    spaceId: "workspaces",
    component: "WorkspacesSpace",
    get title() {
      return t("ui.spaces.registry.coordination_des_dependances_04c26e");
    },
    operations: mapOps([
      ["DiscoverResources", "command"],
      ["GetDependency", "query"],
      ["RecordDiscoveryDecision", "command"],
      ["RequestDependency", "command"],
    ]),
  },
  {
    id: "PAR-WORKFLOWS-01",
    spaceId: "workflows",
    component: "WorkflowsSpace",
    get title() {
      return t("ui.spaces.registry.catalogue_workflow_versions__ae76da");
    },
    operations: mapOps([
      ["GetVersionDiff", "query"],
      ["GetWorkflowVersion", "query"],
      ["ListVersionUsages", "query"],
      ["ListWorkflows", "query"],
    ]),
  },
  {
    id: "PAR-WORKFLOWS-02",
    spaceId: "workflows",
    component: "WorkflowsSpace",
    get title() {
      return t("ui.spaces.registry.creation_et_edition_de_broui_465908");
    },
    operations: mapOps([
      ["CreateWorkflowDraft", "command"],
      ["DraftWorkflowFromIntent", "command"],
      ["GetWorkflowDraft", "query"],
      ["ReadArtifact", "query"],
      ["SaveWorkflowDraft", "command"],
    ]),
  },
  {
    id: "PAR-WORKFLOWS-03",
    spaceId: "workflows",
    component: "WorkflowsSpace",
    title: "Normalisation, validation et diagnostics du workflow",
    operations: mapOps([
      ["GetWorkflowValidation", "query"],
      ["NormalizeWorkflowDraft", "command"],
      ["ValidateWorkflowDraft", "command"],
    ]),
  },
  {
    id: "PAR-WORKFLOWS-04",
    spaceId: "workflows",
    component: "WorkflowsSpace",
    get title() {
      return t("ui.spaces.registry.simulation_deterministe_et_l_5390d0");
    },
    operations: mapOps([
      ["GetWorkflowSimulation", "query"],
      ["SimulateWorkflow", "command"],
    ]),
  },
  {
    id: "PAR-WORKFLOWS-05",
    spaceId: "workflows",
    component: "WorkflowsSpace",
    title: "Publication et cycle de vie des Runs",
    operations: mapOps([
      ["AcceptStep", "command"],
      ["BindRole", "command"],
      ["CancelRun", "command"],
      ["CreateRun", "command"],
      ["GetBinding", "query"],
      ["GetRun", "query"],
      ["ListRuns", "query"],
      ["PauseRun", "command"],
      ["PublishWorkflowVersion", "command"],
      ["RequestCorrection", "command"],
      ["ResumeRun", "command"],
      ["StartRun", "command"],
    ]),
  },
  {
    id: "PAR-AUTOMATION-01",
    spaceId: "workflows",
    component: "AutomationsSpace",
    get title() {
      return t("ui.spaces.registry.catalogue_des_procedures_reu_476848");
    },
    operations: mapOps([
      ["GetAutomationVersion", "query"],
      ["GetVersionDiff", "query"],
      ["ListVersionUsages", "query"],
      ["SearchAutomations", "query"],
    ]),
  },
  {
    id: "PAR-AUTOMATION-02",
    spaceId: "workflows",
    component: "AutomationsSpace",
    get title() {
      return t("ui.spaces.registry.brouillons_et_apprentissage__ade9cc");
    },
    operations: mapOps([
      ["CreateAutomationDraft", "command"],
      ["GetAutomationDraft", "query"],
      ["LearnAutomation", "command"],
      ["SaveAutomationDraft", "command"],
    ]),
  },
  {
    id: "PAR-AUTOMATION-03",
    spaceId: "workflows",
    component: "AutomationsSpace",
    get title() {
      return t("ui.spaces.registry.import_csv_mapping_et_valida_ef3ba2");
    },
    operations: mapOps([
      ["GetAutomationDataRevision", "query"],
      ["ImportAutomationData", "command"],
      ["ValidateAutomationData", "command"],
    ]),
  },
  {
    id: "PAR-AUTOMATION-04",
    spaceId: "workflows",
    component: "AutomationsSpace",
    get title() {
      return t("ui.spaces.registry.validation_evaluation_dry_ru_c324e9");
    },
    operations: mapOps([
      ["DeprecateAutomationVersion", "command"],
      ["EvaluateAutomationDraft", "command"],
      ["GetAutomationEvaluation", "query"],
      ["PublishAutomationVersion", "command"],
      ["RevokeAutomationVersion", "command"],
      ["ValidateAutomationDraft", "command"],
    ]),
  },
  {
    id: "PAR-SKILLS-01",
    spaceId: "skills",
    component: "StudioSpace",
    get title() {
      return t("ui.spaces.registry.recherche_et_inspection_des__ed2bfb");
    },
    operations: mapOps([
      ["GetRoleVersion", "query"],
      ["GetSkillVersion", "query"],
      ["ListVersionUsages", "query"],
      ["SearchRoles", "query"],
      ["SearchSkills", "query"],
    ]),
  },
  {
    id: "PAR-SKILLS-02",
    spaceId: "skills",
    component: "StudioSpace",
    get title() {
      return t("ui.spaces.registry.decouverte_prealable_et_edit_49a3a1");
    },
    operations: mapOps([
      ["AttachDiscoveryReceipt", "command"],
      ["CreateSkillDraft", "command"],
      ["DiscoverResources", "command"],
      ["GetSkillDraft", "query"],
      ["RecordDiscoveryDecision", "command"],
      ["SaveSkillDraft", "command"],
    ]),
  },
  {
    id: "PAR-SKILLS-03",
    spaceId: "skills",
    component: "StudioSpace",
    get title() {
      return t("ui.spaces.registry.creation_et_composition_de_b_e38f7e");
    },
    operations: mapOps([
      ["CreateRoleDraft", "command"],
      ["GetRoleDraft", "query"],
      ["SaveRoleDraft", "command"],
    ]),
  },
  {
    id: "PAR-SKILLS-04",
    spaceId: "skills",
    component: "StudioSpace",
    get title() {
      return t("ui.spaces.registry.validation_de_contrats_evalu_cfe8bd");
    },
    operations: mapOps([
      ["GetEvaluationReport", "query"],
      ["GetVersionDiff", "query"],
      ["RequestSkillEvaluation", "command"],
      ["ValidateRole", "command"],
      ["ValidateSkill", "command"],
    ]),
  },
  {
    id: "PAR-SKILLS-05",
    spaceId: "skills",
    component: "StudioSpace",
    get title() {
      return t("ui.spaces.registry.publication_depreciation_rev_ebf294");
    },
    operations: mapOps([
      ["DeprecateRoleVersion", "command"],
      ["DeprecateSkillVersion", "command"],
      ["ExportBundle", "command"],
      ["ListVersionUsages", "query"],
      ["PublishRoleVersion", "command"],
      ["PublishSkillVersion", "command"],
      ["RevokeRoleVersion", "command"],
      ["RevokeSkillVersion", "command"],
    ]),
  },
  {
    id: "PAR-KNOWLEDGE-01",
    spaceId: "knowledge",
    component: "KnowledgeSpace",
    get title() {
      return t("ui.spaces.registry.recherche_connaissance_fraic_c927a7");
    },
    operations: mapOps([
      ["DiscoverResources", "command"],
      ["SearchKnowledge", "query"],
    ]),
  },
  {
    id: "PAR-KNOWLEDGE-02",
    spaceId: "knowledge",
    component: "KnowledgeSpace",
    get title() {
      return t("ui.spaces.registry.symboles_dependances_snapsho_585666");
    },
    operations: mapOps([
      ["DeclareWorkIntent", "command"],
      ["GetDependency", "query"],
      ["GetSnapshot", "query"],
      ["ListDependencies", "query"],
      ["SearchKnowledge", "query"],
    ]),
  },
  {
    id: "PAR-KNOWLEDGE-03",
    spaceId: "knowledge",
    component: "KnowledgeSpace",
    get title() {
      return t("ui.spaces.registry.exploration_previsualisation_ed0026");
    },
    operations: mapOps([
      ["BrowseResources", "query"],
      ["GetResource", "query"],
      ["PreviewResource", "query"],
      ["ReadArtifact", "query"],
      ["SearchResources", "query"],
    ]),
  },
  {
    id: "PAR-KNOWLEDGE-04",
    spaceId: "knowledge",
    component: "KnowledgeSpace",
    get title() {
      return t("ui.spaces.registry.pin_portee_documentaire_veil_d816c6");
    },
    operations: mapOps([
      ["AssignDocumentScope", "command"],
      ["AssignResource", "command"],
      ["ConfigureWatch", "command"],
      ["ListAssignments", "query"],
      ["RefreshResource", "command"],
      ["RemoveAssignment", "command"],
    ]),
  },
  {
    id: "PAR-KNOWLEDGE-05",
    spaceId: "knowledge",
    component: "KnowledgeSpace",
    get title() {
      return t("ui.spaces.registry.recus_discoveryreceipt_prove_f063b6");
    },
    operations: mapOps([
      ["AttachDiscoveryReceipt", "command"],
      ["CompareContexts", "query"],
      ["GetContextManifest", "query"],
      ["GetDiscoveryReceipt", "query"],
      ["ReadArtifact", "query"],
      ["RecordDiscoveryDecision", "command"],
      ["RequestDependency", "command"],
    ]),
  },
  {
    id: "PAR-ACTIVITY-01",
    spaceId: "activity",
    component: "TerminalsSpace",
    get title() {
      return t("ui.spaces.registry.timeline_filtree_et_instanta_f8f981");
    },
    operations: mapOps([
      ["GetActivitySnapshot", "query"],
      ["SearchEvents", "query"],
    ]),
  },
  {
    id: "PAR-ACTIVITY-02",
    spaceId: "activity",
    component: "TerminalsSpace",
    get title() {
      return t("ui.spaces.registry.abonnement_flux_curseur_ratt_72568b");
    },
    operations: mapOps([
      ["GetCommandReceipt", "query"],
      ["GetOperation", "query"],
      ["GetStateSnapshot", "query"],
      ["SubscribeEvents", "stream"],
    ]),
  },
  {
    id: "PAR-ACTIVITY-03",
    spaceId: "activity",
    component: "TerminalsSpace",
    get title() {
      return t("ui.spaces.registry.inventaire_des_processus_ger_751dca");
    },
    operations: mapOps([
      ["DiscoverTerminals", "query"],
      ["ExportBundle", "command"],
      ["GetProcess", "query"],
      ["ListProcesses", "query"],
      ["ReadTerminalLog", "query"],
    ]),
  },
  {
    id: "PAR-ACTIVITY-04",
    spaceId: "activity",
    component: "TerminalsSpace",
    get title() {
      return t("ui.spaces.registry.controle_des_terminaux_et_re_b29bff");
    },
    operations: mapOps([
      ["AcquireTerminal", "command"],
      ["ReadTerminalLog", "query"],
      ["ReconcileProcess", "command"],
      ["ReleaseTerminal", "command"],
      ["ResizeTerminal", "command"],
      ["SendTerminalInput", "command"],
      ["StopProcess", "command"],
    ]),
  },
  {
    id: "PAR-ACTIVITY-05",
    spaceId: "activity",
    component: "TerminalsSpace",
    get title() {
      return t("ui.spaces.registry.inspection_croisee_git_audit_a2fe22");
    },
    operations: mapOps([
      ["GetIntegration", "query"],
      ["GetProcess", "query"],
      ["GetResource", "query"],
      ["GetSnapshot", "query"],
      ["ReadEvidence", "query"],
      ["SearchEvents", "query"],
    ]),
  },
  {
    id: "PAR-AUTOMATION-05",
    spaceId: "activity",
    component: "TerminalsSpace",
    get title() {
      return t("ui.spaces.registry.execution_run_automation_sup_d339af");
    },
    operations: mapOps([
      ["CancelRun", "command"],
      ["CreateRun", "command"],
      ["GetAutomationDataRevision", "query"],
      ["GetRun", "query"],
      ["PauseRun", "command"],
      ["ReconcileAction", "command"],
      ["ResolveActionOutcome", "command"],
      ["ResumeRun", "command"],
      ["StartRun", "command"],
    ]),
  },
  {
    id: "PAR-REPORTS-01",
    spaceId: "reports",
    component: "ReportsSpace",
    get title() {
      return t("ui.spaces.registry.catalogue_des_rapports_n_n_1_d4737c");
    },
    operations: mapOps([
      ["GetGoal", "query"],
      ["GetMission", "query"],
      ["GetReportSnapshot", "query"],
      ["ListReports", "query"],
    ]),
  },
  {
    id: "PAR-REPORTS-02",
    spaceId: "reports",
    component: "ReportsSpace",
    get title() {
      return t("ui.spaces.registry.lecture_integrale_perimetre__e3381d");
    },
    operations: mapOps([
      ["GetDecision", "query"],
      ["GetReportSnapshot", "query"],
    ]),
  },
  {
    id: "PAR-REPORTS-03",
    spaceId: "reports",
    component: "ReportsSpace",
    get title() {
      return t("ui.spaces.registry.comparaison_historique_des_r_431ea1");
    },
    operations: mapOps([
      ["CompareReports", "query"],
      ["GetDecision", "query"],
      ["GetSnapshot", "query"],
      ["GetVersionDiff", "query"],
    ]),
  },
  {
    id: "PAR-REPORTS-04",
    spaceId: "reports",
    component: "ReportsSpace",
    get title() {
      return t("ui.spaces.registry.ouverture_des_preuves_source_b31748");
    },
    operations: mapOps([
      ["GetResource", "query"],
      ["GetSnapshot", "query"],
      ["ReadArtifact", "query"],
      ["ReadEvidence", "query"],
    ]),
  },
  {
    id: "PAR-REPORTS-05",
    spaceId: "reports",
    component: "ReportsSpace",
    get title() {
      return t("ui.spaces.registry.creation_de_snapshot_et_expo_3b327f");
    },
    operations: mapOps([
      ["CreateReportSnapshot", "command"],
      ["ExportBundle", "command"],
      ["ExportReport", "command"],
      ["ReadArtifact", "query"],
    ]),
  },
  {
    id: "PAR-AUTOMATION-06",
    spaceId: "reports",
    component: "ReportsSpace",
    get title() {
      return t("ui.spaces.registry.resultats_par_ligne_derive_e_83e4a7");
    },
    operations: mapOps([
      ["CreateReportSnapshot", "command"],
      ["CreateRun", "command"],
      ["ExportReport", "command"],
      ["GetAutomationEvaluation", "query"],
      ["GetReportSnapshot", "query"],
      ["GetRun", "query"],
      ["GetVersionDiff", "query"],
      ["ReadArtifact", "query"],
      ["ReadEvidence", "query"],
      ["ReconcileAction", "command"],
      ["RepairAutomation", "command"],
      ["ResolveActionOutcome", "command"],
    ]),
  },
  {
    id: "PAR-SETTINGS-01",
    spaceId: "settings",
    component: "SettingsSpace",
    get title() {
      return t("ui.spaces.registry.profils_fournisseurs_referen_a7c0ea");
    },
    operations: mapOps([
      ["BeginSecretImport", "command"],
      ["GetProviderProfile", "query"],
      ["GetSecretReferenceStatus", "query"],
      ["ListProviderProfiles", "query"],
      ["RevokeSecretReference", "command"],
      ["SetProviderProfile", "command"],
      ["SetSecretReference", "command"],
      ["TestProviderProfile", "command"],
    ]),
  },
  {
    id: "PAR-SETTINGS-02",
    spaceId: "settings",
    component: "ConnectorsSpace",
    get title() {
      return t("ui.spaces.registry.connecteurs_documentaires_go_07f9c7");
    },
    operations: mapOps([
      ["CancelAccountConnection", "command"],
      ["ConnectAccount", "command"],
      ["DisconnectAccount", "command"],
      ["GetAccountConnection", "query"],
      ["GetConnectorAccount", "query"],
      ["ListConnectorAccounts", "query"],
      ["TestConnectorAccount", "command"],
    ]),
  },
  {
    id: "PAR-SETTINGS-03",
    spaceId: "settings",
    component: "SettingsSpace",
    get title() {
      return t("ui.spaces.registry.politiques_ai_guard_isolatio_9e46b6");
    },
    operations: mapOps([
      ["ConfigureGuard", "command"],
      ["ReadGuardHealth", "query"],
      ["ReadPolicySummary", "query"],
      ["RecordDeclassificationDecision", "command"],
      ["ResolveActionApproval", "command"],
      ["ResumeSubject", "command"],
      ["RevokeSubject", "command"],
      ["SetPolicy", "command"],
      ["SuspendSubject", "command"],
    ]),
  },
  {
    id: "PAR-SETTINGS-04",
    spaceId: "settings",
    component: "SettingsSpace",
    get title() {
      return t("ui.spaces.registry.pool_global_5_50_reserve_de__6f6018");
    },
    operations: mapOps([
      ["GetClientCapabilities", "query"],
      ["ReadSettings", "query"],
      ["SetProviderProfile", "command"],
      ["SetSettings", "command"],
    ]),
  },
  {
    id: "PAR-SETTINGS-05",
    spaceId: "settings",
    component: "SettingsSpace",
    get title() {
      return t("ui.spaces.registry.retention_sauvegardes_restau_0def7e");
    },
    operations: mapOps([
      ["AcquireTerminal", "command"],
      ["GetBackupManifest", "query"],
      ["GetDaemonStatus", "query"],
      ["GetHealth", "query"],
      ["InspectRecovery", "query"],
      ["PurgeHistory", "command"],
      ["ReadSettings", "query"],
      ["RebuildIndex", "command"],
      ["ReconcileAction", "command"],
      ["RequestBackup", "command"],
      ["ResolveActionOutcome", "command"],
      ["RestoreBackup", "command"],
      ["ResumeRecoveredInvocation", "command"],
      ["SetSettings", "command"],
      ["StopDaemon", "command"],
      ["ValidateBackup", "command"],
    ]),
  },
  {
    id: "PAR-LOCAL-01",
    spaceId: "settings",
    component: "SettingsSpace",
    get title() {
      return t("ui.spaces.registry.modeles_locaux_ollama_lm_stu_cdf52a");
    },
    operations: mapOps([
      ["GetProviderProfile", "query"],
      ["ListProviderProfiles", "query"],
      ["ReadSettings", "query"],
      ["SetProviderProfile", "command"],
      ["TestProviderProfile", "command"],
    ]),
  },
];

export const PARITY_GROUP_REGISTRY: Readonly<Record<ParityGroupId, ParityGroupDefinition>> =
  Object.fromEntries(PARITY_GROUPS.map((group) => [group.id, group])) as Record<
    ParityGroupId,
    ParityGroupDefinition
  >;

export const SPACE_DEFINITIONS: readonly SpaceDefinition[] = [
  {
    id: "overview",
    contractId: "UI-OVERVIEW",
    get label() {
      return t("ui.ipc.router.vue_d_ensemble_23bca7");
    },
    groupCountLabel: "6 PAR",
    get description() {
      return t("ui.spaces.registry.etat_du_service_capacite_5_5_4a20f2");
    },
    shortcut: "1",
    primaryComponent: "OverviewSpace",
    parityGroupIds: [
      "PAR-OVERVIEW-01",
      "PAR-OVERVIEW-02",
      "PAR-OVERVIEW-03",
      "PAR-OVERVIEW-04",
      "PAR-OVERVIEW-05",
      "PAR-ONBOARDING-01",
    ],
  },
  {
    id: "workspaces",
    contractId: "UI-WORKSPACES",
    get label() {
      return t("ui.ipc.router.espaces_de_travail_4ec862");
    },
    groupCountLabel: "5 PAR",
    get description() {
      return t("ui.spaces.registry.depots_git_worktrees_diffs_d_e3d5c6");
    },
    shortcut: "2",
    primaryComponent: "WorkspacesSpace",
    parityGroupIds: [
      "PAR-WORKSPACES-01",
      "PAR-WORKSPACES-02",
      "PAR-WORKSPACES-03",
      "PAR-WORKSPACES-04",
      "PAR-WORKSPACES-05",
    ],
  },
  {
    id: "agents",
    contractId: "UI-AGENTS",
    label: "Agents",
    groupCountLabel: "5 PAR",
    get description() {
      return t("ui.spaces.registry.arbre_hierarchique_n_2_n_1_n_dce7c4");
    },
    shortcut: "3",
    primaryComponent: "AgentsSpace",
    parityGroupIds: [
      "PAR-AGENTS-01",
      "PAR-AGENTS-02",
      "PAR-AGENTS-03",
      "PAR-AGENTS-04",
      "PAR-AGENTS-05",
    ],
  },
  {
    id: "conversations",
    contractId: "UI-CONVERSATIONS",
    get label() {
      return t("ui.ipc.router.missions_echanges_436dcd");
    },
    groupCountLabel: "5 PAR",
    get description() {
      return t("ui.spaces.registry.projets_missions_fils_struct_241dd1");
    },
    shortcut: "4",
    primaryComponent: "MissionsSpace",
    parityGroupIds: [
      "PAR-CONVERSATIONS-01",
      "PAR-CONVERSATIONS-02",
      "PAR-CONVERSATIONS-03",
      "PAR-CONVERSATIONS-04",
      "PAR-CONVERSATIONS-05",
    ],
  },
  {
    id: "workflows",
    contractId: "UI-WORKFLOWS",
    label: "Workflows",
    groupCountLabel: "9 PAR",
    get description() {
      return t("ui.spaces.registry.executions_de_workflow_broui_da9cac");
    },
    shortcut: "5",
    primaryComponent: "WorkflowsSpace",
    parityGroupIds: [
      "PAR-WORKFLOWS-01",
      "PAR-WORKFLOWS-02",
      "PAR-WORKFLOWS-03",
      "PAR-WORKFLOWS-04",
      "PAR-WORKFLOWS-05",
      "PAR-AUTOMATION-01",
      "PAR-AUTOMATION-02",
      "PAR-AUTOMATION-03",
      "PAR-AUTOMATION-04",
    ],
  },
  {
    id: "skills",
    contractId: "UI-SKILLS",
    get label() {
      return t("ui.spaces.StudioSpace.atelier_competences_e72167");
    },
    groupCountLabel: "5 PAR",
    get description() {
      return t("ui.spaces.registry.registre_versionne_competenc_196fec");
    },
    shortcut: "6",
    primaryComponent: "StudioSpace",
    parityGroupIds: [
      "PAR-SKILLS-01",
      "PAR-SKILLS-02",
      "PAR-SKILLS-03",
      "PAR-SKILLS-04",
      "PAR-SKILLS-05",
    ],
  },
  {
    id: "knowledge",
    contractId: "UI-KNOWLEDGE",
    get label() {
      return t("ui.ipc.router.connaissances_ca209b");
    },
    groupCountLabel: "5 PAR",
    get description() {
      return t("ui.spaces.registry.index_de_connaissance_recher_7b2032");
    },
    shortcut: "7",
    primaryComponent: "KnowledgeSpace",
    parityGroupIds: [
      "PAR-KNOWLEDGE-01",
      "PAR-KNOWLEDGE-02",
      "PAR-KNOWLEDGE-03",
      "PAR-KNOWLEDGE-04",
      "PAR-KNOWLEDGE-05",
    ],
  },
  {
    id: "activity",
    contractId: "UI-ACTIVITY",
    get label() {
      return t("nav.enterprise.activity");
    },
    groupCountLabel: "6 PAR",
    get description() {
      return t("ui.spaces.registry.chronologie_terminaux_et_pro_dd87ec");
    },
    shortcut: "8",
    primaryComponent: "TerminalsSpace",
    parityGroupIds: [
      "PAR-ACTIVITY-01",
      "PAR-ACTIVITY-02",
      "PAR-ACTIVITY-03",
      "PAR-ACTIVITY-04",
      "PAR-ACTIVITY-05",
      "PAR-AUTOMATION-05",
    ],
  },
  {
    id: "reports",
    contractId: "UI-REPORTS",
    get label() {
      return t("ui.ipc.router.rapports_db7d9f");
    },
    groupCountLabel: "6 PAR",
    get description() {
      return t("ui.spaces.registry.rapports_n_n_1_n_2_comparais_8acdab");
    },
    shortcut: "9",
    primaryComponent: "ReportsSpace",
    parityGroupIds: [
      "PAR-REPORTS-01",
      "PAR-REPORTS-02",
      "PAR-REPORTS-03",
      "PAR-REPORTS-04",
      "PAR-REPORTS-05",
      "PAR-AUTOMATION-06",
    ],
  },
  {
    id: "settings",
    contractId: "UI-SETTINGS",
    get label() {
      return t("ui.ipc.router.parametres_ef8f01");
    },
    groupCountLabel: "6 PAR",
    get description() {
      return t("ui.spaces.registry.profils_locaux_distants_poli_92aeb2");
    },
    shortcut: "0",
    primaryComponent: "SettingsSpace",
    parityGroupIds: [
      "PAR-SETTINGS-01",
      "PAR-SETTINGS-02",
      "PAR-SETTINGS-03",
      "PAR-SETTINGS-04",
      "PAR-SETTINGS-05",
      "PAR-LOCAL-01",
    ],
  },
];

export function getSpaceDefinition(spaceId: SpaceId): SpaceDefinition {
  const found = SPACE_DEFINITIONS.find((space) => space.id === spaceId);
  if (found) {
    return found;
  }
  return SPACE_DEFINITIONS[0] as SpaceDefinition;
}

export function getParityGroupsForSpace(spaceId: SpaceId): readonly ParityGroupDefinition[] {
  return PARITY_GROUPS.filter((group) => group.spaceId === spaceId);
}

export function getSpaceOperations(spaceId: SpaceId): readonly MappedOperation[] {
  const seen = new Set<OperationName>();
  const collected: MappedOperation[] = [];
  for (const group of getParityGroupsForSpace(spaceId)) {
    for (const op of group.operations) {
      if (!seen.has(op.operation)) {
        seen.add(op.operation);
        collected.push(op);
      }
    }
  }
  return collected;
}

export function getAllMappedOperations(): readonly OperationName[] {
  const seen = new Set<OperationName>();
  for (const group of PARITY_GROUPS) {
    for (const op of group.operations) {
      seen.add(op.operation);
    }
  }
  return Array.from(seen);
}
