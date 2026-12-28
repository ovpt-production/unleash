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
      ? [{ value: id, label: name, description: `Version ${String(row.version)}`, keywords: [id] }]
      : [];
  });
  return {
    items,
    nextCursor: Array.isArray(value) ? null : readOptionalString(asRecord(value), "next_cursor"),
  };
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
      const label = scopeHint ? `${scopeHint} (${shortRef})` : `Périmètre · ${shortRef}`;
      const description = [
        revision !== null ? `Révision ${String(revision)}` : null,
        `Réf. ${scope}`,
      ]
        .filter((part): part is string => part !== null)
        .join(" · ");
      scopes.set(scope, {
        value: scope,
        label,
        description,
        keywords: [scope, ...(scopeHint ? [scopeHint] : [])],
        revision,
      });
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
              error: "Impossible de charger les agents suivants.",
            };
          });
        },
      );
  }, [activeExtraAgents?.loading, agentsNextCursor, pageScopeKey, transport]);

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
              error: "Impossible de charger les rôles suivants.",
            };
          });
        },
      );
  }, [activeExtraRoles?.loading, pageScopeKey, projectId, rolesNextCursor, transport]);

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
              error: "Impossible de charger les périmètres suivants.",
            };
          });
        },
      );
  }, [activeExtraRefs?.loading, missionId, pageScopeKey, projectId, refsNextCursor, transport]);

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
          : "Portée globale";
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
      if (!byValue.has(item.value)) byValue.set(item.value, item);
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

  const complete = Boolean(
    role &&
    objective.trim() &&
    (bootstrap || (delegableMission && parent && effectiveOwner && effectiveScope)),
  );
  const missingFields = [
    !role ? "un rôle publié" : null,
    !objective.trim() ? "le résultat attendu" : null,
    !bootstrap && !mission
      ? "une mission non terminée"
      : !bootstrap && isMissionTerminal && mission
        ? `une mission non terminée (la mission sélectionnée est ${formatEnumLabel(mission.state)})`
        : null,
    !bootstrap && !parent ? "l’agent de rattachement" : null,
    !bootstrap && !effectiveOwner ? "le responsable de mission" : null,
    !bootstrap && !effectiveScope ? "le périmètre autorisé" : null,
  ].filter((item): item is string => item !== null);
  const locked = isOrchestrationCommandLocked(command.state);
  const retrySources = () => {
    setLocalRetry((n) => n + 1);
  };

  return (
    <form
      className="space-subcard space-form-stack"
      aria-label="Déléguer une mission à un agent"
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
    >
      <h3>{bootstrap ? "Organiser ce projet" : "Déléguer une mission"}</h3>
      {rolesRead.state === "error" ||
      (!bootstrap && (agentsRead.state === "error" || referencesRead.state === "error")) ? (
        <div className="space-error-box" role="alert">
          <span>
            {rolesRead.state === "error"
              ? "Impossible de charger le catalogue des rôles publiés."
              : agentsRead.state === "error"
                ? "Impossible de charger les agents disponibles."
                : "Impossible de charger les périmètres de la mission."}
          </span>
          <Button className="control-button" onPress={retrySources}>
            Réessayer le chargement
          </Button>
        </div>
      ) : null}
      <div className="space-form-grid">
        <label className="space-field">
          <span>Niveau de responsabilité</span>
          <select
            className="control-select"
            value={level}
            onChange={(event) => {
              const nextLevel = event.currentTarget.value as AgentNode["level"];
              updateDraft({ level: nextLevel, bootstrap: nextLevel === "N+2" });
            }}
          >
            {HIERARCHY_LEVELS.map((item) => (
              <option key={item} value={item}>
                {item} · {LEVEL_ROLE[item]}
              </option>
            ))}
          </select>
        </label>
        {!bootstrap ? (
          <SmartField
            label="Agent de rattachement"
            value={parent}
            required
            loading={agentsRead.state === "loading" || activeExtraAgents?.loading === true}
            options={agentOptions}
            onValueChange={(value) => {
              updateDraft({ parent: value });
            }}
            emptyMessage={
              agentsRead.state === "error"
                ? "Liste des agents indisponible."
                : "Aucun agent disponible dans les périmètres autorisés."
            }
            {...(agentsRead.state === "error"
              ? { emptyAction: { label: "Réessayer", onPress: retrySources } }
              : {})}
          />
        ) : null}
        {!bootstrap ? (
          <SmartField
            label="Responsable de mission"
            value={effectiveOwner}
            required
            loading={agentsRead.state === "loading" || activeExtraAgents?.loading === true}
            options={agentOptions}
            onValueChange={(value) => {
              updateDraft({ owner: value });
            }}
            emptyMessage={
              agentsRead.state === "error"
                ? "Liste des responsables indisponible."
                : "Aucun responsable disponible."
            }
            {...(agentsRead.state === "error"
              ? { emptyAction: { label: "Réessayer", onPress: retrySources } }
              : {})}
          />
        ) : null}
        <SmartField
          label="Rôle publié"
          value={role}
          required
          loading={rolesRead.state === "loading" || activeExtraRoles?.loading === true}
          options={roles}
          onValueChange={(value) => {
            updateDraft({ role: value });
          }}
          emptyMessage={
            rolesRead.state === "error"
              ? "Catalogue des rôles indisponible."
              : confinedEnterprise
                ? "Sélectionnez un rôle synchronisé depuis le catalogue Compétences AIFM."
                : "Publiez un rôle dans l’Atelier Compétences."
          }
          {...(rolesRead.state === "error"
            ? { emptyAction: { label: "Réessayer", onPress: retrySources } }
            : {})}
        />
      </div>
      {(!bootstrap && agentsNextCursor) || rolesNextCursor ? (
        <div className="space-actions">
          {!bootstrap && agentsNextCursor ? (
            <Button
              className="control-button"
              isDisabled={activeExtraAgents?.loading === true}
              onPress={loadMoreAgents}
            >
              {activeExtraAgents?.loading === true
                ? "Chargement des agents…"
                : "Charger plus d’agents"}
            </Button>
          ) : null}
          {rolesNextCursor ? (
            <Button
              className="control-button"
              isDisabled={activeExtraRoles?.loading === true}
              onPress={loadMoreRoles}
            >
              {activeExtraRoles?.loading === true
                ? "Chargement des rôles…"
                : "Charger plus de rôles"}
            </Button>
          ) : null}
          <span className="space-muted">Résultats partiels : d’autres pages sont disponibles.</span>
        </div>
      ) : null}
      {activeExtraAgents?.error ? (
        <p className="space-muted" role="alert">
          {activeExtraAgents.error}
        </p>
      ) : null}
      {activeExtraRoles?.error ? (
        <p className="space-muted" role="alert">
          {activeExtraRoles.error}
        </p>
      ) : null}
      {level === "N+2" ? (
        <label className="space-field">
          <span>
            <input
              type="checkbox"
              checked={bootstrap}
              onChange={(event) => {
                updateDraft({ bootstrap: event.currentTarget.checked });
              }}
            />{" "}
            Créer le responsable du projet
          </span>
        </label>
      ) : null}
      <label className="space-field">
        <span>Résultat attendu</span>
        <textarea
          className="control-input"
          required
          value={objective}
          onChange={(event) => {
            updateDraft({ objective: event.currentTarget.value });
          }}
          rows={3}
        />
      </label>
      {!bootstrap ? (
        <>
          <SmartField
            label="Périmètre autorisé"
            value={effectiveScope}
            required
            loading={referencesRead.state === "loading" || activeExtraRefs?.loading === true}
            options={scopes}
            onValueChange={(value) => {
              updateDraft({ scope: value });
            }}
            allowCustomValue
            placeholder="Référence du périmètre de mission"
            emptyMessage={
              referencesRead.state === "error"
                ? "Impossible de charger les périmètres de la mission."
                : "Aucun périmètre enregistré pour cette mission."
            }
            {...(referencesRead.state === "error"
              ? { emptyAction: { label: "Réessayer", onPress: retrySources } }
              : {})}
          />
          {refsNextCursor ? (
            <div className="space-actions">
              <Button
                className="control-button"
                isDisabled={activeExtraRefs?.loading === true}
                onPress={loadMoreScopes}
              >
                {activeExtraRefs?.loading === true
                  ? "Chargement des périmètres…"
                  : "Charger plus de périmètres"}
              </Button>
              <span className="space-muted">D’autres périmètres sont disponibles.</span>
            </div>
          ) : null}
          {activeExtraRefs?.error ? (
            <p className="space-muted" role="alert">
              {activeExtraRefs.error}
            </p>
          ) : null}
        </>
      ) : null}
      <p className="space-muted">
        {bootstrap
          ? "Le service vérifiera votre autorisation et le rôle publié avant de créer le responsable du projet."
          : "Votre décision de délégation sera enregistrée lors de la validation. Le service vérifiera le rattachement, le rôle publié et le périmètre avant de créer l’agent."}
      </p>
      {missingFields.length > 0 ? (
        <p className="space-muted">Champs requis manquants : {missingFields.join(", ")}.</p>
      ) : null}
      <Button
        type="submit"
        className="control-button control-button-primary"
        isDisabled={!complete || locked}
      >
        Créer l’agent de niveau {level}
      </Button>
    </form>
  );
}
