// SPDX-License-Identifier: Apache-2.0

import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { Button } from "react-aria-components";
import { AgentTreePanel } from "../components/AgentTreePanel";
import { HierarchyPanel } from "../components/HierarchyPanel";
import { SmartField } from "../components/SmartField";
import {
  decodeInvocations,
  decodeMissionRows,
  missionTitle,
  type InvocationRow,
  type MissionRow,
} from "../components/hierarchyData";
import { buildAgentTree, M0_MISSION_SUMMARY } from "../data/m0Fixtures";
import { decodeAgentTreeNodes } from "../ipc/connectedProjections";
import { useRuntimeContext } from "../ipc/runtimeContext";
import type { AgentNode, GuiQueryInput, PoolStatus, TransportAdapter } from "../ipc/types";
import { useIpcRead } from "../ipc/useIpcRead";
import { AgentCreationForm, type AgentCreationDraft } from "./AgentCreationForm";
import { AgentDelegationForm, type AgentDelegationDraft } from "./AgentDelegationForm";
import { TechnicalDetails } from "../components/ui/TechnicalDetails";
import {
  CommandFeedbackBox,
  ParityOperationDrawer,
  QueryStateView,
  asRecord,
  formatEnumLabel,
  readOptionalString,
  readString,
  readUrlSearchParam,
  useProjectDirectory,
  useUrlSearchParamSync,
} from "./shared";
import { isOrchestrationCommandLocked, useOrchestrationCommand } from "./useOrchestrationCommand";
import "./orchestrationSpaces.css";
import { useI18n } from "../i18n";
import { UiDisclosure, UiDisclosureSummary } from "../components/ui/UiDisclosure";

const TERMINAL_MISSION_STATES = new Set(["succeeded", "failed", "cancelled"]);
const TERMINAL_INVOCATION_STATES = new Set(["completed", "failed", "cancelled"]);

function isInterruptibleInvocationState(state: string): boolean {
  return !TERMINAL_INVOCATION_STATES.has(state.toLowerCase());
}

function decodeMissionPage(value: unknown): { items: MissionRow[]; nextCursor: string | null } {
  return {
    items: decodeMissionRows(value),
    nextCursor: Array.isArray(value) ? null : readOptionalString(asRecord(value), "next_cursor"),
  };
}

function decodeAgentDirectoryPage(value: unknown): {
  items: AgentNode[];
  nextCursor: string | null;
} {
  return {
    items: decodeAgentTreeNodes(value),
    nextCursor: Array.isArray(value) ? null : readOptionalString(asRecord(value), "next_cursor"),
  };
}

function decodeInvocationsPage(value: unknown): {
  items: InvocationRow[];
  nextCursor: string | null;
} {
  return {
    items: decodeInvocations(value),
    nextCursor: Array.isArray(value) ? null : readOptionalString(asRecord(value), "next_cursor"),
  };
}

function decodeContextManifest(value: unknown) {
  const record = asRecord(value);
  return {
    id: readString(record, "manifest_id"),
    selection: readString(record, "selection", "non renseigné"),
    availability: readString(record, "availability", "non renseignée"),
    transmissionState: readString(record, "transmission_state", "non renseigné"),
  };
}

