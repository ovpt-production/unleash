// SPDX-License-Identifier: Apache-2.0

import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { Button } from "react-aria-components";
import { ExternalLink, MessageSquare, RefreshCw, Sparkles } from "lucide-react";
import { SmartField } from "../components/SmartField";
import { EmptyState } from "../components/ui/EmptyState";
import {
  fetchSyncedSkills,
  formatSyncTimestamp,
  isEnterprisePolicyLocked,
  isK8sManagedWorkspace,
  resolveAifmSkillsUrl,
  syncAifmSkills,
  type SyncedSkillsCatalog,
} from "../ipc/enterpriseCatalog";
import { parseUnleashRoute, pushUnleashRoute } from "../ipc/router";
import { useRuntimeContext } from "../ipc/runtimeContext";
import type { GuiQueryInput, TransportAdapter } from "../ipc/types";
import { useIpcRead } from "../ipc/useIpcRead";
import { newUuid } from "../ipc/uuid";
import { ChatMarkdown } from "./chat/ChatMarkdown";
import { SkillDraftEditor, type ResumedSkillDraftInput } from "./SkillDraftEditor";
import { RegistryPreview } from "./RegistryPreview";
import "./explorationV2.css";
import { CatalogDetails, CatalogHeader, CatalogMeta, CatalogStatus } from "./catalogPresentation";
import {
  CommandFeedbackBox,
  InlineConfirmDialog,
  ParityOperationDrawer,
  QueryStateView,
  asOptionalRecord,
  decodeRecordList,
  isValidUuid,
  readNumber,
  readOptionalString,
  readString,
  readUrlSearchParam,
  useProjectDirectory,
  useSpaceCommand,
  useUrlSearchParamSync,
} from "./shared";

type RegistryEntry = {
  readonly id: string;
  readonly aggregateId: string | null;
  readonly version: number;
  readonly revision: number;
  readonly scopeKind: string;
  readonly namespace: string;
  readonly status: string;
};

type RegistryPage = {
  readonly items: readonly RegistryEntry[];
  readonly nextCursor: string | null;
};

function decodeRegistry(value: unknown, kind: "skill" | "role"): RegistryPage {
  const page = asOptionalRecord(value);
  const items = decodeRecordList(value, [`${kind}s`, "items"]).map((record, index) => {
    const id = readString(
      record,
      `${kind}_id`,
      readString(record, "id", `${kind}-${String(index)}`),
    );
    const aggregateId =
      readOptionalString(record, "draft_id") ?? readOptionalString(record, "version_id") ?? id;
    const namespace = readString(record, "namespace", "global");
    const scopeKind = readString(
      record,
      "scope_kind",
      namespace === "global" ? "global" : "project",
    );
    return {
      id,
      aggregateId: isValidUuid(aggregateId) ? aggregateId : null,
      version: readNumber(record, "version", 1),
      revision: readNumber(record, "revision", 1),
      scopeKind,
      namespace,
      status: readString(record, "status", "draft"),
    };
  });
  return {
    items,
    nextCursor: page ? readOptionalString(page, "next_cursor") : null,
  };
}

const decodeSkills = (value: unknown) => decodeRegistry(value, "skill");
const decodeRoles = (value: unknown) => decodeRegistry(value, "role");
const publicationLabels: Readonly<Record<string, string>> = {
  draft: "Brouillon",
  validated: "Brouillon validé",
  published: "Publié",
  deprecated: "Déprécié",
  revoked: "Révoqué",
};
const roleSuggestions = [
  { value: "role.verifier", label: "Vérificateur" },
  { value: "role.documenter", label: "Documentaliste" },
];
const roleLevelOptions = [
  { value: "N", label: "N · Exécution" },
  { value: "N+1", label: "N+1 · Pilotage" },
  { value: "N+2", label: "N+2 · Stratégie" },
];

function buildCanonicalRoleDocument(
  roleId: string,
  level: string,
  skillId: string,
  projectId: string | null,
  selected?: RegistryEntry,
): string {
  const scope = projectId
    ? { kind: "project", owner_id: projectId }
    : { kind: "global", owner_id: "global" };
  const entrySkill = {
    id: skillId || "skill.default",
    version: selected?.version ?? 1,
    scope: selected
      ? {
          kind: selected.scopeKind,
          owner_id: selected.scopeKind === "global" ? null : selected.namespace,
        }
      : scope,
  };
  return JSON.stringify({
    schema_version: "unleash.role.v1",
    role_id: roleId,
    version: 1,
    scope,
    level,
    entry_skill: entrySkill,
    skills: [entrySkill],
    contracts: [{ id: "contract.default", version: 1, scope }],
    requested_capabilities: [],
  });
}

function scopeLabel(namespace: string, projectId: string | null, projectName: string | null) {
  if (namespace === "global") return "Tous les projets";
  if (namespace === projectId || namespace === "project") return projectName ?? "Projet actif";
  return "Portée dédiée";
}

function entryKey(entry: RegistryEntry): string {
  return entry.aggregateId ?? `${entry.namespace}:${entry.id}@${String(entry.version)}`;
}

function skillRefKey(entry: RegistryEntry): string {
  return `skill:${entry.scopeKind}:${entry.namespace}:${entry.id}@${String(entry.version)}`;
}

