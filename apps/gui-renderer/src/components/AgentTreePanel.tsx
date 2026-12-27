// SPDX-License-Identifier: Apache-2.0
import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import { Skeleton } from "./Skeleton";
import { Input, Label, SearchField } from "react-aria-components";
import { useRuntimeContext } from "../ipc/runtimeContext";
import type { AgentNode, PoolStatus } from "../ipc/types";
import { formatEnumLabel } from "../spaces/shared";
import { Network } from "lucide-react";
import { EmptyState } from "./ui/EmptyState";
import { toHierarchyAgents } from "./hierarchyData";
import "./VirtualRows.css";

type AgentTreePanelProps = {
  agents: readonly AgentNode[];
  pool: PoolStatus | null;
  compact?: boolean;
  loading?: boolean;
  errorMessage?: string | null;
  readOnly?: boolean;
  selectedAgentId: string | null;
  onSelectAgent: (agent: AgentNode) => void;
};

export function AgentTreePanel({
  agents,
  pool,
  compact = false,
  loading = false,
  errorMessage = null,
  readOnly = false,
  selectedAgentId,
  onSelectAgent,
}: AgentTreePanelProps) {
  const runtime = useRuntimeContext();
  const isReadOnly = readOnly || runtime.remoteSession?.read_only === true;
  const [filterInput, setFilterInput] = useState("");
  const [committedFilter, setCommittedFilter] = useState("");
  const [isComposing, setIsComposing] = useState(false);
  const [collapsedIds, setCollapsedIds] = useState<ReadonlySet<string>>(() => new Set());
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const [pendingFocus, setPendingFocus] = useState<string | null>(null);
  const displayNames = useMemo(
    () => new Map(toHierarchyAgents(agents).map((agent) => [agent.node.id, agent.name])),
    [agents],
  );
  const {
    searchIndex,
    activeCount,
    blockedCount,
    dormantCount,
    errorCount,
    waitingCount,
    otherCount,
  } = useMemo(() => {
    let activeCount = 0;
    let blockedCount = 0;
    let dormantCount = 0;
    let errorCount = 0;
    let waitingCount = 0;
    let otherCount = 0;
    const stateLabels = new Map<string, string>();
    const displayedState = (code: string) => {
      const known = stateLabels.get(code);
      if (known !== undefined) return known;
      const label = formatEnumLabel(code);
      stateLabels.set(code, label);
      return label;
    };
    const searchIndex = agents.map((agent) => {
      const state = agent.logicalState;
      if (state === "active") activeCount++;
      else if (state === "blocked") blockedCount++;
      else if (state === "dormant") dormantCount++;
      else if (state === "error") errorCount++;
      else if (state === "queued" || state === "waiting_tool") waitingCount++;
      else otherCount++;
      return {
        agent,
        haystack: [
          agent.name,
          displayNames.get(agent.id) ?? "",
          agent.role,
          state,
          displayedState(state),
          agent.invocationState,
          displayedState(agent.invocationState),
          agent.model,
        ]
          .join("\0")
          .toLowerCase(),
      };
    });
    return {
      searchIndex,
      activeCount,
      blockedCount,
      dormantCount,
      errorCount,
      waitingCount,
      otherCount,
    };
  }, [agents, displayNames]);

  const { visibleAgents, filteredParentIds, isFiltered } = useMemo(() => {
    const query = committedFilter.trim().toLowerCase();
    const byId = new Map<string, AgentNode>();
    for (const agent of agents) {
      byId.set(agent.id, agent);
    }

    if (query.length > 0) {
      const matched: AgentNode[] = [];
      for (const entry of searchIndex) {
        if (entry.haystack.includes(query)) {
          matched.push(entry.agent);
        }
      }
      const matchedIds = new Set(matched.map((item) => item.id));
      const parentIds = new Set<string>();
      for (const item of matched) {
        let ancestor = item.parentId;
        while (ancestor !== null) {
          if (matchedIds.has(ancestor)) {
            parentIds.add(ancestor);
            break;
          }
          ancestor = byId.get(ancestor)?.parentId ?? null;
        }
      }
      const isVisibleAncestorCollapsed = (node: AgentNode): boolean => {
        let currentParent = node.parentId;
        while (currentParent !== null) {
          if (matchedIds.has(currentParent) && collapsedIds.has(currentParent)) {
            return true;
          }
          currentParent = byId.get(currentParent)?.parentId ?? null;
        }
        return false;
      };
      return {
        visibleAgents: matched.filter((agent) => !isVisibleAncestorCollapsed(agent)),
        filteredParentIds: parentIds,
        isFiltered: true,
      };
    }

    const isAncestorCollapsed = (node: AgentNode): boolean => {
      let currentParent = node.parentId;
      while (currentParent !== null) {
        if (collapsedIds.has(currentParent)) {
          return true;
        }
        currentParent = byId.get(currentParent)?.parentId ?? null;
      }
      return false;
    };

    return {
      visibleAgents: agents.filter((agent) => !isAncestorCollapsed(agent)),
      filteredParentIds: null as ReadonlySet<string> | null,
      isFiltered: false,
    };
  }, [agents, collapsedIds, committedFilter, searchIndex]);

  const virtualizer = useVirtualizer({
    count: visibleAgents.length,
    getScrollElement: () => scrollContainerRef.current,
    estimateSize: () => 36,
    getItemKey: (index) => visibleAgents[index]?.id ?? index,
    measureElement: (element, entry) =>
      entry?.borderBoxSize[0]?.blockSize || element.getBoundingClientRect().height || 36,
    overscan: 8,
    initialRect: { width: 640, height: 300 },
    observeElementRect: (instance, cb) => {
      const el = instance.scrollElement;
      if (!el) {
        cb({ width: 640, height: 300 });
        return () => {};
      }
      const update = (): void => {
        const rect = el.getBoundingClientRect();
        cb(
          rect.height > 0
            ? { width: rect.width, height: rect.height }
            : { width: 640, height: 300 },
        );
      };
      update();
      const observer = new ResizeObserver(update);
      observer.observe(el);
      return () => {
        observer.disconnect();
      };
    },
  });
  const virtualRows = virtualizer.getVirtualItems();
  const preferredRovingIndex = useMemo(() => {
    if (!selectedAgentId) return 0;
    const found = visibleAgents.findIndex((item) => item.id === selectedAgentId);
    return found >= 0 ? found : 0;
  }, [selectedAgentId, visibleAgents]);
  const activeRovingIndex = virtualRows.some((row) => row.index === preferredRovingIndex)
    ? preferredRovingIndex
    : (virtualRows[0]?.index ?? 0);
  useLayoutEffect(() => {
    if (!pendingFocus) return;
    const row = Array.from(
      scrollContainerRef.current?.querySelectorAll<HTMLElement>("[role='treeitem']") ?? [],
    ).find((element) => element.dataset.agentId === pendingFocus);
    if (row) {
      row.focus({ preventScroll: true });
      setPendingFocus(null);
    }
  }, [pendingFocus, virtualRows]);

  function moveFocus(index: number) {
    const agent = visibleAgents[index];
    if (!agent) return;
    onSelectAgent(agent);
    virtualizer.scrollToIndex(index, { align: "auto" });
    setPendingFocus(agent.id);
  }

  const toggleCollapse = (agentId: string): void => {
    setCollapsedIds((prev) => {
      const next = new Set(prev);
      if (next.has(agentId)) {
        next.delete(agentId);
      } else {
        next.add(agentId);
      }
      return next;
    });
  };

  return (
    <section className="panel-card agent-tree-panel" aria-labelledby="agents-panel-title">
      <div className="panel-header">
        <div>
          <h2 id="agents-panel-title" className="panel-title">
            {compact ? (
              <>
                Agents du projet{" "}
                <span className="badge ui-title-count" aria-hidden="true">
                  {agents.length}
                </span>
              </>
            ) : (
              `Arbre hiérarchique des agents (${String(agents.length)} logiques)`
            )}
          </h2>
          <div className="header-meta panel-meta-offset" data-testid="agent-tree-summary-badges">
            <span className={activeCount > 0 ? "badge badge-success" : "badge"}>
              Actifs : {activeCount}
            </span>
            <span className="badge">Dormants : {dormantCount}</span>
            <span className={blockedCount > 0 ? "badge badge-danger" : "badge"}>
              Bloqués : {blockedCount}
            </span>
            <span className={errorCount > 0 ? "badge badge-danger" : "badge"}>
              En erreur : {errorCount}
            </span>
            {waitingCount > 0 ? (
              <span className="badge badge-attention">En attente : {waitingCount}</span>
            ) : null}
            {otherCount > 0 ? <span className="badge">Autres : {otherCount}</span> : null}
            {pool ? (
              <span
                className={
                  pool.activeSlots === 0 && (pool.queuedCount ?? 0) === 0
                    ? "badge"
                    : pool.configuredLimit > 0 && pool.activeSlots >= pool.configuredLimit
                      ? "badge badge-danger"
                      : (pool.configuredLimit > 0 &&
                            pool.activeSlots / pool.configuredLimit >= 0.7) ||
                          (pool.queuedCount ?? 0) > 0
                        ? "badge badge-attention"
                        : "badge badge-success"
                }
              >
                Pool global : {pool.activeSlots}/{pool.configuredLimit} (max {pool.hardMaxLimit},
                réserve {pool.controlReserve !== null ? pool.controlReserve : "—"}
                {pool.queuedCount !== null ? `, file ${String(pool.queuedCount)}` : ", file —"})
              </span>
            ) : (
              <span className="badge">Pool global : indisponible</span>
            )}
          </div>
        </div>

        <SearchField
          aria-label="Filtrer les agents logiques"
          value={filterInput}
          onChange={(nextValue) => {
            setFilterInput(nextValue);
            if (!isComposing) {
              setCommittedFilter(nextValue);
            }
          }}
        >
          <Label className="filter-label">Filtre agents</Label>
          <Input
            className="control-input"
            placeholder="Nom, rôle, état, modèle..."
            data-testid="agent-filter-input"
            onCompositionStart={() => {
              setIsComposing(true);
            }}
            onCompositionEnd={(event) => {
              setIsComposing(false);
              setCommittedFilter(event.currentTarget.value);
            }}
          />
          {filterInput.length > 0 ? (
            <button
              type="button"
              className="control-button filter-clear-button"
              onClick={() => {
                setFilterInput("");
                setCommittedFilter("");
              }}
            >
              Effacer
            </button>
          ) : null}
        </SearchField>
      </div>

      {loading ? (
        <Skeleton
          variant="list"
          label="Chargement des agents logiques…"
          testId="agents-loading-state"
        />
      ) : errorMessage ? (
        <div className="space-error-box" role="alert" data-testid="agents-error-state">
          <span>{errorMessage}</span>
        </div>
      ) : agents.length === 0 ? (
        <div role="status" data-testid="agents-empty-state">
          <EmptyState
            compact
            icon={<Network size={18} strokeWidth={1.75} />}
            title="Aucun agent logique enregistré pour le moment."
            description={
              isReadOnly
                ? "Aucun agent n’est actuellement disponible dans ce projet (session en lecture seule)."
                : "Créez un agent stratégique (N+2), de pilotage (N+1) ou d’exécution (N) depuis l’espace Agents."
            }
          />
        </div>
      ) : visibleAgents.length === 0 ? (
        <div role="status" data-testid="agents-filter-empty-state">
          <EmptyState
            compact
            icon={<Network size={18} strokeWidth={1.75} />}
            title="Aucun agent ne correspond à ce filtre."
            description="Modifiez ou effacez le filtre pour afficher la hiérarchie complète."
            action={
              <button
                type="button"
                className="control-button"
                onClick={() => {
                  setFilterInput("");
                  setCommittedFilter("");
                }}
              >
                Effacer le filtre
              </button>
            }
          />
        </div>
      ) : (
        <div
          ref={scrollContainerRef}
          className="virtual-scroll"
          style={
            visibleAgents.length <= 6 && virtualizer.getTotalSize() < 300
              ? { height: "auto", maxHeight: "300px" }
              : undefined
          }
          role="tree"
          aria-label="Hiérarchie des agents logiques"
          data-testid="agent-tree-scroll"
        >
          <div
            style={{
              height: `${String(virtualizer.getTotalSize())}px`,
              width: "100%",
              position: "relative",
            }}
          >
            {virtualRows.map((virtualRow) => {
              const agent = visibleAgents[virtualRow.index];
              if (!agent) {
                return null;
              }
              const isSelected = agent.id === selectedAgentId;
              const isCollapsed = collapsedIds.has(agent.id);
              const hasVisibleChildren = isFiltered
                ? Boolean(filteredParentIds?.has(agent.id))
                : agent.hasChildren;
              const name = displayNames.get(agent.id) ?? agent.name;
              const indentPx = agent.depth * 18 + 12;

              return (
                <div
                  key={agent.id}
                  ref={virtualizer.measureElement}
                  data-index={virtualRow.index}
                  data-agent-id={agent.id}
                  role="treeitem"
                  aria-level={agent.depth + 1}
                  aria-selected={isSelected}
                  aria-expanded={hasVisibleChildren ? !isCollapsed : undefined}
                  tabIndex={virtualRow.index === activeRovingIndex ? 0 : -1}
                  data-selected={isSelected}
                  data-testid={`agent-row-${agent.id}`}
                  className="virtual-row agent-tree-row virtual-row-slot"
                  style={{
                    transform: `translateY(${String(virtualRow.start)}px)`,
                    paddingLeft: `${String(indentPx)}px`,
                  }}
                  onClick={() => {
                    onSelectAgent(agent);
                  }}
                  onKeyDown={(event) => {
                    if (event.key === "Enter" || event.key === " ") {
                      if (event.target !== event.currentTarget) return;
                      event.preventDefault();
                      onSelectAgent(agent);
                    } else if (event.key === "ArrowRight" && hasVisibleChildren && isCollapsed) {
                      event.preventDefault();
                      toggleCollapse(agent.id);
                    } else if (event.key === "ArrowLeft" && hasVisibleChildren && !isCollapsed) {
                      event.preventDefault();
                      toggleCollapse(agent.id);
                    } else if (event.key === "ArrowDown") {
                      event.preventDefault();
                      moveFocus(virtualRow.index + 1);
                    } else if (event.key === "ArrowUp") {
                      event.preventDefault();
                      moveFocus(virtualRow.index - 1);
                    } else if (event.key === "Home" || event.key === "End") {
                      event.preventDefault();
                      moveFocus(event.key === "Home" ? 0 : visibleAgents.length - 1);
                    }
                  }}
                >
                  <span className="agent-tree-identity">
                    {hasVisibleChildren ? (
                      <button
                        type="button"
                        tabIndex={-1}
                        className="control-button tree-toggle-button"
                        aria-label={isCollapsed ? `Déplier ${name}` : `Replier ${name}`}
                        onClick={(event) => {
                          event.stopPropagation();
                          toggleCollapse(agent.id);
                        }}
                      >
                        {isCollapsed ? "+" : "−"}
                      </button>
                    ) : (
                      <span aria-hidden="true" className="mono">
                        ·
                      </span>
                    )}
                    <span className="badge">{agent.level}</span>
                    <span className="agent-tree-name" title={agent.name}>
                      {name}
                    </span>
                  </span>
                  <span className="agent-tree-meta">
                    {agent.model !== "non renseigné" ? (
                      <span className="mono">{agent.model}</span>
                    ) : null}
                    <span
                      className={`badge ${
                        agent.logicalState === "active"
                          ? "badge-success"
                          : agent.logicalState === "blocked" || agent.logicalState === "error"
                            ? "badge-danger"
                            : agent.logicalState === "waiting_tool"
                              ? "badge-attention"
                              : ""
                      }`}
                    >
                      {formatEnumLabel(agent.logicalState)} · exécution :{" "}
                      {formatEnumLabel(agent.invocationState)}
                    </span>
                  </span>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {agents.length > 0 ? (
        <p className="panel-footer-note">
          {visibleAgents.length} agent{visibleAgents.length > 1 ? "s" : ""} affiché
          {visibleAgents.length > 1 ? "s" : ""} sur {agents.length}
        </p>
      ) : null}
    </section>
  );
}
