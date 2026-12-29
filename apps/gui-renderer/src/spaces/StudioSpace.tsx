// SPDX-License-Identifier: Apache-2.0

import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { Button } from "react-aria-components";
import { ExternalLink, MessageSquare, RefreshCw, Sparkles } from "lucide-react";
import { SmartField } from "../components/SmartField";
import { EmptyState } from "../components/ui/EmptyState";
import {
  classifySyncedSkillsSource,
  fetchSyncedSkills,
  formatSyncTimestamp,
  isEnterprisePolicyLocked,
  isK8sManagedWorkspace,
  isSyncedSkillsOfflineFallback,
  isSyncedSkillsReadError,
  isSyncedSkillsTruncated,
  isSyncedSkillsWriteFailed,
  resolveAiGuardConsoleUrl,
  resolveAifmSkillsUrl,
  syncAifmSkills,
  type SyncedSkillsCatalog,
} from "../ipc/enterpriseCatalog";
import { parseUnleashRoute, pushUnleashRoute } from "../ipc/router";
import { useRuntimeContext } from "../ipc/runtimeContext";
import {
  sanitizeHttpsUrl,
  type PersistentWorkspaceStatus,
  type WebAuthStatus,
} from "../ipc/webBridge";
import type { GuiQueryInput, TransportAdapter } from "../ipc/types";
import { useIpcRead } from "../ipc/useIpcRead";
import { newUuid } from "../ipc/uuid";
import { ChatMarkdown } from "./chat/ChatMarkdown";
import { SkillDraftEditor, type ResumedSkillDraftInput } from "./SkillDraftEditor";
import { RegistryPreview } from "./RegistryPreview";
import "./explorationV2.css";
import {
  CatalogDetails,
  CatalogHeader,
  CatalogMeta,
  CatalogStatus,
  CatalogSteps,
  dateLabel,
} from "./catalogPresentation";
import {
  CommandFeedbackBox,
  InlineConfirmDialog,
  ParityOperationDrawer,
  QueryStateView,
  asOptionalRecord,
  decodeRecordList,
  isValidUuid,
  readNumber,
  readOptionalNumber,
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
const publicationLabels: ReadonlyMap<string, string> = new Map([
  ["draft", "Brouillon"],
  ["validated", "Brouillon validé"],
  ["published", "Publié"],
  ["deprecated", "Déprécié"],
  ["revoked", "Révoqué"],
]);

// AUI-4246 : ton unifié des états de publication pour compétences et rôles.
function publicationStatusTone(status: string): "neutral" | "success" | "attention" | "danger" {
  if (status === "published") return "success";
  if (status === "revoked") return "danger";
  if (status === "deprecated") return "attention";
  return "neutral";
}

const STUDIO_SYNC_META_KEY = "unleash.studio.syncedSkillsMeta.v1";

type PersistedSyncMeta = {
  readonly lastOutcome: "live" | "offline_fallback" | "write_failed";
  readonly contentUpdatedAt: string | null;
  readonly lastCheckedAt: string | null;
};

function readPersistedSyncMeta(scopeKey: string): PersistedSyncMeta | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.sessionStorage.getItem(STUDIO_SYNC_META_KEY);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return null;
    const rows: readonly unknown[] = parsed;
    for (const pair of rows) {
      if (!Array.isArray(pair) || pair.length !== 2) continue;
      const pairItems: readonly unknown[] = pair;
      if (pairItems[0] !== scopeKey) continue;
      const entry = asOptionalRecord(pairItems[1]);
      if (!entry) return null;
      const outcome = entry.lastOutcome;
      if (outcome !== "live" && outcome !== "offline_fallback" && outcome !== "write_failed") {
        return null;
      }
      return {
        lastOutcome: outcome,
        contentUpdatedAt: readOptionalString(entry, "contentUpdatedAt"),
        lastCheckedAt: readOptionalString(entry, "lastCheckedAt"),
      };
    }
    return null;
  } catch {
    return null;
  }
}

function writePersistedSyncMeta(scopeKey: string, meta: PersistedSyncMeta): void {
  if (typeof window === "undefined") return;
  try {
    const existing = new Map<string, PersistedSyncMeta>();
    const raw = window.sessionStorage.getItem(STUDIO_SYNC_META_KEY);
    if (raw) {
      const parsed: unknown = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        const rows: readonly unknown[] = parsed;
        for (const pair of rows) {
          if (!Array.isArray(pair) || pair.length !== 2) continue;
          const pairItems: readonly unknown[] = pair;
          const key = pairItems[0];
          if (typeof key !== "string") continue;
          const entry = asOptionalRecord(pairItems[1]);
          const outcome = entry?.lastOutcome;
          if (
            entry &&
            (outcome === "live" || outcome === "offline_fallback" || outcome === "write_failed")
          ) {
            existing.set(key, {
              lastOutcome: outcome,
              contentUpdatedAt: readOptionalString(entry, "contentUpdatedAt"),
              lastCheckedAt: readOptionalString(entry, "lastCheckedAt"),
            });
          }
        }
      }
    }
    existing.set(scopeKey, meta);
    window.sessionStorage.setItem(STUDIO_SYNC_META_KEY, JSON.stringify([...existing.entries()]));
  } catch {
    // Stockage de session indisponible
  }
}

type RoleReceiptChoice = {
  readonly value: string;
  readonly label: string;
  readonly description?: string | undefined;
  readonly keywords?: readonly string[] | undefined;
};

function decodeRoleReceiptChoices(value: unknown): readonly RoleReceiptChoice[] {
  return decodeRecordList(value, ["items", "entries"]).flatMap((record) => {
    const id = readOptionalString(record, "entry_id");
    const provenance = asOptionalRecord(record.provenance);
    if (!id || !isValidUuid(id) || !provenance || provenance.source_kind !== "discovery_receipt") {
      return [];
    }
    const timestamp = readOptionalNumber(provenance, "observed_at_ms");
    const description = timestamp === null ? null : dateLabel(timestamp);
    const decision = readString(record, "title", "");
    const label =
      decision === "create"
        ? "Création consignée"
        : decision === "reuse"
          ? "Réutilisation consignée"
          : "Décision de découverte";
    return [
      {
        value: id,
        label,
        description: description ?? undefined,
        keywords: [id, decision, label],
      },
    ];
  });
}

