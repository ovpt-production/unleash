// SPDX-License-Identifier: Apache-2.0

import { useEffect, useMemo, useRef, useState } from "react";
import { Button } from "react-aria-components";
import { SmartField } from "../components/SmartField";
import { workflowStateLabel } from "../components/workflows/workflowGraphModel";
import { isWorkspaceScopedMultiTenant, useRuntimeContext } from "../ipc/runtimeContext";
import type { GuiQueryInput, TransportAdapter } from "../ipc/types";
import { useIpcRead } from "../ipc/useIpcRead";
import { CatalogDetails, CatalogSteps, branchLabel, dateLabel } from "./catalogPresentation";
import {
  CommandFeedbackBox,
  asOptionalRecord,
  decodeRecordList,
  isValidUuid,
  readOptionalNumber,
  readOptionalString,
  readString,
  useSpaceCommand,
} from "./shared";
import { t, useI18n } from "../i18n";
import { UiCheckbox } from "../components/ui/UiCheckbox";

export type GitObjectId = { readonly format: "sha1" | "sha256"; readonly hex: string };
export type WorktreeRow = {
  readonly path: string;
  readonly worktreeId: string | null;
  readonly headOid: GitObjectId | null;
  readonly branchRef: string | null;
  readonly dirty: string;
  readonly ownership: string;
};

const strategies = [
  {
    value: "ff_only",
    label: "Avance simple",
    description: "Avance de la branche sans nouveau commit de fusion",
  },
  {
    value: "merge_commit_or_ff",
    label: "Fusion",
    get description() {
      return t("ui.spaces.WorkspaceIntegration.fusion_avec_commit_si_necess_f55797");
    },
  },
  { value: "rebase_then_ff", label: "Rebasage puis avance simple" },
];

function decodeRuns(value: unknown) {
  return decodeRecordList(value, ["items", "runs"]).flatMap((record) => {
    const id = readOptionalString(record, "run_id");
    const missionId = readOptionalString(record, "mission_id");
    if (!id || !missionId) return [];
    const startedAtMs =
      readOptionalNumber(record, "started_at_ms") ?? readOptionalNumber(record, "created_at_ms");
    return [
      {
        id,
        missionId,
        workflow: readString(record, "workflow_version_id", "Workflow"),
        state: readString(record, "state", "unknown"),
        purpose: readOptionalString(record, "purpose"),
        startedAtMs,
      },
    ];
  });
}

function decodeMissions(value: unknown) {
  return decodeRecordList(value, ["items", "missions"]).flatMap((record) => {
    const id = readOptionalString(record, "mission_id");
    if (!id) return [];
    const title = readOptionalString(record, "title");
    return [
      {
        id,
        title: title && title !== id ? title : "Mission sans titre",
        state: readOptionalString(record, "state"),
      },
    ];
  });
}

function decodePolicyVersion(value: unknown): string | null {
  const summary = asOptionalRecord(value);
  const policy =
    asOptionalRecord(summary?.project_policy) ?? asOptionalRecord(summary?.global_policy);
  return policy ? readOptionalString(policy, "policy_version") : null;
}

const INTEGRATION_CANDIDATE_PREFIX = "integration-candidate:";

type ManualRunDetails = {
  readonly runId: string | null;
  readonly missionId: string | null;
  readonly state: string | null;
  readonly purpose: string | null;
};

function decodeManualRun(value: unknown): ManualRunDetails | null {
  const rec = asOptionalRecord(value);
  if (!rec) return null;
  return {
    runId: readOptionalString(rec, "run_id"),
    missionId: readOptionalString(rec, "mission_id"),
    state: readOptionalString(rec, "state"),
    purpose: readOptionalString(rec, "purpose"),
  };
}

function isEligibleIntegrationRun(
  state: string | null,
  purpose: string | null,
  missionState: string | null | undefined,
): boolean {
  if (state !== null && state !== "running") return false;
  if (purpose !== null && purpose !== "operational") return false;
  if (missionState != null && missionState !== "active") return false;
  return true;
}

