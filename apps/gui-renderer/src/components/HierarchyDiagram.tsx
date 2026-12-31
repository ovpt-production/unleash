// SPDX-License-Identifier: Apache-2.0

import { useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import type { TimelineEventItem } from "../ipc/types";
import { formatEnumLabel } from "../spaces/shared";
import type { HierarchyMission } from "./HierarchyInspector";
import { Icon } from "./Icons";
import {
  HIERARCHY_LEVELS,
  LEVEL_ROLE,
  eventRelatesToAgent,
  type HierarchyAgent,
  type InvocationRow,
} from "./hierarchyData";
import { rolePolicyLabel, useRoleModelPolicy, type RolePolicyReader } from "./useRoleModelPolicy";
import { t, useI18n, createLocalizedMap } from "../i18n";

export type HierarchyTarget =
  { kind: "agent"; id: string } | { kind: "link"; id: string; parentId: string };

type Point = { x: number; y: number; width: number; height: number };

const STANDARD_ROLE_LABELS: ReadonlyMap<string, string> = createLocalizedMap([
  ["director", "ui.components.HierarchyDiagram.directeur_de_domaine_2f3a46"],
  ["team-leader", "ui.components.HierarchyDiagram.chef_d_equipe_daf7b7"],
  ["implementer", "ui.components.HierarchyDiagram.executant_technique_8583cb"],
  ["verifier", "ui.components.HierarchyDiagram.verificateur_fad08d"],
]);

/** AUI-3119 : traduit les codes de rôle standard en français tout en préservant les rôles libres. */
export function formatAgentRoleLabel(role: string): string {
  const trimmed = role.trim();
  if (!trimmed) return trimmed;
  return STANDARD_ROLE_LABELS.get(trimmed.toLowerCase()) ?? trimmed;
}

/** AUI-3119 : masque le code technique parenthésé en fin de motif sur la carte (conservé dans les détails). */
export function formatCardBlockedReason(reason: string): string {
  const cleaned = reason.replace(/\s*\([a-z][a-z0-9_]*\)\s*$/u, "").trim();
  return cleaned || reason;
}

function CardModelPolicy({
  descriptionId,
  reader,
  projectId,
  roleVersionId,
}: {
  descriptionId: string;
  reader: RolePolicyReader | null;
  projectId: string | null;
  roleVersionId: string | null;
}) {
  useI18n();
  const policy = useRoleModelPolicy(reader, projectId, roleVersionId);
  return (
    <>
      {roleVersionId ? (
        <span className="hierarchy-node-detail" title={roleVersionId}>
          {policy.roleName
            ? `Rôle · ${policy.roleName}${policy.roleVersion !== undefined ? ` v${String(policy.roleVersion)}` : ""}`
            : t("ui.components.HierarchyDiagram.role_publie_8bb2bc")}
        </span>
      ) : null}
      <span className="hierarchy-node-detail" id={descriptionId}>
        {policy.kind === "ready" ? t("ui.components.HierarchyDiagram.politique_modele_ba6493") : ""}
        {rolePolicyLabel(policy)}
      </span>
    </>
  );
}

export function HierarchyDiagram({
  agents,
  totalByLevel,
  isPaginated = false,
  rolePolicyReader = null,
  selected,
  highlightedIds = [],
  events = null,
  invocations = null,
  mission = null,
  onSelect,
  onCreateAgent,
}: {
  agents: readonly HierarchyAgent[];
  totalByLevel?: ReadonlyMap<HierarchyAgent["node"]["level"], number>;
  isPaginated?: boolean;
  rolePolicyReader?: RolePolicyReader | null;
  selected: HierarchyTarget | null;
  highlightedIds?: readonly string[];
  events?: readonly TimelineEventItem[] | null;
  invocations?: readonly InvocationRow[] | null;
  mission?: HierarchyMission | null;
  onSelect: (target: HierarchyTarget) => void;
  onCreateAgent?: ((level: HierarchyAgent["node"]["level"]) => void) | undefined;
}) {
  useI18n();
  const arrowId = useId();
  const invocationCounts = new Map<string, number>();
  if (agents.length && invocations) {
    for (const { agentId } of invocations) {
      invocationCounts.set(agentId, (invocationCounts.get(agentId) ?? 0) + 1);
    }
  }
  const canvas = useRef<HTMLDivElement>(null);
  const [positions, setPositions] = useState<ReadonlyMap<string, Point>>(() => new Map());
  const [isStackedLayout, setIsStackedLayout] = useState(false);

  useLayoutEffect(() => {
    const root = canvas.current;
    if (!root) return;
    const measure = () => {
      const bounds = root.getBoundingClientRect();
      const next = new Map<string, Point>();
      root.querySelectorAll<HTMLButtonElement>("[data-agent-id]").forEach((el) => {
        const id = el.dataset.agentId;
        const rect = el.getBoundingClientRect();
        if (id)
          next.set(id, {
            x: rect.left - bounds.left,
            y: rect.top - bounds.top,
            width: rect.width,
            height: rect.height,
          });
      });
      const columns = Array.from(root.querySelectorAll<HTMLElement>(".hierarchy-tier-column"));
      const firstCol = columns[0]?.getBoundingClientRect();
      const secondCol = columns[1]?.getBoundingClientRect();
      const stacked = Boolean(
        firstCol &&
        secondCol &&
        firstCol.width > 0 &&
        Math.abs(secondCol.left - firstCol.left) < 24,
      );
      setIsStackedLayout(stacked);
      setPositions(next);
    };
    measure();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    observer?.observe(root);
    root.querySelectorAll("[data-agent-id]").forEach((el) => observer?.observe(el));
    return () => {
      observer?.disconnect();
    };
  }, [agents]);

  function navigate(event: KeyboardEvent<HTMLButtonElement>, id: string) {
    const keys = ["ArrowRight", "ArrowDown", "ArrowLeft", "ArrowUp", "Home", "End"];
    if (!keys.includes(event.key)) return;
    event.preventDefault();
    const nodes = [
      ...(canvas.current?.querySelectorAll<HTMLButtonElement>("[data-agent-id]") ?? []),
    ];
    const index = nodes.findIndex((node) => node.dataset.agentId === id);
    const target =
      event.key === "Home"
        ? 0
        : event.key === "End"
          ? nodes.length - 1
          : Math.max(
              0,
              Math.min(
                nodes.length - 1,
                index + (["ArrowRight", "ArrowDown"].includes(event.key) ? 1 : -1),
              ),
            );
    nodes[target]?.focus();
  }

  return (
    <div
      className="hierarchy-diagram"
      role="group"
      aria-label={t("ui.components.HierarchyDiagram.graphe_des_niveaux_n_2_n_1_e_98fc7c")}
    >
      <div
        className="hierarchy-canvas"
        ref={canvas}
        data-testid="agent-hierarchy-graph"
        data-stacked={isStackedLayout ? "true" : "false"}
      >
        {!isStackedLayout ? (
          <svg className="hierarchy-connections" aria-hidden="true">
            <defs>
              <marker
                id={arrowId}
                viewBox="0 0 8 8"
                refX="7"
                refY="4"
                markerWidth="5"
                markerHeight="5"
                orient="auto-start-reverse"
              >
                <path d="M 0 0 L 8 4 L 0 8 z" className="hierarchy-arrow" />
              </marker>
            </defs>
            {agents.map(({ node }) => {
              const from = node.parentId ? positions.get(node.parentId) : undefined;
              const to = positions.get(node.id);
              if (!from || !to) return null;
              const horizontal = to.x > from.x + 8;
              // AUI-4638 : ne jamais tracer de segment vertical superposé derrière les cartes empilées.
              if (!horizontal) return null;
              const x1 = from.x + from.width;
              const y1 = from.y + from.height / 2;
              const x2 = to.x;
              const y2 = to.y + to.height / 2;
              const d = ["M", x1, y1, "C", (x1 + x2) / 2, y1, (x1 + x2) / 2, y2, x2, y2].join(" ");
              return (
                <path
                  key={node.id}
                  className="hierarchy-link-line"
                  d={d}
                  markerEnd={`url(#${arrowId})`}
                  data-highlighted={highlightedIds.includes(node.id) || selected?.id === node.id}
                />
              );
            })}
          </svg>
        ) : null}
        {HIERARCHY_LEVELS.map((level) => {
          const visibleCount = agents.filter(({ node }) => node.level === level).length;
          const loadedCount = totalByLevel?.get(level) ?? visibleCount;
          const isPartialLevel = loadedCount > visibleCount;
          const countSummary = isPartialLevel
            ? `${String(visibleCount)} / ${String(loadedCount)}${isPaginated ? "+" : ""}`
            : `${String(visibleCount)}${isPaginated && visibleCount > 0 ? "+" : ""}`;
          const countTitle = isPartialLevel
            ? t("ui.components.HierarchyDiagram.p0_affiches_sur_p1_charges_p_079dea", {
                p0: String(visibleCount),
                p1: String(loadedCount),
                p2: isPaginated ? " (page courante)" : "",
              })
            : isPaginated
              ? t("ui.components.HierarchyDiagram.p0_sur_la_page_courante_d_au_d8779d", {
                  p0: String(visibleCount),
                })
              : `${String(visibleCount)} agent${visibleCount > 1 ? "s" : ""}`;
          return (
            <section
              key={level}
              className="hierarchy-tier-column"
              aria-label={`${level} · ${LEVEL_ROLE[level]}`}
            >
              <header data-testid="hierarchy-diagram-nav-item-l246">
                <span className="hierarchy-tier-mark">{level}</span>
                <h4>{LEVEL_ROLE[level]}</h4>
                <span
                  className="hierarchy-tier-count space-muted"
                  title={countTitle}
                  aria-label={countTitle}
                  data-testid={`hierarchy-tier-count-${level}`}
                >
                  {countSummary}
                </span>
              </header>
              <div className="hierarchy-tier-agents">
                {agents
                  .filter(({ node }) => node.level === level)
                  .map(({ node, name, governance, globalGovernance, roleVersionId, projectId }) => {
                    const encodedId = encodeURIComponent(node.id);
                    const policyId = `${arrowId}-policy-${encodedId}`;
                    const stateId = `${arrowId}-state-${encodedId}`;
                    const missionId = `${arrowId}-mission-${encodedId}`;
                    const blockedId = `${arrowId}-blocked-${encodedId}`;
                    const parent = agents.find((agent) => agent.node.id === node.parentId);
                    const relatedEvents =
                      events?.filter((item) => eventRelatesToAgent(item, node.id)) ?? [];
                    const invocationCount = invocations
                      ? (invocationCounts.get(node.id) ?? 0)
                      : undefined;
                    const invocationLabel =
                      invocationCount === 1
                        ? t("ui.components.HierarchyDiagram.execution_chargee_b9d426")
                        : t("ui.components.HierarchyDiagram.executions_chargees_39ee11");
                    const linkEvents = parent
                      ? relatedEvents.filter((item) => eventRelatesToAgent(item, parent.node.id))
                      : [];
                    const linkActivityLabel =
                      linkEvents.length > 0
                        ? t("ui.components.HierarchyDiagram.p0_evenement_p1_14301c", {
                            p0: String(linkEvents.length),
                            p1: linkEvents.length === 1 ? "" : "s",
                          })
                        : null;
                    const assignedMission =
                      mission &&
                      (mission.leaderAgentId === node.id ||
                        mission.ownerAgentId === node.id ||
                        relatedEvents.some(
                          ({ envelope }) => envelope.payload.mission_id === mission.id,
                        ))
                        ? mission
                        : null;
                    const isDirectlySelected =
                      selected?.kind === "agent" && selected.id === node.id;
                    const highlighted =
                      isDirectlySelected ||
                      (selected?.kind === "link" && selected.id === node.id) ||
                      highlightedIds.includes(node.id);
                    const governanceState =
                      globalGovernance && globalGovernance.status !== "active"
                        ? globalGovernance.status
                        : governance?.status;
                    const state =
                      governanceState && governanceState !== "active"
                        ? governanceState
                        : node.logicalState;
                    const describedByIds = [
                      stateId,
                      assignedMission ? missionId : null,
                      policyId,
                      node.blockedReason ? blockedId : null,
                    ]
                      .filter((item): item is string => item !== null)
                      .join(" ");
                    return (
                      <article className="hierarchy-agent-card" key={node.id}>
                        <button
                          type="button"
                          className="hierarchy-node"
                          aria-label={t("ui.components.HierarchyDiagram.inspecter_p0_p1_66114f", {
                            p0: name,
                            p1: level,
                          })}
                          aria-describedby={describedByIds}
                          aria-pressed={isDirectlySelected}
                          data-highlighted={highlighted ? "true" : "false"}
                          data-agent-id={node.id}
                          data-agent-level={level}
                          data-state={state}
                          onClick={() => {
                            onSelect({ kind: "agent", id: node.id });
                          }}
                          onKeyDown={(event) => {
                            navigate(event, node.id);
                          }}
                          data-testid="hierarchy-diagram-btn-modele-aucun-evenement-recen"
                        >
                          <span className="hierarchy-node-top">
                            <span className="hierarchy-node-symbol" aria-hidden="true">
                              <Icon
                                name={
                                  level === "N+2"
                                    ? "diamond"
                                    : level === "N+1"
                                      ? "command"
                                      : "terminal"
                                }
                              />
                            </span>
                            <span className="hierarchy-node-state" id={stateId}>
                              <span aria-hidden="true" />
                              {state === "suspended"
                                ? "Suspendu"
                                : state === "revoked"
                                  ? t("ui.components.AgentGovernanceActions.revoque_4298ba")
                                  : formatEnumLabel(state)}
                            </span>
                          </span>
                          <strong>{name}</strong>
                          {assignedMission ? (
                            <span className="hierarchy-node-detail" id={missionId}>
                              {assignedMission.title}
                            </span>
                          ) : null}
                          {!roleVersionId && node.role && node.role !== "non renseigné" ? (
                            <span className="hierarchy-node-detail">
                              {formatAgentRoleLabel(node.role)}
                            </span>
                          ) : null}
                          {node.model && node.model !== "non renseigné" ? (
                            <span className="hierarchy-node-detail">
                              {t("ui.components.HierarchyDiagram.modele_45cb54")} {node.model}
                            </span>
                          ) : null}
                          <CardModelPolicy
                            descriptionId={policyId}
                            reader={rolePolicyReader}
                            projectId={projectId}
                            roleVersionId={roleVersionId ?? null}
                          />
                          {events ? (
                            <span className="hierarchy-node-detail">
                              {relatedEvents.length === 0
                                ? t("ui.components.HierarchyDiagram.aucun_evenement_recent_47bdde")
                                : relatedEvents.length === 1
                                  ? t("ui.components.HierarchyDiagram.recentEventSingular", {
                                      count: String(relatedEvents.length),
                                    })
                                  : t("ui.components.HierarchyDiagram.recentEventPlural", {
                                      count: String(relatedEvents.length),
                                    })}
                            </span>
                          ) : null}
                          {invocationCount !== undefined ? (
                            <span
                              className="hierarchy-node-detail"
                              title={t(
                                "ui.components.HierarchyDiagram.executions_visibles_parmi_le_556706",
                              )}
                            >
                              {invocationCount === 0
                                ? t(
                                    "ui.components.HierarchyDiagram.aucune_execution_chargee_3c06e2",
                                  )
                                : `${String(invocationCount)} ${invocationLabel}`}
                            </span>
                          ) : null}
                          {node.blockedReason ? (
                            <span className="hierarchy-node-detail" id={blockedId}>
                              {formatCardBlockedReason(node.blockedReason)}
                            </span>
                          ) : null}
                        </button>
                        {parent ? (
                          <button
                            type="button"
                            className="hierarchy-link-badge"
                            data-hierarchy-link={node.id}
                            aria-pressed={selected?.kind === "link" && selected.id === node.id}
                            aria-label={`Lien de ${parent.name} à ${name}${linkActivityLabel ? ` · ${linkActivityLabel}` : ""}`}
                            onClick={() => {
                              onSelect({ kind: "link", id: node.id, parentId: parent.node.id });
                            }}
                            data-testid="hierarchy-diagram-btn-evenements-recents-qui-conce"
                          >
                            <Icon name="corner-down-right" /> {parent.name}
                            {linkActivityLabel ? (
                              <span
                                title={t(
                                  "ui.components.HierarchyDiagram.evenements_recents_qui_conce_030273",
                                )}
                              >
                                {" "}
                                · {linkActivityLabel}
                              </span>
                            ) : null}
                          </button>
                        ) : null}
                      </article>
                    );
                  })}
                {agents.every(({ node }) => node.level !== level) ? (
                  <div
                    className="hierarchy-empty-tier"
                    data-testid="hierarchy-diagram-view-ajouter-un-agent"
                  >
                    <p>{t("ui.components.HierarchyDiagram.aucun_agent_affiche_de2e1b")}</p>
                    {onCreateAgent ? (
                      <button
                        type="button"
                        className="control-button"
                        onClick={() => {
                          onCreateAgent(level);
                        }}
                        data-testid="hierarchy-diagram-btn-ajouter-un-agent"
                      >
                        {t("ui.components.HierarchyDiagram.ajouter_un_agent_f503c2")} {level}
                      </button>
                    ) : null}
                  </div>
                ) : null}
              </div>
            </section>
          );
        })}
      </div>
    </div>
  );
}
