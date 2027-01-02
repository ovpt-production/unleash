// SPDX-License-Identifier: Apache-2.0

import { useCallback, useMemo, useRef, useState } from "react";
import { Button } from "react-aria-components";
import { SmartField } from "../components/SmartField";
import {
  HIERARCHY_LEVELS,
  LEVEL_ROLE,
  decodeHierarchyAgentPage,
  type HierarchyAgent,
  type MissionRow,
} from "../components/hierarchyData";
import type { AgentNode, GuiQueryInput, TransportAdapter } from "../ipc/types";
import { useRuntimeContext } from "../ipc/runtimeContext";
import { useIpcRead } from "../ipc/useIpcRead";
import { newUuid } from "../ipc/uuid";
import {
  asRecord,
  decodeRecordList,
  formatEnumLabel,
  isConfinedEnterpriseSession,
  readOptionalString,
  readOptionalNumber,
  type useSpaceCommand,
} from "./shared";
import { isOrchestrationCommandLocked } from "./useOrchestrationCommand";
import { t, useI18n } from "../i18n";
import { UiSelect } from "../components/ui/UiSelect";
import { UiCheckbox } from "../components/ui/UiCheckbox";

type RoleOption = {
  value: string;
  label: string;
  description: string;
  keywords: string[];
};

type RolePage = {
  items: RoleOption[];
  nextCursor: string | null;
};

type ScopeOption = {
  value: string;
  label: string;
  description: string;
  keywords: string[];
  revision: number | null;
};

type ReferencesPage = {
  scopes: ScopeOption[];
  observedOwner: string | null;
  nextCursor: string | null;
};

const TERMINAL_MISSION_STATES = new Set(["succeeded", "failed", "cancelled"]);

export type AgentDelegationDraft = {
  readonly level: AgentNode["level"];
  readonly bootstrap: boolean;
  readonly parent: string;
  readonly owner: string;
  readonly role: string;
  readonly objective: string;
  readonly scope: string;
};

function decodeRolesPage(value: unknown): RolePage {
  const items = decodeRecordList(value, ["items"]).flatMap((row) => {
    const id = readOptionalString(row, "version_id");
    const name = readOptionalString(row, "id");
    return row.status === "published" && id && name
      ? [
          {
            value: id,
            label: name,
            description: t("ui.spaces.AgentDelegationForm.version_p0_26dd26", {
              p0: String(row.version),
            }),
            keywords: [id],
          },
        ]
      : [];
  });
  return {
    items,
    nextCursor: Array.isArray(value) ? null : readOptionalString(asRecord(value), "next_cursor"),
  };
}

function mergeScopeOption(existing: ScopeOption | undefined, candidate: ScopeOption): ScopeOption {
  if (!existing) {
    return candidate;
  }
  const candidateRevision = candidate.revision;
  const existingRevision = existing.revision;
  const candidateWins =
    candidateRevision !== null &&
    (existingRevision === null || candidateRevision > existingRevision);
  return candidateWins ? candidate : existing;
}

function decodeReferencesPage(value: unknown): ReferencesPage {
  const events = decodeRecordList(value, ["items"]);
  const scopes = new Map<string, ScopeOption>();
  let observedOwner: string | null = null;
  for (const event of events) {
    const payload = asRecord(event.payload);
    observedOwner ??= readOptionalString(payload, "owner_agent_id");
    const scope = readOptionalString(payload, "scope_ref");
    if (scope) {
      const revision = readOptionalNumber(payload, "scope_revision");
      const scopeHint =
        readOptionalString(payload, "scope_label") ??
        readOptionalString(payload, "title") ??
        readOptionalString(payload, "objective") ??
        readOptionalString(payload, "scope_kind");
      const shortRef = scope.length > 24 ? `${scope.slice(0, 12)}…${scope.slice(-6)}` : scope;
      const label = scopeHint
        ? `${scopeHint} (${shortRef})`
        : t("ui.spaces.AgentDelegationForm.perimetre_p0_cdbce8", { p0: shortRef });
      const description = [
        revision !== null ? `Révision ${String(revision)}` : null,
        `Réf. ${scope}`,
      ]
        .filter((part): part is string => part !== null)
        .join(" · ");
      const candidate: ScopeOption = {
        value: scope,
        label,
        description,
        keywords: [scope, ...(scopeHint ? [scopeHint] : [])],
        revision,
      };
      scopes.set(scope, mergeScopeOption(scopes.get(scope), candidate));
    }
  }
  return {
    scopes: [...scopes.values()],
    observedOwner,
    nextCursor: Array.isArray(value) ? null : readOptionalString(asRecord(value), "next_cursor"),
  };
}