export function AgentsSpace({
  transport,
  agents: providedAgents,
  pool,
  selectedAgentId = null,
  onSelectAgent,
  onNavigateSpace,
  demoMode = false,
  daemonReady = true,
  creationRequest,
  onOpenTerminal,
  onOpenRun,
}: {
  transport: TransportAdapter;
  agents?: readonly AgentNode[];
  pool?: PoolStatus | null;
  selectedAgentId?: string | null;
  onSelectAgent?: (agent: AgentNode) => void;
  onNavigateSpace?: (spaceId: "activity") => void;
  demoMode?: boolean;
  daemonReady?: boolean;
  creationRequest?: { level: AgentNode["level"]; sequence: number } | null;
  onOpenTerminal?: (terminalId: string) => void;
  onOpenRun?: (runId: string) => void;
}) {
  const { t } = useI18n();
  const runtime = useRuntimeContext();
  const readOnlySession = runtime.remoteSession?.read_only === true;
  const headingId = useId();
  const creationPanel = useRef<HTMLElement>(null);
  const [attempt, setAttempt] = useState(0);
  const requestSeq = creationRequest?.sequence ?? null;
  const [localCreation, setLocalCreation] = useState<{
    opened: boolean;
    mode: "task" | "delegation";
    level: AgentNode["level"];
    sessionId: number;
    overriddenSeq: number | null;
  }>(() => ({
    opened: !readOnlySession && Boolean(creationRequest),
    mode: creationRequest ? "delegation" : "task",
    level: creationRequest?.level ?? "N",
    sessionId: 0,
    overriddenSeq: requestSeq,
  }));
  const usesIncomingRequest =
    !readOnlySession &&
    creationRequest !== undefined &&
    creationRequest !== null &&
    localCreation.overriddenSeq !== creationRequest.sequence;
  const creationOpened = readOnlySession
    ? false
    : usesIncomingRequest
      ? true
      : localCreation.opened;
  const creationMode = usesIncomingRequest ? "delegation" : localCreation.mode;
  const creationLevel = usesIncomingRequest ? creationRequest.level : localCreation.level;
  const activeDelegationLevelRef = useRef<AgentNode["level"]>(creationLevel);
  useEffect(() => {
    activeDelegationLevelRef.current = creationLevel;
  }, [creationLevel, usesIncomingRequest, localCreation.sessionId]);
  useEffect(() => {
    if (creationOpened)
      creationPanel.current?.querySelector<HTMLElement>("input, select, textarea, button")?.focus();
  }, [creationOpened, creationLevel, localCreation.sessionId, requestSeq]);
  const [showDirectory, setShowDirectory] = useState(() => {
    const tab = readUrlSearchParam("agentTab");
    return tab === "directory" || tab === "both";
  });
  const [inspectionOpen, setInspectionOpen] = useState(() => {
    const tab = readUrlSearchParam("agentTab");
    return tab === "commands" || tab === "both";
  });
  const [selectedMissionId, setSelectedMissionId] = useState(
    () => readUrlSearchParam("mission") ?? "",
  );
  const [selectedInvocationId, setSelectedInvocationId] = useState(
    () => readUrlSearchParam("invocation") ?? "",
  );
  const [localSelectedId, setLocalSelectedId] = useState<string | null>(() =>
    readUrlSearchParam("directoryAgent"),
  );
  useEffect(() => {
    if (typeof window === "undefined") {
      return;
    }
    const onPopState = (): void => {
      const tab = readUrlSearchParam("agentTab");
      setShowDirectory(tab === "directory" || tab === "both");
      setInspectionOpen(tab === "commands" || tab === "both");
      setSelectedMissionId(readUrlSearchParam("mission") ?? "");
      setSelectedInvocationId(readUrlSearchParam("invocation") ?? "");
      setLocalSelectedId(readUrlSearchParam("directoryAgent"));
    };
    window.addEventListener("popstate", onPopState);
    return () => {
      window.removeEventListener("popstate", onPopState);
    };
  }, []);
  useUrlSearchParamSync({
    mission: selectedMissionId || null,
    invocation: selectedInvocationId || null,
    directoryAgent: localSelectedId,
    agentTab:
      inspectionOpen && showDirectory
        ? "both"
        : inspectionOpen
          ? "commands"
          : showDirectory
            ? "directory"
            : null,
  });
  const demoAgents = useMemo(
    () => (demoMode ? (providedAgents ?? buildAgentTree(30)) : undefined),
    [demoMode, providedAgents],
  );
  const projectsDir = useProjectDirectory(transport, null, attempt, daemonReady);
  const projectId = projectsDir.selectedProjectId;
  const pageScopeKey = `${projectId ?? "none"}:${String(attempt)}`;
  const currentScopeKeyRef = useRef(pageScopeKey);
  currentScopeKeyRef.current = pageScopeKey;

  // AUI-4259 : conserver les brouillons de création/délégation par projet et mission lors d’une bascule de mode.
  const [taskDrafts, setTaskDrafts] = useState<ReadonlyMap<string, AgentCreationDraft>>(
    () => new Map(),
  );
  const [delegationDrafts, setDelegationDrafts] = useState<
    ReadonlyMap<string, AgentDelegationDraft>
  >(() => new Map());

  const [extraMissions, setExtraMissions] = useState<{
    key: string;
    items: MissionRow[];
    nextCursor: string | null | undefined;
    loading: boolean;
    error: string | null;
  }>({ key: "", items: [], nextCursor: undefined, loading: false, error: null });
  const [extraDirectoryAgents, setExtraDirectoryAgents] = useState<{
    key: string;
    items: AgentNode[];
    nextCursor: string | null | undefined;
    loading: boolean;
    error: string | null;
  }>({ key: "", items: [], nextCursor: undefined, loading: false, error: null });
  const [extraInvocations, setExtraInvocations] = useState<{
    key: string;
    items: InvocationRow[];
    nextCursor: string | null | undefined;
    loading: boolean;
    error: string | null;
  }>({ key: "", items: [], nextCursor: undefined, loading: false, error: null });

  const scopedRequest = useMemo<GuiQueryInput | null>(
    () => (daemonReady && projectId ? { project_id: projectId, payload: {} } : null),
    [daemonReady, projectId],
  );
  const directoryRequest = useMemo<GuiQueryInput | null>(
    () =>
      daemonReady && showDirectory && !demoMode && !providedAgents
        ? { project_id: projectId, payload: {} }
        : null,
    [daemonReady, demoMode, projectId, providedAgents, showDirectory],
  );

  const missionsRead = useIpcRead(
    transport,
    "ListMissions",
    scopedRequest,
    decodeMissionPage,
    attempt,
  );
  const agentsRead = useIpcRead(
    transport,
    "ListAgents",
    directoryRequest,
    decodeAgentDirectoryPage,
    attempt,
  );
  const invocationsRead = useIpcRead(
    transport,
    "ListInvocations",
    inspectionOpen ? scopedRequest : null,
    decodeInvocationsPage,
    attempt,
  );

  const activeExtraMissions = extraMissions.key === pageScopeKey ? extraMissions : null;
  const activeExtraAgents = extraDirectoryAgents.key === pageScopeKey ? extraDirectoryAgents : null;
  const activeExtraInvocations = extraInvocations.key === pageScopeKey ? extraInvocations : null;

  const missionsNextCursor =
    activeExtraMissions && activeExtraMissions.nextCursor !== undefined
      ? activeExtraMissions.nextCursor
      : missionsRead.state === "ready"
        ? missionsRead.data.nextCursor
        : null;
  const directoryNextCursor =
    activeExtraAgents && activeExtraAgents.nextCursor !== undefined
      ? activeExtraAgents.nextCursor
      : agentsRead.state === "ready"
        ? agentsRead.data.nextCursor
        : null;
  const invocationsNextCursor =
    activeExtraInvocations && activeExtraInvocations.nextCursor !== undefined
      ? activeExtraInvocations.nextCursor
      : invocationsRead.state === "ready"
        ? invocationsRead.data.nextCursor
        : null;

  const loadMoreMissions = useCallback(() => {
    if (!projectId || !missionsNextCursor || activeExtraMissions?.loading) return;
    const cursorToFetch = missionsNextCursor;
    const requestScopeKey = pageScopeKey;
    setExtraMissions((prev) => ({
      key: requestScopeKey,
      items: prev.key === requestScopeKey ? prev.items : [],
      nextCursor: prev.key === requestScopeKey ? prev.nextCursor : cursorToFetch,
      loading: true,
      error: null,
    }));
    void transport
      .executeQuery("ListMissions", {
        project_id: projectId,
        payload: { opaque_cursor: cursorToFetch },
      })
      .then(
        ({ result }) => {
          // AUI-4505 : ignorer toute réponse d’une génération révolue.
          if (currentScopeKeyRef.current !== requestScopeKey) return;
          const decoded = decodeMissionPage(result);
          setExtraMissions((prev) => {
            if (currentScopeKeyRef.current !== requestScopeKey) return prev;
            return {
              key: requestScopeKey,
              items: [...(prev.key === requestScopeKey ? prev.items : []), ...decoded.items],
              nextCursor: decoded.nextCursor,
              loading: false,
              error: null,
            };
          });
        },
        () => {
          if (currentScopeKeyRef.current !== requestScopeKey) return;
          setExtraMissions((prev) => {
            if (currentScopeKeyRef.current !== requestScopeKey) return prev;
            return {
              key: requestScopeKey,
              items: prev.key === requestScopeKey ? prev.items : [],
              nextCursor: cursorToFetch,
              loading: false,
              error: t("ui.components.AgentReassignmentForm.impossible_de_charger_les_mi_09cf2b"),
            };
          });
        },
      );
  }, [activeExtraMissions?.loading, missionsNextCursor, pageScopeKey, projectId, transport, t]);

  const loadMoreDirectoryAgents = useCallback(() => {
    if (!directoryNextCursor || activeExtraAgents?.loading) return;
    const cursorToFetch = directoryNextCursor;
    const requestScopeKey = pageScopeKey;
    setExtraDirectoryAgents((prev) => ({
      key: requestScopeKey,
      items: prev.key === requestScopeKey ? prev.items : [],
      nextCursor: prev.key === requestScopeKey ? prev.nextCursor : cursorToFetch,
      loading: true,
      error: null,
    }));
    void transport
      .executeQuery("ListAgents", {
        project_id: projectId,
        payload: { opaque_cursor: cursorToFetch },
      })
      .then(
        ({ result }) => {
          if (currentScopeKeyRef.current !== requestScopeKey) return;
          const decoded = decodeAgentDirectoryPage(result);
          setExtraDirectoryAgents((prev) => {
            if (currentScopeKeyRef.current !== requestScopeKey) return prev;
            return {
              key: requestScopeKey,
              items: [...(prev.key === requestScopeKey ? prev.items : []), ...decoded.items],
              nextCursor: decoded.nextCursor,
              loading: false,
              error: null,
            };
          });
        },
        () => {
          if (currentScopeKeyRef.current !== requestScopeKey) return;
          setExtraDirectoryAgents((prev) => {
            if (currentScopeKeyRef.current !== requestScopeKey) return prev;
            return {
              key: requestScopeKey,
              items: prev.key === requestScopeKey ? prev.items : [],
              nextCursor: cursorToFetch,
              loading: false,
              error: t("ui.spaces.AgentDelegationForm.impossible_de_charger_les_ag_4dde89"),
            };
          });
        },
      );
  }, [activeExtraAgents?.loading, directoryNextCursor, pageScopeKey, projectId, transport, t]);

  const loadMoreInvocations = useCallback(() => {
    if (!projectId || !invocationsNextCursor || activeExtraInvocations?.loading) return;
    const cursorToFetch = invocationsNextCursor;
    const requestScopeKey = pageScopeKey;
    setExtraInvocations((prev) => ({
      key: requestScopeKey,
      items: prev.key === requestScopeKey ? prev.items : [],
      nextCursor: prev.key === requestScopeKey ? prev.nextCursor : cursorToFetch,
      loading: true,
      error: null,
    }));
    void transport
      .executeQuery("ListInvocations", {
        project_id: projectId,
        payload: { opaque_cursor: cursorToFetch },
      })
      .then(
        ({ result }) => {
          if (currentScopeKeyRef.current !== requestScopeKey) return;
          const decoded = decodeInvocationsPage(result);
          setExtraInvocations((prev) => {
            if (currentScopeKeyRef.current !== requestScopeKey) return prev;
            return {
              key: requestScopeKey,
              items: [...(prev.key === requestScopeKey ? prev.items : []), ...decoded.items],
              nextCursor: decoded.nextCursor,
              loading: false,
              error: null,
            };
          });
        },
        () => {
          if (currentScopeKeyRef.current !== requestScopeKey) return;
          setExtraInvocations((prev) => {
            if (currentScopeKeyRef.current !== requestScopeKey) return prev;
            return {
              key: requestScopeKey,
              items: prev.key === requestScopeKey ? prev.items : [],
              nextCursor: cursorToFetch,
              loading: false,
              error: t("ui.components.HierarchyInspector.impossible_de_charger_les_ex_f88ca9"),
            };
          });
        },
      );
  }, [
    activeExtraInvocations?.loading,
    invocationsNextCursor,
    pageScopeKey,
    projectId,
    transport,
    t,
  ]);

  const missions = useMemo(() => {
    if (missionsRead.state !== "ready") return [];
    const seen = new Set<string>();
    const combined: MissionRow[] = [];
    for (const row of [...missionsRead.data.items, ...(activeExtraMissions?.items ?? [])]) {
      if (seen.has(row.id)) continue;
      seen.add(row.id);
      combined.push(row);
    }
    return combined.map((item, index) => ({
      ...item,
      title: missionTitle(item, index, projectsDir.selectedProject?.name),
    }));
  }, [activeExtraMissions?.items, missionsRead, projectsDir.selectedProject?.name]);

  // AUI-4507 (P1) : distinguer absence de choix et mission explicitement demandée absente des pages chargées.
  // Ne jamais substituer une autre mission tant que la mission demandée manque.
  const hasExplicitMission = selectedMissionId.trim().length > 0;
  const matchedMission = useMemo(
    () =>
      hasExplicitMission ? (missions.find((item) => item.id === selectedMissionId) ?? null) : null,
    [hasExplicitMission, missions, selectedMissionId],
  );
  const missingMissionTarget =
    hasExplicitMission && missionsRead.state === "ready" && !matchedMission;
  const mission = useMemo(
    () =>
      hasExplicitMission
        ? matchedMission
        : (missions.find((item) => item.state === "active") ??
          missions.find((item) => item.state === "paused") ??
          missions.find((item) => !TERMINAL_MISSION_STATES.has(item.state)) ??
          missions[0] ??
          null),
    [hasExplicitMission, matchedMission, missions],
  );
  const creationDraftKey = `${projectId ?? "none"}:${mission?.id ?? "none"}`;
  // AUI-5209 : cloisonner les brouillons de délégation par (projet, mission, niveau)
  // tout en conservant l’instance du formulaire lors d’un changement interne du sélecteur de niveau.
  const delegationDraftKey = `${creationDraftKey}:${creationLevel}`;
  const delegationFormKey = `${creationDraftKey}:${
    usesIncomingRequest
      ? `req-${String(creationRequest.sequence)}`
      : `local-${String(localCreation.sessionId)}`
  }`;

  const invocations = useMemo(() => {
    if (invocationsRead.state !== "ready") return [];
    const seen = new Set<string>();
    const combined: InvocationRow[] = [];
    for (const row of [...invocationsRead.data.items, ...(activeExtraInvocations?.items ?? [])]) {
      if (seen.has(row.id)) continue;
      seen.add(row.id);
      combined.push(row);
    }
    return combined;
  }, [activeExtraInvocations?.items, invocationsRead]);

  // AUI-3079: only apply single-entry default when no explicit target was requested
  const matchedInvocation = selectedInvocationId
    ? (invocations.find((item) => item.id === selectedInvocationId) ?? null)
    : null;
  const missingInvocationTarget = Boolean(
    selectedInvocationId && invocationsRead.state === "ready" && !matchedInvocation,
  );
  const invocation = selectedInvocationId
    ? matchedInvocation
    : invocations.length === 1
      ? (invocations[0] ?? null)
      : null;
  const invocationId = invocation?.id ?? null;

  const canPauseMission = mission?.state === "active";
  const canResumeMission =
    mission?.state === "paused" || mission?.state === "blocked" || mission?.state === "ready";
  const isTerminalMission = mission ? TERMINAL_MISSION_STATES.has(mission.state) : false;
  const isInvocationTerminal = invocation
    ? !isInterruptibleInvocationState(invocation.state)
    : false;

  const contextRequest = useMemo<GuiQueryInput | null>(
    () =>
      inspectionOpen && daemonReady && projectId && invocationId
        ? { project_id: projectId, payload: { invocation_id: invocationId } }
        : null,
    [daemonReady, inspectionOpen, invocationId, projectId],
  );
  const contextRead = useIpcRead(
    transport,
    "GetContextManifest",
    contextRequest,
    decodeContextManifest,
    attempt,
  );

  const directoryAgents = useMemo(() => {
    if (agentsRead.state !== "ready") return [];
    const seen = new Set<string>();
    const combined: AgentNode[] = [];
    for (const row of [...agentsRead.data.items, ...(activeExtraAgents?.items ?? [])]) {
      if (seen.has(row.id)) continue;
      seen.add(row.id);
      combined.push(row);
    }
    return combined;
  }, [activeExtraAgents?.items, agentsRead]);

  const agents = providedAgents ?? demoAgents ?? directoryAgents;
  const effectivePool = pool !== undefined ? pool : demoMode ? M0_MISSION_SUMMARY.pool : null;
  const effectiveSelectedId = localSelectedId ?? selectedAgentId ?? agents[0]?.id ?? null;
  const refresh = useCallback(() => {
    setAttempt((previous) => previous + 1);
  }, []);
  const command = useOrchestrationCommand(transport, refresh);
  const commandLocked = isOrchestrationCommandLocked(command.state);
  const commandFeedback =
    command.state.kind === "refused" ? (
      <div className="space-error-box" role="alert" data-testid="agents-command-feedback">
        <div>
          <strong>{t("ui.spaces.AgentsSpace.l_action_a_ete_refusee_par_l_d0aade")}</strong>
          <p>{t("ui.spaces.AgentsSpace.verifiez_les_parametres_choi_d6f13d")}</p>
          <UiDisclosure className="ovpt-disclosure space-muted">
            <UiDisclosureSummary data-testid="agents-disclosure-details-du-refus">
              {t("ui.spaces.AgentsSpace.details_du_refus_0bad8b")}
            </UiDisclosureSummary>
            <p>{command.state.message}</p>
            <p>
              {command.state.code} · {command.state.operation}
            </p>
          </UiDisclosure>
        </div>
      </div>
    ) : (
      <CommandFeedbackBox
        state={command.state}
        testId="agents-command-feedback"
        onRetryPreserved={() => {
          void command.retryPreserved();
        }}
        onInspectReceipt={() => {
          void command.inspectReceipt();
        }}
      />
    );

  const renderMissionSelector = (fieldLabel: string) => {
    if (!projectId) {
      return (
        <p className="space-muted">
          {t("ui.spaces.AgentsSpace.choisissez_un_projet_pour_af_fdb1e5")}
        </p>
      );
    }
    if (missionsRead.state === "loading") {
      return (
        <p className="space-muted" role="status" data-testid="agents-alert-chargement-des-missions">
          {t("ui.spaces.AgentsSpace.chargement_des_missions_3b04f5")}{" "}
        </p>
      );
    }
    if (missionsRead.state === "error") {
      return (
        <div className="space-error-box" role="alert" data-testid="agents-alert-item-l584">
          <span>{t("ui.spaces.AgentsSpace.impossible_de_charger_les_mi_988f8f")}</span>
          <Button className="control-button" onPress={refresh} data-testid="agents-btn-retry">
            {t("errorBoundary.retry")}{" "}
          </Button>
        </div>
      );
    }
    if (missions.length === 0 && !missingMissionTarget) {
      return (
        <p className="space-muted">
          {t("ui.spaces.AgentsSpace.preparez_une_mission_pour_y__8b8e4e")}
        </p>
      );
    }
    const loadedMissionsCountLabel = t(
      "ui.spaces.AgentsSpace.p0_p1_d_autres_pages_sont_di_f2a604",
      {
        p0: String(missions.length),
        p1: missions.length > 1 ? "missions chargées" : "mission chargée",
      },
    );
    return (
      <div className="space-stack">
        {missingMissionTarget ? (
          <div className="space-error-box" role="alert" data-testid="missing-mission-alert">
            <span>
              {t("ui.spaces.AgentsSpace.la_mission_demandee_720025")}
              <code className="mono">{selectedMissionId}</code>
              {t("ui.spaces.AgentsSpace.est_absente_des_pages_charge_ee0e1f")}{" "}
              {missionsNextCursor
                ? t("ui.spaces.AgentsSpace.chargez_les_pages_suivantes__234e6d")
                : t("ui.spaces.AgentsSpace.ou_n_existe_plus_effacez_la__6bbe14")}
            </span>
            <div className="space-actions">
              {missionsNextCursor ? (
                <Button
                  className="control-button"
                  isDisabled={activeExtraMissions?.loading === true}
                  onPress={loadMoreMissions}
                  data-testid="agents-btn-charger-les-missions-suivant"
                >
                  {activeExtraMissions?.loading === true
                    ? "Chargement des missions…"
                    : t("ui.components.AgentReassignmentForm.charger_les_missions_suivant_53e693")}
                </Button>
              ) : null}
              <Button
                className="control-button"
                onPress={() => {
                  setSelectedMissionId("");
                }}
                data-testid="agents-btn-effacer-la-selection"
              >
                {t("ui.spaces.AgentsSpace.effacer_la_selection_d8753c")}{" "}
              </Button>
              {missionsNextCursor ? (
                <span className="space-muted">{loadedMissionsCountLabel}</span>
              ) : null}
            </div>
          </div>
        ) : null}
        {missions.length > 1 || (missingMissionTarget && missions.length > 0) ? (
          <SmartField
            label={fieldLabel}
            value={mission?.id ?? ""}
            loading={activeExtraMissions?.loading === true}
            options={missions.map((item) => ({
              value: item.id,
              label: item.title,
              description: formatEnumLabel(item.state),
              keywords: [item.id],
            }))}
            onValueChange={setSelectedMissionId}
            testId="agents-field-field-label"
          />
        ) : mission ? (
          <p className="space-muted">
            {mission.title} · {formatEnumLabel(mission.state)}
          </p>
        ) : null}
        {/* AUI-5208 : une seule commande « Charger les missions suivantes » par sélecteur. */}
        {missionsNextCursor && !missingMissionTarget ? (
          <div className="space-actions">
            <Button
              className="control-button"
              isDisabled={activeExtraMissions?.loading === true}
              onPress={loadMoreMissions}
              data-testid="agents-btn-charger-les-missions-suivant-2"
            >
              {activeExtraMissions?.loading === true
                ? "Chargement des missions…"
                : t("ui.components.AgentReassignmentForm.charger_les_missions_suivant_53e693")}
            </Button>
            <span className="space-muted">{loadedMissionsCountLabel}</span>
          </div>
        ) : null}
        {activeExtraMissions?.error ? (
          <p className="space-muted" role="alert" data-testid="agents-alert-item-l678">
            {activeExtraMissions.error}
          </p>
        ) : null}
      </div>
    );
  };

  return (
    <section className="space-stack orchestration-space" aria-labelledby={headingId}>
      <section className="panel-card space-panel space-stack">
        <div className="panel-header orchestration-header">
          <h2 id={headingId} className="panel-title">
            Agents
          </h2>
          <Button
            className="control-button control-button-primary"
            isDisabled={readOnlySession && !creationOpened}
            aria-expanded={creationOpened}
            onPress={() => {
              if (readOnlySession && !creationOpened) return;
              setLocalCreation((prev) => ({
                opened: !creationOpened,
                mode: creationMode,
                level: activeDelegationLevelRef.current,
                sessionId: prev.sessionId,
                overriddenSeq: requestSeq,
              }));
            }}
            data-testid="agents-btn-fermer-la-creation"
          >
            {creationOpened
              ? t("ui.spaces.AgentsSpace.fermer_la_creation_5b47b4")
              : t("ui.components.HierarchyDiagram.ajouter_un_agent_f503c2")}
          </Button>
        </div>

        {creationOpened ? (
          <section
            ref={creationPanel}
            className="orchestration-section"
            aria-label={t("ui.spaces.AgentsSpace.mission_de_l_agent_f6c19b")}
          >
            {renderMissionSelector("Mission")}
            <div className="space-actions">
              <Button
                className="control-button"
                aria-pressed={creationMode === "task"}
                onPress={() => {
                  setLocalCreation((prev) => ({
                    opened: true,
                    mode: "task",
                    level: activeDelegationLevelRef.current,
                    sessionId: prev.sessionId,
                    overriddenSeq: requestSeq,
                  }));
                }}
                data-testid="agents-btn-depuis-une-tache"
              >
                {t("ui.spaces.AgentsSpace.depuis_une_tache_423916")}{" "}
              </Button>
              <Button
                className="control-button"
                aria-pressed={creationMode === "delegation"}
                onPress={() => {
                  setLocalCreation((prev) => ({
                    opened: true,
                    mode: "delegation",
                    level: activeDelegationLevelRef.current,
                    sessionId: prev.sessionId,
                    overriddenSeq: requestSeq,
                  }));
                }}
                data-testid="agents-btn-deleguer-un-mandat"
              >
                {t("ui.spaces.AgentsSpace.deleguer_un_mandat_11e914")}{" "}
              </Button>
            </div>
            {creationMode === "delegation" && projectId ? (
              <AgentDelegationForm
                key={delegationFormKey}
                transport={transport}
                projectId={projectId}
                mission={mission}
                command={command}
                attempt={attempt}
                initialLevel={creationLevel}
                draft={delegationDrafts.get(delegationDraftKey)}
                onDraftChange={(next) => {
                  activeDelegationLevelRef.current = next.level;
                  setDelegationDrafts((prev) => {
                    const updated = new Map(prev);
                    updated.set(`${creationDraftKey}:${next.level}`, next);
                    return updated;
                  });
                }}
              />
            ) : (
              <AgentCreationForm
                key={creationDraftKey}
                transport={transport}
                projectId={projectId}
                mission={mission}
                command={command}
                attempt={attempt}
                draft={taskDrafts.get(creationDraftKey)}
                onDraftChange={(next) => {
                  setTaskDrafts((prev) => {
                    const updated = new Map(prev);
                    updated.set(creationDraftKey, next);
                    return updated;
                  });
                }}
              />
            )}
            {commandFeedback}
          </section>
        ) : null}

        <HierarchyPanel
          transport={transport}
          projectId={projectId}
          enabled={daemonReady}
          attempt={attempt}
          mission={mission}
          onRefresh={refresh}
          selectedAgentId={selectedAgentId}
          {...(onOpenTerminal ? { onOpenTerminal } : {})}
          {...(onOpenRun ? { onOpenRun } : {})}
          {...(!readOnlySession
            ? {
                onCreateAgent: (level: AgentNode["level"] = "N") => {
                  activeDelegationLevelRef.current = level;
                  setLocalCreation((prev) => ({
                    opened: true,
                    mode: "delegation",
                    level,
                    sessionId: prev.sessionId + 1,
                    overriddenSeq: requestSeq,
                  }));
                },
              }
            : {})}
          {...(demoAgents ? { demoAgents } : {})}
          {...(onNavigateSpace
            ? {
                onOpenActivity: () => {
                  onNavigateSpace("activity");
                },
              }
            : {})}
        />

        <div className="space-actions">
          <Button
            className="control-button"
            aria-expanded={inspectionOpen}
            onPress={() => {
              setInspectionOpen((open) => !open);
            }}
            data-testid="agents-btn-executions-et-commandes-d-ag"
          >
            {t("ui.spaces.AgentsSpace.executions_et_commandes_d_ag_228a1a")}{" "}
          </Button>
          <Button
            className="control-button"
            aria-expanded={showDirectory}
            onPress={() => {
              setShowDirectory((open) => !open);
            }}
            data-testid="agents-btn-liste-et-details-techniques"
          >
            {t("ui.spaces.AgentsSpace.liste_et_details_techniques__8903c9")}{" "}
          </Button>
        </div>

        {inspectionOpen ? (
          <div className="space-stack space-mt-2">
            <section
              className="space-subcard space-stack"
              aria-label={t("ui.spaces.AgentsSpace.commandes_de_mission_4ed14f")}
            >
              <h3>{t("ui.spaces.AgentsSpace.commandes_de_mission_4ed14f")}</h3>
              {renderMissionSelector(t("ui.spaces.AgentsSpace.mission_ciblee_8fbfa8"))}
              {mission ? (
                <p className="space-muted" data-testid="agents-mission-command-target">
                  {t("ui.spaces.AgentsSpace.cible_explicite_defc3e")}{" "}
                  <strong>{mission.title}</strong> · {formatEnumLabel(mission.state)}
                </p>
              ) : null}
              <div className="space-actions">
                <Button
                  className="control-button"
                  isDisabled={
                    readOnlySession || !projectId || !mission || !canPauseMission || commandLocked
                  }
                  onPress={() => {
                    if (
                      readOnlySession ||
                      !projectId ||
                      !mission ||
                      !canPauseMission ||
                      commandLocked
                    )
                      return;
                    void command.submit("PauseMission", {
                      projectId,
                      aggregateId: mission.id,
                      expectedRevision: mission.revision,
                      payload: { reason: "Pause demandée depuis Agents" },
                    });
                  }}
                  data-testid="agents-btn-pause-mission"
                >
                  {t("ui.spaces.AgentsSpace.pause_mission_d231cc")}{" "}
                </Button>
                <Button
                  className="control-button"
                  isDisabled={
                    readOnlySession || !projectId || !mission || !canResumeMission || commandLocked
                  }
                  onPress={() => {
                    if (
                      readOnlySession ||
                      !projectId ||
                      !mission ||
                      !canResumeMission ||
                      commandLocked
                    )
                      return;
                    void command.submit("ResumeMission", {
                      projectId,
                      aggregateId: mission.id,
                      expectedRevision: mission.revision,
                      payload: { reason: "Reprise demandée depuis Agents" },
                    });
                  }}
                  data-testid="agents-btn-reprise-mission"
                >
                  {t("ui.spaces.AgentsSpace.reprise_mission_edce04")}{" "}
                </Button>
              </div>
              {readOnlySession ? (
                <p className="space-muted">
                  {t("ui.spaces.AgentsSpace.les_commandes_de_mission_son_a0c74a")}{" "}
                </p>
              ) : missingMissionTarget ? (
                <p className="space-muted">
                  {t("ui.spaces.AgentsSpace.la_mission_demandee_n_est_pa_555143")}{" "}
                </p>
              ) : !projectId || !mission ? (
                <p className="space-muted">
                  {t("ui.spaces.AgentsSpace.selectionnez_un_projet_et_un_67ebea")}{" "}
                </p>
              ) : isTerminalMission ? (
                <p className="space-muted">
                  {t("ui.spaces.AgentsSpace.mission_terminee_ee5635")}
                  {formatEnumLabel(mission.state)}
                  {t("ui.spaces.AgentsSpace.pause_et_reprise_indisponibl_595fda")}{" "}
                </p>
              ) : !canPauseMission && !canResumeMission ? (
                <p className="space-muted">
                  {t("ui.spaces.AgentsSpace.mission_a_l_etat_54c9a2")}{" "}
                  {formatEnumLabel(mission.state)}{" "}
                  {t("ui.spaces.AgentsSpace.aucune_transition_de_pause_o_54b585")}{" "}
                </p>
              ) : null}
            </section>

            <section
              className="space-subcard space-stack"
              aria-label={t("ui.spaces.AgentsSpace.executions_d_agent_ec91a8")}
            >
              <h3>{t("ui.spaces.AgentsSpace.executions_d_agent_ec91a8")}</h3>
              {projectId ? (
                <QueryStateView
                  reading={invocationsRead}
                  emptyCheck={() => invocations.length === 0}
                  emptyLabel={t(
                    "ui.components.WorkflowRunPanel.aucune_execution_enregistree_597cca",
                  )}
                  onRetry={refresh}
                  testId="agents-query-item-l946"
                >
                  {() => (
                    <div className="space-stack">
                      <SmartField
                        label={t("ui.components.WorkflowRunPanel.execution_9b1e0b")}
                        value={invocation?.id ?? ""}
                        loading={activeExtraInvocations?.loading === true}
                        options={invocations.map((item, index) => ({
                          value: item.id,
                          label: `Exécution ${String(index + 1)}`,
                          description: formatEnumLabel(item.state),
                          keywords: [item.id, item.agentId],
                        }))}
                        onValueChange={setSelectedInvocationId}
                        testId="agents-field-execution"
                      />
                      {invocationsNextCursor ? (
                        <div className="space-actions">
                          <Button
                            className="control-button"
                            isDisabled={activeExtraInvocations?.loading === true}
                            onPress={loadMoreInvocations}
                            data-testid="agents-btn-chargement-des-executions"
                          >
                            {activeExtraInvocations?.loading === true
                              ? t(
                                  "ui.components.HierarchyInspector.chargement_des_executions_084bc1",
                                )
                              : t("ui.spaces.AgentsSpace.charger_les_executions_suiva_7c9481")}
                          </Button>
                          <span className="space-muted">
                            {invocations.length}{" "}
                            {t("ui.spaces.AgentsSpace.executions_chargees_d_autres_2b934e")}{" "}
                          </span>
                        </div>
                      ) : null}
                      {activeExtraInvocations?.error ? (
                        <p
                          className="space-muted"
                          role="alert"
                          data-testid="agents-alert-item-l988"
                        >
                          {activeExtraInvocations.error}
                        </p>
                      ) : null}
                    </div>
                  )}
                </QueryStateView>
              ) : (
                <p
                  className="space-empty-note"
                  data-testid="agents-view-choisissez-un-projet-pour-vo"
                >
                  {t("ui.spaces.AgentsSpace.choisissez_un_projet_pour_vo_9fae26")}
                </p>
              )}
              {missingInvocationTarget ? (
                <div
                  className="space-error-box"
                  role="alert"
                  data-testid="missing-invocation-alert"
                >
                  <span>
                    {t("ui.spaces.AgentsSpace.l_execution_demandee_af3c44")}
                    {selectedInvocationId}
                    {t("ui.spaces.AgentsSpace.est_introuvable_dans_les_res_b886d3")}{" "}
                  </span>
                  <Button
                    className="control-button"
                    onPress={() => {
                      setSelectedInvocationId("");
                    }}
                    data-testid="agents-btn-effacer-la-cible-introuvable"
                  >
                    {t("ui.spaces.AgentsSpace.effacer_la_cible_introuvable_ea5fb8")}{" "}
                  </Button>
                </div>
              ) : null}
              {invocation ? (
                <TechnicalDetails
                  title={t("ui.spaces.AgentsSpace.details_techniques_session_e_5f6352")}
                  className="space-mt-2"
                  entries={[
                    { label: "Exécution", value: invocation.id, copyable: true },
                    { label: "Agent", value: invocation.agentId, copyable: true },
                    { label: "Session", value: invocation.sessionId ?? "Non renseignée" },
                    {
                      label: "Tentative",
                      value: invocation.attempt ?? "Non renseignée",
                      mono: false,
                    },
                    {
                      label: "Révision",
                      value: invocation.revision ?? "Non renseignée",
                      mono: false,
                    },
                  ]}
                >
                  <QueryStateView
                    reading={contextRead}
                    emptyCheck={(data) => !data.id}
                    emptyLabel={t("ui.spaces.AgentsSpace.aucun_manifeste_de_contexte_010a99")}
                    errorLabel={t("ui.spaces.AgentsSpace.contexte_indisponible_pour_c_c99458")}
                    onRetry={refresh}
                    testId="agents-query-item-l1041"
                  >
                    {(context) => (
                      <dl className="space-kv-list">
                        <div>
                          <dt>Manifeste</dt>
                          <dd className="mono">{context.id}</dd>
                        </div>
                        <div>
                          <dt>{t("ui.components.HierarchyInspector.selection_ac0002")}</dt>
                          <dd>{context.selection}</dd>
                        </div>
                        <div>
                          <dt>{t("ui.spaces.AgentsSpace.disponibilite_0f06e6")}</dt>
                          <dd>{context.availability}</dd>
                        </div>
                        <div>
                          <dt>Transmission</dt>
                          <dd>{context.transmissionState}</dd>
                        </div>
                      </dl>
                    )}
                  </QueryStateView>
                </TechnicalDetails>
              ) : null}
              <div className="space-actions">
                <Button
                  className="control-button"
                  isDisabled={
                    readOnlySession ||
                    !projectId ||
                    invocation?.revision == null ||
                    isInvocationTerminal ||
                    commandLocked
                  }
                  onPress={() => {
                    if (
                      readOnlySession ||
                      !projectId ||
                      invocation?.revision == null ||
                      isInvocationTerminal ||
                      commandLocked
                    )
                      return;
                    void command.submit("RequestInterruption", {
                      projectId,
                      aggregateId: invocation.id,
                      expectedRevision: invocation.revision,
                      payload: { target_kind: "invocation", reason: "Arrêt explicite opérateur" },
                    });
                  }}
                  data-testid="agents-btn-interrompre-invocation"
                >
                  {t("ui.spaces.AgentsSpace.interrompre_invocation_b7a80e")}{" "}
                </Button>
              </div>
              {readOnlySession ||
              !projectId ||
              invocation?.revision == null ||
              isInvocationTerminal ? (
                <p className="space-muted">
                  {readOnlySession
                    ? t("ui.spaces.AgentsSpace.l_interruption_d_execution_e_f6c2d1")
                    : !projectId
                      ? t("ui.spaces.AgentsSpace.selectionnez_un_projet_pour__b5912a")
                      : missingInvocationTarget
                        ? t("ui.spaces.AgentsSpace.choisissez_une_execution_pre_d0d9d7")
                        : isInvocationTerminal && invocation
                          ? t("ui.spaces.AgentsSpace.execution_deja_terminee_p0_i_70f0bf", {
                              p0: formatEnumLabel(invocation.state),
                            })
                          : t("ui.spaces.AgentsSpace.selectionnez_une_execution_a_205f95")}
                </p>
              ) : null}
            </section>
          </div>
        ) : null}

        {!creationOpened ? commandFeedback : null}
        <ParityOperationDrawer
          requireDiagnosticMode
          spaceId="agents"
          transport={transport}
          projectId={projectId}
          defaultAggregateId={mission?.id ?? null}
        />
      </section>

      {showDirectory ? (
        <div className="space-stack">
          <AgentTreePanel
            agents={agents}
            pool={effectivePool}
            readOnly={readOnlySession}
            loading={!providedAgents && !demoMode && daemonReady && agentsRead.state === "loading"}
            errorMessage={
              !providedAgents && !demoMode && agentsRead.state === "error"
                ? "Agents indisponibles"
                : null
            }
            selectedAgentId={effectiveSelectedId}
            onSelectAgent={(agent) => {
              setLocalSelectedId(agent.id);
              onSelectAgent?.(agent);
            }}
          />
          {!providedAgents && !demoMode && directoryNextCursor ? (
            <div className="space-actions">
              <Button
                className="control-button"
                isDisabled={activeExtraAgents?.loading === true}
                onPress={loadMoreDirectoryAgents}
                data-testid="agents-btn-charger-les-agents-suivants"
              >
                {activeExtraAgents?.loading === true
                  ? "Chargement des agents suivants…"
                  : t("ui.spaces.AgentsSpace.charger_les_agents_suivants_11a89c")}
              </Button>
              <span className="space-muted">
                {agents.length}{" "}
                {t("ui.spaces.AgentsSpace.agents_charges_d_autres_page_70aae0")}{" "}
              </span>
            </div>
          ) : null}
          {activeExtraAgents?.error ? (
            <p className="space-muted" role="alert" data-testid="agents-alert-item-l1169">
              {activeExtraAgents.error}
            </p>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
