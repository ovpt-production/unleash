// SPDX-License-Identifier: Apache-2.0

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Button } from "react-aria-components";
import { useRuntimeContext } from "../ipc/runtimeContext";
import type { GuiQueryInput, TimelineEventItem, TransportAdapter } from "../ipc/types";
import { useIpcRead } from "../ipc/useIpcRead";
import {
  InlineConfirmDialog,
  QueryStateView,
  asRecord,
  decodeRecordList,
  formatEnumLabel,
  isValidUuid,
  readOptionalNumber,
  readOptionalString,
  readString,
  type useSpaceCommand,
} from "../spaces/shared";
import { isOrchestrationCommandLocked } from "../spaces/useOrchestrationCommand";
import { AgentReassignmentForm } from "./AgentReassignmentForm";
import { AgentGovernanceActions } from "./AgentGovernanceActions";
import { formatAgentRoleLabel, formatCardBlockedReason } from "./HierarchyDiagram";
import {
  LEVEL_ROLE,
  decodeInvocations,
  decodeAgentGovernance,
  eventDate,
  eventDescription,
  eventLabel,
  eventRelatesToAgent,
  type HierarchyAgent,
  type InvocationRow,
} from "./hierarchyData";
import { rolePolicyLabel, useRoleModelPolicy, type RolePolicyReader } from "./useRoleModelPolicy";
import { TechnicalDetails } from "./ui/TechnicalDetails";
import { t, useI18n } from "../i18n";

export type HierarchyMission = {
  id: string;
  projectId: string;
  title: string;
  state?: string;
  revision: number;
  leaderAgentId: string | null;
  ownerAgentId: string | null;
};

type TerminalSummary = {
  id: string;
  ownerAgentId: string | null;
  missionId: string;
  name: string;
  state: string;
};

type TerminalPage = {
  items: TerminalSummary[];
  nextCursor: string | null;
};

type InvocationPage = {
  items: InvocationRow[];
  nextCursor: string | null;
};

const TERMINAL_MISSION_STATES = new Set(["succeeded", "failed", "cancelled"]);
const TERMINAL_INVOCATION_STATES = new Set(["completed", "failed", "cancelled"]);

function isInterruptibleInvocationState(state: string): boolean {
  return !TERMINAL_INVOCATION_STATES.has(state.toLowerCase());
}

function missionAvailableOperations(
  state: string | undefined,
): readonly ("PauseMission" | "ResumeMission")[] {
  if (state === "active") return ["PauseMission"];
  if (state === "paused" || state === "blocked" || state === "ready") return ["ResumeMission"];
  return [];
}

function missionTransitionNotice(state: string | undefined): string | null {
  if (!state || state === "unknown") {
    return t("ui.components.HierarchyInspector.etat_de_la_mission_non_confi_2bf2da");
  }
  if (TERMINAL_MISSION_STATES.has(state)) {
    return t("ui.components.HierarchyInspector.mission_terminee_p0_aucune_p_132d65", {
      p0: formatEnumLabel(state),
    });
  }
  if (state === "proposed") {
    return t("ui.components.HierarchyInspector.mission_a_l_etat_proposee_pa_bb573a");
  }
  return null;
}

function decodeTerminalsPage(value: unknown): TerminalPage {
  const items = decodeRecordList(value, ["items"]).flatMap((row) => {
    const id = readOptionalString(row, "terminal_id");
    const missionId = readOptionalString(row, "mission_id");
    return id && missionId
      ? [
          {
            id,
            ownerAgentId: readOptionalString(row, "owner_agent_id"),
            missionId,
            name: readString(row, "purpose_key", "Terminal"),
            state: readString(row, "state", "unknown"),
          },
        ]
      : [];
  });
  return {
    items,
    nextCursor: Array.isArray(value) ? null : readOptionalString(asRecord(value), "next_cursor"),
  };
}

function decodeInvocationsPage(value: unknown): InvocationPage {
  return {
    items: decodeInvocations(value),
    nextCursor: Array.isArray(value) ? null : readOptionalString(asRecord(value), "next_cursor"),
  };
}

