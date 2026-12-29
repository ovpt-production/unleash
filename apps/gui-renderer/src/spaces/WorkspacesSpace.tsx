// SPDX-License-Identifier: Apache-2.0

import { useCallback, useContext, useEffect, useId, useMemo, useRef, useState } from "react";
import { Button } from "react-aria-components";
import { FolderCheck, FolderUp, GitBranch, HardDrive } from "lucide-react";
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
import { ProjectContext } from "../ipc/projectContext";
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
  readOptionalNumber,
  readOptionalString,
  readString,
  readUrlSearchParam,
  useProjectDirectory,
  useSpaceCommand,
  useUrlSearchParamSync,
} from "./shared";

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

const workspaceKindLabels: ReadonlyMap<string, string> = new Map([
  ["git_worktree", "Copie Git"],
  ["directory", "Dossier"],
  ["document_scope", "Source documentaire"],
]);
const workspaceStatusLabels: ReadonlyMap<string, string> = new Map([
  ["active", "Actif"],
  ["stale", "À vérifier"],
  ["retired", "Retiré"],
  ["ready", "Prêt"],
]);

const storageClockFormat = new Intl.DateTimeFormat("fr-FR", {
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
});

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
          ? (workspaceKindLabels.get(kind) ?? "Espace sans nom")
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
  if (state === "managed") return "Gérée par Unleash";
  if (state === "external") return "Externe";
  return "Propriété inconnue";
}

function normalizeFsPath(raw: string | null | undefined): string {
  return (raw ?? "").trim().replace(/[\\/]+$/, "");
}

function formatPersistentWorkspaceSummary(label: string | null): string {
  const trimmed = label?.trim() ?? "";
  if (trimmed.length === 0 || /^espace\s+persistant$/i.test(trimmed)) {
    return "Votre dossier persistant est monté automatiquement. Vos fichiers et dépôts enregistrés dans ce dossier survivent aux mises en veille et redémarrages.";
  }
  if (/^espace\b/i.test(trimmed)) {
    return `« ${trimmed} » est monté automatiquement. Vos fichiers et dépôts enregistrés dans ce dossier survivent aux mises en veille et redémarrages.`;
  }
  return `Volume « ${trimmed} » monté automatiquement. Vos fichiers et dépôts enregistrés dans ce dossier survivent aux mises en veille et redémarrages.`;
}

