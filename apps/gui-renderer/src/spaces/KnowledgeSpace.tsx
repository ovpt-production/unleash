// SPDX-License-Identifier: Apache-2.0

import { useCallback, useEffect, useId, useMemo, useState } from "react";
import { Button } from "react-aria-components";
import { DiffAndReportPanel } from "../components/DiffAndReportPanel";
import { SmartField } from "../components/SmartField";
import { buildInitialReportAst, buildTenThousandLineDiff } from "../data/m0Fixtures";
import { decodeWorkspaceDiffOutcome } from "../ipc/connectedProjections";
import type {
  DiffDocument,
  GuiQueryInput,
  MarkdownDocumentAst,
  TransportAdapter,
} from "../ipc/types";
import { useRuntimeContext } from "../ipc/runtimeContext";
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

// AUI-0785 : seuls les types réellement distincts renvoyés par le service figurent dans le filtre
// (`relation` et `symbol` sont tous deux projetés comme `symbol` côté daemon).
const kindLabels: Readonly<Record<string, string>> = {
  document: "Document",
  symbol: "Symbole",
  snapshot: "Version capturée",
  artifact: "Espace de travail",
};
const kindOptions = [
  { value: "all", label: "Tous les types" },
  ...Object.entries(kindLabels).map(([value, label]) => ({ value, label })),
];

// AUI-0791 : traduction française des valeurs internes de provenance et de confiance.
const confidenceLabels: Readonly<Record<string, string>> = {
  verified: "Vérifiée",
  inferred: "Déduite",
  unverified: "Non vérifiée",
};
const sourceKindLabels: Readonly<Record<string, string>> = {
  source_snapshot: "Capture de source",
  workspace: "Espace de travail",
  discovery_receipt: "Reçu de découverte",
  registry_entry: "Entrée de registre",
  aifm_cdr_artifact: "Document AIFM assaini",
  local_repo: "Dépôt local",
  artifact: "Artefact",
};

const KNOWLEDGE_VIEW_STATE_KEY = "unleash.knowledge.viewState.v1";

type SavedKnowledgeViewState = {
  readonly query: string;
  readonly kind: string;
  readonly cursor: string | null;
  readonly cursorHistory: readonly (string | null)[];
  readonly resourcesOpen: boolean;
};

function normalizeKindParam(raw: string | null): string {
  if (!raw || raw === "all") return "all";
  if (raw === "relation") return "symbol";
  return Object.prototype.hasOwnProperty.call(kindLabels, raw) ? raw : "all";
}

function readSavedKnowledgeState(): SavedKnowledgeViewState | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.sessionStorage.getItem(KNOWLEDGE_VIEW_STATE_KEY);
    if (!raw) return null;
    const rec = asOptionalRecord(JSON.parse(raw));
    if (!rec) return null;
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
    return { query, kind, cursor, cursorHistory, resourcesOpen };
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
    if (trimmed === "create") return "Décision de création consignée";
    if (trimmed === "reuse") return "Décision de réutilisation consignée";
    return "Décision de découverte consignée";
  }
  if (trimmed.startsWith("/")) {
    const base = trimmed.split("/").filter(Boolean).at(-1);
    if (base) return `Dépôt local · ${base}`;
  }
  return trimmed || "Entrée sans titre";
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