export function AgentDelegationForm({
  transport,
  projectId,
  mission,
  command,
  attempt,
  initialLevel,
  draft,
  onDraftChange,
}: {
  transport: TransportAdapter;
  projectId: string;
  mission: MissionRow | null;
  command: ReturnType<typeof useSpaceCommand>;
  attempt: number;
  initialLevel: AgentNode["level"];
  draft?: AgentDelegationDraft | undefined;
  onDraftChange?: ((next: AgentDelegationDraft) => void) | undefined;
}) {
  const { t } = useI18n();
  const runtime = useRuntimeContext();
  const confinedEnterprise = isConfinedEnterpriseSession(runtime);
  // AUI-5209 : une demande explicite de niveau (`initialLevel`) prévaut toujours sur un brouillon d’un autre niveau.
  const matchingDraft = draft && draft.level === initialLevel ? draft : undefined;
  const [level, setLevel] = useState<AgentNode["level"]>(initialLevel);
  const [bootstrap, setBootstrap] = useState(
    matchingDraft ? matchingDraft.bootstrap : initialLevel === "N+2",
  );
  const [parent, setParent] = useState(matchingDraft?.parent ?? "");
  const [owner, setOwner] = useState(matchingDraft?.owner ?? "");
  const [role, setRole] = useState(matchingDraft?.role ?? "");
  const [objective, setObjective] = useState(matchingDraft?.objective ?? "");
  const [scope, setScope] = useState(matchingDraft?.scope ?? "");
  const updateDraft = useCallback(
    (patch: Partial<AgentDelegationDraft>) => {
      const next: AgentDelegationDraft = {
        level: patch.level ?? level,
        bootstrap: patch.bootstrap ?? bootstrap,
        parent: patch.parent ?? parent,
        owner: patch.owner ?? owner,
        role: patch.role ?? role,
        objective: patch.objective ?? objective,
        scope: patch.scope ?? scope,
      };
      if (patch.level !== undefined) setLevel(patch.level);
      if (patch.bootstrap !== undefined) setBootstrap(patch.bootstrap);
      if (patch.parent !== undefined) setParent(patch.parent);
      if (patch.owner !== undefined) setOwner(patch.owner);
      if (patch.role !== undefined) setRole(patch.role);
      if (patch.objective !== undefined) setObjective(patch.objective);
      if (patch.scope !== undefined) setScope(patch.scope);
      onDraftChange?.(next);
    },
    [bootstrap, level, objective, onDraftChange, owner, parent, role, scope],
  );
  const [localRetry, setLocalRetry] = useState(0);
  const effectiveAttempt = attempt + localRetry;
  const missionId = mission?.id ?? null;
  const pageScopeKey = `${projectId}:${missionId ?? "none"}:${String(effectiveAttempt)}`;
  const currentScopeKeyRef = useRef(pageScopeKey);
  currentScopeKeyRef.current = pageScopeKey;

  const [extraAgents, setExtraAgents] = useState<{
    key: string;
    items: HierarchyAgent[];
    nextCursor: string | null | undefined;
    loading: boolean;
    error: string | null;
  }>({ key: "", items: [], nextCursor: undefined, loading: false, error: null });
  const [extraRoles, setExtraRoles] = useState<{
    key: string;
    items: RoleOption[];
    nextCursor: string | null | undefined;
    loading: boolean;
    error: string | null;
  }>({ key: "", items: [], nextCursor: undefined, loading: false, error: null });
  const [extraRefs, setExtraRefs] = useState<{
    key: string;
    scopes: ScopeOption[];
    observedOwner: string | null;
    nextCursor: string | null | undefined;
    loading: boolean;
    error: string | null;
  }>({
    key: "",
    scopes: [],
    observedOwner: null,
    nextCursor: undefined,
    loading: false,
    error: null,
  });

  const global = useMemo<GuiQueryInput>(
    () => ({ project_id: null, payload: { page_size: 100 } }),
    [],
  );
  const roleRequest = useMemo<GuiQueryInput>(
    () => ({ project_id: projectId, payload: { query: "", status: "published", page_size: 100 } }),
    [projectId],
  );
  const eventRequest = useMemo<GuiQueryInput | null>(
    () =>
      missionId
        ? { project_id: projectId, payload: { aggregate_id: missionId, page_size: 100 } }
        : null,
    [projectId, missionId],
  );
  const agentsRead = useIpcRead(
    transport,
    "ListAgents",
    global,
    decodeHierarchyAgentPage,
    effectiveAttempt,
  );
  const rolesRead = useIpcRead(
    transport,
    "SearchRoles",
    roleRequest,
    decodeRolesPage,
    effectiveAttempt,
  );
  const referencesRead = useIpcRead(
    transport,
    "SearchEvents",
    eventRequest,
    decodeReferencesPage,
    effectiveAttempt,
  );

  const activeExtraAgents = extraAgents.key === pageScopeKey ? extraAgents : null;
  const activeExtraRoles = extraRoles.key === pageScopeKey ? extraRoles : null;
  const activeExtraRefs = extraRefs.key === pageScopeKey ? extraRefs : null;

  const agentsNextCursor =
    activeExtraAgents && activeExtraAgents.nextCursor !== undefined
      ? activeExtraAgents.nextCursor
      : agentsRead.state === "ready"
        ? agentsRead.data.nextCursor
        : null;
  const rolesNextCursor =
    activeExtraRoles && activeExtraRoles.nextCursor !== undefined
      ? activeExtraRoles.nextCursor
      : rolesRead.state === "ready"
        ? rolesRead.data.nextCursor
        : null;
  const refsNextCursor =
    activeExtraRefs && activeExtraRefs.nextCursor !== undefined
      ? activeExtraRefs.nextCursor
      : referencesRead.state === "ready"
        ? referencesRead.data.nextCursor
        : null;

  const loadMoreAgents = useCallback(() => {
    if (!agentsNextCursor || activeExtraAgents?.loading) return;
    const cursorToFetch = agentsNextCursor;
    const requestScopeKey = pageScopeKey;
    setExtraAgents((prev) => ({
      key: requestScopeKey,
      items: prev.key === requestScopeKey ? prev.items : [],
      nextCursor: prev.key === requestScopeKey ? prev.nextCursor : cursorToFetch,
      loading: true,
      error: null,
    }));
    void transport
      .executeQuery("ListAgents", {
        project_id: null,
        payload: { page_size: 100, opaque_cursor: cursorToFetch },
      })
      .then(
        ({ result }) => {
          if (currentScopeKeyRef.current !== requestScopeKey) return;
          const decoded = decodeHierarchyAgentPage(result);
          setExtraAgents((prev) => {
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
          setExtraAgents((prev) => {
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
  }, [activeExtraAgents?.loading, agentsNextCursor, pageScopeKey, transport, t]);

  const loadMoreRoles = useCallback(() => {
    if (!rolesNextCursor || activeExtraRoles?.loading) return;
    const cursorToFetch = rolesNextCursor;
    const requestScopeKey = pageScopeKey;
    setExtraRoles((prev) => ({
      key: requestScopeKey,
      items: prev.key === requestScopeKey ? prev.items : [],
      nextCursor: prev.key === requestScopeKey ? prev.nextCursor : cursorToFetch,
      loading: true,
      error: null,
    }));
    void transport
      .executeQuery("SearchRoles", {
        project_id: projectId,
        payload: { query: "", status: "published", page_size: 100, opaque_cursor: cursorToFetch },
      })
      .then(
        ({ result }) => {
          if (currentScopeKeyRef.current !== requestScopeKey) return;
          const decoded = decodeRolesPage(result);
          setExtraRoles((prev) => {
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
          setExtraRoles((prev) => {
            if (currentScopeKeyRef.current !== requestScopeKey) return prev;
            return {
              key: requestScopeKey,
              items: prev.key === requestScopeKey ? prev.items : [],
              nextCursor: cursorToFetch,
              loading: false,
              error: t("ui.spaces.AgentDelegationForm.impossible_de_charger_les_ro_a4717c"),
            };
          });
        },
      );
  }, [activeExtraRoles?.loading, pageScopeKey, projectId, rolesNextCursor, transport, t]);

  const loadMoreScopes = useCallback(() => {
    if (!missionId || !refsNextCursor || activeExtraRefs?.loading) return;
    const cursorToFetch = refsNextCursor;
    const requestScopeKey = pageScopeKey;
    setExtraRefs((prev) => ({
      key: requestScopeKey,
      scopes: prev.key === requestScopeKey ? prev.scopes : [],
      observedOwner: prev.key === requestScopeKey ? prev.observedOwner : null,
      nextCursor: prev.key === requestScopeKey ? prev.nextCursor : cursorToFetch,
      loading: true,
      error: null,
    }));
    void transport
      .executeQuery("SearchEvents", {
        project_id: projectId,
        payload: { aggregate_id: missionId, page_size: 100, opaque_cursor: cursorToFetch },
      })
      .then(
        ({ result }) => {
          if (currentScopeKeyRef.current !== requestScopeKey) return;
          const decoded = decodeReferencesPage(result);
          setExtraRefs((prev) => {
            if (currentScopeKeyRef.current !== requestScopeKey) return prev;
            return {
              key: requestScopeKey,
              scopes: [...(prev.key === requestScopeKey ? prev.scopes : []), ...decoded.scopes],
              observedOwner:
                (prev.key === requestScopeKey ? prev.observedOwner : null) ?? decoded.observedOwner,
              nextCursor: decoded.nextCursor,
              loading: false,
              error: null,
            };
          });
        },
        () => {
          if (currentScopeKeyRef.current !== requestScopeKey) return;
          setExtraRefs((prev) => {
            if (currentScopeKeyRef.current !== requestScopeKey) return prev;
            return {
              key: requestScopeKey,
              scopes: prev.key === requestScopeKey ? prev.scopes : [],
              observedOwner: prev.key === requestScopeKey ? prev.observedOwner : null,
              nextCursor: cursorToFetch,
              loading: false,
              error: t("ui.spaces.AgentDelegationForm.impossible_de_charger_les_pe_0df173"),
            };
          });
        },
      );
  }, [activeExtraRefs?.loading, missionId, pageScopeKey, projectId, refsNextCursor, transport, t]);

  const agents = useMemo(() => {
    const first = agentsRead.state === "ready" ? agentsRead.data.items : [];
    const extra = activeExtraAgents?.items ?? [];
    const seen = new Set<string>();
    const out: HierarchyAgent[] = [];
    for (const item of [...first, ...extra]) {
      if (seen.has(item.node.id)) continue;
      seen.add(item.node.id);
      out.push(item);
    }
    return out;
  }, [activeExtraAgents?.items, agentsRead]);

  const agentOptions = agents.map(({ node, name, projectId: itemProjectId }) => {
    const projectContext =
      itemProjectId === projectId
        ? "Ce projet"
        : itemProjectId
          ? `Autre projet (${itemProjectId.slice(0, 8)})`
          : t("ui.spaces.AgentDelegationForm.portee_globale_5a40c5");
    return {
      value: node.id,
      label: name,
      description: `${node.level} · ${LEVEL_ROLE[node.level]} · ${projectContext}`,
      keywords: [node.id, projectContext],
    };
  });

  const roles = useMemo(() => {
    const first = rolesRead.state === "ready" ? rolesRead.data.items : [];
    const extra = activeExtraRoles?.items ?? [];
    const seen = new Set<string>();
    const out: RoleOption[] = [];
    for (const item of [...first, ...extra]) {
      if (seen.has(item.value)) continue;
      seen.add(item.value);
      out.push(item);
    }
    return out;
  }, [activeExtraRoles?.items, rolesRead]);

  const scopes = useMemo(() => {
    const first = referencesRead.state === "ready" ? referencesRead.data.scopes : [];
    const extra = activeExtraRefs?.scopes ?? [];
    const byValue = new Map<string, ScopeOption>();
    for (const item of [...first, ...extra]) {
      byValue.set(item.value, mergeScopeOption(byValue.get(item.value), item));
    }
    return [...byValue.values()];
  }, [activeExtraRefs?.scopes, referencesRead]);

  const observedOwner =
    (referencesRead.state === "ready" ? referencesRead.data.observedOwner : null) ??
    activeExtraRefs?.observedOwner ??
    null;

  const effectiveScope = scope || scopes[0]?.value || "";
  const scopeRevision = scopes.find((item) => item.value === effectiveScope)?.revision;

  const inferredOwner = useMemo(() => {
    if (!parent) return "";
    const byId = new Map(agents.map((item) => [item.node.id, item]));
    let cursor = byId.get(parent);
    for (let hop = 0; cursor && hop < 16; hop += 1) {
      if (cursor.node.level === "N+2") return cursor.node.id;
      cursor = cursor.node.parentId ? byId.get(cursor.node.parentId) : undefined;
    }
    const projectStrategists = agents.filter(
      (item) => item.projectId === projectId && item.node.level === "N+2",
    );
    return projectStrategists.length === 1 ? (projectStrategists[0]?.node.id ?? "") : "";
  }, [agents, parent, projectId]);

  const effectiveOwner =
    owner || mission?.ownerAgentId || mission?.leaderAgentId || observedOwner || inferredOwner;

  const isMissionTerminal = mission ? TERMINAL_MISSION_STATES.has(mission.state) : false;
  const delegableMission = mission && !isMissionTerminal ? mission : null;

  const validPublishedRole = Boolean(
    role && rolesRead.state === "ready" && roles.some((item) => item.value === role),
  );
  const complete = Boolean(
    validPublishedRole &&
    objective.trim() &&
    (bootstrap || (delegableMission && parent && effectiveOwner && effectiveScope)),
  );
  const missingFields = [
    !validPublishedRole ? t("ui.spaces.AgentDelegationForm.un_role_publie_f15032") : null,
    !objective.trim() ? t("ui.spaces.AgentDelegationForm.le_resultat_attendu_334fab") : null,
    !bootstrap && !mission
      ? t("ui.spaces.AgentDelegationForm.une_mission_non_terminee_6dd3bd")
      : !bootstrap && isMissionTerminal && mission
        ? t("ui.spaces.AgentDelegationForm.une_mission_non_terminee_la__1cc32a", {
            p0: formatEnumLabel(mission.state),
          })
        : null,
    !bootstrap && !parent
      ? t("ui.spaces.AgentDelegationForm.l_agent_de_rattachement_ddc002")
      : null,
    !bootstrap && !effectiveOwner ? "le responsable de mission" : null,
    !bootstrap && !effectiveScope
      ? t("ui.spaces.AgentDelegationForm.le_perimetre_autorise_4e0002")
      : null,
  ].filter((item): item is string => item !== null);
  const locked = isOrchestrationCommandLocked(command.state);
  const retrySources = () => {
    setLocalRetry((n) => n + 1);
  };

  return (
    <form
      className="space-subcard space-form-stack"
      aria-label={t("ui.spaces.AgentDelegationForm.deleguer_une_mission_a_un_ag_6a58db")}
      onSubmit={(event) => {
        event.preventDefault();
        if (!complete || locked) return;
        void command.submit("CreateAgent", {
          projectId,
          aggregateId: newUuid(),
          expectedRevision: 0,
          payload: bootstrap
            ? {
                mode: "bootstrap_project_leader",
                level: "N+2",
                role_binding_ref: role,
                objective: objective.trim(),
              }
            : {
                mode: "operator_delegation",
                level,
                organization_parent_id: parent,
                owner_agent_id: effectiveOwner,
                mission_id: delegableMission?.id,
                mission_revision: delegableMission?.revision,
                role_binding_ref: role,
                objective: objective.trim(),
                scope_ref: effectiveScope,
                ...(scopeRevision !== undefined && scopeRevision !== null
                  ? { scope_revision: scopeRevision }
                  : {}),
              },
        });
      }}
      data-testid="agent-delegation-form-form-impossible-de-charger-le-cat"
    >
      <h3>
        {bootstrap
          ? t("ui.spaces.AgentDelegationForm.organiser_ce_projet")
          : t("ui.spaces.AgentDelegationForm.deleguer_une_mission_b26ee5")}
      </h3>
      {rolesRead.state === "error" ||
      (!bootstrap && (agentsRead.state === "error" || referencesRead.state === "error")) ? (
        <div
          className="space-error-box"
          role="alert"
          data-testid="agent-delegation-form-alert-item-l577"
        >
          <span>
            {rolesRead.state === "error"
              ? t("ui.spaces.AgentDelegationForm.impossible_de_charger_le_cat_a0840c")
              : agentsRead.state === "error"
                ? t("ui.spaces.AgentDelegationForm.impossible_de_charger_les_ag_de3675")
                : t("ui.spaces.AgentDelegationForm.impossible_de_charger_les_pe_1edb05")}
          </span>
          <Button
            className="control-button"
            onPress={retrySources}
            data-testid="agent-delegation-form-btn-reessayer-le-chargement"
          >
            {t("ui.spaces.AgentCreationForm.reessayer_le_chargement_c7cdd2")}{" "}
          </Button>
        </div>
      ) : null}
      <div className="space-form-grid">
        <label className="space-field">
          <span>{t("ui.spaces.AgentDelegationForm.niveau_de_responsabilite_2df061")}</span>
          <UiSelect
            className="control-select"
            value={level}
            onChange={(event) => {
              const nextLevel = event.currentTarget.value as AgentNode["level"];
              updateDraft({ level: nextLevel, bootstrap: nextLevel === "N+2" });
            }}
            data-testid="agent-delegation-form-select-item-l593"
          >
            {HIERARCHY_LEVELS.map((item) => (
              <option key={item} value={item}>
                {item} · {LEVEL_ROLE[item]}
              </option>
            ))}
          </UiSelect>
        </label>
        {!bootstrap ? (
          <SmartField
            label={t("ui.spaces.AgentDelegationForm.agent_de_rattachement_1bd67f")}
            value={parent}
            required
            loading={agentsRead.state === "loading" || activeExtraAgents?.loading === true}
            options={agentOptions}
            onValueChange={(value) => {
              updateDraft({ parent: value });
            }}
            emptyMessage={
              agentsRead.state === "error"
                ? t("ui.spaces.AgentDelegationForm.liste_des_agents_indisponibl_6a3fc4")
                : t("ui.spaces.AgentDelegationForm.aucun_agent_disponible_dans__327972")
            }
            {...(agentsRead.state === "error"
              ? { emptyAction: { label: t("errorBoundary.retry"), onPress: retrySources } }
              : {})}
            testId="agent-delegation-form-field-agent-de-rattachement"
          />
        ) : null}
        {!bootstrap ? (
          <SmartField
            label={t("ui.spaces.AgentDelegationForm.responsable_de_mission_5b70b5")}
            value={effectiveOwner}
            required
            loading={agentsRead.state === "loading" || activeExtraAgents?.loading === true}
            options={agentOptions}
            onValueChange={(value) => {
              updateDraft({ owner: value });
            }}
            emptyMessage={
              agentsRead.state === "error"
                ? t("ui.spaces.AgentDelegationForm.liste_des_responsables_indis_2e0945")
                : t("ui.spaces.AgentDelegationForm.aucun_responsable_disponible_c82d89")
            }
            {...(agentsRead.state === "error"
              ? { emptyAction: { label: t("errorBoundary.retry"), onPress: retrySources } }
              : {})}
            testId="agent-delegation-form-field-responsable-de-mission"
          />
        ) : null}
        <SmartField
          label={t("ui.components.HierarchyDiagram.role_publie_8bb2bc")}
          value={role}
          required
          loading={rolesRead.state === "loading" || activeExtraRoles?.loading === true}
          options={roles}
          onValueChange={(value) => {
            updateDraft({ role: value });
          }}
          emptyMessage={
            rolesRead.state === "error"
              ? t("ui.spaces.AgentDelegationForm.catalogue_des_roles_indispon_99906c")
              : confinedEnterprise
                ? t("ui.spaces.AgentDelegationForm.selectionnez_un_role_synchro_681a62")
                : t("ui.spaces.AgentDelegationForm.publiez_un_role_dans_l_ateli_905d5e")
          }
          {...(rolesRead.state === "error"
            ? { emptyAction: { label: t("errorBoundary.retry"), onPress: retrySources } }
            : {})}
          testId="agent-delegation-form-field-role-publie"
        />
      </div>
      {(!bootstrap && agentsNextCursor) || rolesNextCursor ? (
        <div className="space-actions">
          {!bootstrap && agentsNextCursor ? (
            <Button
              className="control-button"
              isDisabled={activeExtraAgents?.loading === true}
              onPress={loadMoreAgents}
              data-testid="agent-delegation-form-btn-charger-plus-d-agents"
            >
              {activeExtraAgents?.loading === true
                ? "Chargement des agents…"
                : t("ui.spaces.AgentDelegationForm.charger_plus_d_agents_40ddae")}
            </Button>
          ) : null}
          {rolesNextCursor ? (
            <Button
              className="control-button"
              isDisabled={activeExtraRoles?.loading === true}
              onPress={loadMoreRoles}
              data-testid="agent-delegation-form-btn-chargement-des-roles"
            >
              {activeExtraRoles?.loading === true
                ? t("ui.spaces.AgentDelegationForm.chargement_des_roles_a26c21")
                : t("ui.spaces.AgentDelegationForm.charger_plus_de_roles_c2f473")}
            </Button>
          ) : null}
          <span className="space-muted">
            {t("ui.spaces.AgentDelegationForm.resultats_partiels_d_autres__6b1f5a")}
          </span>
        </div>
      ) : null}
      {activeExtraAgents?.error ? (
        <p className="space-muted" role="alert" data-testid="agent-delegation-form-alert-item-l699">
          {activeExtraAgents.error}
        </p>
      ) : null}
      {activeExtraRoles?.error ? (
        <p className="space-muted" role="alert" data-testid="agent-delegation-form-alert-item-l704">
          {activeExtraRoles.error}
        </p>
      ) : null}
      {level === "N+2" ? (
        <label className="space-field">
          <span>
            <UiCheckbox
              checked={bootstrap}
              onChange={(event) => {
                updateDraft({ bootstrap: event.currentTarget.checked });
              }}
              data-testid="agent-delegation-form-toggle-creer-le-responsable-du-proj"
            />{" "}
            {t("ui.spaces.AgentDelegationForm.creer_le_responsable_du_proj_667f27")}{" "}
          </span>
        </label>
      ) : null}
      <label className="space-field">
        <span>{t("ui.components.workflows.VisualWorkflowEditor.resultat_attendu_2bee37")}</span>
        <textarea
          className="control-input"
          required
          value={objective}
          onChange={(event) => {
            updateDraft({ objective: event.currentTarget.value });
          }}
          rows={3}
          data-testid="agent-delegation-form-input-item-l724"
        />
      </label>
      {!bootstrap ? (
        <>
          <SmartField
            label={t("ui.spaces.AgentDelegationForm.perimetre_autorise_4d08f8")}
            value={effectiveScope}
            required
            loading={referencesRead.state === "loading" || activeExtraRefs?.loading === true}
            options={scopes}
            onValueChange={(value) => {
              updateDraft({ scope: value });
            }}
            allowCustomValue
            placeholder={t("ui.spaces.AgentDelegationForm.reference_du_perimetre_de_mi_f867f3")}
            emptyMessage={
              referencesRead.state === "error"
                ? t("ui.spaces.AgentDelegationForm.impossible_de_charger_les_pe_1edb05")
                : t("ui.spaces.AgentDelegationForm.aucun_perimetre_enregistre_p_2d521b")
            }
            {...(referencesRead.state === "error"
              ? { emptyAction: { label: t("errorBoundary.retry"), onPress: retrySources } }
              : {})}
            testId="agent-delegation-form-field-perimetre-autorise"
          />
          {refsNextCursor ? (
            <div className="space-actions">
              <Button
                className="control-button"
                isDisabled={activeExtraRefs?.loading === true}
                onPress={loadMoreScopes}
                data-testid="agent-delegation-form-btn-chargement-des-perimetres"
              >
                {activeExtraRefs?.loading === true
                  ? t("ui.spaces.AgentDelegationForm.chargement_des_perimetres_036c5d")
                  : t("ui.spaces.AgentDelegationForm.charger_plus_de_perimetres_b97c77")}
              </Button>
              <span className="space-muted">
                {t("ui.spaces.AgentDelegationForm.d_autres_perimetres_sont_dis_101da7")}
              </span>
            </div>
          ) : null}
          {activeExtraRefs?.error ? (
            <p
              className="space-muted"
              role="alert"
              data-testid="agent-delegation-form-alert-item-l773"
            >
              {activeExtraRefs.error}
            </p>
          ) : null}
        </>
      ) : null}
      <p className="space-muted">
        {bootstrap
          ? t("ui.spaces.AgentDelegationForm.le_service_verifiera_votre_a_b51ba6")
          : t("ui.spaces.AgentDelegationForm.votre_decision_de_delegation_a37d32")}
      </p>
      {missingFields.length > 0 ? (
        <p className="space-muted">
          {t("ui.spaces.AgentDelegationForm.champs_requis_manquants_e5e35d")}{" "}
          {missingFields.join(", ")}.
        </p>
      ) : null}
      <Button
        type="submit"
        className="control-button control-button-primary"
        isDisabled={!complete || locked}
        data-testid="agent-delegation-form-btn-creer-l-agent-de-niveau"
      >
        {t("ui.spaces.AgentDelegationForm.creer_l_agent_de_niveau_1b846d")} {level}
      </Button>
    </form>
  );
}