function decodeAgentDetail(value: unknown) {
  const row = asRecord(value);
  return {
    agentId: readOptionalString(row, "agent_id"),
    projectId: readOptionalString(row, "project_id"),
    sessionId: readOptionalString(row, "session_id"),
    revision: readOptionalNumber(row, "revision"),
    roleVersionId: readOptionalString(row, "role_version_id"),
    governance: decodeAgentGovernance(row.governance),
    globalGovernance: decodeAgentGovernance(row.global_governance),
  };
}

export function HierarchyInspector({
  transport,
  agent,
  parent,
  event,
  recentEvents,
  mission,
  attempt,
  demo,
  rolePolicyReader,
  command,
  freshAgents,
  readOnly = false,
  focusOnOpen = false,
  feedback,
  onClose,
  onRefresh,
  onOpenActivity,
  onOpenTerminal,
  onOpenRun,
  onOpenDecision,
  onSelectEvent,
}: {
  transport: TransportAdapter;
  agent: HierarchyAgent | null;
  parent: HierarchyAgent | null;
  event: TimelineEventItem | null;
  recentEvents: readonly TimelineEventItem[];
  mission: HierarchyMission | null;
  attempt: number;
  demo: boolean;
  rolePolicyReader: RolePolicyReader | null;
  command: ReturnType<typeof useSpaceCommand>;
  freshAgents: boolean;
  readOnly?: boolean;
  focusOnOpen?: boolean;
  feedback: ReactNode;
  onClose: () => void;
  onRefresh: () => void;
  onOpenActivity: (() => void) | undefined;
  onOpenTerminal: ((terminalId: string) => void) | undefined;
  onOpenRun: ((runId: string) => void) | undefined;
  onOpenDecision: (() => void) | undefined;
  onSelectEvent: (item: TimelineEventItem) => void;
}) {
  const { t } = useI18n();
  const runtime = useRuntimeContext();
  const isReadOnly = readOnly || runtime.remoteSession?.read_only === true;
  const closeRef = useRef<HTMLButtonElement>(null);
  const inspectorRef = useRef<HTMLElement>(null);
  const [pendingInterrupt, setPendingInterrupt] = useState<InvocationRow | null>(null);
  // AUI-3115 : ne déplacer le focus sur « Fermer le détail » que sur demande explicite d’inspection.
  useEffect(() => {
    if (!focusOnOpen) return;
    closeRef.current?.focus();
  }, [focusOnOpen, agent?.node.id, event?.envelope.event_id, parent?.node.id]);
  useEffect(() => {
    const inspector = inspectorRef.current;
    if (!inspector) return;
    const onEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      event.preventDefault();
      event.stopPropagation();
      onClose();
    };
    inspector.addEventListener("keydown", onEscape);
    return () => {
      inspector.removeEventListener("keydown", onEscape);
    };
  }, [onClose]);

  const agentId = agent?.node.id ?? null;
  const projectId = agent?.projectId ?? null;
  const scopeKey = `${agentId ?? "none"}:${projectId ?? "global"}:${String(attempt)}`;
  const currentScopeKeyRef = useRef(scopeKey);
  currentScopeKeyRef.current = scopeKey;
  const [extraInvocations, setExtraInvocations] = useState<{
    key: string;
    items: InvocationRow[];
    nextCursor: string | null | undefined;
    loading: boolean;
    error: string | null;
  }>({ key: "", items: [], nextCursor: undefined, loading: false, error: null });
  const [extraTerminals, setExtraTerminals] = useState<{
    key: string;
    items: TerminalSummary[];
    nextCursor: string | null | undefined;
    loading: boolean;
    error: string | null;
  }>({ key: "", items: [], nextCursor: undefined, loading: false, error: null });

  const agentReq = useMemo<GuiQueryInput | null>(
    () =>
      !demo && agentId && isValidUuid(agentId)
        ? { project_id: projectId, payload: { agent_id: agentId } }
        : null,
    [agentId, demo, projectId],
  );
  const invokeReq = useMemo<GuiQueryInput | null>(
    () =>
      agentReq ? { project_id: projectId, payload: { agent_id: agentId, page_size: 6 } } : null,
    [agentId, agentReq, projectId],
  );
  const terminalsReq = useMemo<GuiQueryInput | null>(
    () =>
      agentReq && projectId
        ? { project_id: projectId, payload: { agent_id: agentId, page_size: 50 } }
        : null,
    [agentId, agentReq, projectId],
  );
  const agentRead = useIpcRead(transport, "GetAgent", agentReq, decodeAgentDetail, attempt);
  const invocationsRead = useIpcRead(
    transport,
    "ListInvocations",
    invokeReq,
    decodeInvocationsPage,
    attempt,
  );
  const terminalsRead = useIpcRead(
    transport,
    "DiscoverTerminals",
    terminalsReq,
    decodeTerminalsPage,
    attempt,
  );

  const activeExtraInv = extraInvocations.key === scopeKey ? extraInvocations : null;
  const activeExtraTerm = extraTerminals.key === scopeKey ? extraTerminals : null;

  const invocationsNextCursor =
    activeExtraInv && activeExtraInv.nextCursor !== undefined
      ? activeExtraInv.nextCursor
      : invocationsRead.state === "ready"
        ? invocationsRead.data.nextCursor
        : null;
  const terminalsNextCursor =
    activeExtraTerm && activeExtraTerm.nextCursor !== undefined
      ? activeExtraTerm.nextCursor
      : terminalsRead.state === "ready"
        ? terminalsRead.data.nextCursor
        : null;

  const loadMoreInvocations = useCallback(() => {
    if (!agentId || !invocationsNextCursor || activeExtraInv?.loading) return;
    const cursorToFetch = invocationsNextCursor;
    const requestScopeKey = scopeKey;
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
        payload: { agent_id: agentId, page_size: 6, opaque_cursor: cursorToFetch },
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
  }, [activeExtraInv?.loading, agentId, invocationsNextCursor, projectId, scopeKey, transport, t]);

  const loadMoreTerminals = useCallback(() => {
    if (!agentId || !projectId || !terminalsNextCursor || activeExtraTerm?.loading) return;
    const cursorToFetch = terminalsNextCursor;
    const requestScopeKey = scopeKey;
    setExtraTerminals((prev) => ({
      key: requestScopeKey,
      items: prev.key === requestScopeKey ? prev.items : [],
      nextCursor: prev.key === requestScopeKey ? prev.nextCursor : cursorToFetch,
      loading: true,
      error: null,
    }));
    void transport
      .executeQuery("DiscoverTerminals", {
        project_id: projectId,
        payload: { agent_id: agentId, page_size: 50, opaque_cursor: cursorToFetch },
      })
      .then(
        ({ result }) => {
          if (currentScopeKeyRef.current !== requestScopeKey) return;
          const decoded = decodeTerminalsPage(result);
          setExtraTerminals((prev) => {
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
          setExtraTerminals((prev) => {
            if (currentScopeKeyRef.current !== requestScopeKey) return prev;
            return {
              key: requestScopeKey,
              items: prev.key === requestScopeKey ? prev.items : [],
              nextCursor: cursorToFetch,
              loading: false,
              error: t("ui.components.HierarchyInspector.impossible_de_charger_les_te_e2af77"),
            };
          });
        },
      );
  }, [activeExtraTerm?.loading, agentId, projectId, scopeKey, terminalsNextCursor, transport, t]);

  const detail =
    agentRead.state === "ready" &&
    agentRead.data.agentId === agentId &&
    agentRead.data.projectId === projectId
      ? agentRead.data
      : null;
  const revision = detail?.revision ?? null;
  const sessionId = detail?.sessionId ?? null;
  const roleVersionId = detail ? detail.roleVersionId : agent?.roleVersionId;
  const policy = useRoleModelPolicy(
    detail ? rolePolicyReader : null,
    projectId,
    detail?.roleVersionId ?? null,
  );
  const policyLabel =
    rolePolicyReader && agentReq && !detail
      ? rolePolicyLabel({ kind: agentRead.state === "loading" ? "loading" : "unavailable" })
      : rolePolicyLabel(policy);
  const mutationBlocked = isOrchestrationCommandLocked(command.state);
  const controlsLocked = isReadOnly || mutationBlocked || !freshAgents;

  const allInvocations = useMemo(() => {
    const first = invocationsRead.state === "ready" ? invocationsRead.data.items : [];
    const extra = activeExtraInv?.items ?? [];
    const seen = new Set<string>();
    const out: InvocationRow[] = [];
    for (const item of [...first, ...extra]) {
      if (item.agentId !== agentId || seen.has(item.id)) continue;
      seen.add(item.id);
      out.push(item);
    }
    return out;
  }, [activeExtraInv?.items, agentId, invocationsRead]);

  const activePendingInterrupt = useMemo(() => {
    if (!pendingInterrupt || isReadOnly || controlsLocked || !projectId) {
      return null;
    }
    const current = allInvocations.find((item) => item.id === pendingInterrupt.id);
    if (
      !current ||
      current.revision === null ||
      current.revision !== pendingInterrupt.revision ||
      !isInterruptibleInvocationState(current.state)
    ) {
      return null;
    }
    return current;
  }, [allInvocations, controlsLocked, isReadOnly, pendingInterrupt, projectId]);

  useEffect(() => {
    if (pendingInterrupt !== null && activePendingInterrupt === null) {
      setPendingInterrupt(null);
    }
  }, [activePendingInterrupt, pendingInterrupt]);

  const terminals = useMemo(() => {
    const first = terminalsRead.state === "ready" ? terminalsRead.data.items : [];
    const extra = activeExtraTerm?.items ?? [];
    const seen = new Set<string>();
    const out: TerminalSummary[] = [];
    for (const item of [...first, ...extra]) {
      if (item.ownerAgentId !== null && item.ownerAgentId !== agentId) continue;
      if (seen.has(item.id)) continue;
      seen.add(item.id);
      out.push(item);
    }
    return out;
  }, [activeExtraTerm?.items, agentId, terminalsRead]);

  const relatedEvents = agentId
    ? recentEvents.filter((item) => eventRelatesToAgent(item, agentId))
    : [];
  const selectedEventDate = event ? eventDate(event.envelope.occurred_at) : null;
  const linkedMission =
    mission &&
    agentId &&
    (mission.leaderAgentId === agentId ||
      mission.ownerAgentId === agentId ||
      terminals.some((terminal) => terminal.missionId === mission.id) ||
      relatedEvents.some(({ envelope }) => envelope.payload.mission_id === mission.id))
      ? mission
      : null;
  const eventMission =
    event &&
    mission &&
    (event.envelope.aggregate_id === mission.id || event.envelope.payload.mission_id === mission.id)
      ? mission
      : null;
  const actionMission = linkedMission ?? eventMission;
  const availableMissionOps = actionMission ? missionAvailableOperations(actionMission.state) : [];
  const missionNotice = actionMission ? missionTransitionNotice(actionMission.state) : null;
  const detailTitle = event
    ? eventLabel(event)
    : parent && agent
      ? `${parent.name} → ${agent.name}`
      : (agent?.name ?? t("ui.components.HierarchyInspector.selection_ac0002"));
  const eventText = event ? eventDescription(event) : null;

  return (
    <aside
      ref={inspectorRef}
      className="hierarchy-inspector"
      aria-label={t("ui.components.HierarchyInspector.detail_de_la_selection_54b3f6")}
      data-testid="hierarchy-inspector"
    >
      <div className="hierarchy-inspector-header">
        <h4>{detailTitle}</h4>
        <Button
          ref={closeRef}
          className="control-button"
          onPress={onClose}
          data-testid="hierarchy-inspector-btn-fermer-le-detail"
        >
          {t("ui.components.HierarchyInspector.fermer_le_detail_37e25c")}{" "}
        </Button>
      </div>
      {event ? (
        <>
          {selectedEventDate ? (
            <time dateTime={event.envelope.occurred_at} title={selectedEventDate.exact}>
              {selectedEventDate.relative}
            </time>
          ) : null}
          {eventText ? <p>{eventText}</p> : null}
          {agent ? (
            <p>
              {t("ui.components.HierarchyInspector.agent_lie_f8ed4d")} {agent.name}
            </p>
          ) : null}
          {eventMission ? (
            <p>
              {t("ui.components.HierarchyInspector.mission_liee_487c92")} {eventMission.title}
            </p>
          ) : null}
          <TechnicalDetails
            title={t("ui.components.HierarchyInspector.details_techniques_de_l_even_5fcca5")}
            entries={[
              { label: "Type", value: event.envelope.event_type },
              {
                label: "Horodatage",
                value: selectedEventDate?.exact ?? "Non renseigné",
                mono: false,
              },
              { label: "Identifiant", value: event.envelope.event_id, copyable: true },
              { label: "Agrégat", value: event.envelope.aggregate_id, copyable: true },
              {
                label: "Cause",
                value: `${event.envelope.causation.kind} · ${event.envelope.causation.id}`,
              },
            ]}
          />
        </>
      ) : parent ? (
        <p>{t("ui.components.HierarchyInspector.rattachement_organisationnel_959c39")}</p>
      ) : null}

      {agent ? (
        <dl className="space-kv-list">
          <div>
            <dt>{t("ui.components.HierarchyInspector.niveau_hierarchique_713918")}</dt>
            <dd>
              {agent.node.level} · {LEVEL_ROLE[agent.node.level]}
            </dd>
          </div>
          {agent.node.role && agent.node.role !== "non renseigné" ? (
            <div>
              <dt>{t("ui.components.HierarchyInspector.role_8b8247")}</dt>
              <dd>{formatAgentRoleLabel(agent.node.role)}</dd>
            </div>
          ) : null}
          <div>
            <dt>{t("ui.components.HierarchyInspector.etat_d_activite_86c421")}</dt>
            <dd>{formatEnumLabel(agent.node.logicalState)}</dd>
          </div>
          {roleVersionId ? (
            <div>
              <dt>{t("ui.components.HierarchyDiagram.role_publie_8bb2bc")}</dt>
              <dd title={roleVersionId}>
                {policy.roleName
                  ? `${policy.roleName}${policy.roleVersion !== undefined ? ` v${String(policy.roleVersion)}` : ""}`
                  : t("ui.components.HierarchyDiagram.role_publie_8bb2bc")}
              </dd>
            </div>
          ) : null}
          <div>
            <dt>{t("ui.components.HierarchyInspector.politique_modele_du_role_687b0b")}</dt>
            <dd>{policyLabel}</dd>
          </div>
          {linkedMission ? (
            <div>
              <dt>Mission</dt>
              <dd>{linkedMission.title}</dd>
            </div>
          ) : null}
          {agent.node.model !== "non renseigné" ? (
            <div>
              <dt>{t("ui.components.CloudProviderProfileForm.modele_985317")}</dt>
              <dd>{agent.node.model}</dd>
            </div>
          ) : null}
          {agent.node.blockedReason ? (
            <div>
              <dt>Blocage</dt>
              <dd>{formatCardBlockedReason(agent.node.blockedReason)}</dd>
            </div>
          ) : null}
        </dl>
      ) : null}

      {agent && invokeReq ? (
        <section aria-label={t("ui.components.HierarchyInspector.executions_liees_3606df")}>
          <h5>{t("ui.components.HierarchyInspector.executions_a6d49e")}</h5>
          <QueryStateView
            reading={invocationsRead}
            emptyCheck={() => allInvocations.length === 0}
            emptyLabel={t("ui.components.HierarchyInspector.aucune_execution_enregistree_aa4988")}
            loadingLabel={t("ui.components.HierarchyInspector.chargement_des_executions_084bc1")}
            errorLabel={t("ui.components.HierarchyInspector.executions_indisponibles_d93ab6")}
            onRetry={onRefresh}
            testId="hierarchy-inspector-query-item-l560"
          >
            {() => (
              <>
                <ul className="space-list">
                  {allInvocations.map((item) => (
                    <li key={item.id} className="space-list-row">
                      <div>
                        <strong>{formatEnumLabel(item.state)}</strong>
                        {item.waitReason ? (
                          <div className="space-muted">{formatEnumLabel(item.waitReason)}</div>
                        ) : null}
                      </div>
                      {onOpenRun && item.runId ? (
                        <Button
                          className="control-button"
                          onPress={() => {
                            if (item.runId) onOpenRun(item.runId);
                          }}
                          data-testid="hierarchy-inspector-btn-ouvrir-le-run-lie"
                        >
                          {t("ui.components.HierarchyInspector.ouvrir_le_run_lie_9e50f5")}{" "}
                        </Button>
                      ) : null}
                      {item.revision !== null && projectId ? (
                        isInterruptibleInvocationState(item.state) ? (
                          <Button
                            className="control-button"
                            isDisabled={controlsLocked}
                            onPress={() => {
                              if (
                                controlsLocked ||
                                item.revision === null ||
                                !isInterruptibleInvocationState(item.state)
                              )
                                return;
                              setPendingInterrupt(item);
                            }}
                            data-testid="hierarchy-inspector-btn-interrompre"
                          >
                            {t("ui.components.HierarchyInspector.interrompre_f36bd2")}{" "}
                          </Button>
                        ) : (
                          <span className="space-muted">
                            {t("ui.components.HierarchyInspector.interruption_indisponible_bbf6b6")}
                          </span>
                        )
                      ) : null}
                    </li>
                  ))}
                </ul>
                {invocationsNextCursor ? (
                  <div className="space-actions space-mt-2">
                    <Button
                      className="control-button"
                      isDisabled={activeExtraInv?.loading === true}
                      onPress={loadMoreInvocations}
                      data-testid="hierarchy-inspector-btn-chargement-des-executions"
                    >
                      {activeExtraInv?.loading === true
                        ? t("ui.components.HierarchyInspector.chargement_des_executions_084bc1")
                        : t("ui.components.HierarchyInspector.charger_plus_d_executions_636889")}
                    </Button>
                    <span className="space-muted">
                      {allInvocations.length}{" "}
                      {t(
                        "ui.components.HierarchyInspector.affichees_d_autres_execution_6dd713",
                      )}{" "}
                    </span>
                    {onOpenActivity ? (
                      <Button
                        className="control-button"
                        onPress={onOpenActivity}
                        data-testid="hierarchy-inspector-btn-voir-l-historique-complet"
                      >
                        {t(
                          "ui.components.HierarchyInspector.voir_l_historique_complet_f0d0fd",
                        )}{" "}
                      </Button>
                    ) : null}
                  </div>
                ) : null}
                {activeExtraInv?.error ? (
                  <p
                    className="space-muted"
                    role="alert"
                    data-testid="hierarchy-inspector-alert-item-l642"
                  >
                    {activeExtraInv.error}
                  </p>
                ) : null}
              </>
            )}
          </QueryStateView>
          <InlineConfirmDialog
            open={activePendingInterrupt !== null}
            title={t("ui.components.HierarchyInspector.confirmer_l_interruption_de__25592f")}
            description={
              activePendingInterrupt
                ? t("ui.components.HierarchyInspector.une_demande_d_interruption_v_733e13", {
                    p0: activePendingInterrupt.id.slice(0, 8),
                    p1: formatEnumLabel(activePendingInterrupt.state),
                    p2: agent.name,
                  })
                : ""
            }
            confirmLabel={t("ui.components.HierarchyInspector.confirmer_l_interruption_a67901")}
            tone="warning"
            isPending={mutationBlocked}
            testId="hierarchy-interrupt-confirm"
            onConfirm={() => {
              const target = activePendingInterrupt;
              setPendingInterrupt(null);
              if (
                !target ||
                controlsLocked ||
                target.revision === null ||
                !projectId ||
                !isInterruptibleInvocationState(target.state)
              )
                return;
              void command.submit("RequestInterruption", {
                projectId,
                aggregateId: target.id,
                expectedRevision: target.revision,
                payload: {
                  target_kind: "invocation",
                  reason: "Arrêt explicite opérateur",
                },
              });
            }}
            onCancel={() => {
              setPendingInterrupt(null);
            }}
          />
        </section>
      ) : null}

      {agent && terminalsReq ? (
        <section aria-label={t("ui.components.HierarchyInspector.terminaux_lies_f29929")}>
          <h5>{t("ui.components.HierarchyInspector.terminaux_lies_f29929")}</h5>
          <QueryStateView
            reading={terminalsRead}
            emptyCheck={() => terminals.length === 0}
            emptyLabel={t("ui.components.HierarchyInspector.aucun_terminal_lie_a_cet_age_5f46aa")}
            loadingLabel={t("ui.components.HierarchyInspector.chargement_des_terminaux_lie_a99d8e")}
            errorLabel={t("ui.components.HierarchyInspector.terminaux_lies_indisponibles_1a3ec4")}
            onRetry={onRefresh}
            testId="hierarchy-inspector-query-item-l696"
          >
            {() => (
              <>
                <ul className="space-list">
                  {terminals.map((terminal) => (
                    <li key={terminal.id} className="space-list-row">
                      <div>
                        <strong>{terminal.name}</strong>
                        {terminal.ownerAgentId !== agentId ? (
                          <div className="space-muted">
                            {t("ui.components.HierarchyInspector.terminal_de_la_mission_193131")}{" "}
                            {mission?.id === terminal.missionId ? ` ${mission.title}` : ""}
                          </div>
                        ) : null}
                      </div>
                      <span>{formatEnumLabel(terminal.state)}</span>
                      {onOpenTerminal ? (
                        <Button
                          className="control-button"
                          onPress={() => {
                            onOpenTerminal(terminal.id);
                          }}
                          data-testid="hierarchy-inspector-btn-ouvrir-ce-terminal"
                        >
                          {t("ui.components.HierarchyInspector.ouvrir_ce_terminal_9576db")}{" "}
                        </Button>
                      ) : null}
                    </li>
                  ))}
                </ul>
                {terminalsNextCursor ? (
                  <div className="space-actions space-mt-2">
                    <Button
                      className="control-button"
                      isDisabled={activeExtraTerm?.loading === true}
                      onPress={loadMoreTerminals}
                      data-testid="hierarchy-inspector-btn-charger-plus-de-terminaux"
                    >
                      {activeExtraTerm?.loading === true
                        ? "Chargement des terminaux…"
                        : t("ui.components.HierarchyInspector.charger_plus_de_terminaux_899b50")}
                    </Button>
                    <span className="space-muted">
                      {terminals.length}{" "}
                      {t(
                        "ui.components.HierarchyInspector.affiches_d_autres_terminaux__1a10b0",
                      )}{" "}
                    </span>
                  </div>
                ) : null}
                {activeExtraTerm?.error ? (
                  <p
                    className="space-muted"
                    role="alert"
                    data-testid="hierarchy-inspector-alert-item-l752"
                  >
                    {activeExtraTerm.error}
                  </p>
                ) : null}
                {onOpenActivity && !onOpenTerminal ? (
                  <Button
                    className="control-button"
                    onPress={onOpenActivity}
                    data-testid="hierarchy-inspector-btn-ouvrir-les-terminaux"
                  >
                    {t("ui.components.CommandPalette.ouvrir_les_terminaux_fa66e1")}{" "}
                  </Button>
                ) : null}
              </>
            )}
          </QueryStateView>
        </section>
      ) : null}

      {!event && relatedEvents.length > 0 ? (
        <section aria-label={t("ui.components.HierarchyInspector.activite_liee_96839c")}>
          <h5>{t("ui.components.HierarchyInspector.activite_liee_96839c")}</h5>
          <ul className="hierarchy-related">
            {relatedEvents.map((item) => (
              <li key={item.envelope.event_id}>
                <button
                  type="button"
                  className="control-button"
                  onClick={() => {
                    onSelectEvent(item);
                  }}
                  data-testid="hierarchy-inspector-btn-item-l773"
                >
                  {eventLabel(item)}
                </button>
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      {agent ? (
        <TechnicalDetails
          title={t("ui.components.HierarchyInspector.details_techniques_de_l_agen_7918af")}
          entries={[
            { label: "Identifiant", value: agent.node.id, copyable: true },
            {
              label: "Révision",
              value: revision ?? agent.revision ?? "Non renseignée",
              mono: false,
            },
            { label: "Session", value: sessionId ?? "Non renseignée" },
            { label: "Version du rôle publié", value: roleVersionId },
            { label: "Parent", value: agent.node.parentId },
            ...(agent.node.blockedReason
              ? [{ label: "Motif technique du blocage", value: agent.node.blockedReason }]
              : []),
          ]}
        />
      ) : null}

      <div className="space-actions">
        {actionMission ? (
          <>
            {availableMissionOps.map((operation) => (
              <Button
                className="control-button"
                key={operation}
                isDisabled={controlsLocked}
                onPress={() => {
                  if (controlsLocked) return;
                  void command.submit(operation, {
                    projectId: actionMission.projectId,
                    aggregateId: actionMission.id,
                    expectedRevision: actionMission.revision,
                    payload: {
                      reason:
                        operation === "PauseMission"
                          ? "Pause demandée depuis le graphe"
                          : "Reprise demandée depuis le graphe",
                    },
                  });
                }}
                data-testid="hierarchy-inspector-btn-reprendre-la-mission"
              >
                {operation === "PauseMission"
                  ? "Mettre la mission en pause"
                  : t("ui.components.HierarchyInspector.reprendre_la_mission_ed13f3")}
              </Button>
            ))}
            {onOpenDecision ? (
              <Button
                className="control-button"
                onPress={onOpenDecision}
                data-testid="hierarchy-inspector-btn-examiner-les-decisions"
              >
                {t("ui.components.HierarchyInspector.examiner_les_decisions_297b91")}{" "}
              </Button>
            ) : null}
          </>
        ) : null}
      </div>
      {missionNotice ? <p className="space-muted">{missionNotice}</p> : null}
      {controlsLocked ? (
        <p className="space-muted">
          {isReadOnly
            ? t("ui.components.HierarchyInspector.session_en_lecture_seule_les_50f108")
            : mutationBlocked
              ? t("ui.components.HierarchyInspector.commandes_de_pilotage_tempor_b1ea7b")
              : t("ui.components.HierarchyInspector.actualisation_de_la_hierarch_f99822")}
        </p>
      ) : null}
      {agentId && projectId ? (
        <AgentReassignmentForm
          transport={transport}
          projectId={projectId}
          agentId={agentId}
          revision={revision}
          attempt={attempt}
          disabled={controlsLocked}
          readOnly={isReadOnly}
          command={command}
          refresh={onRefresh}
        />
      ) : null}
      {agentId ? (
        <AgentGovernanceActions
          key={agentId}
          agentId={agentId}
          agentName={agent?.name ?? null}
          governance={detail?.governance ?? null}
          globalGovernance={detail?.globalGovernance ?? null}
          command={command}
          fresh={freshAgents && agentRead.state === "ready"}
          readOnly={isReadOnly}
        />
      ) : null}
      {feedback}
    </aside>
  );
}
