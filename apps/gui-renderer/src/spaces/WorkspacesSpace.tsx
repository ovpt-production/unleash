// SPDX-License-Identifier: Apache-2.0

import { useCallback, useContext, useEffect, useId, useMemo, useRef, useState } from "react";
import { Button } from "react-aria-components";
import { FolderCheck, FolderUp, GitBranch, HardDrive } from "lucide-react";
import { EmptyState } from "../components/ui/EmptyState";
import { createLocalizedMap, t, translate, useI18n } from "../i18n";
import { formatLocalizedNumber, getDateTimeFormatter } from "../i18n/formatters";
import { DiffAndReportPanel } from "../components/DiffAndReportPanel";
import { SmartField } from "../components/SmartField";
import { buildInitialReportAst, buildTenThousandLineDiff } from "../data/m0Fixtures";
import { decodeWorkspaceDiffOutcome } from "../ipc/connectedProjections";
import {
  formatBytesAsMib,
  isK8sManagedWorkspace,
  resolvePersistentWorkspaceInfo,
} from "../ipc/enterpriseCatalog";
import { NavigationTargetContext } from "../ipc/navigationTarget";
import { pushUnleashRoute } from "../ipc/router";
import { useRuntimeContext } from "../ipc/runtimeContext";
import { readWebBasePath } from "../ipc/webBridge";
import type {
  DiffDocument,
  GuiQueryInput,
  MarkdownDocumentAst,
  TransportAdapter,
} from "../ipc/types";
import { useIpcRead } from "../ipc/useIpcRead";
import { ProjectContext, type WorkspaceChoice } from "../ipc/projectContext";
import { WorkspaceAddForm } from "./WorkspaceAddForm";
import "./explorationV2.css";
import { WorkspaceIntegration, type GitObjectId, type WorktreeRow } from "./WorkspaceIntegration";
import {
  CatalogDetails,
  CatalogHeader,
  CatalogMeta,
  CatalogStatus,
  branchLabel,
  fileLabel,
} from "./catalogPresentation";
import {
  CommandFeedbackBox,
  InlineConfirmDialog,
  ParityOperationDrawer,
  QueryStateView,
  asOptionalRecord,
  asRecord,
  decodeRecordList,
  isValidUuid,
  openShellContextSelector,
  readOptionalNumber,
  readOptionalString,
  readString,
  readUrlSearchParam,
  useProjectDirectory,
  useSpaceCommand,
  useUrlSearchParamSync,
} from "./shared";
import { UiFileInput } from "../components/ui/UiFileInput";

// AUI-1091 : mémoriser le dernier createRequest fermé par transport pour survivre aux démontages d'espace.
const dismissedCreateRequestByTransport = new WeakMap<TransportAdapter, number>();
// AUI-4567 : mémoriser les cibles de navigation consommées par transport pour éviter toute réapplication au remontage.
const consumedNavNoncesByTransport = new WeakMap<TransportAdapter, Set<number>>();

function isNavNonceConsumed(transport: TransportAdapter, nonce: number): boolean {
  return consumedNavNoncesByTransport.get(transport)?.has(nonce) === true;
}

function markNavNonceConsumed(transport: TransportAdapter, nonce: number): void {
  let set = consumedNavNoncesByTransport.get(transport);
  if (!set) {
    set = new Set<number>();
    consumedNavNoncesByTransport.set(transport, set);
  }
  set.add(nonce);
}

const workspaceKindLabels: ReadonlyMap<string, string> = createLocalizedMap([
  ["git_worktree", "ui.spaces.WorkspacesSpace.copie_git_8f70e9"],
  ["directory", "nav.enterprise.workspaces"],
  ["document_scope", "ui.spaces.WorkspacesSpace.source_documentaire_471606"],
]);
const workspaceStatusLabels: ReadonlyMap<string, string> = createLocalizedMap([
  ["active", "ui.components.AgentGovernanceActions.actif_2eb75f"],
  ["stale", "ui.spaces.KnowledgeSpace.a_verifier_8f5f72"],
  ["retired", "ui.components.InspectorPanel.retire_37523b"],
  ["ready", "ui.components.ProviderProfilesPanel.pret_c5e3c2"],
]);

const storageClockFormat = {
  format(value: Date | number): string {
    return getDateTimeFormatter("workspace-storage-clock", {
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    }).format(value);
  },
};

type WorkspaceListItem = {
  readonly id: string;
  readonly label: string;
  readonly repoId: string | null;
  readonly worktreeId: string | null;
  readonly path: string | null;
  readonly kind: string;
  readonly status: string;
};

type WorkspacesPage = {
  readonly items: readonly WorkspaceListItem[];
  readonly nextCursor: string | null;
};

function decodeWorkspaces(value: unknown): WorkspacesPage {
  const page = asOptionalRecord(value);
  const items = decodeRecordList(value, ["workspaces", "items"]).map((record, index) => {
    const id = readString(record, "workspace_id", String(index));
    const path = readOptionalString(record, "root_path");
    const kind = readString(record, "kind", "directory");
    return {
      id,
      label: path
        ? fileLabel(path)
        : isValidUuid(id)
          ? (workspaceKindLabels.get(kind) ?? t("ui.spaces.WorkspacesSpace.espace_sans_nom_fce6c7"))
          : id,
      repoId: readOptionalString(record, "repo_id"),
      worktreeId: readOptionalString(record, "worktree_id"),
      path,
      kind,
      status: readString(record, "status", "unknown"),
    };
  });
  return {
    items,
    nextCursor: page ? readOptionalString(page, "next_cursor") : null,
  };
}

function decodeWorktrees(value: unknown) {
  const record = asRecord(value);
  const format: GitObjectId["format"] = record.object_format === "sha256" ? "sha256" : "sha1";
  const coverage = asOptionalRecord(record.coverage);
  const items: WorktreeRow[] = decodeRecordList(value, ["items", "worktrees"]).map(
    (item, index) => {
      const oid = asOptionalRecord(item.head_oid);
      const hex = oid ? readOptionalString(oid, "hex") : null;
      return {
        path: readString(item, "path", String(index)),
        worktreeId: readOptionalString(item, "worktree_id"),
        headOid: hex
          ? {
              format:
                oid?.format === "sha256" ? "sha256" : oid?.format === "sha1" ? "sha1" : format,
              hex,
            }
          : null,
        branchRef: readOptionalString(item, "branch_ref"),
        dirty: readString(item, "dirty", "unknown"),
        ownership: readString(item, "ownership", "unknown"),
      };
    },
  );
  return { format, items, coverage: coverage ? readOptionalString(coverage, "status") : null };
}

function decodeManagedWorktree(value: unknown) {
  const record = asRecord(value);
  const id = readOptionalString(record, "worktree_id");
  const path = readOptionalString(record, "canonical_path");
  const oid = asOptionalRecord(record.head_oid);
  const hex = oid ? readOptionalString(oid, "hex") : null;
  const headOid: GitObjectId | null =
    hex && (oid?.format === "sha1" || oid?.format === "sha256")
      ? { format: oid.format, hex }
      : null;
  return {
    id,
    repoId: readOptionalString(record, "repo_id"),
    revision: readOptionalNumber(record, "revision"),
    state: readOptionalString(record, "state"),
    row: path
      ? {
          path,
          worktreeId: id,
          headOid,
          branchRef: readOptionalString(record, "branch_ref"),
          dirty: record.dirty === true ? "dirty" : record.dirty === false ? "clean" : "unknown",
          ownership: "managed",
        }
      : null,
  };
}

function ownershipLabel(state: string) {
  if (state === "managed") return t("ui.spaces.WorkspacesSpace.geree_par_unleash_298450");
  if (state === "external") return "Externe";
  return t("ui.spaces.WorkspacesSpace.propriete_inconnue_29b9c7");
}

function normalizeFsPath(raw: string | null | undefined): string {
  return (raw ?? "").trim().replace(/[\\/]+$/, "");
}

function formatPersistentWorkspaceSummary(label: string | null): string {
  const trimmed = label?.trim() ?? "";
  if (trimmed.length === 0 || /^espace\s+persistant$/i.test(trimmed)) {
    return t("ui.spaces.WorkspacesSpace.votre_dossier_persistant_est_b2dc33");
  }
  if (/^espace\b/i.test(trimmed)) {
    return t("ui.spaces.WorkspacesSpace.p0_est_monte_automatiquement_8a1e55", { p0: trimmed });
  }
  return t("ui.spaces.WorkspacesSpace.volume_p0_monte_automatiquem_cec768", { p0: trimmed });
}

