// SPDX-License-Identifier: Apache-2.0

import { useEffect, useMemo, useRef, useState } from "react";
import { Button } from "react-aria-components";
import { SmartField } from "../components/SmartField";
import type { WorkspaceChoice } from "../ipc/projectContext";
import { isK8sManagedWorkspace, resolvePersistentWorkspaceInfo } from "../ipc/enterpriseCatalog";
import { useRuntimeContext } from "../ipc/runtimeContext";
import type { GuiQueryInput, TransportAdapter } from "../ipc/types";
import { useIpcRead } from "../ipc/useIpcRead";
import { fileLabel } from "./catalogPresentation";
import {
  CommandFeedbackBox,
  QueryStateView,
  asOptionalRecord,
  asRecord,
  isRemoteRuntimeSession,
  readOptionalString,
  useSpaceCommand,
} from "./shared";

export function WorkspaceAddForm({
  transport,
  projectId,
  demoMode = false,
  onChange,
  onSelected,
  onClose,
}: {
  transport: TransportAdapter;
  projectId: string;
  demoMode?: boolean;
  onChange: () => void;
  onSelected: (workspace: WorkspaceChoice) => void;
  onClose: () => void;
}) {
  const runtime = useRuntimeContext();
  const isDemo = demoMode || runtime.runtimeMode === "demo";
  const readOnlySession = runtime.remoteSession?.read_only === true;
  const k8sManaged =
    isK8sManagedWorkspace(runtime.remoteSession) || runtime.persistentWorkspace !== null;
  const remoteSession = isRemoteRuntimeSession(runtime);
  const persistentInfo = k8sManaged ? resolvePersistentWorkspaceInfo(runtime.remoteSession) : null;
  const [path, setPath] = useState("");
  const [access, setAccess] = useState("read_write");
  const [attempt, setAttempt] = useState(0);
  const [selectionNotice, setSelectionNotice] = useState("");
  const formRef = useRef<HTMLElement>(null);
  const focused = useRef(false);
  const request = useMemo<GuiQueryInput>(
    () => ({ project_id: projectId, payload: {} }),
    [projectId],
  );
  const projectRead = useIpcRead(transport, "GetProject", request, asRecord, attempt);
  const project = projectRead.state === "ready" ? projectRead.data : null;
  // AUI-4885 : distinguer une fiche de projet complète d’une réponse générique ou incomplète (ex. démonstration Web).
  const projectRecordValid = Boolean(
    project && project.project_id === projectId && typeof project.revision === "number",
  );
  const command = useSpaceCommand(transport, onChange);
  const completed =
    command.state.kind === "receipt" &&
    ["accepted", "completed"].includes(command.state.receipt.state);
  const blocked =
    command.state.kind === "outcome_unknown" ||
    command.state.kind === "retryable" ||
    command.state.kind === "stale_lineage";
  const busy = command.state.kind === "submitting";
  const sources = useMemo<readonly unknown[]>(
    () =>
      project && Array.isArray(project.sources) ? (project.sources as readonly unknown[]) : [],
    [project],
  );

  // AUI-0824 : proposer les emplacements déjà déclarés (sources, racine principale, dépôts).
  const suggestions = useMemo(() => {
    const seen = new Map<string, { readonly value: string; readonly label: string }>();
    for (const source of sources) {
      const record = asOptionalRecord(source);
      const root = record ? readOptionalString(record, "path_or_uri") : null;
      if (root && record?.kind === "directory" && !seen.has(root)) {
        seen.set(root, { value: root, label: root });
      }
    }
    const primaryRoot = project ? readOptionalString(project, "primary_root_path") : null;
    if (primaryRoot && !seen.has(primaryRoot)) {
      seen.set(primaryRoot, { value: primaryRoot, label: primaryRoot });
    }
    if (project && Array.isArray(project.repositories)) {
      for (const repo of project.repositories) {
        const repoRec = asOptionalRecord(repo);
        const repoRoot = repoRec ? readOptionalString(repoRec, "root_path") : null;
        if (repoRoot && !seen.has(repoRoot)) {
          seen.set(repoRoot, { value: repoRoot, label: repoRoot });
        }
      }
    }
    return [...seen.values()];
  }, [project, sources]);

  // AUI-0823 : identifier si le chemin choisi correspond déjà à une source déclarée et connaître son accès existant.
  const trimmedPath = path.trim();
  const declaredSourceMatch = useMemo(() => {
    if (!project || !trimmedPath) return null;
    for (const source of sources) {
      const item = asOptionalRecord(source);
      if (item && item.path_or_uri === trimmedPath && item.kind !== "uri") {
        return { readOnly: item.read_only === true };
      }
    }
    if (project.primary_root_path === trimmedPath) {
      return { readOnly: false };
    }
    if (
      Array.isArray(project.repositories) &&
      project.repositories.some((repo) => asOptionalRecord(repo)?.root_path === trimmedPath)
    ) {
      return { readOnly: false };
    }
    return null;
  }, [project, sources, trimmedPath]);

  const effectiveAccessValue = declaredSourceMatch
    ? declaredSourceMatch.readOnly
      ? "read_only"
      : "read_write"
    : access;

  useEffect(() => {
    if (projectRead.state === "ready" && !focused.current) {
      formRef.current?.querySelector<HTMLInputElement>("input")?.focus();
      focused.current = true;
    }
  }, [projectRead.state]);

  async function register() {
    if (!project || project.project_id !== projectId || typeof project.revision !== "number")
      return;
    const root = path.trim();
    if (!root) return;
    const declared = declaredSourceMatch !== null;
    const receipt = await command.submitReceipt("ReviseProject", {
      projectId,
      aggregateId: projectId,
      expectedRevision: project.revision,
      payload: {
        name: project.name,
        description: project.description,
        weight: project.weight,
        primary_root_path: project.primary_root_path,
        sources: declared
          ? sources
          : [
              ...sources,
              {
                kind: "directory",
                path_or_uri: root,
                label: fileLabel(root),
                read_only: access === "read_only",
              },
            ],
        repositories: project.repositories,
        // AUI-2878 : `prepare_revise_project` (`core_admin.rs:1131`) refuse tout `settings_json` non vide,
        // tandis que `projects_settings.rs:583` préserve `workspace_slug` côté serveur sur objet vide.
        settings_json: {},
        adopt_workspace: { root_path: root },
      },
    });
    if (!receipt || !["accepted", "completed"].includes(receipt.state)) return;
    try {
      const workspaceId = receipt.result_ref?.startsWith("workspace:")
        ? receipt.result_ref.slice("workspace:".length)
        : null;
      if (workspaceId) {
        const response = await transport.executeQuery("GetWorkspace", {
          project_id: projectId,
          payload: { workspace_id: workspaceId },
        });
        const item = asRecord(response.result);
        const rootPath = readOptionalString(item, "root_path");
        if (
          item.workspace_id !== workspaceId ||
          item.project_id !== projectId ||
          !rootPath ||
          item.status === "retired"
        )
          throw new Error("Espace relu incohérent");
        onSelected({
          id: workspaceId,
          projectId,
          rootPath,
          repoId: readOptionalString(item, "repo_id"),
          worktreeId: readOptionalString(item, "worktree_id"),
          status: readOptionalString(item, "status"),
        });
        setSelectionNotice("Espace enregistré et sélectionné.");
        return;
      }
      throw new Error("Le reçu ne référence aucun espace de travail.");
    } catch {
      setSelectionNotice(
        "Le projet est enregistré. La sélection de l’espace est indisponible, actualisez la liste.",
      );
    }
  }

  if (k8sManaged && persistentInfo) {
    return (
      <section
        className="catalog-pane workspace-add-form"
        ref={formRef}
        aria-label="Dossier persistant auto-monté"
        data-testid="workspace-add-k8s-blocked"
      >
        <div className="catalog-row">
          <h3>Dossier de travail persistant auto-monté</h3>
          <Button className="control-button" onPress={onClose}>
            Fermer
          </Button>
        </div>
        <p className="catalog-caption">
          Dans cet espace confiné Kubernetes, votre dossier persistant{" "}
          <code className="mono">{persistentInfo.workspaceDir}</code> est déjà monté
          automatiquement. L’ajout manuel d’un chemin disque local est désactivé.
        </p>
      </section>
    );
  }

  return (
    <section
      className="catalog-pane workspace-add-form"
      ref={formRef}
      aria-label="Ajouter un espace de travail"
    >
      <div className="catalog-row">
        <h3>Ajouter un espace de travail</h3>
        <Button className="control-button" onPress={onClose}>
          Fermer
        </Button>
      </div>
      <p className="catalog-caption" data-testid="workspace-add-host-guidance">
        {remoteSession
          ? "Choisissez un emplacement autorisé sur l’hôte distant du service Unleash (distinct de votre poste navigateur). Son chemin et ses droits seront vérifiés avant l’enregistrement."
          : "Choisissez un dossier existant accessible au service local. Son chemin et ses droits seront vérifiés avant l’enregistrement."}
      </p>
      <QueryStateView
        reading={projectRead}
        emptyCheck={() => false}
        emptyLabel=""
        errorLabel="Impossible de lire la configuration du projet."
        loadingLabel="Lecture du projet…"
        onRetry={() => {
          setAttempt((value) => value + 1);
        }}
      >
        {() =>
          !projectRecordValid ? (
            <div
              className="space-error-box"
              role="alert"
              data-testid="workspace-add-invalid-project"
            >
              <span>
                {isDemo
                  ? "L’ajout d’espace de travail est indisponible en mode démonstration (aucune fiche de projet modifiable n’est disponible)."
                  : "La configuration renvoyée pour ce projet est incomplète (identifiant ou révision absent) : l’ajout d’espace ne peut pas être validé."}
              </span>
              {!isDemo ? (
                <Button
                  className="control-button"
                  onPress={() => {
                    setAttempt((value) => value + 1);
                  }}
                >
                  Relire la configuration du projet
                </Button>
              ) : null}
            </div>
          ) : (
            <>
              <SmartField
                label="Chemin du dossier"
                value={path}
                onValueChange={setPath}
                options={suggestions}
                allowCustomValue
                placeholder={
                  remoteSession ? "/chemin/sur/hote-distant/dossier" : "/chemin/vers/le/dossier"
                }
                disabled={busy || blocked || completed}
              />
              {remoteSession && suggestions.length === 0 ? (
                <p className="catalog-caption" role="note" data-testid="workspace-add-remote-empty">
                  Aucun emplacement de projet pré-déclaré : demandez à l’opérateur de l’instance
                  distante le chemin du volume autorisé pour ce projet.
                </p>
              ) : null}
              <SmartField
                label="Accès de la nouvelle source"
                value={effectiveAccessValue}
                onValueChange={setAccess}
                options={[
                  { value: "read_only", label: "Lecture seule" },
                  { value: "read_write", label: "Lecture et écriture" },
                ]}
                disabled={busy || blocked || completed || declaredSourceMatch !== null}
              />
              {declaredSourceMatch !== null ? (
                <p
                  className="catalog-caption"
                  role="note"
                  data-testid="workspace-add-declared-mode"
                >
                  Ce dossier est déjà déclaré sur ce projet en mode «{" "}
                  {declaredSourceMatch.readOnly ? "Lecture seule" : "Lecture et écriture"} » : son
                  mode existant est conservé lors de l’adoption.
                </p>
              ) : null}
              <div className="space-actions">
                <Button
                  className="control-button control-button-primary"
                  isDisabled={
                    readOnlySession ||
                    busy ||
                    blocked ||
                    completed ||
                    !path.trim() ||
                    !projectRecordValid
                  }
                  onPress={() => {
                    if (readOnlySession) return;
                    void register();
                  }}
                >
                  {busy ? "Enregistrement…" : "Enregistrer cet espace"}
                </Button>
              </div>
            </>
          )
        }
      </QueryStateView>
      {command.state.kind === "refused" && command.state.code === "RevisionConflict" ? (
        <div className="space-actions">
          <p className="catalog-caption">
            Le projet a été modifié. Relisez sa configuration avant de réessayer.
          </p>
          <Button
            className="control-button"
            isDisabled={projectRead.state === "loading"}
            onPress={() => {
              setAttempt((value) => value + 1);
            }}
          >
            Relire la configuration du projet
          </Button>
        </div>
      ) : null}
      {selectionNotice ? <p role="status">{selectionNotice}</p> : null}
      <CommandFeedbackBox
        state={command.state}
        testId="workspace-add-feedback"
        onRetryPreserved={() => {
          void command.retryPreserved();
        }}
        onInspectReceipt={() => {
          void command.inspectReceipt();
        }}
      />
    </section>
  );
}
