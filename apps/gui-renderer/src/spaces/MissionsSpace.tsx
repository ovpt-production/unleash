// SPDX-License-Identifier: Apache-2.0

import { useCallback, useContext, useEffect, useId, useMemo, useState } from "react";
import { NavigationTargetContext } from "../ipc/navigationTarget";
import { Button } from "react-aria-components";
import { HierarchyPanel } from "../components/HierarchyPanel";
import { SmartField } from "../components/SmartField";
import { decodeMissionRows, missionTitle, type MissionRow } from "../components/hierarchyData";
import { useRuntimeContext } from "../ipc/runtimeContext";
import type { AgentNode, GuiQueryInput, TransportAdapter } from "../ipc/types";
import { useIpcRead } from "../ipc/useIpcRead";
import { MissionExchanges } from "./MissionExchanges";
import { MissionDependencies } from "./MissionDependencies";
import { alertSeverityMeta, alertStateLabel, decodeOverviewAlerts } from "./OverviewSignals";
import {
  CommandFeedbackBox,
  ParityOperationDrawer,
  QueryStateView,
  asOptionalRecord,
  decodeRecordList,
  formatEnumLabel,
  readOptionalNumber,
  readOptionalString,
  readString,
  readUrlSearchParam,
  useProjectDirectory,
  useUrlSearchParamSync,
} from "./shared";
import { isOrchestrationCommandLocked, useOrchestrationCommand } from "./useOrchestrationCommand";
import "./orchestrationSpaces.css";

const VERDICTS = [
  { value: "accept", label: "Accepter la clôture" },
  { value: "rework", label: "Demander une reprise" },
  { value: "escalate", label: "Escalader la décision" },
  { value: "fail", label: "Clore en échec" },
] as const;
type Verdict = (typeof VERDICTS)[number]["value"];

const DECISION_KIND_LABELS: ReadonlyMap<string, string> = new Map([
  ["mission_decision", "Décision de mission"],
  ["goal_decision", "Décision d’objectif"],
  ["declassification", "Décision de déclassification"],
  ["approval", "Approbation"],
]);

type PersistedMissionView = {
  readonly missionId: string;
  readonly activeOnly: boolean | null;
  readonly allProjects: boolean | null;
  readonly showExchanges: boolean | null;
  readonly showDecisions: boolean;
};

// AUI-0794 : conserve la sélection, le filtre et les panneaux ouverts au sein d’une session
// transport (sans fuite entre instances de test distinctes).
const SESSION_MISSION_VIEW = new WeakMap<TransportAdapter, PersistedMissionView>();

type MissionsPage = {
  readonly items: readonly MissionRow[];
  readonly nextCursor: string | null;
};

type DecisionItem = {
  readonly id: string;
  readonly title: string;
  readonly reason: string | null;
  readonly status: string;
};

type DecisionsPage = {
  readonly items: readonly DecisionItem[];
  readonly nextCursor: string | null;
};

function formatDecisionTitle(record: Record<string, unknown>): string {
  const rawTitle = readString(record, "title", "").trim();
  const kind = readOptionalString(record, "decision_kind") ?? "";
  const subject = readOptionalString(record, "subject_kind") ?? "";
  const verdict = readOptionalString(record, "verdict") ?? "";
  const isMachineFallback =
    !rawTitle ||
    (kind && rawTitle === `${kind} (${subject})`) ||
    /^[a-z0-9_]+ \([a-z0-9_]+\)$/u.test(rawTitle);
  if (!isMachineFallback) {
    return rawTitle;
  }
  const kindLabel = DECISION_KIND_LABELS.get(kind) ?? (kind ? formatEnumLabel(kind) : "Décision");
  const verdictLabel = VERDICTS.find((v) => v.value === verdict)?.label;
  return verdictLabel ? `${kindLabel} · ${verdictLabel}` : kindLabel;
}

// AUI-0795 : conserve next_cursor pour la pagination de ListMissions.
function decodeMissionsPage(value: unknown): MissionsPage {
  const rec = asOptionalRecord(value);
  return {
    items: decodeMissionRows(value),
    nextCursor: rec ? readOptionalString(rec, "next_cursor") : null,
  };
}

function decodeSingleMission(value: unknown): MissionRow | null {
  const rec = asOptionalRecord(value);
  if (!rec) {
    return null;
  }
  const id = readOptionalString(rec, "mission_id");
  const revision = readOptionalNumber(rec, "revision");
  if (!id || revision === null) {
    return null;
  }
  const ownerRef = readString(rec, "owner_ref", "user");
  return {
    id,
    projectId: readString(rec, "project_id", ""),
    title: readString(rec, "title", ""),
    state: readString(rec, "state", "unknown"),
    revision,
    ownerRef,
    ownerEpoch: readOptionalNumber(rec, "owner_epoch") ?? 0,
    leaderAgentId: readOptionalString(rec, "leader_agent_id"),
    ownerAgentId: rec.owner_kind === "agent" ? ownerRef : null,
  };
}