function normalizeSkillSearch(value: string): string {
  return value
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();
}

function readInitialSkillRouteId(): string | null {
  if (typeof window === "undefined") return null;
  const parsed = parseUnleashRoute();
  return parsed.destination === "skills" ? parsed.itemId : null;
}

function readInitialResumedDraft(): ResumedSkillDraftInput | null {
  const raw = readUrlSearchParam("draft");
  if (!raw || !isValidUuid(raw)) return null;
  return { id: raw, nonce: 1 };
}

function readInitialReceiptId(): string | null {
  const raw = readUrlSearchParam("receipt");
  return raw && isValidUuid(raw) ? raw : null;
}

export function StudioSpace({
  transport,
  projectId,
  onUseInChat,
}: {
  transport: TransportAdapter;
  projectId?: string | null;
  onUseInChat?: (skillId: string) => void;
}) {
  const runtime = useRuntimeContext();
  const readOnlySession = runtime.remoteSession?.read_only === true;
  const isEnterpriseSession =
    isEnterprisePolicyLocked(runtime.remoteSession) ||
    isK8sManagedWorkspace(runtime.remoteSession) ||
    runtime.persistentWorkspace !== null;
  const headingId = useId();
  const [attempt, setAttempt] = useState(0);
  const [search, setSearch] = useState(() => readUrlSearchParam("skillSearch") ?? "");
  const [debouncedSearch, setDebouncedSearch] = useState(() =>
    (readUrlSearchParam("skillSearch") ?? "").trim(),
  );
  const [skillPagination, setSkillPagination] = useState<{
    readonly cursor: string | null;
    readonly history: readonly (string | null)[];
  }>({ cursor: null, history: [] });
  const [rolePagination, setRolePagination] = useState<{
    readonly cursor: string | null;
    readonly history: readonly (string | null)[];
  }>({ cursor: null, history: [] });
  const [syncedCatalog, setSyncedCatalog] = useState<SyncedSkillsCatalog | null>(null);
  const [syncedLoading, setSyncedLoading] = useState(isEnterpriseSession);
  const [syncing, setSyncing] = useState(false);
  const [syncError, setSyncError] = useState<string | null>(null);
  const [selectedSkillId, setSelectedSkillId] = useState<string | null>(readInitialSkillRouteId);
  const [freshDraftId, setFreshDraftId] = useState(() => newUuid());
  const [resumedDraft, setResumedDraft] = useState<ResumedSkillDraftInput | null>(
    readInitialResumedDraft,
  );
  const [initialReceiptId, setInitialReceiptId] = useState<string | null>(readInitialReceiptId);
  const [selectedVersion, setSelectedVersion] = useState<string | null>(null);
  const [roleName, setRoleName] = useState("role.verifier");
  const [roleLevel, setRoleLevel] = useState("N");
  const [selectedRoleSkill, setSelectedRoleSkill] = useState<RegistryEntry | null>(null);
  const [preview, setPreview] = useState<{ kind: "skill" | "role"; key: string } | null>(null);
  const [lifecycleReasons, setLifecycleReasons] = useState<Readonly<Record<string, string>>>({});
  const [pendingLifecycleAction, setPendingLifecycleAction] = useState<{
    readonly op: "DeprecateSkillVersion" | "RevokeSkillVersion";
    readonly entry: RegistryEntry;
    readonly reason: string;
  } | null>(null);
  const syncSeqRef = useRef(0);

  const shouldProbeSyncedSkills =
    isEnterpriseSession || runtime.hasAifmConfigured || runtime.runtimeMode === "web";

  const loadSyncedSkills = useCallback(() => {
    if (!shouldProbeSyncedSkills) {
      return () => {};
    }
    const seq = syncSeqRef.current + 1;
    syncSeqRef.current = seq;
    if (isEnterpriseSession) {
      setSyncedLoading(true);
    }
    setSyncError(null);
    const controller = new AbortController();
    void fetchSyncedSkills({ signal: controller.signal })
      .then((catalog) => {
        if (syncSeqRef.current !== seq) return;
        setSyncedCatalog(catalog);
        setSyncedLoading(false);
      })
      .catch((err: unknown) => {
        if (syncSeqRef.current !== seq || controller.signal.aborted) return;
        if (isEnterpriseSession) {
          setSyncError(
            err instanceof Error
              ? err.message
              : "Impossible de lire les compétences synchronisées.",
          );
        }
        setSyncedLoading(false);
      });
    return () => {
      controller.abort();
    };
  }, [isEnterpriseSession, shouldProbeSyncedSkills]);

  useEffect(() => {
    return loadSyncedSkills();
  }, [loadSyncedSkills]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const handlePopState = (): void => {
      const parsed = parseUnleashRoute();
      if (parsed.destination === "skills") {
        setSelectedSkillId(parsed.itemId);
        const draftParam = parsed.query.get("draft");
        if (draftParam && isValidUuid(draftParam)) {
          setResumedDraft((prev) => ({ id: draftParam, nonce: (prev?.nonce ?? 0) + 1 }));
        }
        const receiptParam = parsed.query.get("receipt");
        if (receiptParam && isValidUuid(receiptParam)) {
          setInitialReceiptId(receiptParam);
        }
      }
    };
    window.addEventListener("popstate", handlePopState);
    return () => {
      window.removeEventListener("popstate", handlePopState);
    };
  }, []);

  // AUI-0819 : temporiser la recherche normalisée pour ne pas relancer les deux catalogues à chaque frappe.
  useEffect(() => {
    const normalized = search.trim();
    if (normalized === debouncedSearch) return;
    if (normalized === "") {
      setDebouncedSearch("");
      setSkillPagination({ cursor: null, history: [] });
      setRolePagination({ cursor: null, history: [] });
      return;
    }
    const timer = window.setTimeout(() => {
      setDebouncedSearch(normalized);
      setSkillPagination({ cursor: null, history: [] });
      setRolePagination({ cursor: null, history: [] });
    }, 150);
    return () => {
      window.clearTimeout(timer);
    };
  }, [debouncedSearch, search]);

  const isEnterpriseManaged = isEnterpriseSession || syncedCatalog?.enterprise_managed === true;

  useUrlSearchParamSync({
    skillSearch: search.trim() || null,
    draft: resumedDraft?.id ?? null,
    receipt: initialReceiptId,
  });

  const handleManualSync = useCallback(() => {
    if (syncing) return;
    const seq = syncSeqRef.current + 1;
    syncSeqRef.current = seq;
    setSyncing(true);
    setSyncError(null);
    const promise = readOnlySession
      ? fetchSyncedSkills()
      : syncAifmSkills({ csrfToken: runtime.remoteSession?.csrf_token ?? null });
    void promise
      .then((catalog) => {
        if (syncSeqRef.current !== seq) return;
        setSyncedCatalog(catalog);
        setSyncedLoading(false);
      })
      .catch((err: unknown) => {
        if (syncSeqRef.current !== seq) return;
        setSyncError(
          err instanceof Error ? err.message : "Impossible de synchroniser les compétences AIFM.",
        );
      })
      .finally(() => {
        if (syncSeqRef.current === seq) {
          setSyncing(false);
        }
      });
  }, [readOnlySession, runtime.remoteSession?.csrf_token, syncing]);

  const handleSelectSyncedSkill = useCallback((nextId: string | null) => {
    setSelectedSkillId(nextId);
    if (typeof window !== "undefined") {
      pushUnleashRoute({ destination: "skills", itemId: nextId });
    }
  }, []);

  const handleUseSkillInChat = useCallback(
    (skillId: string) => {
      onUseInChat?.(skillId);
      if (typeof window !== "undefined") {
        pushUnleashRoute({ destination: "chat", query: { skill: skillId } });
        window.dispatchEvent(new PopStateEvent("popstate"));
      }
    },
    [onUseInChat],
  );

  const projectsDir = useProjectDirectory(
    transport,
    projectId,
    attempt,
    !isEnterpriseManaged && projectId === undefined,
  );
  const activeProject = projectId ?? projectsDir.selectedProjectId;
  const projectName = projectsDir.selectedProject?.name ?? null;

  useEffect(() => {
    setSkillPagination({ cursor: null, history: [] });
    setRolePagination({ cursor: null, history: [] });
  }, [activeProject]);

  const skillsReq = useMemo<GuiQueryInput | null>(
    () =>
      isEnterpriseManaged
        ? null
        : {
            project_id: activeProject,
            payload: {
              query: debouncedSearch,
              ...(skillPagination.cursor ? { opaque_cursor: skillPagination.cursor } : {}),
            },
          },
    [activeProject, debouncedSearch, isEnterpriseManaged, skillPagination.cursor],
  );
  const rolesReq = useMemo<GuiQueryInput | null>(
    () =>
      isEnterpriseManaged
        ? null
        : {
            project_id: activeProject,
            payload: {
              query: debouncedSearch,
              ...(rolePagination.cursor ? { opaque_cursor: rolePagination.cursor } : {}),
            },
          },
    [activeProject, debouncedSearch, isEnterpriseManaged, rolePagination.cursor],
  );
  const skillsRead = useIpcRead(transport, "SearchSkills", skillsReq, decodeSkills, attempt);
  const rolesRead = useIpcRead(transport, "SearchRoles", rolesReq, decodeRoles, attempt);
  const refresh = useCallback(() => {
    setAttempt((number) => number + 1);
  }, []);
  const command = useSpaceCommand(transport, refresh);
  const busy = command.state.kind === "submitting";
  const commandBlocked =
    command.state.kind === "outcome_unknown" ||
    command.state.kind === "retryable" ||
    command.state.kind === "stale_lineage";

  const skillsPage = skillsRead.state === "ready" ? skillsRead.data : skillsRead.previousData;
  const rolesPage = rolesRead.state === "ready" ? rolesRead.data : rolesRead.previousData;
  const skills = useMemo(() => skillsPage?.items ?? [], [skillsPage]);
  const roles = useMemo(() => rolesPage?.items ?? [], [rolesPage]);
  const skillsRefreshing = skillsRead.state === "loading" && skillsRead.previousData !== undefined;
  const rolesRefreshing = rolesRead.state === "loading" && rolesRead.previousData !== undefined;

  const names = [...new Set([...skills, ...roles].map((entry) => entry.id))].map((name) => ({
    value: name,
    label: name,
  }));

  // AUI-0822 : conserver la référence complète (portée + version) indépendamment du filtre,
  // tout en suivant un rafraîchissement explicite du catalogue sans filtre (`FIAB-1331`).
  const resolvedRoleSkill = useMemo<RegistryEntry | null>(() => {
    if (!selectedRoleSkill) return null;
    const exactMatch = skills.find(
      (entry) =>
        entry.id === selectedRoleSkill.id &&
        entry.scopeKind === selectedRoleSkill.scopeKind &&
        entry.namespace === selectedRoleSkill.namespace &&
        entry.version === selectedRoleSkill.version &&
        entry.status === selectedRoleSkill.status,
    );
    if (exactMatch) return exactMatch;
    if (debouncedSearch === "") {
      const refreshedMatch = skills.find(
        (entry) =>
          entry.id === selectedRoleSkill.id &&
          entry.scopeKind === selectedRoleSkill.scopeKind &&
          entry.namespace === selectedRoleSkill.namespace &&
          entry.status === "published" &&
          entry.version > 0,
      );
      if (refreshedMatch) return refreshedMatch;
    }
    return selectedRoleSkill;
  }, [debouncedSearch, selectedRoleSkill, skills]);

  const roleSkillEntries = useMemo(() => {
    const map = new Map<string, RegistryEntry>();
    for (const entry of skills) {
      map.set(skillRefKey(entry), entry);
    }
    if (resolvedRoleSkill) {
      const key = skillRefKey(resolvedRoleSkill);
      if (!map.has(key)) {
        map.set(key, resolvedRoleSkill);
      }
    }
    return [...map.values()];
  }, [resolvedRoleSkill, skills]);

  const skillOptions = useMemo(
    () =>
      roleSkillEntries.map((entry) => ({
        value: skillRefKey(entry),
        label: entry.id,
        description: `${entry.version > 0 ? `Version ${String(entry.version)} · ` : ""}${scopeLabel(entry.namespace, activeProject, projectName)}`,
        keywords: [entry.id, entry.namespace, `v${String(entry.version)}`],
      })),
    [activeProject, projectName, roleSkillEntries],
  );

  const activeDraftId = resumedDraft?.id ?? freshDraftId;
  const target = skills.find(
    (entry) => entry.aggregateId === selectedVersion && selectedVersion !== null,
  );
  const availableProjects = useMemo(
    () => projectsDir.projects.map((p) => ({ id: p.id, name: p.name })),
    [projectsDir.projects],
  );

  const aifmSkillsUrl = resolveAifmSkillsUrl(runtime.remoteSession, syncedCatalog);
  const syncedSkillsList = useMemo(() => syncedCatalog?.skills ?? [], [syncedCatalog]);
  const filteredSyncedSkills = useMemo(() => {
    const needle = normalizeSkillSearch(search.trim());
    if (!needle) return syncedSkillsList;
    return syncedSkillsList.filter(
      (entry) =>
        normalizeSkillSearch(entry.name).includes(needle) ||
        normalizeSkillSearch(entry.description).includes(needle) ||
        normalizeSkillSearch(entry.id).includes(needle) ||
        entry.triggers.some((t) => normalizeSkillSearch(t).includes(needle)),
    );
  }, [search, syncedSkillsList]);

  if (isEnterpriseManaged) {
    const syncedTimestamp = formatSyncTimestamp(
      syncedCatalog?.synced_at ?? runtime.persistentWorkspace?.skills_sync_status?.synced_at,
    );
    const isOfflineCache = syncedCatalog?.source === "pvc_cache_offline_fallback";
    const syncBadgeLabel = isOfflineCache
      ? syncedTimestamp
        ? `Cache PVC hors-ligne · ${syncedTimestamp}`
        : "Cache PVC hors-ligne"
      : syncedTimestamp
        ? `Synchronisé · ${syncedTimestamp}`
        : "Synchronisation AIFM active";

    return (
      <section
        className="catalog-page exploration-page studio-page space-stack"
        aria-labelledby={headingId}
        data-testid="aifm-skills-view"
      >
        <CatalogHeader
          id={headingId}
          title="Compétences synchronisées (AIFM)"
          description="Compétences métier publiées par votre organisation dans AIFM et prêtes à l’emploi dans vos conversations."
          actions={
            <>
              <span
                className={isOfflineCache ? "badge badge-attention" : "badge badge-success"}
                data-testid="aifm-skills-sync-badge"
              >
                {syncBadgeLabel}
              </span>
              <Button
                className="control-button"
                data-testid="aifm-skills-refresh"
                isPending={syncing}
                isDisabled={syncing}
                onPress={handleManualSync}
              >
                <RefreshCw size={14} strokeWidth={1.85} aria-hidden="true" />
                <span>{syncing ? "Synchronisation…" : "Actualiser"}</span>
              </Button>
              {aifmSkillsUrl ? (
                <a
                  href={aifmSkillsUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="control-button control-button-primary"
                  data-testid="aifm-skills-external-cta"
                >
                  <span>Gérer dans l’Atelier Compétences AIFM</span>
                  <ExternalLink size={14} strokeWidth={1.85} aria-hidden="true" />
                </a>
              ) : null}
            </>
          }
        />

        <section className="catalog-pane" aria-label="Rechercher une compétence synchronisée">
          <label className="space-field">
            <span>Rechercher une compétence</span>
            <input
              type="search"
              className="control-input"
              placeholder="Filtrer par nom ou déclencheur…"
              value={search}
              onChange={(event) => {
                setSearch(event.currentTarget.value);
              }}
            />
          </label>
        </section>

        {syncError ? (
          <div className="space-warning-box" role="alert">
            <span>{syncError}</span>
          </div>
        ) : null}

        {syncedLoading && syncedCatalog === null ? (
          <p role="status" className="space-muted">
            Chargement des compétences synchronisées…
          </p>
        ) : syncedSkillsList.length === 0 ? (
          <div className="catalog-pane" data-testid="aifm-skills-empty">
            <EmptyState
              icon={<Sparkles size={20} strokeWidth={1.75} />}
              title="Aucune compétence publiée pour le moment."
              description="Créez et publiez vos compétences métier dans l’Atelier Compétences AIFM : elles seront synchronisées automatiquement dans votre espace Unleash."
              action={
                aifmSkillsUrl ? (
                  <a
                    href={aifmSkillsUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="control-button control-button-primary"
                  >
                    <span>Ouvrir l’Atelier Compétences AIFM</span>
                    <ExternalLink size={14} strokeWidth={1.85} aria-hidden="true" />
                  </a>
                ) : undefined
              }
            />
          </div>
        ) : filteredSyncedSkills.length === 0 ? (
          <p className="space-muted">
            Aucune compétence synchronisée ne correspond à « {search.trim()} ».
          </p>
        ) : (
          <ul
            className="aifm-skills-grid"
            aria-label="Compétences synchronisées AIFM"
            data-testid="aifm-skills-grid"
          >
            {filteredSyncedSkills.map((entry) => {
              const expanded = selectedSkillId === entry.id;
              return (
                <li key={entry.id} data-testid={`aifm-skill-card-${entry.id}`}>
                  <div className="catalog-row">
                    <div className="catalog-row-name">
                      <strong>{entry.name}</strong>
                      <span className="catalog-caption">Version {entry.version}</span>
                    </div>
                    <span className="badge badge-success">AIFM</span>
                  </div>
                  {entry.description ? <p className="space-subtitle">{entry.description}</p> : null}
                  {entry.triggers.length > 0 ? (
                    <div className="provider-badges" aria-label="Déclencheurs">
                      {entry.triggers.map((trigger) => (
                        <span key={trigger} className="badge">
                          {trigger}
                        </span>
                      ))}
                    </div>
                  ) : null}
                  <div className="space-actions">
                    <Button
                      className="control-button control-button-primary"
                      data-testid={`aifm-skill-use-chat-${entry.id}`}
                      onPress={() => {
                        handleUseSkillInChat(entry.id);
                      }}
                    >
                      <MessageSquare size={14} strokeWidth={1.85} aria-hidden="true" />
                      <span>Utiliser dans le chat</span>
                    </Button>
                    <Button
                      className="control-button"
                      aria-expanded={expanded}
                      onPress={() => {
                        handleSelectSyncedSkill(expanded ? null : entry.id);
                      }}
                    >
                      {expanded ? "Masquer les consignes" : "Voir les consignes"}
                    </Button>
                  </div>
                  {expanded ? (
                    <div
                      className="exploration-contract"
                      data-testid={`aifm-skill-preview-${entry.id}`}
                    >
                      {entry.markdown.trim().length > 0 ? (
                        <ChatMarkdown body={entry.markdown} transport={transport} />
                      ) : (
                        <p className="catalog-caption">Aucune consigne Markdown renseignée.</p>
                      )}
                    </div>
                  ) : null}
                </li>
              );
            })}
          </ul>
        )}
      </section>
    );
  }

  function renderSkillsList(page: RegistryPage) {
    return (
      <>
        <ul className="exploration-cards" aria-busy={skillsRefreshing || undefined}>
          {page.items.map((entry) => {
            const key = entryKey(entry);
            const isDraft = entry.status === "draft" || entry.status === "validated";
            const isPublished = entry.status === "published";
            const isDeprecated = entry.status === "deprecated";
            const isRevoked = entry.status === "revoked";
            const customReason = lifecycleReasons[key] ?? "";
            return (
              <li key={key} className="exploration-card">
                <div className="catalog-row">
                  <div className="catalog-row-name">
                    <strong>{entry.id}</strong>
                    <span className="catalog-caption">
                      {entry.version > 0 ? `Version ${String(entry.version)} · ` : ""}
                      {scopeLabel(entry.namespace, activeProject, projectName)}
                    </span>
                  </div>
                  <CatalogStatus
                    label={publicationLabels[entry.status] ?? entry.status}
                    tone={isPublished ? "success" : isRevoked ? "danger" : "neutral"}
                  />
                </div>
                {entry.aggregateId ? (
                  <div className="space-actions">
                    <Button
                      className="control-button"
                      aria-expanded={preview?.kind === "skill" && preview.key === key}
                      onPress={() => {
                        setPreview(
                          preview?.kind === "skill" && preview.key === key
                            ? null
                            : { kind: "skill", key },
                        );
                      }}
                    >
                      Voir les consignes et le contrat
                    </Button>
                    {isDraft && !readOnlySession ? (
                      <Button
                        className="control-button"
                        data-testid={`resume-skill-draft-${entry.aggregateId}`}
                        onPress={() => {
                          if (!entry.aggregateId) return;
                          const draftUuid = entry.aggregateId;
                          setResumedDraft((prev) => ({
                            id: draftUuid,
                            skillId: entry.id,
                            revision: entry.revision,
                            status: entry.status,
                            nonce: (prev?.nonce ?? 0) + 1,
                          }));
                        }}
                      >
                        Reprendre le brouillon
                      </Button>
                    ) : null}
                  </div>
                ) : null}
                {entry.aggregateId && preview?.kind === "skill" && preview.key === key ? (
                  <RegistryPreview
                    key={`${activeProject ?? "global"}:${key}`}
                    transport={transport}
                    projectId={activeProject}
                    kind="skill"
                    aggregateId={entry.aggregateId}
                    draft={isDraft}
                  />
                ) : null}
                {!isDraft && entry.version > 0 && entry.aggregateId ? (
                  <CatalogDetails title={`Gérer ${entry.id} · version ${String(entry.version)}`}>
                    {isRevoked ? (
                      <p className="catalog-caption" role="note">
                        Cette version est révoquée (état terminal irréversible) : aucune transition
                        supplémentaire n’est autorisée.
                      </p>
                    ) : (
                      <div className="catalog-stack">
                        {isDeprecated ? (
                          <p className="catalog-caption" role="note">
                            Version déjà dépréciée : seule la révocation définitive reste possible.
                          </p>
                        ) : null}
                        <label className="space-field">
                          <span>Motif de l’opération</span>
                          <input
                            className="control-input"
                            value={customReason}
                            disabled={readOnlySession || busy || commandBlocked}
                            placeholder="Ex. remplacée par la version suivante"
                            onChange={(event) => {
                              const nextValue = event.currentTarget.value;
                              setLifecycleReasons((prev) => ({ ...prev, [key]: nextValue }));
                            }}
                          />
                        </label>
                        <div className="space-actions">
                          {isPublished ? (
                            <Button
                              className="control-button"
                              isDisabled={readOnlySession || busy || commandBlocked}
                              onPress={() => {
                                if (readOnlySession || !entry.aggregateId) return;
                                setPendingLifecycleAction({
                                  op: "DeprecateSkillVersion",
                                  entry,
                                  reason:
                                    customReason.trim() || "Dépréciation demandée depuis l’atelier",
                                });
                              }}
                            >
                              Déprécier la version
                            </Button>
                          ) : null}
                          <Button
                            className="control-button"
                            isDisabled={readOnlySession || busy || commandBlocked}
                            onPress={() => {
                              if (readOnlySession || !entry.aggregateId) return;
                              setPendingLifecycleAction({
                                op: "RevokeSkillVersion",
                                entry,
                                reason:
                                  customReason.trim() || "Révocation demandée depuis l’atelier",
                              });
                            }}
                          >
                            Révoquer la version
                          </Button>
                        </div>
                      </div>
                    )}
                  </CatalogDetails>
                ) : null}
                <CatalogDetails title="Détails techniques">
                  <CatalogMeta
                    rows={[
                      ["Référence", entry.aggregateId],
                      ["Portée", scopeLabel(entry.namespace, activeProject, projectName)],
                      ["Révision", entry.revision],
                      ["État", publicationLabels[entry.status] ?? entry.status],
                    ]}
                  />
                </CatalogDetails>
              </li>
            );
          })}
        </ul>
        {page.nextCursor || skillPagination.cursor ? (
          <div className="space-actions" aria-label="Pagination des compétences">
            {skillPagination.history.length > 0 ? (
              <Button
                className="control-button"
                onPress={() => {
                  setSkillPagination((prev) => ({
                    cursor: prev.history.at(-1) ?? null,
                    history: prev.history.slice(0, -1),
                  }));
                }}
              >
                Page précédente
              </Button>
            ) : null}
            {skillPagination.cursor ? (
              <Button
                className="control-button"
                onPress={() => {
                  setSkillPagination({ cursor: null, history: [] });
                }}
              >
                Première page
              </Button>
            ) : null}
            {page.nextCursor ? (
              <Button
                className="control-button"
                onPress={() => {
                  const next = page.nextCursor;
                  setSkillPagination((prev) => ({
                    cursor: next,
                    history: [...prev.history, prev.cursor],
                  }));
                }}
              >
                Page suivante
              </Button>
            ) : null}
          </div>
        ) : null}
      </>
    );
  }

  function renderRolesList(page: RegistryPage) {
    return (
      <>
        <ul className="exploration-cards" aria-busy={rolesRefreshing || undefined}>
          {page.items.map((entry) => {
            const key = entryKey(entry);
            return (
              <li key={key} className="exploration-card">
                <div className="catalog-row">
                  <div className="catalog-row-name">
                    <strong>{entry.id}</strong>
                    <span className="catalog-caption">
                      {entry.version > 0 ? `Version ${String(entry.version)} · ` : ""}
                      {scopeLabel(entry.namespace, activeProject, projectName)}
                    </span>
                  </div>
                  <CatalogStatus
                    label={publicationLabels[entry.status] ?? entry.status}
                    tone={entry.status === "published" ? "success" : "neutral"}
                  />
                </div>
                {entry.aggregateId ? (
                  <>
                    <Button
                      className="control-button"
                      aria-expanded={preview?.kind === "role" && preview.key === key}
                      onPress={() => {
                        setPreview(
                          preview?.kind === "role" && preview.key === key
                            ? null
                            : { kind: "role", key },
                        );
                      }}
                    >
                      Voir le rôle et ses autorisations
                    </Button>
                    {preview?.kind === "role" && preview.key === key ? (
                      <RegistryPreview
                        key={`${activeProject ?? "global"}:${key}`}
                        transport={transport}
                        projectId={activeProject}
                        kind="role"
                        aggregateId={entry.aggregateId}
                        draft={entry.status === "draft" || entry.status === "validated"}
                      />
                    ) : null}
                  </>
                ) : null}
              </li>
            );
          })}
        </ul>
        {page.nextCursor || rolePagination.cursor ? (
          <div className="space-actions" aria-label="Pagination des rôles">
            {rolePagination.history.length > 0 ? (
              <Button
                className="control-button"
                onPress={() => {
                  setRolePagination((prev) => ({
                    cursor: prev.history.at(-1) ?? null,
                    history: prev.history.slice(0, -1),
                  }));
                }}
              >
                Page précédente
              </Button>
            ) : null}
            {rolePagination.cursor ? (
              <Button
                className="control-button"
                onPress={() => {
                  setRolePagination({ cursor: null, history: [] });
                }}
              >
                Première page
              </Button>
            ) : null}
            {page.nextCursor ? (
              <Button
                className="control-button"
                onPress={() => {
                  const next = page.nextCursor;
                  setRolePagination((prev) => ({
                    cursor: next,
                    history: [...prev.history, prev.cursor],
                  }));
                }}
              >
                Page suivante
              </Button>
            ) : null}
          </div>
        ) : null}
      </>
    );
  }

  return (
    <section className="catalog-page exploration-page studio-page" aria-labelledby={headingId}>
      <CatalogHeader
        id={headingId}
        title="Atelier Compétences"
        description="Préparez les consignes que vos agents pourront réutiliser."
        actions={
          <Button className="control-button" onPress={refresh}>
            Actualiser le registre
          </Button>
        }
      />
      <section className="catalog-pane" aria-label="Recherche dans le registre">
        <SmartField
          label="Rechercher une compétence ou un rôle"
          value={search}
          onValueChange={setSearch}
          options={names}
          allowCustomValue
          clearable
        />
      </section>
      <div className="catalog-layout">
        <section className="catalog-pane" aria-label="Catalogue des compétences">
          <h3>Compétences</h3>
          {skillsRefreshing ? (
            <p role="status" className="catalog-caption">
              Actualisation des compétences…
            </p>
          ) : null}
          {skillsRefreshing && skillsPage ? (
            skillsPage.items.length === 0 ? (
              <p className="space-empty-note">
                {debouncedSearch
                  ? "Aucune compétence correspondante."
                  : "Aucune compétence dans cette portée."}
              </p>
            ) : (
              renderSkillsList(skillsPage)
            )
          ) : (
            <QueryStateView
              reading={skillsRead}
              emptyCheck={(page) => page.items.length === 0}
              emptyLabel={
                debouncedSearch
                  ? "Aucune compétence correspondante."
                  : "Aucune compétence dans cette portée."
              }
              loadingLabel="Chargement des compétences…"
              errorLabel="Impossible de charger les compétences."
              onRetry={refresh}
            >
              {(page) => renderSkillsList(page)}
            </QueryStateView>
          )}
          <SkillDraftEditor
            key={`${activeProject ?? "global"}:${activeDraftId}:${String(resumedDraft?.nonce ?? 0)}`}
            draftId={activeDraftId}
            transport={transport}
            projectId={activeProject}
            readOnlySession={readOnlySession}
            resumedDraft={resumedDraft}
            initialReceiptId={initialReceiptId}
            {...(projectsDir.projects.length > 0 ? { availableProjects } : {})}
            onResetNewDraft={() => {
              setResumedDraft(null);
              setInitialReceiptId(null);
              setFreshDraftId(newUuid());
            }}
            onChange={refresh}
          />
        </section>

        <section className="catalog-pane" aria-label="Catalogue des rôles">
          <h3>Rôles</h3>
          {rolesRefreshing ? (
            <p role="status" className="catalog-caption">
              Actualisation des rôles…
            </p>
          ) : null}
          {rolesRefreshing && rolesPage ? (
            rolesPage.items.length === 0 ? (
              <p className="space-empty-note">Aucun rôle dans cette portée.</p>
            ) : (
              renderRolesList(rolesPage)
            )
          ) : (
            <QueryStateView
              reading={rolesRead}
              emptyCheck={(page) => page.items.length === 0}
              emptyLabel="Aucun rôle dans cette portée."
              loadingLabel="Chargement des rôles…"
              errorLabel="Impossible de charger les rôles."
              onRetry={refresh}
            >
              {(page) => renderRolesList(page)}
            </QueryStateView>
          )}
          <CatalogDetails title="Nouveau rôle">
            <SmartField
              label="Nom du rôle"
              options={roleSuggestions}
              value={roleName}
              onValueChange={setRoleName}
              allowCustomValue
            />
            <SmartField
              label="Niveau hiérarchique"
              options={roleLevelOptions}
              value={roleLevel}
              onValueChange={(next) => {
                if (next === "N" || next === "N+1" || next === "N+2") {
                  setRoleLevel(next);
                }
              }}
            />
            <SmartField
              label="Compétence associée"
              options={skillOptions}
              value={resolvedRoleSkill ? skillRefKey(resolvedRoleSkill) : ""}
              onValueChange={(nextKey) => {
                if (!nextKey) {
                  setSelectedRoleSkill(null);
                  return;
                }
                const picked = roleSkillEntries.find((entry) => skillRefKey(entry) === nextKey);
                setSelectedRoleSkill(picked ?? null);
              }}
              clearable
            />
            {resolvedRoleSkill ? (
              <p className="catalog-caption" data-testid="role-selected-skill-summary">
                Référence retenue : {resolvedRoleSkill.id} (v{String(resolvedRoleSkill.version)},{" "}
                {scopeLabel(resolvedRoleSkill.namespace, activeProject, projectName)})
              </p>
            ) : null}
            <div className="space-actions">
              <Button
                className="control-button"
                isDisabled={readOnlySession || busy || commandBlocked || !roleName.trim()}
                onPress={() => {
                  if (readOnlySession || commandBlocked) return;
                  const trimmedRole = roleName.trim();
                  const matchedSkill =
                    resolvedRoleSkill &&
                    resolvedRoleSkill.status === "published" &&
                    resolvedRoleSkill.version > 0
                      ? resolvedRoleSkill
                      : undefined;
                  const skillDepRef = matchedSkill
                    ? skillRefKey(matchedSkill)
                    : (resolvedRoleSkill?.id ?? "");
                  void command.submit("CreateRoleDraft", {
                    projectId: activeProject,
                    payload: {
                      role_id: trimmedRole,
                      scope_kind: activeProject ? "project" : "global",
                      skills: skillDepRef ? [skillDepRef] : [],
                      content: buildCanonicalRoleDocument(
                        trimmedRole,
                        roleLevel,
                        resolvedRoleSkill?.id ?? "",
                        activeProject,
                        matchedSkill,
                      ),
                    },
                  });
                }}
              >
                Créer le brouillon de rôle
              </Button>
            </div>
          </CatalogDetails>
        </section>
      </div>
      <InlineConfirmDialog
        open={pendingLifecycleAction !== null}
        title={
          pendingLifecycleAction?.op === "RevokeSkillVersion"
            ? "Révoquer cette version de compétence ?"
            : "Déprécier cette version de compétence ?"
        }
        description={
          pendingLifecycleAction
            ? pendingLifecycleAction.op === "RevokeSkillVersion"
              ? `Action irréversible : la compétence « ${pendingLifecycleAction.entry.id} » (version ${String(pendingLifecycleAction.entry.version)}, ${scopeLabel(pendingLifecycleAction.entry.namespace, activeProject, projectName)}) sera révoquée définitivement et ne pourra plus être utilisée. Motif : « ${pendingLifecycleAction.reason} ».`
              : `La compétence « ${pendingLifecycleAction.entry.id} » (version ${String(pendingLifecycleAction.entry.version)}, ${scopeLabel(pendingLifecycleAction.entry.namespace, activeProject, projectName)}) sera marquée comme dépréciée. Motif : « ${pendingLifecycleAction.reason} ».`
            : ""
        }
        confirmLabel={
          pendingLifecycleAction?.op === "RevokeSkillVersion"
            ? "Confirmer la révocation"
            : "Confirmer la dépréciation"
        }
        tone={pendingLifecycleAction?.op === "RevokeSkillVersion" ? "danger" : "warning"}
        isPending={busy}
        testId="skill-lifecycle-confirm-dialog"
        onConfirm={() => {
          const action = pendingLifecycleAction;
          setPendingLifecycleAction(null);
          if (!action?.entry.aggregateId || readOnlySession) return;
          setSelectedVersion(action.entry.aggregateId);
          void command.submit(action.op, {
            projectId: activeProject,
            aggregateId: action.entry.aggregateId,
            expectedRevision: action.entry.revision,
            payload: {
              reason: action.reason,
            },
          });
        }}
        onCancel={() => {
          setPendingLifecycleAction(null);
        }}
      />
      <CommandFeedbackBox
        state={command.state}
        testId="studio-command-feedback"
        onRetryPreserved={() => {
          void command.retryPreserved();
        }}
        onInspectReceipt={() => {
          void command.inspectReceipt();
        }}
      />
      <ParityOperationDrawer
        spaceId="skills"
        transport={transport}
        projectId={activeProject}
        defaultAggregateId={target?.aggregateId ?? activeDraftId}
      />
    </section>
  );
}