function extractIntegrationCandidateId(receipt: {
  readonly result_ref?: string | null;
  readonly aggregate_id: string;
}): string | null {
  if (typeof receipt.result_ref === "string") {
    const trimmedRef = receipt.result_ref.trim();
    if (trimmedRef.startsWith(INTEGRATION_CANDIDATE_PREFIX)) {
      const extracted = trimmedRef.slice(INTEGRATION_CANDIDATE_PREFIX.length).trim();
      return extracted.length > 0 ? extracted : null;
    }
  }
  const fallback = receipt.aggregate_id.trim();
  return fallback.length > 0 ? fallback : null;
}

async function resolveWorktreeRevision(
  transport: TransportAdapter,
  projectId: string,
  repoId: string,
  worktreeId: string,
  knownRevision: number | null | undefined,
): Promise<number | null> {
  if (typeof knownRevision === "number" && Number.isFinite(knownRevision)) {
    return knownRevision;
  }
  try {
    const response = await transport.executeQuery("GetWorktree", {
      project_id: projectId,
      payload: { worktree_id: worktreeId, repo_id: repoId },
    });
    const rec = asOptionalRecord(response.result);
    const id = rec ? readOptionalString(rec, "worktree_id") : null;
    const rev = rec ? readOptionalNumber(rec, "revision") : null;
    const state = rec ? readOptionalString(rec, "state") : null;
    if (
      rev !== null &&
      (id === null || id === worktreeId) &&
      (state === null || state !== "retired")
    ) {
      return rev;
    }
    return knownRevision === undefined ? 1 : null;
  } catch {
    return knownRevision === undefined ? 1 : null;
  }
}

// AUI-3420 : valider longueur et alphabet hexadécimal selon GitObjectId (40 pour SHA-1, 64 pour SHA-256).
export function isValidGitObjectIdHex(raw: string, format: GitObjectId["format"]): boolean {
  const trimmed = raw.trim();
  const expectedLength = format === "sha256" ? 64 : 40;
  return trimmed.length === expectedLength && /^[0-9a-f]+$/i.test(trimmed);
}

