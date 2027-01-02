// SPDX-License-Identifier: Apache-2.0

import { useCallback, useContext, useEffect, useId, useMemo, useRef, useState } from "react";
import { Button } from "react-aria-components";
import { DiffAndReportPanel } from "../components/DiffAndReportPanel";
import { buildUnleashToScribeDeepLink } from "../components/suite/ovptSuiteContext";
import { SmartField } from "../components/SmartField";
import { pushUnleashRoute } from "../ipc/router";
import { newUuid } from "../ipc/uuid";
import { buildInitialReportAst, buildTenThousandLineDiff } from "../data/m0Fixtures";
import { decodeWorkspaceDiffOutcome } from "../ipc/connectedProjections";
import { ProjectContext } from "../ipc/projectContext";
import type {
  DiffDocument,
  GuiQueryInput,
  MarkdownDocumentAst,
  QueryResponse,
  TransportAdapter,
} from "../ipc/types";
import { isWorkspaceScopedMultiTenant, useRuntimeContext } from "../ipc/runtimeContext";
import { useIpcRead } from "../ipc/useIpcRead";
import { connectorProviderLabel } from "./ConnectorSetup";
import { KnowledgeDiscovery } from "./KnowledgeDiscovery";
import { KnowledgeIndexAction } from "./KnowledgeIndexAction";
import "./explorationV2.css";
import {
  CatalogDetails,
  CatalogHeader,
  CatalogMeta,
  CatalogStatus,
  branchLabel,
  dateLabel,
  fileLabel,
} from "./catalogPresentation";
import {
  QueryStateView,
  asOptionalRecord,
  decodeRecordList,
  isValidUuid,
  readOptionalNumber,
  readOptionalString,
  readString,
  readUrlSearchParam,
  useProjectDirectory,
  useUrlSearchParamSync,
} from "./shared";
import { t, useI18n, createLocalizedMap } from "../i18n";
import { UiDisclosure, UiDisclosureSummary } from "../components/ui/UiDisclosure";

// AUI-0785 : seuls les types réellement distincts renvoyés par le service figurent dans le filtre
// (`relation` et `symbol` sont tous deux projetés comme `symbol` côté daemon).
const kindLabels: ReadonlyMap<string, string> = createLocalizedMap([
  ["document", "ui.spaces.KnowledgeSpace.document_e214b8"],
  ["symbol", "ui.spaces.KnowledgeSpace.symbole_1030a1"],
  ["snapshot", "ui.spaces.KnowledgeSpace.version_capturee_8d1fb7"],
  ["artifact", "ui.spaces.KnowledgeSpace.espace_de_travail_24aa02"],
]);

// AUI-0791 : traduction française des valeurs internes de provenance et de confiance.
const confidenceLabels: ReadonlyMap<string, string> = createLocalizedMap([
  ["verified", "ui.spaces.KnowledgeSpace.verifiee_3fd060"],
  ["inferred", "ui.spaces.KnowledgeSpace.deduite_8fd2ce"],
  ["unverified", "ui.spaces.KnowledgeSpace.non_verifiee_2e3ee6"],
]);
const sourceKindLabels: ReadonlyMap<string, string> = createLocalizedMap([
  ["source_snapshot", "ui.spaces.KnowledgeSpace.capture_de_source_7e0b26"],
  ["workspace", "ui.spaces.KnowledgeSpace.espace_de_travail_24aa02"],
  ["discovery_receipt", "ui.spaces.KnowledgeSpace.recu_de_decouverte_452c6b"],
  ["registry_entry", "ui.spaces.KnowledgeSpace.entree_de_registre_b3f964"],
  ["aifm_cdr_artifact", "ui.spaces.KnowledgeSpace.document_aifm_assaini_059a7f"],
  ["local_repo", "ui.spaces.KnowledgeSpace.depot_local_d15034"],
  ["artifact", "ui.spaces.KnowledgeSpace.artefact_c6fe33"],
]);

const KNOWLEDGE_VIEW_STATE_KEY = "unleash.knowledge.viewState.v1";

type SavedKnowledgeViewState = {
  readonly projectId: string | null;
  readonly query: string;
  readonly kind: string;
  readonly cursor: string | null;
  readonly cursorHistory: readonly (string | null)[];
  readonly resourcesOpen: boolean;
};

function normalizeKindParam(raw: string | null): string {
  if (!raw || raw === "all") return "all";
  if (raw === "relation") return "symbol";
  return kindLabels.has(raw) ? raw : "all";
}

function readSavedKnowledgeState(): SavedKnowledgeViewState | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.sessionStorage.getItem(KNOWLEDGE_VIEW_STATE_KEY);
    if (!raw) return null;
    const rec = asOptionalRecord(JSON.parse(raw));
    if (!rec) return null;
    const projectId =
      typeof rec.projectId === "string" && rec.projectId.length > 0 ? rec.projectId : null;
    const query = typeof rec.query === "string" ? rec.query : "";
    const kind = normalizeKindParam(typeof rec.kind === "string" ? rec.kind : null);
    const cursor = typeof rec.cursor === "string" && rec.cursor.length > 0 ? rec.cursor : null;
    const cursorHistory = Array.isArray(rec.cursorHistory)
      ? rec.cursorHistory.filter(
          (entry): entry is string | null =>
            entry === null || (typeof entry === "string" && entry.length > 0),
        )
      : [];
    const resourcesOpen = rec.resourcesOpen === true;
    return { projectId, query, kind, cursor, cursorHistory, resourcesOpen };
  } catch {
    return null;
  }
}

function writeSavedKnowledgeState(state: SavedKnowledgeViewState): void {
  if (typeof window === "undefined") return;
  try {
    window.sessionStorage.setItem(KNOWLEDGE_VIEW_STATE_KEY, JSON.stringify(state));
  } catch {
    // Stockage de session indisponible
  }
}

function knowledgeDisplayTitle(title: string, sourceKind: string | null): string {
  const trimmed = title.trim();
  if (sourceKind === "discovery_receipt") {
    if (trimmed === "create")
      return t("ui.spaces.KnowledgeSpace.decision_de_creation_consign_bd82cb");
    if (trimmed === "reuse")
      return t("ui.spaces.KnowledgeSpace.decision_de_reutilisation_co_06b542");
    return t("ui.spaces.KnowledgeSpace.decision_de_decouverte_consi_6bcf80");
  }
  if (trimmed.startsWith("/")) {
    const base = trimmed.split("/").filter(Boolean).at(-1);
    if (base) return t("ui.spaces.KnowledgeSpace.depot_local_p0_edbb12", { p0: base });
  }
  return trimmed || t("ui.spaces.KnowledgeSpace.entree_sans_titre_f1e4a5");
}

const SAFE_AIFM_DOC_ID_RE = /^[A-Za-z0-9._-]{2,128}$/;
const SOURCE_REF_AIFM_DOC_RE = /^(?:aifm_doc:|aifm:\/\/docs?\/)([A-Za-z0-9._-]{2,128})$/;