function buildScribeDocumentUrl(scribePublicUrl: string, docId: string): string {
  const base = scribePublicUrl.replace(/\/+$/, "");
  return `${base}/doc/${encodeURIComponent(docId)}`;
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

function decodeActiveConnectorAccounts(value: unknown): readonly ConnectorAccountSummary[] {
  return decodeRecordList(value, ["accounts", "connectors", "items"]).flatMap((record) => {
    const id = readOptionalString(record, "account_id");
    if (!id) return [];
    const status = readString(record, "status", "unknown");
    if (status !== "active" && status !== "connected") return [];
    const alias =
      readOptionalString(record, "tenant_or_workspace_id") ??
      readOptionalString(record, "principal_subject_id") ??
      readOptionalString(record, "profile_ref");
    return [
      {
        id,
        provider: readString(record, "provider", "unknown"),
        status,
        alias,
      },
    ];
  });
}

function IndexStatus({ data }: { data: KnowledgeData }) {
  if (data.freshness === "unavailable" || data.coverage === "unavailable")
    return <CatalogStatus label="Index indisponible" tone="attention" />;
  if (data.freshness === "stale")
    return <CatalogStatus label="Index à actualiser" tone="attention" />;
  if (data.coverage === "partial") return <CatalogStatus label="Index partiel" tone="attention" />;
  if (data.freshness === "fresh") return <CatalogStatus label="Index à jour" tone="success" />;
  return <CatalogStatus label="Fraîcheur de l’index inconnue" />;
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
  const headingId = useId();
  const { scribePublicUrl } = useRuntimeContext();
  const [attempt, setAttempt] = useState(0);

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
  }>(() => {
    const saved = readSavedKnowledgeState();
    const urlQ = readUrlSearchParam("q");
    const urlKind = readUrlSearchParam("kind");
    const query = urlQ ?? saved?.query ?? "";
    const kind = urlKind !== null ? normalizeKindParam(urlKind) : (saved?.kind ?? "all");
    const sameFilterAsSaved = saved !== null && saved.query === query && saved.kind === kind;
    return {
      query,
      kind,
      cursor: sameFilterAsSaved ? saved.cursor : null,
      cursorHistory: sameFilterAsSaved ? saved.cursorHistory : [],
    };
  });
  const { query, kind, cursor, cursorHistory } = search;
  const [debouncedQuery, setDebouncedQuery] = useState(() => query.trim());

  const [selectedConnectorAccountId, setSelectedConnectorAccountId] = useState<string | null>(null);
  const [resourcesPagination, setResourcesPagination] = useState<{
    readonly cursor: string | null;
    readonly history: readonly (string | null)[];
  }>({ cursor: null, history: [] });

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

  // AUI-0787 : conserver l'état (y compris la pile de pages) hors URL pour ne pas publier de curseur opaque.
  useEffect(() => {
    writeSavedKnowledgeState({
      query,
      kind,
      cursor,
      cursorHistory,
      resourcesOpen,
    });
  }, [cursor, cursorHistory, kind, query, resourcesOpen]);

  useUrlSearchParamSync({
    q: query.trim() || null,
    kind: kind === "all" ? null : kind,
    knowledgeResources: resourcesOpen ? "1" : null,
  });

  const demoDiff = useMemo(() => (demoMode ? buildTenThousandLineDiff(40) : null), [demoMode]);
  const demoAst = useMemo(() => (demoMode ? buildInitialReportAst() : null), [demoMode]);
  const projectsDir = useProjectDirectory(transport, null, attempt, daemonReady);
  const activeProject = projectsDir.selectedProjectId;
  const activeRepoId = projectsDir.selectedWorkspaceId
    ? projectsDir.selectedWorkspaceRepoId
    : (projectsDir.selectedProject?.repositories[0]?.repoId ?? null);

  const searchReq = useMemo<GuiQueryInput | null>(
    () =>
      daemonReady && activeProject
        ? {
            project_id: activeProject,
            payload: {
              query: debouncedQuery,
              ...(kind !== "all" ? { kinds: [kind] } : {}),
              ...(cursor ? { opaque_cursor: cursor } : {}),
            },
          }
        : null,
    [activeProject, cursor, daemonReady, debouncedQuery, kind],
  );

  // AUI-0788 : ne charger les comptes connecteurs qu'à l'ouverture de « Documents connectés » (P1-UI-04).
  const connectorAccountsRead = useIpcRead(
    transport,
    "ListConnectorAccounts",
    resourcesOpen && daemonReady && activeProject ? EMPTY_ACCOUNTS_REQ : null,
    decodeActiveConnectorAccounts,
    attempt,
  );
  const activeAccounts = useMemo(
    () =>
      connectorAccountsRead.state === "ready"
        ? connectorAccountsRead.data
        : (connectorAccountsRead.previousData ?? []),
    [connectorAccountsRead],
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

  useEffect(() => {
    setResourcesPagination({ cursor: null, history: [] });
  }, [activeProject, effectiveConnectorAccountId]);

  const noActiveConnectorAccounts =
    connectorAccountsRead.state === "ready" && activeAccounts.length === 0;

  const resourcesReq = useMemo<GuiQueryInput | null>(() => {
    if (!resourcesOpen || !daemonReady || !activeProject) return null;
    if (connectorAccountsRead.state === "loading") return null;
    if (noActiveConnectorAccounts) return null;
    return {
      project_id: activeProject,
      payload: {
        ...(effectiveConnectorAccountId
          ? { connector_account_id: effectiveConnectorAccountId }
          : {}),
        ...(resourcesPagination.cursor ? { opaque_cursor: resourcesPagination.cursor } : {}),
      },
    };
  }, [
    activeProject,
    connectorAccountsRead.state,
    daemonReady,
    effectiveConnectorAccountId,
    noActiveConnectorAccounts,
    resourcesOpen,
    resourcesPagination.cursor,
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
  const knowledge = useIpcRead(transport, "SearchKnowledge", searchReq, decodeKnowledge, attempt);
  const worktrees = useIpcRead(transport, "ListWorktrees", worktreesReq, decodeWorktrees, attempt);
  const resources = useIpcRead(
    transport,
    "BrowseResources",
    resourcesReq,
    decodeResources,
    attempt,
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
    attempt,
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
  const refresh = useCallback(() => {
    setAttempt((number) => number + 1);
  }, []);
  const knowledgeData = knowledge.state === "ready" ? knowledge.data : knowledge.previousData;
  const knowledgeRefreshing = knowledge.state === "loading" && knowledge.previousData !== undefined;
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
                    <span className="catalog-caption">{kindLabels[entry.kind] ?? entry.kind}</span>
                  </div>
                  <CatalogStatus
                    label={
                      entry.freshness === "fresh"
                        ? "À jour"
                        : entry.freshness === "stale"
                          ? "À vérifier"
                          : "Fraîcheur inconnue"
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
                {scribePublicUrl && entry.aifmDocId ? (
                  <div className="space-actions">
                    <a
                      className="control-button"
                      data-testid="knowledge-scribe-link"
                      href={buildScribeDocumentUrl(scribePublicUrl, entry.aifmDocId)}
                      target="_blank"
                      rel="noopener noreferrer"
                    >
                      Ouvrir dans Scribe
                    </a>
                  </div>
                ) : null}
                <CatalogDetails title="Provenance">
                  <CatalogMeta
                    rows={[
                      ["Source", entry.source],
                      ...(entry.title.startsWith("/") && entry.title !== entry.source
                        ? ([["Chemin complet", entry.title]] as [string, string][])
                        : []),
                      [
                        "Type de source",
                        entry.sourceKind
                          ? (sourceKindLabels[entry.sourceKind] ?? entry.sourceKind)
                          : null,
                      ],
                      [
                        "Observée le",
                        entry.observedAt === null ? null : dateLabel(entry.observedAt),
                      ],
                      [
                        "Confiance",
                        entry.confidence
                          ? (confidenceLabels[entry.confidence] ?? entry.confidence)
                          : null,
                      ],
                    ]}
                  />
                  <CatalogDetails title="Détails techniques">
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
          <p className="catalog-empty">
            {data.freshness === "unavailable" || data.coverage === "unavailable"
              ? "La recherche sera disponible quand l’index sera prêt."
              : data.coverage === "partial" ||
                  data.coverage === "stale" ||
                  data.freshness === "stale"
                ? "Aucun résultat dans la partie consultable de l’index."
                : query.trim()
                  ? "Aucun résultat pour cette recherche."
                  : "Aucune connaissance indexée pour ce projet."}
          </p>
        )}
        {data.limitations.length > 0 ? (
          <CatalogDetails title="Limites de l’index">
            <ul>
              {data.limitations.map((entry, index) => (
                <li key={index}>{entry}</li>
              ))}
            </ul>
          </CatalogDetails>
        ) : null}
        {data.nextCursor || cursor ? (
          <div className="space-actions" aria-label="Pagination de la recherche">
            {cursorHistory.length > 0 ? (
              <Button
                className="control-button"
                onPress={() => {
                  setSearch((p) => {
                    const prevCursor = p.cursorHistory.at(-1) ?? null;
                    return {
                      ...p,
                      cursor: prevCursor,
                      cursorHistory: p.cursorHistory.slice(0, -1),
                    };
                  });
                }}
              >
                Page précédente
              </Button>
            ) : null}
            {cursor ? (
              <Button
                className="control-button"
                onPress={() => {
                  setSearch((p) => ({ ...p, cursor: null, cursorHistory: [] }));
                }}
              >
                Première page
              </Button>
            ) : null}
            {data.nextCursor ? (
              <Button
                className="control-button"
                onPress={() => {
                  const nextCursor = data.nextCursor;
                  setSearch((p) => ({
                    ...p,
                    cursor: nextCursor,
                    cursorHistory: [...p.cursorHistory, p.cursor],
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
    <section className="catalog-page exploration-page knowledge-page" aria-labelledby={headingId}>
      <CatalogHeader
        id={headingId}
        title="Connaissances"
        description="Retrouvez les documents et ressources de votre projet."
        actions={
          activeProject && knowledgeData ? (
            <KnowledgeIndexAction
              key={activeProject}
              transport={transport}
              projectId={activeProject}
              unavailable={
                knowledgeData.freshness === "unavailable" ||
                knowledgeData.coverage === "unavailable"
              }
              disabled={!daemonReady}
              onChange={refresh}
            />
          ) : undefined
        }
      />
      {!activeProject ? (
        <div className="catalog-empty">
          Sélectionnez un projet pour parcourir ses connaissances.
        </div>
      ) : (
        <div className="catalog-layout">
          <section className="catalog-pane" aria-label="Index de connaissance et fraîcheur">
            <div className="catalog-search">
              <SmartField
                label="Rechercher dans la connaissance"
                placeholder="Document, symbole ou ressource"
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
                    };
                  });
                }}
              />
              <SmartField
                label="Type de résultat"
                options={kindOptions}
                value={kind}
                onValueChange={(value) => {
                  setSearch((previous) => ({
                    ...previous,
                    kind: normalizeKindParam(value || "all"),
                    cursor: null,
                    cursorHistory: [],
                  }));
                }}
              />
            </div>
            <div className="space-actions">
              {knowledgeData ? <IndexStatus data={knowledgeData} /> : null}
              <Button className="control-button" onPress={refresh}>
                Actualiser les résultats
              </Button>
            </div>
            {knowledgeRefreshing ? (
              <p role="status" className="catalog-caption">
                Actualisation des résultats…
              </p>
            ) : null}
            {knowledgeRefreshing && knowledgeData ? (
              renderKnowledgeResults(knowledgeData)
            ) : (
              <QueryStateView
                reading={knowledge}
                emptyCheck={() => false}
                emptyLabel=""
                loadingLabel="Recherche en cours…"
                errorLabel="Impossible de charger l’index."
                onRetry={refresh}
              >
                {(data) => renderKnowledgeResults(data)}
              </QueryStateView>
            )}
            {/* AUI-3062 : permettre de revenir en première page (ou page précédente) même après erreur de curseur */}
            {knowledge.state === "error" && cursor ? (
              <div className="space-actions" data-testid="knowledge-pagination-recovery">
                {cursorHistory.length > 0 ? (
                  <Button
                    className="control-button"
                    onPress={() => {
                      setSearch((p) => ({
                        ...p,
                        cursor: p.cursorHistory.at(-1) ?? null,
                        cursorHistory: p.cursorHistory.slice(0, -1),
                      }));
                    }}
                  >
                    Page précédente
                  </Button>
                ) : null}
                <Button
                  className="control-button control-button-primary"
                  onPress={() => {
                    setSearch((p) => ({ ...p, cursor: null, cursorHistory: [] }));
                  }}
                >
                  Revenir à la première page
                </Button>
              </div>
            ) : null}
          </section>

          <aside className="catalog-pane" aria-label="Sources du projet">
            <h3>Sources du projet</h3>
            <details
              className="ovpt-disclosure catalog-details"
              open={resourcesOpen}
              onToggle={(event) => {
                setResourcesOpen(event.currentTarget.open);
              }}
            >
              <summary>Documents connectés</summary>
              {activeAccounts.length > 1 ? (
                <SmartField
                  label="Compte connecteur"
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
                />
              ) : null}
              {noActiveConnectorAccounts ? (
                <p>
                  Aucun compte connecteur actif. Connectez un compte dans « Connecteurs » pour
                  parcourir vos documents.
                </p>
              ) : resources.state === "error" && resources.code === "CapabilityDenied" ? (
                <>
                  <p>
                    Aucun connecteur documentaire actif ou accès restreint pour cette session.
                    Connectez un compte dans « Connecteurs » pour parcourir vos documents.
                  </p>
                  <CatalogDetails title="Détails techniques">
                    <p>Accès non autorisé sur la lecture des ressources connectées.</p>
                  </CatalogDetails>
                </>
              ) : (
                <>
                  <QueryStateView
                    reading={resources}
                    emptyCheck={(page) => page.items.length === 0}
                    emptyLabel="Aucun document connecté à ce projet."
                    errorLabel="Impossible de consulter les documents connectés."
                    onRetry={refresh}
                  >
                    {(page) => (
                      <>
                        <ul className="catalog-list">
                          {page.items.map((item) => (
                            <li key={item.id} className="catalog-row">
                              <strong>{item.title}</strong>
                              <span className="catalog-caption">{item.source}</span>
                              {item.access ? (
                                <CatalogDetails title="Accès">
                                  <p>{item.access}</p>
                                </CatalogDetails>
                              ) : null}
                            </li>
                          ))}
                        </ul>
                        {page.nextCursor || resourcesPagination.cursor ? (
                          <div
                            className="space-actions"
                            aria-label="Pagination des documents connectés"
                          >
                            {resourcesPagination.history.length > 0 ? (
                              <Button
                                className="control-button"
                                onPress={() => {
                                  setResourcesPagination((prev) => ({
                                    cursor: prev.history.at(-1) ?? null,
                                    history: prev.history.slice(0, -1),
                                  }));
                                }}
                              >
                                Page précédente
                              </Button>
                            ) : null}
                            {resourcesPagination.cursor ? (
                              <Button
                                className="control-button"
                                onPress={() => {
                                  setResourcesPagination({ cursor: null, history: [] });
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
                                  setResourcesPagination((prev) => ({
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
                    )}
                  </QueryStateView>
                  {resources.state === "error" && resourcesPagination.cursor ? (
                    <div className="space-actions">
                      <Button
                        className="control-button"
                        onPress={() => {
                          setResourcesPagination({ cursor: null, history: [] });
                        }}
                      >
                        Revenir à la première page des documents
                      </Button>
                    </div>
                  ) : null}
                </>
              )}
            </details>
            {activeRepoId ? (
              <CatalogDetails title="Dépôt Git et copies de travail">
                <QueryStateView
                  reading={worktrees}
                  emptyCheck={(items) => items.length === 0}
                  emptyLabel="Aucune copie Git observée."
                  errorLabel="Impossible d’observer le dépôt Git."
                  onRetry={refresh}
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
                                  : "État inconnu"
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
              <p className="catalog-caption">Aucun dépôt Git dans la sélection actuelle.</p>
            )}
            {activeRepoId || effectiveDiff || effectiveAst ? (
              <CatalogDetails title="Comparer les modifications">
                <DiffAndReportPanel
                  mode={effectiveAst ? "both" : "diff"}
                  diff={effectiveDiff}
                  reportAst={effectiveAst}
                  diffErrorLabel={
                    providedDiff === undefined && !demoMode && diffRead.state === "error"
                      ? "Impossible de comparer les modifications."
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
                      ? "Comparaison des modifications en cours…"
                      : diffOutcome?.kind === "empty"
                        ? diffOutcome.emptyLabel
                        : "Aucune comparaison visible pour ce dépôt."
                  }
                />
              </CatalogDetails>
            ) : null}
          </aside>
        </div>
      )}
      {!activeProject && (effectiveDiff || effectiveAst) ? (
        <CatalogDetails title="Comparer les modifications">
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
        onChange={refresh}
      />
    </section>
  );
}
