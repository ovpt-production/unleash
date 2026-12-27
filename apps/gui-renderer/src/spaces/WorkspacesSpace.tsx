// SPDX-License-Identifier: Apache-2.0

import { useCallback, useContext, useId, useMemo, useRef, useState } from "react";
import { Button } from "react-aria-components";
import { FolderCheck, HardDrive } from "lucide-react";
import { DiffAndReportPanel } from "../components/DiffAndReportPanel";
import { SmartField } from "../components/SmartField";
import { buildInitialReportAst, buildTenThousandLineDiff } from "../data/m0Fixtures";
import { decodeWorkspaceDiffOutcome } from "../ipc/connectedProjections";
import {
  formatBytesAsMib,
  isK8sManagedWorkspace,
  resolvePersistentWorkspaceInfo,
} from "../ipc/enterpriseCatalog";
import { useRuntimeContext } from "../ipc/runtimeContext";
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

const workspaceKindLabels: Readonly<Record<string, string>> = {
  git_worktree: "Copie Git",
  directory: "Dossier",
  document_scope: "Source documentaire",
};
const workspaceStatusLabels: Readonly<Record<string, string>> = {
  active: "Actif",
  stale: "À vérifier",
  retired: "Retiré",
  ready: "Prêt",
};

function decodeWorkspaces(value: unknown) {
  return decodeRecordList(value, ["workspaces", "items"]).map((record, index) => {
    const id = readString(record, "workspace_id", String(index));
    const path = readOptionalString(record, "root_path");
    const kind = readString(record, "kind", "directory");
    return {
      id,
      label: path
        ? fileLabel(path)
        : isValidUuid(id)
          ? (workspaceKindLabels[kind] ?? "Espace sans nom")
          : id,
      repoId: readOptionalString(record, "repo_id"),
      worktreeId: readOptionalString(record, "worktree_id"),
      path,
      kind,
      status: readString(record, "status", "unknown"),
    };
  });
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

export function WorkspacesSpace({
  transport,
  diff: providedDiff,
  reportAst: providedAst,
  demoMode = false,
  daemonReady = true,
  createRequest = 0,
}: {
  transport: TransportAdapter;
  diff?: DiffDocument | null;
  reportAst?: MarkdownDocumentAst | null;
  demoMode?: boolean;
  daemonReady?: boolean;
  createRequest?: number;
}) {
  const runtime = useRuntimeContext();
  const readOnlySession = runtime.remoteSession?.read_only === true;
  const k8sManaged =
    isK8sManagedWorkspace(runtime.remoteSession) || runtime.persistentWorkspace !== null;
  const persistentInfo = useMemo(
    () => (k8sManaged ? resolvePersistentWorkspaceInfo(runtime.remoteSession) : null),
    [k8sManaged, runtime.remoteSession],
  );
  const headingId = useId();
  const [attempt, setAttempt] = useState(0);
  const context = useContext(ProjectContext);
  const [adding, setAdding] = useState(false);
  const [dismissedRequest, setDismissedRequest] = useState(0);
  const showAdd = !k8sManaged && (adding || createRequest !== dismissedRequest);
  const [selected, setSelected] = useState<{
    repo: string;
    workspace: string | null;
    path: string;
  } | null>(null);
  const [urlWorktreePath] = useState<string | null>(() => readUrlSearchParam("worktree"));
  const [confirmRetireOpen, setConfirmRetireOpen] = useState(false);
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
  const activeRepoId = projectsDir.selectedWorkspaceId
    ? projectsDir.selectedWorkspaceRepoId
    : (projectsDir.selectedProject?.repositories[0]?.repoId ?? null);
  const selectedRepo = projectsDir.selectedProject?.repositories.find(
    (repo) => repo.repoId === activeRepoId,
  );
  const defaultBranch = selectedRepo?.defaultBranch ?? null;
  const workspaceId = projectsDir.selectedWorkspaceId;
  const contextWorktreeId = projectsDir.selectedWorktreeId;

  const scopedReq = useMemo<GuiQueryInput | null>(
    () => (daemonReady && activeProject ? { project_id: activeProject, payload: {} } : null),
    [activeProject, daemonReady],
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
  const workspaceRows =
    workspacesRead.state === "ready" ? workspacesRead.data : (workspacesRead.previousData ?? []);
  const worktreeData =
    worktreesRead.state === "ready" ? worktreesRead.data : worktreesRead.previousData;
  const worktrees = worktreeData && worktreeData.repoId === activeRepoId ? worktreeData.items : [];
  const selectedWorkspace = workspaceRows.find((row) => row.id === workspaceId);
  const scopedSelection =
    selected && selected.repo === activeRepoId && selected.workspace === workspaceId
      ? selected.path
      : urlWorktreePath;
  const manualWorktree = worktrees.find((item) => item.path === scopedSelection);
  const observedWorktree =
    manualWorktree ??
    (contextWorktreeId
      ? (worktrees.find((item) => item.worktreeId === contextWorktreeId) ??
        worktrees.find((item) => item.path === selectedWorkspace?.path))
      : (worktrees.find((item) => item.path === selectedWorkspace?.path) ?? worktrees[0]));
  const listedId =
    observedWorktree?.worktreeId ??
    workspaceRows.find(
      (row) =>
        observedWorktree?.path === row.path &&
        row.repoId === activeRepoId &&
        row.worktreeId !== null,
    )?.worktreeId ??
    null;
  const selectedId = manualWorktree ? listedId : (contextWorktreeId ?? listedId);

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

  const isSelectedRetired = Boolean(
    selectedId &&
    (matchingDetail?.state === "retired" ||
      retiredIds.has(selectedId) ||
      retiringId === selectedId),
  );
  const diffWorktreeId = selectedId && !isSelectedRetired ? selectedId : null;

  const diffRequest = useMemo<GuiQueryInput | null>(
    () =>
      daemonReady && !demoMode && providedDiff === undefined && activeProject && activeRepoId
        ? {
            project_id: activeProject,
            payload: {
              repo_id: activeRepoId,
              ...(diffWorktreeId ? { worktree_id: diffWorktreeId } : {}),
            },
          }
        : null,
    [activeProject, activeRepoId, daemonReady, demoMode, diffWorktreeId, providedDiff],
  );
  const decodeDiff = useCallback(
    (value: unknown) =>
      decodeWorkspaceDiffOutcome(value, projectsDir.selectedProject?.name ?? null),
    [projectsDir.selectedProject?.name],
  );
  const diffRead = useIpcRead(transport, "GetWorkspaceDiff", diffRequest, decodeDiff, attempt);
  const diffOutcome = diffRead.state === "ready" ? diffRead.data : null;
  const effectiveDiff =
    providedDiff !== undefined
      ? providedDiff
      : diffOutcome?.kind === "diff"
        ? diffOutcome.diff
        : demoDiff;
  const effectiveAst = providedAst !== undefined ? providedAst : demoAst;

  // AUD-P5-UNLEASH-020 : séparer le rafraîchissement manuel (`Actualiser les espaces`) de
  // la confirmation post-commande (`onCommandSuccess`), afin qu'un clic sur « Actualiser »
  // pendant un `RetireWorktree` qui échoue n'ajoute jamais de faux positif dans `retiredIds`.
  const refresh = useCallback(() => {
    setAttempt((number) => number + 1);
  }, []);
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
  const aggregateId =
    prepared && activeRepoId === prepared.repo && preferredWorktree?.path === prepared.source
      ? prepared.id
      : selectedId;

  useUrlSearchParamSync({
    worktree: selected?.path ?? null,
  });

  const usedBytes = persistentInfo?.storageUsedBytes ?? 0;
  const usedMibExact = usedBytes / (1024 * 1024);
  const limitMib = persistentInfo?.storageLimitMib ?? null;
  const storagePercent =
    limitMib !== null && limitMib > 0
      ? Math.min(100, Math.round((usedMibExact / limitMib) * 100))
      : null;

  const canRetireWorktree = Boolean(
    !readOnlySession &&
    managed &&
    managed.revision !== null &&
    managed.state !== "retired" &&
    command.state.kind !== "submitting",
  );
  const retireDisabledReason = readOnlySession
    ? "Action désactivée en session lecture seule."
    : command.state.kind === "submitting"
      ? "Retrait en cours…"
      : !managed || managed.revision === null
        ? "Seule une copie gérée par Unleash peut être retirée."
        : managed.state === "retired"
          ? "Cette copie est déjà retirée."
          : null;

  return (
    <section className="catalog-page exploration-page workspaces-page" aria-labelledby={headingId}>
      <CatalogHeader
        id={headingId}
        title="Espaces de travail"
        description={
          k8sManaged
            ? "Votre dossier de travail persistant est monté automatiquement et conservé au redémarrage."
            : "Retrouvez les dossiers et copies Git de votre projet."
        }
        actions={
          <>
            {!k8sManaged && activeProject && workspaceRows.length > 0 ? (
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
            <span className="badge badge-success" data-testid="persistent-workspace-badge">
              Persistant · conservé au redémarrage
            </span>
          </div>
          <p className="space-subtitle">
            {persistentInfo.label
              ? `Espace « ${persistentInfo.label} » monté automatiquement. Vos fichiers et dépôts enregistrés dans ce dossier survivent aux mises en veille et redémarrages.`
              : "Votre volume de travail est monté automatiquement. Vos fichiers survivent aux mises en veille et redémarrages."}
          </p>
          <dl className="ui-struct-kv-grid">
            <div className="ui-struct-kv-item">
              <dt>Dossier monté</dt>
              <dd className="mono" data-testid="persistent-workspace-dir">
                {persistentInfo.workspaceDir}
              </dd>
            </div>
            <div className="ui-struct-kv-item" data-testid="persistent-workspace-storage-gauge">
              <dt>
                <HardDrive size={13} strokeWidth={1.85} aria-hidden="true" /> Stockage persistant
              </dt>
              <dd className="space-stack">
                <span>
                  {limitMib !== null
                    ? `${formatBytesAsMib(usedBytes)} / ${limitMib.toLocaleString("fr-FR")} Mio${storagePercent !== null ? ` (${String(storagePercent)} %)` : ""}`
                    : `${formatBytesAsMib(usedBytes)} utilisés`}
                </span>
                {limitMib !== null && limitMib > 0 ? (
                  <progress
                    value={Math.min(usedMibExact, limitMib)}
                    max={limitMib}
                    aria-label="Utilisation du dossier de travail persistant"
                  />
                ) : null}
              </dd>
            </div>
          </dl>
        </section>
      ) : null}
      {!k8sManaged && activeProject && showAdd ? (
        <WorkspaceAddForm
          key={activeProject}
          transport={transport}
          projectId={activeProject}
          onChange={refresh}
          onSelected={(workspace) => {
            context?.setWorkspace?.(workspace);
          }}
          onClose={() => {
            setAdding(false);
            setDismissedRequest(createRequest);
          }}
        />
      ) : null}
      <div className={activeRepoId ? "catalog-layout" : "catalog-stack"}>
        <section className="catalog-pane" aria-label="Espaces enregistrés">
          <h3>Espaces du projet</h3>
          {!activeProject ? (
            <p className="catalog-empty">Sélectionnez un projet pour afficher ses espaces.</p>
          ) : (
            <QueryStateView
              reading={workspacesRead}
              emptyCheck={() => false}
              emptyLabel="Aucun espace enregistré pour ce projet."
              loadingLabel="Chargement des espaces…"
              errorLabel="Impossible de charger les espaces."
              onRetry={refresh}
            >
              {(items) =>
                items.length === 0 ? (
                  <div className="exploration-empty">
                    <h4>Votre projet, à portée de main</h4>
                    <p>
                      {k8sManaged && persistentInfo
                        ? `Votre dossier persistant (${persistentInfo.workspaceDir}) est prêt et monté automatiquement.`
                        : "Aucun espace enregistré pour ce projet."}
                    </p>
                    {!k8sManaged ? (
                      <Button
                        className="control-button control-button-primary"
                        onPress={() => {
                          setAdding(true);
                        }}
                      >
                        Ajouter un espace de travail
                      </Button>
                    ) : null}
                  </div>
                ) : (
                  <ul className="exploration-cards">
                    {items.map((item) => (
                      <li key={item.id} className="exploration-card">
                        <div className="catalog-row">
                          <div className="catalog-row-name">
                            <strong>{item.label}</strong>
                            <span className="catalog-caption">
                              {workspaceKindLabels[item.kind] ?? item.kind}
                              {item.id === workspaceId ? " · Sélectionné" : ""}
                            </span>
                          </div>
                          <CatalogStatus
                            label={workspaceStatusLabels[item.status] ?? "État inconnu"}
                            tone={
                              item.status === "active" || item.status === "ready"
                                ? "success"
                                : "neutral"
                            }
                          />
                        </div>
                        {context?.setWorkspace &&
                        item.id !== workspaceId &&
                        item.status !== "retired" &&
                        !(k8sManaged && item.path === persistentInfo?.workspaceDir) ? (
                          <Button
                            className="control-button"
                            onPress={() => {
                              context.setWorkspace?.({
                                id: item.id,
                                projectId: activeProject,
                                rootPath: item.path ?? "",
                                repoId: item.repoId,
                                worktreeId: item.worktreeId,
                                status: item.status,
                              });
                            }}
                          >
                            Utiliser cet espace
                          </Button>
                        ) : null}
                        <CatalogDetails title="Détails techniques">
                          <CatalogMeta
                            rows={[
                              ["Référence", `ws-${item.id.slice(0, 8)}`],
                              ["Chemin", item.path],
                              ["Dépôt", item.repoId ? `repo-${item.repoId.slice(0, 8)}` : null],
                            ]}
                          />
                        </CatalogDetails>
                      </li>
                    ))}
                  </ul>
                )
              }
            </QueryStateView>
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
            {contextWorktreeId && !preferredWorktree ? (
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
                      if (!canRetireWorktree) return;
                      setConfirmRetireOpen(true);
                    }}
                  >
                    Retirer cette copie
                  </Button>
                </div>
                {retireDisabledReason ? (
                  <p className="catalog-caption">{retireDisabledReason}</p>
                ) : null}
                <InlineConfirmDialog
                  open={confirmRetireOpen}
                  title="Retirer cette copie gérée ?"
                  description={`La copie Git ${preferredWorktree?.path ?? selectedId} sera retirée de cet espace de travail.`}
                  confirmLabel="Confirmer le retrait"
                  isPending={command.state.kind === "submitting"}
                  testId="worktree-retire-confirm-dialog"
                  onConfirm={() => {
                    setConfirmRetireOpen(false);
                    if (readOnlySession || managed?.revision === null || !managed) return;
                    retiringIdRef.current = selectedId;
                    setRetiringId(selectedId);
                    void command
                      .submit("RetireWorktree", {
                        projectId: activeProject,
                        aggregateId: selectedId,
                        expectedRevision: managed.revision,
                        payload: {
                          worktree_id: selectedId,
                          reason: "Nettoyage post-intégration",
                        },
                      })
                      .then((ok) => {
                        if (!ok && retiringIdRef.current === selectedId) {
                          retiringIdRef.current = null;
                          setRetiringId(null);
                        }
                      });
                  }}
                  onCancel={() => {
                    setConfirmRetireOpen(false);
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
            diffErrorLabel={
              diffRequest && diffRead.state === "error"
                ? "Impossible de comparer les modifications."
                : null
            }
            diffBadgeLabel={diffOutcome?.kind === "empty" ? "Aucun changement" : undefined}
            diffEmptyLabel={
              diffOutcome?.kind === "empty"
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
