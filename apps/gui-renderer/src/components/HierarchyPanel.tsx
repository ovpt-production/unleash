// SPDX-License-Identifier: Apache-2.0

import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { Button } from "react-aria-components";
import { useRuntimeContext } from "../ipc/runtimeContext";
import type { AgentNode, GuiQueryInput, TimelineEventItem, TransportAdapter } from "../ipc/types";
import { useIpcRead } from "../ipc/useIpcRead";
import {
  CommandFeedbackBox,
  QueryStateView,
  formatEnumLabel,
  readUrlSearchParam,
  useUrlSearchParamSync,
} from "../spaces/shared";
import { useOrchestrationCommand } from "../spaces/useOrchestrationCommand";
import { HierarchyDiagram, type HierarchyTarget } from "./HierarchyDiagram";
import { HierarchyInspector, type HierarchyMission } from "./HierarchyInspector";
import { Icon } from "./Icons";
import { SmartField } from "./SmartField";
import {
  HIERARCHY_LEVELS,
  LEVEL_ROLE,
  decodeHierarchyAgentPage,
  decodeInvocations,
  eventDate,
  eventDescription,
  eventLabel,
  eventRelatesToAgent,
  toHierarchyAgents,
  withVisibleAncestors,
  type HierarchyAgent,
} from "./hierarchyData";
import { useHierarchyActivity } from "./useHierarchyActivity";
import { createRolePolicyReader, type RolePolicyReader } from "./useRoleModelPolicy";
import "./HierarchyPanel.css";
import { useI18n, createLocalizedMap } from "../i18n";

const PAGE_SIZE = 100;
const GRAPH_AGENTS_PER_LEVEL = 3;
const MAX_ROLE_POLICY_CONCURRENCY = 4;
const MAX_EXTRA_PAGES = 10;

const EXTRA_EVENT_TYPE_LABELS: ReadonlyMap<string, string> = createLocalizedMap([
  ["ActionDispatched", "ui.components.HierarchyPanel.action_transmise_3d3665"],
  ["ObservationRecorded", "ui.components.HierarchyPanel.observation_enregistree_a4d3a4"],
  ["CheckpointReached", "ui.components.HierarchyPanel.point_de_controle_atteint_4110a9"],
  ["IntegrationBlocked", "ui.components.HierarchyPanel.integration_bloquee_dd8d7f"],
  ["DocumentStaleDetected", "ui.components.HierarchyPanel.document_perime_detecte_8597e8"],
]);

function displayEventTitle(item: TimelineEventItem): string {
  const base = eventLabel(item);
  if (base !== "Événement du projet") return base;
  return EXTRA_EVENT_TYPE_LABELS.get(item.envelope.event_type) ?? base;
}

function createBoundedRolePolicyReader(
  transport: TransportAdapter,
  maxConcurrency = MAX_ROLE_POLICY_CONCURRENCY,
): RolePolicyReader {
  const baseReader = createRolePolicyReader(transport);
  const cache = new Map<string, ReturnType<RolePolicyReader>>();
  let active = 0;
  const queue: Array<() => void> = [];
  const pump = () => {
    while (active < maxConcurrency && queue.length > 0) {
      const next = queue.shift();
      next?.();
    }
  };
  return (projectId, roleVersionId) => {
    const key = JSON.stringify([projectId, roleVersionId]);
    const existing = cache.get(key);
    if (existing) return existing;
    const promise = new Promise<Awaited<ReturnType<RolePolicyReader>>>((resolve, reject) => {
      const start = () => {
        active += 1;
        baseReader(projectId, roleVersionId)
          .then(resolve, reject)
          .finally(() => {
            active -= 1;
            pump();
          });
      };
      if (active < maxConcurrency) {
        start();
      } else {
        queue.push(start);
      }
    });
    cache.set(key, promise);
    return promise;
  };
}

function parseLinkParam(raw: string | null): { parentId: string; id: string } | null {
  if (!raw) return null;
  const sep = raw.indexOf(":");
  if (sep <= 0 || sep >= raw.length - 1) return null;
  return { parentId: raw.slice(0, sep), id: raw.slice(sep + 1) };
}

type Selection = HierarchyTarget | { kind: "event"; item: TimelineEventItem; resetCount: number };

type Props = {
  transport: TransportAdapter;
  projectId: string | null;
  enabled: boolean;
  attempt: number;
  demoAgents?: readonly AgentNode[];
  mission?: HierarchyMission | null;
  onRefresh: () => void;
  onOpenActivity?: () => void;
  onOpenDecision?: () => void;
  showRefresh?: boolean;
  onCreateAgent?: (level?: AgentNode["level"]) => void;
  onOpenRelated?: (event: TimelineEventItem) => void;
  selectedAgentId?: string | null;
  compactEmpty?: boolean;
  compactOrganization?: boolean;
  onOpenTerminal?: (terminalId: string) => void;
  onOpenRun?: (runId: string) => void;
};

export function HierarchyPanel(props: Props) {
  useI18n();
  return (
    <ScopedHierarchyPanel
      key={`${props.projectId ?? "global"}:${props.selectedAgentId ?? "none"}`}
      {...props}
    />
  );
}