export function WorkspaceIntegration({
  transport,
  activeProject,
  activeRepoId,
  source,
  sourceRevision,
  worktrees,
  attempt,
  defaultBranch,
  onChange,
  onPrepared,
}: {
  transport: TransportAdapter;
  activeProject: string;
  activeRepoId: string;
  source: WorktreeRow;
  sourceRevision?: number | null;
  worktrees: readonly WorktreeRow[];
  attempt: number;
  defaultBranch: string | null;
  onChange: () => void;
  onPrepared: (id: string) => void;
}) {
  useI18n();
  const runtime = useRuntimeContext();
  const workspaceScoped = isWorkspaceScopedMultiTenant(runtime);
  const readOnlySession = runtime.remoteSession?.read_only === true;
  const [localReadAttempt, setLocalReadAttempt] = useState(0);
  const effectiveAttempt = attempt + localReadAttempt;
  const request = useMemo<GuiQueryInput>(
    () => ({ project_id: activeProject, payload: {} }),
    [activeProject],
  );
  const runsRead = useIpcRead(transport, "ListRuns", request, decodeRuns, effectiveAttempt);
  const missionsRead = useIpcRead(
    transport,
    "ListMissions",
    request,
    decodeMissions,
    effectiveAttempt,
  );
  const policyRead = useIpcRead(
    transport,
    "ReadPolicySummary",
    workspaceScoped ? null : request,
    decodePolicyVersion,
    effectiveAttempt,
  );
  const missions =
    missionsRead.state === "ready" ? missionsRead.data : (missionsRead.previousData ?? []);
  const runs = (runsRead.state === "ready" ? runsRead.data : (runsRead.previousData ?? [])).filter(
    (run) => {
      const mission = missions.find((item) => item.id === run.missionId);
      return isEligibleIntegrationRun(run.state, run.purpose, mission?.state);
    },
  );
  const observedPolicy = policyRead.state === "ready" ? policyRead.data : policyRead.previousData;

  const [selectedRunId, setSelectedRunId] = useState<string | null>(null);
  const [manualRunMode, setManualRunMode] = useState(false);
  const [advancedRunId, setAdvancedRunId] = useState("");
  const [advancedMissionId, setAdvancedMissionId] = useState<string | null>(null);
  const [manualMissionId, setManualMissionId] = useState("");
  const [manualPolicy, setManualPolicy] = useState("");
  const [targetEntry, setTargetEntry] = useState<string | null>(null);
  const [manualTarget, setManualTarget] = useState<{ ref: string; hex: string } | null>(null);
  const [strategy, setStrategy] = useState("ff_only");
  const [prepared, setPrepared] = useState<{
    id: string;
    revision: number;
    target: string;
    selection: string;
  } | null>(null);
  const [retireAfterPublish, setRetireAfterPublish] = useState(false);
  const [oneClickBusy, setOneClickBusy] = useState(false);
  const [retireAfterError, setRetireAfterError] = useState<string | null>(null);
  const mountedRef = useRef(true);
  const isMounted = () => mountedRef.current;
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const submitted = useRef<{ target: string; selection: string } | null>(null);
  const command = useSpaceCommand(transport, (operation, receipt) => {
    if (operation === "PrepareIntegration" && receipt.state === "completed" && submitted.current) {
      const candidateId = extractIntegrationCandidateId(receipt);
      if (candidateId) {
        setPrepared({
          id: candidateId,
          revision: receipt.new_revision,
          ...submitted.current,
        });
        onPrepared(candidateId);
      }
    }
    if (operation === "PublishIntegration") setPrepared(null);
    onChange();
  });

  const observedDefault = defaultBranch ? branchLabel(defaultBranch) : null;
  const sourceName = source.branchRef
    ? branchLabel(source.branchRef)
    : t("ui.spaces.WorkspaceIntegration.commit_detache_bacd9e");
  const baseTarget = observedDefault && observedDefault !== sourceName ? observedDefault : "";
  const target = targetEntry ?? baseTarget;
  const targetName = branchLabel(target.trim());
  const targetRef = targetName ? `refs/heads/${targetName}` : "";
  const branchNames = [
    ...new Set(
      [
        ...(baseTarget ? [baseTarget] : []),
        ...worktrees.flatMap((item) => (item.branchRef ? [branchLabel(item.branchRef)] : [])),
      ].filter((name) => name !== sourceName),
    ),
  ];
  const targetWorktree = worktrees.find((item) => item.branchRef === targetRef);
  const targetOid = targetWorktree?.headOid;
  const expectedOidFormat: GitObjectId["format"] =
    targetOid?.format ?? source.headOid?.format ?? "sha1";
  const expectedOidLength = expectedOidFormat === "sha256" ? 64 : 40;
  const hex = manualTarget?.ref === targetRef ? manualTarget.hex : (targetOid?.hex ?? "");
  const trimmedHex = hex.trim();
  const hexValid = isValidGitObjectIdHex(trimmedHex, expectedOidFormat);
  const hexInvalid = trimmedHex.length > 0 && !hexValid;

  const latestRunningRun = useMemo(() => {
    if (runs.length === 0) return undefined;
    return [...runs].sort((a, b) => (b.startedAtMs ?? 0) - (a.startedAtMs ?? 0))[0];
  }, [runs]);
  const selectedRun = manualRunMode
    ? undefined
    : (runs.find((run) => run.id === selectedRunId) ??
      (!advancedRunId && selectedRunId === null ? latestRunningRun : undefined));
  const runId = selectedRun?.id ?? advancedRunId.trim();
  // AUI-3421 : lorsque l’exécution est saisie manuellement, relire GetRun pour en retrouver la mission.
  const manualRunRequest = useMemo<GuiQueryInput | null>(
    () =>
      !selectedRun && isValidUuid(runId)
        ? { project_id: activeProject, payload: { run_id: runId } }
        : null,
    [activeProject, runId, selectedRun],
  );
  const manualRunRead = useIpcRead(
    transport,
    "GetRun",
    manualRunRequest,
    decodeManualRun,
    effectiveAttempt,
  );
  const manualRunPending = Boolean(manualRunRequest && manualRunRead.state === "loading");
  const manualRunData =
    manualRunRequest && manualRunRead.state === "ready" ? manualRunRead.data : null;
  const manualRunMismatch = Boolean(manualRunData?.runId && manualRunData.runId !== runId);
  const manualRunMission = manualRunData?.missionId
    ? missions.find((item) => item.id === manualRunData.missionId)
    : undefined;
  const manualRunIneligible = Boolean(
    manualRunData &&
    !manualRunMismatch &&
    !isEligibleIntegrationRun(manualRunData.state, manualRunData.purpose, manualRunMission?.state),
  );
  const resolvedRunMissionId =
    manualRunData && !manualRunMismatch && !manualRunIneligible ? manualRunData.missionId : null;
  const trimmedManualMissionId = manualMissionId.trim();
  const missionId =
    selectedRun?.missionId ??
    resolvedRunMissionId ??
    advancedMissionId ??
    missions[0]?.id ??
    (isValidUuid(trimmedManualMissionId) ? trimmedManualMissionId : null);
  const manualMissionInvalid =
    !selectedRun &&
    !resolvedRunMissionId &&
    missions.length === 0 &&
    trimmedManualMissionId.length > 0 &&
    !isValidUuid(trimmedManualMissionId);
  const policyVersion = observedPolicy ?? manualPolicy.trim();
  const busy = command.state.kind === "submitting";
  // AUI-0826 : bloquer toute nouvelle préparation ou publication tant qu'une issue reste incertaine/réessayable.
  const commandBlocked =
    command.state.kind === "outcome_unknown" ||
    command.state.kind === "retryable" ||
    command.state.kind === "stale_lineage";
  const canPrepare = Boolean(
    !readOnlySession &&
    !commandBlocked &&
    !manualRunPending &&
    !manualRunMismatch &&
    !manualRunIneligible &&
    targetRef &&
    source.headOid &&
    hexValid &&
    missionId &&
    isValidUuid(runId) &&
    policyVersion &&
    !busy,
  );
  const selection = JSON.stringify([
    source.headOid?.hex,
    targetRef,
    trimmedHex,
    missionId,
    runId,
    strategy,
    policyVersion,
  ]);
  const matchPrepared = prepared?.selection === selection;
  const missingRequirements: string[] = [];
  if (readOnlySession) missingRequirements.push("session en lecture seule");
  if (command.state.kind === "outcome_unknown")
    missingRequirements.push(
      t("ui.spaces.WorkspaceIntegration.reconciliation_du_recu_prece_2bdf3a"),
    );
  if (command.state.kind === "retryable")
    missingRequirements.push(
      t("ui.spaces.WorkspaceIntegration.reprise_securisee_de_la_dema_b4325e"),
    );
  if (command.state.kind === "stale_lineage")
    missingRequirements.push("actualisation de la session du service requise");
  if (!targetRef) missingRequirements.push("branche cible");
  if (!trimmedHex) {
    missingRequirements.push("empreinte du commit cible");
  } else if (!hexValid) {
    missingRequirements.push(
      t("ui.spaces.WorkspaceIntegration.empreinte_p0_valide_p1_carac_13be06", {
        p0: expectedOidFormat.toUpperCase(),
        p1: String(expectedOidLength),
      }),
    );
  }
  if (!isValidUuid(runId))
    missingRequirements.push(t("ui.spaces.WorkspaceIntegration.execution_active_uuid_7cd529"));
  if (manualRunPending) missingRequirements.push(t("m323.workspaces.integrationRunResolving"));
  if (manualRunMismatch) missingRequirements.push(t("m323.workspaces.integrationRunMismatch"));
  if (manualRunIneligible) missingRequirements.push(t("m323.workspaces.integrationRunIneligible"));
  if (!missionId)
    missingRequirements.push(t("ui.spaces.WorkspaceIntegration.mission_associee_e232b6"));
  if (!policyVersion) missingRequirements.push("version de politique");

  // AUI-0827 : compter les exécutions par mission pour distinguer deux exécutions concurrentes d'une même mission.
  const missionRunCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const run of runs) {
      counts.set(run.missionId, (counts.get(run.missionId) ?? 0) + 1);
    }
    return counts;
  }, [runs]);

  const runOptions = runs.map((run, index) => {
    const missionTitle =
      missions.find((mission) => mission.id === run.missionId)?.title ??
      t("ui.components.WorkflowRunPanel.execution_p0_cc1a0b", { p0: String(index + 1) });
    const hasDuplicateMission = (missionRunCounts.get(run.missionId) ?? 0) > 1;
    const shortId = `#${run.id.slice(0, 8)}`;
    const started = run.startedAtMs !== null ? dateLabel(run.startedAtMs) : null;
    const descParts = [workflowStateLabel(run.state), run.workflow, shortId];
    if (started) descParts.push(started);
    return {
      value: run.id,
      label: hasDuplicateMission ? `${missionTitle} · ${run.workflow} (${shortId})` : missionTitle,
      description: descParts.join(" · "),
      keywords: [run.id, run.workflow, run.state, missionTitle],
    };
  });

  const runsError = runsRead.state === "error";
  const missionsError = missionsRead.state === "error";

  return (
    <CatalogDetails title={t("ui.spaces.WorkspaceIntegration.preparer_une_integration_527eb1")}>
      <CatalogSteps
        labels={[sourceName, targetName || "Branche cible", "Publication"]}
        label={t("ui.spaces.WorkspaceIntegration.source_destination_et_public_90c7b6")}
        activeStep={matchPrepared ? 2 : 1}
      />
      {/* AUI-0825 : distinguer explicitement une erreur de lecture ListRuns / ListMissions d'une liste vide */}
      {runsError || missionsError ? (
        <div className="space-error-box" role="alert" data-testid="integration-reads-error">
          <div>
            {runsError ? (
              <p>
                {t("ui.spaces.WorkspaceIntegration.impossible_de_lire_les_execu_a4395c")}{" "}
                {runsRead.previousData !== undefined
                  ? t("ui.spaces.WorkspaceIntegration.donnees_anterieures_conserve_998413")
                  : "."}
              </p>
            ) : null}
            {missionsError ? (
              <p>
                {t("ui.spaces.WorkspaceIntegration.impossible_de_lire_les_missi_ecc77f")}{" "}
                {missionsRead.previousData !== undefined
                  ? t("ui.spaces.WorkspaceIntegration.donnees_anterieures_conserve_998413")
                  : "."}
              </p>
            ) : null}
          </div>
          <Button
            className="control-button"
            onPress={() => {
              setLocalReadAttempt((value) => value + 1);
            }}
            data-testid="workspace-integration-btn-reessayer-la-lecture"
          >
            {t("ui.components.ProviderProfilesPanel.reessayer_la_lecture_709fcc")}{" "}
          </Button>
        </div>
      ) : null}
      <div className="catalog-fields">
        {!manualRunMode ? (
          <SmartField
            label={t("ui.spaces.WorkspaceIntegration.execution_du_workflow_1d92d2")}
            options={runOptions}
            value={selectedRun?.id ?? ""}
            onValueChange={(id) => {
              setSelectedRunId(id);
              if (id) setAdvancedRunId("");
            }}
            clearable
            loading={runsRead.state === "loading"}
            emptyMessage={
              runsError
                ? t("ui.spaces.WorkspaceIntegration.lecture_des_executions_en_ec_08e1fb")
                : t("ui.spaces.WorkspaceIntegration.aucune_execution_operationne_b50976")
            }
            testId="workspace-integration-field-execution-du-workflow"
          />
        ) : null}
        {/* AUI-3418 : bascule explicite entre sélection dans la liste et saisie manuelle, indépendante de targetOid. */}
        {runs.length > 0 ? (
          <div className="space-actions">
            <Button
              className="control-button"
              onPress={() => {
                setManualRunMode((prev) => {
                  const next = !prev;
                  if (next) {
                    setSelectedRunId("");
                  } else {
                    setAdvancedRunId("");
                  }
                  return next;
                });
              }}
              data-testid="workspace-integration-btn-choisir-dans-la-liste-des-ex"
            >
              {manualRunMode
                ? t("ui.spaces.WorkspaceIntegration.choisir_dans_la_liste_des_ex_106232")
                : t("ui.spaces.WorkspaceIntegration.saisir_une_execution_hors_li_f972a4")}
            </Button>
          </div>
        ) : null}
        <SmartField
          label={t("ui.spaces.WorkspaceIntegration.branche_cible_b36b9f")}
          placeholder={t("ui.spaces.WorkspaceIntegration.choisir_ou_saisir_une_branch_ad7ee3")}
          options={branchNames.map((name) => ({ value: name, label: name }))}
          value={target}
          onValueChange={setTargetEntry}
          allowCustomValue
          testId="workspace-integration-field-branche-cible"
        />
        <SmartField
          label={t("ui.spaces.WorkspaceIntegration.strategie_d_integration_c51b1f")}
          options={strategies}
          value={strategy}
          onValueChange={setStrategy}
          testId="workspace-integration-field-strategie-d-integration"
        />
        {targetRef && !targetOid ? (
          <label className="space-field">
            <span>{t("ui.spaces.WorkspaceIntegration.oid_cible_attendu_9f6199")}</span>
            <input
              className="control-input mono"
              placeholder={t("ui.spaces.WorkspaceIntegration.empreinte_p0_p1_caracteres_h_079392", {
                p0: expectedOidFormat.toUpperCase(),
                p1: String(expectedOidLength),
              })}
              aria-invalid={hexInvalid || undefined}
              value={hex}
              onChange={(event) => {
                setManualTarget({ ref: targetRef, hex: event.currentTarget.value });
              }}
              data-testid="workspace-integration-input-invalide"
            />
            {hexInvalid ? (
              <span className="space-error-box" role="alert" data-testid="integration-oid-error">
                {t("ui.spaces.terminals.BackupsPanel.empreinte_82d723")}{" "}
                {expectedOidFormat.toUpperCase()}{" "}
                {t("ui.spaces.WorkspaceIntegration.invalide_53a4b4")} {String(expectedOidLength)}{" "}
                {t("ui.spaces.WorkspaceIntegration.caracteres_hexadecimaux_0_9__3cbc1a")}{" "}
              </span>
            ) : null}
          </label>
        ) : null}
        {manualRunMode || (!selectedRun && runs.length === 0) ? (
          <label className="space-field">
            <span>{t("ui.spaces.WorkspaceIntegration.identifiant_de_l_execution_u_3e64c5")}</span>
            <input
              className="control-input mono"
              placeholder="00000000-0000-4000-8000-000000000000"
              value={advancedRunId}
              onChange={(event) => {
                setAdvancedRunId(event.currentTarget.value);
              }}
              data-testid="workspace-integration-input-item-l470"
            />
          </label>
        ) : null}
        {!selectedRun && manualRunRequest && manualRunRead.state === "loading" ? (
          <p
            className="catalog-caption"
            role="status"
            data-testid="workspace-integration-alert-recherche-de-la-mission-asso"
          >
            {t("ui.spaces.WorkspaceIntegration.recherche_de_la_mission_asso_b120c3")}{" "}
          </p>
        ) : null}
        {!selectedRun && (manualRunMismatch || manualRunIneligible) ? (
          <p
            className="space-error-box"
            role="alert"
            data-testid="workspace-integration-manual-run-alert"
          >
            {manualRunMismatch
              ? t("m323.workspaces.integrationRunMismatch")
              : t("m323.workspaces.integrationRunIneligible")}
          </p>
        ) : null}
        {!selectedRun && resolvedRunMissionId ? (
          <p className="catalog-caption" data-testid="integration-resolved-mission">
            {t("ui.spaces.WorkspaceIntegration.mission_resolue_depuis_l_exe_a58378")}{" "}
            <code className="mono">{resolvedRunMissionId}</code>
          </p>
        ) : null}
        {!selectedRun && !resolvedRunMissionId && missions.length > 1 ? (
          <SmartField
            label={t("ui.spaces.WorkspaceIntegration.mission_de_l_execution_4790c9")}
            options={missions.map((mission) => ({ value: mission.id, label: mission.title }))}
            value={missionId ?? ""}
            onValueChange={(value) => {
              setAdvancedMissionId(value || null);
            }}
            testId="workspace-integration-field-mission-de-l-execution"
          />
        ) : null}
        {/* AUI-3421 : lorsque aucune mission n’est chargée et que GetRun n’en a pas résolu, proposer un champ explicite. */}
        {!selectedRun && !resolvedRunMissionId && missions.length === 0 ? (
          <div className="space-stack">
            <label className="space-field">
              <span>{t("ui.spaces.WorkspaceIntegration.identifiant_de_la_mission_as_f5dd16")}</span>
              <input
                className="control-input mono"
                placeholder="00000000-0000-4000-8000-000000000000"
                aria-invalid={manualMissionInvalid || undefined}
                value={manualMissionId}
                onChange={(event) => {
                  setManualMissionId(event.currentTarget.value);
                }}
                data-testid="workspace-integration-input-item-l506"
              />
            </label>
            {manualMissionInvalid ? (
              <p
                className="space-error-box"
                role="alert"
                data-testid="workspace-integration-alert-identifiant-de-mission-inval"
              >
                {t("ui.spaces.WorkspaceIntegration.identifiant_de_mission_inval_8b1dfc")}{" "}
              </p>
            ) : (
              <p className="catalog-caption">
                {t("ui.spaces.WorkspaceIntegration.aucune_mission_disponible_da_95cd02")}{" "}
              </p>
            )}
          </div>
        ) : null}
        {!observedPolicy && (workspaceScoped || policyRead.state !== "loading") ? (
          <label className="space-field">
            <span>{t("ui.spaces.WorkspaceIntegration.version_de_politique_attendu_4110ab")}</span>
            <input
              className="control-input"
              placeholder={t("ui.spaces.WorkspaceIntegration.ex_v1_6f123d")}
              value={manualPolicy}
              onChange={(event) => {
                setManualPolicy(event.currentTarget.value);
              }}
              data-testid="workspace-integration-input-item-l530"
            />
          </label>
        ) : null}
      </div>
      {targetWorktree && targetWorktree.path !== source.path ? (
        <p className="catalog-caption">
          {t("ui.spaces.WorkspaceIntegration.la_branche_cible_est_ouverte_1880dc")}{" "}
        </p>
      ) : null}
      {/* AUI-3418 : ne rendre le volet technique que lorsqu’au moins un champ y est effectivement affiché. */}
      {targetOid ? (
        <CatalogDetails
          title={t("ui.spaces.WorkspaceIntegration.details_techniques_de_l_inte_cc8ea4")}
        >
          <div className="catalog-fields">
            <label className="space-field">
              <span>{t("ui.spaces.WorkspaceIntegration.oid_cible_attendu_9f6199")}</span>
              <input
                className="control-input mono"
                aria-invalid={hexInvalid || undefined}
                value={hex}
                onChange={(event) => {
                  setManualTarget({ ref: targetRef, hex: event.currentTarget.value });
                }}
                data-testid="workspace-integration-input-invalide-2"
              />
              {hexInvalid ? (
                <span className="space-error-box" role="alert" data-testid="integration-oid-error">
                  {t("ui.spaces.terminals.BackupsPanel.empreinte_82d723")}{" "}
                  {expectedOidFormat.toUpperCase()}{" "}
                  {t("ui.spaces.WorkspaceIntegration.invalide_53a4b4")} {String(expectedOidLength)}{" "}
                  {t("ui.spaces.WorkspaceIntegration.caracteres_hexadecimaux_0_9__3cbc1a")}{" "}
                </span>
              ) : null}
            </label>
          </div>
        </CatalogDetails>
      ) : null}
      <div className="space-stack">
        {source.worktreeId ? (
          <label className="space-checkbox">
            <UiCheckbox
              data-testid="workspace-integrate-retire-after"
              checked={retireAfterPublish}
              disabled={readOnlySession || busy || oneClickBusy}
              onChange={(e) => {
                setRetireAfterPublish(e.currentTarget.checked);
              }}
            />
            <span>{t("m321.workspaces.integrateRetireAfter")}</span>
          </label>
        ) : null}
      </div>
      <div className="space-actions">
        <Button
          className="control-button control-button-primary"
          data-testid="workspace-integrate-one-click"
          isDisabled={!canPrepare || oneClickBusy}
          isPending={oneClickBusy}
          onPress={() => {
            if (!source.headOid || !missionId || !canPrepare || oneClickBusy) return;
            setOneClickBusy(true);
            setRetireAfterError(null);
            submitted.current = { target: targetRef, selection };
            void (async () => {
              try {
                const prepReceipt = await command.submitReceipt("PrepareIntegration", {
                  projectId: activeProject,
                  payload: {
                    repo_id: activeRepoId,
                    mission_id: missionId,
                    source_oid: source.headOid,
                    target_ref: targetRef,
                    expected_target_oid: {
                      format: expectedOidFormat,
                      hex: trimmedHex,
                    },
                    strategy,
                    workflow_run_id: runId,
                    policy_version: policyVersion,
                    required_validation_ids: [],
                  },
                });
                if (!isMounted() || !prepReceipt || prepReceipt.state !== "completed") return;
                const candidateId = extractIntegrationCandidateId(prepReceipt);
                if (!candidateId) return;
                const pubReceipt = await command.submitReceipt("PublishIntegration", {
                  projectId: activeProject,
                  aggregateId: candidateId,
                  expectedRevision: prepReceipt.new_revision,
                  payload: { target_ref: targetRef },
                });
                if (
                  isMounted() &&
                  pubReceipt &&
                  pubReceipt.state === "completed" &&
                  retireAfterPublish &&
                  source.worktreeId
                ) {
                  const resolvedRevision = await resolveWorktreeRevision(
                    transport,
                    activeProject,
                    activeRepoId,
                    source.worktreeId,
                    sourceRevision,
                  );
                  if (!isMounted()) return;
                  if (resolvedRevision === null) {
                    setRetireAfterError(t("m323.workspaces.integrationRetireAfterFailed"));
                    return;
                  }
                  const retireReceipt = await command.submitReceipt("RetireWorktree", {
                    projectId: activeProject,
                    aggregateId: source.worktreeId,
                    expectedRevision: resolvedRevision,
                    payload: { worktree_id: source.worktreeId, reason: "Retired after publish" },
                  });
                  if (isMounted() && (!retireReceipt || retireReceipt.state !== "completed")) {
                    setRetireAfterError(t("m323.workspaces.integrationRetireAfterFailed"));
                  }
                }
              } finally {
                if (isMounted()) {
                  setOneClickBusy(false);
                }
              }
            })();
          }}
        >
          {t("m321.workspaces.integrateOneClick", { branch: targetName || "main" })}
        </Button>
        <Button
          className="control-button"
          isDisabled={!canPrepare}
          onPress={() => {
            if (!source.headOid || !missionId || !canPrepare) return;
            submitted.current = { target: targetRef, selection };
            void command.submit("PrepareIntegration", {
              projectId: activeProject,
              payload: {
                repo_id: activeRepoId,
                mission_id: missionId,
                source_oid: source.headOid,
                target_ref: targetRef,
                expected_target_oid: {
                  format: expectedOidFormat,
                  hex: trimmedHex,
                },
                strategy,
                workflow_run_id: runId,
                policy_version: policyVersion,
                required_validation_ids: [],
              },
            });
          }}
          data-testid="workspace-integration-btn-preparer-l-integration"
        >
          {t("ui.spaces.WorkspaceIntegration.preparer_l_integration_4b8d48")}{" "}
        </Button>
        {prepared && matchPrepared ? (
          <Button
            className="control-button"
            isDisabled={readOnlySession || busy || commandBlocked}
            onPress={() => {
              if (readOnlySession || commandBlocked) return;
              void command.submit("PublishIntegration", {
                projectId: activeProject,
                aggregateId: prepared.id,
                expectedRevision: prepared.revision,
                payload: { target_ref: prepared.target },
              });
            }}
            data-testid="workspace-integration-btn-publier-l-integration"
          >
            {t("ui.spaces.WorkspaceIntegration.publier_l_integration_580ee9")}{" "}
          </Button>
        ) : null}
      </div>
      {!canPrepare && !busy && missingRequirements.length > 0 ? (
        <p className="catalog-caption">
          {t("ui.spaces.WorkspaceIntegration.prerequis_manquants_14dfcd")}{" "}
          {missingRequirements.join(", ")}.
        </p>
      ) : null}
      {retireAfterError ? (
        <p
          className="space-error-box"
          role="alert"
          data-testid="workspace-integration-retire-after-error"
        >
          {retireAfterError}
        </p>
      ) : null}
      <CommandFeedbackBox
        state={command.state}
        testId="workspaces-command-feedback"
        onRetryPreserved={() => {
          void command.retryPreserved();
        }}
        onInspectReceipt={() => {
          void command.inspectReceipt();
        }}
      />
    </CatalogDetails>
  );
}