function dirtyStateDescription(dirty: string | undefined): string {
  if (dirty === "dirty") return "avec modifications locales non intégrées";
  if (dirty === "clean") return "propre (aucune modification locale)";
  return "état des modifications locales inconnu";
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
          text: "L’espace de travail demandé est retiré et ne peut plus être sélectionné.",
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
                ? "L’espace de travail demandé est retiré."
                : "L’espace de travail demandé est introuvable dans ce projet.",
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
            text: "Impossible de charger l’espace de travail demandé.",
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
      setRetireGuardNotice(
        "La sélection a changé : la confirmation de retrait précédente a été annulée.",
      );
    }
  }, [activeProject, activeRepoId, retireConfirmTarget, selectedId]);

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
      if (!body) throw new Error("Réponse invalide");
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
  }, [k8sManaged]);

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
            context?.setWorkspace?.(null);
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
    ? "Action désactivée en session lecture seule."
    : command.state.kind === "submitting"
      ? "Retrait en cours…"
      : command.state.kind === "outcome_unknown"
        ? "Issue du retrait précédent inconnue : inspectez le reçu ci-dessous avant toute nouvelle demande."
        : command.state.kind === "retryable"
          ? "Retrait précédent en attente de reprise : utilisez « Réessayer la même demande en sécurité » ci-dessous."
          : command.state.kind === "stale_lineage"
            ? "Session du service obsolète : actualisez les espaces avant de réessayer."
            : !managed || managed.revision === null
              ? "Seule une copie gérée par Unleash peut être retirée."
              : managed.state === "retired"
                ? "Cette copie est déjà retirée."
                : null;

  return (
    <section className="catalog-page exploration-page workspaces-page" aria-labelledby={headingId}>
      <CatalogHeader
        id={headingId}
        title="Dossier de travail"
        description={
          k8sManaged
            ? effectiveDirConfirmed
              ? "Votre dossier de travail persistant est monté automatiquement et conservé au redémarrage."
              : "Votre espace de travail est géré par la plateforme ; l’état de montage du dossier persistant reste à confirmer."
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
              >
                Ajouter un espace de travail
              </Button>
            ) : null}
            <Button className="control-button" onPress={refresh}>
              Actualiser les espaces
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
            >
              Réessayer la sélection
            </Button>
          ) : null}
        </div>
      ) : null}
      {k8sManaged && persistentInfo ? (
        <section
          className="persistent-workspace-card"
          aria-label="Dossier de travail persistant"
          data-testid="persistent-workspace-card"
        >
          <div className="catalog-row">
            <div className="ui-remote-card-head">
              <FolderCheck size={18} strokeWidth={1.85} aria-hidden="true" />
              <h3>Dossier de travail persistant</h3>
            </div>
            <span
              className={effectiveDirConfirmed ? "badge badge-success" : "badge badge-attention"}
              data-testid="persistent-workspace-badge"
            >
              {effectiveDirConfirmed
                ? "Persistant · conservé au redémarrage"
                : "Persistant · montage non confirmé"}
            </span>
          </div>
          <p className="space-subtitle">
            {effectiveDirConfirmed
              ? formatPersistentWorkspaceSummary(persistentInfo.label)
              : `Emplacement par défaut attendu (${effectiveWorkspaceDir}) : le montage effectif n’est pas encore confirmé par le service.`}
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
              >
                Revenir au dossier persistant
              </Button>
            </div>
          ) : null}
          <dl className="ui-struct-kv-grid">
            <div className="ui-struct-kv-item">
              <dt>
                {effectiveDirConfirmed ? "Dossier monté" : "Emplacement attendu (par défaut)"}
              </dt>
              <dd className="mono" data-testid="persistent-workspace-dir">
                {effectiveWorkspaceDir}
              </dd>
            </div>
            <div className="ui-struct-kv-item" data-testid="persistent-workspace-storage-gauge">
              <dt>
                <HardDrive size={13} strokeWidth={1.85} aria-hidden="true" /> Stockage persistant
              </dt>
              <dd className="space-stack">
                {usedBytes === null ? (
                  <span>
                    Occupation indisponible
                    {limitMib !== null ? ` · plafond ${limitMib.toLocaleString("fr-FR")} Mio` : ""}
                  </span>
                ) : (
                  <>
                    <span>
                      {limitMib !== null
                        ? `${formatBytesAsMib(usedBytes)} / ${limitMib.toLocaleString("fr-FR")} Mio${storagePercent !== null ? ` (~${String(storagePercent)} % estimés)` : ""}`
                        : `${formatBytesAsMib(usedBytes)} estimés`}
                    </span>
                    {limitMib !== null && limitMib > 0 && usedMibExact !== null ? (
                      <progress
                        value={Math.min(usedMibExact, limitMib)}
                        max={limitMib}
                        aria-label="Occupation estimée du dossier de travail persistant"
                      />
                    ) : null}
                    <span
                      className="catalog-caption"
                      title="Estimation plafonnée à 10 000 entrées (profondeur 16)"
                      data-testid="persistent-workspace-storage-caption"
                    >
                      Occupation estimée · relevé à{" "}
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
                  >
                    {storageRefreshLoading ? "Actualisation…" : "Actualiser la mesure"}
                  </Button>
                  {storageRefreshError ? (
                    <span className="catalog-caption" role="status">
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
              >
                <FolderUp size={15} strokeWidth={1.85} aria-hidden="true" />
                <span>Importer des fichiers</span>
              </Button>
              <Button
                className="control-button"
                onPress={() => {
                  setQuickGuideMode((current) => (current === "clone" ? null : "clone"));
                }}
              >
                <GitBranch size={15} strokeWidth={1.85} aria-hidden="true" />
                <span>Cloner un dépôt Git</span>
              </Button>
            </div>
          ) : null}
          {quickGuideMode === "import" ? (
            <div
              className="space-receipt-card space-mt-2"
              role="region"
              aria-label="Importer des fichiers dans le dossier persistant"
              data-testid="workspace-quick-import-guide"
            >
              <p className="space-subtitle">
                Déposez vos fichiers directement dans{" "}
                <code className="mono">{effectiveWorkspaceDir}</code> via une conversation (pièces
                jointes) ou un connecteur documentaire.
              </p>
              <div className="space-actions space-mt-1">
                <Button
                  className="control-button control-button-primary"
                  onPress={() => {
                    if (typeof window !== "undefined") {
                      pushUnleashRoute({ destination: "chat" });
                      window.dispatchEvent(new PopStateEvent("popstate"));
                    }
                  }}
                >
                  Ouvrir le Chat pour déposer des fichiers
                </Button>
              </div>
            </div>
          ) : quickGuideMode === "clone" ? (
            <div
              className="space-receipt-card space-mt-2"
              role="region"
              aria-label="Cloner un dépôt Git dans le dossier persistant"
              data-testid="workspace-quick-clone-guide"
            >
              <p className="space-subtitle">
                Ouvrez un terminal dans <code className="mono">{effectiveWorkspaceDir}</code> pour
                cloner un dépôt Git (<code className="mono">git clone &lt;url&gt;</code>) et suivre
                ses copies de travail ici.
              </p>
              <div className="space-actions space-mt-1">
                <Button
                  className="control-button control-button-primary"
                  onPress={() => {
                    if (typeof window !== "undefined") {
                      pushUnleashRoute({ destination: "activity" });
                      window.dispatchEvent(new PopStateEvent("popstate"));
                    }
                  }}
                >
                  Ouvrir un terminal
                </Button>
              </div>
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
        <section className="catalog-pane" aria-label="Espaces enregistrés">
          <h3>Espaces du projet</h3>
          {!activeProject ? (
            <p className="catalog-empty">Sélectionnez un projet pour afficher ses espaces.</p>
          ) : (
            <>
              <QueryStateView
                reading={workspacesRead}
                emptyCheck={() => false}
                emptyLabel="Aucun espace enregistré pour ce projet."
                loadingLabel="Chargement des espaces…"
                errorLabel="Impossible de charger les espaces."
                onRetry={refresh}
              >
                {(page) =>
                  page.items.length === 0 ? (
                    <div className="exploration-empty">
                      <h4>Votre projet, à portée de main</h4>
                      <p>
                        {k8sManaged && persistentInfo
                          ? effectiveDirConfirmed
                            ? `Votre dossier persistant (${effectiveWorkspaceDir}) est prêt et monté automatiquement.`
                            : `Emplacement persistant attendu (${effectiveWorkspaceDir}) : montage en attente de confirmation.`
                          : "Aucun espace enregistré pour ce projet."}
                      </p>
                      {!k8sManaged && !readOnlySession && !demoMode ? (
                        <Button
                          className="control-button control-button-primary"
                          onPress={() => {
                            setAdding(true);
                          }}
                        >
                          Ajouter un espace de travail
                        </Button>
                      ) : !k8sManaged && demoMode ? (
                        <p
                          className="catalog-caption"
                          role="note"
                          data-testid="workspace-add-demo-note"
                        >
                          L’ajout d’espace de travail est indisponible en mode démonstration.
                        </p>
                      ) : !k8sManaged && readOnlySession ? (
                        <p className="catalog-caption" role="note">
                          L’ajout d’espace de travail est désactivé en session lecture seule.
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
                                    {item.id === workspaceId ? " · Sélectionné" : ""}
                                  </span>
                                </div>
                                <CatalogStatus
                                  label={workspaceStatusLabels.get(item.status) ?? "État inconnu"}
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
                                >
                                  {isPersistentRow
                                    ? "Revenir au dossier persistant"
                                    : "Utiliser cet espace"}
                                </Button>
                              ) : null}
                              {/* AUI-3635 : afficher l’identifiant complet recherchable dans le sélecteur global. */}
                              <CatalogDetails title="Détails techniques">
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
                        <div className="space-actions" aria-label="Pagination des espaces">
                          {workspacesPagination.history.length > 0 ? (
                            <Button
                              className="control-button"
                              onPress={() => {
                                setWorkspacesPagination((prev) => ({
                                  cursor: prev.history.at(-1) ?? null,
                                  history: prev.history.slice(0, -1),
                                }));
                              }}
                            >
                              Page précédente
                            </Button>
                          ) : null}
                          {workspacesPagination.cursor ? (
                            <Button
                              className="control-button"
                              onPress={() => {
                                setWorkspacesPagination({ cursor: null, history: [] });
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
                                setWorkspacesPagination((prev) => ({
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
                  >
                    Revenir à la première page des espaces
                  </Button>
                </div>
              ) : null}
            </>
          )}
          {activeProject && !activeRepoId ? (
            <p className="catalog-caption">Aucun dépôt Git dans la sélection actuelle.</p>
          ) : null}
        </section>

        {activeProject && activeRepoId ? (
          <section className="catalog-pane" aria-label="Copies Git">
            <h3>
              Copies Git{selectedRepo?.rootPath ? ` · ${fileLabel(selectedRepo.rootPath)}` : ""}
            </h3>
            <QueryStateView
              reading={worktreesRead}
              emptyCheck={() => selectableWorktrees.length === 0}
              emptyLabel="Aucune copie Git observée pour ce dépôt."
              loadingLabel="Observation du dépôt…"
              errorLabel="Impossible d’observer les copies Git."
              onRetry={refresh}
            >
              {(data) => (
                <>
                  <SmartField
                    label="Copie de travail"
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
                  />
                  {preferredWorktree ? (
                    <div className="space-actions">
                      <CatalogStatus
                        label={
                          preferredWorktree.dirty === "clean"
                            ? "Propre"
                            : preferredWorktree.dirty === "dirty"
                              ? "Modifications locales"
                              : "État inconnu"
                        }
                        tone={preferredWorktree.dirty === "clean" ? "success" : "attention"}
                      />
                      <span className="catalog-caption">
                        {ownershipLabel(preferredWorktree.ownership)}
                      </span>
                    </div>
                  ) : null}
                  {data.coverage !== "complete" ? (
                    <CatalogStatus label="Inventaire incomplet ou non confirmé" tone="attention" />
                  ) : null}
                  <CatalogDetails title="Détails techniques de la copie">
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
                  La copie Git demandée (<code className="mono">{requestedWorktreePath}</code>) est
                  absente de l’inventaire de ce dépôt. Sélectionnez explicitement une autre copie
                  avant toute action.
                </span>
                {selectableWorktrees.length > 0 ? (
                  <Button
                    className="control-button"
                    onPress={() => {
                      setRequestedWorktreePath(null);
                    }}
                  >
                    Choisir une autre copie disponible
                  </Button>
                ) : null}
              </div>
            ) : null}
            {contextWorktreeId && !preferredWorktree && !missingRequestedWorktree ? (
              <p role="status" className="catalog-caption">
                {detail.state === "loading"
                  ? "Lecture de la copie sélectionnée…"
                  : "La copie sélectionnée est indisponible dans cet inventaire."}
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
              <CatalogDetails title="Retirer la copie gérée">
                <p>{preferredWorktree?.path}</p>
                {detail.state === "error" ? (
                  <p role="alert">Impossible de vérifier l’état de cette copie.</p>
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
                  >
                    Retirer cette copie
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
                  title="Retirer cette copie gérée ?"
                  description={
                    retireConfirmTarget
                      ? `La copie Git « ${retireConfirmTarget.path} »${retireConfirmTarget.branchRef ? ` (branche ${branchLabel(retireConfirmTarget.branchRef)})` : ""}, actuellement ${dirtyStateDescription(retireConfirmTarget.dirty)}, sera retirée de cet espace de travail.`
                      : ""
                  }
                  confirmLabel="Confirmer le retrait"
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
          aria-label="Modifications de l’espace de travail"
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
                ? "Impossible de comparer les modifications."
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
                ? "Comparaison des modifications en cours…"
                : externalDiffAmbiguous && preferredWorktree
                  ? hasOtherActiveManagedWorktree
                    ? `La comparaison directe de la copie externe « ${preferredWorktree.path} » est indisponible tant qu’une copie gérée active existe sur ce dépôt (le service résout prioritairement la copie gérée). Sélectionnez une copie gérée pour consulter son diff.`
                    : `La comparaison directe de la copie externe « ${preferredWorktree.path} » est indisponible sans identifiant de copie gérée : le service résout la racine du dépôt${selectedRepo?.rootPath ? ` (« ${selectedRepo.rootPath} »)` : ""} au lieu de ce chemin externe. Sélectionnez la racine du dépôt ou une copie gérée pour consulter son diff.`
                  : diffOutcome?.kind === "empty"
                    ? diffOutcome.emptyLabel
                    : "Aucune comparaison visible pour cet espace."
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
        spaceId="workspaces"
        transport={transport}
        projectId={activeProject}
        defaultAggregateId={aggregateId}
      />
    </section>
  );
}
