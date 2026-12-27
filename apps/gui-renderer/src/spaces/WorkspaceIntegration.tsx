// SPDX-License-Identifier: Apache-2.0

import { useMemo, useRef, useState } from "react";
import { Button } from "react-aria-components";
import { SmartField } from "../components/SmartField";
import { workflowStateLabel } from "../components/workflows/workflowGraphModel";
import { useRuntimeContext } from "../ipc/runtimeContext";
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
  { value: "merge_commit_or_ff", label: "Fusion", description: "Fusion avec commit si nécessaire" },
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

function decodeRunMissionId(value: unknown): string | null {
  const rec = asOptionalRecord(value);
  return rec ? readOptionalString(rec, "mission_id") : null;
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
  worktrees: readonly WorktreeRow[];
  attempt: number;
  defaultBranch: string | null;
  onChange: () => void;
  onPrepared: (id: string) => void;
}) {
  const runtime = useRuntimeContext();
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
    request,
    decodePolicyVersion,
    effectiveAttempt,
  );
  const missions =
    missionsRead.state === "ready" ? missionsRead.data : (missionsRead.previousData ?? []);
  const runs = (runsRead.state === "ready" ? runsRead.data : (runsRead.previousData ?? [])).filter(
    (run) => {
      const mission = missions.find((item) => item.id === run.missionId);
      return (
        run.state === "running" &&
        (run.purpose === null || run.purpose === "operational") &&
        (mission?.state == null || mission.state === "active")
      );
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
  const submitted = useRef<{ target: string; selection: string } | null>(null);
  const command = useSpaceCommand(transport, (operation, receipt) => {
    if (operation === "PrepareIntegration" && submitted.current) {
      const candidatePrefix = "integration-candidate:";
      const candidateId =
        receipt.result_ref && receipt.result_ref.startsWith(candidatePrefix)
          ? receipt.result_ref.slice(candidatePrefix.length)
          : receipt.aggregate_id;
      setPrepared({
        id: candidateId,
        revision: receipt.new_revision,
        ...submitted.current,
      });
      onPrepared(candidateId);
    }
    if (operation === "PublishIntegration") setPrepared(null);
    onChange();
  });

  const observedDefault = defaultBranch ? branchLabel(defaultBranch) : null;
  const sourceName = source.branchRef ? branchLabel(source.branchRef) : "Commit détaché";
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

  const selectedRun = manualRunMode
    ? undefined
    : (runs.find((run) => run.id === selectedRunId) ??
      (!advancedRunId && selectedRunId === null && runs.length === 1 ? runs[0] : undefined));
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
    decodeRunMissionId,
    effectiveAttempt,
  );
  const resolvedRunMissionId =
    manualRunRequest && manualRunRead.state === "ready" ? manualRunRead.data : null;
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
    missingRequirements.push("réconciliation du reçu précédent requise");
  if (command.state.kind === "retryable")
    missingRequirements.push("reprise sécurisée de la demande précédente requise");
  if (command.state.kind === "stale_lineage")
    missingRequirements.push("actualisation de la session du service requise");
  if (!targetRef) missingRequirements.push("branche cible");
  if (!trimmedHex) {
    missingRequirements.push("empreinte du commit cible");
  } else if (!hexValid) {
    missingRequirements.push(
      `empreinte ${expectedOidFormat.toUpperCase()} valide (${String(expectedOidLength)} caractères hexadécimaux)`,
    );
  }
  if (!isValidUuid(runId)) missingRequirements.push("exécution active (UUID)");
  if (!missionId) missingRequirements.push("mission associée");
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
      `Exécution ${String(index + 1)}`;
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
    <CatalogDetails title="Préparer une intégration">
      <CatalogSteps
        labels={[sourceName, targetName || "Branche cible", "Publication"]}
        label="Source, destination et publication"
        activeStep={matchPrepared ? 2 : 1}
      />
      {/* AUI-0825 : distinguer explicitement une erreur de lecture ListRuns / ListMissions d'une liste vide */}
      {runsError || missionsError ? (
        <div className="space-error-box" role="alert" data-testid="integration-reads-error">
          <div>
            {runsError ? (
              <p>
                Impossible de lire les exécutions actives
                {runsRead.previousData !== undefined ? " (données antérieures conservées)." : "."}
              </p>
            ) : null}
            {missionsError ? (
              <p>
                Impossible de lire les missions du projet
                {missionsRead.previousData !== undefined
                  ? " (données antérieures conservées)."
                  : "."}
              </p>
            ) : null}
          </div>
          <Button
            className="control-button"
            onPress={() => {
              setLocalReadAttempt((value) => value + 1);
            }}
          >
            Réessayer la lecture
          </Button>
        </div>
      ) : null}
      <div className="catalog-fields">
        {!manualRunMode ? (
          <SmartField
            label="Exécution du workflow"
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
                ? "Lecture des exécutions en échec : réessayez ci-dessus."
                : "Aucune exécution opérationnelle en cours observée pour ce projet."
            }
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
            >
              {manualRunMode
                ? "Choisir dans la liste des exécutions"
                : "Saisir une exécution hors liste"}
            </Button>
          </div>
        ) : null}
        <SmartField
          label="Branche cible"
          placeholder="Choisir ou saisir une branche"
          options={branchNames.map((name) => ({ value: name, label: name }))}
          value={target}
          onValueChange={setTargetEntry}
          allowCustomValue
        />
        <SmartField
          label="Stratégie d’intégration"
          options={strategies}
          value={strategy}
          onValueChange={setStrategy}
        />
        {targetRef && !targetOid ? (
          <label className="space-field">
            <span>OID cible attendu</span>
            <input
              className="control-input mono"
              placeholder={`Empreinte ${expectedOidFormat.toUpperCase()} (${String(expectedOidLength)} caractères hexadécimaux)`}
              aria-invalid={hexInvalid || undefined}
              value={hex}
              onChange={(event) => {
                setManualTarget({ ref: targetRef, hex: event.currentTarget.value });
              }}
            />
            {hexInvalid ? (
              <span className="space-error-box" role="alert" data-testid="integration-oid-error">
                Empreinte {expectedOidFormat.toUpperCase()} invalide : {String(expectedOidLength)}{" "}
                caractères hexadécimaux (0-9, a-f) attendus.
              </span>
            ) : null}
          </label>
        ) : null}
        {manualRunMode || (!selectedRun && runs.length === 0) ? (
          <label className="space-field">
            <span>Identifiant de l’exécution (UUID)</span>
            <input
              className="control-input mono"
              placeholder="00000000-0000-4000-8000-000000000000"
              value={advancedRunId}
              onChange={(event) => {
                setAdvancedRunId(event.currentTarget.value);
              }}
            />
          </label>
        ) : null}
        {!selectedRun && manualRunRequest && manualRunRead.state === "loading" ? (
          <p className="catalog-caption" role="status">
            Recherche de la mission associée à cette exécution…
          </p>
        ) : null}
        {!selectedRun && resolvedRunMissionId ? (
          <p className="catalog-caption" data-testid="integration-resolved-mission">
            Mission résolue depuis l’exécution :{" "}
            <code className="mono">{resolvedRunMissionId}</code>
          </p>
        ) : null}
        {!selectedRun && !resolvedRunMissionId && missions.length > 1 ? (
          <SmartField
            label="Mission de l’exécution"
            options={missions.map((mission) => ({ value: mission.id, label: mission.title }))}
            value={missionId ?? ""}
            onValueChange={(value) => {
              setAdvancedMissionId(value || null);
            }}
          />
        ) : null}
        {/* AUI-3421 : lorsque aucune mission n’est chargée et que GetRun n’en a pas résolu, proposer un champ explicite. */}
        {!selectedRun && !resolvedRunMissionId && missions.length === 0 ? (
          <div className="space-stack">
            <label className="space-field">
              <span>Identifiant de la mission associée (UUID)</span>
              <input
                className="control-input mono"
                placeholder="00000000-0000-4000-8000-000000000000"
                aria-invalid={manualMissionInvalid || undefined}
                value={manualMissionId}
                onChange={(event) => {
                  setManualMissionId(event.currentTarget.value);
                }}
              />
            </label>
            {manualMissionInvalid ? (
              <p className="space-error-box" role="alert">
                Identifiant de mission invalide : renseignez un UUID valide.
              </p>
            ) : (
              <p className="catalog-caption">
                Aucune mission disponible dans ce projet : saisissez l’UUID de la mission ou
                actualisez la liste après en avoir créé une.
              </p>
            )}
          </div>
        ) : null}
        {!observedPolicy && policyRead.state !== "loading" ? (
          <label className="space-field">
            <span>Version de politique attendue</span>
            <input
              className="control-input"
              placeholder="Ex. v1"
              value={manualPolicy}
              onChange={(event) => {
                setManualPolicy(event.currentTarget.value);
              }}
            />
          </label>
        ) : null}
      </div>
      {targetWorktree && targetWorktree.path !== source.path ? (
        <p className="catalog-caption">
          La branche cible est ouverte dans une autre copie de travail.
        </p>
      ) : null}
      {/* AUI-3418 : ne rendre le volet technique que lorsqu’au moins un champ y est effectivement affiché. */}
      {targetOid ? (
        <CatalogDetails title="Détails techniques de l’intégration">
          <div className="catalog-fields">
            <label className="space-field">
              <span>OID cible attendu</span>
              <input
                className="control-input mono"
                aria-invalid={hexInvalid || undefined}
                value={hex}
                onChange={(event) => {
                  setManualTarget({ ref: targetRef, hex: event.currentTarget.value });
                }}
              />
              {hexInvalid ? (
                <span className="space-error-box" role="alert" data-testid="integration-oid-error">
                  Empreinte {expectedOidFormat.toUpperCase()} invalide : {String(expectedOidLength)}{" "}
                  caractères hexadécimaux (0-9, a-f) attendus.
                </span>
              ) : null}
            </label>
          </div>
        </CatalogDetails>
      ) : null}
      <div className="space-actions">
        <Button
          className="control-button control-button-primary"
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
        >
          Préparer l’intégration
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
          >
            Publier l’intégration
          </Button>
        ) : null}
      </div>
      {!canPrepare && !busy && missingRequirements.length > 0 ? (
        <p className="catalog-caption">Prérequis manquants : {missingRequirements.join(", ")}.</p>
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
