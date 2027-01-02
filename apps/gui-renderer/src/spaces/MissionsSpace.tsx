// SPDX-License-Identifier: Apache-2.0

import { useCallback, useContext, useEffect, useId, useMemo, useRef, useState } from "react";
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
import { t, useI18n, createLocalizedMap } from "../i18n";
import { UiDisclosure, UiDisclosureSummary } from "../components/ui/UiDisclosure";
import { UiSelect } from "../components/ui/UiSelect";
import { UiCheckbox } from "../components/ui/UiCheckbox";

const VERDICTS = [
  {
    value: "accept",
    get label() {
      return t("ui.spaces.MissionsSpace.accepter_la_cloture_11a3b6");
    },
  },
  {
    value: "rework",
    get label() {
      return t("ui.spaces.MissionsSpace.demander_une_reprise");
    },
  },
  {
    value: "escalate",
    get label() {
      return t("ui.spaces.MissionsSpace.escalader_la_decision_263b46");
    },
  },
  {
    value: "fail",
    get label() {
      return t("ui.spaces.MissionsSpace.clore_en_echec_d5081f");
    },
  },
] as const;
type Verdict = (typeof VERDICTS)[number]["value"];

const DECISION_KIND_LABELS: ReadonlyMap<string, string> = createLocalizedMap([
  ["mission_decision", "ui.spaces.MissionsSpace.decision_de_mission_f062f3"],
  ["goal_decision", "ui.spaces.MissionsSpace.decision_d_objectif_6296de"],
  ["declassification", "ui.spaces.MissionsSpace.decision_de_declassification_2abe0c"],
  ["approval", "ui.spaces.MissionsSpace.approbation_c740fa"],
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
  const kindLabel =
    DECISION_KIND_LABELS.get(kind) ??
    (kind ? formatEnumLabel(kind) : t("ui.components.ui.StructuredDetailModal.decision_288791"));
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
  const { t } = useI18n();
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
  const currentMissionsScopeKeyRef = useRef(missionsScopeKey);
  currentMissionsScopeKeyRef.current = missionsScopeKey;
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
  const previousMissionIdRef = useRef<string | null>(missionId);
  useEffect(() => {
    const prev = previousMissionIdRef.current;
    previousMissionIdRef.current = missionId;
    if (prev !== null && prev !== missionId) {
      setConfirmed(null);
      setReasonDraft(null);
      setVerdict("accept");
    }
  }, [missionId]);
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
    const requestScopeKey = missionsScopeKey;
    const cursorToFetch = missionsNextCursor;
    const existing = extraMissions?.scopeKey === requestScopeKey ? extraMissions.items : [];
    setExtraMissions({
      scopeKey: requestScopeKey,
      items: existing,
      nextCursor: cursorToFetch,
      loading: true,
      error: false,
    });
    try {
      const response = await transport.executeQuery("ListMissions", {
        project_id: allProjectsMode ? null : projectId,
        payload: {
          ...(activeOnly ? { state: "active" } : {}),
          opaque_cursor: cursorToFetch,
        },
      });
      if (currentMissionsScopeKeyRef.current !== requestScopeKey) {
        return;
      }
      const page = decodeMissionsPage(response.result);
      setExtraMissions((prev) => {
        if (currentMissionsScopeKeyRef.current !== requestScopeKey) {
          return prev;
        }
        if (prev && prev.scopeKey !== requestScopeKey) {
          return prev;
        }
        return {
          scopeKey: requestScopeKey,
          items: [...existing, ...page.items],
          nextCursor: page.nextCursor,
          loading: false,
          error: false,
        };
      });
    } catch {
      if (currentMissionsScopeKeyRef.current !== requestScopeKey) {
        return;
      }
      setExtraMissions((prev) => {
        if (currentMissionsScopeKeyRef.current !== requestScopeKey) {
          return prev;
        }
        if (prev && prev.scopeKey !== requestScopeKey) {
          return prev;
        }
        return {
          scopeKey: requestScopeKey,
          items: existing,
          nextCursor: cursorToFetch,
          loading: false,
          error: true,
        };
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
      return t("ui.spaces.MissionsSpace.les_decisions_et_revisions_d_03b3a7");
    }
    if (!daemonReady) {
      return t("ui.spaces.MissionsSpace.le_service_n_est_pas_connect_0b2e2a");
    }
    if (missionsRead.state === "loading") {
      return t("ui.spaces.MissionsSpace.actualisation_de_la_mission__85bfcd");
    }
    if (missionsRead.state === "error") {
      return t("ui.spaces.MissionsSpace.impossible_de_verifier_la_de_f9c94a");
    }
    if (command.state.kind === "submitting") {
      return "Envoi de la commande en cours pour cette mission…";
    }
    if (command.state.kind === "outcome_unknown") {
      return t("ui.spaces.MissionsSpace.resultat_de_la_commande_prec_015207");
    }
    if (command.state.kind === "retryable") {
      return t("ui.spaces.MissionsSpace.la_commande_precedente_peut__fbd0fd");
    }
    if (!reason.trim()) {
      return t("ui.spaces.MissionsSpace.renseignez_un_motif_pour_act_dff392");
    }
    if (!confirmedRevision) {
      return t("ui.spaces.MissionsSpace.cochez_la_case_de_confirmati_48ae35");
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
    t,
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
          {t("ui.ipc.router.missions_echanges_436dcd")}{" "}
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
            data-testid="missions-btn-fermer-les-echanges"
          >
            {showExchanges
              ? t("ui.spaces.MissionsSpace.fermer_les_echanges_2b2b5c")
              : t("ui.spaces.MissionsSpace.voir_les_echanges_d723f7")}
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
            data-testid="missions-btn-fermer-les-decisions"
          >
            {showDecisions
              ? t("ui.spaces.MissionsSpace.fermer_les_decisions_588daf")
              : t("ui.spaces.MissionsSpace.examiner_une_decision_0db515")}
          </Button>
        </div>
      </div>

      <section
        className="mission-selection"
        aria-label={t("ui.spaces.MissionsSpace.mission_active_2bd694")}
      >
        <div className="space-actions">
          {missionRows.length > 0 || activeOnly ? (
            <label className="space-checkbox">
              <UiCheckbox
                checked={activeOnly}
                onChange={(event) => {
                  const nextActive = event.currentTarget.checked;
                  setFilterOverride({
                    active: nextActive,
                    nonce: missionTarget?.nonce ?? null,
                  });
                  pushMissionHistoryParams({ missionActive: nextActive ? "1" : null });
                }}
                data-testid="missions-toggle-item-l733"
              />
              <span>{t("ui.spaces.MissionsSpace.missions_actives_uniquement_9c3a43")}</span>
            </label>
          ) : null}
          {canQueryAllProjects ? (
            <label className="space-checkbox">
              <UiCheckbox
                checked={allProjectsMode}
                onChange={(event) => {
                  const nextAll = event.currentTarget.checked;
                  setAllProjectsOverride({
                    all: nextAll,
                    nonce: missionTarget?.nonce ?? null,
                  });
                  pushMissionHistoryParams({ missionAllProjects: nextAll ? "1" : null });
                }}
                data-testid="missions-toggle-item-l750"
              />
              <span>{t("ui.spaces.MissionsSpace.missions_de_tous_les_projets_72b199")}</span>
            </label>
          ) : null}
        </div>
        {activeOnly && missionTarget?.projectId === null && !allProjectsMode ? (
          <p className="space-muted">
            {t("ui.spaces.MissionsSpace.missions_actives_de_152049")}{" "}
            {projectsDir.selectedProject?.name ?? "ce projet"}.
          </p>
        ) : null}
        {allProjectsMode ? (
          <p className="space-muted">
            {t("ui.spaces.MissionsSpace.affichage_cumule_sur_tous_le_495610")}
          </p>
        ) : null}
        {projectId || allProjectsMode ? (
          <QueryStateView
            reading={missionsRead}
            emptyCheck={() =>
              missions.length === 0 && !explicitMissionMissing && !fetchedMissionFilteredOut
            }
            emptyLabel={
              activeOnly
                ? t("ui.spaces.MissionsSpace.aucune_mission_active_dans_c_d4c16b")
                : t("ui.spaces.MissionsSpace.aucune_mission_dans_ce_proje_5140cb")
            }
            errorLabel={t("ui.spaces.MissionsSpace.impossible_de_charger_les_mi_a189cc")}
            onRetry={refresh}
            testId="missions-query-item-l778"
          >
            {() => (
              <div className="space-stack">
                {needsDirectMissionLookup && directMissionRead.state === "loading" ? (
                  <p
                    role="status"
                    className="space-muted"
                    data-testid="missions-alert-recherche-de-la-mission-dema"
                  >
                    {t("ui.spaces.MissionsSpace.recherche_de_la_mission_dema_d5547e")}{" "}
                  </p>
                ) : null}
                {fetchedMissionFilteredOut ? (
                  <div
                    className="space-warning-box"
                    role="alert"
                    data-testid="missions-alert-item-l799"
                  >
                    <span>
                      {t("ui.spaces.AgentsSpace.la_mission_demandee_720025")}
                      <code className="mono">{selectedMissionId}</code>
                      {t("ui.spaces.MissionsSpace.est_masquee_par_le_filtre_mi_635bc2")}{" "}
                    </span>
                    <Button
                      className="control-button"
                      onPress={() => {
                        setFilterOverride({ active: false, nonce: missionTarget?.nonce ?? null });
                      }}
                      data-testid="missions-btn-afficher-toutes-les-missions"
                    >
                      {t("ui.spaces.MissionsSpace.afficher_toutes_les_missions_5f3aa8")}{" "}
                    </Button>
                  </div>
                ) : null}
                {explicitMissionMissing ? (
                  <div
                    className="space-error-box"
                    role="alert"
                    data-testid="missions-alert-afficher-les-missions-dispon"
                  >
                    <span>
                      {t("ui.spaces.AgentsSpace.la_mission_demandee_720025")}
                      <code className="mono">{selectedMissionId}</code>
                      {t("ui.spaces.MissionsSpace.est_introuvable_ou_indisponi_6956ab")}{" "}
                    </span>
                    {missions.length > 0 ? (
                      <Button
                        className="control-button"
                        onPress={() => {
                          chooseMission("");
                        }}
                        data-testid="missions-btn-afficher-les-missions-dispon"
                      >
                        {t("ui.spaces.MissionsSpace.afficher_les_missions_dispon_c07a0d")}{" "}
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
                      testId="missions-field-mission"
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
                      data-testid="missions-btn-charger-plus-de-missions"
                    >
                      {t("ui.spaces.MissionsSpace.charger_plus_de_missions_4d9c4e")}{" "}
                    </Button>
                    {scopedExtraMissions?.error ? (
                      <span
                        role="alert"
                        className="space-muted"
                        data-testid="missions-alert-impossible-de-charger-les-mi"
                      >
                        {t(
                          "ui.components.AgentReassignmentForm.impossible_de_charger_les_mi_09cf2b",
                        )}{" "}
                      </span>
                    ) : (
                      <span className="space-muted">
                        {t("ui.spaces.MissionsSpace.catalogue_partiel_2ef87e")}
                        {String(missions.length)}{" "}
                        {t("ui.spaces.MissionsSpace.missions_chargees_4c34a2")}{" "}
                      </span>
                    )}
                  </div>
                ) : null}
              </div>
            )}
          </QueryStateView>
        ) : (
          <p className="space-empty-note" data-testid="missions-view-choisissez-un-projet-pour-vo">
            {t("ui.spaces.MissionsSpace.choisissez_un_projet_pour_vo_0eace4")}
          </p>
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
                ? t("ui.spaces.MissionsSpace.aucune_mission_n_est_encore__7e7a35")
                : t("ui.spaces.MissionsSpace.pour_preparer_votre_premiere_e67230")}
            </p>
            {!readOnlySession && onNavigateSpace ? (
              <div className="space-actions">
                <Button
                  className="control-button control-button-primary"
                  onPress={() => {
                    onNavigateSpace("agents");
                  }}
                  data-testid="missions-btn-preparer-dans-agents"
                >
                  {t("ui.spaces.MissionsSpace.preparer_dans_agents_69cfca")}{" "}
                </Button>
                <Button
                  className="control-button"
                  onPress={() => {
                    onNavigateSpace("overview");
                  }}
                  data-testid="missions-btn-ouvrir-la-vue-d-ensemble"
                >
                  {t("ui.spaces.MissionsSpace.ouvrir_la_vue_d_ensemble_4268eb")}{" "}
                </Button>
              </div>
            ) : null}
          </div>
        ) : null}
        {mission ? (
          <div className="space-actions">
            <span className="badge" data-testid="missions-badge-item-l932">
              {formatEnumLabel(mission.state)}
            </span>
            <UiDisclosure className="space-muted">
              <UiDisclosureSummary data-testid="missions-disclosure-details-techniques-de-la-mis">
                {t("ui.spaces.MissionsSpace.details_techniques_de_la_mis_1046c9")}
              </UiDisclosureSummary>
              <dl className="space-kv-list">
                <div>
                  <dt>{t("auth.username")}</dt>
                  <dd className="mono">{mission.id}</dd>
                </div>
                <div>
                  <dt>{t("ui.components.VersionBadge.revision_d6cbfa")}</dt>
                  <dd>{mission.revision}</dd>
                </div>
                <div>
                  <dt>Responsable</dt>
                  <dd className="mono">{mission.ownerRef}</dd>
                </div>
              </dl>
            </UiDisclosure>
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
        <section
          className="space-subcard space-stack"
          aria-label={t("ui.spaces.MissionsSpace.decisions_et_approbations_858857")}
        >
          <h3>
            {t("ui.spaces.MissionsSpace.decisions_256c64")} {mission.title}
          </h3>
          <QueryStateView
            reading={decisions}
            emptyCheck={(page) => page.items.length === 0}
            emptyLabel={t("ui.spaces.MissionsSpace.aucune_decision_enregistree__79bb17")}
            onRetry={refresh}
            testId="missions-query-item-l1019"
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
                      <span className="badge" data-testid="missions-badge-item-l1034">
                        {formatEnumLabel(item.status)}
                      </span>
                    </li>
                  ))}
                </ul>
                {page.nextCursor ? (
                  <p
                    className="space-muted space-mt-1"
                    role="status"
                    data-testid="missions-alert-d-autres-decisions-sont-disp"
                  >
                    {t("ui.spaces.MissionsSpace.d_autres_decisions_sont_disp_ae811c")}{" "}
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
                data-testid="missions-btn-decisions-precedentes"
              >
                {t("ui.spaces.MissionsSpace.decisions_precedentes_7e69e8")}{" "}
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
                data-testid="missions-btn-decisions-suivantes"
              >
                {t("ui.spaces.MissionsSpace.decisions_suivantes_c1d61e")}{" "}
              </Button>
            </div>
          ) : null}
          {readOnlySession ? (
            <p className="space-muted space-mt-1" data-testid="mission-decisions-readonly-notice">
              {t("ui.spaces.MissionsSpace.les_decisions_et_revisions_d_03b3a7")}{" "}
            </p>
          ) : (
            <>
              <div className="space-form-grid">
                <label className="space-field">
                  <span>{t("ui.components.ui.StructuredDetailModal.decision_288791")}</span>
                  <UiSelect
                    className="control-input"
                    value={verdict}
                    onChange={(event) => {
                      const next = VERDICTS.find(
                        (item) => item.value === event.currentTarget.value,
                      );
                      if (next) setVerdict(next.value);
                      setConfirmed(null);
                    }}
                    data-testid="missions-select-item-l1084"
                  >
                    {VERDICTS.map((item) => (
                      <option key={item.value} value={item.value}>
                        {item.label}
                      </option>
                    ))}
                  </UiSelect>
                </label>
                <label className="space-field">
                  <span>{t("ui.spaces.MissionsSpace.motif_de_la_decision_87bb23")}</span>
                  <input
                    className="control-input"
                    value={reason}
                    onChange={(event) => {
                      setReasonDraft({ id: mission.id, value: event.currentTarget.value });
                      setConfirmed(null);
                    }}
                    data-testid="missions-input-item-l1104"
                  />
                </label>
              </div>
              <label className="space-checkbox">
                <UiCheckbox
                  checked={confirmedRevision}
                  onChange={(event) => {
                    setConfirmed(
                      event.currentTarget.checked
                        ? { id: mission.id, revision: mission.revision }
                        : null,
                    );
                  }}
                  data-testid="missions-toggle-item-l1115"
                />
                <span>
                  {t("ui.spaces.MissionsSpace.confirmer_la_decision_explic_f71914")} {mission.title}
                </span>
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
                  data-testid="missions-btn-confirmer-decision-mission"
                >
                  {t("ui.spaces.MissionsSpace.confirmer_decision_mission_8f0cac")}{" "}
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
                  data-testid="missions-btn-proposer-une-revision"
                >
                  {t("ui.spaces.MissionsSpace.proposer_une_revision_eb0438")}{" "}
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
        <section
          className="space-subcard space-stack"
          aria-label={t("ui.spaces.MissionsSpace.alertes_du_projet_22b038")}
        >
          <div className="panel-header">
            <h3>Alertes</h3>
            <label className="space-checkbox">
              <UiCheckbox
                checked={showResolvedAlerts}
                onChange={(event) => {
                  setShowResolvedAlerts(event.currentTarget.checked);
                  setAlertPages({ scopeKey: "", cursors: [] });
                }}
                data-testid="missions-toggle-item-l1194"
              />
              <span>{t("ui.spaces.MissionsSpace.inclure_les_alertes_resolues_9b1967")}</span>
            </label>
          </div>
          <QueryStateView
            reading={alerts}
            emptyCheck={(page) => page.items.length === 0}
            emptyLabel={
              showResolvedAlerts
                ? t("ui.spaces.MissionsSpace.aucune_alerte_enregistree_e8f8dc")
                : t("ui.spaces.MissionsSpace.aucune_alerte_active_51f506")
            }
            onRetry={refresh}
            testId="missions-query-item-l1205"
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
                            <span
                              className="badge badge-unknown"
                              data-testid="missions-badge-item-l1225"
                            >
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
                  <p
                    className="space-muted space-mt-1"
                    role="status"
                    data-testid="missions-alert-d-autres-alertes-sont-dispon"
                  >
                    {t("ui.spaces.MissionsSpace.d_autres_alertes_sont_dispon_1ffb69")}{" "}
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
                data-testid="missions-btn-alertes-precedentes"
              >
                {t("ui.spaces.MissionsSpace.alertes_precedentes_9d5ea8")}{" "}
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
                data-testid="missions-btn-alertes-suivantes"
              >
                {t("ui.spaces.MissionsSpace.alertes_suivantes_59f08d")}{" "}
              </Button>
            </div>
          ) : null}
        </section>
      ) : (
        <UiDisclosure className="orchestration-disclosure">
          <UiDisclosureSummary data-testid="missions-disclosure-etat-des-alertes-aucun-proje">
            {!projectId
              ? t("ui.spaces.MissionsSpace.etat_des_alertes_aucun_proje_26c38b")
              : alerts.state === "loading"
                ? t("ui.spaces.MissionsSpace.etat_des_alertes_chargement_97791d")
                : t("ui.spaces.MissionsSpace.etat_des_alertes_aucune_aler_c9330e")}
          </UiDisclosureSummary>
          {projectId ? (
            <div className="space-stack space-mt-1">
              <label className="space-checkbox">
                <UiCheckbox
                  checked={showResolvedAlerts}
                  onChange={(event) => {
                    setShowResolvedAlerts(event.currentTarget.checked);
                    setAlertPages({ scopeKey: "", cursors: [] });
                  }}
                  data-testid="missions-toggle-item-l1285"
                />
                <span>{t("ui.spaces.MissionsSpace.inclure_les_alertes_resolues_9b1967")}</span>
              </label>
              <QueryStateView
                reading={alerts}
                emptyCheck={(page) => page.items.length === 0}
                emptyLabel={t("ui.spaces.MissionsSpace.aucune_alerte_active_51f506")}
                onRetry={refresh}
                testId="missions-query-item-l1295"
              >
                {() => null}
              </QueryStateView>
            </div>
          ) : (
            <p className="space-empty-note" data-testid="missions-view-aucun-projet-selectionne">
              {t("ui.spaces.MissionsSpace.aucun_projet_selectionne_30ecd1")}
            </p>
          )}
        </UiDisclosure>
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
        requireDiagnosticMode
        spaceId="conversations"
        transport={transport}
        projectId={mission?.projectId || projectId}
        defaultAggregateId={mission?.id ?? null}
      />
    </section>
  );
}