// AUI-0792 : conserve next_cursor pour parcourir tout l’historique de décisions.
function decodeDecisionsPage(value: unknown): DecisionsPage {
  const items = decodeRecordList(value, ["items", "decisions"]).flatMap((record) => {
    const id = readOptionalString(record, "decision_id");
    return id
      ? [
          {
            id,
            title: formatDecisionTitle(record),
            reason: readOptionalString(record, "reason"),
            status: readString(record, "status", "unknown"),
          },
        ]
      : [];
  });
  const rec = asOptionalRecord(value);
  return {
    items,
    nextCursor: rec ? readOptionalString(rec, "next_cursor") : null,
  };
}

function pushMissionHistoryParams(updates: Readonly<Record<string, string | null>>): void {
  if (typeof window === "undefined") {
    return;
  }
  try {
    const params = new URLSearchParams(window.location.search);
    let changed = false;
    for (const [key, val] of Object.entries(updates)) {
      if (val) {
        if (params.get(key) !== val) {
          params.set(key, val);
          changed = true;
        }
      } else if (params.has(key)) {
        params.delete(key);
        changed = true;
      }
    }
    if (!changed) {
      return;
    }
    const search = params.toString();
    window.history.pushState(
      window.history.state,
      "",
      `${window.location.pathname}${search ? `?${search}` : ""}`,
    );
  } catch {
    // Ignore hors navigateur
  }
}