function extractAifmDocId(
  record: Record<string, unknown>,
  provenance: Record<string, unknown> | null,
  sourceRef: string | null,
): string | null {
  const direct =
    readOptionalString(record, "aifm_doc_id") ??
    (provenance ? readOptionalString(provenance, "aifm_doc_id") : null);
  if (direct && SAFE_AIFM_DOC_ID_RE.test(direct.trim())) {
    return direct.trim();
  }
  if (sourceRef) {
    const match = SOURCE_REF_AIFM_DOC_RE.exec(sourceRef.trim());
    if (match?.[1]) {
      return match[1];
    }
  }
  return null;
}

function buildScribeDocumentUrl(
  scribePublicUrl: string,
  docId: string,
  options?: { readonly workspace?: string | null; readonly lang?: string | null },
): string {
  const built = buildUnleashToScribeDeepLink(scribePublicUrl, {
    docId,
    workspace: options?.workspace ?? null,
    lang: options?.lang ?? null,
  });
  if (built) return built;
  const base = scribePublicUrl.replace(/\/+$/, "");
  return `${base}/doc/${encodeURIComponent(docId)}?from=unleash&doc=${encodeURIComponent(docId)}`;
}

function decodeKnowledge(value: unknown) {
  const page = asOptionalRecord(value);
  return {
    entries: decodeRecordList(value, ["entries", "items", "results"]).map((record, index) => {
      const provenance = asOptionalRecord(record.provenance);
      const source = provenance
        ? readOptionalString(provenance, "source_ref")
        : readOptionalString(record, "provenance_ref");
      return {
        id: readString(record, "entry_id", readString(record, "id", String(index))),
        title: readString(record, "title", "Entrée sans titre"),
        freshness: readString(record, "freshness", "unknown"),
        kind: readString(record, "kind", "document"),
        confidence: readOptionalString(record, "confidence"),
        source,
        sourceKind: provenance ? readOptionalString(provenance, "source_kind") : null,
        digest: provenance ? readOptionalString(provenance, "digest") : null,
        observedAt: provenance ? readOptionalNumber(provenance, "observed_at_ms") : null,
        aifmDocId: extractAifmDocId(record, provenance, source),
      };
    }),
    freshness: page ? readOptionalString(page, "freshness_status") : null,
    coverage: page ? readOptionalString(page, "coverage_status") : null,
    limitations:
      page && Array.isArray(page.limitations)
        ? page.limitations.filter((item): item is string => typeof item === "string")
        : [],
    nextCursor: page ? readOptionalString(page, "next_cursor") : null,
  };
}

type KnowledgeData = ReturnType<typeof decodeKnowledge>;

function decodeWorktrees(value: unknown) {
  return decodeRecordList(value, ["items", "worktrees"]).map((record, index) => ({
    path: readString(record, "path", String(index)),
    branch: readString(record, "branch_ref", "Sans branche"),
    dirty: readString(record, "dirty", "unknown"),
  }));
}

type ConnectedResourceRow = {
  readonly id: string;
  readonly title: string;
  readonly source: string;
  readonly access: string | null;
};

type ResourcesPage = {
  readonly items: readonly ConnectedResourceRow[];
  readonly nextCursor: string | null;
};

function decodeResources(value: unknown): ResourcesPage {
  const page = asOptionalRecord(value);
  const items = decodeRecordList(value, ["resources", "items"]).map((record, index) => ({
    id: readString(record, "resource_id", String(index)),
    title: readString(record, "title", readString(record, "path", "Ressource")),
    source: readString(record, "provider_kind", readString(record, "source", "")),
    access: readOptionalString(record, "access_state"),
  }));
  return {
    items,
    nextCursor: page ? readOptionalString(page, "next_cursor") : null,
  };
}

type ConnectorAccountSummary = {
  readonly id: string;
  readonly provider: string;
  readonly status: string;
  readonly alias: string | null;
};

const MAX_CONNECTOR_ACCOUNT_PAGES = 20;

type DecodedConnectorAccounts = {
  readonly active: readonly ConnectorAccountSummary[];
  readonly expired: readonly ConnectorAccountSummary[];
};

function decodeConnectorAccountsGrouped(value: unknown): DecodedConnectorAccounts {
  const activeById = new Map<string, ConnectorAccountSummary>();
  const expiredById = new Map<string, ConnectorAccountSummary>();
  for (const record of decodeRecordList(value, ["accounts", "connectors", "items"])) {
    const id = readOptionalString(record, "account_id");
    if (!id) continue;
    const status = readString(record, "status", "unknown");
    const alias =
      readOptionalString(record, "tenant_or_workspace_id") ??
      readOptionalString(record, "principal_subject_id") ??
      readOptionalString(record, "profile_ref");
    const summary: ConnectorAccountSummary = {
      id,
      provider: readString(record, "provider", "unknown"),
      status,
      alias,
    };
    if (status === "active" || status === "connected") {
      if (!activeById.has(id)) activeById.set(id, summary);
    } else if (
      status === "reauth_required" ||
      status === "expired" ||
      status === "token_expired" ||
      status === "error" ||
      status === "needs_reauth"
    ) {
      if (!expiredById.has(id)) expiredById.set(id, summary);
    }
  }
  return {
    active: [...activeById.values()],
    expired: [...expiredById.values()],
  };
}

// AUI-0788 : pagine ListConnectorAccounts via next_cursor afin d'exposer tous les comptes actifs.
async function loadAllConnectorAccountPages(
  transport: TransportAdapter,
  firstRequest: GuiQueryInput,
  current: () => boolean,
): Promise<QueryResponse> {
  const firstReply = await transport.executeQuery("ListConnectorAccounts", firstRequest);
  if (!current()) return firstReply;
  const firstPage = asOptionalRecord(firstReply.result);
  let nextCursor = firstPage ? readOptionalString(firstPage, "next_cursor") : null;
  if (!nextCursor) return firstReply;

  const collected: Record<string, unknown>[] = [
    ...decodeRecordList(firstReply.result, ["accounts", "connectors", "items"]),
  ];
  const seenIds = new Set<string>(
    collected.flatMap((record) => {
      const id = readOptionalString(record, "account_id");
      return id ? [id] : [];
    }),
  );
  const seenCursors = new Set<string>();
  let lastReply = firstReply;

  for (let page = 1; page < MAX_CONNECTOR_ACCOUNT_PAGES && nextCursor !== null; page += 1) {
    if (seenCursors.has(nextCursor)) break;
    seenCursors.add(nextCursor);
    const reply = await transport.executeQuery("ListConnectorAccounts", {
      ...firstRequest,
      payload: { ...firstRequest.payload, opaque_cursor: nextCursor },
    });
    if (!current()) return firstReply;
    lastReply = reply;
    for (const record of decodeRecordList(reply.result, ["accounts", "connectors", "items"])) {
      const id = readOptionalString(record, "account_id");
      if (id && seenIds.has(id)) continue;
      if (id) seenIds.add(id);
      collected.push(record);
    }
    const pageRec = asOptionalRecord(reply.result);
    nextCursor = pageRec ? readOptionalString(pageRec, "next_cursor") : null;
  }

  return {
    ...lastReply,
    result: {
      accounts: collected,
      next_cursor: nextCursor,
    },
  };
}