const roleSuggestions = [
  { value: "role.verifier", label: "Vérificateur" },
  { value: "role.documenter", label: "Documentaliste" },
];
const roleLevelOptions = [
  { value: "N", label: "N · Exécution" },
  { value: "N+1", label: "N+1 · Pilotage" },
  { value: "N+2", label: "N+2 · Stratégie" },
];

// AUI-4492 & AUI-4890 : construire le document canonique strictement à partir d'une compétence publiée.
function buildCanonicalRoleDocument(
  roleId: string,
  level: string,
  projectId: string | null,
  selected: RegistryEntry,
): string {
  const scope = projectId
    ? { kind: "project", owner_id: projectId }
    : { kind: "global", owner_id: "global" };
  const entrySkill = {
    id: selected.id,
    version: selected.version,
    scope: {
      kind: selected.scopeKind,
      owner_id: selected.scopeKind === "global" ? null : selected.namespace,
    },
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

function deriveAifmSkillsCtaUrl(
  remoteSession: WebAuthStatus | null | undefined,
  persistentWorkspace: PersistentWorkspaceStatus | null | undefined,
  syncedCatalog: SyncedSkillsCatalog | null,
): string | null {
  const direct = resolveAifmSkillsUrl(remoteSession, syncedCatalog);
  if (direct) return direct;
  const rawReturn =
    remoteSession?.persistent_workspace?.return_url ?? persistentWorkspace?.return_url ?? null;
  if (typeof rawReturn === "string") {
    const safeReturn = sanitizeHttpsUrl(rawReturn);
    if (safeReturn) {
      try {
        const parsed = new URL(safeReturn);
        if (parsed.pathname.includes("/skills")) {
          return safeReturn;
        }
        return `${parsed.origin}/skills`;
      } catch {
        return null;
      }
    }
  }
  const consoleUrl = resolveAiGuardConsoleUrl(remoteSession);
  if (consoleUrl) {
    try {
      return `${new URL(consoleUrl).origin}/skills`;
    } catch {
      return null;
    }
  }
  return null;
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
  const cardIdBase = useId();
  const shouldProbeSyncedSkills =
    isEnterpriseSession || runtime.hasAifmConfigured || runtime.runtimeMode === "web";
  const syncMetaScopeKey =
    runtime.persistentWorkspace?.workspace_id ??
    runtime.remoteSession?.skills_dir ??
    runtime.persistentWorkspace?.skills_dir ??
    "default";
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
  const [syncedLoading, setSyncedLoading] = useState(shouldProbeSyncedSkills);
  // AUI-3521 : résoudre le mode d'atelier avant de monter l'éditeur local en session Web.
  const [modeResolved, setModeResolved] = useState(!shouldProbeSyncedSkills || isEnterpriseSession);
  const [persistedSyncMeta, setPersistedSyncMeta] = useState<PersistedSyncMeta | null>(() =>
    readPersistedSyncMeta(syncMetaScopeKey),
  );
  const [syncing, setSyncing] = useState(false);
  const [syncError, setSyncError] = useState<string | null>(null);
  const [selectedSkillId, setSelectedSkillId] = useState<string | null>(readInitialSkillRouteId);
  const [freshDraftId, setFreshDraftId] = useState(() => newUuid());
  const [resumedDraft, setResumedDraft] = useState<ResumedSkillDraftInput | null>(
    readInitialResumedDraft,
  );
  const [initialReceiptId, setInitialReceiptId] = useState<string | null>(readInitialReceiptId);
  const [draftEditorDirty, setDraftEditorDirty] = useState(false);
  const draftEditorDirtyRef = useRef(false);
  draftEditorDirtyRef.current = draftEditorDirty;
  const [pendingDraftSwitch, setPendingDraftSwitch] = useState<
    | { readonly kind: "resume"; readonly entry: RegistryEntry }
    | { readonly kind: "new" }
    | {
        readonly kind: "popstate";
        readonly draftId: string | null;
        readonly receiptId: string | null;
      }
    | null
  >(null);
  const [selectedVersion, setSelectedVersion] = useState<string | null>(null);
  const [roleName, setRoleName] = useState("role.verifier");
  const [roleLevel, setRoleLevel] = useState("N");
  const [selectedRoleSkill, setSelectedRoleSkill] = useState<RegistryEntry | null>(null);
  const [preview, setPreview] = useState<{ kind: "skill" | "role"; key: string } | null>(null);
  const [lifecycleReasons, setLifecycleReasons] = useState<ReadonlyMap<string, string>>(
    () => new Map(),
  );
  const [openRoleLifecycleKey, setOpenRoleLifecycleKey] = useState<string | null>(null);
  const [roleReceiptByDraft, setRoleReceiptByDraft] = useState<ReadonlyMap<string, string>>(
    () => new Map(),
  );
  const [validatedRoleRevisionByDraft, setValidatedRoleRevisionByDraft] = useState<
    ReadonlyMap<string, number>
  >(() => new Map());
  const [pendingLifecycleAction, setPendingLifecycleAction] = useState<{
    readonly op: "DeprecateSkillVersion" | "RevokeSkillVersion";
    readonly entry: RegistryEntry;
    readonly reason: string;
  } | null>(null);
  const syncSeqRef = useRef(0);
  const syncAbortRef = useRef<AbortController | null>(null);

  const recordCatalogOutcome = useCallback(
    (catalog: SyncedSkillsCatalog) => {
      const sourceKind = classifySyncedSkillsSource(catalog.source);
      const prev = readPersistedSyncMeta(syncMetaScopeKey);
      const updatedFromCatalog = catalog.content_updated_at ?? catalog.synced_at ?? null;
      const checkedFromCatalog = catalog.checked_at ?? null;
      if (isSyncedSkillsWriteFailed(catalog)) {
        const next: PersistedSyncMeta = {
          lastOutcome: "write_failed",
          contentUpdatedAt: updatedFromCatalog ?? prev?.contentUpdatedAt ?? null,
          lastCheckedAt: checkedFromCatalog ?? prev?.lastCheckedAt ?? null,
        };
        writePersistedSyncMeta(syncMetaScopeKey, next);
        setPersistedSyncMeta(next);
        return;
      }
      if (isSyncedSkillsOfflineFallback(catalog)) {
        const next: PersistedSyncMeta = {
          lastOutcome: "offline_fallback",
          contentUpdatedAt: updatedFromCatalog ?? prev?.contentUpdatedAt ?? null,
          lastCheckedAt: checkedFromCatalog ?? prev?.lastCheckedAt ?? null,
        };
        writePersistedSyncMeta(syncMetaScopeKey, next);
        setPersistedSyncMeta(next);
        return;
      }
      if (sourceKind === "aifm_live" || sourceKind === "aifm_central") {
        const next: PersistedSyncMeta = {
          lastOutcome: "live",
          contentUpdatedAt: updatedFromCatalog ?? prev?.contentUpdatedAt ?? null,
          lastCheckedAt: checkedFromCatalog,
        };
        writePersistedSyncMeta(syncMetaScopeKey, next);
        setPersistedSyncMeta(next);
        return;
      }
      if (sourceKind === "pvc_cache" && prev) {
        const next: PersistedSyncMeta = {
          lastOutcome: prev.lastOutcome,
          contentUpdatedAt: updatedFromCatalog ?? prev.contentUpdatedAt,
          lastCheckedAt: checkedFromCatalog ?? prev.lastCheckedAt,
        };
        writePersistedSyncMeta(syncMetaScopeKey, next);
        setPersistedSyncMeta(next);
      }
    },
    [syncMetaScopeKey],
  );

  const loadSyncedSkills = useCallback(() => {
    if (!shouldProbeSyncedSkills) {
      setSyncedLoading(false);
      setModeResolved(true);
      return () => {};
    }
    syncAbortRef.current?.abort();
    const seq = syncSeqRef.current + 1;
    syncSeqRef.current = seq;
    setSyncedLoading(true);
    setSyncError(null);
    const controller = new AbortController();
    syncAbortRef.current = controller;
    void fetchSyncedSkills({ signal: controller.signal })
      .then((catalog) => {
        if (syncSeqRef.current !== seq) return;
        setSyncedCatalog(catalog);
        recordCatalogOutcome(catalog);
        setSyncedLoading(false);
        setModeResolved(true);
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
        setModeResolved(true);
      });
    return () => {
      controller.abort();
    };
  }, [isEnterpriseSession, recordCatalogOutcome, shouldProbeSyncedSkills]);

  useEffect(() => {
    return loadSyncedSkills();
  }, [loadSyncedSkills]);

  const applyDraftSwitch = useCallback(
    (
      action:
        | { readonly kind: "resume"; readonly entry: RegistryEntry }
        | { readonly kind: "new" }
        | {
            readonly kind: "popstate";
            readonly draftId: string | null;
            readonly receiptId: string | null;
          },
    ) => {
      setDraftEditorDirty(false);
      if (action.kind === "resume") {
        const draftUuid = action.entry.aggregateId;
        if (!draftUuid) return;
        setResumedDraft((prev) => ({
          id: draftUuid,
          skillId: action.entry.id,
          revision: action.entry.revision,
          status: action.entry.status,
          nonce: (prev?.nonce ?? 0) + 1,
        }));
        return;
      }
      if (action.kind === "new") {
        setResumedDraft(null);
        setInitialReceiptId(null);
        setFreshDraftId(newUuid());
        return;
      }
      if (action.draftId) {
        const targetDraftId = action.draftId;
        setResumedDraft((prev) => ({ id: targetDraftId, nonce: (prev?.nonce ?? 0) + 1 }));
      } else {
        setResumedDraft(null);
        setFreshDraftId(newUuid());
      }
      setInitialReceiptId(action.receiptId);
    },
    [],
  );

  useEffect(() => {
    if (typeof window === "undefined") return;
    const handlePopState = (): void => {
      const parsed = parseUnleashRoute();
      if (parsed.destination === "skills") {
        setSelectedSkillId(parsed.itemId);
        // AUI-3414 : relire le filtre de recherche lors d'un retour historique.
        setSearch(parsed.query.get("skillSearch") ?? "");
        const draftParam = parsed.query.get("draft");
        const nextDraftId = draftParam && isValidUuid(draftParam) ? draftParam : null;
        const receiptParam = parsed.query.get("receipt");
        const nextReceiptId = receiptParam && isValidUuid(receiptParam) ? receiptParam : null;
        // AUI-4493 : traiter explicitement les paramètres absents et protéger une saisie non enregistrée.
        if (draftEditorDirtyRef.current) {
          setPendingDraftSwitch({
            kind: "popstate",
            draftId: nextDraftId,
            receiptId: nextReceiptId,
          });
        } else {
          applyDraftSwitch({
            kind: "popstate",
            draftId: nextDraftId,
            receiptId: nextReceiptId,
          });
        }
      }
    };
    window.addEventListener("popstate", handlePopState);
    return () => {
      window.removeEventListener("popstate", handlePopState);
    };
  }, [applyDraftSwitch]);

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
    syncAbortRef.current?.abort();
    const seq = syncSeqRef.current + 1;
    syncSeqRef.current = seq;
    const controller = new AbortController();
    syncAbortRef.current = controller;
    setSyncing(true);
    setSyncError(null);
    const promise = readOnlySession
      ? fetchSyncedSkills({ signal: controller.signal })
      : syncAifmSkills({
          csrfToken: runtime.remoteSession?.csrf_token ?? null,
          signal: controller.signal,
        });
    void promise
      .then((catalog) => {
        if (syncSeqRef.current !== seq) return;
        setSyncedCatalog(catalog);
        recordCatalogOutcome(catalog);
      })
      .catch((err: unknown) => {
        if (syncSeqRef.current !== seq || controller.signal.aborted) return;
        setSyncError(
          err instanceof Error ? err.message : "Impossible de synchroniser les compétences AIFM.",
        );
      })
      .finally(() => {
        // AUI-3413 : unifier la fin des états de lecture et d'actualisation, y compris sur erreur.
        if (syncSeqRef.current === seq) {
          setSyncing(false);
          setSyncedLoading(false);
          setModeResolved(true);
        }
      });
  }, [readOnlySession, recordCatalogOutcome, runtime.remoteSession?.csrf_token, syncing]);

  const handleSelectSyncedSkill = useCallback(
    (nextId: string | null) => {
      setSelectedSkillId(nextId);
      if (typeof window !== "undefined") {
        const trimmedSearch = search.trim();
        // AUI-3414 : conserver le filtre de recherche dans l'adresse à l'ouverture et au repli.
        pushUnleashRoute({
          destination: "skills",
          itemId: nextId,
          ...(trimmedSearch ? { query: { skillSearch: trimmedSearch } } : {}),
        });
      }
    },
    [search],
  );

  const handleUseSkillInChat = useCallback(
    (skillId: string) => {
      if (readOnlySession) return;
      onUseInChat?.(skillId);
      if (typeof window !== "undefined") {
        pushUnleashRoute({ destination: "chat", query: { skill: skillId } });
        window.dispatchEvent(new PopStateEvent("popstate"));
      }
    },
    [onUseInChat, readOnlySession],
  );

  const localRegistryEnabled = !isEnterpriseManaged && modeResolved;
  const projectsDir = useProjectDirectory(
    transport,
    projectId,
    attempt,
    localRegistryEnabled && projectId === undefined,
  );
  const activeProject = projectId ?? projectsDir.selectedProjectId;
  const projectName = projectsDir.selectedProject?.name ?? null;

  useEffect(() => {
    setSkillPagination({ cursor: null, history: [] });
    setRolePagination({ cursor: null, history: [] });
  }, [activeProject]);

  const skillsReq = useMemo<GuiQueryInput | null>(
    () =>
      !localRegistryEnabled
        ? null
        : {
            project_id: activeProject,
            payload: {
              query: debouncedSearch,
              ...(skillPagination.cursor ? { opaque_cursor: skillPagination.cursor } : {}),
            },
          },
    [activeProject, debouncedSearch, localRegistryEnabled, skillPagination.cursor],
  );
  const rolesReq = useMemo<GuiQueryInput | null>(
    () =>
      !localRegistryEnabled
        ? null
        : {
            project_id: activeProject,
            payload: {
              query: debouncedSearch,
              ...(rolePagination.cursor ? { opaque_cursor: rolePagination.cursor } : {}),
            },
          },
    [activeProject, debouncedSearch, localRegistryEnabled, rolePagination.cursor],
  );
  const skillsRead = useIpcRead(transport, "SearchSkills", skillsReq, decodeSkills, attempt);
  const rolesRead = useIpcRead(transport, "SearchRoles", rolesReq, decodeRoles, attempt);
  const refresh = useCallback(() => {
    setAttempt((number) => number + 1);
  }, []);
  const command = useSpaceCommand(transport, (operation, receipt) => {
    if (operation === "ValidateRole" && receipt.state === "completed") {
      setValidatedRoleRevisionByDraft((prev) => {
        const next = new Map(prev);
        next.set(receipt.aggregate_id, receipt.new_revision);
        return next;
      });
    } else if (operation === "PublishRoleVersion" && receipt.state === "completed") {
      setValidatedRoleRevisionByDraft((prev) => {
        const next = new Map(prev);
        next.delete(receipt.aggregate_id);
        return next;
      });
    }
    refresh();
  });
  const roleReceiptsReq = useMemo<GuiQueryInput | null>(
    () =>
      !isEnterpriseManaged && openRoleLifecycleKey !== null && activeProject !== null
        ? {
            project_id: activeProject,
            payload: { kinds: ["discovery_receipt"] },
          }
        : null,
    [activeProject, isEnterpriseManaged, openRoleLifecycleKey],
  );
  const roleReceiptsRead = useIpcRead(
    transport,
    "SearchKnowledge",
    roleReceiptsReq,
    decodeRoleReceiptChoices,
    attempt,
  );
  const roleReceiptChoices = useMemo(
    () =>
      roleReceiptsRead.state === "ready"
        ? roleReceiptsRead.data
        : (roleReceiptsRead.previousData ?? []),
    [roleReceiptsRead],
  );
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

  // AUI-0822 & AUI-4492 : conserver la référence complète (portée + version exacte) indépendamment du filtre,
  // en détectant tout changement de statut sur cette version exacte sans jamais substituer une autre version.
  const resolvedRoleSkill = useMemo<RegistryEntry | null>(() => {
    if (!selectedRoleSkill) return null;
    const exactMatch = skills.find(
      (entry) =>
        entry.id === selectedRoleSkill.id &&
        entry.scopeKind === selectedRoleSkill.scopeKind &&
        entry.namespace === selectedRoleSkill.namespace &&
        entry.version === selectedRoleSkill.version,
    );
    return exactMatch ?? selectedRoleSkill;
  }, [selectedRoleSkill, skills]);

  const eligibleRoleSkill =
    resolvedRoleSkill !== null &&
    resolvedRoleSkill.status === "published" &&
    resolvedRoleSkill.version > 0
      ? resolvedRoleSkill
      : null;

  const roleSkillEntries = useMemo(() => {
    const map = new Map<string, RegistryEntry>();
    for (const entry of skills) {
      if (entry.status === "published" && entry.version > 0) {
        map.set(skillRefKey(entry), entry);
      }
    }
    if (eligibleRoleSkill) {
      const key = skillRefKey(eligibleRoleSkill);
      if (!map.has(key)) {
        map.set(key, eligibleRoleSkill);
      }
    }
    return [...map.values()];
  }, [eligibleRoleSkill, skills]);

  const skillOptions = useMemo(
    () =>
      roleSkillEntries.map((entry) => ({
        value: skillRefKey(entry),
        label: entry.id,
        description: `Version ${String(entry.version)} · ${scopeLabel(entry.namespace, activeProject, projectName)}`,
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

  const aifmSkillsUrl = deriveAifmSkillsCtaUrl(
    runtime.remoteSession,
    runtime.persistentWorkspace,
    syncedCatalog,
  );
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

  if (!modeResolved && !isEnterpriseManaged) {
    return (
      <section
        className="catalog-page exploration-page studio-page space-stack"
        aria-labelledby={headingId}
        data-testid="studio-mode-resolving"
      >
        <CatalogHeader
          id={headingId}
          title="Atelier Compétences"
          description="Vérification du mode de gestion des compétences…"
        />
        <p role="status" className="space-muted">
          Chargement du catalogue de compétences…
        </p>
      </section>
    );
  }

  if (isEnterpriseManaged) {
    const sourceKind = classifySyncedSkillsSource(syncedCatalog?.source);
    const isReadError = isSyncedSkillsReadError(syncedCatalog);
    const isWriteFailed = isSyncedSkillsWriteFailed(syncedCatalog);
    const isOfflineFallback =
      isSyncedSkillsOfflineFallback(syncedCatalog) ||
      (syncedCatalog !== null &&
        sourceKind === "pvc_cache" &&
        persistedSyncMeta?.lastOutcome === "offline_fallback");
    const isLocalCopyOnly =
      syncedCatalog !== null && sourceKind === "pvc_cache" && !isOfflineFallback && !isWriteFailed;
    const isInitialLoading = syncedLoading && syncedCatalog === null;
    const isErrorWithoutData = (syncError !== null && syncedCatalog === null) || isReadError;
    const isLiveSuccess =
      syncedCatalog !== null &&
      syncError === null &&
      !isReadError &&
      !isWriteFailed &&
      !isOfflineFallback &&
      syncedSkillsList.length > 0 &&
      (sourceKind === "aifm_live" || sourceKind === "aifm_central");

    const updatedRaw =
      syncedCatalog?.content_updated_at ??
      syncedCatalog?.synced_at ??
      persistedSyncMeta?.contentUpdatedAt ??
      runtime.persistentWorkspace?.skills_sync_status?.synced_at ??
      null;
    const checkedRaw = syncedCatalog?.checked_at ?? persistedSyncMeta?.lastCheckedAt ?? null;
    const syncedTimestamp = formatSyncTimestamp(updatedRaw);
    const checkedTimestamp = formatSyncTimestamp(checkedRaw);
    const isTruncated = isSyncedSkillsTruncated(syncedCatalog);
    const upstreamTotal = syncedCatalog?.total_count ?? null;

    const syncBadgeClass = isInitialLoading
      ? "badge"
      : isErrorWithoutData
        ? "badge badge-danger"
        : isWriteFailed || isOfflineFallback || (syncError !== null && syncedCatalog !== null)
          ? "badge badge-attention"
          : isLiveSuccess
            ? "badge badge-success"
            : "badge";
    const syncBadgeLabel = isInitialLoading
      ? "Chargement des compétences…"
      : isErrorWithoutData
        ? "Lecture impossible"
        : isWriteFailed
          ? syncedTimestamp
            ? `Échec d’enregistrement PVC · copie du ${syncedTimestamp}`
            : "Échec d’enregistrement PVC"
          : isOfflineFallback
            ? syncedTimestamp
              ? `Cache PVC hors-ligne · ${syncedTimestamp}`
              : "Cache PVC hors-ligne"
            : syncError !== null && syncedCatalog !== null
              ? syncedTimestamp
                ? `Actualisation en échec · copie du ${syncedTimestamp}`
                : "Actualisation en échec"
              : isLocalCopyOnly
                ? syncedTimestamp
                  ? `Copie PVC locale · ${syncedTimestamp}`
                  : "Copie PVC locale"
                : isLiveSuccess
                  ? syncedTimestamp
                    ? `Synchronisé · ${syncedTimestamp}`
                    : "Synchronisé (AIFM)"
                  : syncedTimestamp
                    ? `Catalogue vide · ${syncedTimestamp}`
                    : "Aucune compétence synchronisée";

    const selectedExistsInCatalog =
      selectedSkillId !== null && syncedSkillsList.some((entry) => entry.id === selectedSkillId);
    const selectedExistsInFiltered =
      selectedSkillId !== null &&
      filteredSyncedSkills.some((entry) => entry.id === selectedSkillId);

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
              <span className={syncBadgeClass} data-testid="aifm-skills-sync-badge">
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
                  <span>Ouvrir l’Atelier Compétences AIFM ↗</span>
                  <ExternalLink size={14} strokeWidth={1.85} aria-hidden="true" />
                </a>
              ) : null}
            </>
          }
        />

        {checkedTimestamp && checkedTimestamp !== syncedTimestamp ? (
          <p className="catalog-caption" data-testid="aifm-skills-check-timestamp">
            Contenu mis à jour le {syncedTimestamp ?? "date inconnue"} · dernier contrôle le{" "}
            {checkedTimestamp}
          </p>
        ) : null}

        {readOnlySession ? (
          <p className="catalog-caption" role="note" data-testid="aifm-skills-readonly-note">
            Mode consultation : vous pouvez consulter les consignes des compétences ; l’envoi dans
            le chat nécessite un droit d’écriture.
          </p>
        ) : null}

        {syncedSkillsList.length > 0 || search.trim().length > 0 ? (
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
            {isTruncated ? (
              <p className="catalog-caption" role="note" data-testid="aifm-skills-truncated-notice">
                {upstreamTotal !== null && upstreamTotal > syncedSkillsList.length
                  ? `Catalogue partiel : ${String(syncedSkillsList.length)} compétences chargées sur ${String(upstreamTotal)} publiées dans AIFM. La recherche locale porte uniquement sur les entrées chargées.`
                  : `Catalogue partiel : seules les ${String(syncedSkillsList.length)} premières compétences synchronisées sont chargées ; la recherche locale ne couvre pas d’éventuelles entrées au-delà de cette limite.`}
              </p>
            ) : null}
          </section>
        ) : null}

        {isWriteFailed ? (
          <div
            className="space-warning-box"
            role="alert"
            data-testid="aifm-skills-write-failed-warning"
          >
            <span>
              {syncedCatalog?.warning ??
                "La sauvegarde des nouvelles compétences sur le volume PVC a échoué : la dernière copie confirmée est conservée."}
              {syncedTimestamp ? ` Dernière copie confirmée : ${syncedTimestamp}.` : ""}
              {syncedCatalog?.skills_dir ? ` Répertoire : ${syncedCatalog.skills_dir}.` : ""}
            </span>
          </div>
        ) : null}

        {syncError ? (
          <div className="space-warning-box" role="alert">
            <span>{syncError}</span>
          </div>
        ) : null}

        {selectedSkillId !== null &&
        !isInitialLoading &&
        !isErrorWithoutData &&
        syncedCatalog !== null ? (
          !selectedExistsInCatalog ? (
            <div className="space-warning-box" role="alert" data-testid="aifm-skill-missing-notice">
              <span>
                La compétence demandée (« {selectedSkillId} ») est introuvable dans le catalogue
                synchronisé (lien obsolète ou compétence dépubliée).
              </span>
              <Button
                className="control-button"
                onPress={() => {
                  handleSelectSyncedSkill(null);
                }}
              >
                Revenir au catalogue
              </Button>
            </div>
          ) : !selectedExistsInFiltered ? (
            <div
              className="space-warning-box"
              role="status"
              data-testid="aifm-skill-filtered-out-notice"
            >
              <span>
                La compétence « {selectedSkillId} » est présente dans le catalogue mais masquée par
                le filtre « {search.trim()} ».
              </span>
              <Button
                className="control-button"
                onPress={() => {
                  setSearch("");
                }}
              >
                Effacer le filtre
              </Button>
            </div>
          ) : null
        ) : null}

        {isInitialLoading ? (
          <p role="status" className="space-muted">
            Chargement des compétences synchronisées…
          </p>
        ) : isErrorWithoutData ? (
          <div className="catalog-pane" data-testid="aifm-skills-read-error" role="alert">
            <p className="space-muted">
              {syncedCatalog?.warning ??
                syncError ??
                "Impossible de lire la copie locale des compétences synchronisées."}
            </p>
            <div className="space-actions">
              <Button className="control-button" isDisabled={syncing} onPress={handleManualSync}>
                Réessayer la lecture
              </Button>
            </div>
          </div>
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
                    <span>Ouvrir l’Atelier Compétences AIFM ↗</span>
                    <ExternalLink size={14} strokeWidth={1.85} aria-hidden="true" />
                  </a>
                ) : undefined
              }
            />
          </div>
        ) : filteredSyncedSkills.length === 0 ? (
          <div className="catalog-stack">
            <p className="space-muted" data-testid="aifm-skills-search-empty">
              {isTruncated
                ? `Aucune compétence ne correspond à « ${search.trim()} » parmi les ${String(syncedSkillsList.length)} compétences chargées${upstreamTotal !== null && upstreamTotal > syncedSkillsList.length ? ` (catalogue partiel sur ${String(upstreamTotal)})` : " (catalogue partiel)"}.`
                : `Aucune compétence synchronisée ne correspond à « ${search.trim()} ».`}
            </p>
            <div className="space-actions">
              <Button
                className="control-button"
                onPress={() => {
                  setSearch("");
                }}
              >
                Effacer le filtre
              </Button>
            </div>
          </div>
        ) : (
          <ul
            className="aifm-skills-grid"
            aria-label="Compétences synchronisées AIFM"
            data-testid="aifm-skills-grid"
          >
            {filteredSyncedSkills.map((entry, index) => {
              const expanded = selectedSkillId === entry.id;
              const titleId = `${cardIdBase}-skill-title-${String(index)}`;
              const previewId = `${cardIdBase}-skill-preview-${String(index)}`;
              return (
                <li key={entry.id} data-testid={`aifm-skill-card-${entry.id}`}>
                  <article aria-labelledby={titleId}>
                    <div className="catalog-row">
                      <div className="catalog-row-name">
                        <strong id={titleId}>{entry.name}</strong>
                        <span className="catalog-caption">Version {entry.version}</span>
                      </div>
                      <span className="badge badge-success">AIFM</span>
                    </div>
                    {entry.description ? (
                      <p className="space-subtitle">{entry.description}</p>
                    ) : null}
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
                        className={
                          readOnlySession
                            ? "control-button"
                            : "control-button control-button-primary"
                        }
                        data-testid={`aifm-skill-use-chat-${entry.id}`}
                        aria-describedby={titleId}
                        isDisabled={readOnlySession}
                        onPress={() => {
                          handleUseSkillInChat(entry.id);
                        }}
                      >
                        <MessageSquare size={14} strokeWidth={1.85} aria-hidden="true" />
                        <span>Utiliser dans le chat</span>
                      </Button>
                      <Button
                        className={
                          readOnlySession
                            ? "control-button control-button-primary"
                            : "control-button"
                        }
                        aria-expanded={expanded}
                        aria-controls={previewId}
                        aria-describedby={titleId}
                        onPress={() => {
                          handleSelectSyncedSkill(expanded ? null : entry.id);
                        }}
                      >
                        {expanded ? "Masquer les consignes" : "Voir les consignes"}
                      </Button>
                    </div>
                    {expanded ? (
                      <div
                        id={previewId}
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
                  </article>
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
            const customReason = lifecycleReasons.get(key) ?? "";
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
                    label={publicationLabels.get(entry.status) ?? entry.status}
                    tone={publicationStatusTone(entry.status)}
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
                          // AUI-4491 : protéger toute modification non enregistrée avant de remplacer le brouillon.
                          if (draftEditorDirty) {
                            setPendingDraftSwitch({ kind: "resume", entry });
                            return;
                          }
                          applyDraftSwitch({ kind: "resume", entry });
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
                              setLifecycleReasons((prev) => {
                                const next = new Map(prev);
                                next.set(key, nextValue);
                                return next;
                              });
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
                      ["État", publicationLabels.get(entry.status) ?? entry.status],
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
            const isRoleDraft = entry.status === "draft" || entry.status === "validated";
            const localValidatedRev = entry.aggregateId
              ? (validatedRoleRevisionByDraft.get(entry.aggregateId) ?? null)
              : null;
            const roleValidated =
              entry.status === "validated" ||
              (localValidatedRev !== null && localValidatedRev >= entry.revision);
            const effectiveRoleRevision =
              localValidatedRev !== null && localValidatedRev > entry.revision
                ? localValidatedRev
                : entry.revision;
            const selectedRoleReceiptId = entry.aggregateId
              ? (roleReceiptByDraft.get(entry.aggregateId) ?? "")
              : "";
            const lifecycleOpen = openRoleLifecycleKey === key;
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
                    label={publicationLabels.get(entry.status) ?? entry.status}
                    tone={publicationStatusTone(entry.status)}
                  />
                </div>
                {entry.aggregateId ? (
                  <>
                    <div className="space-actions">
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
                    </div>
                    {preview?.kind === "role" && preview.key === key ? (
                      <RegistryPreview
                        key={`${activeProject ?? "global"}:${key}`}
                        transport={transport}
                        projectId={activeProject}
                        kind="role"
                        aggregateId={entry.aggregateId}
                        draft={isRoleDraft}
                      />
                    ) : null}
                    {isRoleDraft ? (
                      <details
                        className="catalog-details"
                        open={lifecycleOpen}
                        data-testid={`role-draft-lifecycle-${entry.aggregateId}`}
                        onToggle={(event) => {
                          setOpenRoleLifecycleKey(event.currentTarget.open ? key : null);
                        }}
                      >
                        <summary>Valider et publier {entry.id}</summary>
                        <div className="catalog-details-body">
                          <CatalogSteps
                            label={`Étapes de publication du rôle ${entry.id}`}
                            labels={["Brouillon", "Vérification", "Publication"]}
                            activeStep={roleValidated ? 2 : 1}
                          />
                          <div className="space-actions">
                            <Button
                              className="control-button control-button-primary"
                              data-testid={`validate-role-draft-${entry.aggregateId}`}
                              isDisabled={readOnlySession || busy || commandBlocked}
                              onPress={() => {
                                if (readOnlySession || commandBlocked || !entry.aggregateId) return;
                                void command.submit("ValidateRole", {
                                  projectId: activeProject,
                                  aggregateId: entry.aggregateId,
                                  expectedRevision: effectiveRoleRevision,
                                  payload: {},
                                });
                              }}
                            >
                              Vérifier le brouillon de rôle
                            </Button>
                          </div>
                          {!roleValidated ? (
                            <p className="catalog-caption" role="note">
                              Vérifiez d’abord cette révision du brouillon avant de pouvoir la
                              publier.
                            </p>
                          ) : null}
                          {activeProject ? (
                            <SmartField
                              label={`Reçu de découverte pour ${entry.id}`}
                              options={roleReceiptChoices}
                              placeholder="Requis avant publication : choisir un reçu de découverte"
                              clearable
                              value={selectedRoleReceiptId}
                              onValueChange={(nextId) => {
                                const draftUuid = entry.aggregateId;
                                if (!draftUuid) return;
                                setRoleReceiptByDraft((prev) => {
                                  const next = new Map(prev);
                                  if (nextId) {
                                    next.set(draftUuid, nextId);
                                  } else {
                                    next.delete(draftUuid);
                                  }
                                  return next;
                                });
                              }}
                              loading={roleReceiptsRead.state === "loading"}
                              disabled={readOnlySession || busy || commandBlocked}
                              emptyMessage="Aucun reçu de découverte dans ce projet."
                            />
                          ) : (
                            <p className="catalog-caption" role="note">
                              Sélectionnez un projet pour associer un reçu de découverte avant
                              publication.
                            </p>
                          )}
                          <div className="space-actions">
                            <Button
                              className="control-button"
                              data-testid={`publish-role-draft-${entry.aggregateId}`}
                              isDisabled={
                                readOnlySession || busy || commandBlocked || !roleValidated
                              }
                              onPress={() => {
                                if (
                                  readOnlySession ||
                                  commandBlocked ||
                                  !roleValidated ||
                                  !entry.aggregateId
                                ) {
                                  return;
                                }
                                void command.submit("PublishRoleVersion", {
                                  projectId: activeProject,
                                  aggregateId: entry.aggregateId,
                                  expectedRevision: effectiveRoleRevision,
                                  payload: selectedRoleReceiptId
                                    ? { discovery_receipt_id: selectedRoleReceiptId }
                                    : {},
                                });
                              }}
                            >
                              Publier le rôle
                            </Button>
                          </div>
                        </div>
                      </details>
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

  // AUI-4855 : nommer explicitement la portée consultée (projet ou globale).
  const activeScopeSummary = activeProject
    ? projectName
      ? `le projet « ${projectName} »`
      : "le projet actif"
    : "la portée globale (tous les projets)";
  const emptySkillsLabel = debouncedSearch
    ? "Aucune compétence correspondante."
    : `Aucune compétence dans ${activeScopeSummary}.`;
  const emptyRolesLabel = debouncedSearch
    ? "Aucun rôle correspondant."
    : `Aucun rôle dans ${activeScopeSummary}.`;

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
        <p className="catalog-caption" data-testid="studio-active-scope">
          Portée consultée :{" "}
          {activeProject ? (projectName ?? "Projet actif") : "Tous les projets (portée globale)"}
        </p>
      </section>
      <div className="catalog-layout">
        <section className="catalog-pane" aria-label="Catalogue des compétences">
          <h3>Compétences</h3>
          {skillsRefreshing ? (
            <p role="status" className="catalog-caption">
              Actualisation des compétences…
            </p>
          ) : null}
          {skillsPage && skillsPage.items.length > 0 && skillsRead.state !== "error" ? (
            renderSkillsList(skillsPage)
          ) : skillsRefreshing && skillsPage ? (
            <div className="catalog-stack">
              <p className="space-empty-note">{emptySkillsLabel}</p>
              {debouncedSearch ? (
                <div className="space-actions">
                  <Button
                    className="control-button"
                    onPress={() => {
                      setSearch("");
                    }}
                  >
                    Effacer le filtre
                  </Button>
                </div>
              ) : null}
            </div>
          ) : (
            <>
              <QueryStateView
                reading={skillsRead}
                emptyCheck={(page) => page.items.length === 0}
                emptyLabel={emptySkillsLabel}
                loadingLabel="Chargement des compétences…"
                errorLabel="Impossible de charger les compétences."
                onRetry={refresh}
              >
                {(page) => renderSkillsList(page)}
              </QueryStateView>
              {skillsRead.state === "error" &&
              (skillPagination.cursor || skillPagination.history.length > 0) ? (
                <div
                  className="space-actions"
                  aria-label="Retour aux pages précédentes des compétences"
                  data-testid="studio-skills-error-pagination"
                >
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
                </div>
              ) : null}
              {debouncedSearch &&
              skillsRead.state === "ready" &&
              skillsRead.data.items.length === 0 ? (
                <div className="space-actions">
                  <Button
                    className="control-button"
                    data-testid="studio-clear-skills-filter"
                    onPress={() => {
                      setSearch("");
                    }}
                  >
                    Effacer le filtre
                  </Button>
                </div>
              ) : null}
            </>
          )}
          <SkillDraftEditor
            key={`${activeProject ?? "global"}:${activeDraftId}:${String(
              resumedDraft?.nonce ?? 0,
            )}`}
            draftId={activeDraftId}
            transport={transport}
            projectId={activeProject}
            readOnlySession={readOnlySession}
            resumedDraft={resumedDraft}
            initialReceiptId={initialReceiptId}
            {...(projectsDir.projects.length > 0 ? { availableProjects } : {})}
            onDirtyChange={setDraftEditorDirty}
            onResetNewDraft={() => {
              if (draftEditorDirty) {
                setPendingDraftSwitch({ kind: "new" });
                return;
              }
              applyDraftSwitch({ kind: "new" });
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
          {rolesPage && rolesPage.items.length > 0 && rolesRead.state !== "error" ? (
            renderRolesList(rolesPage)
          ) : rolesRefreshing && rolesPage ? (
            <div className="catalog-stack">
              <p className="space-empty-note">{emptyRolesLabel}</p>
              {debouncedSearch ? (
                <div className="space-actions">
                  <Button
                    className="control-button"
                    onPress={() => {
                      setSearch("");
                    }}
                  >
                    Effacer le filtre
                  </Button>
                </div>
              ) : null}
            </div>
          ) : (
            <>
              <QueryStateView
                reading={rolesRead}
                emptyCheck={(page) => page.items.length === 0}
                emptyLabel={emptyRolesLabel}
                loadingLabel="Chargement des rôles…"
                errorLabel="Impossible de charger les rôles."
                onRetry={refresh}
              >
                {(page) => renderRolesList(page)}
              </QueryStateView>
              {rolesRead.state === "error" &&
              (rolePagination.cursor || rolePagination.history.length > 0) ? (
                <div
                  className="space-actions"
                  aria-label="Retour aux pages précédentes des rôles"
                  data-testid="studio-roles-error-pagination"
                >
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
                </div>
              ) : null}
              {debouncedSearch &&
              rolesRead.state === "ready" &&
              rolesRead.data.items.length === 0 ? (
                <div className="space-actions">
                  <Button
                    className="control-button"
                    data-testid="studio-clear-roles-filter"
                    onPress={() => {
                      setSearch("");
                    }}
                  >
                    Effacer le filtre
                  </Button>
                </div>
              ) : null}
            </>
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
              value={eligibleRoleSkill ? skillRefKey(eligibleRoleSkill) : ""}
              onValueChange={(nextKey) => {
                if (!nextKey) {
                  setSelectedRoleSkill(null);
                  return;
                }
                const picked = roleSkillEntries.find((entry) => skillRefKey(entry) === nextKey);
                setSelectedRoleSkill(picked ?? null);
              }}
              clearable
              emptyMessage={`Aucune compétence publiée dans ${activeScopeSummary}.`}
            />
            {eligibleRoleSkill ? (
              <p className="catalog-caption" data-testid="role-selected-skill-summary">
                Référence retenue : {eligibleRoleSkill.id} (v
                {String(eligibleRoleSkill.version)},{" "}
                {scopeLabel(eligibleRoleSkill.namespace, activeProject, projectName)})
              </p>
            ) : resolvedRoleSkill !== null ? (
              <p
                className="catalog-caption"
                role="alert"
                data-testid="role-skill-ineligible-notice"
              >
                La compétence sélectionnée (« {resolvedRoleSkill.id} ») n’est plus publiée :
                choisissez une version publiée admissible avant de créer ce rôle.
              </p>
            ) : (
              <p className="catalog-caption" role="note" data-testid="role-skill-required-notice">
                Sélectionnez une compétence publiée associée pour créer ce brouillon de rôle.
              </p>
            )}
            <div className="space-actions">
              <Button
                className="control-button"
                isDisabled={
                  readOnlySession ||
                  busy ||
                  commandBlocked ||
                  !roleName.trim() ||
                  eligibleRoleSkill === null
                }
                onPress={() => {
                  if (readOnlySession || commandBlocked || !eligibleRoleSkill) return;
                  const trimmedRole = roleName.trim();
                  const skillDepRef = skillRefKey(eligibleRoleSkill);
                  void command.submit("CreateRoleDraft", {
                    projectId: activeProject,
                    payload: {
                      role_id: trimmedRole,
                      scope_kind: activeProject ? "project" : "global",
                      skills: [skillDepRef],
                      content: buildCanonicalRoleDocument(
                        trimmedRole,
                        roleLevel,
                        activeProject,
                        eligibleRoleSkill,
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
        open={pendingDraftSwitch !== null}
        title="Abandonner les modifications non enregistrées ?"
        description="Des modifications locales sont en cours dans le brouillon de compétence ouvert. Continuer remplacera le formulaire sans les enregistrer."
        confirmLabel="Abandonner et continuer"
        cancelLabel="Conserver le brouillon en cours"
        tone="warning"
        testId="draft-switch-confirm-dialog"
        onConfirm={() => {
          const action = pendingDraftSwitch;
          setPendingDraftSwitch(null);
          if (action) {
            applyDraftSwitch(action);
          }
        }}
        onCancel={() => {
          setPendingDraftSwitch(null);
        }}
      />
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