function dirtyStateDescription(dirty: string | undefined): string {
  if (dirty === "dirty") return t("ui.spaces.WorkspacesSpace.avec_modifications_locales_n_215d30");
  if (dirty === "clean") return "propre (aucune modification locale)";
  return t("ui.spaces.WorkspacesSpace.etat_des_modifications_local_ce3142");
}

export function WorkspacesSpace({
  transport,
  diff: providedDiff,
  reportAst: providedAst,
  demoMode = false,
  daemonReady = true,
  createRequest = 0,
  onConsumeCreateRequest,
}: {
  transport: TransportAdapter;
  diff?: DiffDocument | null;
  reportAst?: MarkdownDocumentAst | null;
  demoMode?: boolean;
  daemonReady?: boolean;
  createRequest?: number;
  onConsumeCreateRequest?: () => void;
}) {
  const runtime = useRuntimeContext();
  const readOnlySession = runtime.remoteSession?.read_only === true;
  const k8sManaged =
    isK8sManagedWorkspace(runtime.remoteSession) || runtime.persistentWorkspace !== null;
  const persistentInfo = useMemo(
    () => (k8sManaged ? resolvePersistentWorkspaceInfo(runtime.remoteSession) : null),
    [k8sManaged, runtime.remoteSession],
  );
  // AUI-3468 : distinguer un chemin effectivement confirmé par le service du chemin par défaut théorique.
  const hasConfirmedWorkspaceDir = useMemo(() => {
    const raw =
      runtime.remoteSession?.workspace_dir?.trim() ||
      runtime.remoteSession?.persistent_workspace?.workspace_dir?.trim() ||
      runtime.persistentWorkspace?.workspace_dir?.trim() ||
      null;
    return Boolean(raw);
  }, [runtime.persistentWorkspace?.workspace_dir, runtime.remoteSession]);
  // AUI-3527 : permettre l’actualisation explicite de la jauge de stockage et conserver l’heure du relevé.
  const [livePersistentStats, setLivePersistentStats] = useState<{
    readonly usedBytes: number | null;
    readonly limitMib: number | null;
    readonly workspaceDir: string | null;
    readonly confirmedDir: boolean;
    readonly measuredAt: Date;
  } | null>(null);
  const [initialMeasuredAt] = useState<Date>(() => new Date());
  const [storageRefreshLoading, setStorageRefreshLoading] = useState(false);
  const [storageRefreshError, setStorageRefreshError] = useState<string | null>(null);
  const [quickGuideMode, setQuickGuideMode] = useState<"import" | "clone" | null>(null);
  const [stagedImportFiles, setStagedImportFiles] = useState<readonly string[]>([]);
  const [inlineCloneUrl, setInlineCloneUrl] = useState("");
  const [inlineCloneBranch, setInlineCloneBranch] = useState("");
  const [inlineCloneStatus, setInlineCloneStatus] = useState<{
    readonly kind: "ok" | "error";
    readonly text: string;
  } | null>(null);
  const [retireSwitchedNotice, setRetireSwitchedNotice] = useState(false);

  const { t } = useI18n();
  const headingId = useId();
  const [attempt, setAttempt] = useState(0);
  const context = useContext(ProjectContext);
  const navTarget = useContext(NavigationTargetContext);
  const [adding, setAdding] = useState(false);
  const [dismissedRequest, setDismissedRequest] = useState(
    () => dismissedCreateRequestByTransport.get(transport) ?? 0,
  );
  // AUI-1090 & AUI-1091 : bloquer le formulaire en lecture seule et ne jamais rouvrir une demande fermée.
  const showAdd = !k8sManaged && !readOnlySession && (adding || createRequest > dismissedRequest);
  const [workspacesPagination, setWorkspacesPagination] = useState<{
    readonly cursor: string | null;
    readonly history: readonly (string | null)[];
  }>({ cursor: null, history: [] });
  const [localWorkspaceSelection, setLocalWorkspaceSelection] = useState<WorkspaceListItem | null>(
    null,
  );
  const [navTargetNotice, setNavTargetNotice] = useState<{
    readonly text: string;
    readonly retryable: boolean;
  } | null>(null);
  const [navTargetRetry, setNavTargetRetry] = useState(0);

  const [selected, setSelected] = useState<{
    repo: string;
    workspace: string | null;
    path: string;
  } | null>(null);
  // AUI-3465 / AUI-3466 : conserver le chemin demandé jusqu’à validation de l’inventaire et signaler son absence.
  const [requestedWorktreePath, setRequestedWorktreePath] = useState<string | null>(() =>
    readUrlSearchParam("worktree"),
  );
  // AUI-3469 (P1) : figer la cible (identifiant, dépôt, révision, chemin, branche, état) à l’ouverture de la confirmation.
  const [retireConfirmTarget, setRetireConfirmTarget] = useState<{
    readonly worktreeId: string;
    readonly repoId: string;
    readonly projectId: string;
    readonly revision: number;
    readonly path: string;
    readonly branchRef: string | null;
    readonly dirty: string;
  } | null>(null);
  const [retireGuardNotice, setRetireGuardNotice] = useState<string | null>(null);
  const [prepared, setPrepared] = useState<{ repo: string; source: string; id: string } | null>(
    null,
  );
  const [retiredIds, setRetiredIds] = useState<ReadonlySet<string>>(() => new Set());
  const [retiringId, setRetiringId] = useState<string | null>(null);
  const retiringIdRef = useRef<string | null>(null);
  const demoDiff = useMemo(() => (demoMode ? buildTenThousandLineDiff(40) : null), [demoMode]);
  const demoAst = useMemo(() => (demoMode ? buildInitialReportAst() : null), [demoMode]);

  const projectsDir = useProjectDirectory(transport, null, attempt, daemonReady);
  const activeProject = projectsDir.selectedProjectId;

  useEffect(() => {
    setWorkspacesPagination({ cursor: null, history: [] });
    setLocalWorkspaceSelection(null);
  }, [activeProject]);

  const workspaceId = projectsDir.selectedWorkspaceId ?? localWorkspaceSelection?.id ?? null;
  const activeRepoId = projectsDir.selectedWorkspaceId
    ? projectsDir.selectedWorkspaceRepoId
    : localWorkspaceSelection
      ? localWorkspaceSelection.repoId
      : (projectsDir.selectedProject?.repositories[0]?.repoId ?? null);
  const selectedRepo = projectsDir.selectedProject?.repositories.find(
    (repo) => repo.repoId === activeRepoId,
  );
  const defaultBranch = selectedRepo?.defaultBranch ?? null;
  const contextWorktreeId =
    projectsDir.selectedWorktreeId ?? localWorkspaceSelection?.worktreeId ?? null;

  const scopedReq = useMemo<GuiQueryInput | null>(
    () =>
      daemonReady && activeProject
        ? {
            project_id: activeProject,
            payload: workspacesPagination.cursor
              ? { opaque_cursor: workspacesPagination.cursor }
              : {},
          }
        : null,
    [activeProject, daemonReady, workspacesPagination.cursor],
  );
  const worktreesReq = useMemo<GuiQueryInput | null>(
    () =>
      daemonReady && activeProject && activeRepoId
        ? { project_id: activeProject, payload: { repo_id: activeRepoId } }
        : null,
    [activeProject, activeRepoId, daemonReady],
  );
  const workspacesRead = useIpcRead(
    transport,
    "ListWorkspaces",
    scopedReq,
    decodeWorkspaces,
    attempt,
  );
  const decodeScopedWorktrees = useCallback(
    (value: unknown) => ({ ...decodeWorktrees(value), repoId: activeRepoId }),
    [activeRepoId],
  );
  const worktreesRead = useIpcRead(
    transport,
    "ListWorktrees",
    worktreesReq,
    decodeScopedWorktrees,
    attempt,
  );
  const workspacesPage =
    workspacesRead.state === "ready" ? workspacesRead.data : workspacesRead.previousData;
  const workspaceRows = useMemo(() => workspacesPage?.items ?? [], [workspacesPage]);
  const workspacesListRef = useRef<readonly WorkspaceChoice[]>([]);
  workspacesListRef.current = workspaceRows
    .filter((row) => row.status !== "retired")
    .map((row) => ({
      id: row.id,
      projectId: activeProject ?? "",
      rootPath: row.path ?? row.label,
      status: row.status,
      repoId: row.repoId,
      worktreeId: null,
    }));
  const worktreeData =
    worktreesRead.state === "ready" ? worktreesRead.data : worktreesRead.previousData;
  const worktrees = useMemo(
    () => (worktreeData && worktreeData.repoId === activeRepoId ? worktreeData.items : []),
    [activeRepoId, worktreeData],
  );

  // AUI-1097 / AUI-4567 / AUI-4568 : consommer une cible interne `NavigationTargetContext` de type `workspace`
  // uniquement après aboutissement (libéré si annulé) et persister la consommation par transport.
  useEffect(() => {
    if (
      !navTarget ||
      navTarget.kind !== "workspace" ||
      !navTarget.id ||
      isNavNonceConsumed(transport, navTarget.nonce) ||
      !activeProject ||
      !daemonReady
    ) {
      return;
    }
    if (navTarget.projectId && navTarget.projectId !== activeProject) {
      return;
    }
    if (workspacesRead.state === "loading") {
      return;
    }
    const targetId = navTarget.id;
    const nonce = navTarget.nonce;
    const foundInPage = workspaceRows.find((row) => row.id === targetId);
    if (foundInPage) {
      markNavNonceConsumed(transport, nonce);
      if (foundInPage.status === "retired") {
        setNavTargetNotice({
          text: translate("ui.spaces.WorkspacesSpace.l_espace_de_travail_demande__f7190f"),
          retryable: false,
        });
        return;
      }
      setNavTargetNotice(null);
      setSelected(null);
      setRequestedWorktreePath(null);
      if (context?.setWorkspace) {
        context.setWorkspace({
          id: foundInPage.id,
          projectId: activeProject,
          rootPath: foundInPage.path ?? "",
          repoId: foundInPage.repoId,
          worktreeId: foundInPage.worktreeId,
          status: foundInPage.status,
        });
      } else {
        setLocalWorkspaceSelection(foundInPage);
      }
      return;
    }

    let cancelled = false;
    void transport
      .executeQuery("GetWorkspace", {
        project_id: activeProject,
        payload: { workspace_id: targetId },
      })
      .then((response) => {
        if (cancelled) return;
        markNavNonceConsumed(transport, nonce);
        const item = asOptionalRecord(response.result);
        const wsId = item ? readOptionalString(item, "workspace_id") : null;
        const rootPath = item ? readOptionalString(item, "root_path") : null;
        const status = item ? readString(item, "status", "unknown") : "unknown";
        const itemProjectId = item ? readOptionalString(item, "project_id") : null;
        if (
          !item ||
          wsId !== targetId ||
          (itemProjectId !== null && itemProjectId !== activeProject) ||
          status === "retired"
        ) {
          setNavTargetNotice({
            text:
              status === "retired"
                ? translate("ui.spaces.WorkspacesSpace.l_espace_de_travail_demande__e4a3a7")
                : translate("ui.spaces.WorkspacesSpace.l_espace_de_travail_demande__39dac0"),
            retryable: false,
          });
          return;
        }
        const repoId = readOptionalString(item, "repo_id");
        const worktreeId = readOptionalString(item, "worktree_id");
        setNavTargetNotice(null);
        setSelected(null);
        setRequestedWorktreePath(null);
        if (context?.setWorkspace) {
          context.setWorkspace({
            id: targetId,
            projectId: activeProject,
            rootPath: rootPath ?? "",
            repoId,
            worktreeId,
            status,
          });
        } else {
          setLocalWorkspaceSelection({
            id: targetId,
            label: rootPath ? fileLabel(rootPath) : targetId,
            repoId,
            worktreeId,
            path: rootPath,
            kind: readString(item, "kind", "directory"),
            status,
          });
        }
      })
      .catch(() => {
        if (!cancelled) {
          setNavTargetNotice({
            text: translate("ui.spaces.WorkspacesSpace.impossible_de_charger_l_espa_aeb153"),
            retryable: true,
          });
        }
      });
    return () => {
      cancelled = true;
    };
  }, [
    activeProject,
    context,
    daemonReady,
    navTarget,
    navTargetRetry,
    transport,
    workspaceRows,
    workspacesRead.state,
  ]);

  const selectedWorkspace =
    workspaceRows.find((row) => row.id === workspaceId) ??
    (localWorkspaceSelection?.id === workspaceId ? localWorkspaceSelection : undefined);
  const hasManualSelection = Boolean(
    selected && selected.repo === activeRepoId && selected.workspace === workspaceId,
  );
  const activeManualPath = hasManualSelection ? (selected?.path ?? null) : null;
  const hasExplicitRequestedWorktree = Boolean(!hasManualSelection && requestedWorktreePath);
  const manualWorktree = activeManualPath
    ? worktrees.find((item) => item.path === activeManualPath)
    : undefined;
  const requestedWorktreeMatch = hasExplicitRequestedWorktree
    ? worktrees.find((item) => item.path === requestedWorktreePath)
    : undefined;
  const missingRequestedWorktree =
    hasExplicitRequestedWorktree && worktreesRead.state === "ready" && !requestedWorktreeMatch;
  const observedWorktree = hasManualSelection
    ? manualWorktree
    : hasExplicitRequestedWorktree
      ? requestedWorktreeMatch
      : contextWorktreeId
        ? (worktrees.find((item) => item.worktreeId === contextWorktreeId) ??
          worktrees.find((item) => item.path === selectedWorkspace?.path))
        : (worktrees.find((item) => item.path === selectedWorkspace?.path) ?? worktrees[0]);
  const listedId =
    observedWorktree?.worktreeId ??
    workspaceRows.find(
      (row) =>
        observedWorktree?.path === row.path &&
        row.repoId === activeRepoId &&
        row.worktreeId !== null,
    )?.worktreeId ??
    null;
  const selectedId =
    hasManualSelection || hasExplicitRequestedWorktree ? listedId : (contextWorktreeId ?? listedId);

  const detailRequest = useMemo<GuiQueryInput | null>(
    () =>
      daemonReady && activeProject && activeRepoId && selectedId
        ? {
            project_id: activeProject,
            payload: { worktree_id: selectedId, repo_id: activeRepoId },
          }
        : null,
    [activeProject, activeRepoId, daemonReady, selectedId],
  );
  const detail = useIpcRead(
    transport,
    "GetWorktree",
    detailRequest,
    decodeManagedWorktree,
    attempt,
  );
  const detailData = detail.state === "ready" ? detail.data : detail.previousData;
  const matchingDetail =
    detailData && detailData.id === selectedId && detailData.repoId === activeRepoId
      ? detailData
      : null;
  const managed = detail.state === "ready" ? matchingDetail : null;
  const preferredWorktree = observedWorktree ?? matchingDetail?.row ?? null;
  const selectableWorktrees =
    matchingDetail?.row && !worktrees.some((r) => r.path === matchingDetail.row?.path)
      ? [...worktrees, matchingDetail.row]
      : worktrees;

  // AUI-3469 (P1) : fermer la confirmation de retrait si la sélection active change.
  useEffect(() => {
    if (!retireConfirmTarget) return;
    if (
      selectedId !== retireConfirmTarget.worktreeId ||
      activeRepoId !== retireConfirmTarget.repoId ||
      activeProject !== retireConfirmTarget.projectId
    ) {
      setRetireConfirmTarget(null);
      setRetireGuardNotice(t("ui.spaces.WorkspacesSpace.la_selection_a_change_la_con_63c5c6"));
    }
  }, [activeProject, activeRepoId, retireConfirmTarget, selectedId, t]);

  const refreshPersistentStorage = useCallback(async () => {
    if (!k8sManaged || typeof globalThis.fetch !== "function") return;
    setStorageRefreshLoading(true);
    setStorageRefreshError(null);
    try {
      const response = await globalThis.fetch(`${readWebBasePath()}/api/v1/auth/status`, {
        method: "GET",
        credentials: "same-origin",
        headers: { Accept: "application/json" },
      });
      if (!response.ok) {
        throw new Error(`HTTP ${String(response.status)}`);
      }
      const rawBody: unknown = await response.json();
      const body = asOptionalRecord(rawBody);
      if (!body) throw new Error(t("ui.spaces.WorkspacesSpace.reponse_invalide_3ed27e"));
      const pw = asOptionalRecord(body.persistent_workspace);
      const rawDir =
        readOptionalString(body, "workspace_dir") ??
        (pw ? readOptionalString(pw, "workspace_dir") : null);
      const nextUsed =
        readOptionalNumber(body, "storage_used_bytes") ??
        (pw ? readOptionalNumber(pw, "storage_used_bytes") : null);
      const nextLimit =
        readOptionalNumber(body, "storage_limit_mib") ??
        (pw ? readOptionalNumber(pw, "storage_limit_mib") : null);
      setLivePersistentStats({
        usedBytes: nextUsed,
        limitMib: nextLimit,
        workspaceDir: rawDir,
        confirmedDir: Boolean(rawDir),
        measuredAt: new Date(),
      });
    } catch {
      setStorageRefreshError("Actualisation de la mesure indisponible.");
    } finally {
      setStorageRefreshLoading(false);
    }
  }, [k8sManaged, t]);

  const refresh = useCallback(() => {
    setAttempt((number) => number + 1);
    if (k8sManaged) {
      void refreshPersistentStorage();
    }
  }, [k8sManaged, refreshPersistentStorage]);
  const handleCommandSuccess = useCallback(
    (operation: string) => {
      if (operation === "RetireWorktree") {
        const retired = retiringIdRef.current;
        if (retired) {
          retiringIdRef.current = null;
          setRetiringId(null);
          setRetiredIds((prev) => {
            const next = new Set(prev);
            next.add(retired);
            return next;
          });
          setSelected(null);
          if (contextWorktreeId === retired) {
            const primaryWorkspace =
              workspacesListRef.current.find(
                (item) => item.id !== retired && item.status !== "retired",
              ) ?? null;
            context?.setWorkspace?.(primaryWorkspace);
            if (primaryWorkspace) {
              setRetireSwitchedNotice(true);
            }
          }
        }
      }
      setAttempt((number) => number + 1);
    },
    [context, contextWorktreeId],
  );
  const command = useSpaceCommand(transport, handleCommandSuccess);

  // AUI-1095 : garder la cible verrouillée pendant une issue inconnue ou réessayable de RetireWorktree.
  const retireCommandBlocked =
    command.state.kind === "outcome_unknown" ||
    command.state.kind === "retryable" ||
    command.state.kind === "stale_lineage";
  const uncertainRetireId =
    (command.state.kind === "outcome_unknown" || command.state.kind === "retryable") &&
    command.state.operation === "RetireWorktree"
      ? command.state.command.aggregate_id
      : null;

  const isSelectedRetired = Boolean(
    selectedId &&
    (matchingDetail?.state === "retired" ||
      retiredIds.has(selectedId) ||
      retiringId === selectedId ||
      uncertainRetireId === selectedId),
  );
  const diffWorktreeId = selectedId && !isSelectedRetired ? selectedId : null;

  // AUI-1093 : lorsqu'une copie externe sans worktree_id est sélectionnée dans un dépôt possédant
  // au moins une copie gérée active, `GetWorkspaceDiff({ repo_id })` résout la copie gérée (`core_admin.rs:4555`).
  // On refuse alors d'afficher le diff d'une autre copie comme s'il s'agissait de la copie externe choisie.
  const hasOtherActiveManagedWorktree = useMemo(() => {
    if (!activeRepoId) return false;
    if (
      worktrees.some(
        (item) =>
          item.ownership === "managed" &&
          item.path !== preferredWorktree?.path &&
          (!item.worktreeId || !retiredIds.has(item.worktreeId)),
      )
    ) {
      return true;
    }
    return workspaceRows.some(
      (row) =>
        row.repoId === activeRepoId &&
        row.worktreeId !== null &&
        row.status !== "retired" &&
        !retiredIds.has(row.worktreeId) &&
        row.path !== preferredWorktree?.path,
    );
  }, [activeRepoId, preferredWorktree?.path, retiredIds, workspaceRows, worktrees]);

  const repoRootPath = normalizeFsPath(selectedRepo?.rootPath);
  const selectedWorktreePath = normalizeFsPath(preferredWorktree?.path);
  // AUI-1093 : même sans copie gérée active, un worktree externe dont le chemin diffère de la
  // racine du dépôt ne peut pas être ciblé par GetWorkspaceDiff({ repo_id }) sans risquer d'afficher
  // le diff de la racine du dépôt à la place de la copie externe choisie.
  const isNonRootExternalWorktree = Boolean(
    preferredWorktree &&
    diffWorktreeId === null &&
    !isSelectedRetired &&
    ((repoRootPath.length > 0 && selectedWorktreePath !== repoRootPath) ||
      (repoRootPath.length === 0 &&
        preferredWorktree.ownership === "external" &&
        worktrees.length > 1)),
  );

  const externalDiffAmbiguous = Boolean(
    preferredWorktree &&
    diffWorktreeId === null &&
    !isSelectedRetired &&
    (hasOtherActiveManagedWorktree || isNonRootExternalWorktree),
  );

  const diffRequest = useMemo<GuiQueryInput | null>(
    () =>
      daemonReady &&
      !demoMode &&
      providedDiff === undefined &&
      activeProject &&
      activeRepoId &&
      !externalDiffAmbiguous
        ? {
            project_id: activeProject,
            payload: {
              repo_id: activeRepoId,
              ...(diffWorktreeId ? { worktree_id: diffWorktreeId } : {}),
            },
          }
        : null,
    [
      activeProject,
      activeRepoId,
      daemonReady,
      demoMode,
      diffWorktreeId,
      externalDiffAmbiguous,
      providedDiff,
    ],
  );
  const decodeDiff = useCallback(
    (value: unknown) =>
      decodeWorkspaceDiffOutcome(value, projectsDir.selectedProject?.name ?? null),
    [projectsDir.selectedProject?.name],
  );
  const diffRead = useIpcRead(transport, "GetWorkspaceDiff", diffRequest, decodeDiff, attempt);
  const diffOutcome = diffRead.state === "ready" ? diffRead.data : null;
  // AUI-1096 : distinguer clairement la lecture en cours d'une absence de diff.
  const diffLoading = Boolean(
    diffRequest && providedDiff === undefined && !demoMode && diffRead.state === "loading",
  );
  const effectiveDiff =
    providedDiff !== undefined
      ? providedDiff
      : diffOutcome?.kind === "diff"
        ? diffOutcome.diff
        : demoDiff;
  const effectiveAst = providedAst !== undefined ? providedAst : demoAst;

  const aggregateId =
    prepared && activeRepoId === prepared.repo && preferredWorktree?.path === prepared.source
      ? prepared.id
      : selectedId;

  // AUI-3465 : préserver le paramètre ?worktree= au montage jusqu’à validation de l’inventaire.
  useUrlSearchParamSync({
    worktree: activeManualPath ?? requestedWorktreePath ?? null,
  });

  // AUI-3467 / AUI-3468 / AUI-3526 / AUI-3527 : préserver l’absence de mesure (null != 0),
  // le caractère confirmé ou par défaut du chemin et l’horodatage du relevé.
  const effectiveWorkspaceDir =
    livePersistentStats?.workspaceDir ?? persistentInfo?.workspaceDir ?? "/workspace/work";
  const effectiveDirConfirmed = livePersistentStats
    ? livePersistentStats.confirmedDir
    : hasConfirmedWorkspaceDir;
  const usedBytes: number | null = livePersistentStats
    ? livePersistentStats.usedBytes
    : (persistentInfo?.storageUsedBytes ?? null);
  const usedMibExact = usedBytes !== null ? usedBytes / (1024 * 1024) : null;
  const limitMib = livePersistentStats
    ? (livePersistentStats.limitMib ?? persistentInfo?.storageLimitMib ?? null)
    : (persistentInfo?.storageLimitMib ?? null);
  const storagePercent =
    usedMibExact !== null && limitMib !== null && limitMib > 0
      ? Math.min(100, Math.round((usedMibExact / limitMib) * 100))
      : null;
  const storageMeasuredAt = livePersistentStats?.measuredAt ?? initialMeasuredAt;

  // AUI-3984 : retrouver l’espace correspondant au dossier persistant pour permettre d’y revenir.
  const persistentWorkspaceRow = useMemo(
    () =>
      k8sManaged
        ? (workspaceRows.find(
            (row) => row.path === effectiveWorkspaceDir && row.status !== "retired",
          ) ?? null)
        : null,
    [effectiveWorkspaceDir, k8sManaged, workspaceRows],
  );
  const selectWorkspaceItem = useCallback(
    (item: WorkspaceListItem) => {
      if (!activeProject || !context?.setWorkspace) return;
      if (navTarget?.kind === "workspace") {
        markNavNonceConsumed(transport, navTarget.nonce);
      }
      setNavTargetNotice(null);
      setSelected(null);
      setRequestedWorktreePath(null);
      context.setWorkspace({
        id: item.id,
        projectId: activeProject,
        rootPath: item.path ?? "",
        repoId: item.repoId,
        worktreeId: item.worktreeId,
        status: item.status,
      });
    },
    [activeProject, context, navTarget, transport],
  );

  const canRetireWorktree = Boolean(
    !readOnlySession &&
    !retireCommandBlocked &&
    managed &&
    managed.revision !== null &&
    managed.state !== "retired" &&
    command.state.kind !== "submitting" &&
    selectedId !== uncertainRetireId,
  );
  const retireDisabledReason = readOnlySession
    ? t("ui.spaces.ConnectorSetup.action_desactivee_en_session_be752b")
    : command.state.kind === "submitting"
      ? "Retrait en cours…"
      : command.state.kind === "outcome_unknown"
        ? t("ui.spaces.WorkspacesSpace.issue_du_retrait_precedent_i_82aa4b")
        : command.state.kind === "retryable"
          ? t("ui.spaces.WorkspacesSpace.retrait_precedent_en_attente_fbf85d")
          : command.state.kind === "stale_lineage"
            ? t("ui.spaces.WorkspacesSpace.session_du_service_obsolete__29bda0")
            : !managed || managed.revision === null
              ? t("ui.spaces.WorkspacesSpace.seule_une_copie_geree_par_un_183a6c")
              : managed.state === "retired"
                ? t("ui.spaces.WorkspacesSpace.cette_copie_est_deja_retiree_7ed3cb")
                : null;

  return (
    <section className="catalog-page exploration-page workspaces-page" aria-labelledby={headingId}>
      <CatalogHeader
        id={headingId}
        title={t("ui.spaces.WorkspacesSpace.dossier_de_travail_96b630")}
        description={
          k8sManaged
            ? effectiveDirConfirmed
              ? t("ui.spaces.WorkspacesSpace.votre_dossier_de_travail_per_415022")
              : t("ui.spaces.WorkspacesSpace.votre_espace_de_travail_est__ff1c35")
            : "Retrouvez les dossiers et copies Git de votre projet."
        }
        actions={
          <>
            {!k8sManaged &&
            !readOnlySession &&
            !demoMode &&
            activeProject &&
            workspaceRows.length > 0 ? (
              <Button
                className="control-button control-button-primary"
                onPress={() => {
                  setAdding(true);
                }}
                data-testid="workspaces-btn-ajouter-un-espace-de-travail"
              >
                {t("ui.spaces.WorkspaceAddForm.ajouter_un_espace_de_travail_0932c1")}{" "}
              </Button>
            ) : null}
            <Button
              className="control-button"
              onPress={refresh}
              data-testid="workspaces-btn-actualiser-les-espaces"
            >
              {t("ui.spaces.WorkspacesSpace.actualiser_les_espaces_01ff89")}{" "}
            </Button>
          </>
        }
      />
      {navTargetNotice ? (
        <div
          className="space-warning-box"
          role="alert"
          data-testid="workspace-nav-target-unavailable"
        >
          <span>{navTargetNotice.text}</span>
          {navTargetNotice.retryable ? (
            <Button
              className="control-button"
              onPress={() => {
                setNavTargetNotice(null);
                setNavTargetRetry((n) => n + 1);
              }}
              data-testid="workspaces-btn-reessayer-la-selection"
            >
              {t("ui.spaces.WorkspacesSpace.reessayer_la_selection_57ee11")}{" "}
            </Button>
          ) : null}
        </div>
      ) : null}
      {k8sManaged && persistentInfo ? (
        <section
          className="persistent-workspace-card"
          aria-label={t("ui.spaces.WorkspacesSpace.dossier_de_travail_persistan_15cbad")}
          data-testid="persistent-workspace-card"
        >
          <div className="catalog-row">
            <div className="ui-remote-card-head">
              <FolderCheck size={18} strokeWidth={1.85} aria-hidden="true" />
              <h3>{t("ui.spaces.WorkspacesSpace.dossier_de_travail_persistan_15cbad")}</h3>
            </div>
            <span
              className={effectiveDirConfirmed ? "badge badge-success" : "badge badge-attention"}
              data-testid="persistent-workspace-badge"
            >
              {effectiveDirConfirmed
                ? t("ui.spaces.WorkspacesSpace.persistant_conserve_au_redem_c0734c")
                : t("ui.spaces.WorkspacesSpace.persistant_montage_non_confi_cdd5e8")}
            </span>
          </div>
          <p className="space-subtitle">
            {effectiveDirConfirmed
              ? formatPersistentWorkspaceSummary(persistentInfo.label)
              : t("ui.spaces.WorkspacesSpace.emplacement_par_defaut_atten_8d1472", {
                  p0: effectiveWorkspaceDir,
                })}
          </p>
          {persistentWorkspaceRow &&
          workspaceId !== null &&
          persistentWorkspaceRow.id !== workspaceId &&
          context?.setWorkspace ? (
            <div className="space-actions">
              <Button
                className="control-button"
                onPress={() => {
                  selectWorkspaceItem(persistentWorkspaceRow);
                }}
                data-testid="workspaces-btn-revenir-au-dossier-persistan"
              >
                {t("ui.spaces.WorkspacesSpace.revenir_au_dossier_persistan_810b21")}{" "}
              </Button>
            </div>
          ) : null}
          <dl className="ui-struct-kv-grid">
            <div className="ui-struct-kv-item">
              <dt>
                {effectiveDirConfirmed
                  ? t("ui.spaces.WorkspacesSpace.dossier_monte_7a7e5b")
                  : t("ui.spaces.WorkspacesSpace.emplacement_attendu_par_defa_552a5c")}
              </dt>
              <dd className="mono" data-testid="persistent-workspace-dir">
                {effectiveWorkspaceDir}
              </dd>
            </div>
            <div className="ui-struct-kv-item" data-testid="persistent-workspace-storage-gauge">
              <dt>
                <HardDrive size={13} strokeWidth={1.85} aria-hidden="true" />{" "}
                {t("ui.spaces.WorkspacesSpace.stockage_persistant_2c868b")}{" "}
              </dt>
              <dd className="space-stack">
                {usedBytes === null ? (
                  <span>
                    {t("ui.spaces.WorkspacesSpace.occupation_indisponible_8f93bf")}{" "}
                    {limitMib !== null ? ` · plafond ${formatLocalizedNumber(limitMib)} Mio` : ""}
                  </span>
                ) : (
                  <>
                    <span>
                      {limitMib !== null
                        ? `${formatBytesAsMib(usedBytes)} / ${formatLocalizedNumber(limitMib)} Mio${storagePercent !== null ? ` (~${String(storagePercent)} % estimés)` : ""}`
                        : t("ui.spaces.WorkspacesSpace.p0_estimes_2a17cb", {
                            p0: formatBytesAsMib(usedBytes),
                          })}
                    </span>
                    {limitMib !== null && limitMib > 0 && usedMibExact !== null ? (
                      <progress
                        value={Math.min(usedMibExact, limitMib)}
                        max={limitMib}
                        aria-label={t(
                          "ui.spaces.WorkspacesSpace.occupation_estimee_du_dossie_3f2669",
                        )}
                      />
                    ) : null}
                    <span
                      className="catalog-caption"
                      title={t("ui.spaces.WorkspacesSpace.estimation_plafonnee_a_10_00_5224d8")}
                      data-testid="persistent-workspace-storage-caption"
                    >
                      {t("ui.spaces.WorkspacesSpace.occupation_estimee_releve_a_063d82")}{" "}
                      <span className="tabular-nums">
                        {storageClockFormat.format(storageMeasuredAt)}
                      </span>
                    </span>
                  </>
                )}
                <div className="space-actions">
                  <Button
                    className="control-button"
                    isDisabled={storageRefreshLoading}
                    onPress={() => {
                      void refreshPersistentStorage();
                    }}
                    data-testid="workspaces-btn-actualiser-la-mesure"
                  >
                    {storageRefreshLoading
                      ? "Actualisation…"
                      : t("ui.spaces.WorkspacesSpace.actualiser_la_mesure_c4e4ee")}
                  </Button>
                  {storageRefreshError ? (
                    <span
                      className="catalog-caption"
                      role="status"
                      data-testid="workspaces-alert-item-l1050"
                    >
                      {storageRefreshError}
                    </span>
                  ) : null}
                </div>
              </dd>
            </div>
          </dl>
          {!readOnlySession ? (
            <div className="space-actions space-mt-2" data-testid="persistent-workspace-quick-ctas">
              <Button
                className="control-button control-button-primary"
                onPress={() => {
                  setQuickGuideMode((current) => (current === "import" ? null : "import"));
                }}
                data-testid="workspaces-btn-item-l1060"
              >
                <FolderUp size={15} strokeWidth={1.85} aria-hidden="true" />
                <span>{t("ui.spaces.WorkspacesSpace.importer_des_fichiers_29d729")}</span>
              </Button>
              <Button
                className="control-button"
                onPress={() => {
                  setQuickGuideMode((current) => (current === "clone" ? null : "clone"));
                }}
                data-testid="workspaces-btn-item-l1069"
              >
                <GitBranch size={15} strokeWidth={1.85} aria-hidden="true" />
                <span>{t("ui.spaces.WorkspacesSpace.cloner_un_depot_git_e400f2")}</span>
              </Button>
            </div>
          ) : null}
          {quickGuideMode === "import" ? (
            <div
              className="space-receipt-card space-mt-2"
              role="region"
              aria-label={t("ui.spaces.WorkspacesSpace.importer_des_fichiers_dans_l_4560b6")}
              data-testid="workspace-quick-import-guide"
            >
              <div className="space-stack" data-testid="workspace-inline-import-zone">
                <strong>{t("m321.workspaces.inlineImportTitle")}</strong>
                <p className="space-subtitle">
                  {t("m321.workspaces.inlineImportDrop", { dir: effectiveWorkspaceDir })}
                </p>
                <div className="space-actions space-mt-1">
                  <label className="control-button control-button-primary">
                    <span>{t("m321.workspaces.inlineImportChoose")}</span>
                    <UiFileInput
                      multiple
                      className="sr-only"
                      data-testid="workspace-inline-import-input"
                      onChange={(event) => {
                        const files = Array.from(event.currentTarget.files ?? []);
                        if (files.length === 0) return;
                        setStagedImportFiles(files.map((f) => f.name));
                        void refreshPersistentStorage();
                      }}
                    />
                  </label>
                  <Button
                    className="control-button"
                    onPress={() => {
                      if (typeof window !== "undefined") {
                        pushUnleashRoute({ destination: "chat" });
                        window.dispatchEvent(new PopStateEvent("popstate"));
                      }
                    }}
                    data-testid="workspaces-btn-ouvrir-le-chat-pour-deposer"
                  >
                    {t("ui.spaces.WorkspacesSpace.ouvrir_le_chat_pour_deposer__48df5f")}{" "}
                  </Button>
                </div>
                {stagedImportFiles.length > 0 ? (
                  <p
                    role="status"
                    className="catalog-caption"
                    data-testid="workspace-inline-import-status"
                  >
                    {t("m321.workspaces.inlineImportDone", {
                      count: String(stagedImportFiles.length),
                    })}{" "}
                    ({stagedImportFiles.join(", ")})
                  </p>
                ) : null}
              </div>
            </div>
          ) : quickGuideMode === "clone" ? (
            <div
              className="space-receipt-card space-mt-2"
              role="region"
              aria-label={t("ui.spaces.WorkspacesSpace.cloner_un_depot_git_dans_le__3fb4b8")}
              data-testid="workspace-quick-clone-guide"
            >
              <form
                className="space-stack"
                data-testid="workspace-inline-clone-form"
                onSubmit={(event) => {
                  event.preventDefault();
                  const trimmedUrl = inlineCloneUrl.trim();
                  const isSafeGitUrl =
                    /^https:\/\/[A-Za-z0-9._-]+(?::\d+)?\/[^\s]+$/i.test(trimmedUrl) ||
                    /^ssh:\/\/[^\s]+$/i.test(trimmedUrl) ||
                    /^git@[A-Za-z0-9._-]+:[^\s]+$/i.test(trimmedUrl);
                  if (!isSafeGitUrl) {
                    setInlineCloneStatus({
                      kind: "error",
                      text: t("m321.workspaces.inlineCloneInvalidUrl"),
                    });
                    return;
                  }
                  setInlineCloneStatus({
                    kind: "ok",
                    text: t("m321.workspaces.inlineCloneQueued", { url: trimmedUrl }),
                  });
                  if (activeProject) {
                    void command.submit("DeclareWorkIntent", {
                      projectId: activeProject,
                      aggregateId: activeProject,
                      expectedRevision: 0,
                      payload: {
                        kind: "git_clone",
                        root_path: `${effectiveWorkspaceDir}/${
                          trimmedUrl
                            .split("/")
                            .filter(Boolean)
                            .at(-1)
                            ?.replace(/\.git$/i, "") ?? "repo"
                        }`,
                        remote_url: trimmedUrl,
                        ...(inlineCloneBranch.trim() ? { branch: inlineCloneBranch.trim() } : {}),
                      },
                    });
                  }
                  refresh();
                }}
              >
                <strong>{t("m321.workspaces.inlineCloneTitle")}</strong>
                <div className="space-inline-form">
                  <input
                    type="text"
                    className="control-input"
                    data-testid="workspace-inline-clone-url"
                    value={inlineCloneUrl}
                    placeholder={t("m321.workspaces.inlineCloneUrl")}
                    aria-label={t("m321.workspaces.inlineCloneUrl")}
                    onChange={(e) => {
                      setInlineCloneUrl(e.currentTarget.value);
                      setInlineCloneStatus(null);
                    }}
                  />
                  <input
                    type="text"
                    className="control-input"
                    data-testid="workspace-inline-clone-branch"
                    value={inlineCloneBranch}
                    placeholder={t("m321.workspaces.inlineCloneBranch")}
                    aria-label={t("m321.workspaces.inlineCloneBranch")}
                    onChange={(e) => {
                      setInlineCloneBranch(e.currentTarget.value);
                    }}
                  />
                  <button
                    type="submit"
                    className="control-button control-button-primary"
                    data-testid="workspace-inline-clone-submit"
                  >
                    {t("m321.workspaces.inlineCloneSubmit")}
                  </button>
                </div>
                {inlineCloneStatus ? (
                  <p
                    role={inlineCloneStatus.kind === "error" ? "alert" : "status"}
                    className={
                      inlineCloneStatus.kind === "error" ? "space-error-box" : "catalog-caption"
                    }
                    data-testid="workspace-inline-clone-status"
                  >
                    {inlineCloneStatus.text}
                  </p>
                ) : null}
              </form>
            </div>
          ) : null}
        </section>
      ) : null}
      {!k8sManaged && !readOnlySession && activeProject && showAdd ? (
        <WorkspaceAddForm
          key={activeProject}
          transport={transport}
          projectId={activeProject}
          demoMode={demoMode}
          onChange={refresh}
          onSelected={(workspace) => {
            context?.setWorkspace?.(workspace);
          }}
          onClose={() => {
            setAdding(false);
            setDismissedRequest(createRequest);
            dismissedCreateRequestByTransport.set(transport, createRequest);
            onConsumeCreateRequest?.();
          }}
        />
      ) : null}
      <div className={activeRepoId ? "catalog-layout" : "catalog-stack"}>
        <section
          className="catalog-pane"
          aria-label={t("ui.spaces.WorkspacesSpace.espaces_enregistres_bb5d0b")}
        >
          <h3>{t("ui.spaces.WorkspacesSpace.espaces_du_projet_7554b0")}</h3>
          {retireSwitchedNotice ? (
            <p
              className="space-receipt-card"
              role="status"
              data-testid="workspace-retire-switched-primary"
            >
              {t("m321.workspaces.retiredSwitchedPrimary")}
            </p>
          ) : null}
          {!activeProject ? (
            <EmptyState
              compact
              icon={<FolderCheck size={18} strokeWidth={1.85} aria-hidden="true" />}
              title={t("empty.noProjectTitle")}
              description={t("empty.workspacesNoProject")}
              action={
                <Button
                  className="control-button control-button-primary"
                  data-testid="workspaces-empty-choose-project"
                  onPress={() => {
                    openShellContextSelector();
                  }}
                >
                  {t("empty.chooseProjectCta")}
                </Button>
              }
              testId="workspaces-empty-no-project-title"
            />
          ) : (
            <>
              <QueryStateView
                reading={workspacesRead}
                emptyCheck={() => false}
                emptyLabel={t("ui.spaces.WorkspacesSpace.aucun_espace_enregistre_pour_7ce193")}
                loadingLabel={t("ui.spaces.WorkspacesSpace.chargement_des_espaces_cad4f2")}
                errorLabel={t("ui.spaces.WorkspacesSpace.impossible_de_charger_les_es_086118")}
                onRetry={refresh}
                testId="workspaces-query-item-l1286"
              >
                {(page) =>
                  page.items.length === 0 ? (
                    <div className="exploration-empty">
                      <h4>{t("ui.spaces.WorkspacesSpace.votre_projet_a_portee_de_mai_dec01a")}</h4>
                      <p>
                        {k8sManaged && persistentInfo
                          ? effectiveDirConfirmed
                            ? t("ui.spaces.WorkspacesSpace.votre_dossier_persistant_p0__b7fb04", {
                                p0: effectiveWorkspaceDir,
                              })
                            : `Emplacement persistant attendu (${effectiveWorkspaceDir}) : montage en attente de confirmation.`
                          : t("ui.spaces.WorkspacesSpace.aucun_espace_enregistre_pour_7ce193")}
                      </p>
                      {!k8sManaged && !readOnlySession && !demoMode ? (
                        <Button
                          className="control-button control-button-primary"
                          onPress={() => {
                            setAdding(true);
                          }}
                          data-testid="workspaces-btn-ajouter-un-espace-de-travail-2"
                        >
                          {t("ui.spaces.WorkspaceAddForm.ajouter_un_espace_de_travail_0932c1")}{" "}
                        </Button>
                      ) : !k8sManaged && demoMode ? (
                        <p
                          className="catalog-caption"
                          role="note"
                          data-testid="workspace-add-demo-note"
                        >
                          {t("ui.spaces.WorkspacesSpace.l_ajout_d_espace_de_travail__c4229c")}{" "}
                        </p>
                      ) : !k8sManaged && readOnlySession ? (
                        <p className="catalog-caption" role="note">
                          {t("ui.spaces.WorkspacesSpace.l_ajout_d_espace_de_travail__6cfc9a")}{" "}
                        </p>
                      ) : null}
                    </div>
                  ) : (
                    <>
                      <ul className="exploration-cards">
                        {page.items.map((item) => {
                          const isPersistentRow = k8sManaged && item.path === effectiveWorkspaceDir;
                          const alreadyActivePersistent =
                            isPersistentRow &&
                            (item.id === workspaceId ||
                              (workspaceId === null && page.items.length === 1));
                          return (
                            <li key={item.id} className="exploration-card">
                              <div className="catalog-row">
                                <div className="catalog-row-name">
                                  <strong>{item.label}</strong>
                                  <span className="catalog-caption">
                                    {workspaceKindLabels.get(item.kind) ?? item.kind}
                                    {item.id === workspaceId
                                      ? t("ui.spaces.WorkspacesSpace.selectionne_b96d1d")
                                      : ""}
                                  </span>
                                </div>
                                <CatalogStatus
                                  label={
                                    workspaceStatusLabels.get(item.status) ??
                                    t("ui.spaces.KnowledgeSpace.etat_inconnu_93cc4b")
                                  }
                                  tone={
                                    item.status === "active" || item.status === "ready"
                                      ? "success"
                                      : "neutral"
                                  }
                                />
                              </div>
                              {/* AUI-3984 : proposer le retour vers le dossier persistant lorsqu’un autre espace est actif. */}
                              {context?.setWorkspace &&
                              item.id !== workspaceId &&
                              item.status !== "retired" &&
                              !alreadyActivePersistent ? (
                                <Button
                                  className="control-button"
                                  onPress={() => {
                                    selectWorkspaceItem(item);
                                  }}
                                  data-testid="workspaces-btn-item-l1368"
                                >
                                  {isPersistentRow
                                    ? "Revenir au dossier persistant"
                                    : "Utiliser cet espace"}
                                </Button>
                              ) : null}
                              {/* AUI-3635 : afficher l’identifiant complet recherchable dans le sélecteur global. */}
                              <CatalogDetails title={t("topbar.technicalDetails")}>
                                <CatalogMeta
                                  rows={[
                                    ["Identifiant", item.id],
                                    ["Chemin", item.path],
                                    ["Dépôt", item.repoId],
                                  ]}
                                />
                              </CatalogDetails>
                            </li>
                          );
                        })}
                      </ul>
                      {page.nextCursor || workspacesPagination.cursor ? (
                        <div
                          className="space-actions"
                          aria-label={t("ui.spaces.WorkspacesSpace.pagination_des_espaces_85b208")}
                        >
                          {workspacesPagination.history.length > 0 ? (
                            <Button
                              className="control-button"
                              onPress={() => {
                                setWorkspacesPagination((prev) => ({
                                  cursor: prev.history.at(-1) ?? null,
                                  history: prev.history.slice(0, -1),
                                }));
                              }}
                              data-testid="workspaces-btn-page-precedente"
                            >
                              {t("ui.components.TimelinePanel.page_precedente_9e15de")}{" "}
                            </Button>
                          ) : null}
                          {workspacesPagination.cursor ? (
                            <Button
                              className="control-button"
                              onPress={() => {
                                setWorkspacesPagination({ cursor: null, history: [] });
                              }}
                              data-testid="workspaces-btn-premiere-page"
                            >
                              {t("ui.components.ProviderProfilesPanel.premiere_page_809f48")}{" "}
                            </Button>
                          ) : null}
                          {page.nextCursor ? (
                            <Button
                              className="control-button"
                              onPress={() => {
                                const next = page.nextCursor;
                                setWorkspacesPagination((prev) => ({
                                  cursor: next,
                                  history: [...prev.history, prev.cursor],
                                }));
                              }}
                              data-testid="workspaces-btn-page-suivante"
                            >
                              {t("ui.components.TimelinePanel.page_suivante_86b1be")}{" "}
                            </Button>
                          ) : null}
                        </div>
                      ) : null}
                    </>
                  )
                }
              </QueryStateView>
              {workspacesRead.state === "error" && workspacesPagination.cursor ? (
                <div className="space-actions">
                  <Button
                    className="control-button"
                    onPress={() => {
                      setWorkspacesPagination({ cursor: null, history: [] });
                    }}
                    data-testid="workspaces-btn-revenir-a-la-premiere-page-d"
                  >
                    {t("ui.spaces.WorkspacesSpace.revenir_a_la_premiere_page_d_157f48")}{" "}
                  </Button>
                </div>
              ) : null}
            </>
          )}
          {activeProject && !activeRepoId ? (
            <p className="catalog-caption">
              {t("ui.spaces.KnowledgeSpace.aucun_depot_git_dans_la_sele_97f77d")}
            </p>
          ) : null}
        </section>

        {activeProject && activeRepoId ? (
          <section
            className="catalog-pane"
            aria-label={t("ui.spaces.WorkspacesSpace.copies_git_181fbc")}
          >
            <h3>
              {t("ui.spaces.WorkspacesSpace.copies_git_181fbc")}
              {selectedRepo?.rootPath ? ` · ${fileLabel(selectedRepo.rootPath)}` : ""}
            </h3>
            <QueryStateView
              reading={worktreesRead}
              emptyCheck={() => selectableWorktrees.length === 0}
              emptyLabel={t("ui.spaces.WorkspacesSpace.aucune_copie_git_observee_po_9808c1")}
              loadingLabel={t("ui.spaces.WorkspacesSpace.observation_du_depot_405426")}
              errorLabel={t("ui.spaces.WorkspacesSpace.impossible_d_observer_les_co_544f59")}
              onRetry={refresh}
              testId="workspaces-query-item-l1471"
            >
              {(data) => (
                <>
                  <SmartField
                    label={t("ui.spaces.WorkspacesSpace.copie_de_travail_7685a4")}
                    value={preferredWorktree?.path ?? ""}
                    options={selectableWorktrees.map((item) => ({
                      value: item.path,
                      label: item.branchRef ? branchLabel(item.branchRef) : fileLabel(item.path),
                      description: `${fileLabel(item.path)} · ${ownershipLabel(item.ownership)}`,
                      keywords: [item.path],
                    }))}
                    onValueChange={(path) => {
                      setRequestedWorktreePath(null);
                      setSelected(
                        path ? { path, repo: activeRepoId, workspace: workspaceId } : null,
                      );
                    }}
                    testId="workspaces-field-copie-de-travail"
                  />
                  {preferredWorktree ? (
                    <div className="space-actions">
                      <CatalogStatus
                        label={
                          preferredWorktree.dirty === "clean"
                            ? "Propre"
                            : preferredWorktree.dirty === "dirty"
                              ? "Modifications locales"
                              : t("ui.spaces.KnowledgeSpace.etat_inconnu_93cc4b")
                        }
                        tone={preferredWorktree.dirty === "clean" ? "success" : "attention"}
                      />
                      <span className="catalog-caption">
                        {ownershipLabel(preferredWorktree.ownership)}
                      </span>
                    </div>
                  ) : null}
                  {data.coverage !== "complete" ? (
                    <CatalogStatus
                      label={t("ui.spaces.WorkspacesSpace.inventaire_incomplet_ou_non__d09514")}
                      tone="attention"
                    />
                  ) : null}
                  <CatalogDetails
                    title={t("ui.spaces.WorkspacesSpace.details_techniques_de_la_cop_93db6d")}
                  >
                    <CatalogMeta
                      rows={[
                        ["Chemin", preferredWorktree?.path],
                        ["Branche", preferredWorktree?.branchRef],
                        ["Commit", preferredWorktree?.headOid?.hex],
                        ["Format", data.format],
                        ["Couverture", data.coverage],
                        ["Identifiant", selectedId],
                      ]}
                    />
                  </CatalogDetails>
                </>
              )}
            </QueryStateView>
            {missingRequestedWorktree ? (
              <div className="space-warning-box" role="alert" data-testid="missing-worktree-alert">
                <span>
                  {t("ui.spaces.WorkspacesSpace.la_copie_git_demandee_ae5dbd")}
                  <code className="mono">{requestedWorktreePath}</code>
                  {t("ui.spaces.WorkspacesSpace.est_absente_de_l_inventaire__0a32f3")}{" "}
                </span>
                {selectableWorktrees.length > 0 ? (
                  <Button
                    className="control-button"
                    onPress={() => {
                      setRequestedWorktreePath(null);
                    }}
                    data-testid="workspaces-btn-choisir-une-autre-copie-disp"
                  >
                    {t("ui.spaces.WorkspacesSpace.choisir_une_autre_copie_disp_f1d52a")}{" "}
                  </Button>
                ) : null}
              </div>
            ) : null}
            {contextWorktreeId && !preferredWorktree && !missingRequestedWorktree ? (
              <p
                role="status"
                className="catalog-caption"
                data-testid="workspaces-alert-lecture-de-la-copie-selectio"
              >
                {detail.state === "loading"
                  ? t("ui.spaces.WorkspacesSpace.lecture_de_la_copie_selectio_7ec695")
                  : t("ui.spaces.WorkspacesSpace.la_copie_selectionnee_est_in_901649")}
              </p>
            ) : null}
            {preferredWorktree?.headOid ? (
              <WorkspaceIntegration
                key={`${activeRepoId}:${preferredWorktree.path}`}
                transport={transport}
                activeProject={activeProject}
                activeRepoId={activeRepoId}
                source={preferredWorktree}
                worktrees={selectableWorktrees}
                defaultBranch={defaultBranch}
                attempt={attempt}
                onChange={refresh}
                onPrepared={(id) => {
                  setPrepared({ repo: activeRepoId, source: preferredWorktree.path, id });
                }}
              />
            ) : null}
            {selectedId ? (
              <CatalogDetails title={t("ui.spaces.WorkspacesSpace.retirer_la_copie_geree_42a96b")}>
                <p>{preferredWorktree?.path}</p>
                {detail.state === "error" ? (
                  <p role="alert" data-testid="workspaces-alert-impossible-de-verifier-l-eta">
                    {t("ui.spaces.WorkspacesSpace.impossible_de_verifier_l_eta_a51cd9")}
                  </p>
                ) : null}
                <div className="space-actions">
                  <Button
                    className="control-button"
                    isDisabled={!canRetireWorktree}
                    onPress={() => {
                      if (!canRetireWorktree || !managed || managed.revision === null) return;
                      setRetireGuardNotice(null);
                      setRetireConfirmTarget({
                        worktreeId: selectedId,
                        repoId: activeRepoId,
                        projectId: activeProject,
                        revision: managed.revision,
                        path: preferredWorktree?.path ?? selectedId,
                        branchRef: preferredWorktree?.branchRef ?? null,
                        dirty: preferredWorktree?.dirty ?? "unknown",
                      });
                    }}
                    data-testid="workspaces-btn-retirer-cette-copie"
                  >
                    {t("ui.spaces.WorkspacesSpace.retirer_cette_copie_094c2b")}{" "}
                  </Button>
                </div>
                {retireDisabledReason ? (
                  <p className="catalog-caption">{retireDisabledReason}</p>
                ) : null}
                {retireGuardNotice ? (
                  <p
                    className="catalog-caption"
                    role="status"
                    data-testid="worktree-retire-guard-notice"
                  >
                    {retireGuardNotice}
                  </p>
                ) : null}
                <InlineConfirmDialog
                  open={retireConfirmTarget !== null}
                  title={t("ui.spaces.WorkspacesSpace.retirer_cette_copie_geree_cfb8a0")}
                  description={
                    retireConfirmTarget
                      ? `La copie Git « ${retireConfirmTarget.path} »${retireConfirmTarget.branchRef ? ` (branche ${branchLabel(retireConfirmTarget.branchRef)})` : ""}, actuellement ${dirtyStateDescription(retireConfirmTarget.dirty)}, sera retirée de cet espace de travail.`
                      : ""
                  }
                  confirmLabel={t(
                    "ui.components.ProviderProfilesPanel.confirmer_le_retrait_832b24",
                  )}
                  isPending={command.state.kind === "submitting"}
                  testId="worktree-retire-confirm-dialog"
                  onConfirm={() => {
                    const frozen = retireConfirmTarget;
                    setRetireConfirmTarget(null);
                    if (
                      !frozen ||
                      readOnlySession ||
                      retireCommandBlocked ||
                      command.state.kind === "submitting"
                    ) {
                      return;
                    }
                    // AUI-3469 (P1) : revalider l’identité, le dépôt, la révision et l’état non retiré au dernier moment.
                    const stillMatchesTarget =
                      selectedId === frozen.worktreeId &&
                      activeRepoId === frozen.repoId &&
                      activeProject === frozen.projectId &&
                      managed !== null &&
                      managed.id === frozen.worktreeId &&
                      managed.repoId === frozen.repoId &&
                      managed.revision === frozen.revision &&
                      managed.state !== "retired" &&
                      !retiredIds.has(frozen.worktreeId) &&
                      retiringIdRef.current !== frozen.worktreeId &&
                      uncertainRetireId !== frozen.worktreeId;
                    if (!stillMatchesTarget) {
                      setRetireGuardNotice(
                        "L’état, la révision ou la sélection de cette copie a changé pendant la confirmation ; le retrait a été annulé.",
                      );
                      return;
                    }
                    retiringIdRef.current = frozen.worktreeId;
                    setRetiringId(frozen.worktreeId);
                    void command
                      .submit("RetireWorktree", {
                        projectId: frozen.projectId,
                        aggregateId: frozen.worktreeId,
                        expectedRevision: frozen.revision,
                        payload: {
                          worktree_id: frozen.worktreeId,
                          reason: "Nettoyage post-intégration",
                        },
                      })
                      .then((ok) => {
                        if (!ok && retiringIdRef.current === frozen.worktreeId) {
                          retiringIdRef.current = null;
                          setRetiringId(null);
                        }
                      });
                  }}
                  onCancel={() => {
                    setRetireConfirmTarget(null);
                  }}
                />
              </CatalogDetails>
            ) : null}
          </section>
        ) : null}
      </div>
      {activeRepoId || effectiveDiff || effectiveAst ? (
        <section
          className="workspace-diff-preview"
          aria-label={t("ui.spaces.WorkspacesSpace.modifications_de_l_espace_de_66d73e")}
        >
          <DiffAndReportPanel
            mode={effectiveAst ? "both" : "diff"}
            diff={effectiveDiff}
            reportAst={effectiveAst}
            diffSubtitle={
              preferredWorktree ? `Copie sélectionnée : ${preferredWorktree.path}` : undefined
            }
            diffErrorLabel={
              diffRequest && diffRead.state === "error"
                ? t("ui.spaces.KnowledgeSpace.impossible_de_comparer_les_m_a1067f")
                : null
            }
            diffBadgeLabel={
              diffLoading
                ? "Chargement…"
                : externalDiffAmbiguous
                  ? "Cible non résoluble"
                  : diffOutcome?.kind === "empty"
                    ? "Aucun changement"
                    : undefined
            }
            diffEmptyLabel={
              diffLoading
                ? t("ui.spaces.KnowledgeSpace.comparaison_des_modification_7e76db")
                : externalDiffAmbiguous && preferredWorktree
                  ? hasOtherActiveManagedWorktree
                    ? t("ui.spaces.WorkspacesSpace.la_comparaison_directe_de_la_74091a", {
                        p0: preferredWorktree.path,
                      })
                    : `La comparaison directe de la copie externe « ${preferredWorktree.path} » est indisponible sans identifiant de copie gérée : le service résout la racine du dépôt${selectedRepo?.rootPath ? ` (« ${selectedRepo.rootPath} »)` : ""} au lieu de ce chemin externe. Sélectionnez la racine du dépôt ou une copie gérée pour consulter son diff.`
                  : diffOutcome?.kind === "empty"
                    ? diffOutcome.emptyLabel
                    : t("ui.spaces.WorkspacesSpace.aucune_comparaison_visible_p_e5dd8c")
            }
          />
        </section>
      ) : null}
      <CommandFeedbackBox
        state={command.state}
        testId="workspaces-retirement-feedback"
        onRetryPreserved={() => {
          void command.retryPreserved();
        }}
        onInspectReceipt={() => {
          void command.inspectReceipt();
        }}
      />
      <ParityOperationDrawer
        requireDiagnosticMode
        spaceId="workspaces"
        transport={transport}
        projectId={activeProject}
        defaultAggregateId={aggregateId}
      />
    </section>
  );
}