function IndexStatus({ data }: { data: KnowledgeData }) {
  useI18n();
  if (data.freshness === "unavailable" || data.coverage === "unavailable")
    return (
      <CatalogStatus
        label={t("ui.spaces.KnowledgeSpace.index_indisponible_583b56")}
        tone="attention"
      />
    );
  if (data.freshness === "stale")
    return (
      <CatalogStatus
        label={t("ui.spaces.KnowledgeSpace.index_a_actualiser_6f3522")}
        tone="attention"
      />
    );
  if (data.coverage === "partial")
    return (
      <CatalogStatus label={t("ui.spaces.KnowledgeSpace.index_partiel_743859")} tone="attention" />
    );
  if (data.freshness === "fresh")
    return (
      <CatalogStatus label={t("ui.spaces.KnowledgeSpace.index_a_jour_19f044")} tone="success" />
    );
  return (
    <CatalogStatus label={t("ui.spaces.KnowledgeSpace.fraicheur_de_l_index_inconnu_5e59cf")} />
  );
}

const EMPTY_ACCOUNTS_REQ: GuiQueryInput = { project_id: null, payload: {} };

export function KnowledgeSpace({
  transport,
  diff: providedDiff,
  reportAst: providedAst,
  demoMode = false,
  daemonReady = true,
}: {
  transport: TransportAdapter;
  diff?: DiffDocument | null;
  reportAst?: MarkdownDocumentAst | null;
  demoMode?: boolean;
  daemonReady?: boolean;
}) {
  const { locale } = useI18n();
  const kindOptions = [
    { value: "all", label: t("ui.spaces.KnowledgeSpace.tous_les_types_5a6be2") },
    ...[...kindLabels.entries()].map(([value, label]) => ({ value, label })),
  ];
  const [renewingAccountId, setRenewingAccountId] = useState<string | null>(null);
  const [reauthNotice, setReauthNotice] = useState<string | null>(null);
  const headingId = useId();
  const runtime = useRuntimeContext();
  const { scribePublicUrl } = runtime;
  const readOnlySession = runtime.remoteSession?.read_only === true;
  const projectCtx = useContext(ProjectContext);
  // AUI-4693 : compteurs de relance indépendants pour la recherche, les documents connectés et Git.
  const [searchAttempt, setSearchAttempt] = useState(0);
  const [resourcesAttempt, setResourcesAttempt] = useState(0);
  const [gitAttempt, setGitAttempt] = useState(0);

  const [initialDiscoveryOpen] = useState(() => readUrlSearchParam("openDiscovery") === "1");
  const [returnDraftId] = useState<string | null>(() => {
    const raw = readUrlSearchParam("returnDraft");
    return raw && isValidUuid(raw) ? raw : null;
  });

  const [resourcesOpen, setResourcesOpen] = useState(() => {
    const urlVal = readUrlSearchParam("knowledgeResources");
    if (urlVal !== null) return urlVal === "1";
    return readSavedKnowledgeState()?.resourcesOpen ?? false;
  });

  const [search, setSearch] = useState<{
    query: string;
    kind: string;
    cursor: string | null;
    cursorHistory: readonly (string | null)[];
    cursorProjectId: string | null;
  }>(() => {
    const saved = readSavedKnowledgeState();
    const urlQ = readUrlSearchParam("q");
    const urlKind = readUrlSearchParam("kind");
    const query = urlQ ?? saved?.query ?? "";
    const kind = urlKind !== null ? normalizeKindParam(urlKind) : (saved?.kind ?? "all");
    const initialCtxProject = projectCtx?.projectId ?? null;
    if (
      saved !== null &&
      saved.projectId !== null &&
      (initialCtxProject === null || saved.projectId === initialCtxProject) &&
      saved.query === query &&
      saved.kind === kind
    ) {
      return {
        query,
        kind,
        cursor: saved.cursor,
        cursorHistory: saved.cursorHistory,
        cursorProjectId: saved.projectId,
      };
    }
    return {
      query,
      kind,
      cursor: null,
      cursorHistory: [],
      cursorProjectId: initialCtxProject,
    };
  });
  const { query, kind, cursor, cursorHistory, cursorProjectId } = search;
  const [debouncedQuery, setDebouncedQuery] = useState(() => query.trim());
  // AUI-4694 : conserver un cliché de requête figé tant que l'index est annoncé indisponible.
  const [committedFilter, setCommittedFilter] = useState<{
    readonly query: string;
    readonly kind: string;
  }>(() => ({ query: query.trim(), kind }));

  const [selectedConnectorAccountId, setSelectedConnectorAccountId] = useState<string | null>(null);
  const [resourcesPagination, setResourcesPagination] = useState<{
    readonly projectId: string | null;
    readonly accountId: string | null;
    readonly cursor: string | null;
    readonly history: readonly (string | null)[];
  }>({ projectId: null, accountId: null, cursor: null, history: [] });

  // AUI-0789 : temporiser la requête normalisée pour éviter une requête et un flash par frappe.
  useEffect(() => {
    const normalized = query.trim();
    if (normalized === debouncedQuery) return;
    if (normalized === "") {
      setDebouncedQuery("");
      return;
    }
    const timer = window.setTimeout(() => {
      setDebouncedQuery(normalized);
    }, 150);
    return () => {
      window.clearTimeout(timer);
    };
  }, [debouncedQuery, query]);

  useUrlSearchParamSync({
    q: query.trim() || null,
    kind: kind === "all" ? null : kind,
    knowledgeResources: resourcesOpen ? "1" : null,
  });

  const demoDiff = useMemo(() => (demoMode ? buildTenThousandLineDiff(40) : null), [demoMode]);
  const demoAst = useMemo(() => (demoMode ? buildInitialReportAst() : null), [demoMode]);
  const projectsDir = useProjectDirectory(transport, null, 0, daemonReady);
  const activeProject = projectsDir.selectedProjectId;
  const activeRepoId = projectsDir.selectedWorkspaceId
    ? projectsDir.selectedWorkspaceRepoId
    : (projectsDir.selectedProject?.repositories[0]?.repoId ?? null);

  // AUI-4482 : réinitialiser la pagination lorsque le projet actif change, sans jamais envoyer le curseur d'un autre projet.
  const prevActiveProjectRef = useRef<string | null>(activeProject);
  useEffect(() => {
    if (!activeProject) return;
    const prev = prevActiveProjectRef.current;
    prevActiveProjectRef.current = activeProject;
    if (prev !== null && prev !== activeProject) {
      setSearch((current) => ({
        ...current,
        cursor: null,
        cursorHistory: [],
        cursorProjectId: activeProject,
      }));
      return;
    }
    if (cursorProjectId !== activeProject) {
      setSearch((current) => ({
        ...current,
        cursor: null,
        cursorHistory: [],
        cursorProjectId: activeProject,
      }));
    }
  }, [activeProject, cursorProjectId]);

  const effectiveCursor = cursorProjectId === activeProject ? cursor : null;
  const effectiveCursorHistory = useMemo(
    () => (cursorProjectId === activeProject ? cursorHistory : []),
    [activeProject, cursorHistory, cursorProjectId],
  );

  // AUI-0787 & AUI-4482 : conserver l'état (avec portée projet et pile de pages) hors URL.
  useEffect(() => {
    if (!activeProject) return;
    writeSavedKnowledgeState({
      projectId: activeProject,
      query,
      kind,
      cursor: effectiveCursor,
      cursorHistory: effectiveCursorHistory,
      resourcesOpen,
    });
  }, [activeProject, effectiveCursor, effectiveCursorHistory, kind, query, resourcesOpen]);

  const searchReq = useMemo<GuiQueryInput | null>(
    () =>
      daemonReady && activeProject
        ? {
            project_id: activeProject,
            payload: {
              query: committedFilter.query,
              ...(committedFilter.kind !== "all" ? { kinds: [committedFilter.kind] } : {}),
              ...(effectiveCursor ? { opaque_cursor: effectiveCursor } : {}),
            },
          }
        : null,
    [activeProject, committedFilter.kind, committedFilter.query, daemonReady, effectiveCursor],
  );

  // AUI-0788 : ne charger les comptes connecteurs qu'à l'ouverture de « Documents connectés » (P1-UI-04),
  // en paginant toutes les pages via next_cursor pour ne masquer aucun compte actif.
  const workspaceScoped = isWorkspaceScopedMultiTenant(runtime);
  const connectorAccountsRead = useIpcRead(
    transport,
    "ListConnectorAccounts",
    resourcesOpen && daemonReady && activeProject && !workspaceScoped ? EMPTY_ACCOUNTS_REQ : null,
    decodeConnectorAccountsGrouped,
    resourcesAttempt,
    loadAllConnectorAccountPages,
  );
  const activeAccounts = useMemo(
    () =>
      workspaceScoped
        ? []
        : connectorAccountsRead.state === "ready"
          ? connectorAccountsRead.data.active
          : (connectorAccountsRead.previousData?.active ?? []),
    [connectorAccountsRead, workspaceScoped],
  );
  const expiredAccounts = useMemo(
    () =>
      workspaceScoped
        ? []
        : connectorAccountsRead.state === "ready"
          ? connectorAccountsRead.data.expired
          : (connectorAccountsRead.previousData?.expired ?? []),
    [connectorAccountsRead, workspaceScoped],
  );
  const effectiveConnectorAccountId = useMemo(() => {
    if (
      selectedConnectorAccountId &&
      activeAccounts.some((acc) => acc.id === selectedConnectorAccountId)
    ) {
      return selectedConnectorAccountId;
    }
    return activeAccounts[0]?.id ?? null;
  }, [activeAccounts, selectedConnectorAccountId]);

  const resourcesPaginationMatchesScope =
    resourcesPagination.projectId === activeProject &&
    resourcesPagination.accountId === effectiveConnectorAccountId;
  const effectiveResourcesCursor = resourcesPaginationMatchesScope
    ? resourcesPagination.cursor
    : null;
  const effectiveResourcesHistory = resourcesPaginationMatchesScope
    ? resourcesPagination.history
    : [];

  useEffect(() => {
    setResourcesPagination((prev) =>
      prev.projectId === activeProject &&
      prev.accountId === effectiveConnectorAccountId &&
      prev.cursor === null &&
      prev.history.length === 0
        ? prev
        : {
            projectId: activeProject,
            accountId: effectiveConnectorAccountId,
            cursor: null,
            history: [],
          },
    );
  }, [activeProject, effectiveConnectorAccountId]);

  const noActiveConnectorAccounts =
    workspaceScoped || (connectorAccountsRead.state === "ready" && activeAccounts.length === 0);

  const resourcesReq = useMemo<GuiQueryInput | null>(() => {
    if (!resourcesOpen || !daemonReady || !activeProject) return null;
    if (!workspaceScoped && connectorAccountsRead.state === "loading") return null;
    if (noActiveConnectorAccounts) return null;
    return {
      project_id: activeProject,
      payload: {
        ...(effectiveConnectorAccountId
          ? { connector_account_id: effectiveConnectorAccountId }
          : {}),
        ...(effectiveResourcesCursor ? { opaque_cursor: effectiveResourcesCursor } : {}),
      },
    };
  }, [
    activeProject,
    connectorAccountsRead.state,
    daemonReady,
    effectiveConnectorAccountId,
    effectiveResourcesCursor,
    noActiveConnectorAccounts,
    resourcesOpen,
    workspaceScoped,
  ]);

  const worktreesReq = useMemo<GuiQueryInput | null>(
    () =>
      daemonReady && activeProject && activeRepoId
        ? { project_id: activeProject, payload: { repo_id: activeRepoId } }
        : null,
    [activeProject, activeRepoId, daemonReady],
  );
  const contextWorktreeId = projectsDir.selectedWorktreeId;
  const diffReq = useMemo<GuiQueryInput | null>(
    () =>
      worktreesReq && contextWorktreeId
        ? { ...worktreesReq, payload: { ...worktreesReq.payload, worktree_id: contextWorktreeId } }
        : worktreesReq,
    [contextWorktreeId, worktreesReq],
  );
  const knowledge = useIpcRead(
    transport,
    "SearchKnowledge",
    searchReq,
    decodeKnowledge,
    searchAttempt,
  );
  const worktrees = useIpcRead(
    transport,
    "ListWorktrees",
    worktreesReq,
    decodeWorktrees,
    gitAttempt,
  );
  const resources = useIpcRead(
    transport,
    "BrowseResources",
    resourcesReq,
    decodeResources,
    resourcesAttempt,
  );
  const decodeDiff = useCallback(
    (value: unknown) =>
      decodeWorkspaceDiffOutcome(value, projectsDir.selectedProject?.name ?? null),
    [projectsDir.selectedProject?.name],
  );
  const diffRead = useIpcRead(
    transport,
    "GetWorkspaceDiff",
    demoMode || providedDiff !== undefined ? null : diffReq,
    decodeDiff,
    gitAttempt,
  );
  const diffOutcome = diffRead.state === "ready" ? diffRead.data : null;
  const diffLoading = Boolean(
    diffReq && providedDiff === undefined && !demoMode && diffRead.state === "loading",
  );
  const effectiveDiff =
    providedDiff !== undefined
      ? providedDiff
      : diffOutcome?.kind === "diff"
        ? diffOutcome.diff
        : demoDiff;
  const effectiveAst = providedAst !== undefined ? providedAst : demoAst;
  const refreshSearch = useCallback(() => {
    setSearchAttempt((number) => number + 1);
  }, []);
  const refreshResources = useCallback(() => {
    setResourcesAttempt((number) => number + 1);
  }, []);
  const refreshGit = useCallback(() => {
    setGitAttempt((number) => number + 1);
  }, []);
  const knowledgeData = knowledge.state === "ready" ? knowledge.data : knowledge.previousData;
  const indexKnownUnavailable = Boolean(
    knowledgeData &&
    (knowledgeData.freshness === "unavailable" || knowledgeData.coverage === "unavailable"),
  );

  // AUI-4694 : tant que l'index est annoncé indisponible, différer la recherche tout en conservant le brouillon.
  useEffect(() => {
    if (indexKnownUnavailable) return;
    setCommittedFilter((prev) =>
      prev.query === debouncedQuery && prev.kind === kind ? prev : { query: debouncedQuery, kind },
    );
  }, [debouncedQuery, indexKnownUnavailable, kind]);

  const knowledgeRefreshing = knowledge.state === "loading" && knowledge.previousData !== undefined;
  // AUI-4483 : suspendre la pagination tant qu'une recherche ou un changement de filtre est en cours.
  const paginationSuspended =
    knowledge.state !== "ready" ||
    query.trim() !== committedFilter.query ||
    kind !== committedFilter.kind;
  const suggestions = [...new Set(knowledgeData?.entries.map((item) => item.title))].map(
    (title) => ({ value: title, label: title }),
  );

  function renderKnowledgeResults(data: KnowledgeData) {
    return (
      <>
        {data.entries.length > 0 ? (
          <ul className="catalog-list" aria-busy={knowledgeRefreshing || undefined}>
            {data.entries.map((entry) => (
              <li key={entry.id}>
                <div className="catalog-row">
                  <div className="catalog-row-name">
                    <strong>{knowledgeDisplayTitle(entry.title, entry.sourceKind)}</strong>
                    <span className="catalog-caption">
                      {kindLabels.get(entry.kind) ?? entry.kind}
                    </span>
                  </div>
                  <CatalogStatus
                    label={
                      entry.freshness === "fresh"
                        ? t("ui.spaces.KnowledgeSpace.a_jour_11a56f")
                        : entry.freshness === "stale"
                          ? t("ui.spaces.KnowledgeSpace.a_verifier_8f5f72")
                          : t("ui.spaces.KnowledgeSpace.fraicheur_inconnue_798a53")
                    }
                    tone={
                      entry.freshness === "fresh"
                        ? "success"
                        : entry.freshness === "stale"
                          ? "attention"
                          : "neutral"
                    }
                  />
                </div>
                <div className="space-actions">
                  {scribePublicUrl && entry.aifmDocId ? (
                    <a
                      className="control-button"
                      data-testid="knowledge-scribe-link"
                      href={buildScribeDocumentUrl(scribePublicUrl, entry.aifmDocId, {
                        workspace: runtime.dataWorkspaceScope?.slug ?? activeProject,
                        lang: locale,
                      })}
                      target="_blank"
                      rel="noopener noreferrer"
                    >
                      {t("ui.spaces.KnowledgeSpace.ouvrir_dans_scribe_931b33")}{" "}
                    </a>
                  ) : null}
                  <Button
                    className="control-button"
                    data-testid={`knowledge-use-in-chat-${entry.id}`}
                    onPress={() => {
                      if (typeof window !== "undefined") {
                        pushUnleashRoute({
                          destination: "chat",
                          query: {
                            doc: entry.id,
                            q: entry.title,
                            compose: entry.title,
                          },
                        });
                        window.dispatchEvent(new PopStateEvent("popstate"));
                      }
                    }}
                  >
                    {t("m321.knowledge.useInChat")}
                  </Button>
                </div>
                <CatalogDetails title={t("ui.spaces.KnowledgeSpace.provenance_dd35a8")}>
                  <CatalogMeta
                    rows={[
                      ["Source", entry.source],
                      ...(entry.title.startsWith("/") && entry.title !== entry.source
                        ? ([["Chemin complet", entry.title]] as [string, string][])
                        : []),
                      [
                        "Type de source",
                        entry.sourceKind
                          ? (sourceKindLabels.get(entry.sourceKind) ?? entry.sourceKind)
                          : null,
                      ],
                      [
                        "Observée le",
                        entry.observedAt === null ? null : dateLabel(entry.observedAt),
                      ],
                      [
                        "Confiance",
                        entry.confidence
                          ? (confidenceLabels.get(entry.confidence) ?? entry.confidence)
                          : null,
                      ],
                    ]}
                  />
                  <CatalogDetails title={t("topbar.technicalDetails")}>
                    <CatalogMeta
                      rows={[
                        ["Identifiant", entry.id],
                        ["Empreinte", entry.digest],
                        ["Code type de source", entry.sourceKind],
                        ["Code confiance", entry.confidence],
                      ]}
                    />
                  </CatalogDetails>
                </CatalogDetails>
              </li>
            ))}
          </ul>
        ) : (
          <p className="catalog-empty" data-testid="knowledge-view-la-recherche-sera-disponible">
            {data.freshness === "unavailable" || data.coverage === "unavailable"
              ? t("ui.spaces.KnowledgeSpace.la_recherche_sera_disponible_a5f029")
              : data.coverage === "partial" ||
                  data.coverage === "stale" ||
                  data.freshness === "stale"
                ? t("ui.spaces.KnowledgeSpace.aucun_resultat_dans_la_parti_9111ad")
                : query.trim()
                  ? t("ui.spaces.KnowledgeSpace.aucun_resultat_pour_cette_re_7e7f8c")
                  : t("ui.spaces.KnowledgeSpace.aucune_connaissance_indexee__199bf5")}
          </p>
        )}
        {data.limitations.length > 0 ? (
          <CatalogDetails title={t("ui.spaces.KnowledgeSpace.limites_de_l_index_9a36f7")}>
            <ul>
              {data.limitations.map((entry, index) => (
                <li key={index}>{entry}</li>
              ))}
            </ul>
          </CatalogDetails>
        ) : null}
        {(() => {
          const safeNextCursor =
            data.nextCursor !== null &&
            data.nextCursor !== effectiveCursor &&
            !effectiveCursorHistory.includes(data.nextCursor)
              ? data.nextCursor
              : null;
          return safeNextCursor || effectiveCursor ? (
            <div
              className="space-actions"
              aria-label={t("ui.spaces.KnowledgeSpace.pagination_de_la_recherche_8dab48")}
            >
              {effectiveCursorHistory.length > 0 ? (
                <Button
                  className="control-button"
                  isDisabled={paginationSuspended}
                  onPress={() => {
                    if (paginationSuspended) return;
                    setSearch((p) => {
                      const prevCursor = p.cursorHistory.at(-1) ?? null;
                      return {
                        ...p,
                        cursor: prevCursor,
                        cursorHistory: p.cursorHistory.slice(0, -1),
                        cursorProjectId: activeProject,
                      };
                    });
                  }}
                  data-testid="knowledge-btn-page-precedente"
                >
                  {t("ui.components.TimelinePanel.page_precedente_9e15de")}{" "}
                </Button>
              ) : null}
              {effectiveCursor ? (
                <Button
                  className="control-button"
                  isDisabled={paginationSuspended}
                  onPress={() => {
                    if (paginationSuspended) return;
                    setSearch((p) => ({
                      ...p,
                      cursor: null,
                      cursorHistory: [],
                      cursorProjectId: activeProject,
                    }));
                  }}
                  data-testid="knowledge-btn-premiere-page"
                >
                  {t("ui.components.ProviderProfilesPanel.premiere_page_809f48")}{" "}
                </Button>
              ) : null}
              {safeNextCursor ? (
                <Button
                  className="control-button"
                  isDisabled={paginationSuspended}
                  onPress={() => {
                    if (paginationSuspended) return;
                    setSearch((p) => {
                      if (safeNextCursor === p.cursor || p.cursorHistory.includes(safeNextCursor)) {
                        return p;
                      }
                      return {
                        ...p,
                        cursor: safeNextCursor,
                        cursorHistory: [...p.cursorHistory, p.cursor],
                        cursorProjectId: activeProject,
                      };
                    });
                  }}
                  data-testid="knowledge-btn-page-suivante"
                >
                  {t("ui.components.TimelinePanel.page_suivante_86b1be")}{" "}
                </Button>
              ) : null}
            </div>
          ) : null;
        })()}
      </>
    );
  }

  return (
    <section className="catalog-page exploration-page knowledge-page" aria-labelledby={headingId}>
      <CatalogHeader
        id={headingId}
        title={t("ui.ipc.router.connaissances_ca209b")}
        description={t("ui.spaces.KnowledgeSpace.retrouvez_les_documents_et_r_17156b")}
        actions={
          activeProject && knowledgeData ? (
            <KnowledgeIndexAction
              key={activeProject}
              transport={transport}
              projectId={activeProject}
              unavailable={indexKnownUnavailable}
              disabled={!daemonReady}
              onChange={refreshSearch}
            />
          ) : undefined
        }
      />
      {!activeProject ? (
        <div className="catalog-empty" data-testid="knowledge-view-selectionnez-un-projet-pour">
          {t("ui.spaces.KnowledgeSpace.selectionnez_un_projet_pour__81d2b5")}{" "}
        </div>
      ) : (
        <div className="catalog-layout">
          <section
            className="catalog-pane"
            aria-label={t("ui.spaces.KnowledgeSpace.index_de_connaissance_et_fra_2c2709")}
          >
            {indexKnownUnavailable ? (
              <p
                className="catalog-caption"
                role="status"
                data-testid="knowledge-index-unavailable-banner"
              >
                {t("ui.spaces.KnowledgeSpace.l_index_de_connaissances_n_e_bb1791")}{" "}
              </p>
            ) : null}
            <div className="catalog-search">
              <SmartField
                label={t("ui.spaces.KnowledgeSpace.rechercher_dans_la_connaissa_2ddf03")}
                placeholder={t("ui.spaces.KnowledgeSpace.document_symbole_ou_ressourc_654b9c")}
                allowCustomValue
                options={suggestions}
                value={query}
                onValueChange={(value) => {
                  setSearch((previous) => {
                    const normalizedChanged = value.trim() !== previous.query.trim();
                    return {
                      ...previous,
                      query: value,
                      cursor: normalizedChanged ? null : previous.cursor,
                      cursorHistory: normalizedChanged ? [] : previous.cursorHistory,
                      cursorProjectId: activeProject,
                    };
                  });
                }}
                testId="knowledge-field-rechercher-dans-la-connaissa"
              />
              <SmartField
                label={t("ui.spaces.KnowledgeSpace.type_de_resultat_f37ed3")}
                options={kindOptions}
                value={kind}
                onValueChange={(value) => {
                  setSearch((previous) => ({
                    ...previous,
                    kind: normalizeKindParam(value || "all"),
                    cursor: null,
                    cursorHistory: [],
                    cursorProjectId: activeProject,
                  }));
                }}
                testId="knowledge-field-type-de-resultat"
              />
            </div>
            <div className="space-actions">
              {knowledgeData ? <IndexStatus data={knowledgeData} /> : null}
              {knowledge.state !== "error" ? (
                <Button
                  className="control-button"
                  data-testid="knowledge-refresh-results"
                  onPress={refreshSearch}
                >
                  {indexKnownUnavailable
                    ? t("ui.spaces.KnowledgeSpace.verifier_l_etat_de_l_index_38c3a4")
                    : t("ui.spaces.KnowledgeSpace.actualiser_les_resultats_c1cc83")}
                </Button>
              ) : null}
            </div>
            {knowledgeRefreshing ? (
              <p
                role="status"
                className="catalog-caption"
                data-testid="knowledge-alert-actualisation-des-resultats"
              >
                {t("ui.spaces.KnowledgeSpace.actualisation_des_resultats_7834fd")}{" "}
              </p>
            ) : null}
            {knowledgeRefreshing && knowledgeData ? (
              renderKnowledgeResults(knowledgeData)
            ) : (
              <>
                <QueryStateView
                  reading={knowledge}
                  emptyCheck={() => false}
                  emptyLabel=""
                  loadingLabel={t("ui.spaces.KnowledgeSpace.recherche_en_cours_a16747")}
                  errorLabel={t("ui.spaces.KnowledgeSpace.impossible_de_charger_l_inde_1969f7")}
                  testId="knowledge-query-item-l1008"
                >
                  {(data) => renderKnowledgeResults(data)}
                </QueryStateView>
                {/* AUI-4678 : une seule commande explicite de relance lorsque la lecture de l'index échoue */}
                {knowledge.state === "error" ? (
                  <div className="space-actions">
                    <Button
                      className="control-button"
                      data-testid="knowledge-retry-index"
                      onPress={refreshSearch}
                    >
                      {t("ui.spaces.KnowledgeSpace.reessayer_la_lecture_de_l_in_6b1ae9")}{" "}
                    </Button>
                  </div>
                ) : null}
              </>
            )}
            {/* AUI-3062 : permettre de revenir en première page (ou page précédente) même après erreur de curseur */}
            {knowledge.state === "error" && effectiveCursor ? (
              <div className="space-actions" data-testid="knowledge-pagination-recovery">
                {effectiveCursorHistory.length > 0 ? (
                  <Button
                    className="control-button"
                    onPress={() => {
                      setSearch((p) => ({
                        ...p,
                        cursor: p.cursorHistory.at(-1) ?? null,
                        cursorHistory: p.cursorHistory.slice(0, -1),
                        cursorProjectId: activeProject,
                      }));
                    }}
                    data-testid="knowledge-btn-page-precedente-2"
                  >
                    {t("ui.components.TimelinePanel.page_precedente_9e15de")}{" "}
                  </Button>
                ) : null}
                <Button
                  className="control-button control-button-primary"
                  onPress={() => {
                    setSearch((p) => ({
                      ...p,
                      cursor: null,
                      cursorHistory: [],
                      cursorProjectId: activeProject,
                    }));
                  }}
                  data-testid="knowledge-btn-revenir-a-la-premiere-page"
                >
                  {t("ui.spaces.KnowledgeSpace.revenir_a_la_premiere_page_4118aa")}{" "}
                </Button>
              </div>
            ) : null}
          </section>

          <aside
            className="catalog-pane"
            aria-label={t("ui.spaces.KnowledgeSpace.sources_du_projet_072a92")}
            data-testid="knowledge-nav-reauth-title-depot-git-et-co"
          >
            <h3>{t("ui.spaces.KnowledgeSpace.sources_du_projet_072a92")}</h3>
            {expiredAccounts.length > 0 ? (
              <div
                className="space-warning-box space-stack space-mb-2"
                role="alert"
                data-testid="knowledge-connector-reauth-banner"
              >
                <strong>{t("m321.knowledge.reauthTitle")}</strong>
                {expiredAccounts.map((acc) => (
                  <div key={acc.id} className="space-actions">
                    <span>
                      {t("m321.knowledge.reauthDesc", {
                        provider: connectorProviderLabel(acc.provider),
                      })}
                    </span>
                    {!readOnlySession ? (
                      <Button
                        className="control-button control-button-primary"
                        data-testid={`knowledge-connector-renew-btn-${acc.id}`}
                        isPending={renewingAccountId === acc.id}
                        isDisabled={renewingAccountId !== null}
                        onPress={() => {
                          setRenewingAccountId(acc.id);
                          setReauthNotice(null);
                          void transport
                            .submitCommand("ConnectAccount", {
                              command_id: newUuid(),
                              project_id: activeProject,
                              aggregate_id: acc.id,
                              expected_revision: 1,
                              payload: {
                                account_id: acc.id,
                                provider: acc.provider,
                                renew: true,
                              },
                            })
                            .then(() => {
                              setReauthNotice(t("m321.knowledge.reauthDone"));
                              refreshResources();
                            })
                            .catch(() => {
                              refreshResources();
                            })
                            .finally(() => {
                              setRenewingAccountId(null);
                            });
                        }}
                      >
                        {t("m321.knowledge.reauthCta")}
                      </Button>
                    ) : null}
                  </div>
                ))}
              </div>
            ) : null}
            {reauthNotice ? (
              <p
                className="space-receipt-card space-mb-2"
                role="status"
                data-testid="knowledge-reauth-done"
              >
                {reauthNotice}
              </p>
            ) : null}
            <UiDisclosure
              className="ovpt-disclosure catalog-details"
              open={resourcesOpen}
              onToggle={(event) => {
                setResourcesOpen(event.currentTarget.open);
              }}
            >
              <UiDisclosureSummary data-testid="knowledge-disclosure-documents-connectes">
                {t("ui.spaces.KnowledgeSpace.documents_connectes_93a13d")}
              </UiDisclosureSummary>
              {activeAccounts.length > 1 ? (
                <SmartField
                  label={t("ui.spaces.KnowledgeSpace.compte_connecteur_2bed56")}
                  options={activeAccounts.map((acc) => ({
                    value: acc.id,
                    label: acc.alias
                      ? `${connectorProviderLabel(acc.provider)} · ${acc.alias}`
                      : `${connectorProviderLabel(acc.provider)} · #${acc.id.slice(0, 8)}`,
                    keywords: [acc.id, acc.provider, ...(acc.alias ? [acc.alias] : [])],
                  }))}
                  value={effectiveConnectorAccountId ?? ""}
                  onValueChange={(id) => {
                    if (id) {
                      setSelectedConnectorAccountId(id);
                    }
                  }}
                  testId="knowledge-field-compte-connecteur"
                />
              ) : null}
              {noActiveConnectorAccounts ? (
                <p data-testid="knowledge-no-connector-message">
                  {readOnlySession
                    ? t("ui.spaces.KnowledgeSpace.aucun_compte_connecteur_acti_d63dcc")
                    : t("ui.spaces.KnowledgeSpace.aucun_compte_connecteur_acti_5ff004")}
                </p>
              ) : resources.state === "error" && resources.code === "CapabilityDenied" ? (
                <>
                  <p data-testid="knowledge-capability-denied-message">
                    {readOnlySession
                      ? t("ui.spaces.KnowledgeSpace.acces_restreint_aux_document_108a81")
                      : t("ui.spaces.KnowledgeSpace.aucun_connecteur_documentair_2c5eb6")}
                  </p>
                  <CatalogDetails title={t("topbar.technicalDetails")}>
                    <p>{t("ui.spaces.KnowledgeSpace.acces_non_autorise_sur_la_le_6cfc62")}</p>
                  </CatalogDetails>
                </>
              ) : (
                <>
                  <QueryStateView
                    reading={resources}
                    emptyCheck={(page) => page.items.length === 0}
                    emptyLabel={t("ui.spaces.KnowledgeSpace.aucun_document_connecte_a_ce_0ddf78")}
                    errorLabel={t("ui.spaces.KnowledgeSpace.impossible_de_consulter_les__b7ee32")}
                    onRetry={refreshResources}
                    testId="knowledge-query-item-l1179"
                  >
                    {(page) => (
                      <>
                        <ul className="catalog-list">
                          {page.items.map((item) => (
                            <li key={item.id} className="catalog-row">
                              <strong>{item.title}</strong>
                              <span className="catalog-caption">{item.source}</span>
                              {item.access ? (
                                <CatalogDetails title={t("ui.spaces.KnowledgeSpace.acces_6e47e6")}>
                                  <p>{item.access}</p>
                                </CatalogDetails>
                              ) : null}
                            </li>
                          ))}
                        </ul>
                        {(() => {
                          const safeResNextCursor =
                            page.nextCursor !== null &&
                            page.nextCursor !== effectiveResourcesCursor &&
                            !effectiveResourcesHistory.includes(page.nextCursor)
                              ? page.nextCursor
                              : null;
                          return safeResNextCursor || effectiveResourcesCursor ? (
                            <div
                              className="space-actions"
                              aria-label={t(
                                "ui.spaces.KnowledgeSpace.pagination_des_documents_con_27bac5",
                              )}
                            >
                              {effectiveResourcesHistory.length > 0 ? (
                                <Button
                                  className="control-button"
                                  onPress={() => {
                                    setResourcesPagination((prev) => ({
                                      projectId: activeProject,
                                      accountId: effectiveConnectorAccountId,
                                      cursor: prev.history.at(-1) ?? null,
                                      history: prev.history.slice(0, -1),
                                    }));
                                  }}
                                  data-testid="knowledge-btn-page-precedente-3"
                                >
                                  {t("ui.components.TimelinePanel.page_precedente_9e15de")}{" "}
                                </Button>
                              ) : null}
                              {effectiveResourcesCursor ? (
                                <Button
                                  className="control-button"
                                  onPress={() => {
                                    setResourcesPagination({
                                      projectId: activeProject,
                                      accountId: effectiveConnectorAccountId,
                                      cursor: null,
                                      history: [],
                                    });
                                  }}
                                  data-testid="knowledge-btn-premiere-page-2"
                                >
                                  {t(
                                    "ui.components.ProviderProfilesPanel.premiere_page_809f48",
                                  )}{" "}
                                </Button>
                              ) : null}
                              {safeResNextCursor ? (
                                <Button
                                  className="control-button"
                                  onPress={() => {
                                    setResourcesPagination((prev) => {
                                      const baseHistory =
                                        prev.projectId === activeProject &&
                                        prev.accountId === effectiveConnectorAccountId
                                          ? prev.history
                                          : [];
                                      const baseCursor =
                                        prev.projectId === activeProject &&
                                        prev.accountId === effectiveConnectorAccountId
                                          ? prev.cursor
                                          : null;
                                      if (
                                        safeResNextCursor === baseCursor ||
                                        baseHistory.includes(safeResNextCursor)
                                      ) {
                                        return prev;
                                      }
                                      return {
                                        projectId: activeProject,
                                        accountId: effectiveConnectorAccountId,
                                        cursor: safeResNextCursor,
                                        history: [...baseHistory, baseCursor],
                                      };
                                    });
                                  }}
                                  data-testid="knowledge-btn-page-suivante-2"
                                >
                                  {t("ui.components.TimelinePanel.page_suivante_86b1be")}{" "}
                                </Button>
                              ) : null}
                            </div>
                          ) : null;
                        })()}
                      </>
                    )}
                  </QueryStateView>
                  {resources.state === "error" && effectiveResourcesCursor ? (
                    <div className="space-actions">
                      <Button
                        className="control-button"
                        onPress={() => {
                          setResourcesPagination({
                            projectId: activeProject,
                            accountId: effectiveConnectorAccountId,
                            cursor: null,
                            history: [],
                          });
                        }}
                        data-testid="knowledge-btn-revenir-a-la-premiere-page-d"
                      >
                        {t("ui.spaces.ConnectorsSpace.revenir_a_la_premiere_page_d_7cf170")}{" "}
                      </Button>
                    </div>
                  ) : null}
                </>
              )}
            </UiDisclosure>
            {activeRepoId ? (
              <CatalogDetails
                title={t("ui.spaces.KnowledgeSpace.depot_git_et_copies_de_trava_a580e6")}
              >
                <QueryStateView
                  reading={worktrees}
                  emptyCheck={(items) => items.length === 0}
                  emptyLabel={t("ui.spaces.KnowledgeSpace.aucune_copie_git_observee_b2ff6f")}
                  errorLabel={t("ui.spaces.KnowledgeSpace.impossible_d_observer_le_dep_b3863d")}
                  onRetry={refreshGit}
                  testId="knowledge-query-item-l1269"
                >
                  {(items) => (
                    <ul className="catalog-list">
                      {items.map((item) => (
                        <li key={item.path} className="catalog-row">
                          <div className="catalog-row-name">
                            <strong>{fileLabel(item.path)}</strong>
                            <span className="catalog-caption">{branchLabel(item.branch)}</span>
                          </div>
                          <CatalogStatus
                            label={
                              item.dirty === "clean"
                                ? "Propre"
                                : item.dirty === "dirty"
                                  ? "Modifications locales"
                                  : t("ui.spaces.KnowledgeSpace.etat_inconnu_93cc4b")
                            }
                          />
                          <CatalogDetails title="Chemin">
                            <p>{item.path}</p>
                          </CatalogDetails>
                        </li>
                      ))}
                    </ul>
                  )}
                </QueryStateView>
              </CatalogDetails>
            ) : (
              <p className="catalog-caption">
                {t("ui.spaces.KnowledgeSpace.aucun_depot_git_dans_la_sele_97f77d")}
              </p>
            )}
            {activeRepoId || effectiveDiff || effectiveAst ? (
              <CatalogDetails
                title={
                  !activeRepoId
                    ? demoMode
                      ? t("ui.spaces.KnowledgeSpace.comparer_les_modifications_e_215029")
                      : t("ui.spaces.KnowledgeSpace.comparer_les_modifications_a_96b6ca")
                    : t("ui.spaces.KnowledgeSpace.comparer_les_modifications_bde5c2")
                }
              >
                {!activeRepoId ? (
                  <p className="catalog-caption" data-testid="knowledge-demo-diff-note">
                    {demoMode
                      ? t("ui.spaces.KnowledgeSpace.exemple_synthetique_de_compa_b461f1")
                      : t("ui.spaces.KnowledgeSpace.apercu_de_comparaison_fourni_a7fabc")}
                  </p>
                ) : null}
                <DiffAndReportPanel
                  mode={effectiveAst ? "both" : "diff"}
                  diff={effectiveDiff}
                  reportAst={effectiveAst}
                  diffErrorLabel={
                    providedDiff === undefined && !demoMode && diffRead.state === "error"
                      ? t("ui.spaces.KnowledgeSpace.impossible_de_comparer_les_m_a1067f")
                      : null
                  }
                  diffBadgeLabel={
                    diffLoading
                      ? "Chargement…"
                      : diffOutcome?.kind === "empty"
                        ? "Aucun changement"
                        : undefined
                  }
                  diffEmptyLabel={
                    diffLoading
                      ? t("ui.spaces.KnowledgeSpace.comparaison_des_modification_7e76db")
                      : diffOutcome?.kind === "empty"
                        ? diffOutcome.emptyLabel
                        : t("ui.spaces.KnowledgeSpace.aucune_comparaison_visible_p_f88016")
                  }
                />
              </CatalogDetails>
            ) : null}
          </aside>
        </div>
      )}
      {!activeProject && (effectiveDiff || effectiveAst) ? (
        <CatalogDetails
          title={
            demoMode
              ? t("ui.spaces.KnowledgeSpace.comparer_les_modifications_e_215029")
              : t("ui.spaces.KnowledgeSpace.comparer_les_modifications_a_96b6ca")
          }
        >
          <DiffAndReportPanel diff={effectiveDiff} reportAst={effectiveAst} />
        </CatalogDetails>
      ) : null}
      <KnowledgeDiscovery
        key={activeProject ?? "no-project"}
        transport={transport}
        activeProject={activeProject}
        activeRepoId={activeRepoId}
        searchQuery={query}
        initialOpen={initialDiscoveryOpen}
        returnDraftId={returnDraftId}
        onChange={refreshSearch}
      />
    </section>
  );
}
