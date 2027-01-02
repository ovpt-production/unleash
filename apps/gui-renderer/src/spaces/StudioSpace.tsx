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
  resolveAifmSkillsUrl,
  syncAifmSkills,
  type SyncedSkillsCatalog,
} from "../ipc/enterpriseCatalog";
import { parseUnleashRoute, pushUnleashRoute } from "../ipc/router";
import { useRuntimeContext } from "../ipc/runtimeContext";
import type { PersistentWorkspaceStatus, WebAuthStatus } from "../ipc/webBridge";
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
  syncUrlSearchParams,
  useProjectDirectory,
  useSpaceCommand,
  useUrlSearchParamSync,
} from "./shared";
import { t, useI18n, createLocalizedMap } from "../i18n";
import { UiDisclosure, UiDisclosureSummary } from "../components/ui/UiDisclosure";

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
const publicationLabels: ReadonlyMap<string, string> = createLocalizedMap([
  ["draft", "ui.components.workflows.workflowGraphModel.brouillon_57d2d7"],
  ["validated", "ui.spaces.StudioSpace.brouillon_valide_f555f2"],
  ["published", "ui.components.workflows.workflowGraphModel.publie_40c44c"],
  ["deprecated", "ui.components.workflows.workflowGraphModel.deprecie_00514b"],
  ["revoked", "ui.components.AgentGovernanceActions.revoque_4298ba"],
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
        ? t("ui.spaces.SkillDraftEditor.creation_consignee_977b7d")
        : decision === "reuse"
          ? t("ui.spaces.SkillDraftEditor.reutilisation_consignee_64071e")
          : t("ui.spaces.SkillDraftEditor.decision_de_decouverte_d8a990");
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
  {
    value: "role.verifier",
    get label() {
      return t("ui.components.HierarchyDiagram.verificateur_fad08d");
    },
  },
  { value: "role.documenter", label: "Documentaliste" },
];
const roleLevelOptions = [
  {
    value: "N",
    get label() {
      return t("ui.spaces.StudioSpace.n_execution_83ef05");
    },
  },
  { value: "N+1", label: "N+1 · Pilotage" },
  {
    value: "N+2",
    get label() {
      return t("ui.spaces.StudioSpace.n_2_strategie_881636");
    },
  },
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
  if (namespace === "global")
    return t("ui.components.AgentGovernanceActions.tous_les_projets_92b88c");
  if (namespace === projectId || namespace === "project")
    return projectName ?? t("topbar.activeProject");
  return t("ui.spaces.StudioSpace.portee_dediee_4b055f");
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
  const effectiveSession: WebAuthStatus | null | undefined =
    remoteSession ??
    (persistentWorkspace
      ? ({
          persistent_workspace: persistentWorkspace,
        } as WebAuthStatus)
      : null);
  return resolveAifmSkillsUrl(effectiveSession, syncedCatalog);
}

function isPaginationCursorRepeated(
  nextCursor: string | null,
  pagination: { readonly cursor: string | null; readonly history: readonly (string | null)[] },
): boolean {
  return (
    nextCursor !== null &&
    (nextCursor === pagination.cursor || pagination.history.includes(nextCursor))
  );
}

function extractRoleEvaluationReportId(ref: string | null | undefined): string | null {
  if (!ref) return null;
  const trimmed = ref.trim();
  const raw = trimmed.startsWith("evaluation-report:")
    ? trimmed.slice("evaluation-report:".length).trim()
    : trimmed;
  return isValidUuid(raw) ? raw : null;
}

function decodeRoleEvaluationVerdict(
  value: unknown,
  expectedReportId: string,
  expectedDraftId: string,
  expectedRevision: number,
): "passed" | "failed" | "unknown" {
  const rec = asOptionalRecord(value);
  if (!rec) return "unknown";
  const reportId = readOptionalString(rec, "evaluation_report_id");
  if (reportId !== null && reportId !== expectedReportId) return "unknown";
  const subjectKind = readOptionalString(rec, "subject_kind")?.trim().toLowerCase();
  if (subjectKind !== undefined && subjectKind !== "role_draft" && subjectKind !== "role") {
    return "unknown";
  }
  const subjectId = readOptionalString(rec, "subject_id");
  if (subjectId !== null && subjectId !== expectedDraftId) return "unknown";
  const draftRevision = readOptionalNumber(rec, "draft_revision");
  if (draftRevision !== null && draftRevision !== expectedRevision) return "unknown";
  const result = readOptionalString(rec, "result")?.trim().toLowerCase();
  if (result === "passed") return "passed";
  if (result === "failed") return "failed";
  const judgment = asOptionalRecord(rec.judgment);
  const verdict = judgment ? readOptionalString(judgment, "verdict")?.trim().toLowerCase() : null;
  if (verdict === "passed") return "passed";
  if (verdict === "failed") return "failed";
  const structural = asOptionalRecord(rec.structural_validation);
  if (structural && typeof structural.passed === "boolean") {
    return structural.passed ? "passed" : "failed";
  }
  return "unknown";
}

type RoleValidationVerdictState =
  | { readonly kind: "checking"; readonly revision: number }
  | { readonly kind: "failed"; readonly revision: number; readonly message: string }
  | {
      readonly kind: "error";
      readonly revision: number;
      readonly reportId: string | null;
      readonly message: string;
    };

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
  const { t } = useI18n();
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
  const [selectedRoleSkillState, setSelectedRoleSkillState] = useState<{
    readonly projectId: string | null;
    readonly entry: RegistryEntry;
  } | null>(null);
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
  const [roleValidationVerdictByDraft, setRoleValidationVerdictByDraft] = useState<
    ReadonlyMap<string, RoleValidationVerdictState>
  >(() => new Map());
  const [roleQuickNoticeByDraft, setRoleQuickNoticeByDraft] = useState<ReadonlyMap<string, string>>(
    () => new Map(),
  );
  const [quickRolePublishDraftId, setQuickRolePublishDraftId] = useState<string | null>(null);
  const [pendingLifecycleAction, setPendingLifecycleAction] = useState<{
    readonly op: "DeprecateSkillVersion" | "RevokeSkillVersion";
    readonly projectId: string | null;
    readonly entry: RegistryEntry;
    readonly reason: string;
  } | null>(null);
  const syncSeqRef = useRef(0);
  const manualSyncSeqRef = useRef(0);
  const syncAbortRef = useRef<AbortController | null>(null);
  const mountedRef = useRef(true);
  const isMounted = useCallback((): boolean => mountedRef.current, []);
  const quickRolePublishInFlightRef = useRef<string | null>(null);
  const roleValidationCheckSeqRef = useRef<Map<string, number>>(new Map());
  const roleValidationPromiseRef = useRef<Map<string, Promise<boolean>>>(new Map());

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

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
    manualSyncSeqRef.current += 1;
    setSyncing(false);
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
              : t("ui.spaces.StudioSpace.impossible_de_lire_les_compe_807c14"),
          );
        }
        setSyncedLoading(false);
        setModeResolved(true);
      });
    return () => {
      controller.abort();
    };
  }, [isEnterpriseSession, recordCatalogOutcome, shouldProbeSyncedSkills, t]);

  useEffect(() => {
    return loadSyncedSkills();
  }, [loadSyncedSkills]);

  // M321 (UC-UNLEASH-018) : rafraîchir automatiquement les compétences AIFM au retour sur l’onglet.
  useEffect(() => {
    if (!shouldProbeSyncedSkills || typeof window === "undefined") return;
    let lastAutoRefreshAt = Date.now();
    const triggerRefresh = () => {
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      const now = Date.now();
      if (now - lastAutoRefreshAt < 15_000) return;
      lastAutoRefreshAt = now;
      loadSyncedSkills();
    };
    window.addEventListener("focus", triggerRefresh);
    document.addEventListener("visibilitychange", triggerRefresh);
    return () => {
      window.removeEventListener("focus", triggerRefresh);
      document.removeEventListener("visibilitychange", triggerRefresh);
    };
  }, [loadSyncedSkills, shouldProbeSyncedSkills]);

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
    const manualSeq = manualSyncSeqRef.current + 1;
    manualSyncSeqRef.current = manualSeq;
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
          err instanceof Error
            ? err.message
            : t("ui.spaces.StudioSpace.impossible_de_synchroniser_l_014915"),
        );
      })
      .finally(() => {
        if (manualSyncSeqRef.current === manualSeq) {
          setSyncing(false);
        }
        // AUI-3413 : unifier la fin des états de lecture et d'actualisation, y compris sur erreur.
        if (syncSeqRef.current === seq) {
          setSyncedLoading(false);
          setModeResolved(true);
        }
      });
  }, [readOnlySession, recordCatalogOutcome, runtime.remoteSession?.csrf_token, syncing, t]);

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
  const activeProjectRef = useRef(activeProject);
  activeProjectRef.current = activeProject;
  const projectName = projectsDir.selectedProject?.name ?? null;

  useEffect(() => {
    setSkillPagination({ cursor: null, history: [] });
    setRolePagination({ cursor: null, history: [] });
    setSelectedRoleSkillState(null);
    setPendingLifecycleAction(null);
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
  const verifyRoleValidationVerdict = useCallback(
    (
      draftUuid: string,
      reportId: string | null,
      validatedRev: number,
      targetProjectId: string | null,
    ): Promise<boolean> => {
      const nextSeq = (roleValidationCheckSeqRef.current.get(draftUuid) ?? 0) + 1;
      roleValidationCheckSeqRef.current.set(draftUuid, nextSeq);
      setValidatedRoleRevisionByDraft((prev) => {
        if (!prev.has(draftUuid)) return prev;
        const next = new Map(prev);
        next.delete(draftUuid);
        return next;
      });
      if (!reportId) {
        setRoleValidationVerdictByDraft((prev) => {
          const next = new Map(prev);
          next.set(draftUuid, {
            kind: "error",
            revision: validatedRev,
            reportId: null,
            message: t("ui.spaces.SkillDraftEditor.aucun_identifiant_de_rapport_e9afe7"),
          });
          return next;
        });
        const failed = Promise.resolve(false);
        roleValidationPromiseRef.current.set(draftUuid, failed);
        return failed;
      }
      setRoleValidationVerdictByDraft((prev) => {
        const next = new Map(prev);
        next.set(draftUuid, { kind: "checking", revision: validatedRev });
        return next;
      });
      const checkPromise = transport
        .executeQuery("GetEvaluationReport", {
          project_id: targetProjectId,
          payload: { evaluation_report_id: reportId },
        })
        .then(
          (response) => {
            if (!mountedRef.current) return false;
            if (roleValidationCheckSeqRef.current.get(draftUuid) !== nextSeq) return false;
            if (activeProjectRef.current !== targetProjectId) return false;
            const verdict = decodeRoleEvaluationVerdict(
              response.result,
              reportId,
              draftUuid,
              validatedRev,
            );
            if (verdict === "passed") {
              setValidatedRoleRevisionByDraft((prev) => {
                const next = new Map(prev);
                next.set(draftUuid, validatedRev);
                return next;
              });
              setRoleValidationVerdictByDraft((prev) => {
                if (!prev.has(draftUuid)) return prev;
                const next = new Map(prev);
                next.delete(draftUuid);
                return next;
              });
              return true;
            }
            if (verdict === "failed") {
              setRoleValidationVerdictByDraft((prev) => {
                const next = new Map(prev);
                next.set(draftUuid, {
                  kind: "failed",
                  revision: validatedRev,
                  message: t("ui.spaces.SkillDraftEditor.la_verification_du_brouillon_41ac9e"),
                });
                return next;
              });
              return false;
            }
            setRoleValidationVerdictByDraft((prev) => {
              const next = new Map(prev);
              next.set(draftUuid, {
                kind: "error",
                revision: validatedRev,
                reportId,
                message: t("ui.spaces.SkillDraftEditor.le_verdict_du_rapport_de_val_8c932a"),
              });
              return next;
            });
            return false;
          },
          () => {
            if (!mountedRef.current) return false;
            if (roleValidationCheckSeqRef.current.get(draftUuid) !== nextSeq) return false;
            setRoleValidationVerdictByDraft((prev) => {
              const next = new Map(prev);
              next.set(draftUuid, {
                kind: "error",
                revision: validatedRev,
                reportId,
                message: t("ui.spaces.SkillDraftEditor.impossible_de_lire_le_rappor_f65259"),
              });
              return next;
            });
            return false;
          },
        );
      roleValidationPromiseRef.current.set(draftUuid, checkPromise);
      return checkPromise;
    },
    [t, transport],
  );
  const command = useSpaceCommand(transport, (operation, receipt) => {
    if (operation === "ValidateRole") {
      if (receipt.state === "completed") {
        const reportId = extractRoleEvaluationReportId(receipt.result_ref);
        void verifyRoleValidationVerdict(
          receipt.aggregate_id,
          reportId,
          receipt.new_revision,
          activeProjectRef.current,
        );
      } else {
        roleValidationPromiseRef.current.set(receipt.aggregate_id, Promise.resolve(false));
        setValidatedRoleRevisionByDraft((prev) => {
          if (!prev.has(receipt.aggregate_id)) return prev;
          const next = new Map(prev);
          next.delete(receipt.aggregate_id);
          return next;
        });
      }
    } else if (operation === "PublishRoleVersion" && receipt.state === "completed") {
      setValidatedRoleRevisionByDraft((prev) => {
        const next = new Map(prev);
        next.delete(receipt.aggregate_id);
        return next;
      });
      setRoleValidationVerdictByDraft((prev) => {
        if (!prev.has(receipt.aggregate_id)) return prev;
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

  const selectedRoleSkill =
    selectedRoleSkillState !== null && selectedRoleSkillState.projectId === activeProject
      ? selectedRoleSkillState.entry
      : null;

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

  const activePendingLifecycleAction =
    pendingLifecycleAction !== null && pendingLifecycleAction.projectId === activeProject
      ? pendingLifecycleAction
      : null;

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
        description: t("ui.components.workflows.VisualWorkflowEditor.version_p0_p1_14d284", {
          p0: String(entry.version),
          p1: scopeLabel(entry.namespace, activeProject, projectName),
        }),
        keywords: [entry.id, entry.namespace, `v${String(entry.version)}`],
      })),
    [activeProject, projectName, roleSkillEntries, t],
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
          title={t("ui.spaces.StudioSpace.atelier_competences_e72167")}
          description={t("ui.spaces.StudioSpace.verification_du_mode_de_gest_90f585")}
        />
        <p
          role="status"
          className="space-muted"
          data-testid="studio-alert-chargement-du-catalogue-de-c"
        >
          {t("ui.spaces.StudioSpace.chargement_du_catalogue_de_c_79573f")}{" "}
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
      ? t("ui.spaces.StudioSpace.chargement_des_competences_ff88a2")
      : isErrorWithoutData
        ? t("ui.spaces.StudioSpace.lecture_impossible_f1df6b")
        : isWriteFailed
          ? syncedTimestamp
            ? t("ui.spaces.StudioSpace.echec_d_enregistrement_pvc_c_e7680d", {
                p0: syncedTimestamp,
              })
            : t("ui.spaces.StudioSpace.echec_d_enregistrement_pvc_a22840")
          : isOfflineFallback
            ? syncedTimestamp
              ? `Cache PVC hors-ligne · ${syncedTimestamp}`
              : "Cache PVC hors-ligne"
            : syncError !== null && syncedCatalog !== null
              ? syncedTimestamp
                ? t("ui.spaces.StudioSpace.actualisation_en_echec_copie_89b34d", {
                    p0: syncedTimestamp,
                  })
                : t("ui.spaces.StudioSpace.actualisation_en_echec_e9625a")
              : isLocalCopyOnly
                ? syncedTimestamp
                  ? t("ui.spaces.StudioSpace.copie_pvc_locale_p0_be5ee6", { p0: syncedTimestamp })
                  : t("ui.spaces.StudioSpace.copie_pvc_locale_c034fb")
                : isLiveSuccess
                  ? syncedTimestamp
                    ? t("ui.spaces.StudioSpace.synchronise_p0_d6f108", { p0: syncedTimestamp })
                    : t("ui.spaces.StudioSpace.synchronise_aifm_85ceca")
                  : syncedTimestamp
                    ? t("ui.spaces.StudioSpace.catalogue_vide_p0_7cf26f", { p0: syncedTimestamp })
                    : t("ui.spaces.StudioSpace.aucune_competence_synchronis_3f6c5a");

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
          title={t("ui.spaces.StudioSpace.competences_synchronisees_ai_dd00bc")}
          description={t("ui.spaces.StudioSpace.competences_metier_publiees__04edbf")}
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
                <span>
                  {syncing
                    ? t("ui.spaces.StudioSpace.synchronisation_en_cours")
                    : t("ui.components.HierarchyPanel.actualiser_9d3b2a")}
                </span>
              </Button>
              {aifmSkillsUrl ? (
                <a
                  href={aifmSkillsUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="control-button control-button-primary"
                  data-testid="aifm-skills-external-cta"
                >
                  <span>{t("ui.spaces.StudioSpace.ouvrir_l_atelier_competences_b3fe31")}</span>
                  <ExternalLink size={14} strokeWidth={1.85} aria-hidden="true" />
                </a>
              ) : null}
            </>
          }
        />

        {checkedTimestamp && checkedTimestamp !== syncedTimestamp ? (
          <p className="catalog-caption" data-testid="aifm-skills-check-timestamp">
            {t("ui.spaces.StudioSpace.contenu_mis_a_jour_le_6f49b3")}{" "}
            {syncedTimestamp ?? "date inconnue"}{" "}
            {t("ui.spaces.StudioSpace.dernier_controle_le_a7a632")} {checkedTimestamp}
          </p>
        ) : null}

        {readOnlySession ? (
          <p className="catalog-caption" role="note" data-testid="aifm-skills-readonly-note">
            {t("ui.spaces.StudioSpace.mode_consultation_vous_pouve_365021")}{" "}
          </p>
        ) : null}

        {syncedSkillsList.length > 0 || search.trim().length > 0 ? (
          <section
            className="catalog-pane"
            aria-label={t("ui.spaces.StudioSpace.rechercher_une_competence_sy_bc6b92")}
          >
            <label className="space-field">
              <span>{t("ui.spaces.StudioSpace.rechercher_une_competence_837997")}</span>
              <input
                type="search"
                className="control-input"
                placeholder={t("ui.spaces.StudioSpace.filtrer_par_nom_ou_declenche_a82a90")}
                value={search}
                onChange={(event) => {
                  setSearch(event.currentTarget.value);
                }}
                data-testid="studio-input-item-l1057"
              />
            </label>
            {isTruncated ? (
              <p className="catalog-caption" role="note" data-testid="aifm-skills-truncated-notice">
                {upstreamTotal !== null && upstreamTotal > syncedSkillsList.length
                  ? t("ui.spaces.StudioSpace.catalogue_partiel_p0_compete_1ca93e", {
                      p0: String(syncedSkillsList.length),
                      p1: String(upstreamTotal),
                    })
                  : t("ui.spaces.StudioSpace.catalogue_partiel_seules_les_201ab5", {
                      p0: String(syncedSkillsList.length),
                    })}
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
                t("ui.spaces.StudioSpace.la_sauvegarde_des_nouvelles__32e4f5")}
              {syncedTimestamp
                ? t("ui.spaces.StudioSpace.derniere_copie_confirmee_p0_4b950e", {
                    p0: syncedTimestamp,
                  })
                : ""}
              {syncedCatalog?.skills_dir
                ? t("ui.spaces.StudioSpace.repertoire_p0_cb89d0", { p0: syncedCatalog.skills_dir })
                : ""}
            </span>
          </div>
        ) : null}

        {syncError ? (
          <div className="space-warning-box" role="alert" data-testid="studio-alert-item-l1104">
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
                {t("ui.spaces.StudioSpace.la_competence_demandee_24782e")} {selectedSkillId}{" "}
                {t("ui.spaces.StudioSpace.est_introuvable_dans_le_cata_e4842f")}{" "}
              </span>
              <Button
                className="control-button"
                onPress={() => {
                  handleSelectSyncedSkill(null);
                }}
                data-testid="studio-btn-revenir-au-catalogue"
              >
                {t("ui.spaces.StudioSpace.revenir_au_catalogue_f91707")}{" "}
              </Button>
            </div>
          ) : !selectedExistsInFiltered ? (
            <div
              className="space-warning-box"
              role="status"
              data-testid="aifm-skill-filtered-out-notice"
            >
              <span>
                {t("ui.spaces.StudioSpace.la_competence_29127e")} {selectedSkillId}{" "}
                {t("ui.spaces.StudioSpace.est_presente_dans_le_catalog_a33a69")} {search.trim()} ».
              </span>
              <Button
                className="control-button"
                onPress={() => {
                  setSearch("");
                }}
                data-testid="studio-btn-effacer-le-filtre"
              >
                {t("ui.components.AgentTreePanel.effacer_le_filtre_46f23a")}{" "}
              </Button>
            </div>
          ) : null
        ) : null}

        {isInitialLoading ? (
          <p
            role="status"
            className="space-muted"
            data-testid="studio-alert-chargement-des-competences-s"
          >
            {t("ui.spaces.StudioSpace.chargement_des_competences_s_b4a7d9")}{" "}
          </p>
        ) : isErrorWithoutData ? (
          <div className="catalog-pane" data-testid="aifm-skills-read-error" role="alert">
            <p className="space-muted">
              {syncedCatalog?.warning ??
                syncError ??
                t("ui.spaces.StudioSpace.impossible_de_lire_la_copie__a7e860")}
            </p>
            <div className="space-actions">
              <Button
                className="control-button"
                isDisabled={syncing}
                onPress={handleManualSync}
                data-testid="studio-btn-reessayer-la-lecture"
              >
                {t("ui.components.ProviderProfilesPanel.reessayer_la_lecture_709fcc")}{" "}
              </Button>
            </div>
          </div>
        ) : syncedSkillsList.length === 0 ? (
          <div className="catalog-pane" data-testid="aifm-skills-empty">
            <EmptyState
              icon={<Sparkles size={20} strokeWidth={1.75} />}
              title={t("ui.spaces.StudioSpace.aucune_competence_publiee_po_3dcea4")}
              description={t("ui.spaces.StudioSpace.creez_et_publiez_vos_compete_8a178b")}
              action={
                aifmSkillsUrl ? (
                  <a
                    href={aifmSkillsUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="control-button control-button-primary"
                    data-testid="studio-link-item-l1175"
                  >
                    <span>{t("ui.spaces.StudioSpace.ouvrir_l_atelier_competences_b3fe31")}</span>
                    <ExternalLink size={14} strokeWidth={1.85} aria-hidden="true" />
                  </a>
                ) : undefined
              }
              testId="studio-empty-aucune-competence-publiee-po"
            />
          </div>
        ) : filteredSyncedSkills.length === 0 ? (
          <div className="catalog-stack">
            <p className="space-muted" data-testid="aifm-skills-search-empty">
              {isTruncated
                ? `Aucune compétence ne correspond à « ${search.trim()} » parmi les ${String(syncedSkillsList.length)} compétences chargées${upstreamTotal !== null && upstreamTotal > syncedSkillsList.length ? ` (catalogue partiel sur ${String(upstreamTotal)})` : " (catalogue partiel)"}.`
                : t("ui.spaces.StudioSpace.aucune_competence_synchronis_c61125", {
                    p0: search.trim(),
                  })}
            </p>
            <div className="space-actions">
              <Button
                className="control-button"
                onPress={() => {
                  setSearch("");
                }}
                data-testid="studio-btn-effacer-le-filtre-2"
              >
                {t("ui.components.AgentTreePanel.effacer_le_filtre_46f23a")}{" "}
              </Button>
            </div>
          </div>
        ) : (
          <ul
            className="aifm-skills-grid"
            aria-label={t("ui.spaces.StudioSpace.competences_synchronisees_ai_712477")}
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
                        <span className="catalog-caption">
                          {t("ui.components.VersionBadge.version_2da600")} {entry.version}
                        </span>
                      </div>
                      <span className="badge badge-success" data-testid="studio-badge-aifm">
                        AIFM
                      </span>
                    </div>
                    {entry.description ? (
                      <p className="space-subtitle">{entry.description}</p>
                    ) : null}
                    {entry.triggers.length > 0 ? (
                      <div
                        className="provider-badges"
                        aria-label={t("ui.spaces.StudioSpace.declencheurs_aeedf5")}
                      >
                        {entry.triggers.map((trigger) => (
                          <span
                            key={trigger}
                            className="badge"
                            data-testid="studio-badge-item-l1239"
                          >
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
                        <span>{t("ui.spaces.StudioSpace.utiliser_dans_le_chat_dfef6c")}</span>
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
                        data-testid="studio-btn-masquer-les-consignes"
                      >
                        {expanded
                          ? t("ui.spaces.StudioSpace.masquer_les_consignes_bf6908")
                          : t("ui.spaces.StudioSpace.voir_les_consignes_7067f0")}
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
                          <p className="catalog-caption">
                            {t("ui.spaces.StudioSpace.aucune_consigne_markdown_ren_879022")}
                          </p>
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
                      {entry.version > 0
                        ? t("ui.spaces.StudioSpace.version_p0_f9bb8b", {
                            p0: String(entry.version),
                          })
                        : ""}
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
                      data-testid="studio-btn-voir-les-consignes-et-le-con"
                    >
                      {t("ui.spaces.StudioSpace.voir_les_consignes_et_le_con_949a2c")}{" "}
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
                        {t("ui.spaces.StudioSpace.reprendre_le_brouillon_8e72e8")}{" "}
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
                  <CatalogDetails
                    title={t("ui.spaces.StudioSpace.gerer_p0_version_p1_511aa8", {
                      p0: entry.id,
                      p1: String(entry.version),
                    })}
                  >
                    {isRevoked ? (
                      <p className="catalog-caption" role="note">
                        {t("ui.spaces.StudioSpace.cette_version_est_revoquee_e_65b966")}{" "}
                      </p>
                    ) : (
                      <div className="catalog-stack">
                        {isDeprecated ? (
                          <p className="catalog-caption" role="note">
                            {t("ui.spaces.StudioSpace.version_deja_depreciee_seule_592219")}{" "}
                          </p>
                        ) : null}
                        <label className="space-field">
                          <span>{t("ui.spaces.StudioSpace.motif_de_l_operation_f82ce9")}</span>
                          <input
                            className="control-input"
                            value={customReason}
                            disabled={readOnlySession || busy || commandBlocked}
                            placeholder={t(
                              "ui.spaces.StudioSpace.ex_remplacee_par_la_version__09599c",
                            )}
                            onChange={(event) => {
                              const nextValue = event.currentTarget.value;
                              setLifecycleReasons((prev) => {
                                const next = new Map(prev);
                                next.set(key, nextValue);
                                return next;
                              });
                            }}
                            data-testid="studio-input-item-l1399"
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
                                  projectId: activeProject,
                                  entry,
                                  reason:
                                    customReason.trim() || "Dépréciation demandée depuis l’atelier",
                                });
                              }}
                              data-testid="studio-btn-deprecier-la-version"
                            >
                              {t("ui.spaces.StudioSpace.deprecier_la_version_6316ae")}{" "}
                            </Button>
                          ) : null}
                          <Button
                            className="control-button"
                            isDisabled={readOnlySession || busy || commandBlocked}
                            onPress={() => {
                              if (readOnlySession || !entry.aggregateId) return;
                              setPendingLifecycleAction({
                                op: "RevokeSkillVersion",
                                projectId: activeProject,
                                entry,
                                reason:
                                  customReason.trim() || "Révocation demandée depuis l’atelier",
                              });
                            }}
                            data-testid="studio-btn-revoquer-la-version"
                          >
                            {t("ui.spaces.StudioSpace.revoquer_la_version_568d29")}{" "}
                          </Button>
                        </div>
                      </div>
                    )}
                  </CatalogDetails>
                ) : null}
                <CatalogDetails title={t("topbar.technicalDetails")}>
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
          <div
            className="space-actions"
            aria-label={t("ui.spaces.StudioSpace.pagination_des_competences_991f6f")}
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
                data-testid="studio-btn-page-precedente"
              >
                {t("ui.components.TimelinePanel.page_precedente_9e15de")}{" "}
              </Button>
            ) : null}
            {skillPagination.cursor ? (
              <Button
                className="control-button"
                onPress={() => {
                  setSkillPagination({ cursor: null, history: [] });
                }}
                data-testid="studio-btn-premiere-page"
              >
                {t("ui.components.ProviderProfilesPanel.premiere_page_809f48")}{" "}
              </Button>
            ) : null}
            {page.nextCursor && !isPaginationCursorRepeated(page.nextCursor, skillPagination) ? (
              <Button
                className="control-button"
                onPress={() => {
                  const next = page.nextCursor;
                  if (!next || isPaginationCursorRepeated(next, skillPagination)) return;
                  setSkillPagination((prev) => ({
                    cursor: next,
                    history: [...prev.history, prev.cursor],
                  }));
                }}
                data-testid="studio-btn-page-suivante"
              >
                {t("ui.components.TimelinePanel.page_suivante_86b1be")}{" "}
              </Button>
            ) : null}
            {isPaginationCursorRepeated(page.nextCursor, skillPagination) ? (
              <span
                className="catalog-caption"
                role="status"
                data-testid="studio-skills-cursor-repeated-notice"
              >
                {t("ui.spaces.StudioSpace.curseur_pagination_inchange")}
              </span>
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
            const roleVerdictState = entry.aggregateId
              ? (roleValidationVerdictByDraft.get(entry.aggregateId) ?? null)
              : null;
            const roleQuickNotice = entry.aggregateId
              ? (roleQuickNoticeByDraft.get(entry.aggregateId) ?? null)
              : null;
            const lifecycleOpen = openRoleLifecycleKey === key;
            return (
              <li key={key} className="exploration-card">
                <div className="catalog-row">
                  <div className="catalog-row-name">
                    <strong>{entry.id}</strong>
                    <span className="catalog-caption">
                      {entry.version > 0
                        ? t("ui.spaces.StudioSpace.version_p0_f9bb8b", {
                            p0: String(entry.version),
                          })
                        : ""}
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
                        data-testid="studio-btn-voir-le-role-et-ses-autorisa"
                      >
                        {t("ui.spaces.StudioSpace.voir_le_role_et_ses_autorisa_059199")}{" "}
                      </Button>
                      {isRoleDraft && !readOnlySession ? (
                        <Button
                          className="control-button control-button-primary"
                          data-testid={`role-validate-and-publish-${entry.aggregateId}`}
                          isPending={quickRolePublishDraftId === entry.aggregateId}
                          isDisabled={busy || commandBlocked || quickRolePublishDraftId !== null}
                          onPress={() => {
                            const draftUuid = entry.aggregateId;
                            if (
                              !draftUuid ||
                              busy ||
                              commandBlocked ||
                              quickRolePublishInFlightRef.current !== null
                            ) {
                              return;
                            }
                            quickRolePublishInFlightRef.current = draftUuid;
                            setQuickRolePublishDraftId(draftUuid);
                            setOpenRoleLifecycleKey(key);
                            setRoleQuickNoticeByDraft((prev) => {
                              if (!prev.has(draftUuid)) return prev;
                              const next = new Map(prev);
                              next.delete(draftUuid);
                              return next;
                            });
                            const targetProject = activeProject;
                            void (async () => {
                              try {
                                let receiptIdToUse = selectedRoleReceiptId || "";
                                if (!receiptIdToUse && targetProject) {
                                  const discoverCmdId = newUuid();
                                  const newReceiptId = newUuid();
                                  const decisionCmdId = newUuid();
                                  try {
                                    const discoverRec = await transport.submitCommand(
                                      "DiscoverResources",
                                      {
                                        command_id: discoverCmdId,
                                        project_id: targetProject,
                                        aggregate_id: draftUuid,
                                        expected_revision: 0,
                                        payload: { query: entry.id, resource_kind: "role" },
                                      },
                                    );
                                    if (
                                      !isMounted() ||
                                      activeProjectRef.current !== targetProject ||
                                      discoverRec.state !== "completed" ||
                                      discoverRec.command_id !== discoverCmdId ||
                                      discoverRec.aggregate_id !== draftUuid
                                    ) {
                                      if (isMounted()) {
                                        setRoleQuickNoticeByDraft((prev) => {
                                          const next = new Map(prev);
                                          next.set(
                                            draftUuid,
                                            t("m321.studio.inlineDiscoveryError"),
                                          );
                                          return next;
                                        });
                                      }
                                      return;
                                    }
                                    const rec = await transport.submitCommand(
                                      "RecordDiscoveryDecision",
                                      {
                                        command_id: decisionCmdId,
                                        project_id: targetProject,
                                        aggregate_id: newReceiptId,
                                        expected_revision: 0,
                                        payload: {
                                          kind: "role",
                                          candidate: entry.id,
                                          decision: "create_new",
                                          source: "studio_inline",
                                        },
                                      },
                                    );
                                    const refPrefix = "discovery-receipt:";
                                    const refMismatch =
                                      rec.result_ref?.startsWith(refPrefix) === true &&
                                      rec.result_ref.slice(refPrefix.length).trim() !==
                                        rec.aggregate_id;
                                    if (
                                      !isMounted() ||
                                      activeProjectRef.current !== targetProject ||
                                      rec.state !== "completed" ||
                                      rec.command_id !== decisionCmdId ||
                                      rec.aggregate_id !== newReceiptId ||
                                      !isValidUuid(rec.aggregate_id) ||
                                      refMismatch
                                    ) {
                                      if (isMounted()) {
                                        setRoleQuickNoticeByDraft((prev) => {
                                          const next = new Map(prev);
                                          next.set(
                                            draftUuid,
                                            t("m321.studio.inlineDiscoveryError"),
                                          );
                                          return next;
                                        });
                                      }
                                      return;
                                    }
                                    receiptIdToUse = rec.aggregate_id;
                                    setRoleReceiptByDraft((prev) => {
                                      const next = new Map(prev);
                                      next.set(draftUuid, receiptIdToUse);
                                      return next;
                                    });
                                  } catch {
                                    if (isMounted()) {
                                      setRoleQuickNoticeByDraft((prev) => {
                                        const next = new Map(prev);
                                        next.set(draftUuid, t("m321.studio.inlineDiscoveryError"));
                                        return next;
                                      });
                                    }
                                    return;
                                  }
                                }
                                let publishRevision = effectiveRoleRevision;
                                if (!roleValidated) {
                                  roleValidationPromiseRef.current.delete(draftUuid);
                                  const valReceipt = await command.submitReceipt("ValidateRole", {
                                    projectId: targetProject,
                                    aggregateId: draftUuid,
                                    expectedRevision: effectiveRoleRevision,
                                    payload: {},
                                  });
                                  if (
                                    !isMounted() ||
                                    activeProjectRef.current !== targetProject ||
                                    !valReceipt ||
                                    valReceipt.state !== "completed"
                                  ) {
                                    return;
                                  }
                                  const verdictPassed = await (roleValidationPromiseRef.current.get(
                                    draftUuid,
                                  ) ?? Promise.resolve(false));
                                  if (
                                    !isMounted() ||
                                    activeProjectRef.current !== targetProject ||
                                    !verdictPassed
                                  ) {
                                    return;
                                  }
                                  publishRevision = valReceipt.new_revision;
                                }
                                if (!isMounted() || activeProjectRef.current !== targetProject) {
                                  return;
                                }
                                await command.submit("PublishRoleVersion", {
                                  projectId: targetProject,
                                  aggregateId: draftUuid,
                                  expectedRevision: publishRevision,
                                  payload: receiptIdToUse
                                    ? { discovery_receipt_id: receiptIdToUse }
                                    : {},
                                });
                              } finally {
                                quickRolePublishInFlightRef.current = null;
                                if (isMounted()) {
                                  setQuickRolePublishDraftId(null);
                                }
                              }
                            })();
                          }}
                        >
                          {t("m321.studio.roleValidateAndPublish")}
                        </Button>
                      ) : null}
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
                      <UiDisclosure
                        className="catalog-details"
                        open={lifecycleOpen}
                        data-testid={`role-draft-lifecycle-${entry.aggregateId}`}
                        onToggle={(event) => {
                          setOpenRoleLifecycleKey(event.currentTarget.open ? key : null);
                        }}
                      >
                        <UiDisclosureSummary data-testid="studio-disclosure-valider-et-publier">
                          {t("ui.spaces.StudioSpace.valider_et_publier_714b57")} {entry.id}
                        </UiDisclosureSummary>
                        <div className="catalog-details-body">
                          <CatalogSteps
                            label={t("ui.spaces.StudioSpace.etapes_de_publication_du_rol_2094a9", {
                              p0: entry.id,
                            })}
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
                              {t("ui.spaces.StudioSpace.verifier_le_brouillon_de_rol_8260ba")}{" "}
                            </Button>
                          </div>
                          {roleQuickNotice ? (
                            <div
                              className="space-error-box"
                              role="alert"
                              data-testid={`role-quick-discovery-error-${entry.aggregateId}`}
                            >
                              <span>{roleQuickNotice}</span>
                            </div>
                          ) : null}
                          {roleVerdictState?.kind === "checking" ? (
                            <p
                              className="catalog-caption"
                              role="status"
                              data-testid={`role-validation-checking-${entry.aggregateId}`}
                            >
                              {t(
                                "ui.spaces.SkillDraftEditor.verification_du_verdict_du_r_832e37",
                              )}{" "}
                            </p>
                          ) : roleVerdictState?.kind === "failed" ? (
                            <div
                              className="space-error-box"
                              role="alert"
                              data-testid={`role-validation-failed-${entry.aggregateId}`}
                            >
                              <span>{roleVerdictState.message}</span>
                            </div>
                          ) : roleVerdictState?.kind === "error" ? (
                            <div
                              className="space-error-box"
                              role="alert"
                              data-testid={`role-validation-error-${entry.aggregateId}`}
                            >
                              <span>{roleVerdictState.message}</span>
                              {roleVerdictState.reportId ? (
                                <Button
                                  className="control-button"
                                  onPress={() => {
                                    if (!entry.aggregateId) return;
                                    void verifyRoleValidationVerdict(
                                      entry.aggregateId,
                                      roleVerdictState.reportId,
                                      roleVerdictState.revision,
                                      activeProject,
                                    );
                                  }}
                                  data-testid={`role-validation-retry-${entry.aggregateId}`}
                                >
                                  {t(
                                    "ui.spaces.SkillDraftEditor.relire_le_rapport_de_validat_ca1f23",
                                  )}{" "}
                                </Button>
                              ) : null}
                            </div>
                          ) : !roleValidated ? (
                            <p className="catalog-caption" role="note">
                              {t("ui.spaces.StudioSpace.verifiez_d_abord_cette_revis_be18a7")}{" "}
                            </p>
                          ) : null}
                          {activeProject ? (
                            <SmartField
                              label={t("ui.spaces.StudioSpace.recu_de_decouverte_pour_p0_96b49b", {
                                p0: entry.id,
                              })}
                              options={roleReceiptChoices}
                              placeholder={t(
                                "ui.spaces.StudioSpace.requis_avant_publication_cho_903201",
                              )}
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
                              emptyMessage={t(
                                "ui.spaces.StudioSpace.aucun_recu_de_decouverte_dan_9b4824",
                              )}
                              testId="studio-field-recu-de-decouverte-pour-p0"
                            />
                          ) : (
                            <p className="catalog-caption" role="note">
                              {t("ui.spaces.StudioSpace.selectionnez_un_projet_pour__927651")}{" "}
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
                              {t("ui.spaces.StudioSpace.publier_le_role_f0570b")}{" "}
                            </Button>
                          </div>
                        </div>
                      </UiDisclosure>
                    ) : null}
                  </>
                ) : null}
              </li>
            );
          })}
        </ul>
        {page.nextCursor || rolePagination.cursor ? (
          <div
            className="space-actions"
            aria-label={t("ui.spaces.StudioSpace.pagination_des_roles_0fed8e")}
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
                data-testid="studio-btn-page-precedente-2"
              >
                {t("ui.components.TimelinePanel.page_precedente_9e15de")}{" "}
              </Button>
            ) : null}
            {rolePagination.cursor ? (
              <Button
                className="control-button"
                onPress={() => {
                  setRolePagination({ cursor: null, history: [] });
                }}
                data-testid="studio-btn-premiere-page-2"
              >
                {t("ui.components.ProviderProfilesPanel.premiere_page_809f48")}{" "}
              </Button>
            ) : null}
            {page.nextCursor && !isPaginationCursorRepeated(page.nextCursor, rolePagination) ? (
              <Button
                className="control-button"
                onPress={() => {
                  const next = page.nextCursor;
                  if (!next || isPaginationCursorRepeated(next, rolePagination)) return;
                  setRolePagination((prev) => ({
                    cursor: next,
                    history: [...prev.history, prev.cursor],
                  }));
                }}
                data-testid="studio-btn-page-suivante-2"
              >
                {t("ui.components.TimelinePanel.page_suivante_86b1be")}{" "}
              </Button>
            ) : null}
            {isPaginationCursorRepeated(page.nextCursor, rolePagination) ? (
              <span
                className="catalog-caption"
                role="status"
                data-testid="studio-roles-cursor-repeated-notice"
              >
                {t("ui.spaces.StudioSpace.curseur_pagination_inchange")}
              </span>
            ) : null}
          </div>
        ) : null}
      </>
    );
  }

  // AUI-4855 : nommer explicitement la portée consultée (projet ou globale).
  const activeScopeSummary = activeProject
    ? projectName
      ? t("ui.spaces.StudioSpace.le_projet_p0_63b2fe", { p0: projectName })
      : "le projet actif"
    : t("ui.spaces.StudioSpace.la_portee_globale_tous_les_p_1b88f0");
  const emptySkillsLabel = debouncedSearch
    ? t("ui.spaces.StudioSpace.aucune_competence_correspond_ab6481")
    : t("ui.spaces.StudioSpace.aucune_competence_dans_p0_bd88fa", { p0: activeScopeSummary });
  const emptyRolesLabel = debouncedSearch
    ? t("ui.spaces.StudioSpace.aucun_role_correspondant_a70590")
    : t("ui.spaces.StudioSpace.aucun_role_dans_p0_a63a8b", { p0: activeScopeSummary });

  return (
    <section className="catalog-page exploration-page studio-page" aria-labelledby={headingId}>
      <CatalogHeader
        id={headingId}
        title={t("ui.spaces.StudioSpace.atelier_competences_e72167")}
        description={t("ui.spaces.StudioSpace.preparez_les_consignes_que_v_a495ae")}
        actions={
          <Button
            className="control-button"
            onPress={refresh}
            data-testid="studio-btn-actualiser-le-registre"
          >
            {t("ui.spaces.StudioSpace.actualiser_le_registre_6086b1")}{" "}
          </Button>
        }
      />
      <section
        className="catalog-pane"
        aria-label={t("ui.spaces.StudioSpace.recherche_dans_le_registre_a58ee3")}
      >
        <SmartField
          label={t("ui.spaces.StudioSpace.rechercher_une_competence_ou_cf3081")}
          value={search}
          onValueChange={setSearch}
          options={names}
          allowCustomValue
          clearable
          testId="studio-field-rechercher-une-competence-ou"
        />
        <p className="catalog-caption" data-testid="studio-active-scope">
          {t("ui.spaces.StudioSpace.portee_consultee_fe96d7")}{" "}
          {activeProject
            ? (projectName ?? t("topbar.activeProject"))
            : t("ui.spaces.StudioSpace.tous_les_projets_portee_glob_bbb4d6")}
        </p>
      </section>
      <div className="catalog-layout">
        <section
          className="catalog-pane"
          aria-label={t("ui.spaces.StudioSpace.catalogue_des_competences_6278c6")}
        >
          <h3>{t("nav.enterprise.skills")}</h3>
          {skillsRefreshing ? (
            <p
              role="status"
              className="catalog-caption"
              data-testid="studio-alert-actualisation-des-competence"
            >
              {t("ui.spaces.StudioSpace.actualisation_des_competence_aa42a0")}{" "}
            </p>
          ) : null}
          {skillsPage && skillsPage.items.length > 0 && skillsRead.state !== "error" ? (
            renderSkillsList(skillsPage)
          ) : skillsRefreshing && skillsPage ? (
            <div className="catalog-stack">
              <p className="space-empty-note" data-testid="studio-view-item-l1874">
                {emptySkillsLabel}
              </p>
              {debouncedSearch ? (
                <div className="space-actions">
                  <Button
                    className="control-button"
                    onPress={() => {
                      setSearch("");
                    }}
                    data-testid="studio-btn-effacer-le-filtre-3"
                  >
                    {t("ui.components.AgentTreePanel.effacer_le_filtre_46f23a")}{" "}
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
                loadingLabel={t("ui.spaces.StudioSpace.chargement_des_competences_ff88a2")}
                errorLabel={t("ui.spaces.StudioSpace.impossible_de_charger_les_co_213f9f")}
                onRetry={refresh}
                testId="studio-query-item-l1890"
              >
                {(page) => renderSkillsList(page)}
              </QueryStateView>
              {skillsRead.state === "error" &&
              (skillPagination.cursor || skillPagination.history.length > 0) ? (
                <div
                  className="space-actions"
                  aria-label={t("ui.spaces.StudioSpace.retour_aux_pages_precedentes_02ec54")}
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
                      data-testid="studio-btn-page-precedente-3"
                    >
                      {t("ui.components.TimelinePanel.page_precedente_9e15de")}{" "}
                    </Button>
                  ) : null}
                  {skillPagination.cursor ? (
                    <Button
                      className="control-button"
                      onPress={() => {
                        setSkillPagination({ cursor: null, history: [] });
                      }}
                      data-testid="studio-btn-premiere-page-3"
                    >
                      {t("ui.components.ProviderProfilesPanel.premiere_page_809f48")}{" "}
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
                    {t("ui.components.AgentTreePanel.effacer_le_filtre_46f23a")}{" "}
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

        <section
          className="catalog-pane"
          aria-label={t("ui.spaces.StudioSpace.catalogue_des_roles_772fe8")}
        >
          <h3>{t("ui.spaces.StudioSpace.roles_df3183")}</h3>
          {rolesRefreshing ? (
            <p
              role="status"
              className="catalog-caption"
              data-testid="studio-alert-actualisation-des-roles"
            >
              {t("ui.spaces.StudioSpace.actualisation_des_roles_9bb477")}{" "}
            </p>
          ) : null}
          {rolesPage && rolesPage.items.length > 0 && rolesRead.state !== "error" ? (
            renderRolesList(rolesPage)
          ) : rolesRefreshing && rolesPage ? (
            <div className="catalog-stack">
              <p className="space-empty-note" data-testid="studio-view-item-l1986">
                {emptyRolesLabel}
              </p>
              {debouncedSearch ? (
                <div className="space-actions">
                  <Button
                    className="control-button"
                    onPress={() => {
                      setSearch("");
                    }}
                    data-testid="studio-btn-effacer-le-filtre-4"
                  >
                    {t("ui.components.AgentTreePanel.effacer_le_filtre_46f23a")}{" "}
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
                loadingLabel={t("ui.spaces.AgentDelegationForm.chargement_des_roles_a26c21")}
                errorLabel={t("ui.spaces.StudioSpace.impossible_de_charger_les_ro_8d2341")}
                onRetry={refresh}
                testId="studio-query-item-l2002"
              >
                {(page) => renderRolesList(page)}
              </QueryStateView>
              {rolesRead.state === "error" &&
              (rolePagination.cursor || rolePagination.history.length > 0) ? (
                <div
                  className="space-actions"
                  aria-label={t("ui.spaces.StudioSpace.retour_aux_pages_precedentes_713e06")}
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
                      data-testid="studio-btn-page-precedente-4"
                    >
                      {t("ui.components.TimelinePanel.page_precedente_9e15de")}{" "}
                    </Button>
                  ) : null}
                  {rolePagination.cursor ? (
                    <Button
                      className="control-button"
                      onPress={() => {
                        setRolePagination({ cursor: null, history: [] });
                      }}
                      data-testid="studio-btn-premiere-page-4"
                    >
                      {t("ui.components.ProviderProfilesPanel.premiere_page_809f48")}{" "}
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
                    {t("ui.components.AgentTreePanel.effacer_le_filtre_46f23a")}{" "}
                  </Button>
                </div>
              ) : null}
            </>
          )}
          <CatalogDetails title={t("ui.spaces.StudioSpace.nouveau_role_76c33a")}>
            <SmartField
              label={t("ui.spaces.StudioSpace.nom_du_role_12e3de")}
              options={roleSuggestions}
              value={roleName}
              onValueChange={setRoleName}
              allowCustomValue
              testId="studio-field-nom-du-role"
            />
            <SmartField
              label={t("ui.components.HierarchyInspector.niveau_hierarchique_713918")}
              options={roleLevelOptions}
              value={roleLevel}
              onValueChange={(next) => {
                if (next === "N" || next === "N+1" || next === "N+2") {
                  setRoleLevel(next);
                }
              }}
              testId="studio-field-niveau-hierarchique"
            />
            <SmartField
              label={t("ui.spaces.StudioSpace.competence_associee_914c34")}
              options={skillOptions}
              value={eligibleRoleSkill ? skillRefKey(eligibleRoleSkill) : ""}
              onValueChange={(nextKey) => {
                if (!nextKey) {
                  setSelectedRoleSkillState(null);
                  return;
                }
                const picked = roleSkillEntries.find((entry) => skillRefKey(entry) === nextKey);
                setSelectedRoleSkillState(
                  picked ? { projectId: activeProject, entry: picked } : null,
                );
              }}
              clearable
              emptyMessage={t("ui.spaces.StudioSpace.aucune_competence_publiee_da_a4e41f", {
                p0: activeScopeSummary,
              })}
              testId="studio-field-competence-associee"
            />
            {eligibleRoleSkill ? (
              <p className="catalog-caption" data-testid="role-selected-skill-summary">
                {t("ui.spaces.StudioSpace.reference_retenue_2a6ab0")} {eligibleRoleSkill.id} (v
                {String(eligibleRoleSkill.version)},{" "}
                {scopeLabel(eligibleRoleSkill.namespace, activeProject, projectName)})
              </p>
            ) : resolvedRoleSkill !== null ? (
              <p
                className="catalog-caption"
                role="alert"
                data-testid="role-skill-ineligible-notice"
              >
                {t("ui.spaces.StudioSpace.la_competence_selectionnee_965814")}{" "}
                {resolvedRoleSkill.id}{" "}
                {t("ui.spaces.StudioSpace.n_est_plus_publiee_choisisse_86c7f5")}{" "}
              </p>
            ) : (
              <p className="catalog-caption" role="note" data-testid="role-skill-required-notice">
                {t("ui.spaces.StudioSpace.selectionnez_une_competence__3a6f5e")}{" "}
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
                data-testid="studio-btn-creer-le-brouillon-de-role"
              >
                {t("ui.spaces.StudioSpace.creer_le_brouillon_de_role_8a3c1f")}{" "}
              </Button>
            </div>
          </CatalogDetails>
        </section>
      </div>
      <InlineConfirmDialog
        open={pendingDraftSwitch !== null}
        title={t("ui.spaces.StudioSpace.abandonner_les_modifications_a41ff1")}
        description={t("ui.spaces.StudioSpace.des_modifications_locales_so_b3929f")}
        confirmLabel={t("ui.spaces.StudioSpace.abandonner_et_continuer_ad8cc2")}
        cancelLabel={t("ui.spaces.StudioSpace.conserver_le_brouillon_en_co_946762")}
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
          const action = pendingDraftSwitch;
          setPendingDraftSwitch(null);
          if (action?.kind === "popstate") {
            syncUrlSearchParams({
              skillSearch: search.trim() || null,
              draft: resumedDraft?.id ?? null,
              receipt: initialReceiptId,
            });
          }
        }}
      />
      <InlineConfirmDialog
        open={activePendingLifecycleAction !== null}
        title={
          activePendingLifecycleAction?.op === "RevokeSkillVersion"
            ? t("ui.spaces.StudioSpace.revoquer_cette_version_de_co_5d8d78")
            : t("ui.spaces.StudioSpace.deprecier_cette_version_de_c_2fe0fc")
        }
        description={
          activePendingLifecycleAction
            ? activePendingLifecycleAction.op === "RevokeSkillVersion"
              ? t("ui.spaces.StudioSpace.action_irreversible_la_compe_c8823e", {
                  p0: activePendingLifecycleAction.entry.id,
                  p1: String(activePendingLifecycleAction.entry.version),
                  p2: scopeLabel(
                    activePendingLifecycleAction.entry.namespace,
                    activeProject,
                    projectName,
                  ),
                  p3: activePendingLifecycleAction.reason,
                })
              : t("ui.spaces.StudioSpace.la_competence_p0_version_p1__6980da", {
                  p0: activePendingLifecycleAction.entry.id,
                  p1: String(activePendingLifecycleAction.entry.version),
                  p2: scopeLabel(
                    activePendingLifecycleAction.entry.namespace,
                    activeProject,
                    projectName,
                  ),
                  p3: activePendingLifecycleAction.reason,
                })
            : ""
        }
        confirmLabel={
          activePendingLifecycleAction?.op === "RevokeSkillVersion"
            ? t("ui.spaces.StudioSpace.confirmer_la_revocation_c21887")
            : t("ui.spaces.StudioSpace.confirmer_la_depreciation_d3e5b3")
        }
        tone={activePendingLifecycleAction?.op === "RevokeSkillVersion" ? "danger" : "warning"}
        isPending={busy}
        testId="skill-lifecycle-confirm-dialog"
        onConfirm={() => {
          const action = activePendingLifecycleAction;
          setPendingLifecycleAction(null);
          if (!action?.entry.aggregateId || action.projectId !== activeProject || readOnlySession) {
            return;
          }
          setSelectedVersion(action.entry.aggregateId);
          void command.submit(action.op, {
            projectId: action.projectId,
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
        requireDiagnosticMode
        spaceId="skills"
        transport={transport}
        projectId={activeProject}
        defaultAggregateId={target?.aggregateId ?? activeDraftId}
      />
    </section>
  );
}