export function MissionsSpace({
  transport,
  demoAgents,
  daemonReady = true,
  onNavigateSpace,
}: {
  transport: TransportAdapter;
  demoAgents?: readonly AgentNode[];
  daemonReady?: boolean;
  onNavigateSpace?: (spaceId: "activity" | "agents" | "overview") => void;
}) {
  const headingId = useId();
  const exchangesId = useId();
  const [attempt, setAttempt] = useState(0);
  const target = useContext(NavigationTargetContext);
  const persistedInitial = SESSION_MISSION_VIEW.get(transport);

  const [selection, setSelection] = useState<{ id: string; nonce: number | null }>(() => ({
    id: readUrlSearchParam("mission") ?? persistedInitial?.missionId ?? "",
    nonce: null,
  }));
  const [filterOverride, setFilterOverride] = useState<{
    active: boolean;
    nonce: number | null;
  } | null>(() => {
    const fromUrl = readUrlSearchParam("missionActive");
    if (fromUrl === "1") return { active: true, nonce: null };
    if (fromUrl === "0") return { active: false, nonce: null };
    if (persistedInitial?.activeOnly !== null && persistedInitial?.activeOnly !== undefined) {
      return { active: persistedInitial.activeOnly, nonce: null };
    }
    return null;
  });
  const [showExchanges, setShowExchanges] = useState<boolean | null>(() => {
    const fromUrl = readUrlSearchParam("missionExchanges");
    if (fromUrl === "1") return true;
    if (fromUrl === "0") return false;
    return persistedInitial?.showExchanges ?? null;
  });
  const [showDecisions, setShowDecisions] = useState<boolean>(() => {
    const fromUrl = readUrlSearchParam("missionDecisions");
    if (fromUrl === "1") return true;
    if (fromUrl === "0") return false;
    return persistedInitial?.showDecisions ?? false;
  });
  const [allProjectsOverride, setAllProjectsOverride] = useState<{
    all: boolean;
    nonce: number | null;
  } | null>(() => {
    const fromUrl = readUrlSearchParam("missionAllProjects");
    if (fromUrl === "1") return { all: true, nonce: null };
    if (fromUrl === "0") return { all: false, nonce: null };
    if (persistedInitial?.allProjects !== null && persistedInitial?.allProjects !== undefined) {
      return { all: persistedInitial.allProjects, nonce: null };
    }
    return null;
  });
  const [extraMissions, setExtraMissions] = useState<{
    readonly scopeKey: string;
    readonly items: readonly MissionRow[];
    readonly nextCursor: string | null;
    readonly loading: boolean;
    readonly error: boolean;
  } | null>(null);
  const [decisionPages, setDecisionPages] = useState<{
    readonly missionId: string | null;
    readonly cursors: readonly string[];
  }>({ missionId: null, cursors: [] });
  const [alertPages, setAlertPages] = useState<{
    readonly scopeKey: string;
    readonly cursors: readonly string[];
  }>({ scopeKey: "", cursors: [] });
  const [showResolvedAlerts, setShowResolvedAlerts] = useState(false);

  const [verdict, setVerdict] = useState<Verdict>("accept");
  const [reasonDraft, setReasonDraft] = useState<{ id: string; value: string } | null>(null);
  const [confirmed, setConfirmed] = useState<{ id: string; revision: number } | null>(null);
  const projectsDir = useProjectDirectory(transport, null, attempt, daemonReady);
  const projectId = projectsDir.selectedProjectId;
  const missionTarget =
    target?.kind === "mission" && (target.projectId === null || target.projectId === projectId)
      ? target
      : null;
  const selectedMissionId =
    missionTarget && missionTarget.nonce !== selection.nonce
      ? (missionTarget.id ?? "")
      : selection.id;
  const activeOnly =
    filterOverride?.nonce === (missionTarget?.nonce ?? null)
      ? filterOverride.active
      : missionTarget?.filter === "active";

  // AUI-1067 : si la navigation vient d’un compteur global (projectId null) dans un espace
  // multi-projets, afficher les missions de tous les projets par défaut.
  const canQueryAllProjects = projectsDir.projects.length > 1;
  const allProjectsMode =
    canQueryAllProjects &&
    (allProjectsOverride?.nonce === (missionTarget?.nonce ?? null)
      ? allProjectsOverride.all
      : missionTarget?.projectId === null);

  useEffect(() => {
    if (typeof window === "undefined") {
      return;
    }
    const onPopState = (): void => {
      const m = readUrlSearchParam("mission") ?? "";
      setSelection({ id: m, nonce: missionTarget?.nonce ?? null });
      const act = readUrlSearchParam("missionActive");
      setFilterOverride(
        act === "1" || act === "0"
          ? { active: act === "1", nonce: missionTarget?.nonce ?? null }
          : null,
      );
      const exch = readUrlSearchParam("missionExchanges");
      setShowExchanges(exch === "1" ? true : exch === "0" ? false : null);
      setShowDecisions(readUrlSearchParam("missionDecisions") === "1");
      const allProj = readUrlSearchParam("missionAllProjects");
      setAllProjectsOverride(
        allProj === "1" || allProj === "0"
          ? { all: allProj === "1", nonce: missionTarget?.nonce ?? null }
          : null,
      );
    };
    window.addEventListener("popstate", onPopState);
    return () => {
      window.removeEventListener("popstate", onPopState);
    };
  }, [missionTarget?.nonce]);

  const request = useMemo<GuiQueryInput | null>(
    () => (daemonReady && projectId ? { project_id: projectId, payload: {} } : null),
    [daemonReady, projectId],
  );
  const missionsRequest = useMemo<GuiQueryInput | null>(() => {
    if (!daemonReady || (!projectId && !allProjectsMode)) {
      return null;
    }
    return {
      project_id: allProjectsMode ? null : projectId,
      payload: activeOnly ? { state: "active" } : {},
    };
  }, [activeOnly, allProjectsMode, daemonReady, projectId]);

  const missionsScopeKey = `${allProjectsMode ? "all" : (projectId ?? "")}|${String(activeOnly)}|${String(attempt)}`;
  const missionsRead = useIpcRead(
    transport,
    "ListMissions",
    missionsRequest,
    decodeMissionsPage,
    attempt,
  );
  const pageOneMissionRows = useMemo(
    () =>
      missionsRead.state === "ready"
        ? missionsRead.data.items
        : (missionsRead.previousData?.items ?? []),
    [missionsRead],
  );
  const scopedExtraMissions = extraMissions?.scopeKey === missionsScopeKey ? extraMissions : null;
  const missionRows = useMemo(() => {
    const merged = new Map<string, MissionRow>();
    for (const row of pageOneMissionRows) {
      merged.set(row.id, row);
    }
    for (const row of scopedExtraMissions?.items ?? []) {
      merged.set(row.id, row);
    }
    return [...merged.values()];
  }, [pageOneMissionRows, scopedExtraMissions]);

  const missionsNextCursor =
    scopedExtraMissions !== null
      ? scopedExtraMissions.nextCursor
      : missionsRead.state === "ready"
        ? missionsRead.data.nextCursor
        : null;

  const projectNamesById = useMemo(
    () => new Map(projectsDir.projects.map((p) => [p.id, p.name])),
    [projectsDir.projects],
  );

  const baseMissions = useMemo(
    () =>
      missionRows
        .filter((item) => !activeOnly || item.state === "active")
        .map((item, index) => ({
          ...item,
          title: missionTitle(
            item,
            index,
            projectNamesById.get(item.projectId) ?? projectsDir.selectedProject?.name,
          ),
        })),
    [activeOnly, missionRows, projectNamesById, projectsDir.selectedProject?.name],
  );

  // AUI-0796 : distingue absence de cible et cible explicite ; ne jamais substituer silencieusement missions[0].
  const hasExplicitMissionTarget = selectedMissionId.length > 0;
  const targetInList = hasExplicitMissionTarget
    ? (baseMissions.find((item) => item.id === selectedMissionId) ?? null)
    : null;
  const needsDirectMissionLookup = Boolean(
    daemonReady &&
    (projectId || allProjectsMode) &&
    hasExplicitMissionTarget &&
    missionsRead.state === "ready" &&
    targetInList === null,
  );
  const directMissionRequest = useMemo<GuiQueryInput | null>(
    () =>
      needsDirectMissionLookup
        ? {
            project_id: allProjectsMode ? null : projectId,
            payload: { mission_id: selectedMissionId },
          }
        : null,
    [allProjectsMode, needsDirectMissionLookup, projectId, selectedMissionId],
  );
  const directMissionRead = useIpcRead(
    transport,
    "GetMission",
    directMissionRequest,
    decodeSingleMission,
    attempt,
  );
  const fetchedMission =
    needsDirectMissionLookup && directMissionRead.state === "ready" ? directMissionRead.data : null;
  const fetchedMissionFilteredOut = Boolean(
    fetchedMission && activeOnly && fetchedMission.state !== "active",
  );
  const fetchedMissionFormatted = useMemo(() => {
    if (!fetchedMission || fetchedMissionFilteredOut) {
      return null;
    }
    return {
      ...fetchedMission,
      title: missionTitle(
        fetchedMission,
        baseMissions.length,
        projectNamesById.get(fetchedMission.projectId) ?? projectsDir.selectedProject?.name,
      ),
    };
  }, [
    baseMissions.length,
    fetchedMission,
    fetchedMissionFilteredOut,
    projectNamesById,
    projectsDir.selectedProject?.name,
  ]);

  const missions = useMemo(() => {
    if (
      fetchedMissionFormatted &&
      !baseMissions.some((item) => item.id === fetchedMissionFormatted.id)
    ) {
      return [fetchedMissionFormatted, ...baseMissions];
    }
    return baseMissions;
  }, [baseMissions, fetchedMissionFormatted]);

  const mission = hasExplicitMissionTarget
    ? (missions.find((item) => item.id === selectedMissionId) ?? null)
    : (missions[0] ?? null);
  const missionId = mission?.id ?? null;
  const explicitMissionMissing =
    needsDirectMissionLookup &&
    directMissionRead.state !== "loading" &&
    !fetchedMissionFilteredOut &&
    mission === null;

  // Persiste l'état de navigation dans la session transport (AUI-0794).
  useEffect(() => {
    SESSION_MISSION_VIEW.set(transport, {
      missionId: selectedMissionId,
      activeOnly: filterOverride ? filterOverride.active : null,
      allProjects: allProjectsOverride ? allProjectsOverride.all : null,
      showExchanges,
      showDecisions,
    });
  }, [
    allProjectsOverride,
    filterOverride,
    selectedMissionId,
    showDecisions,
    showExchanges,
    transport,
  ]);

  useUrlSearchParamSync({
    mission: selectedMissionId || null,
    missionActive: activeOnly ? "1" : null,
    missionAllProjects: allProjectsMode ? "1" : allProjectsOverride?.all === false ? "0" : null,
    missionExchanges: showExchanges === null ? null : showExchanges ? "1" : "0",
    missionDecisions: showDecisions ? "1" : null,
  });

  const activeDecisionCursors = decisionPages.missionId === missionId ? decisionPages.cursors : [];
  const decisionCursor = activeDecisionCursors.at(-1) ?? null;
  const reason = reasonDraft?.id === missionId ? reasonDraft.value : "";
  const decisionsRequest = useMemo<GuiQueryInput | null>(
    () =>
      showDecisions && request && missionId
        ? {
            ...request,
            project_id: mission?.projectId || request.project_id,
            payload: {
              subject_kind: "mission",
              subject_id: missionId,
              ...(decisionCursor ? { opaque_cursor: decisionCursor } : {}),
            },
          }
        : null,
    [decisionCursor, mission?.projectId, missionId, request, showDecisions],
  );
  const decisions = useIpcRead(
    transport,
    "ListDecisions",
    decisionsRequest,
    decodeDecisionsPage,
    attempt,
  );

  // AUI-0793 / AUI-0797 : filtre par défaut les alertes actives et pagine via opaque_cursor.
  const alertScopeKey = `${projectId ?? ""}|${String(showResolvedAlerts)}|${String(attempt)}`;
  const activeAlertCursors = alertPages.scopeKey === alertScopeKey ? alertPages.cursors : [];
  const alertCursor = activeAlertCursors.at(-1) ?? null;
  const alertsRequest = useMemo<GuiQueryInput | null>(
    () =>
      request
        ? {
            ...request,
            payload: {
              ...(showResolvedAlerts ? {} : { state: "active" }),
              ...(alertCursor ? { opaque_cursor: alertCursor } : {}),
            },
          }
        : null,
    [alertCursor, request, showResolvedAlerts],
  );
  const alerts = useIpcRead(transport, "ListAlerts", alertsRequest, decodeOverviewAlerts, attempt);

  const refresh = useCallback(() => {
    setAttempt((previous) => previous + 1);
  }, []);
  const command = useOrchestrationCommand(transport, refresh);
  const confirmedRevision = Boolean(
    mission && confirmed?.id === mission.id && confirmed.revision === mission.revision,
  );
  const runtime = useRuntimeContext();
  const readOnlySession = runtime.remoteSession?.read_only === true;
  const canDecide = Boolean(
    !readOnlySession &&
    daemonReady &&
    (mission?.projectId || projectId) &&
    mission &&
    missionsRead.state === "ready" &&
    reason.trim() &&
    !isOrchestrationCommandLocked(command.state),
  );

  const loadMoreMissions = useCallback(async () => {
    if (!missionsNextCursor || !daemonReady || (!projectId && !allProjectsMode)) {
      return;
    }
    const existing = extraMissions?.scopeKey === missionsScopeKey ? extraMissions.items : [];
    setExtraMissions({
      scopeKey: missionsScopeKey,
      items: existing,
      nextCursor: missionsNextCursor,
      loading: true,
      error: false,
    });
    try {
      const response = await transport.executeQuery("ListMissions", {
        project_id: allProjectsMode ? null : projectId,
        payload: {
          ...(activeOnly ? { state: "active" } : {}),
          opaque_cursor: missionsNextCursor,
        },
      });
      const page = decodeMissionsPage(response.result);
      setExtraMissions((prev) => {
        if (prev && prev.scopeKey !== missionsScopeKey) {
          return prev;
        }
        return {
          scopeKey: missionsScopeKey,
          items: [...existing, ...page.items],
          nextCursor: page.nextCursor,
          loading: false,
          error: false,
        };
      });
    } catch {
      setExtraMissions({
        scopeKey: missionsScopeKey,
        items: existing,
        nextCursor: missionsNextCursor,
        loading: false,
        error: true,
      });
    }
  }, [
    activeOnly,
    allProjectsMode,
    daemonReady,
    extraMissions,
    missionsNextCursor,
    missionsScopeKey,
    projectId,
    transport,
  ]);

  function chooseMission(id: string, options?: { ensureVisible?: boolean }) {
    const matched = missions.find((item) => item.id === id);
    if (matched && matched.projectId && matched.projectId !== projectId) {
      projectsDir.setSelectedProjectId(matched.projectId);
    }
    if (options?.ensureVisible && activeOnly && !matched) {
      setFilterOverride({ active: false, nonce: missionTarget?.nonce ?? null });
    }
    setSelection({ id, nonce: missionTarget?.nonce ?? null });
    setConfirmed(null);
    setReasonDraft(null);
    setVerdict("accept");
    pushMissionHistoryParams({
      mission: id || null,
      ...(id !== selectedMissionId ? { conversation: null, msgCursor: null } : {}),
    });
  }

  // AUI-3063 : construit le motif exact de désactivation depuis la garde qui bloque.
  const decisionHelpMessage = useMemo<string | null>(() => {
    if (canDecide && confirmedRevision) {
      return null;
    }
    if (readOnlySession) {
      return "Les décisions et révisions de mission sont désactivées en lecture seule.";
    }
    if (!daemonReady) {
      return "Le service n’est pas connecté : les décisions sont temporairement indisponibles.";
    }
    if (missionsRead.state === "loading") {
      return "Actualisation de la mission en cours : patientez avant d’enregistrer une décision.";
    }
    if (missionsRead.state === "error") {
      return "Impossible de vérifier la dernière révision de la mission. Réessayez la lecture avant de décider.";
    }
    if (command.state.kind === "submitting") {
      return "Envoi de la commande en cours pour cette mission…";
    }
    if (command.state.kind === "outcome_unknown") {
      return "Résultat de la commande précédente à vérifier : inspectez le reçu avant toute nouvelle décision.";
    }
    if (command.state.kind === "retryable") {
      return "La commande précédente peut être reprise : utilisez le bouton de reprise ou actualisez.";
    }
    if (!reason.trim()) {
      return "Renseignez un motif pour activer la décision ou la proposition de révision.";
    }
    if (!confirmedRevision) {
      return "Cochez la case de confirmation explicite pour valider la décision.";
    }
    return null;
  }, [
    canDecide,
    command.state.kind,
    confirmedRevision,
    daemonReady,
    missionsRead.state,
    readOnlySession,
    reason,
  ]);

  const decisionsNextCursor = decisions.state === "ready" ? decisions.data.nextCursor : null;
  const alertsNextCursor = alerts.state === "ready" ? alerts.data.nextCursor : null;
  // AUI-4675 : exposer immédiatement toute erreur de lecture des alertes hors dépliant fermé.
  const hasVisibleAlerts =
    alerts.state === "error" ||
    (alerts.state === "ready" && alerts.data.items.length > 0) ||
    activeAlertCursors.length > 0 ||
    showResolvedAlerts;

  return (
    <section
      className="panel-card space-panel space-stack orchestration-space"
      aria-labelledby={headingId}
    >
      <div className="panel-header orchestration-header">
        <h2 id={headingId} className="panel-title">
          Missions &amp; Échanges
        </h2>
        <div className="space-actions">
          <Button
            className="control-button control-button-primary"
            aria-expanded={showExchanges === true}
            aria-controls={exchangesId}
            onPress={() => {
              const next = !showExchanges;
              setShowExchanges(next);
              pushMissionHistoryParams({ missionExchanges: next ? "1" : "0" });
            }}
          >
            {showExchanges ? "Fermer les échanges" : "Voir les échanges"}
          </Button>
          <Button
            className="control-button"
            aria-expanded={showDecisions}
            isDisabled={!mission}
            onPress={() => {
              const next = !showDecisions;
              setShowDecisions(next);
              pushMissionHistoryParams({ missionDecisions: next ? "1" : null });
            }}
          >
            {showDecisions ? "Fermer les décisions" : "Examiner une décision"}
          </Button>
        </div>
      </div>

      <section className="mission-selection" aria-label="Mission active">
        <div className="space-actions">
          {missionRows.length > 0 || activeOnly ? (
            <label className="space-checkbox">
              <input
                type="checkbox"
                checked={activeOnly}
                onChange={(event) => {
                  const nextActive = event.currentTarget.checked;
                  setFilterOverride({
                    active: nextActive,
                    nonce: missionTarget?.nonce ?? null,
                  });
                  pushMissionHistoryParams({ missionActive: nextActive ? "1" : null });
                }}
              />
              <span>Missions actives uniquement</span>
            </label>
          ) : null}
          {canQueryAllProjects ? (
            <label className="space-checkbox">
              <input
                type="checkbox"
                checked={allProjectsMode}
                onChange={(event) => {
                  const nextAll = event.currentTarget.checked;
                  setAllProjectsOverride({
                    all: nextAll,
                    nonce: missionTarget?.nonce ?? null,
                  });
                  pushMissionHistoryParams({ missionAllProjects: nextAll ? "1" : null });
                }}
              />
              <span>Missions de tous les projets</span>
            </label>
          ) : null}
        </div>
        {activeOnly && missionTarget?.projectId === null && !allProjectsMode ? (
          <p className="space-muted">
            Missions actives de {projectsDir.selectedProject?.name ?? "ce projet"}.
          </p>
        ) : null}
        {allProjectsMode ? (
          <p className="space-muted">Affichage cumulé sur tous les projets visibles.</p>
        ) : null}
        {projectId || allProjectsMode ? (
          <QueryStateView
            reading={missionsRead}
            emptyCheck={() =>
              missions.length === 0 && !explicitMissionMissing && !fetchedMissionFilteredOut
            }
            emptyLabel={
              activeOnly
                ? "Aucune mission active dans ce projet."
                : "Aucune mission dans ce projet."
            }
            errorLabel="Impossible de charger les missions."
            onRetry={refresh}
          >
            {() => (
              <div className="space-stack">
                {needsDirectMissionLookup && directMissionRead.state === "loading" ? (
                  <p role="status" className="space-muted">
                    Recherche de la mission demandée…
                  </p>
                ) : null}
                {fetchedMissionFilteredOut ? (
                  <div className="space-warning-box" role="alert">
                    <span>
                      La mission demandée (<code className="mono">{selectedMissionId}</code>) est
                      masquée par le filtre « Missions actives uniquement ».
                    </span>
                    <Button
                      className="control-button"
                      onPress={() => {
                        setFilterOverride({ active: false, nonce: missionTarget?.nonce ?? null });
                      }}
                    >
                      Afficher toutes les missions
                    </Button>
                  </div>
                ) : null}
                {explicitMissionMissing ? (
                  <div className="space-error-box" role="alert">
                    <span>
                      La mission demandée (<code className="mono">{selectedMissionId}</code>) est
                      introuvable ou indisponible dans ce périmètre.
                    </span>
                    {missions.length > 0 ? (
                      <Button
                        className="control-button"
                        onPress={() => {
                          chooseMission("");
                        }}
                      >
                        Afficher les missions disponibles
                      </Button>
                    ) : null}
                  </div>
                ) : null}
                {!explicitMissionMissing && !fetchedMissionFilteredOut ? (
                  missions.length > 1 ? (
                    <SmartField
                      label="Mission"
                      value={missionId ?? ""}
                      options={missions.map((item) => {
                        const projName = allProjectsMode
                          ? projectNamesById.get(item.projectId)
                          : undefined;
                        return {
                          value: item.id,
                          label: item.title,
                          description: projName
                            ? `${formatEnumLabel(item.state)} · ${projName}`
                            : formatEnumLabel(item.state),
                          keywords: [item.id, ...(projName ? [projName] : [])],
                        };
                      })}
                      onValueChange={(id) => {
                        chooseMission(id);
                      }}
                    />
                  ) : mission ? (
                    <h3>{mission.title}</h3>
                  ) : null
                ) : null}
                {missionsNextCursor ? (
                  <div className="space-actions">
                    <Button
                      className="control-button"
                      isPending={scopedExtraMissions?.loading === true}
                      isDisabled={scopedExtraMissions?.loading === true}
                      onPress={() => {
                        void loadMoreMissions();
                      }}
                    >
                      Charger plus de missions
                    </Button>
                    {scopedExtraMissions?.error ? (
                      <span role="alert" className="space-muted">
                        Impossible de charger les missions suivantes.
                      </span>
                    ) : (
                      <span className="space-muted">
                        Catalogue partiel ({String(missions.length)} missions chargées)
                      </span>
                    )}
                  </div>
                ) : null}
              </div>
            )}
          </QueryStateView>
        ) : (
          <p className="space-empty-note">Choisissez un projet pour voir ses missions.</p>
        )}
        {/* AUI-4799 : orienter l’utilisateur lorsqu’un projet n’a encore aucune mission. */}
        {(projectId || allProjectsMode) &&
        missionsRead.state === "ready" &&
        missions.length === 0 &&
        !activeOnly &&
        !explicitMissionMissing &&
        !fetchedMissionFilteredOut ? (
          <div className="space-subcard space-stack" data-testid="missions-empty-guidance">
            <p className="space-muted">
              {readOnlySession
                ? "Aucune mission n’est encore affectée à ce projet (session en lecture seule)."
                : "Pour préparer votre première mission, définissez un objectif dans la Vue d’ensemble ou déléguez un mandat depuis l’espace Agents."}
            </p>
            {!readOnlySession && onNavigateSpace ? (
              <div className="space-actions">
                <Button
                  className="control-button control-button-primary"
                  onPress={() => {
                    onNavigateSpace("agents");
                  }}
                >
                  Préparer dans Agents
                </Button>
                <Button
                  className="control-button"
                  onPress={() => {
                    onNavigateSpace("overview");
                  }}
                >
                  Ouvrir la Vue d’ensemble
                </Button>
              </div>
            ) : null}
          </div>
        ) : null}
        {mission ? (
          <div className="space-actions">
            <span className="badge">{formatEnumLabel(mission.state)}</span>
            <details className="space-muted">
              <summary>Détails techniques de la mission</summary>
              <dl className="space-kv-list">
                <div>
                  <dt>Identifiant</dt>
                  <dd className="mono">{mission.id}</dd>
                </div>
                <div>
                  <dt>Révision</dt>
                  <dd>{mission.revision}</dd>
                </div>
                <div>
                  <dt>Responsable</dt>
                  <dd className="mono">{mission.ownerRef}</dd>
                </div>
              </dl>
            </details>
          </div>
        ) : null}
      </section>

      <div id={exchangesId} hidden={!showExchanges}>
        {showExchanges !== null ? (
          <MissionExchanges
            key={`${projectId ?? "none"}/${mission?.id ?? "none"}`}
            transport={transport}
            projectId={mission?.projectId || projectId}
            mission={mission}
            daemonReady={daemonReady}
            missionLoading={
              (projectId !== null || allProjectsMode) &&
              missionsRead.state === "loading" &&
              !mission
            }
            command={command}
            attempt={attempt}
            refresh={refresh}
          />
        ) : null}
      </div>

      <HierarchyPanel
        compactOrganization
        compactEmpty
        transport={transport}
        projectId={mission?.projectId || projectId}
        mission={missionsRead.state === "ready" ? mission : null}
        enabled={daemonReady}
        attempt={attempt}
        onRefresh={refresh}
        {...(demoAgents ? { demoAgents } : {})}
        {...(onNavigateSpace
          ? {
              onOpenActivity: () => {
                onNavigateSpace("activity");
              },
            }
          : {})}
        onOpenDecision={() => {
          setShowDecisions(true);
          pushMissionHistoryParams({ missionDecisions: "1" });
        }}
      />

      {mission && daemonReady ? (
        <MissionDependencies
          key={mission.id}
          transport={transport}
          mission={mission}
          missions={missions}
          attempt={attempt}
          refresh={refresh}
          onSelectMission={(targetId) => {
            chooseMission(targetId, { ensureVisible: true });
          }}
        />
      ) : null}

      {showDecisions && mission ? (
        <section className="space-subcard space-stack" aria-label="Décisions et approbations">
          <h3>Décisions · {mission.title}</h3>
          <QueryStateView
            reading={decisions}
            emptyCheck={(page) => page.items.length === 0}
            emptyLabel="Aucune décision enregistrée pour cette mission."
            onRetry={refresh}
          >
            {(page) => (
              <>
                <ul className="space-list">
                  {page.items.map((item) => (
                    <li key={item.id} className="space-list-row">
                      <div>
                        <strong>{item.title}</strong>
                        {item.reason ? <p className="space-subtitle">{item.reason}</p> : null}
                      </div>
                      <span className="badge">{formatEnumLabel(item.status)}</span>
                    </li>
                  ))}
                </ul>
                {page.nextCursor ? (
                  <p className="space-muted space-mt-1" role="status">
                    D’autres décisions sont disponibles sur la page suivante.
                  </p>
                ) : null}
              </>
            )}
          </QueryStateView>
          {activeDecisionCursors.length > 0 || decisionsNextCursor ? (
            <div className="space-actions">
              <Button
                className="control-button"
                isDisabled={activeDecisionCursors.length === 0}
                onPress={() => {
                  setDecisionPages({
                    missionId,
                    cursors: activeDecisionCursors.slice(0, -1),
                  });
                }}
              >
                Décisions précédentes
              </Button>
              <Button
                className="control-button"
                isDisabled={!decisionsNextCursor}
                onPress={() => {
                  if (!decisionsNextCursor) return;
                  setDecisionPages({
                    missionId,
                    cursors: [...activeDecisionCursors, decisionsNextCursor],
                  });
                }}
              >
                Décisions suivantes
              </Button>
            </div>
          ) : null}
          {readOnlySession ? (
            <p className="space-muted space-mt-1" data-testid="mission-decisions-readonly-notice">
              Les décisions et révisions de mission sont désactivées en lecture seule.
            </p>
          ) : (
            <>
              <div className="space-form-grid">
                <label className="space-field">
                  <span>Décision</span>
                  <select
                    className="control-input"
                    value={verdict}
                    onChange={(event) => {
                      const next = VERDICTS.find(
                        (item) => item.value === event.currentTarget.value,
                      );
                      if (next) setVerdict(next.value);
                      setConfirmed(null);
                    }}
                  >
                    {VERDICTS.map((item) => (
                      <option key={item.value} value={item.value}>
                        {item.label}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="space-field">
                  <span>Motif de la décision</span>
                  <input
                    className="control-input"
                    value={reason}
                    onChange={(event) => {
                      setReasonDraft({ id: mission.id, value: event.currentTarget.value });
                      setConfirmed(null);
                    }}
                  />
                </label>
              </div>
              <label className="space-checkbox">
                <input
                  type="checkbox"
                  checked={confirmedRevision}
                  onChange={(event) => {
                    setConfirmed(
                      event.currentTarget.checked
                        ? { id: mission.id, revision: mission.revision }
                        : null,
                    );
                  }}
                />
                <span>Confirmer la décision explicite pour {mission.title}</span>
              </label>
              <div className="space-actions">
                <Button
                  className="control-button control-button-primary"
                  isDisabled={!canDecide || !confirmedRevision}
                  onPress={() => {
                    const targetProjectId = mission.projectId || projectId;
                    if (!targetProjectId || !canDecide || !confirmedRevision) return;
                    void command
                      .submit("RecordMissionDecision", {
                        projectId: targetProjectId,
                        aggregateId: mission.id,
                        expectedRevision: mission.revision,
                        payload: {
                          subject_id: mission.id,
                          criteria_revision: mission.revision,
                          owner_ref: mission.ownerRef,
                          owner_epoch: mission.ownerEpoch,
                          verdict,
                          evidence_bundle_id: null,
                          reviewed_revision: mission.revision,
                          reason: reason.trim(),
                          confirmed_explicitly: true,
                        },
                      })
                      .then((applied) => {
                        if (applied) setConfirmed(null);
                      });
                  }}
                >
                  Confirmer décision mission
                </Button>
                <Button
                  className="control-button"
                  isDisabled={!canDecide}
                  onPress={() => {
                    const targetProjectId = mission.projectId || projectId;
                    if (!targetProjectId || !canDecide) return;
                    void command.submit("ReviseMission", {
                      projectId: targetProjectId,
                      aggregateId: mission.id,
                      expectedRevision: mission.revision,
                      payload: { reason: reason.trim() },
                    });
                  }}
                >
                  Proposer une révision
                </Button>
              </div>
              {decisionHelpMessage ? (
                <p className="space-muted space-mt-1">{decisionHelpMessage}</p>
              ) : null}
            </>
          )}
        </section>
      ) : null}

      {hasVisibleAlerts ? (
        <section className="space-subcard space-stack" aria-label="Alertes du projet">
          <div className="panel-header">
            <h3>Alertes</h3>
            <label className="space-checkbox">
              <input
                type="checkbox"
                checked={showResolvedAlerts}
                onChange={(event) => {
                  setShowResolvedAlerts(event.currentTarget.checked);
                  setAlertPages({ scopeKey: "", cursors: [] });
                }}
              />
              <span>Inclure les alertes résolues</span>
            </label>
          </div>
          <QueryStateView
            reading={alerts}
            emptyCheck={(page) => page.items.length === 0}
            emptyLabel={showResolvedAlerts ? "Aucune alerte enregistrée." : "Aucune alerte active."}
            onRetry={refresh}
          >
            {(page) => (
              <>
                <ul className="space-list">
                  {page.items.map((alert) => {
                    const sev = alertSeverityMeta(alert.severity, alert.blocking);
                    return (
                      <li key={alert.id} className="space-list-row">
                        <span>{alert.message}</span>
                        <div className="space-actions">
                          {alert.state !== "active" ? (
                            <span className="badge badge-unknown">
                              {alertStateLabel(alert.state)}
                            </span>
                          ) : null}
                          <span className={sev.className}>{sev.label}</span>
                        </div>
                      </li>
                    );
                  })}
                </ul>
                {page.nextCursor ? (
                  <p className="space-muted space-mt-1" role="status">
                    D’autres alertes sont disponibles sur la page suivante.
                  </p>
                ) : null}
              </>
            )}
          </QueryStateView>
          {activeAlertCursors.length > 0 || alertsNextCursor ? (
            <div className="space-actions">
              <Button
                className="control-button"
                isDisabled={activeAlertCursors.length === 0}
                onPress={() => {
                  setAlertPages({
                    scopeKey: alertScopeKey,
                    cursors: activeAlertCursors.slice(0, -1),
                  });
                }}
              >
                Alertes précédentes
              </Button>
              <Button
                className="control-button"
                isDisabled={!alertsNextCursor}
                onPress={() => {
                  if (!alertsNextCursor) return;
                  setAlertPages({
                    scopeKey: alertScopeKey,
                    cursors: [...activeAlertCursors, alertsNextCursor],
                  });
                }}
              >
                Alertes suivantes
              </Button>
            </div>
          ) : null}
        </section>
      ) : (
        <details className="orchestration-disclosure">
          <summary>
            {!projectId
              ? "État des alertes (aucun projet sélectionné)"
              : alerts.state === "loading"
                ? "État des alertes (chargement…)"
                : "État des alertes (aucune alerte active)"}
          </summary>
          {projectId ? (
            <div className="space-stack space-mt-1">
              <label className="space-checkbox">
                <input
                  type="checkbox"
                  checked={showResolvedAlerts}
                  onChange={(event) => {
                    setShowResolvedAlerts(event.currentTarget.checked);
                    setAlertPages({ scopeKey: "", cursors: [] });
                  }}
                />
                <span>Inclure les alertes résolues</span>
              </label>
              <QueryStateView
                reading={alerts}
                emptyCheck={(page) => page.items.length === 0}
                emptyLabel="Aucune alerte active."
                onRetry={refresh}
              >
                {() => null}
              </QueryStateView>
            </div>
          ) : (
            <p className="space-empty-note">Aucun projet sélectionné.</p>
          )}
        </details>
      )}

      <CommandFeedbackBox
        state={command.state}
        testId="missions-command-feedback"
        onRetryPreserved={() => {
          void command.retryPreserved();
        }}
        onInspectReceipt={() => {
          void command.inspectReceipt();
        }}
      />
      <ParityOperationDrawer
        spaceId="conversations"
        transport={transport}
        projectId={mission?.projectId || projectId}
        defaultAggregateId={mission?.id ?? null}
      />
    </section>
  );
}
