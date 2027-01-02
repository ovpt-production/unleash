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
import { t, useI18n } from "../i18n";

function normalizeFsPath(raw: string): string {
  const trimmed = raw.trim();
  const stripped = trimmed.replace(/[\\/]+$/, "");
  return stripped.length > 0 ? stripped : trimmed.startsWith("/") ? "/" : "";
}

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
  useI18n();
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
          normalizeFsPath(rootPath) !== normalizeFsPath(root) ||
          item.status === "retired"
        )
          throw new Error(t("ui.spaces.WorkspaceAddForm.espace_relu_incoherent_be6486"));
        onSelected({
          id: workspaceId,
          projectId,
          rootPath,
          repoId: readOptionalString(item, "repo_id"),
          worktreeId: readOptionalString(item, "worktree_id"),
          status: readOptionalString(item, "status"),
        });
        setSelectionNotice(t("ui.spaces.WorkspaceAddForm.espace_enregistre_et_selecti_ac0a5d"));
        return;
      }
      throw new Error(t("ui.spaces.WorkspaceAddForm.le_recu_ne_reference_aucun_e_32fcd7"));
    } catch {
      setSelectionNotice(t("ui.spaces.WorkspaceAddForm.le_projet_est_enregistre_la__980943"));
    }
  }

  if (k8sManaged && persistentInfo) {
    return (
      <section
        className="catalog-pane workspace-add-form"
        ref={formRef}
        aria-label={t("ui.spaces.WorkspaceAddForm.dossier_persistant_auto_mont_99004f")}
        data-testid="workspace-add-k8s-blocked"
      >
        <div className="catalog-row">
          <h3>{t("ui.spaces.WorkspaceAddForm.dossier_de_travail_persistan_6c207d")}</h3>
          <Button
            className="control-button"
            onPress={onClose}
            data-testid="workspace-add-form-btn-close"
          >
            {t("shell.close")}{" "}
          </Button>
        </div>
        <p className="catalog-caption">
          {t("ui.spaces.WorkspaceAddForm.dans_cet_espace_confine_kube_949b14")}{" "}
          <code className="mono">{persistentInfo.workspaceDir}</code>{" "}
          {t("ui.spaces.WorkspaceAddForm.est_deja_monte_automatiqueme_794e44")}{" "}
        </p>
      </section>
    );
  }

  return (
    <section
      className="catalog-pane workspace-add-form"
      ref={formRef}
      aria-label={t("ui.spaces.WorkspaceAddForm.ajouter_un_espace_de_travail_0932c1")}
    >
      <div className="catalog-row">
        <h3>{t("ui.spaces.WorkspaceAddForm.ajouter_un_espace_de_travail_0932c1")}</h3>
        <Button
          className="control-button"
          onPress={onClose}
          data-testid="workspace-add-form-btn-close-2"
        >
          {t("shell.close")}{" "}
        </Button>
      </div>
      <p className="catalog-caption" data-testid="workspace-add-host-guidance">
        {remoteSession
          ? t("ui.spaces.WorkspaceAddForm.choisissez_un_emplacement_au_bed734")
          : t("ui.spaces.WorkspaceAddForm.choisissez_un_dossier_exista_0849ad")}
      </p>
      <QueryStateView
        reading={projectRead}
        emptyCheck={() => false}
        emptyLabel=""
        errorLabel={t("ui.spaces.WorkspaceAddForm.impossible_de_lire_la_config_bba253")}
        loadingLabel={t("ui.spaces.WorkspaceAddForm.lecture_du_projet_7012b1")}
        onRetry={() => {
          setAttempt((value) => value + 1);
        }}
        testId="workspace-add-form-query-item-l247"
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
                  ? t("ui.spaces.WorkspaceAddForm.l_ajout_d_espace_de_travail__5ed3ee")
                  : t("ui.spaces.WorkspaceAddForm.la_configuration_renvoyee_po_5d1cce")}
              </span>
              {!isDemo ? (
                <Button
                  className="control-button"
                  onPress={() => {
                    setAttempt((value) => value + 1);
                  }}
                  data-testid="workspace-add-form-btn-relire-la-configuration-du-p"
                >
                  {t("ui.spaces.WorkspaceAddForm.relire_la_configuration_du_p_59bcd8")}{" "}
                </Button>
              ) : null}
            </div>
          ) : (
            <>
              <SmartField
                label={t("ui.spaces.WorkspaceAddForm.chemin_du_dossier_3c04c5")}
                value={path}
                onValueChange={setPath}
                options={suggestions}
                allowCustomValue
                placeholder={
                  remoteSession ? "/chemin/sur/hote-distant/dossier" : "/chemin/vers/le/dossier"
                }
                disabled={busy || blocked || completed}
                testId="workspace-add-form-field-chemin-du-dossier"
              />
              {remoteSession && suggestions.length === 0 ? (
                <p className="catalog-caption" role="note" data-testid="workspace-add-remote-empty">
                  {t("ui.spaces.WorkspaceAddForm.aucun_emplacement_de_projet__371ca1")}{" "}
                </p>
              ) : null}
              <SmartField
                label={t("ui.spaces.WorkspaceAddForm.acces_de_la_nouvelle_source_c05707")}
                value={effectiveAccessValue}
                onValueChange={setAccess}
                options={[
                  { value: "read_only", label: "Lecture seule" },
                  { value: "read_write", label: "Lecture et écriture" },
                ]}
                disabled={busy || blocked || completed || declaredSourceMatch !== null}
                testId="workspace-add-form-field-acces-de-la-nouvelle-source"
              />
              {declaredSourceMatch !== null ? (
                <p
                  className="catalog-caption"
                  role="note"
                  data-testid="workspace-add-declared-mode"
                >
                  {t("ui.spaces.WorkspaceAddForm.ce_dossier_est_deja_declare__99c88b")}{" "}
                  {declaredSourceMatch.readOnly
                    ? t("topbar.connectionReadOnly")
                    : t("ui.spaces.ConnectorsSpace.lecture_et_ecriture_1efc37")}{" "}
                  {t("ui.spaces.WorkspaceAddForm.son_mode_existant_est_conser_c4a3b8")}{" "}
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
                  data-testid="workspace-add-form-btn-enregistrer-cet-espace"
                >
                  {busy
                    ? "Enregistrement…"
                    : t("ui.spaces.WorkspaceAddForm.enregistrer_cet_espace_06d1de")}
                </Button>
              </div>
            </>
          )
        }
      </QueryStateView>
      {command.state.kind === "refused" && command.state.code === "RevisionConflict" ? (
        <div className="space-actions">
          <p className="catalog-caption">
            {t("ui.spaces.WorkspaceAddForm.le_projet_a_ete_modifie_reli_7e4ead")}{" "}
          </p>
          <Button
            className="control-button"
            isDisabled={projectRead.state === "loading"}
            onPress={() => {
              setAttempt((value) => value + 1);
            }}
            data-testid="workspace-add-form-btn-relire-la-configuration-du-p-2"
          >
            {t("ui.spaces.WorkspaceAddForm.relire_la_configuration_du_p_59bcd8")}{" "}
          </Button>
        </div>
      ) : null}
      {selectionNotice ? (
        <p role="status" data-testid="workspace-add-form-alert-item-l362">
          {selectionNotice}
        </p>
      ) : null}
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