function ScopedHierarchyPanel({
  transport,
  projectId,
  enabled,
  attempt,
  demoAgents,
  mission = null,
  onRefresh,
  onOpenActivity,
  onOpenDecision,
  showRefresh = true,
  onCreateAgent,
  onOpenRelated,
  selectedAgentId,
  compactEmpty = false,
  compactOrganization = false,
  onOpenTerminal,
  onOpenRun,
}: Props) {
  const { t } = useI18n();
  const runtime = useRuntimeContext();
  const readOnlySession = runtime.remoteSession?.read_only === true;
  const effectiveOnCreateAgent = readOnlySession ? undefined : onCreateAgent;
  const organizationDetails = useRef<HTMLDetailsElement>(null);
  const [organizationOpen, setOrganizationOpen] = useState(false);
  const [showAllAgents, setShowAllAgents] = useState(false);
  const titleId = useId();
  const timelineTitleId = useId();
  const [pendingEventUrlId, setPendingEventUrlId] = useState<string | null>(() =>
    readUrlSearchParam("hierarchyEvent"),
  );
  const [selection, setSelection] = useState<Selection | null>(() => {
    const linkParam = parseLinkParam(readUrlSearchParam("hierarchyLink"));
    if (linkParam) return { kind: "link", id: linkParam.id, parentId: linkParam.parentId };
    const initialId = selectedAgentId ?? readUrlSearchParam("agent");
    return initialId ? { kind: "agent", id: initialId } : null;
  });
  // AUI-3115 : ne déplacer le focus dans le détail que lors d’une demande explicite (jamais à l’entrée).
  const [focusInspectorRequested, setFocusInspectorRequested] = useState(false);
  const [focusedAgentId, setFocusedAgentId] = useState(
    () => readUrlSearchParam("agentFocus") ?? "",
  );
  const [cursorHistory, setCursorHistory] = useState<(string | null)[]>([]);
  const cursor = cursorHistory.at(-1) ?? null;

  useUrlSearchParamSync({
    agent: selection?.kind === "agent" ? selection.id : null,
    hierarchyLink: selection?.kind === "link" ? `${selection.parentId}:${selection.id}` : null,
    hierarchyEvent:
      selection?.kind === "event" ? selection.item.envelope.event_id : pendingEventUrlId,
    agentFocus: focusedAgentId || null,
  });

  const graphTrigger = useRef<HTMLElement | SVGElement | null>(null);
  const inspectorArea = useRef<HTMLDivElement>(null);
  const demo = demoAgents !== undefined;
  const activity = useHierarchyActivity(transport, projectId, enabled, demo, attempt);
  const effectiveAttempt = attempt + activity.agentChanges;
  const command = useOrchestrationCommand(transport, onRefresh);

  // Restore event selection from URL once recent activity arrives
  const resolvedSelection = useMemo<Selection | null>(() => {
    if (selection !== null) return selection;
    if (!pendingEventUrlId) return null;
    const found = activity.events.find((item) => item.envelope.event_id === pendingEventUrlId);
    return found ? { kind: "event", item: found, resetCount: activity.resetCount } : null;
  }, [activity.events, activity.resetCount, pendingEventUrlId, selection]);

  // Synchronize with Browser Back / Forward navigation (popstate)
  useEffect(() => {
    if (typeof window === "undefined") return;
    const onPopState = () => {
      const linkParam = parseLinkParam(readUrlSearchParam("hierarchyLink"));
      const agentParam = readUrlSearchParam("agent");
      const eventParam = readUrlSearchParam("hierarchyEvent");
      const focusParam = readUrlSearchParam("agentFocus") ?? "";
      setFocusedAgentId(focusParam);
      if (linkParam) {
        setPendingEventUrlId(null);
        setSelection({ kind: "link", id: linkParam.id, parentId: linkParam.parentId });
      } else if (agentParam) {
        setPendingEventUrlId(null);
        setSelection({ kind: "agent", id: agentParam });
      } else if (eventParam) {
        setPendingEventUrlId(eventParam);
        setSelection(null);
      } else {
        setPendingEventUrlId(null);
        setSelection(null);
      }
    };
    window.addEventListener("popstate", onPopState);
    return () => {
      window.removeEventListener("popstate", onPopState);
    };
  }, []);

  const request = useMemo<GuiQueryInput | null>(
    () =>
      enabled && !demo
        ? {
            project_id: projectId,
            payload: { page_size: PAGE_SIZE, ...(cursor ? { opaque_cursor: cursor } : {}) },
          }
        : null,
    [cursor, demo, enabled, projectId],
  );
  const decodePage = useMemo(
    () => (value: unknown) => ({
      ...decodeHierarchyAgentPage(value),
      requestedCursor: cursor,
    }),
    [cursor],
  );
  const agentsRead = useIpcRead(transport, "ListAgents", request, decodePage, effectiveAttempt);
  const rolePolicyReader = useMemo(
    () => (agentsRead.state === "ready" ? createBoundedRolePolicyReader(transport) : null),
    [transport, agentsRead],
  );
  const invocationsRequest = useMemo<GuiQueryInput | null>(
    () =>
      enabled && !demo && projectId ? { project_id: projectId, payload: { page_size: 100 } } : null,
    [enabled, demo, projectId],
  );
  const invocationsRead = useIpcRead(
    transport,
    "ListInvocations",
    invocationsRequest,
    decodeInvocations,
    effectiveAttempt,
  );
  const snapshot = agentsRead.state === "ready" ? agentsRead.data : agentsRead.previousData;
  const page = request && snapshot?.requestedCursor === cursor ? snapshot : null;

  const missingParentIds = useMemo(() => {
    if (!page || projectId === null) return [] as string[];
    const ids = new Set(page.items.map(({ node }) => node.id));
    const missing = new Set<string>();
    for (const { node } of page.items) {
      if (node.parentId && !ids.has(node.parentId)) {
        missing.add(node.parentId);
      }
    }
    return [...missing];
  }, [page, projectId]);
  const hasMissingParents = missingParentIds.length > 0;

  // The graph uses the authorized unscoped projection solely to resolve explicitly linked ancestors.
  const globalRequest = useMemo<GuiQueryInput | null>(
    () => (hasMissingParents ? { project_id: null, payload: { page_size: PAGE_SIZE } } : null),
    [hasMissingParents],
  );
  const ancestorsRead = useIpcRead(
    transport,
    "ListAgents",
    globalRequest,
    decodeHierarchyAgentPage,
    effectiveAttempt,
  );

  // Follow subsequent global pages if missing ancestors were not on the first global page (AUI-1026)
  const ancestorScopeKey = `${projectId ?? "global"}:${cursor ?? "first"}:${String(effectiveAttempt)}`;
  const [extraAncestors, setExtraAncestors] = useState<{
    key: string;
    items: HierarchyAgent[];
    exhausted: boolean;
    truncated: boolean;
    error: boolean;
  }>({ key: "", items: [], exhausted: false, truncated: false, error: false });

  useEffect(() => {
    if (!hasMissingParents || ancestorsRead.state !== "ready") return;
    const initialItems = ancestorsRead.data.items;
    const initialCursor = ancestorsRead.data.nextCursor;
    const needed = new Set(missingParentIds);
    const known = new Map<string, HierarchyAgent>();
    for (const item of page?.items ?? []) known.set(item.node.id, item);
    for (const item of initialItems) known.set(item.node.id, item);

    const hasStillUnresolved = () => {
      for (const id of needed) {
        let cur = id;
        for (let hop = 0; hop < 16; hop += 1) {
          const found = known.get(cur);
          if (!found) return true;
          if (!found.node.parentId) break;
          cur = found.node.parentId;
        }
      }
      return false;
    };

    if (!initialCursor || !hasStillUnresolved()) {
      return;
    }

    const state = { cancelled: false };
    void (async () => {
      const collected: HierarchyAgent[] = [];
      let nextCursor: string | null = initialCursor;
      let pagesFetched = 0;
      let failed = false;
      while (nextCursor && pagesFetched < MAX_EXTRA_PAGES && hasStillUnresolved()) {
        try {
          const { result } = await transport.executeQuery("ListAgents", {
            project_id: null,
            payload: { page_size: PAGE_SIZE, opaque_cursor: nextCursor },
          });
          if (state.cancelled) return;
          const decoded = decodeHierarchyAgentPage(result);
          for (const item of decoded.items) {
            if (!known.has(item.node.id)) {
              known.set(item.node.id, item);
              collected.push(item);
            }
          }
          nextCursor = decoded.nextCursor;
          pagesFetched += 1;
        } catch {
          failed = true;
          break;
        }
      }
      if (!state.cancelled) {
        setExtraAncestors({
          key: ancestorScopeKey,
          items: collected,
          exhausted: !nextCursor || pagesFetched >= MAX_EXTRA_PAGES,
          truncated: Boolean(nextCursor && pagesFetched >= MAX_EXTRA_PAGES && hasStillUnresolved()),
          error: failed,
        });
      }
    })();

    return () => {
      state.cancelled = true;
    };
  }, [
    ancestorScopeKey,
    ancestorsRead,
    hasMissingParents,
    missingParentIds,
    page?.items,
    transport,
  ]);

  const activeExtraAncestors = extraAncestors.key === ancestorScopeKey ? extraAncestors : null;

  // Cross-page project search index (AUI-1025)
  const searchScopeKey = `${projectId ?? "global"}:${String(effectiveAttempt)}`;
  const [projectSearchCache, setProjectSearchCache] = useState<{
    key: string;
    items: HierarchyAgent[];
    loading: boolean;
    complete: boolean;
    truncated: boolean;
    error: string | null;
  }>({ key: "", items: [], loading: false, complete: false, truncated: false, error: null });
  const activeSearchCache = projectSearchCache.key === searchScopeKey ? projectSearchCache : null;

  const loadAllProjectAgentsForSearch = useCallback(() => {
    if (
      !enabled ||
      demo ||
      (!page?.nextCursor && cursorHistory.length === 0) ||
      activeSearchCache?.loading ||
      activeSearchCache?.complete
    ) {
      return;
    }
    setProjectSearchCache({
      key: searchScopeKey,
      items: [],
      loading: true,
      complete: false,
      truncated: false,
      error: null,
    });
    void (async () => {
      const collected: HierarchyAgent[] = [];
      const seen = new Set<string>();
      // AUI-1025 : toujours démarrer depuis le curseur initial (null) pour inclure les pages antérieures
      let nextCursor: string | null = null;
      let pagesFetched = 0;
      try {
        while (pagesFetched < MAX_EXTRA_PAGES) {
          const { result } = await transport.executeQuery("ListAgents", {
            project_id: projectId,
            payload: nextCursor
              ? { page_size: PAGE_SIZE, opaque_cursor: nextCursor }
              : { page_size: PAGE_SIZE },
          });
          const decoded = decodeHierarchyAgentPage(result);
          for (const item of decoded.items) {
            if (!seen.has(item.node.id)) {
              seen.add(item.node.id);
              collected.push(item);
            }
          }
          pagesFetched += 1;
          if (!decoded.nextCursor || decoded.nextCursor === nextCursor) {
            nextCursor = null;
            break;
          }
          nextCursor = decoded.nextCursor;
        }
        setProjectSearchCache({
          key: searchScopeKey,
          items: collected,
          loading: false,
          complete: true,
          truncated: nextCursor !== null,
          error: null,
        });
      } catch {
        setProjectSearchCache({
          key: searchScopeKey,
          items: collected,
          loading: false,
          complete: false,
          truncated: false,
          error: t("ui.components.HierarchyPanel.impossible_de_charger_les_pa_147bc0"),
        });
      }
    })();
  }, [
    activeSearchCache?.complete,
    activeSearchCache?.loading,
    cursorHistory.length,
    demo,
    enabled,
    page?.nextCursor,
    projectId,
    searchScopeKey,
    transport,
    t,
  ]);

  const allAgents = useMemo(() => {
    if (demoAgents) return toHierarchyAgents(demoAgents);
    if (!page) return [];
    const ancestors =
      ancestorsRead.state === "ready" ? ancestorsRead.data : ancestorsRead.previousData;
    const ancestorPool = [...(ancestors?.items ?? []), ...(activeExtraAncestors?.items ?? [])];
    return globalRequest && ancestorPool.length > 0
      ? withVisibleAncestors(page.items, ancestorPool)
      : page.items;
  }, [activeExtraAncestors?.items, ancestorsRead, demoAgents, globalRequest, page]);

  const baseSearchableAgents = useMemo(() => {
    if (!activeSearchCache || activeSearchCache.items.length === 0) return allAgents;
    const seen = new Set(allAgents.map(({ node }) => node.id));
    const merged = [...allAgents];
    for (const item of activeSearchCache.items) {
      if (!seen.has(item.node.id)) {
        seen.add(item.node.id);
        merged.push(item);
      }
    }
    return merged;
  }, [activeSearchCache, allAgents]);

  // AUI-1027 : lecture ciblée GetAgent lorsqu’un lien direct ?agent= vise un agent hors de la page courante
  const directAgentTargetId =
    enabled &&
    !demo &&
    agentsRead.state === "ready" &&
    (resolvedSelection?.kind === "agent" || resolvedSelection?.kind === "link") &&
    !baseSearchableAgents.some(({ node }) => node.id === resolvedSelection.id)
      ? resolvedSelection.id
      : null;
  const directAgentRequest = useMemo<GuiQueryInput | null>(
    () =>
      directAgentTargetId
        ? {
            project_id: projectId,
            payload: { agent_id: directAgentTargetId },
          }
        : null,
    [directAgentTargetId, projectId],
  );
  const decodeDirectAgent = useCallback((value: unknown): HierarchyAgent | null => {
    const decoded = decodeHierarchyAgentPage({ items: [value] });
    return decoded.items[0] ?? null;
  }, []);
  const directAgentRead = useIpcRead(
    transport,
    "GetAgent",
    directAgentRequest,
    decodeDirectAgent,
    effectiveAttempt,
  );
  const directResolvedAgent =
    directAgentRequest !== null &&
    directAgentRead.state === "ready" &&
    directAgentRead.data !== null &&
    directAgentRead.data.node.id === directAgentTargetId
      ? directAgentRead.data
      : null;

  const searchableAgents = useMemo(() => {
    if (
      !directResolvedAgent ||
      baseSearchableAgents.some(({ node }) => node.id === directResolvedAgent.node.id)
    ) {
      return baseSearchableAgents;
    }
    return [...baseSearchableAgents, directResolvedAgent];
  }, [baseSearchableAgents, directResolvedAgent]);

  // AUI-1026 : compte tous les ancêtres non résolus sur l’ensemble des niveaux de filiation (parents, grands-parents, etc.)
  const unresolvedParentsCount = useMemo(() => {
    if (!hasMissingParents || ancestorsRead.state === "loading") return 0;
    const loadedIds = new Set(allAgents.map(({ node }) => node.id));
    const unresolved = new Set<string>();
    for (const { node } of allAgents) {
      if (node.parentId && !loadedIds.has(node.parentId)) {
        unresolved.add(node.parentId);
      }
    }
    return unresolved.size;
  }, [allAgents, ancestorsRead.state, hasMissingParents]);

  const event =
    resolvedSelection?.kind === "event" &&
    resolvedSelection.resetCount === activity.resetCount &&
    (!activity.streamId || resolvedSelection.item.envelope.stream_id === activity.streamId)
      ? resolvedSelection.item
      : null;
  const eventAgents = event
    ? searchableAgents.filter(({ node }) => eventRelatesToAgent(event, node.id))
    : [];
  const focusedAgent = searchableAgents.find(({ node }) => node.id === focusedAgentId);
  const graphAgents = showAllAgents
    ? allAgents
    : focusedAgent
      ? [
          focusedAgent,
          ...searchableAgents
            .filter(({ node }) => node.parentId === focusedAgent.node.id)
            .slice(0, GRAPH_AGENTS_PER_LEVEL),
        ]
      : HIERARCHY_LEVELS.flatMap((level) =>
          allAgents.filter(({ node }) => node.level === level).slice(0, GRAPH_AGENTS_PER_LEVEL),
        );
  const visibleAgents = withVisibleAncestors([...graphAgents, ...eventAgents], searchableAgents);
  const agent =
    resolvedSelection?.kind === "event"
      ? event &&
        (searchableAgents.find(({ node }) => node.id === event.envelope.aggregate_id) ??
          searchableAgents.find(({ node }) => node.id === event.envelope.payload.agent_id) ??
          searchableAgents.find(({ node }) => eventRelatesToAgent(event, node.id)) ??
          null)
      : (searchableAgents.find(({ node }) => node.id === resolvedSelection?.id) ?? null);
  const inspecting = resolvedSelection !== null && (agent !== null || event !== null);
  const parent =
    resolvedSelection?.kind === "link"
      ? (searchableAgents.find(({ node }) => node.id === resolvedSelection.parentId) ?? null)
      : null;

  function activate(target: Selection) {
    if (
      compactOrganization &&
      target.kind === "event" &&
      searchableAgents.some(({ node }) => eventRelatesToAgent(target.item, node.id))
    ) {
      setOrganizationOpen(true);
    }
    const current = document.activeElement;
    if (
      (current instanceof HTMLElement || current instanceof SVGElement) &&
      !inspectorArea.current?.contains(current)
    ) {
      graphTrigger.current = current;
    }
    if (typeof window !== "undefined") {
      try {
        const params = new URLSearchParams(window.location.search);
        params.delete("agent");
        params.delete("hierarchyLink");
        params.delete("hierarchyEvent");
        if (target.kind === "agent") {
          params.set("agent", target.id);
        } else if (target.kind === "link") {
          params.set("hierarchyLink", `${target.parentId}:${target.id}`);
        } else {
          params.set("hierarchyEvent", target.item.envelope.event_id);
        }
        const nextSearch = params.toString();
        const nextUrl = `${window.location.pathname}${nextSearch ? `?${nextSearch}` : ""}`;
        if (nextUrl !== `${window.location.pathname}${window.location.search}`) {
          window.history.pushState(window.history.state, "", nextUrl);
        }
      } catch {
        // Ignore sandboxed history environments
      }
    }
    setPendingEventUrlId(target.kind === "event" ? target.item.envelope.event_id : null);
    setFocusInspectorRequested(true);
    setSelection(target);
  }

  function closeInspector() {
    setPendingEventUrlId(null);
    setFocusInspectorRequested(false);
    setSelection(null);
    const trigger = graphTrigger.current;
    if (trigger?.isConnected) {
      const details = organizationDetails.current;
      if (details && !details.open && details.contains(trigger)) {
        details.querySelector<HTMLElement>("summary")?.focus({ preventScroll: true });
      } else {
        trigger.focus({ preventScroll: true });
      }
    }
  }

  function setPage(next: (previous: (string | null)[]) => (string | null)[]) {
    setCursorHistory(next);
    setSelection(null);
    setPendingEventUrlId(null);
  }

  const hasMorePages = Boolean(page?.nextCursor);
  const isPaginatedProject = hasMorePages || cursorHistory.length > 0;
  const totalByLevel = useMemo(() => {
    const counts = new Map<HierarchyAgent["node"]["level"], number>();
    for (const level of HIERARCHY_LEVELS) counts.set(level, 0);
    for (const { node } of allAgents) {
      counts.set(node.level, (counts.get(node.level) ?? 0) + 1);
    }
    return counts;
  }, [allAgents]);

  const graph =
    allAgents.length > 0 ? (
      <>
        {allAgents.length > GRAPH_AGENTS_PER_LEVEL || isPaginatedProject ? (
          <div className="space-stack">
            <SmartField
              label={t("ui.components.HierarchyPanel.rechercher_un_agent_57789a")}
              placeholder={t("ui.components.HierarchyPanel.nom_role_ou_etat_49b219")}
              value={focusedAgentId}
              loading={activeSearchCache?.loading === true}
              {...(isPaginatedProject && !activeSearchCache?.complete
                ? {
                    description: t(
                      "ui.components.HierarchyPanel.recherche_sur_p0_agents_char_64ed66",
                      { p0: String(searchableAgents.length) },
                    ),
                  }
                : {})}
              onInputChange={(text) => {
                if (text.trim().length > 0 && isPaginatedProject && !activeSearchCache?.complete) {
                  loadAllProjectAgentsForSearch();
                }
              }}
              onValueChange={(id) => {
                setFocusedAgentId(id);
                if (id) activate({ kind: "agent", id });
              }}
              options={searchableAgents.map(({ node, name }) => ({
                value: node.id,
                label: name,
                description: `${node.level} · ${LEVEL_ROLE[node.level]}`,
                keywords: [node.id, formatEnumLabel(node.logicalState)],
              }))}
              testId="hierarchy-field-rechercher-un-agent"
            />
            {isPaginatedProject && !activeSearchCache?.complete ? (
              <div className="space-actions">
                <Button
                  className="control-button"
                  isDisabled={activeSearchCache?.loading === true}
                  onPress={loadAllProjectAgentsForSearch}
                  data-testid="hierarchy-btn-rechercher-sur-tout-le-proje"
                >
                  {activeSearchCache?.loading === true
                    ? "Chargement des autres pages…"
                    : t("ui.components.HierarchyPanel.rechercher_sur_tout_le_proje_2308bb")}
                </Button>
              </div>
            ) : null}
            {activeSearchCache?.truncated ? (
              <p
                className="space-warning-box"
                role="status"
                data-testid="hierarchy-search-truncated"
              >
                {t("ui.components.HierarchyPanel.recherche_limitee_aux_bce954")}{" "}
                {String(MAX_EXTRA_PAGES)}{" "}
                {t("ui.components.HierarchyPanel.premieres_pages_du_projet_898112")}{" "}
                {String(searchableAgents.length)}{" "}
                {t("ui.components.HierarchyPanel.agents_indexes_certains_agen_1c8c30")}{" "}
              </p>
            ) : null}
            {activeSearchCache?.error ? (
              <p className="space-muted" role="alert" data-testid="hierarchy-alert-item-l730">
                {activeSearchCache.error}
              </p>
            ) : null}
          </div>
        ) : null}
        <HierarchyDiagram
          agents={visibleAgents}
          totalByLevel={totalByLevel}
          isPaginated={isPaginatedProject}
          rolePolicyReader={!compactOrganization || organizationOpen ? rolePolicyReader : null}
          selected={resolvedSelection?.kind === "event" ? null : resolvedSelection}
          highlightedIds={eventAgents.map(({ node }) => node.id)}
          events={activity.state === "ready" ? activity.events : null}
          invocations={invocationsRead.state === "ready" ? invocationsRead.data : null}
          mission={mission}
          onSelect={activate}
          onCreateAgent={effectiveOnCreateAgent}
        />
        {ancestorsRead.state === "error" || activeExtraAncestors?.error ? (
          <div className="space-error-box" role="alert" data-testid="hierarchy-alert-item-l750">
            <span>{t("ui.components.HierarchyPanel.certains_agents_parents_exte_7a04fb")}</span>
            <Button
              className="control-button"
              onPress={onRefresh}
              data-testid="hierarchy-btn-retry"
            >
              {t("errorBoundary.retry")}{" "}
            </Button>
          </div>
        ) : activeExtraAncestors?.truncated && unresolvedParentsCount > 0 ? (
          <p
            className="space-warning-box"
            role="status"
            data-testid="hierarchy-ancestors-truncated"
          >
            {t("ui.components.HierarchyPanel.resolution_des_ancetres_inte_704ea9")}{" "}
            {String(MAX_EXTRA_PAGES)} {t("ui.components.HierarchyPanel.pages_97bd05")}{" "}
            {unresolvedParentsCount === 1
              ? t("ui.components.HierarchyPanel.1_ancetre_externe_reste_non__f86e59")
              : t("ui.components.HierarchyPanel.p0_ancetres_externes_restent_75e6d1", {
                  p0: String(unresolvedParentsCount),
                })}
          </p>
        ) : unresolvedParentsCount > 0 ? (
          <p
            className="space-muted"
            role="status"
            data-testid="hierarchy-alert-1-rattachement-ancetre-exter"
          >
            {unresolvedParentsCount === 1
              ? t("ui.components.HierarchyPanel.1_rattachement_ancetre_exter_93d226")
              : t("ui.components.HierarchyPanel.p0_rattachements_ancetres_ex_af9ac2", {
                  p0: String(unresolvedParentsCount),
                })}
          </p>
        ) : null}
        {visibleAgents.length < allAgents.length || showAllAgents ? (
          <div className="hierarchy-graph-footer">
            <span>
              {visibleAgents.length}{" "}
              {visibleAgents.length === 1
                ? t("ui.components.HierarchyPanel.agent_affiche_f3c2fd")
                : t("ui.components.HierarchyPanel.agents_affiches_f0aa26")}{" "}
              sur {allAgents.length}
              {isPaginatedProject ? " de cette page" : ""}
              {hasMorePages
                ? t("ui.components.HierarchyPanel.d_autres_pages_disponibles_7b75eb")
                : ""}
            </span>
            {visibleAgents.length < allAgents.length ? (
              <Button
                className="control-button"
                onPress={() => {
                  setShowAllAgents(true);
                }}
                data-testid="hierarchy-btn-developper-cette-page"
              >
                {isPaginatedProject
                  ? t("ui.components.HierarchyPanel.developper_cette_page_91e2c1")
                  : t("ui.components.HierarchyPanel.voir_tous_les_agents_d5fd26")}
              </Button>
            ) : (
              <Button
                className="control-button"
                onPress={() => {
                  setShowAllAgents(false);
                }}
                data-testid="hierarchy-btn-vue-condensee"
              >
                {t("ui.components.HierarchyPanel.vue_condensee_d51cdc")}{" "}
              </Button>
            )}
            {focusedAgent ? (
              <Button
                className="control-button"
                onPress={() => {
                  setFocusedAgentId("");
                  setSelection(null);
                  setPendingEventUrlId(null);
                }}
                data-testid="hierarchy-btn-revoir-l-organisation"
              >
                {t("ui.components.HierarchyPanel.revoir_l_organisation_a40e98")}{" "}
              </Button>
            ) : null}
          </div>
        ) : null}
      </>
    ) : null;
  const organizationGraph =
    compactOrganization && graph ? (
      <details
        ref={organizationDetails}
        className="ovpt-disclosure space-details"
        data-testid="overview-organization"
        open={organizationOpen}
        onToggle={(event) => {
          setOrganizationOpen(event.currentTarget.open);
        }}
      >
        <summary
          className="hierarchy-summary-group"
          data-testid="hierarchy-disclosure-agent-charge-n-2-n-1-n"
        >
          {allAgents.length}{" "}
          {allAgents.length === 1
            ? t("ui.components.HierarchyPanel.agent_charge_c9327c")
            : t("ui.components.HierarchyPanel.agents_charges_24ce98")}{" "}
          {t("ui.components.HierarchyPanel.n_2_036261")}{" "}
          {allAgents.filter(({ node }) => node.level === "N+2").length}{" "}
          {t("ui.components.HierarchyPanel.n_1_e2e8c5")}{" "}
          {allAgents.filter(({ node }) => node.level === "N+1").length}{" "}
          {t("ui.components.HierarchyPanel.n_0c044c")}{" "}
          {allAgents.filter(({ node }) => node.level === "N").length}
        </summary>
        {graph}
      </details>
    ) : (
      graph
    );
  const feedback = (
    <CommandFeedbackBox
      state={command.state}
      testId="hierarchy-command-feedback"
      onRetryPreserved={() => {
        void command.retryPreserved();
      }}
      onInspectReceipt={() => {
        void command.inspectReceipt();
      }}
    />
  );

  return (
    <section className="hierarchy-section" aria-labelledby={titleId}>
      <div className="hierarchy-heading">
        <h3 id={titleId}>{t("ui.components.HierarchyPanel.organisation_des_agents_261f75")}</h3>
        {enabled && showRefresh ? (
          <Button
            className="control-button"
            onPress={onRefresh}
            data-testid="hierarchy-btn-actualiser"
          >
            {t("ui.components.HierarchyPanel.actualiser_9d3b2a")}{" "}
          </Button>
        ) : null}
      </div>
      <div className="hierarchy-grid" data-inspecting={inspecting}>
        <div className="hierarchy-graph">
          {demo ? (
            organizationGraph
          ) : !enabled ? (
            <p
              className="space-empty-note"
              data-testid="hierarchy-view-connectez-le-service-pour-vo"
            >
              {t("ui.components.HierarchyPanel.connectez_le_service_pour_vo_7dd053")}
            </p>
          ) : (
            <QueryStateView
              reading={agentsRead}
              emptyCheck={(data) => data.items.length === 0}
              emptyLabel={
                projectId
                  ? t("ui.components.HierarchyPanel.aucun_agent_enregistre_dans__3b0dc7")
                  : t("ui.components.HierarchyPanel.aucun_agent_enregistre_4a3c13")
              }
              errorLabel={t("ui.components.HierarchyPanel.impossible_de_charger_les_ag_01ad77")}
              loadingLabel={t("ui.components.HierarchyPanel.chargement_des_agents_c086f5")}
              onRetry={onRefresh}
              testId="hierarchy-query-item-l889"
            >
              {() => null}
            </QueryStateView>
          )}
          {directAgentRequest && !directResolvedAgent && directAgentRead.state === "loading" ? (
            <p className="space-muted" role="status" data-testid="hierarchy-direct-agent-loading">
              {t("ui.components.HierarchyPanel.recherche_de_l_agent_demande_f39f72")}{" "}
            </p>
          ) : null}
          {directAgentRequest &&
          !directResolvedAgent &&
          (directAgentRead.state === "error" || directAgentRead.state === "ready") ? (
            <div
              className="space-warning-box space-actions"
              role="status"
              data-testid="hierarchy-direct-agent-missing"
            >
              <span>
                {t("ui.components.HierarchyPanel.l_agent_demande_5924a2")}
                <code className="mono">{directAgentTargetId}</code>
                {t("ui.components.HierarchyPanel.est_introuvable_ou_hors_de_c_87eacf")}{" "}
              </span>
              <Button
                className="control-button"
                onPress={closeInspector}
                data-testid="hierarchy-btn-fermer-la-selection"
              >
                {t("ui.components.HierarchyPanel.fermer_la_selection_17cd34")}{" "}
              </Button>
            </div>
          ) : null}
          {demo ? null : organizationGraph}
          {enabled &&
          !demo &&
          agentsRead.state === "ready" &&
          allAgents.length === 0 &&
          compactEmpty &&
          mission === null ? (
            <div className="space-stack">
              {effectiveOnCreateAgent ? (
                <div className="space-actions">
                  <Button
                    className="control-button"
                    onPress={() => {
                      effectiveOnCreateAgent("N+2");
                    }}
                    data-testid="hierarchy-btn-ajouter-un-agent"
                  >
                    {t("ui.components.HierarchyDiagram.ajouter_un_agent_f503c2")}{" "}
                  </Button>
                </div>
              ) : null}
              <details className="ovpt-disclosure space-muted">
                <summary data-testid="hierarchy-disclosure-comprendre-les-niveaux-n-2-n">
                  {t("ui.components.HierarchyPanel.comprendre_les_niveaux_n_2_n_008833")}
                </summary>
                <div
                  className="hierarchy-empty-organization"
                  data-testid="hierarchy-view-definir-l-objectif-et-l-orga"
                >
                  {HIERARCHY_LEVELS.map((level) => (
                    <div key={level}>
                      <span className="hierarchy-tier-mark">{level}</span>
                      <strong>{LEVEL_ROLE[level]}</strong>
                      <p>
                        {level === "N+2"
                          ? t("ui.components.HierarchyPanel.definir_l_objectif_et_l_orga_49126b")
                          : level === "N+1"
                            ? "Coordonner la mission et ses ressources."
                            : t("ui.components.HierarchyPanel.realiser_une_tache_bornee_1980d9")}
                      </p>
                    </div>
                  ))}
                </div>
              </details>
            </div>
          ) : null}
          {enabled &&
          !demo &&
          agentsRead.state === "ready" &&
          allAgents.length === 0 &&
          (!compactEmpty || mission !== null) ? (
            <div
              className="hierarchy-empty-organization"
              data-testid="hierarchy-view-definir-l-objectif-et-l-orga-2"
            >
              {HIERARCHY_LEVELS.map((level) => (
                <div key={level}>
                  <span className="hierarchy-tier-mark">{level}</span>
                  <strong>{LEVEL_ROLE[level]}</strong>
                  <p>
                    {level === "N+2"
                      ? t("ui.components.HierarchyPanel.definir_l_objectif_et_l_orga_49126b")
                      : level === "N+1"
                        ? "Coordonner la mission et ses ressources."
                        : t("ui.components.HierarchyPanel.realiser_une_tache_bornee_1980d9")}
                  </p>
                  {effectiveOnCreateAgent ? (
                    <Button
                      className="control-button"
                      onPress={() => {
                        effectiveOnCreateAgent(level);
                      }}
                      data-testid="hierarchy-btn-ajouter-un-agent-2"
                    >
                      {t("ui.components.HierarchyPanel.ajouter_un_agent_52da06")} {level}
                    </Button>
                  ) : null}
                </div>
              ))}
            </div>
          ) : null}
          {!demo && (page?.nextCursor || cursorHistory.length > 0) ? (
            <div className="space-actions">
              <Button
                className="control-button"
                isDisabled={cursorHistory.length === 0}
                onPress={() => {
                  setPage((history) => history.slice(0, -1));
                }}
                data-testid="hierarchy-btn-agents-precedents"
              >
                {t("ui.components.HierarchyPanel.agents_precedents_ebbbc1")}{" "}
              </Button>
              <Button
                className="control-button"
                isDisabled={agentsRead.state !== "ready" || !page?.nextCursor}
                onPress={() => {
                  if (page?.nextCursor) setPage((history) => [...history, page.nextCursor]);
                }}
                data-testid="hierarchy-btn-agents-suivants"
              >
                {t("ui.components.HierarchyPanel.agents_suivants_081165")}{" "}
              </Button>
            </div>
          ) : null}
        </div>
        <div ref={inspectorArea} className="hierarchy-inspector-slot" hidden={!inspecting}>
          {resolvedSelection && (agent || event) ? (
            <HierarchyInspector
              key={event?.envelope.event_id ?? agent?.node.id}
              transport={transport}
              agent={agent}
              parent={parent}
              event={event}
              recentEvents={activity.events}
              mission={mission}
              attempt={effectiveAttempt}
              demo={demo}
              rolePolicyReader={rolePolicyReader}
              command={command}
              freshAgents={agentsRead.state === "ready"}
              readOnly={readOnlySession}
              focusOnOpen={focusInspectorRequested}
              feedback={feedback}
              onRefresh={onRefresh}
              onClose={closeInspector}
              onOpenActivity={onOpenActivity}
              onOpenTerminal={onOpenTerminal}
              onOpenRun={onOpenRun}
              onOpenDecision={onOpenDecision}
              onSelectEvent={(item) => {
                activate({ kind: "event", item, resetCount: activity.resetCount });
              }}
            />
          ) : null}
        </div>

        <section className="hierarchy-timeline" aria-labelledby={timelineTitleId}>
          <div className="hierarchy-timeline-heading">
            <h4 id={timelineTitleId}>
              {t("ui.components.HierarchyPanel.activite_recente_524eaf")}
            </h4>
            {onOpenActivity ? (
              <Button
                className="control-button"
                onPress={onOpenActivity}
                data-testid="hierarchy-btn-voir-le-journal"
              >
                {t("ui.components.HierarchyPanel.voir_le_journal_2d6bf0")}{" "}
              </Button>
            ) : null}
          </div>
          {activity.events.length > 0 ? (
            <ol>
              {(() => {
                const titleCounts = new Map<string, number>();
                for (const entry of activity.events) {
                  const t = displayEventTitle(entry);
                  titleCounts.set(t, (titleCounts.get(t) ?? 0) + 1);
                }
                return activity.events.map((item) => {
                  const { envelope } = item;
                  const title = displayEventTitle(item);
                  const isGenericTitle = title === "Événement du projet";
                  const isDuplicateTitle = (titleCounts.get(title) ?? 0) > 1;
                  const date = eventDate(envelope.occurred_at);
                  const desc = eventDescription(item);
                  const involved =
                    allAgents.find(({ node }) => node.id === envelope.aggregate_id) ??
                    allAgents.find(({ node }) => node.id === envelope.payload.agent_id) ??
                    allAgents.find(({ node }) => eventRelatesToAgent(item, node.id));
                  const severityText =
                    item.severity === "danger"
                      ? "Danger"
                      : item.severity === "attention"
                        ? "Attention"
                        : null;
                  const openTargetParts = [
                    title,
                    involved?.name ?? desc ?? null,
                    isGenericTitle || isDuplicateTitle
                      ? `${isGenericTitle ? `${envelope.event_type} · ` : ""}#${String(envelope.sequence)}`
                      : null,
                  ].filter((part): part is string => part !== null && part.length > 0);
                  const openAriaLabel = t(
                    "ui.components.HierarchyPanel.ouvrir_l_element_p0_57fb81",
                    { p0: openTargetParts.join(" — ") },
                  );
                  return (
                    <li key={envelope.event_id}>
                      <div className="hierarchy-event-main">
                        <button
                          type="button"
                          className="hierarchy-event"
                          data-severity={item.severity}
                          data-event-id={envelope.event_id}
                          data-related={
                            agent ? eventRelatesToAgent(item, agent.node.id) : undefined
                          }
                          aria-pressed={event?.envelope.event_id === envelope.event_id}
                          onClick={() => {
                            activate({ kind: "event", item, resetCount: activity.resetCount });
                          }}
                          data-testid="hierarchy-btn-item-l1104"
                        >
                          <svg
                            aria-hidden="true"
                            viewBox="0 0 24 24"
                            fill="none"
                            stroke="currentColor"
                          >
                            {item.severity === "danger" ? (
                              <path
                                d="M12 3 21 12 12 21 3 12zM12 8v5m0 3h.01"
                                strokeWidth="1.8"
                                strokeLinecap="round"
                                strokeLinejoin="round"
                              />
                            ) : item.severity === "attention" ? (
                              <path
                                d="M12 4 21 20H3zM12 10v4m0 3h.01"
                                strokeWidth="1.8"
                                strokeLinecap="round"
                                strokeLinejoin="round"
                              />
                            ) : /Run|Workflow|Draft|Task/.test(envelope.event_type) ? (
                              <path d="M4 5h6v6H4zM14 13h6v6h-6zM10 8h7v5" strokeWidth="1.5" />
                            ) : /Provider|Model/.test(envelope.event_type) ? (
                              <path d="m12 3 9 9-9 9-9-9zM8 12h8m-4-4v8" strokeWidth="1.5" />
                            ) : /Mission|Goal|Agent/.test(envelope.event_type) ? (
                              <path
                                d="M9 3h6v6H9zM3 15h6v6H3zM15 15h6v6h-6zM12 9v3m-6 3v-3h12v3"
                                strokeWidth="1.5"
                              />
                            ) : /Guard|Security|Approval|Decision/.test(envelope.event_type) ? (
                              <path
                                d="m12 3 8 3v6c0 5-8 9-8 9s-8-4-8-9V6zM8 12l3 3 5-6"
                                strokeWidth="1.5"
                              />
                            ) : (
                              <path d="M3 6h7l2 3h9v12H3zM3 6V3h8l2 3" strokeWidth="1.5" />
                            )}
                          </svg>
                          <span>
                            <span className="hierarchy-event-head">
                              <strong>{title}</strong>
                              {severityText ? (
                                <span
                                  className={
                                    item.severity === "danger"
                                      ? "badge badge-danger"
                                      : "badge badge-attention"
                                  }
                                  data-testid="hierarchy-badge-item-l1159"
                                >
                                  {severityText}
                                </span>
                              ) : null}
                            </span>
                            {involved ? <span className="space-muted">{involved.name}</span> : null}
                            {date ? (
                              <time dateTime={envelope.occurred_at} title={date.exact}>
                                {date.relative}
                              </time>
                            ) : null}
                          </span>
                        </button>
                        {isGenericTitle ? (
                          <details className="space-muted hierarchy-event-type">
                            <summary data-testid="hierarchy-disclosure-type-de-l-evenement">
                              {t("ui.components.HierarchyPanel.type_de_l_evenement_012c79")}
                            </summary>
                            <code>{envelope.event_type}</code>
                          </details>
                        ) : null}
                      </div>
                      {onOpenRelated ? (
                        <button
                          type="button"
                          className="hierarchy-open-event"
                          aria-label={openAriaLabel}
                          onClick={() => {
                            onOpenRelated(item);
                          }}
                          data-testid="hierarchy-btn-ouvrir"
                        >
                          {t("ui.components.HierarchyPanel.ouvrir_42c077")}{" "}
                          <Icon name="arrow-up-right" />
                        </button>
                      ) : null}
                    </li>
                  );
                });
              })()}
            </ol>
          ) : (
            <p
              className="space-empty-note"
              role="status"
              data-testid="hierarchy-alert-activite-indisponible"
            >
              {activity.state === "error" || activity.state === "idle"
                ? t("ui.components.HierarchyPanel.activite_indisponible_10214b")
                : activity.state === "loading"
                  ? t("ui.components.HierarchyPanel.chargement_de_l_activite_ebe29a")
                  : t("ui.components.HierarchyPanel.aucun_evenement_recent_d1a056")}
            </p>
          )}
          {activity.disconnected && activity.events.length > 0 ? (
            <p
              className="space-muted"
              role="status"
              data-testid="hierarchy-alert-suivi-en-direct-interrompu-d"
            >
              {t("ui.components.HierarchyPanel.suivi_en_direct_interrompu_d_a4fd9e")}{" "}
            </p>
          ) : null}
        </section>
      </div>
      {inspecting ? null : feedback}
    </section>
  );
}
