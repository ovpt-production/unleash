// SPDX-License-Identifier: Apache-2.0

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { Button, Dialog, Modal, ModalOverlay } from "react-aria-components";
import { Skeleton } from "../components/Skeleton";
import { StructuredDataView } from "../components/ui/StructuredDetailModal";
import { ProjectContext } from "../ipc/projectContext";
import { PROJECTS_REQUEST } from "../ipc/projections";
import {
  isWorkspaceScopedMultiTenant,
  useRuntimeContext,
  type RuntimeContextValue,
} from "../ipc/runtimeContext";
import type {
  CommandReceipt,
  GuiCommandInput,
  GuiQueryInput,
  GuiStreamNotification,
  OperationName,
  SpaceId,
  StreamSubscription,
  TransportAdapter,
} from "../ipc/types";
import { type Reading, useIpcRead } from "../ipc/useIpcRead";
import { UUID_PATTERN, newUuid } from "../ipc/uuid";
import { getParityGroupsForSpace, type MappedOperation, type ParityGroupId } from "./registry";
import {
  readDiagnosticIpcModePreference,
  UI_PREFERENCES_CHANGED_EVENT,
} from "../ipc/uiPreferences";
import { t, useI18n } from "../i18n";
import { UiDisclosure, UiDisclosureSummary } from "../components/ui/UiDisclosure";
import { UiSelect } from "../components/ui/UiSelect";
import { UiCheckbox } from "../components/ui/UiCheckbox";

const UUID_REGEX = new RegExp(`^${UUID_PATTERN}$`);

export function isValidUuid(value: string): boolean {
  return UUID_REGEX.test(value.trim());
}

/** UX-26/27 : détermine si l'interface tourne en session entreprise confinée AI-Guard / K8s. */
export function isConfinedEnterpriseSession(runtime: RuntimeContextValue): boolean {
  const remoteSession: (Record<string, unknown> & { readonly auth_mode?: string }) | null =
    runtime.remoteSession;
  return (
    remoteSession?.auth_mode === "persistent_confined_ui" ||
    runtime.persistentWorkspace !== null ||
    remoteSession?.enterprise_policy_locked === true
  );
}

/** Détermine si l'interface tourne en mode Web distant (K8s / unleash-web). */
export function isRemoteRuntimeSession(runtime: RuntimeContextValue): boolean {
  return (
    runtime.runtimeMode === "web" ||
    runtime.remoteSession?.remote_mode === true ||
    isConfinedEnterpriseSession(runtime)
  );
}

/** UX-30 : lit un paramètre query de l'URL active (null si absent ou hors navigateur). */
export function readUrlSearchParam(key: string): string | null {
  if (typeof window === "undefined") {
    return null;
  }
  try {
    const value = new URLSearchParams(window.location.search).get(key);
    return value !== null && value.length > 0 ? value : null;
  } catch {
    return null;
  }
}

/**
 * UX-30 : synchronise des paramètres de sous-vue dans `window.location.search`
 * via `history.replaceState` sans altérer le pathname ni ajouter de `#hash` ou `?view=`.
 */
export function syncUrlSearchParams(
  updates: Readonly<Record<string, string | null | undefined>>,
): void {
  if (typeof window === "undefined") {
    return;
  }
  try {
    const params = new URLSearchParams(window.location.search);
    let changed = false;
    for (const [key, rawValue] of Object.entries(updates)) {
      if (key === "view") {
        continue;
      }
      const nextValue =
        rawValue !== null && rawValue !== undefined && rawValue !== "" ? rawValue : null;
      const currentValue = params.get(key);
      if (nextValue === null) {
        if (currentValue !== null) {
          params.delete(key);
          changed = true;
        }
      } else if (currentValue !== nextValue) {
        params.set(key, nextValue);
        changed = true;
      }
    }
    if (!changed) {
      return;
    }
    const nextSearch = params.toString();
    const nextUrl = `${window.location.pathname}${nextSearch ? `?${nextSearch}` : ""}`;
    window.history.replaceState(window.history.state, "", nextUrl);
  } catch {
    // Ignore les environnements sans History API (ex. tests sandboxés)
  }
}

/**
 * UX-30 : maintient des paramètres de sous-vue dans l'URL tant que le composant est monté
 * (conservés lors d'un rechargement F5) et les nettoie proprement au démontage (changement d'espace).
 */
export function useUrlSearchParamSync(
  updates: Readonly<Record<string, string | null | undefined>>,
): void {
  const keysRef = useRef<readonly string[]>(Object.keys(updates));
  keysRef.current = Object.keys(updates);
  const signature = Object.entries(updates)
    .map(([k, v]) => `${k}=${v ?? ""}`)
    .join("&");
  useEffect(() => {
    syncUrlSearchParams(updates);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- suivi déterministe par signature sérialisée
  }, [signature]);
  useEffect(() => {
    return () => {
      const cleared: Record<string, null> = {};
      for (const key of keysRef.current) {
        cleared[key] = null;
      }
      syncUrlSearchParams(cleared);
    };
  }, []);
}

/** Dialogue modal accessible de confirmation d'action destructive (jamais `window.confirm`). */
export function InlineConfirmDialog({
  open,
  title,
  description,
  confirmLabel,
  cancelLabel = t("ui.components.ui.AiLogicAssistModal.annuler_49ba32"),
  tone = "danger",
  isPending = false,
  testId,
  onConfirm,
  onCancel,
}: {
  readonly open: boolean;
  readonly title: string;
  readonly description: string;
  readonly confirmLabel: string;
  readonly cancelLabel?: string;
  readonly tone?: "danger" | "warning";
  readonly isPending?: boolean;
  readonly testId?: string;
  readonly onConfirm: () => void;
  readonly onCancel: () => void;
}) {
  useI18n();
  const titleId = useId();
  const descId = useId();
  const cancelBtnRef = useRef<HTMLButtonElement>(null);
  const openerRef = useRef<HTMLElement | null>(null);
  const wasOpenRef = useRef(false);

  useEffect(() => {
    if (open) {
      if (!wasOpenRef.current && typeof document !== "undefined") {
        const activeEl = document.activeElement;
        openerRef.current = activeEl instanceof HTMLElement ? activeEl : null;
      }
      wasOpenRef.current = true;
      queueMicrotask(() => {
        cancelBtnRef.current?.focus();
      });
      return;
    }
    if (wasOpenRef.current) {
      wasOpenRef.current = false;
      const opener = openerRef.current;
      openerRef.current = null;
      if (opener?.isConnected) {
        queueMicrotask(() => {
          opener.focus();
        });
      }
    }
  }, [open]);

  useEffect(() => {
    if (!open || typeof document === "undefined") {
      return;
    }
    const handleEscape = (event: KeyboardEvent): void => {
      if (event.key !== "Escape") {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
      if (!isPending) {
        onCancel();
      }
    };
    document.addEventListener("keydown", handleEscape, true);
    return () => {
      document.removeEventListener("keydown", handleEscape, true);
    };
  }, [isPending, onCancel, open]);

  if (!open) {
    return null;
  }

  return (
    <ModalOverlay
      className="ui-modal-backdrop"
      isOpen={open}
      isDismissable={!isPending}
      isKeyboardDismissDisabled={isPending}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && !isPending) {
          onCancel();
        }
      }}
    >
      <Modal className="ui-modal-shell">
        <Dialog
          role="alertdialog"
          aria-labelledby={titleId}
          aria-describedby={descId}
          className={
            tone === "danger"
              ? "ovpt-dialog ui-modal-dialog space-error-box"
              : "ovpt-dialog ui-modal-dialog space-warning-box"
          }
          data-testid={testId}
        >
          <div className="space-stack ovpt-confirm-layout">
            <strong id={titleId} className="ovpt-confirm-title">
              {title}
            </strong>
            <div className="ovpt-confirm-body">
              <p id={descId} className="space-muted">
                {description}
              </p>
            </div>
            <div className="space-actions ovpt-confirm-actions">
              <Button
                ref={cancelBtnRef}
                className="control-button"
                data-testid={testId ? `${testId}-cancel` : "inline-confirm-cancel"}
                isDisabled={isPending}
                onPress={onCancel}
              >
                {cancelLabel}
              </Button>
              <Button
                className="control-button control-button-danger"
                data-testid={testId ? `${testId}-confirm` : "inline-confirm-confirm"}
                isDisabled={isPending}
                isPending={isPending}
                onPress={onConfirm}
              >
                {confirmLabel}
              </Button>
            </div>
          </div>
        </Dialog>
      </Modal>
    </ModalOverlay>
  );
}

export function asRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("Projection IPC illisible (objet attendu)");
  }
  return value as Record<string, unknown>;
}

export function asOptionalRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return null;
  }
  return value as Record<string, unknown>;
}

export function readString(record: Record<string, unknown>, key: string, fallback = ""): string {
  const value = record[key];
  return typeof value === "string" ? value : fallback;
}

export function readOptionalString(record: Record<string, unknown>, key: string): string | null {
  const value = record[key];
  return typeof value === "string" && value.length > 0 ? value : null;
}

export function readNumber(record: Record<string, unknown>, key: string, fallback = 0): number {
  const value = record[key];
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

export function readOptionalNumber(record: Record<string, unknown>, key: string): number | null {
  const value = record[key];
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export function decodeRecordList(
  value: unknown,
  candidateKeys: readonly string[] = ["items"],
): Record<string, unknown>[] {
  if (Array.isArray(value)) {
    return value.map((entry) => asRecord(entry));
  }
  const obj = asRecord(value);
  for (const key of candidateKeys) {
    const nested = obj[key];
    if (Array.isArray(nested)) {
      return nested.map((entry) => asRecord(entry));
    }
  }
  throw new Error(t("ui.spaces.shared.liste_ipc_illisible_cdcc47"));
}

export type ProjectSourceItem = {
  readonly kind: string;
  readonly pathOrUri: string;
  readonly label: string;
  readonly readOnly: boolean;
};

export type ProjectRepoItem = {
  readonly repoId: string;
  readonly rootPath: string;
  readonly defaultBranch: string | null;
};

export type ProjectSummaryItem = {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly weight: number;
  readonly primaryRootPath: string | null;
  readonly sources: readonly ProjectSourceItem[];
  readonly repositories: readonly ProjectRepoItem[];
  readonly revision: number;
};

export function decodeProjectList(value: unknown): ProjectSummaryItem[] {
  return decodeRecordList(value, ["projects", "items"]).flatMap((rec) => {
    const id = readOptionalString(rec, "project_id");
    if (!id) {
      return [];
    }
    const rawSources = Array.isArray(rec.sources) ? rec.sources : [];
    const sources = rawSources.flatMap((entry) => {
      const s = asOptionalRecord(entry);
      if (!s) {
        return [];
      }
      return [
        {
          kind: readString(s, "kind", "directory"),
          pathOrUri: readString(s, "path_or_uri", ""),
          label: readString(s, "label", ""),
          readOnly: s.read_only === true,
        },
      ];
    });
    const rawRepos = Array.isArray(rec.repositories) ? rec.repositories : [];
    const repositories = rawRepos.flatMap((entry) => {
      const r = asOptionalRecord(entry);
      if (!r) {
        return [];
      }
      const repoId = readOptionalString(r, "repo_id");
      if (!repoId) {
        return [];
      }
      return [
        {
          repoId,
          rootPath: readString(r, "root_path", ""),
          defaultBranch: readOptionalString(r, "default_branch"),
        },
      ];
    });
    return [
      {
        id,
        name: readString(rec, "name", id),
        description: readString(rec, "description", ""),
        weight: readNumber(rec, "weight", 1),
        primaryRootPath: readOptionalString(rec, "primary_root_path"),
        sources,
        repositories,
        revision: readNumber(rec, "revision", 1),
      },
    ];
  });
}

export type SecretRefRow = {
  readonly refId: string;
  readonly aggregateId: string | null;
  readonly namespace: string;
  readonly purpose: string;
  readonly targetKind: string;
  readonly targetId: string | null;
  readonly scopeKind: string | null;
  readonly scopeId: string | null;
  readonly status: string;
  readonly revision: number;
  readonly updatedAtMs?: number | null;
};

export function decodeSecretRefs(value: unknown): SecretRefRow[] {
  const states = new Set(["pending_import", "active", "locked", "revoked_local", "revoked_remote"]);
  return decodeRecordList(value, ["references", "items"]).flatMap((rec) => {
    const refId = readOptionalString(rec, "secret_ref_id") ?? readOptionalString(rec, "ref_id");
    const status = readOptionalString(rec, "status");
    if (!refId?.trim() || !status || !states.has(status)) return [];

    const revision = readOptionalNumber(rec, "revision");
    const hasRevision = revision !== null && Number.isSafeInteger(revision) && revision >= 0;
    const aggregateId =
      hasRevision && UUID_REGEX.test(refId) && refId !== "00000000-0000-0000-0000-000000000000"
        ? refId
        : null;
    return [
      {
        refId,
        aggregateId,
        namespace: readString(rec, "namespace", "default"),
        purpose: readString(rec, "purpose"),
        targetKind: readString(rec, "target_kind"),
        targetId: readOptionalString(rec, "target_id"),
        scopeKind: readOptionalString(rec, "scope_kind"),
        scopeId: readOptionalString(rec, "scope_id"),
        status,
        revision: hasRevision ? revision : 0,
        updatedAtMs:
          Math.max(
            readOptionalNumber(rec, "updated_at_ms") ?? 0,
            readOptionalNumber(rec, "created_at_ms") ?? 0,
          ) || null,
      },
    ];
  });
}

export type SharedProjectDirectoryValue = {
  readonly transport: TransportAdapter;
  readonly enabled?: boolean;
  readonly projectsRead: Reading<ProjectSummaryItem[]>;
  readonly projects: ProjectSummaryItem[];
  readonly onRefresh?: () => void;
};

const ProjectDirectoryContext = createContext<SharedProjectDirectoryValue | null>(null);

export function ProjectDirectoryProvider({
  value,
  children,
}: {
  readonly value: SharedProjectDirectoryValue;
  readonly children: ReactNode;
}) {
  useI18n();
  return (
    <ProjectDirectoryContext.Provider value={value}>{children}</ProjectDirectoryContext.Provider>
  );
}

export function useProjectDirectory(
  transport: TransportAdapter,
  preferredProjectId: string | null | undefined,
  attempt: number,
  enabled = true,
) {
  const global = useContext(ProjectContext);
  const sharedDirectory = useContext(ProjectDirectoryContext);
  const usesSharedDirectory =
    sharedDirectory !== null &&
    sharedDirectory.enabled !== false &&
    sharedDirectory.transport === transport;
  const initialAttemptRef = useRef(attempt);
  const sharedRefreshRef = useRef(sharedDirectory?.onRefresh);
  sharedRefreshRef.current = sharedDirectory?.onRefresh;

  useEffect(() => {
    if (!usesSharedDirectory) {
      return;
    }
    if (attempt !== initialAttemptRef.current) {
      initialAttemptRef.current = attempt;
      sharedRefreshRef.current?.();
    }
  }, [attempt, usesSharedDirectory]);

  const localProjectsRead = useIpcRead(
    transport,
    "ListProjects",
    enabled && !usesSharedDirectory ? PROJECTS_REQUEST : null,
    decodeProjectList,
    attempt,
  );
  const projectsRead = usesSharedDirectory ? sharedDirectory.projectsRead : localProjectsRead;
  const [selectedOverride, setSelectedOverride] = useState<string | null>(null);

  const projects = useMemo(
    () =>
      usesSharedDirectory
        ? sharedDirectory.projects
        : projectsRead.state === "ready"
          ? projectsRead.data
          : (projectsRead.previousData ?? []),
    [projectsRead, sharedDirectory, usesSharedDirectory],
  );

  const selectedProjectId = useMemo(() => {
    if (global && global.projectId !== null) {
      return global.projectId;
    }
    if (selectedOverride && projects.some((p) => p.id === selectedOverride)) {
      return selectedOverride;
    }
    if (preferredProjectId) {
      if (projects.some((p) => p.id === preferredProjectId)) {
        return preferredProjectId;
      }
      if (projectsRead.state === "ready") {
        return projects[0]?.id ?? null;
      }
      return null;
    }
    return projects[0]?.id ?? null;
  }, [global, preferredProjectId, projects, projectsRead.state, selectedOverride]);

  const selectedProject = useMemo(
    () => projects.find((p) => p.id === selectedProjectId) ?? null,
    [projects, selectedProjectId],
  );

  return {
    projectsRead,
    projects,
    selectedProjectId,
    selectedProject,
    selectedProjectResolved: selectedProject !== null,
    isGlobal: global !== null,
    selectedWorkspaceId: global?.workspace?.id ?? null,
    selectedWorkspaceRepoId: global?.workspace?.repoId ?? null,
    selectedWorktreeId: global?.workspace?.worktreeId ?? null,
    setSelectedProjectId: global?.setProjectId ?? setSelectedOverride,
  };
}

export type SpaceCommandState =
  | { kind: "idle" }
  | { kind: "submitting"; operation: OperationName; commandId: string }
  | {
      kind: "receipt";
      operation: OperationName;
      receipt: CommandReceipt;
      command: GuiCommandInput;
    }
  | {
      kind: "outcome_unknown";
      operation: OperationName;
      command: GuiCommandInput;
      reason: string;
      inspectedReceipt: unknown;
      inspectionStatus?: "idle" | "loading" | "loaded" | "error";
      inspectionError?: string | null;
    }
  | {
      kind: "retryable";
      operation: OperationName;
      command: GuiCommandInput;
      message: string;
    }
  | {
      kind: "stale_lineage";
      operation: OperationName;
      command: GuiCommandInput;
      message: string;
      refreshStatus?: "idle" | "loading" | "error";
      refreshError?: string | null;
      onRefreshAndReset?: () => Promise<boolean>;
      onAcknowledgeRefresh?: () => void;
    }
  | {
      kind: "refused";
      operation: OperationName;
      command: GuiCommandInput;
      code: string;
      reasonCode: string | null;
      message: string;
    };

export function sanitizeDaemonErrorText(raw: string): string {
  // Retirer les fragments Debug Rust de type `Variant { field: value }` (`A04-012`).
  const strippedDebug = raw.replace(/\s*\{[A-Za-z0-9_]+:\s*(?:true|false|\d+|"[^"]*")[^}]*\}/g, "");
  return strippedDebug.replace(/\s{2,}/g, " ").trim();
}

export function formatReceiptStateLabel(state: CommandReceipt["state"]): string {
  switch (state) {
    case "completed":
      return "Action terminée";
    case "accepted":
      return "Action acceptée";
    case "blocked":
      return "Action bloquée";
    case "rejected":
      return "Action refusée";
  }
}

const ENUM_LABELS: Record<string, string> = {
  broker_only: "Courtier seul (sans garde externe)",
  guard_optional: "AI-Guard facultatif",
  guard_required: "AI-Guard obligatoire",
  get none_accepted() {
    return t("ui.spaces.settings.GuardSettings.aucun_profil_externe_1d4617");
  },
  get "unleash.guard_mapping.approval_v1"() {
    return t("ui.spaces.shared.approbation_securisee_v1_8fe5fa");
  },
  get observed_success() {
    return t("ui.components.workflows.workflowGraphModel.succes_observe_9f8320");
  },
  get observed_failure() {
    return t("ui.components.workflows.workflowGraphModel.echec_observe_924710");
  },
  outcome_unknown: "Issue inconnue",
  approval_required: "Approbation humaine requise",
  get observe_then_decide() {
    return t("ui.spaces.shared.observation_avant_decision_a1f239");
  },
  get confirmed_failure_no_effect() {
    return t("ui.spaces.shared.echec_confirme_sans_effet_ex_976c9b");
  },
  get still_running() {
    return t("ui.spaces.shared.toujours_en_cours_cote_cible_b29ea7");
  },
  get conflict() {
    return t("ui.spaces.shared.conflit_detecte_cote_cible_63d73a");
  },
  unknown: "Toujours incertain",
  get confirmed_success() {
    return t("ui.spaces.shared.succes_confirme_par_preuve_44aab8");
  },
  abandon_effect: "Abandonner l'effet incertain",
  get accept_risk_retry() {
    return t("ui.spaces.TerminalsSpace.autoriser_une_nouvelle_actio_feb8b3");
  },
  external_effect: "Effet externe",
  get model_dispatch() {
    return t("ui.spaces.shared.appel_modele_0886c0");
  },
  get external_effect_confirmed_by_evidence() {
    return t("ui.spaces.shared.effet_externe_confirme_hors__3759bb");
  },
  get forbidden() {
    return t("ui.spaces.AutomationsSpace.sans_modele_replay_determini_b8459c");
  },
  get allowed_bounded() {
    return t("ui.spaces.shared.modele_borne_autorise_45c4d2");
  },
  get replay() {
    return t("ui.spaces.shared.replay_sans_modele_75c6d7");
  },
  supervised: "Supervision par blocs",
  get ready() {
    return t("ui.components.ProviderProfilesPanel.pret_c5e3c2");
  },
  get read_only_recovery() {
    return t("ui.components.HomeConnectionNotice.reprise_en_lecture_seule_24c156");
  },
  get starting() {
    return t("ui.spaces.shared.demarrage_93edf5");
  },
  get stopping() {
    return t("ui.spaces.shared.arret_en_cours_a6da73");
  },
  get active() {
    return t("ui.components.AgentGovernanceActions.actif_2eb75f");
  },
  dormant: "Dormant",
  get eligible() {
    return t("ui.spaces.shared.eligible_1a94b7");
  },
  get blocked() {
    return t("ui.components.WorkflowRunPanel.bloque_70f90b");
  },
  paused: "En pause",
  queued: "En file",
  waiting_tool: "Attente outil",
  get error() {
    return t("ui.components.DiffAndReportPanel.erreur_ab546c");
  },
  get retired() {
    return t("ui.components.InspectorPanel.retire_37523b");
  },
  get running() {
    return t("ui.components.WorkflowRunPanel.en_cours_bc9b53");
  },
  waiting: "En attente",
  get idle() {
    return t("ui.components.TerminalPanel.inactif_d2e033");
  },
  none: "Aucune",
  get validated() {
    return t("ui.spaces.shared.validee_2cc6c3");
  },
  get complete() {
    return t("ui.spaces.shared.complete_392a1f");
  },
  get incomplete() {
    return t("ui.spaces.shared.incomplete_9a287c");
  },
  get invalid() {
    return t("ui.components.workflows.WorkflowScaleWorkbench.invalide_1a7c6c");
  },
  handed_over: "Restauration remise (bascule manuelle requise)",
  get human() {
    return t("ui.spaces.OverviewProjectControls.validation_humaine_cb22f5");
  },
  get owner_agent() {
    return t("ui.spaces.shared.agent_proprietaire_ce9613");
  },
  get mechanical() {
    return t("ui.spaces.shared.cloture_mecanique_ed3d0c");
  },
  get mechanical_gate() {
    return t("ui.spaces.shared.cloture_mecanique_ed3d0c");
  },
  get user() {
    return t("ui.spaces.settings.NativeSecretsSettings.utilisateur_0b20cd");
  },
  agent: "Agent",
  draining: "Transition en cours",
  get stopped() {
    return t("ui.spaces.shared.arrete_e99c41");
  },
  get degraded() {
    return t("ui.components.ProviderProfilesPanel.degrade_f9382d");
  },
  get requested() {
    return t("ui.spaces.shared.demandee_9fe94c");
  },
  neutralizing: "Neutralisation en cours",
  get capsule_ready() {
    return t("ui.spaces.shared.capsule_prete_8c0790");
  },
  get aborted() {
    return t("ui.spaces.shared.annulee_277657");
  },
  claimed: "Prise en charge",
  get dispatching() {
    return t("ui.spaces.shared.en_cours_de_distribution_1b9a68");
  },
  not_dispatched: "En attente d'envoi",
  get completed() {
    return t("ui.spaces.shared.terminee_459368");
  },
  get succeeded() {
    return t("ui.components.ProviderProfilesPanel.reussie_14860f");
  },
  get failed() {
    return t("ui.components.ProviderProfilesPanel.echouee_bf14ba");
  },
  get cancelled() {
    return t("ui.spaces.shared.annulee_277657");
  },
  get authorized() {
    return t("ui.spaces.shared.autorisee_bbd067");
  },
  get healthy() {
    return t("ui.components.WorkflowRunPanel.operationnel_f4036a");
  },
  get unhealthy() {
    return t("ui.components.DiffAndReportPanel.indisponible_c04980");
  },
  get unavailable() {
    return t("ui.components.DiffAndReportPanel.indisponible_c04980");
  },
  get unknown_after_send() {
    return t("ui.spaces.shared.issue_inconnue_apres_envoi_3e9cce");
  },
  get in_flight() {
    return t("ui.spaces.shared.en_cours_d_execution_2ecd24");
  },
  awaiting_human: "En attente d'intervention",
  get awaiting_approval() {
    return t("ui.spaces.shared.validation_humaine_requise_a63d1b");
  },
  get cancel_requested() {
    return t("ui.components.workflows.workflowGraphModel.annulation_demandee_b7b78e");
  },
  get external_write() {
    return t("ui.spaces.shared.ecriture_externe_d0d9c9");
  },
  get local_write() {
    return t("ui.spaces.shared.ecriture_locale_14fb06");
  },
  get local_read() {
    return t("ui.spaces.shared.lecture_locale_b1546a");
  },
  get process_exec() {
    return t("ui.spaces.shared.execution_de_processus_0f737e");
  },
  get network_egress() {
    return t("ui.spaces.shared.sortie_reseau_6beca2");
  },
  pending: "En attente",
  satisfied: "Satisfaite",
  get unsatisfied() {
    return t("ui.components.workflows.WorkflowScaleWorkbench.non_satisfaite_bf9377");
  },
  open: "Ouvert",
  get closed() {
    return t("ui.spaces.shared.ferme_79516c");
  },
  get reconciled() {
    return t("ui.spaces.shared.reconciliee_721fb2");
  },
  get abandoned() {
    return t("ui.spaces.shared.abandonnee_9ceb0a");
  },
  get disposed() {
    return t("ui.spaces.shared.traitee_ed7d58");
  },
  current: "Courante",
  get stale() {
    return t("ui.components.ProviderProfilesPanel.obsolete_566a37");
  },
  diverged: "Divergente",
  get restored() {
    return t("ui.spaces.shared.restauree_3c8faf");
  },
  public: "Publique",
  get project() {
    return t("ui.components.WorkflowRunPanel.projet_a9de3a");
  },
  confidential: "Confidentielle",
  restricted: "Restreinte",
  get published() {
    return t("ui.spaces.RegistryPreview.publiee_ebef6e");
  },
  get deprecated() {
    return t("ui.spaces.RegistryPreview.depreciee_9dfce3");
  },
  get identity_mismatch() {
    return t("ui.spaces.shared.identite_non_concordante_0f6927");
  },
  lost: "Perdu",
  get draft() {
    return t("ui.components.workflows.workflowGraphModel.brouillon_57d2d7");
  },
  get archived() {
    return t("ui.spaces.shared.archivee_9b0598");
  },
  get revoked() {
    return t("ui.components.AgentGovernanceActions.revoque_4298ba");
  },
  suspended: "Suspendu",
  get exited() {
    return t("ui.components.charts.WorkflowRunFlowChart.termine_3bc597");
  },
  get terminated() {
    return t("ui.spaces.shared.arrete_e99c41");
  },
  get timed_out() {
    return t("ui.spaces.shared.delai_depasse_c40035");
  },
  get unverified() {
    return t("ui.spaces.KnowledgeSpace.non_verifiee_2e3ee6");
  },
  compatible: "Compatible",
  incompatible: "Incompatible",
  get qualified() {
    return t("ui.spaces.shared.qualifie_efabd1");
  },
  get unqualified() {
    return t("ui.spaces.shared.non_qualifie_4defc5");
  },
  get probation() {
    return t("ui.spaces.shared.en_mise_a_l_epreuve_604194");
  },
  get activated() {
    return t("ui.spaces.shared.activee_9b4e7c");
  },
  get ProjectCreated() {
    return t("ui.components.TimelinePanel.projet_cree_5867c8");
  },
  get ProjectRevised() {
    return t("ui.components.TimelinePanel.projet_mis_a_jour_cc40b0");
  },
  get ProjectLeaderBootstrapped() {
    return t("ui.components.hierarchyData.responsable_du_projet_cree_4a8f3e");
  },
  get WorkflowDraftCreated() {
    return t("ui.spaces.shared.brouillon_de_workflow_cree_d7b7cf");
  },
  get WorkflowDraftCreatedFromIntent() {
    return t("ui.components.hierarchyData.brouillon_de_workflow_prepar_f6a18f");
  },
  get WorkflowDraftValidated() {
    return t("ui.spaces.shared.brouillon_de_workflow_valide_72f958");
  },
  get WorkflowVersionPublished() {
    return t("ui.components.TimelinePanel.version_du_workflow_publiee_713a35");
  },
  get RunCreated() {
    return t("ui.components.TimelinePanel.execution_preparee_3f375d");
  },
  get RunStarted() {
    return t("ui.components.TimelinePanel.execution_demarree_73ce03");
  },
  get RunPaused() {
    return t("ui.components.TimelinePanel.execution_mise_en_pause_fd071e");
  },
  get RunResumed() {
    return t("ui.components.TimelinePanel.execution_reprise_4ec8db");
  },
  get RunCompleted() {
    return t("ui.components.TimelinePanel.execution_terminee_87930a");
  },
  get RunFailed() {
    return t("ui.spaces.shared.execution_echouee_fd7c81");
  },
  get RunCancelled() {
    return t("ui.components.TimelinePanel.execution_annulee_4e9d0d");
  },
  get RunCancelRequested() {
    return t("ui.components.hierarchyData.annulation_du_workflow_deman_ea52b5");
  },
  get RunTerminated() {
    return t("ui.components.hierarchyData.workflow_arrete_721a39");
  },
  get RunBlocked() {
    return t("ui.spaces.shared.execution_bloquee_41c61f");
  },
  get NodeActivated() {
    return t("ui.components.hierarchyData.etape_activee_3faf4b");
  },
  get MissionCreated() {
    return t("ui.components.TimelinePanel.mission_creee_f9fd28");
  },
  get MissionAssigned() {
    return t("ui.components.TimelinePanel.mission_attribuee_7f1cf8");
  },
  get MissionCompleted() {
    return t("ui.spaces.shared.mission_terminee_f4469c");
  },
  MissionPaused: "Mission mise en pause",
  MissionResumed: "Mission reprise",
  get MissionCancelled() {
    return t("ui.components.hierarchyData.mission_annulee_642a8f");
  },
  get AgentCreated() {
    return t("ui.components.hierarchyData.agent_cree_135653");
  },
  get AgentReassignmentRequested() {
    return t("ui.components.hierarchyData.reaffectation_demandee_eb28b8");
  },
  get InvocationAdmitted() {
    return t("ui.components.hierarchyData.execution_admise_5407a4");
  },
  get InvocationQueued() {
    return t("ui.components.hierarchyData.execution_mise_en_file_a595f3");
  },
  get InvocationStarted() {
    return t("ui.components.TimelinePanel.execution_demarree_73ce03");
  },
  get InvocationCompleted() {
    return t("ui.components.TimelinePanel.execution_terminee_87930a");
  },
  get InvocationFailed() {
    return t("ui.components.hierarchyData.echec_d_execution_987778");
  },
  get ActionIntentRecorded() {
    return t("ui.components.hierarchyData.intention_d_action_enregistr_529a97");
  },
  get ActionAuthorizationRequested() {
    return t("ui.components.hierarchyData.autorisation_de_l_action_dem_085637");
  },
  get ActionAuthorized() {
    return t("ui.components.TimelinePanel.action_autorisee_619891");
  },
  get ActionDispatchCommitted() {
    return t("ui.components.hierarchyData.envoi_de_l_action_enregistre_4861db");
  },
  get ActionDispatchStarted() {
    return t("ui.components.hierarchyData.envoi_de_l_action_demarre_6d5754");
  },
  get ActionBlocked() {
    return t("ui.spaces.shared.action_bloquee_130f62");
  },
  get ActionObserved() {
    return t("ui.components.hierarchyData.resultat_de_l_action_observe_9ecc26");
  },
  get ActionOutcomeObserved() {
    return t("ui.components.hierarchyData.resultat_de_l_action_observe_9ecc26");
  },
  get ActionObservedSuccess() {
    return t("ui.spaces.shared.succes_d_action_observe_94e4be");
  },
  get ActionOutcomeUnknown() {
    return t("ui.spaces.shared.issue_d_action_inconnue_83ad26");
  },
  get ActionReconciled() {
    return t("ui.components.hierarchyData.action_reconciliee_e61079");
  },
  get ApprovalRequested() {
    return t("ui.components.TimelinePanel.approbation_demandee_17830f");
  },
  get DecisionRecorded() {
    return t("ui.components.hierarchyData.decision_enregistree_6f3100");
  },
  get ProviderProfileConfigured() {
    return t("ui.components.hierarchyData.profil_modele_configure_34045a");
  },
  ProviderProbeAdmitted: "Test du fournisseur admis",
  get ProviderProbeCompleted() {
    return t("ui.components.hierarchyData.test_du_fournisseur_termine_594887");
  },
  get ProviderProbeFailed() {
    return t("ui.components.hierarchyData.echec_du_test_du_fournisseur_5dc994");
  },
  get ProcessStarted() {
    return t("ui.components.hierarchyData.processus_demarre_6e6e22");
  },
  get ProcessLaunchPrepared() {
    return t("ui.components.hierarchyData.lancement_du_processus_prepa_95e3be");
  },
  get ProcessStopRequested() {
    return t("ui.components.hierarchyData.arret_du_processus_demande_9824dc");
  },
  get ProcessStopObserved() {
    return t("ui.components.hierarchyData.arret_du_processus_observe_3a5a6c");
  },
  get ProcessExited() {
    return t("ui.components.hierarchyData.processus_termine_dbabc8");
  },
  get TerminalAcquired() {
    return t("ui.components.hierarchyData.controle_du_terminal_obtenu_d59f22");
  },
  get TerminalReleased() {
    return t("ui.components.hierarchyData.controle_du_terminal_libere_e14504");
  },
  get TerminalCapacityReleased() {
    return t("ui.components.hierarchyData.capacite_du_terminal_liberee_053c1d");
  },
  get TerminalInputPrepared() {
    return t("ui.components.hierarchyData.saisie_du_terminal_preparee_80d136");
  },
  get TerminalInputWritePrepared() {
    return t("ui.components.hierarchyData.ecriture_dans_le_terminal_pr_0f704d");
  },
  ReplayWorkerAdmitted: "Relecture admise",
  ReplayWorkerQueued: "Relecture mise en file",
  get ReplayWorkerStarted() {
    return t("ui.components.hierarchyData.relecture_demarree_7aa676");
  },
  get ReplayWorkerEnded() {
    return t("ui.components.hierarchyData.relecture_terminee_827cd8");
  },
  get ReplayWorkerCheckpointed() {
    return t("ui.components.hierarchyData.point_de_reprise_de_relectur_4d50ed");
  },
  get BackupRequested() {
    return t("ui.spaces.shared.sauvegarde_demandee_2f807e");
  },
  get BackupValidated() {
    return t("ui.spaces.shared.sauvegarde_validee_64bde4");
  },
  get GoalCreated() {
    return t("ui.components.hierarchyData.objectif_cree_3171e4");
  },
  get HumanMessageSent() {
    return t("ui.components.hierarchyData.message_envoye_341487");
  },
  get SubjectSuspended() {
    return t("ui.components.hierarchyData.acces_suspendu_d5df1a");
  },
  get SubjectResumed() {
    return t("ui.components.hierarchyData.acces_retabli_6898d4");
  },
  get SubjectRevoked() {
    return t("ui.components.hierarchyData.acces_revoque_b94d44");
  },
  get BundleExported() {
    return t("ui.components.hierarchyData.paquet_exporte_fd0d98");
  },
  get SourceSnapshotCaptured() {
    return t("ui.components.hierarchyData.instantane_de_source_cree_e207f2");
  },
  get IndexGenerationPublished() {
    return t("ui.components.hierarchyData.index_de_recherche_publie_6617ae");
  },
  get RoleDraftCreated() {
    return t("ui.components.hierarchyData.brouillon_de_role_cree_134f11");
  },
  get RoleValidated() {
    return t("ui.components.hierarchyData.role_valide_638435");
  },
  get RoleVersionPublished() {
    return t("ui.components.HierarchyDiagram.role_publie_8bb2bc");
  },
  get RoleEvaluationCompleted() {
    return t("ui.components.hierarchyData.evaluation_du_role_terminee_610db9");
  },
  get RoleValidationCompleted() {
    return t("ui.components.hierarchyData.validation_du_role_terminee_ab0e3f");
  },
  get SkillDraftCreated() {
    return t("ui.components.hierarchyData.brouillon_de_competence_cree_287217");
  },
  get SkillValidated() {
    return t("ui.components.hierarchyData.competence_validee_c4b5ac");
  },
  get SkillVersionPublished() {
    return t("ui.components.hierarchyData.competence_publiee_b31182");
  },
  get AutomationDraftCreated() {
    return t("ui.components.hierarchyData.brouillon_d_automatisation_c_9fbdcf");
  },
  get AutomationDataImported() {
    return t("ui.components.hierarchyData.donnees_d_automatisation_imp_cab4cb");
  },
  get AutomationDataValidated() {
    return t("ui.components.hierarchyData.donnees_d_automatisation_val_8a201f");
  },
  get AutomationEvaluationCompleted() {
    return t("ui.components.hierarchyData.evaluation_de_l_automatisati_8c8541");
  },
  get AutomationValidationCompleted() {
    return t("ui.components.hierarchyData.validation_de_l_automatisati_3a6e34");
  },
  get AutomationVersionPublished() {
    return t("ui.components.hierarchyData.automatisation_publiee_751608");
  },
  get GuidedSetupDraftCreated() {
    return t("ui.components.hierarchyData.preparation_creee_af6774");
  },
  get GuidedSetupDraftApplied() {
    return t("ui.components.hierarchyData.preparation_appliquee_0fa7b5");
  },
  get GuidedSetupApplied() {
    return t("ui.components.hierarchyData.configuration_guidee_appliqu_d6d358");
  },
  get GuidedSetupDraftSaved() {
    return t("ui.components.hierarchyData.configuration_guidee_enregis_346bc4");
  },
  get GuidedSetupValidated() {
    return t("ui.components.hierarchyData.configuration_guidee_validee_72fb1b");
  },
  get TaskAssigned() {
    return t("ui.components.hierarchyData.tache_affectee_63091c");
  },
  get ReportSnapshotCreated() {
    return t("ui.components.hierarchyData.instantane_de_rapport_cree_6e36cd");
  },
  get DiscoveryReceiptRecorded() {
    return t("ui.components.hierarchyData.recherche_prise_en_compte_71fd89");
  },
  get DiscoveryQueryExecuted() {
    return t("ui.components.hierarchyData.recherche_effectuee_353bfc");
  },
  get DiscoveryQueryRecorded() {
    return t("ui.components.hierarchyData.recherche_enregistree_0af305");
  },
  get WorkIntentDeclared() {
    return t("ui.components.hierarchyData.intention_de_travail_enregis_0805e0");
  },
};

export function formatEnumLabel(value: string): string {
  return ENUM_LABELS[value] ?? value.replace(/_/g, " ");
}

export function formatApprovalReason(reason: string, commandSummary?: string | null): string {
  const trimmed = reason.trim();
  if (!trimmed || trimmed === "approval_required" || trimmed === "state:approval_required") {
    return commandSummary
      ? t("ui.spaces.shared.validation_humaine_requise_p_468eea", { p0: commandSummary })
      : t("ui.spaces.shared.validation_humaine_requise_a63d1b");
  }
  if (trimmed.startsWith("state:")) {
    const code = trimmed.slice("state:".length).trim();
    return formatEnumLabel(code);
  }
  if (/^[a-z][a-z0-9_]*$/u.test(trimmed)) {
    const translated = formatEnumLabel(trimmed);
    if (translated !== trimmed.replace(/_/g, " ")) {
      return translated;
    }
  }
  return trimmed;
}

export function formatApprovalScope(
  scope: string | null | undefined,
  projectName?: string | null,
): string {
  const trimmed = scope?.trim() ?? "";
  if (!trimmed || trimmed === "global") {
    return projectName
      ? t("ui.spaces.shared.p0_perimetre_verifie_d211ed", { p0: projectName })
      : t("ui.spaces.shared.portee_globale_verifiee_5bcaff");
  }
  if (isValidUuid(trimmed) || /^[a-f0-9-]{24,}$/iu.test(trimmed)) {
    return projectName
      ? t("ui.spaces.shared.p0_operation_protegee_b1ec8e", { p0: projectName })
      : t("ui.spaces.shared.operation_protegee_perimetre_c945fc");
  }
  if (trimmed === "external_effect") {
    return t("ui.spaces.shared.effet_externe_controle_a30eb8");
  }
  if (trimmed === "backup" || trimmed === "backup_request") {
    return t("ui.spaces.shared.sauvegarde_locale_protegee_fcd0d9");
  }
  return formatEnumLabel(trimmed);
}

export function extractErrorDetails(error: unknown): {
  code: string | null;
  reasonCode: string | null;
  retryClass: string | null;
  message: string;
} {
  if (error instanceof Error) {
    const extra = error as unknown as Record<string, unknown>;
    return {
      code: typeof extra.code === "string" ? extra.code : null,
      reasonCode: typeof extra.reason_code === "string" ? extra.reason_code : null,
      retryClass: typeof extra.retry_class === "string" ? extra.retry_class : null,
      message: sanitizeDaemonErrorText(error.message),
    };
  }
  const obj = asOptionalRecord(error);
  if (obj) {
    return {
      code: typeof obj.code === "string" ? obj.code : null,
      reasonCode: typeof obj.reason_code === "string" ? obj.reason_code : null,
      retryClass: typeof obj.retry_class === "string" ? obj.retry_class : null,
      message:
        typeof obj.message === "string"
          ? sanitizeDaemonErrorText(obj.message)
          : t("ui.spaces.shared.erreur_de_communication_loca_7e8151"),
    };
  }
  return {
    code: null,
    reasonCode: null,
    retryClass: null,
    message:
      typeof error === "string"
        ? sanitizeDaemonErrorText(error)
        : t("ui.spaces.shared.erreur_de_communication_loca_18e749"),
  };
}

export function isOutcomeUnknownError(details: {
  code: string | null;
  reasonCode: string | null;
  retryClass: string | null;
  message: string;
}): boolean {
  if (
    details.code === "OutcomeUnknown" ||
    details.retryClass === "after_reconciliation" ||
    details.code === null
  ) {
    return true;
  }
  return (
    details.code === "InternalFailure" &&
    /(?:connexion ipc|délai dépassé|timeout|interrompu|socket|issue inconnue|econnrefused|epipe|broken pipe)/i.test(
      details.message,
    )
  );
}

export function isSuccessReceiptState(state: CommandReceipt["state"]): boolean {
  return state === "accepted" || state === "completed";
}

export type RunControlFeedbackState =
  | { readonly kind: "pending"; readonly message: string; readonly details?: string }
  | { readonly kind: "success"; readonly message: string; readonly details?: string }
  | { readonly kind: "error"; readonly message: string; readonly details?: string }
  | {
      readonly kind: "outcome_unknown";
      readonly operation: "PauseRun" | "ResumeRun" | "CancelRun" | "StartRun";
      readonly commandId: string;
      readonly projectId: string | null;
      readonly expectedRevision: number;
      readonly reason: string;
      readonly inspectedReceipt: unknown;
      readonly inspectionStatus?: "idle" | "loading" | "loaded" | "error";
      readonly inspectionError?: string | null;
    };

export async function executeRunControlWithRetry(
  transport: TransportAdapter,
  options: {
    op: "PauseRun" | "ResumeRun" | "CancelRun";
    projectId: string | null;
    runId: string;
    initialRevision: number;
    reason: string;
    setFeedback: (
      next:
        | RunControlFeedbackState
        | ((prev: RunControlFeedbackState | null) => RunControlFeedbackState | null),
    ) => void;
    onSuccess: () => void;
  },
): Promise<void> {
  const { op, projectId, runId, initialRevision, reason, setFeedback, onSuccess } = options;
  const requestLabel = {
    PauseRun: t("ui.spaces.shared.demande_de_pause_3b8771"),
    ResumeRun: t("ui.spaces.shared.demande_de_reprise_59d8be"),
    CancelRun: t("ui.spaces.shared.demande_d_annulation_96a796"),
  }[op];
  setFeedback({
    kind: "pending",
    message: `${requestLabel} en cours…`,
    details: `${op} · run=${runId}`,
  });
  let nextRev = initialRevision;
  for (let attemptIdx = 0; attemptIdx < 12; attemptIdx += 1) {
    let getRunErrorDetails: ReturnType<typeof extractErrorDetails> | null = null;
    let incompatibleState: string | null = null;
    let wrongRunId: string | null = null;
    try {
      const runSnap = await transport.executeQuery("GetRun", {
        project_id: projectId,
        payload: { run_id: runId },
      });
      const snapRec = asRecord(runSnap.result);
      const snapRunId = readOptionalString(snapRec, "run_id");
      if (snapRunId && snapRunId !== runId) {
        wrongRunId = snapRunId;
      } else {
        const latestRev = readOptionalNumber(snapRec, "revision");
        if (latestRev !== null && latestRev > 0) {
          nextRev = latestRev;
        }
        const snapState = readOptionalString(snapRec, "state");
        if (snapState) {
          const stateCompatible =
            (op === "PauseRun" && snapState === "running") ||
            (op === "ResumeRun" && snapState === "paused") ||
            (op === "CancelRun" && (snapState === "running" || snapState === "paused"));
          if (!stateCompatible) {
            incompatibleState = snapState;
          }
        }
      }
    } catch (snapErr) {
      // AUD-P5-UNLEASH-015 / M338-UNL-B009 : après conflit 409, ne jamais réessayer
      // sans relecture réussie et cohérente de l’état courant de l’exécution.
      getRunErrorDetails = extractErrorDetails(snapErr);
    }
    if (wrongRunId !== null || incompatibleState !== null) {
      setFeedback({
        kind: "error",
        message: t("ui.spaces.shared.controle_run_interrompu_etat", {
          p0: requestLabel,
          p1: incompatibleState ?? wrongRunId ?? t("ui.spaces.shared.etat_inconnu"),
        }),
        details: `${op} · run=${runId}`,
      });
      return;
    }
    if (attemptIdx > 0 && getRunErrorDetails !== null) {
      setFeedback({
        kind: "error",
        message: t("ui.spaces.shared.p0_impossible_service_tempor_6f632e", { p0: requestLabel }),
        details: `${op} · run=${runId} · ${getRunErrorDetails.message}`,
      });
      return;
    }

    const attemptCommandId = newUuid();
    try {
      const receipt = await transport.submitCommand(op, {
        project_id: projectId,
        aggregate_id: runId,
        expected_revision: nextRev,
        command_id: attemptCommandId,
        payload: { reason },
      });
      const receiptDetails = t("ui.spaces.shared.p0_run_p1_etat_du_recu_p2_re_8356b8", {
        p0: op,
        p1: runId,
        p2: receipt.state,
        p3: String(receipt.new_revision),
        p4: receipt.command_id,
        p5: receipt.receipt_id,
      });
      if (receipt.command_id !== attemptCommandId || receipt.aggregate_id !== runId) {
        setFeedback({
          kind: "outcome_unknown",
          operation: op,
          commandId: attemptCommandId,
          projectId,
          expectedRevision: nextRev,
          reason: t("ui.spaces.shared.recu_incoherent_avec_la_cible"),
          inspectedReceipt: null,
        });
        return;
      }
      if (receipt.state === "rejected" || receipt.state === "blocked") {
        setFeedback({
          kind: "error",
          message: `${requestLabel} ${receipt.state === "rejected" ? "refusée" : "bloquée"}.`,
          details: receiptDetails,
        });
        return;
      }
      setFeedback({
        kind: "success",
        message: t("ui.spaces.shared.p0_p1_l_etat_effectif_est_af_8f1dd5", {
          p0: requestLabel,
          p1: receipt.state === "accepted" ? "acceptée" : "traitée",
        }),
        details: receiptDetails,
      });
      onSuccess();
      return;
    } catch (err) {
      const details = extractErrorDetails(err);
      if (details.code === "RevisionConflict" && attemptIdx < 11) {
        nextRev += 1;
        continue;
      }
      if (isOutcomeUnknownError(details)) {
        setFeedback({
          kind: "outcome_unknown",
          operation: op,
          commandId: attemptCommandId,
          projectId,
          expectedRevision: nextRev,
          reason: details.message,
          inspectedReceipt: null,
        });
        return;
      }
      setFeedback({
        kind: "error",
        message: details.message,
      });
      return;
    }
  }
  setFeedback({
    kind: "error",
    message: t("ui.spaces.shared.l_execution_a_progresse_plus_a52ecd"),
  });
}

export async function inspectRunControlReceipt(
  transport: TransportAdapter,
  feedback: Extract<RunControlFeedbackState, { kind: "outcome_unknown" }>,
  setFeedback: (
    next: (prev: RunControlFeedbackState | null) => RunControlFeedbackState | null,
  ) => void,
): Promise<void> {
  setFeedback((prev) =>
    prev?.kind === "outcome_unknown" && prev.commandId === feedback.commandId
      ? { ...prev, inspectionStatus: "loading", inspectionError: null }
      : prev,
  );
  try {
    const response = await transport.executeQuery("GetCommandReceipt", {
      project_id: feedback.projectId,
      payload: { command_id: feedback.commandId },
    });
    setFeedback((prev) =>
      prev?.kind === "outcome_unknown" && prev.commandId === feedback.commandId
        ? {
            ...prev,
            inspectedReceipt: response.result,
            inspectionStatus: "loaded",
            inspectionError: null,
          }
        : prev,
    );
  } catch (error) {
    const details = extractErrorDetails(error);
    setFeedback((prev) =>
      prev?.kind === "outcome_unknown" && prev.commandId === feedback.commandId
        ? {
            ...prev,
            inspectedReceipt: null,
            inspectionStatus: "error",
            inspectionError: details.message,
          }
        : prev,
    );
  }
}

/**
 * AUI-4516 : reconnaît un reçu d'inspection courant et définitif afin de réconcilier
 * `outcome_unknown` sans réémettre la commande ni débloquer sur une lignée historique ou incomplète.
 */
const SERVER_ASSIGNED_AGGREGATE_OPS = new Set<OperationName>([
  "ExportBundle",
  "EvaluateAutomationDraft",
  "RequestBackup",
  "ValidateWorkflowDraft",
  "SimulateWorkflow",
]);

const SHA256_K = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];

function deterministicAggregateUuid(raw: string): string {
  const trimmed = raw.trim();
  if (isValidUuid(trimmed)) {
    return trimmed.toLowerCase();
  }
  const bytes = new TextEncoder().encode(trimmed);
  const bitLen = bytes.length * 8;
  const paddedLen = Math.ceil((bytes.length + 9) / 64) * 64;
  const buf = new Uint8Array(paddedLen);
  buf.set(bytes);
  buf[bytes.length] = 0x80;
  const view = new DataView(buf.buffer);
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(paddedLen - 4, bitLen >>> 0, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;
  const w = new Uint32Array(64);
  const rotr = (n: number, bits: number) => (n >>> bits) | (n << (32 - bits));

  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i += 1) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i += 1) {
      const w15 = w[i - 15] ?? 0;
      const w2 = w[i - 2] ?? 0;
      const w16 = w[i - 16] ?? 0;
      const w7 = w[i - 7] ?? 0;
      const s0 = rotr(w15, 7) ^ rotr(w15, 18) ^ (w15 >>> 3);
      const s1 = rotr(w2, 17) ^ rotr(w2, 19) ^ (w2 >>> 10);
      w[i] = (w16 + s0 + w7 + s1) >>> 0;
    }
    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;
    for (let i = 0; i < 64; i += 1) {
      const s1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + s1 + ch + (SHA256_K[i] ?? 0) + (w[i] ?? 0)) >>> 0;
      const s0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (s0 + maj) >>> 0;
      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }
    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  const hex = [h0, h1, h2, h3].map((part) => part.toString(16).padStart(8, "0")).join("");
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20, 32),
  ].join("-");
}

function doesReceiptMatchCommand(
  operation: OperationName,
  command: GuiCommandInput,
  receipt: {
    readonly command_id: string;
    readonly receipt_id: string;
    readonly aggregate_id: string;
    readonly result_ref?: string | null | undefined;
  },
): boolean {
  if (
    receipt.command_id !== command.command_id ||
    typeof receipt.receipt_id !== "string" ||
    receipt.receipt_id.trim().length === 0 ||
    typeof receipt.aggregate_id !== "string" ||
    receipt.aggregate_id.trim().length === 0
  ) {
    return false;
  }
  if (receipt.aggregate_id === command.aggregate_id) {
    return true;
  }
  if (operation === "ValidateAutomationData") {
    const dataRevisionId =
      typeof command.payload.data_revision_id === "string"
        ? command.payload.data_revision_id.trim()
        : "";
    const resultRef = typeof receipt.result_ref === "string" ? receipt.result_ref.trim() : "";
    const hasServerReportRef =
      resultRef.startsWith("evaluation-report:") &&
      resultRef.slice("evaluation-report:".length).trim().length > 0;
    return (
      dataRevisionId.length > 0 &&
      hasServerReportRef &&
      receipt.aggregate_id.toLowerCase() === deterministicAggregateUuid(dataRevisionId)
    );
  }
  if (operation === "ImportAutomationData") {
    return !isValidNonNilUuid(command.aggregate_id);
  }
  return SERVER_ASSIGNED_AGGREGATE_OPS.has(operation);
}

function extractCurrentTerminalReceipt(
  inspectedResult: unknown,
  operation: OperationName,
  command: GuiCommandInput,
): CommandReceipt | null {
  const inspection = asOptionalRecord(inspectedResult);
  if (!inspection || inspection.lineage_status !== "current") {
    return null;
  }
  const receipt = asOptionalRecord(inspection.receipt);
  const cursor = asOptionalRecord(receipt?.event_cursor);
  if (
    !receipt ||
    typeof receipt.command_id !== "string" ||
    typeof receipt.receipt_id !== "string" ||
    typeof receipt.aggregate_id !== "string" ||
    !doesReceiptMatchCommand(operation, command, {
      command_id: receipt.command_id,
      receipt_id: receipt.receipt_id,
      aggregate_id: receipt.aggregate_id,
      result_ref: typeof receipt.result_ref === "string" ? receipt.result_ref : null,
    }) ||
    typeof receipt.accepted_at !== "string" ||
    receipt.accepted_at.trim().length === 0 ||
    typeof receipt.new_revision !== "number" ||
    !Number.isSafeInteger(receipt.new_revision) ||
    receipt.new_revision < 0 ||
    (receipt.operation_id !== null && typeof receipt.operation_id !== "string") ||
    typeof cursor?.stream_id !== "string" ||
    cursor.stream_id.trim().length === 0 ||
    typeof cursor.sequence !== "number" ||
    !Number.isSafeInteger(cursor.sequence) ||
    cursor.sequence < 0
  ) {
    return null;
  }
  const rawState = receipt.state;
  let normalizedState: CommandReceipt["state"] | null = null;
  if (
    rawState === "accepted" ||
    rawState === "completed" ||
    rawState === "blocked" ||
    rawState === "rejected"
  ) {
    normalizedState = rawState;
  } else if (rawState === "failed" || rawState === "cancelled") {
    normalizedState = "rejected";
  }
  if (normalizedState === null) {
    return null;
  }
  return {
    receipt_id: receipt.receipt_id,
    command_id: receipt.command_id,
    aggregate_id: receipt.aggregate_id,
    accepted_at: receipt.accepted_at,
    new_revision: receipt.new_revision,
    operation_id: receipt.operation_id,
    state: normalizedState,
    event_cursor: { stream_id: cursor.stream_id, sequence: cursor.sequence },
    ...(typeof receipt.result_ref === "string" ? { result_ref: receipt.result_ref } : {}),
  };
}

export type SpaceCommandSubmitOptions = {
  projectId?: string | null;
  aggregateId?: string;
  expectedRevision?: number;
  payload?: Record<string, unknown>;
};

export type SpaceCommandHandle = {
  readonly state: SpaceCommandState;
  readonly submit: (
    operation: OperationName,
    options?: SpaceCommandSubmitOptions,
  ) => Promise<boolean>;
  readonly submitReceipt: (
    operation: OperationName,
    options?: SpaceCommandSubmitOptions,
  ) => Promise<CommandReceipt | null>;
  readonly retryPreserved: () => Promise<boolean>;
  readonly inspectReceipt: () => Promise<void>;
  readonly reset?: () => void;
  readonly clearStaleLineage?: () => void;
  readonly refreshStaleLineage?: () => Promise<boolean>;
};

export function useSpaceCommand(
  transport: TransportAdapter,
  onAfterReceipt?: (operation: OperationName, receipt: CommandReceipt) => void,
  onError?: (operation: OperationName, details: ReturnType<typeof extractErrorDetails>) => void,
  onNonSuccessReceipt?: (operation: OperationName, receipt: CommandReceipt) => void,
  options?: { readonly resetKey?: unknown },
): SpaceCommandHandle {
  const [state, setState] = useState<SpaceCommandState>({ kind: "idle" });
  const stateRef = useRef<SpaceCommandState>(state);
  stateRef.current = state;
  const inFlight = useRef(false);
  const staleRefreshInFlight = useRef(false);
  const mountedRef = useRef(true);
  const onAfterReceiptRef = useRef(onAfterReceipt);
  onAfterReceiptRef.current = onAfterReceipt;
  const onNonSuccessReceiptRef = useRef(onNonSuccessReceipt);
  onNonSuccessReceiptRef.current = onNonSuccessReceipt;
  const prevResetKeyRef = useRef<unknown>(options?.resetKey);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const clearStaleLineage = useCallback((): void => {
    setState((prev) => (prev.kind === "stale_lineage" ? { kind: "idle" } : prev));
  }, []);

  const refreshStaleLineage = useCallback(async (): Promise<boolean> => {
    const current = stateRef.current;
    if (current.kind !== "stale_lineage" || staleRefreshInFlight.current) {
      return false;
    }
    const staleCommandId = current.command.command_id;
    staleRefreshInFlight.current = true;
    setState((prev) =>
      prev.kind === "stale_lineage" && prev.command.command_id === staleCommandId
        ? { ...prev, refreshStatus: "loading", refreshError: null }
        : prev,
    );
    try {
      await transport.executeQuery("GetDaemonStatus", { project_id: null, payload: {} });
      if (!mountedRef.current) {
        return false;
      }
      setState((prev) =>
        prev.kind === "stale_lineage" && prev.command.command_id === staleCommandId
          ? { kind: "idle" }
          : prev,
      );
      return true;
    } catch (error) {
      if (!mountedRef.current) {
        return false;
      }
      const details = extractErrorDetails(error);
      setState((prev) =>
        prev.kind === "stale_lineage" && prev.command.command_id === staleCommandId
          ? { ...prev, refreshStatus: "error", refreshError: details.message }
          : prev,
      );
      return false;
    } finally {
      staleRefreshInFlight.current = false;
    }
  }, [transport]);

  useEffect(() => {
    if (prevResetKeyRef.current !== options?.resetKey) {
      prevResetKeyRef.current = options?.resetKey;
      if (stateRef.current.kind === "stale_lineage") {
        clearStaleLineage();
      }
    }
  }, [clearStaleLineage, options?.resetKey]);

  const sendEnvelope = useCallback(
    async (operation: OperationName, command: GuiCommandInput): Promise<CommandReceipt | null> => {
      if (inFlight.current) {
        return null;
      }
      inFlight.current = true;
      setState({ kind: "submitting", operation, commandId: command.command_id });
      try {
        const receipt = await transport.submitCommand(operation, command);
        if (!mountedRef.current) {
          return null;
        }
        if (!doesReceiptMatchCommand(operation, command, receipt)) {
          setState({
            kind: "outcome_unknown",
            operation,
            command,
            reason: t("ui.spaces.shared.recu_incoherent_avec_la_cible"),
            inspectedReceipt: null,
          });
          return null;
        }
        setState({ kind: "receipt", operation, receipt, command });
        if (isSuccessReceiptState(receipt.state)) {
          onAfterReceipt?.(operation, receipt);
          return receipt;
        }
        onNonSuccessReceipt?.(operation, receipt);
        return null;
      } catch (error) {
        if (!mountedRef.current) {
          return null;
        }
        const details = extractErrorDetails(error);
        if (details.code === "StaleFence" || details.reasonCode === "STALE_AUTHORITY_GENERATION") {
          setState({
            kind: "stale_lineage",
            operation,
            command,
            message: details.message,
            refreshStatus: "idle",
            refreshError: null,
            onRefreshAndReset: refreshStaleLineage,
            onAcknowledgeRefresh: clearStaleLineage,
          });
        } else if (isOutcomeUnknownError(details) || details.code === null) {
          setState({
            kind: "outcome_unknown",
            operation,
            command,
            reason: details.message,
            inspectedReceipt: null,
          });
        } else if (details.retryClass === "after_backoff") {
          setState({
            kind: "retryable",
            operation,
            command,
            message: details.message,
          });
        } else {
          setState({
            kind: "refused",
            operation,
            command,
            code: details.code,
            reasonCode: details.reasonCode,
            message: details.message,
          });
        }
        onError?.(operation, details);
        return null;
      } finally {
        inFlight.current = false;
      }
    },
    [
      clearStaleLineage,
      onAfterReceipt,
      onError,
      onNonSuccessReceipt,
      refreshStaleLineage,
      transport,
    ],
  );

  const submitReceipt = useCallback(
    async (
      operation: OperationName,
      submitOptions: SpaceCommandSubmitOptions = {},
    ): Promise<CommandReceipt | null> => {
      const command: GuiCommandInput = {
        project_id: submitOptions.projectId ?? null,
        aggregate_id: submitOptions.aggregateId ?? newUuid(),
        expected_revision: submitOptions.expectedRevision ?? 0,
        command_id: newUuid(),
        payload: submitOptions.payload ?? {},
      };
      return sendEnvelope(operation, command);
    },
    [sendEnvelope],
  );

  const submit = useCallback(
    async (
      operation: OperationName,
      submitOptions: SpaceCommandSubmitOptions = {},
    ): Promise<boolean> => {
      return (await submitReceipt(operation, submitOptions)) !== null;
    },
    [submitReceipt],
  );

  const retryPreserved = useCallback(async (): Promise<boolean> => {
    if (state.kind !== "retryable") {
      return false;
    }
    return (await sendEnvelope(state.operation, state.command)) !== null;
  }, [sendEnvelope, state]);

  const inspection = useRef(0);
  const inspectReceipt = useCallback(async (): Promise<void> => {
    if (state.kind !== "outcome_unknown") {
      return;
    }
    const currentOperation = state.operation;
    const currentCommand = state.command;
    const request = ++inspection.current;
    setState((prev) =>
      prev.kind === "outcome_unknown" && prev.command.command_id === currentCommand.command_id
        ? { ...prev, inspectionStatus: "loading", inspectionError: null }
        : prev,
    );
    try {
      const response = await transport.executeQuery("GetCommandReceipt", {
        project_id: currentCommand.project_id,
        payload: { command_id: currentCommand.command_id },
      });
      if (request !== inspection.current || !mountedRef.current) return;
      const reconciled = extractCurrentTerminalReceipt(
        response.result,
        currentOperation,
        currentCommand,
      );
      if (reconciled !== null) {
        const stillMatches =
          stateRef.current.kind === "outcome_unknown" &&
          stateRef.current.command.command_id === currentCommand.command_id;
        setState((prev) =>
          prev.kind === "outcome_unknown" && prev.command.command_id === currentCommand.command_id
            ? {
                kind: "receipt",
                operation: currentOperation,
                receipt: reconciled,
                command: currentCommand,
              }
            : prev,
        );
        if (stillMatches) {
          if (isSuccessReceiptState(reconciled.state)) {
            onAfterReceiptRef.current?.(currentOperation, reconciled);
          } else {
            onNonSuccessReceiptRef.current?.(currentOperation, reconciled);
          }
        }
        return;
      }
      setState((prev) =>
        prev.kind === "outcome_unknown" && prev.command.command_id === currentCommand.command_id
          ? {
              ...prev,
              inspectedReceipt: response.result,
              inspectionStatus: "loaded",
              inspectionError: null,
            }
          : prev,
      );
    } catch (error) {
      const details = extractErrorDetails(error);
      if (request !== inspection.current || !mountedRef.current) return;
      setState((prev) =>
        prev.kind === "outcome_unknown" && prev.command.command_id === currentCommand.command_id
          ? {
              ...prev,
              inspectedReceipt: null,
              inspectionStatus: "error",
              inspectionError: details.message,
            }
          : prev,
      );
    }
  }, [state, transport]);

  const reset = useCallback((): void => {
    if (inFlight.current) {
      return;
    }
    inspection.current += 1;
    setState({ kind: "idle" });
  }, []);

  return {
    state,
    submit,
    submitReceipt,
    retryPreserved,
    inspectReceipt,
    reset,
    clearStaleLineage,
    refreshStaleLineage,
  };
}

function receiptBadgeClass(receiptState: CommandReceipt["state"]): string {
  switch (receiptState) {
    case "completed":
      return "badge badge-success";
    case "accepted":
      return "badge";
    case "blocked":
      return "badge badge-attention";
    case "rejected":
      return "badge badge-danger";
  }
}

const OPERATION_HUMAN_LABELS: Readonly<Record<string, string>> = {
  get StopDaemon() {
    return t("ui.spaces.shared.l_arret_du_service_05aa28");
  },
  get PurgeHistory() {
    return t("ui.spaces.shared.la_purge_de_l_historique_de75dc");
  },
  get ReadSettings() {
    return t("ui.spaces.shared.la_lecture_des_parametres_4b7efa");
  },
  get GetCommandReceipt() {
    return t("ui.spaces.shared.la_verification_du_recu_f4bd51");
  },
  get GetRun() {
    return t("ui.spaces.shared.la_lecture_de_l_execution_b8cb2f");
  },
  get ResolveActionOutcome() {
    return t("ui.spaces.shared.la_resolution_d_issue_d_acti_f77496");
  },
  get ReconcileAction() {
    return t("ui.spaces.shared.la_reconciliation_d_action_2778c9");
  },
  get ResolveActionApproval() {
    return t("ui.spaces.shared.la_decision_d_approbation_e3a407");
  },
  ValidateBackup: "la validation de sauvegarde",
  RestoreBackup: "la restauration de sauvegarde",
  get RequestBackup() {
    return t("ui.spaces.shared.la_creation_de_sauvegarde_c4b68f");
  },
  get SubscribeEvents() {
    return t("ui.spaces.shared.l_abonnement_au_flux_d_evene_bce77b");
  },
  get CreateProject() {
    return t("ui.spaces.shared.la_creation_du_projet_61501c");
  },
  get ReviseProject() {
    return t("ui.spaces.shared.la_mise_a_jour_du_projet_c8ad96");
  },
  get CreateGoal() {
    return t("ui.spaces.shared.la_creation_d_objectif_582e96");
  },
  get CreateAgent() {
    return t("ui.spaces.shared.la_creation_d_agent_690af6");
  },
  get RevokeSubject() {
    return t("ui.spaces.shared.la_revocation_d_acces_36838c");
  },
  get SuspendSubject() {
    return t("ui.spaces.shared.la_suspension_d_acces_04dea4");
  },
  get ResumeSubject() {
    return t("ui.spaces.shared.la_reprise_d_acces_170349");
  },
  get CancelRun() {
    return t("ui.spaces.shared.l_annulation_d_execution_c91040");
  },
  get PauseRun() {
    return t("ui.spaces.shared.la_mise_en_pause_d_execution_7b7189");
  },
  get ResumeRun() {
    return t("ui.spaces.shared.la_reprise_d_execution_55c0f6");
  },
  get StartRun() {
    return t("ui.spaces.shared.le_demarrage_d_execution_0f7a2e");
  },
  get CancelMission() {
    return t("ui.spaces.shared.l_annulation_de_mission_650b2a");
  },
};

function formatOperationHumanLabel(operation: string): string {
  const known = OPERATION_HUMAN_LABELS[operation];
  if (known) {
    return known;
  }
  return "la demande";
}

function formatParityOperationTitle(operation: string): string {
  const exact: Readonly<Record<string, string>> = {
    StopDaemon: t("ui.spaces.settings.MaintenanceSettings.arreter_le_service_ca533c"),
    PurgeHistory: t("ui.spaces.settings.MaintenanceSettings.purger_l_historique_1c92c4"),
    ReadSettings: t("ui.spaces.shared.consulter_les_parametres_700bd2"),
    GetCommandReceipt: t("ui.spaces.shared.verifier_un_recu_de_commande_4c6556"),
    GetRun: t("ui.spaces.shared.consulter_une_execution_45e702"),
    ResolveActionOutcome: t("ui.spaces.shared.resoudre_une_issue_d_action_5da624"),
    ReconcileAction: t("ui.spaces.shared.reconcilier_une_action_ce5170"),
    ResolveActionApproval: "Statuer sur une approbation",
    ValidateBackup: t("ui.spaces.shared.valider_une_sauvegarde_28ab70"),
    RestoreBackup: t("ui.spaces.shared.restaurer_une_sauvegarde_62b80e"),
    RequestBackup: "Demander une sauvegarde",
    SubscribeEvents: t("ui.spaces.shared.s_abonner_au_flux_d_evenemen_93846a"),
    CreateProject: t("chat.quickstart.step1CtaCreate"),
    ReviseProject: t("ui.spaces.shared.modifier_un_projet_1593ff"),
    ListProjects: "Lister les projets",
    GetProject: t("ui.spaces.shared.consulter_un_projet_de361f"),
    GetOverview: t("ui.spaces.shared.consulter_la_vue_d_ensemble_c64a62"),
    RevokeSubject: t("ui.spaces.shared.revoquer_un_acces_6cca8e"),
    SuspendSubject: t("ui.spaces.shared.suspendre_un_acces_5a6813"),
    ResumeSubject: t("ui.spaces.shared.retablir_un_acces_c48513"),
    CancelRun: t("ui.spaces.shared.annuler_une_execution_12b53e"),
    PauseRun: t("ui.spaces.shared.mettre_en_pause_une_executio_8f8f34"),
    ResumeRun: t("ui.spaces.shared.reprendre_une_execution_400115"),
    CancelMission: t("ui.spaces.shared.annuler_une_mission_9382bb"),
    StopProcess: t("ui.spaces.shared.arreter_un_processus_1b9047"),
    ReleaseTerminal: t("ui.spaces.shared.liberer_un_terminal_fe0a5e"),
    RetireWorktree: t("ui.spaces.shared.retirer_un_espace_de_travail_c334fe"),
    DisconnectAccount: t("ui.spaces.shared.deconnecter_un_compte_df7a21"),
  };
  const direct = exact[operation];
  if (direct) {
    return direct;
  }
  const words = operation.replace(/([a-z])([A-Z])/g, "$1 $2").trim();
  const prefixes: ReadonlyArray<readonly [RegExp, string]> = [
    [/^List\s+/u, "Lister : "],
    [/^Get\s+/u, t("ui.spaces.shared.consulter_d4a02c")],
    [/^Read\s+/u, t("ui.spaces.shared.lire_d3114f")],
    [/^Search\s+/u, t("ui.spaces.shared.rechercher_bbbaa3")],
    [/^Create\s+/u, t("ui.spaces.shared.creer_d0f9e2")],
    [/^Revise\s+/u, t("ui.spaces.shared.modifier_042cb7")],
    [/^Update\s+/u, t("ui.spaces.shared.mettre_a_jour_bb24d3")],
    [/^Cancel\s+/u, t("ui.spaces.shared.annuler_c28dea")],
    [/^Revoke\s+/u, t("ui.spaces.shared.revoquer_b05d5f")],
    [/^Suspend\s+/u, t("ui.spaces.shared.suspendre_b1d0a9")],
    [/^Resume\s+/u, t("ui.spaces.shared.reprendre_58b978")],
    [/^Deprecate\s+/u, t("ui.spaces.shared.deprecier_d0a04d")],
    [/^Request\s+/u, "Demander : "],
    [/^Record\s+/u, t("ui.spaces.shared.enregistrer_11186b")],
    [/^Validate\s+/u, t("ui.spaces.shared.valider_bc4aab")],
    [/^Publish\s+/u, t("ui.spaces.shared.publier_2ee1bc")],
  ];
  for (const [pattern, replacement] of prefixes) {
    if (pattern.test(words)) {
      return words.replace(pattern, replacement);
    }
  }
  return words;
}

function OutcomeUnknownReceiptCard({
  operation,
  commandId,
  expectedRevision,
  reason,
  inspectedReceipt,
  inspectionStatus,
  inspectionError,
  onInspectReceipt,
}: {
  operation: string;
  commandId: string;
  expectedRevision: number;
  reason: string;
  inspectedReceipt: unknown;
  inspectionStatus?: "idle" | "loading" | "loaded" | "error" | undefined;
  inspectionError?: string | null | undefined;
  onInspectReceipt?: (() => void) | undefined;
}) {
  useI18n();
  const resolvedError =
    inspectionStatus === "error"
      ? (inspectionError ?? t("ui.spaces.shared.impossible_de_relire_le_recu_8ab7f3"))
      : null;
  const isLoading = inspectionStatus === "loading";
  const hasValidReceipt = !isLoading && resolvedError === null && inspectedReceipt !== null;

  return (
    <div
      className="space-receipt-card"
      role="alert"
      data-testid="shared-alert-reessayer-l-inspection-du-re"
    >
      <div className="header-meta">
        <span
          className="badge badge-unknown"
          data-testid="shared-badge-issue-inconnue-reconciliatio"
        >
          {t("ui.spaces.shared.issue_inconnue_reconciliatio_9fdd8d")}
        </span>
        <span
          className="badge badge-danger"
          data-testid="shared-badge-aucune-reemission-automatiqu"
        >
          {t("ui.spaces.shared.aucune_reemission_automatiqu_9b4b0a")}
        </span>
      </div>
      <p className="space-receipt-note">
        {t("ui.spaces.shared.la_communication_avec_le_ser_a62168")}{" "}
      </p>
      {onInspectReceipt ? (
        <Button
          className="control-button space-mt-2"
          onPress={onInspectReceipt}
          data-testid="shared-btn-reessayer-l-inspection-du-re"
        >
          {resolvedError !== null
            ? t("ui.spaces.shared.reessayer_l_inspection_du_re_2d7214")
            : t("ui.spaces.shared.inspecter_le_recu_27a736")}
        </Button>
      ) : null}
      <UiDisclosure className="ovpt-disclosure space-muted space-mt-1">
        <UiDisclosureSummary data-testid="shared-disclosure-technical-details">
          {t("topbar.technicalDetails")}
        </UiDisclosureSummary>
        <div className="header-meta space-mt-1">
          <span className="mono">OutcomeUnknown</span>
          <span className="mono">{operation}</span>
          <span className="mono">cmd={commandId}</span>
          <span className="mono">expected_rev={String(expectedRevision)}</span>
          <span>{reason}</span>
        </div>
      </UiDisclosure>
      {isLoading ? (
        <p
          className="space-muted space-mt-2"
          role="status"
          data-testid="receipt-inspection-loading"
        >
          {t("ui.spaces.shared.lecture_du_recu_en_cours_l_i_bc45aa")}{" "}
        </p>
      ) : null}
      {resolvedError !== null ? (
        <div
          className="space-error-box space-mt-2"
          role="alert"
          data-testid="receipt-inspection-error"
        >
          <strong>{t("ui.spaces.shared.echec_de_la_lecture_du_recu_961057")}</strong>
          <span>
            {resolvedError} {t("ui.spaces.shared.l_issue_de_la_commande_reste_b41880")}{" "}
          </span>
        </div>
      ) : null}
      {hasValidReceipt ? (
        <StructuredDataView
          title={t("ui.spaces.shared.recu_relu_9d2ae0")}
          compact
          data={inspectedReceipt}
        />
      ) : null}
    </div>
  );
}

export function RunControlFeedbackBanner({
  feedback,
  testId,
  onInspectReceipt,
}: {
  feedback: RunControlFeedbackState | null;
  testId?: string;
  onInspectReceipt: () => void;
}) {
  useI18n();
  if (!feedback) {
    return null;
  }
  if (feedback.kind === "outcome_unknown") {
    return (
      <div className="space-mt-2" data-testid={testId ?? "run-control-feedback"}>
        <OutcomeUnknownReceiptCard
          operation={feedback.operation}
          commandId={feedback.commandId}
          expectedRevision={feedback.expectedRevision}
          reason={feedback.reason}
          inspectedReceipt={feedback.inspectedReceipt}
          inspectionStatus={feedback.inspectionStatus}
          inspectionError={feedback.inspectionError}
          onInspectReceipt={onInspectReceipt}
        />
      </div>
    );
  }
  return (
    <div
      className={
        feedback.kind === "error" ? "space-error-box space-mt-2" : "space-receipt-card space-mt-2"
      }
      role={feedback.kind === "error" ? "alert" : "status"}
      data-testid={testId ?? "run-control-feedback"}
    >
      <span>{feedback.message}</span>
      {feedback.details ? (
        <UiDisclosure className="ovpt-disclosure space-muted space-mt-1">
          <UiDisclosureSummary data-testid="shared-disclosure-details-de-la-demande">
            {t("ui.spaces.shared.details_de_la_demande_5a0c2f")}
          </UiDisclosureSummary>
          <p className="mono">{feedback.details}</p>
        </UiDisclosure>
      ) : null}
    </div>
  );
}

export function CommandFeedbackBox({
  state,
  testId,
  onRetryPreserved,
  onInspectReceipt,
  onClearStaleLineage,
  onRefreshStaleLineage,
}: {
  state: SpaceCommandState;
  testId: string;
  onRetryPreserved?: () => void;
  onInspectReceipt?: () => void;
  onClearStaleLineage?: () => void;
  onRefreshStaleLineage?: () => Promise<boolean | undefined> | boolean | undefined;
}) {
  useI18n();
  const [localStaleRefresh, setLocalStaleRefresh] = useState<{
    readonly status: "idle" | "loading" | "error";
    readonly error: string | null;
  }>({ status: "idle", error: null });

  useEffect(() => {
    if (state.kind !== "stale_lineage") {
      setLocalStaleRefresh({ status: "idle", error: null });
    }
  }, [state.kind]);

  const staleRefreshBusy =
    state.kind === "stale_lineage" &&
    (state.refreshStatus === "loading" || localStaleRefresh.status === "loading");
  const staleRefreshError =
    state.kind === "stale_lineage"
      ? (localStaleRefresh.error ??
        (state.refreshStatus === "error"
          ? (state.refreshError ?? t("ui.spaces.shared.impossible_d_actualiser_l_et_971859"))
          : null))
      : null;
  const canRecoverStaleLineage =
    state.kind === "stale_lineage" &&
    Boolean(
      onRefreshStaleLineage ??
      state.onRefreshAndReset ??
      onClearStaleLineage ??
      state.onAcknowledgeRefresh,
    );

  const handleRecoverStaleLineage = async (): Promise<void> => {
    if (state.kind !== "stale_lineage" || staleRefreshBusy) {
      return;
    }
    if (onRefreshStaleLineage) {
      setLocalStaleRefresh({ status: "loading", error: null });
      try {
        const result = await onRefreshStaleLineage();
        if (result === false) {
          setLocalStaleRefresh({
            status: "error",
            error: t("ui.spaces.shared.l_actualisation_de_l_etat_co_7972a1"),
          });
          return;
        }
        setLocalStaleRefresh({ status: "idle", error: null });
        (onClearStaleLineage ?? state.onAcknowledgeRefresh)?.();
      } catch (error) {
        setLocalStaleRefresh({ status: "error", error: extractErrorDetails(error).message });
      }
      return;
    }
    if (state.onRefreshAndReset) {
      await state.onRefreshAndReset();
      return;
    }
    (onClearStaleLineage ?? state.onAcknowledgeRefresh)?.();
  };

  return (
    <div className="space-feedback" data-testid={testId} aria-live="polite">
      {state.kind === "submitting" ? (
        <div className="space-receipt-card">
          <p className="badge" role="status" data-testid="shared-alert-envoi-de-en-cours">
            {t("ui.spaces.shared.envoi_de_cbdfbf")} {formatOperationHumanLabel(state.operation)}{" "}
            {t("ui.spaces.shared.en_cours_2a487e")}{" "}
          </p>
          <UiDisclosure className="ovpt-disclosure space-muted space-mt-1">
            <UiDisclosureSummary data-testid="shared-disclosure-technical-details-2">
              {t("topbar.technicalDetails")}
            </UiDisclosureSummary>
            <span className="mono">
              {state.operation} {t("ui.spaces.shared.cmd_17f038")}
              {state.commandId}
            </span>
          </UiDisclosure>
        </div>
      ) : null}
      {state.kind === "receipt" ? (
        <div className="space-receipt-card" role="status" data-testid="shared-alert-item-l2223">
          <div className="header-meta">
            <span className={receiptBadgeClass(state.receipt.state)}>
              {formatReceiptStateLabel(state.receipt.state)}
            </span>
            <span className="space-muted">
              {t("ui.components.VersionBadge.revision_d6cbfa")} {String(state.receipt.new_revision)}
            </span>
          </div>
          <UiDisclosure className="ovpt-disclosure space-muted space-mt-1">
            <UiDisclosureSummary data-testid="shared-disclosure-technical-details-3">
              {t("topbar.technicalDetails")}
            </UiDisclosureSummary>
            <div className="header-meta space-mt-1">
              <span className="mono">
                {state.operation} · {state.receipt.state}
              </span>
              <span className="mono">receipt={state.receipt.receipt_id}</span>
              <span className="mono">cmd={state.receipt.command_id}</span>
              <span className="mono">rev={String(state.receipt.new_revision)}</span>
              {state.receipt.result_ref ? (
                <span className="mono">ref={state.receipt.result_ref}</span>
              ) : null}
            </div>
          </UiDisclosure>
        </div>
      ) : null}
      {state.kind === "outcome_unknown" ? (
        <OutcomeUnknownReceiptCard
          operation={state.operation}
          commandId={state.command.command_id}
          expectedRevision={state.command.expected_revision}
          reason={state.reason}
          inspectedReceipt={state.inspectedReceipt}
          inspectionStatus={state.inspectionStatus}
          inspectionError={state.inspectionError}
          onInspectReceipt={onInspectReceipt}
        />
      ) : null}
      {state.kind === "stale_lineage" ? (
        <div className="space-receipt-card" role="alert" data-testid="stale-lineage-alert">
          <p className="badge badge-danger" data-testid="shared-badge-session-du-service-obsolete">
            {t("ui.spaces.shared.session_du_service_obsolete__5a3f82")}
            {state.message}
            ).
          </p>
          <p className="space-receipt-note">
            {t("ui.spaces.shared.la_preparation_obsolete_n_es_5167f3")}{" "}
          </p>
          {canRecoverStaleLineage ? (
            <div className="space-actions space-mt-2">
              <Button
                className="control-button"
                data-testid="stale-lineage-reset-button"
                isDisabled={staleRefreshBusy}
                isPending={staleRefreshBusy}
                onPress={() => {
                  void handleRecoverStaleLineage();
                }}
              >
                {staleRefreshBusy
                  ? t("ui.spaces.shared.actualisation_de_l_etat_90a8e3")
                  : staleRefreshError !== null
                    ? t("ui.components.ProviderProfilesPanel.reessayer_l_actualisation_e0cb19")
                    : t("ui.spaces.shared.actualiser_et_reinitialiser_4f5ee6")}
              </Button>
            </div>
          ) : null}
          {staleRefreshBusy ? (
            <p
              className="space-muted space-mt-2"
              role="status"
              data-testid="stale-lineage-refresh-loading"
            >
              {t("ui.spaces.shared.relecture_de_l_etat_courant__0e1844")}{" "}
            </p>
          ) : null}
          {staleRefreshError !== null ? (
            <div
              className="space-error-box space-mt-2"
              role="alert"
              data-testid="stale-lineage-refresh-error"
            >
              <strong>{t("ui.spaces.shared.echec_de_l_actualisation_4d61c2")}</strong>
              <span>
                {staleRefreshError} {t("ui.spaces.shared.la_preparation_obsolete_rest_c8e4cc")}{" "}
              </span>
            </div>
          ) : null}
        </div>
      ) : null}
      {state.kind === "retryable" ? (
        <div
          className="header-meta"
          role="alert"
          data-testid="shared-alert-reessayer-la-meme-demande-en"
        >
          <span
            className="badge badge-attention"
            data-testid="shared-badge-service-temporairement-indis"
          >
            {t("ui.spaces.shared.service_temporairement_indis_83e19d")} {state.message}
          </span>
          {onRetryPreserved ? (
            <Button
              className="control-button"
              onPress={onRetryPreserved}
              data-testid="shared-btn-reessayer-la-meme-demande-en"
            >
              {t("ui.spaces.shared.reessayer_la_meme_demande_en_b96cc6")}{" "}
            </Button>
          ) : null}
        </div>
      ) : null}
      {state.kind === "refused" ? (
        <div className="space-error-box" role="alert" data-testid="shared-alert-item-l2325">
          <div>
            <strong>{t("ui.spaces.shared.action_refusee_a19c0a")}</strong> {state.message}
            <UiDisclosure className="ovpt-disclosure space-muted space-mt-1">
              <UiDisclosureSummary data-testid="shared-disclosure-technical-details-4">
                {t("topbar.technicalDetails")}
              </UiDisclosureSummary>
              <span className="mono">
                Refus {state.code}
                {state.reasonCode ? `/${state.reasonCode}` : ""} sur {state.operation}
              </span>
            </UiDisclosure>
          </div>
        </div>
      ) : null}
    </div>
  );
}

export function QueryStateView<T>({
  reading,
  emptyCheck,
  emptyLabel,
  loadingLabel = "Chargement…",
  errorLabel,
  onRetry,
  testId = "query-state",
  children,
}: {
  reading: Reading<T>;
  emptyCheck: (data: T) => boolean;
  emptyLabel: string;
  loadingLabel?: string;
  errorLabel?: string;
  onRetry?: () => void;
  testId?: string;
  children: (data: T) => ReactNode;
}) {
  useI18n();
  if (reading.state === "loading" && reading.previousData === undefined) {
    return <Skeleton variant="inline" label={loadingLabel} testId={`${testId}-loading`} />;
  }
  if (reading.state === "error") {
    return (
      <div className="space-error-box" role="alert" data-testid={`${testId}-error`}>
        <div>
          {errorLabel ??
            (reading.code === "CapabilityDenied"
              ? t("ui.spaces.shared.acces_refuse_pour_cette_ress_0ebc71")
              : reading.code === "InternalFailure" &&
                  /service indisponible/i.test(reading.message ?? "")
                ? "Le service est indisponible."
                : t("ui.spaces.shared.impossible_de_charger_cette__7be414"))}
          {reading.code && (
            <UiDisclosure className="space-muted">
              <UiDisclosureSummary data-testid={`${testId}-error-details`}>
                {t("topbar.technicalDetails")}
              </UiDisclosureSummary>
              <code>{reading.code}</code>
            </UiDisclosure>
          )}
        </div>
        {onRetry ? (
          <Button className="control-button" data-testid={`${testId}-retry`} onPress={onRetry}>
            {t("ui.components.ProviderProfilesPanel.reessayer_la_lecture_709fcc")}{" "}
          </Button>
        ) : null}
      </div>
    );
  }
  const activeData = reading.state === "ready" ? reading.data : reading.previousData;
  if (activeData === undefined) {
    return <Skeleton variant="inline" label={loadingLabel} testId={`${testId}-loading`} />;
  }
  const isRefreshing = reading.state === "loading";
  return (
    <div className="query-state-content" aria-busy={isRefreshing || undefined}>
      {isRefreshing ? (
        <p className="space-muted" role="status" data-testid="query-refreshing-status">
          {t("ui.spaces.shared.actualisation_en_cours_6cc0d5")}{" "}
        </p>
      ) : null}
      {emptyCheck(activeData) ? (
        <p className="space-empty-note" data-testid={`${testId}-empty`}>
          {emptyLabel}
        </p>
      ) : (
        children(activeData)
      )}
    </div>
  );
}

export function SpaceSubNav({
  label,
  items,
  activeId,
  onChange,
  testId = "space-subnav",
}: {
  label: string;
  items: ReadonlyArray<{ id: string; label: string }>;
  activeId: string;
  onChange: (id: string) => void;
  testId?: string;
}) {
  useI18n();
  return (
    <nav className="space-subnav" aria-label={label} data-testid={testId}>
      {items.map((item) => (
        <button
          key={item.id}
          type="button"
          className="control-button"
          data-testid={`${testId}-item-${item.id}`}
          aria-pressed={item.id === activeId}
          data-selected={item.id === activeId}
          onClick={() => {
            onChange(item.id);
          }}
        >
          {item.label}
        </button>
      ))}
    </nav>
  );
}

export const SENSITIVE_PARITY_COMMANDS: ReadonlySet<OperationName> = new Set<OperationName>([
  "StopDaemon",
  "RestoreBackup",
  "PurgeHistory",
  "RevokeSubject",
  "SuspendSubject",
  "CancelRun",
  "CancelMission",
  "DisconnectAccount",
  "RetireWorktree",
  "RevokeSecretReference",
  "RevokeRoleVersion",
  "RevokeSkillVersion",
  "RevokeAutomationVersion",
  "DeprecateRoleVersion",
  "DeprecateSkillVersion",
  "DeprecateAutomationVersion",
  "StopProcess",
  "ReleaseTerminal",
  "RemoveAssignment",
  "ResolveActionOutcome",
  "ResolveActionApproval",
]);

function isCreationOperation(operation: OperationName): boolean {
  return (
    operation.startsWith("Create") ||
    operation.startsWith("Request") ||
    operation === "BeginSecretImport" ||
    operation === "DeclareWorkIntent" ||
    operation === "DiscoverResources" ||
    operation === "RecordDiscoveryDecision" ||
    operation === "ConnectAccount" ||
    operation === "AssignDocumentScope" ||
    operation === "PurgeHistory" ||
    operation === "PrepareIntegration" ||
    operation === "RepairAutomation" ||
    operation === "ImportAutomationData"
  );
}

function defaultPayloadTemplate(operation: OperationName, projectId: string | null): string {
  switch (operation) {
    case "StopDaemon":
      return JSON.stringify({ reason: "", drain_timeout_ms: 5000 }, null, 2);
    case "PurgeHistory":
      return JSON.stringify({ scope_kind: "user", scope_id: "default", reason: "" }, null, 2);
    case "ReadSettings":
      return JSON.stringify(
        projectId
          ? { scope_kind: "project", scope_id: projectId }
          : { scope_kind: "user", scope_id: "default" },
        null,
        2,
      );
    case "GetCommandReceipt":
      return JSON.stringify({ command_id: "" }, null, 2);
    case "GetRun":
      return JSON.stringify({ run_id: "" }, null, 2);
    case "ResolveActionOutcome":
      return JSON.stringify({ action_id: "", disposition: "abandon_effect", reason: "" }, null, 2);
    case "ReconcileAction":
      return JSON.stringify(
        { action_id: "", outcome: "confirmed_failure_no_effect", reason: "" },
        null,
        2,
      );
    case "ValidateBackup":
      return JSON.stringify({ backup_id: "" }, null, 2);
    case "RestoreBackup":
      return JSON.stringify({ backup_id: "", confirm_exclusive_recovery: true }, null, 2);
    case "SearchEvents":
      return JSON.stringify({ query: "", page_size: 25 }, null, 2);
    case "SearchKnowledge":
    case "SearchSkills":
    case "SearchRoles":
    case "SearchConversations":
    case "SearchAutomations":
      return JSON.stringify({ query: "", page_size: 25 }, null, 2);
    case "ListProcesses":
    case "ListRuns":
    case "ListWorkflows":
    case "ListReports":
      return JSON.stringify({ page_size: 25 }, null, 2);
    case "ListProviderProfiles":
      return JSON.stringify({ limit: 50, after_profile_id: null }, null, 2);
    case "ReadEvidence":
      return JSON.stringify({ evidence_id: "" }, null, 2);
    case "StopProcess":
      return JSON.stringify(
        { terminal_id: "", process_run_uuid: "", reason: "Arrêt demandé par l’opérateur" },
        null,
        2,
      );
    case "ExportBundle":
      return JSON.stringify({ format: "json" }, null, 2);
    default:
      return "{}";
  }
}

type GuidedParityActionSpec = {
  readonly id: string;
  readonly label: string;
  readonly description: string;
  readonly operation: OperationName;
  readonly fieldLabel?: string;
  readonly fieldPlaceholder?: string;
  readonly buildPayload: (value: string, projectId: string | null) => Record<string, unknown>;
};

function guidedParityActionsForSpace(spaceId: SpaceId): readonly GuidedParityActionSpec[] {
  switch (spaceId) {
    case "activity":
      return [
        {
          id: "search-events",
          label: "Rechercher dans le journal",
          description: "Interroge les événements du projet sans saisir de JSON.",
          operation: "SearchEvents",
          fieldLabel: "Mot-clé (optionnel)",
          fieldPlaceholder: "ex. Terminal, Erreur, Run…",
          buildPayload: (value) => ({
            ...(value.trim() ? { query: value.trim() } : {}),
            page_size: 25,
          }),
        },
        {
          id: "inspect-receipt",
          label: "Vérifier un reçu de commande",
          description: "Consulte l’état exact d’une commande par son identifiant.",
          operation: "GetCommandReceipt",
          fieldLabel: "Identifiant de commande",
          fieldPlaceholder: "UUID de la commande",
          buildPayload: (value) => ({ command_id: value.trim() }),
        },
      ];
    case "settings":
      return [
        {
          id: "read-settings",
          label: "Consulter les réglages effectifs",
          description: "Lit la configuration active pour le projet ou le profil courant.",
          operation: "ReadSettings",
          buildPayload: (_value, projectId) =>
            projectId
              ? { scope_kind: "project", scope_id: projectId }
              : { scope_kind: "user", scope_id: "default" },
        },
        {
          id: "validate-backup",
          label: "Vérifier une sauvegarde",
          description: "Contrôle l’intégrité d’une sauvegarde existante.",
          operation: "ValidateBackup",
          fieldLabel: "Identifiant de sauvegarde",
          fieldPlaceholder: "Identifiant de sauvegarde",
          buildPayload: (value) => ({ backup_id: value.trim() }),
        },
      ];
    case "workflows":
      return [
        {
          id: "get-run",
          label: "Consulter une exécution",
          description: "Affiche l’état détaillé d’une exécution par son identifiant.",
          operation: "GetRun",
          fieldLabel: "Identifiant d’exécution",
          fieldPlaceholder: "UUID de l’exécution",
          buildPayload: (value) => ({ run_id: value.trim() }),
        },
        {
          id: "list-workflows",
          label: "Lister les workflows publiés",
          description: "Récupère la liste courante des workflows du projet.",
          operation: "ListWorkflows",
          buildPayload: () => ({ page_size: 25 }),
        },
      ];
    default:
      return [
        {
          id: "daemon-status",
          label: t("ui.spaces.shared.verifier_l_etat_du_service_aa8650"),
          description: t("ui.spaces.shared.consulte_la_disponibilite_et_9541b2"),
          operation: "GetDaemonStatus",
          buildPayload: () => ({}),
        },
        {
          id: "search-events-default",
          label: t("ui.spaces.shared.rechercher_dans_le_journal_54f179"),
          description: t("ui.spaces.shared.interroge_les_derniers_evene_082525"),
          operation: "SearchEvents",
          fieldLabel: t("ui.spaces.shared.mot_cle_optionnel_0aa356"),
          fieldPlaceholder: "ex. Mission, Workflow…",
          buildPayload: (value) => ({
            ...(value.trim() ? { query: value.trim() } : {}),
            page_size: 25,
          }),
        },
      ];
  }
}

const NIL_UUID = "00000000-0000-0000-0000-000000000000";

function isValidNonNilUuid(value: string): boolean {
  const trimmed = value.trim();
  return isValidUuid(trimmed) && trimmed.toLowerCase() !== NIL_UUID;
}

function extractNotificationForStream(
  notification: GuiStreamNotification,
  expectedStreamId: string | null,
): {
  readonly matched: boolean;
  readonly sequence: number | null;
  readonly streamId: string | null;
} {
  if (notification.kind === "disconnected") {
    return { matched: true, sequence: null, streamId: null };
  }
  const notificationStreamId =
    notification.kind === "events"
      ? notification.cursor.stream_id
      : notification.watermark.stream_id;
  if (expectedStreamId !== null && notificationStreamId !== expectedStreamId) {
    return { matched: false, sequence: null, streamId: notificationStreamId };
  }
  let latest: number =
    notification.kind === "events" ? notification.cursor.sequence : notification.watermark.sequence;
  if (notification.kind === "events" && notification.events.length > 0) {
    for (const ev of notification.events) {
      if (expectedStreamId !== null && ev.stream_id && ev.stream_id !== expectedStreamId) {
        continue;
      }
      if (ev.sequence > latest) {
        latest = ev.sequence;
      }
    }
  }
  return { matched: true, sequence: latest, streamId: notificationStreamId };
}

type ParityFieldErrors = {
  readonly project?: string;
  readonly aggregate?: string;
  readonly revision?: string;
  readonly payload?: string;
};

export function openShellContextSelector(): boolean {
  if (typeof document === "undefined") {
    return false;
  }
  const trigger = document.querySelector<HTMLButtonElement>(
    '[data-testid="shell-context-trigger"]',
  );
  if (trigger) {
    trigger.focus();
    trigger.click();
    return true;
  }
  const input = document.querySelector<HTMLInputElement>('[data-tour="unleash-context-bar"] input');
  if (input) {
    input.focus();
    input.click();
    return true;
  }
  return false;
}

export function ParityOperationDrawer({
  spaceId,
  transport,
  projectId = null,
  defaultAggregateId = null,
  groupFilter,
  requireDiagnosticMode = false,
}: {
  spaceId: SpaceId;
  transport: TransportAdapter;
  projectId?: string | null;
  defaultAggregateId?: string | null;
  groupFilter?: readonly ParityGroupId[];
  requireDiagnosticMode?: boolean;
}) {
  useI18n();
  const runtime = useRuntimeContext();
  const workspaceScoped = isWorkspaceScopedMultiTenant(runtime);
  const sharedDirectory = useContext(ProjectDirectoryContext);
  const readOnlySession = runtime.remoteSession?.read_only === true;
  const editorTitleId = useId();
  const projectSelectId = useId();
  const projectInputId = useId();
  const projectErrId = useId();
  const aggregateErrId = useId();
  const revisionErrId = useId();
  const payloadErrId = useId();
  const allGroups = getParityGroupsForSpace(spaceId);
  const groups = groupFilter ? allGroups.filter((g) => groupFilter.includes(g.id)) : allGroups;
  const [expertMode, setExpertMode] = useState(false);
  const [guidedInputs, setGuidedInputs] = useState<Record<string, string>>({});
  const [guidedRunningId, setGuidedRunningId] = useState<string | null>(null);
  const [selectedOp, setSelectedOp] = useState<MappedOperation | null>(null);
  const [projectInput, setProjectInput] = useState(projectId ?? "");
  const [projectInputTouched, setProjectInputTouched] = useState(false);
  const [aggregateInput, setAggregateInput] = useState(defaultAggregateId ?? "");
  const [revisionInput, setRevisionInput] = useState("0");
  const [payloadText, setPayloadText] = useState("{}");
  const [confirmedSignature, setConfirmedSignature] = useState<string | null>(null);
  const [validationError, setValidationError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<ParityFieldErrors>({});
  const [queryPreview, setQueryPreview] = useState<{
    readonly operation: OperationName;
    readonly data: unknown;
  } | null>(null);
  const [streamNotice, setStreamNotice] = useState<string | null>(null);

  const [streamState, setStreamState] = useState<{
    readonly sub: StreamSubscription;
    readonly streamId: string;
    readonly initialSequence: number;
    readonly currentSequence: number;
  } | null>(null);
  const [streamConnecting, setStreamConnecting] = useState(false);
  const [streamEvents, setStreamEvents] = useState<GuiStreamNotification[]>([]);
  const streamSubRef = useRef<StreamSubscription | null>(null);
  const streamAttemptRef = useRef(0);
  const querySeqRef = useRef(0);
  const prevProjectIdRef = useRef(projectId);
  const mountedRef = useRef(true);
  const cmd = useSpaceCommand(transport);
  const resetCmd = cmd.reset;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      streamAttemptRef.current += 1;
      querySeqRef.current += 1;
      streamSubRef.current?.close();
      streamSubRef.current = null;
    };
  }, []);

  useEffect(() => {
    if (prevProjectIdRef.current === projectId) {
      return;
    }
    prevProjectIdRef.current = projectId;
    querySeqRef.current += 1;
    setGuidedRunningId(null);
    setQueryPreview(null);
    setValidationError(null);
    streamAttemptRef.current += 1;
    streamSubRef.current?.close();
    streamSubRef.current = null;
    setStreamConnecting(false);
    setStreamState(null);
    setStreamEvents([]);
    setStreamNotice(null);
    resetCmd?.();
  }, [projectId, resetCmd]);

  useEffect(() => {
    if (!projectInputTouched) {
      setProjectInput(projectId ?? "");
    }
  }, [projectId, projectInputTouched]);

  const [diagnosticIpcEnabled, setDiagnosticIpcEnabled] = useState<boolean>(() => {
    if (!requireDiagnosticMode || typeof window === "undefined") return true;
    return readDiagnosticIpcModePreference();
  });

  useEffect(() => {
    if (!requireDiagnosticMode || typeof window === "undefined") return undefined;
    const sync = () => {
      setDiagnosticIpcEnabled(readDiagnosticIpcModePreference());
    };
    window.addEventListener(UI_PREFERENCES_CHANGED_EVENT, sync);
    window.addEventListener("storage", sync);
    return () => {
      window.removeEventListener(UI_PREFERENCES_CHANGED_EVENT, sync);
      window.removeEventListener("storage", sync);
    };
  }, [requireDiagnosticMode]);

  // UNLEASH-UX-131 + M321 LEV-11 : masquer le tiroir IPC brut en mode confiné et hors mode diagnostic IPC.
  if (isConfinedEnterpriseSession(runtime) || (requireDiagnosticMode && !diagnosticIpcEnabled)) {
    return null;
  }

  const knownProjects = sharedDirectory?.projects ?? [];

  const targetSignature = selectedOp
    ? JSON.stringify({
        operation: selectedOp.operation,
        project: projectInput.trim(),
        aggregate: aggregateInput.trim(),
        revision: revisionInput.trim(),
        payload: payloadText,
      })
    : "";
  const destructiveConfirmed =
    confirmedSignature !== null &&
    targetSignature.length > 0 &&
    confirmedSignature === targetSignature;

  const stopStream = (): void => {
    streamAttemptRef.current += 1;
    streamSubRef.current?.close();
    streamSubRef.current = null;
    setStreamConnecting(false);
    setStreamState(null);
    setStreamNotice(null);
  };

  const selectOperation = (mapped: MappedOperation): void => {
    querySeqRef.current += 1;
    setSelectedOp(mapped);
    setProjectInput(projectId ?? "");
    setProjectInputTouched(false);
    if (mapped.kind === "command") {
      setAggregateInput(
        isCreationOperation(mapped.operation) ? newUuid() : (defaultAggregateId ?? ""),
      );
    } else {
      setAggregateInput(defaultAggregateId ?? "");
    }
    setRevisionInput("0");
    setPayloadText(defaultPayloadTemplate(mapped.operation, projectId));
    setConfirmedSignature(null);
    setValidationError(null);
    setFieldErrors({});
    setQueryPreview(null);
    resetCmd?.();
  };

  const closeEditor = (): void => {
    stopStream();
    querySeqRef.current += 1;
    setSelectedOp(null);
    setConfirmedSignature(null);
    setValidationError(null);
    setFieldErrors({});
    setQueryPreview(null);
    resetCmd?.();
  };

  const isSensitive =
    selectedOp !== null &&
    selectedOp.kind === "command" &&
    SENSITIVE_PARITY_COMMANDS.has(selectedOp.operation);
  const isCommandBlockedByReadOnly =
    readOnlySession && selectedOp !== null && selectedOp.kind === "command";
  const isCommandSubmitting =
    selectedOp !== null && selectedOp.kind === "command" && cmd.state.kind === "submitting";

  const executeSelected = async (): Promise<void> => {
    if (!selectedOp || isCommandBlockedByReadOnly || isCommandSubmitting) {
      return;
    }
    setValidationError(null);
    setFieldErrors({});

    let parsedPayload: Record<string, unknown> = {};
    if (selectedOp.kind !== "stream") {
      try {
        const parsed: unknown = JSON.parse(payloadText);
        if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
          const msg = t("ui.spaces.shared.les_parametres_json_doivent__a1e4ff");
          setFieldErrors({ payload: msg });
          setValidationError(msg);
          return;
        }
        parsedPayload = parsed as Record<string, unknown>;
      } catch {
        const msg = t("ui.spaces.shared.parametres_json_syntaxiqueme_0e3b59");
        setFieldErrors({ payload: msg });
        setValidationError(msg);
        return;
      }
    }

    const effectiveProject = projectInput.trim() ? projectInput.trim() : null;
    if (effectiveProject && !isValidUuid(effectiveProject)) {
      const msg = t("ui.spaces.shared.l_identifiant_de_projet_doit_d66fd3");
      setFieldErrors({ project: msg });
      setValidationError(msg);
      return;
    }

    if (selectedOp.kind === "command") {
      if (isSensitive && !destructiveConfirmed) {
        setValidationError(
          t("ui.spaces.shared.confirmation_explicite_requi_af340f", { p0: selectedOp.operation }),
        );
        return;
      }
      const agg = aggregateInput.trim();
      if (!isValidNonNilUuid(agg)) {
        const msg = t("ui.spaces.shared.l_identifiant_de_cible_aggre_00c14c");
        setFieldErrors({ aggregate: msg });
        setValidationError(msg);
        return;
      }
      const trimmedRev = revisionInput.trim();
      if (trimmedRev.length === 0 || !/^\d+$/.test(trimmedRev)) {
        const msg = t("ui.spaces.shared.la_revision_attendue_expecte_a15edb");
        setFieldErrors({ revision: msg });
        setValidationError(msg);
        return;
      }
      const parsedRev = Number(trimmedRev);
      if (!Number.isSafeInteger(parsedRev) || parsedRev < 0) {
        const msg = t("ui.spaces.shared.la_revision_attendue_expecte_4502f2");
        setFieldErrors({ revision: msg });
        setValidationError(msg);
        return;
      }
      setConfirmedSignature(null);
      await cmd.submit(selectedOp.operation, {
        projectId: effectiveProject,
        aggregateId: agg,
        expectedRevision: parsedRev,
        payload: parsedPayload,
      });
      return;
    }

    if (selectedOp.kind === "stream") {
      if (streamConnecting) {
        return;
      }
      stopStream();
      setStreamEvents([]);
      const attempt = ++streamAttemptRef.current;
      setStreamConnecting(true);
      const agg = aggregateInput.trim();
      if (agg.length > 0 && !isValidNonNilUuid(agg)) {
        setStreamConnecting(false);
        const msg = t("ui.spaces.shared.l_identifiant_de_cible_aggre_97e77a");
        setFieldErrors({ aggregate: msg });
        setValidationError(msg);
        return;
      }
      try {
        const earlyNotifications: Array<{
          readonly streamId: string | null;
          readonly sequence: number | null;
          readonly notification: GuiStreamNotification;
        }> = [];
        const sub = await transport.subscribeEvents(
          {
            project_id: effectiveProject,
            aggregate_id: agg.length > 0 ? agg : null,
            batch_limit: 20,
          },
          (notification) => {
            if (!mountedRef.current || attempt !== streamAttemptRef.current) {
              return;
            }
            if (notification.kind === "disconnected") {
              streamSubRef.current = null;
              setStreamState(null);
              setStreamEvents((prev) => [...prev, notification].slice(-20));
              setStreamNotice(notification.reason || null);
              return;
            }
            const activeSub = streamSubRef.current;
            const parsed = extractNotificationForStream(
              notification,
              activeSub ? activeSub.cursor.stream_id : null,
            );
            if (!activeSub) {
              earlyNotifications.push({
                streamId: parsed.streamId,
                sequence: parsed.sequence,
                notification,
              });
              return;
            }
            if (!parsed.matched) {
              setStreamNotice(t("parity.streamMismatchResync"));
              return;
            }
            setStreamEvents((prev) => [...prev, notification].slice(-20));
            const nextSeq = parsed.sequence;
            if (nextSeq !== null) {
              setStreamState((prev) =>
                prev &&
                prev.streamId === activeSub.cursor.stream_id &&
                nextSeq > prev.currentSequence
                  ? { ...prev, currentSequence: nextSeq }
                  : prev,
              );
            }
          },
        );
        if (!mountedRef.current || attempt !== streamAttemptRef.current) {
          sub.close();
          return;
        }
        streamSubRef.current = sub;
        const startSeq = sub.cursor.sequence;
        let initialCurrent = startSeq;
        const matchingEarlyEvents: GuiStreamNotification[] = [];
        let sawForeignEarlyNotification = false;
        for (const item of earlyNotifications) {
          if (item.streamId !== null && item.streamId !== sub.cursor.stream_id) {
            sawForeignEarlyNotification = true;
            continue;
          }
          matchingEarlyEvents.push(item.notification);
          if (item.sequence !== null && item.sequence > initialCurrent) {
            initialCurrent = item.sequence;
          }
        }
        if (matchingEarlyEvents.length > 0) {
          setStreamEvents((prev) => [...prev, ...matchingEarlyEvents].slice(-20));
        }
        setStreamState({
          sub,
          streamId: sub.cursor.stream_id,
          initialSequence: startSeq,
          currentSequence: initialCurrent,
        });
        setStreamNotice(
          sawForeignEarlyNotification
            ? t("parity.streamMismatchResync")
            : t("ui.spaces.shared.abonnement_en_direct_actif_d_f1ef0e", { p0: String(startSeq) }),
        );
      } catch (error) {
        if (!mountedRef.current || attempt !== streamAttemptRef.current) {
          return;
        }
        const details = extractErrorDetails(error);
        setValidationError(
          t("ui.spaces.shared.erreur_subscribeevents_p0_d0b1a3", { p0: details.message }),
        );
      } finally {
        if (mountedRef.current && attempt === streamAttemptRef.current) {
          setStreamConnecting(false);
        }
      }
      return;
    }

    const reqSeq = ++querySeqRef.current;
    const opName = selectedOp.operation;
    const query: GuiQueryInput = { project_id: effectiveProject, payload: parsedPayload };
    setQueryPreview(null);
    try {
      const response = await transport.executeQuery(opName, query);
      if (!mountedRef.current || reqSeq !== querySeqRef.current) {
        return;
      }
      setQueryPreview({ operation: opName, data: response.result });
    } catch (error) {
      if (!mountedRef.current || reqSeq !== querySeqRef.current) {
        return;
      }
      setQueryPreview(null);
      const details = extractErrorDetails(error);
      setValidationError(`${formatParityOperationTitle(opName)} → erreur : ${details.message}`);
    }
  };

  const guidedActions = guidedParityActionsForSpace(spaceId).filter((action) => {
    if (!workspaceScoped) return true;
    if (action.id === "validate-backup") return false;
    if (action.id === "read-settings" && projectId === null) return false;
    return true;
  });

  const runGuidedAction = async (action: GuidedParityActionSpec): Promise<void> => {
    if (guidedRunningId !== null) return;
    setValidationError(null);
    setFieldErrors({});
    setQueryPreview(null);
    setGuidedRunningId(action.id);
    const reqSeq = ++querySeqRef.current;
    const rawValue = guidedInputs[action.id] ?? "";
    const effectiveProject = projectId ?? (projectInput.trim() || null);
    try {
      const response = await transport.executeQuery(action.operation, {
        project_id: effectiveProject,
        payload: action.buildPayload(rawValue, effectiveProject),
      });
      if (!mountedRef.current || reqSeq !== querySeqRef.current) {
        return;
      }
      setQueryPreview({ operation: action.operation, data: response.result });
    } catch (error) {
      if (!mountedRef.current || reqSeq !== querySeqRef.current) {
        return;
      }
      const details = extractErrorDetails(error);
      setValidationError(`${action.label} → erreur : ${details.message}`);
    } finally {
      if (mountedRef.current && reqSeq === querySeqRef.current) {
        setGuidedRunningId(null);
      }
    }
  };

  return (
    <UiDisclosure
      className="space-parity-drawer"
      onToggle={(event) => {
        if (!event.currentTarget.open) {
          stopStream();
          querySeqRef.current += 1;
          setGuidedRunningId(null);
          setQueryPreview(null);
          setValidationError(null);
          setStreamEvents([]);
          resetCmd?.();
        }
      }}
    >
      <UiDisclosureSummary data-testid="shared-disclosure-commandes-avancees">
        {t("ui.spaces.shared.commandes_avancees_5c01bb")}
      </UiDisclosureSummary>
      <div className="panel-header space-mt-1">
        <p className="space-muted">
          {t("ui.spaces.shared.actions_guidees_disponibles_5fa782")}{" "}
          {expertMode
            ? t("ui.spaces.shared.p0_categories_p1_operations__ff5703", {
                p0: String(groups.length),
                p1: String(groups.reduce((acc, g) => acc + g.operations.length, 0)),
              })
            : t("ui.spaces.shared.catalogue_technique_masque_p_76e2c1")}
          <span className="sr-only"> {t("ui.spaces.shared.parite_catalogue_d1fafd")}</span>
        </p>
        <label className="space-checkbox">
          <UiCheckbox
            checked={expertMode}
            data-testid="parity-expert-mode-toggle"
            onChange={(event) => {
              const next = event.currentTarget.checked;
              setExpertMode(next);
              if (!next) {
                closeEditor();
              }
            }}
          />
          <span>{t("ui.spaces.shared.mode_developpeur_catalogue_t_84cc8b")}</span>
        </label>
      </div>
      <div className="space-parity-guided" data-testid="parity-guided-actions">
        {guidedActions.map((action) => (
          <div key={action.id} className="space-parity-group">
            <div className="header-meta">
              <strong>{action.label}</strong>
              <span className="space-muted">{action.description}</span>
            </div>
            <div className="space-inline-form">
              {action.fieldLabel ? (
                <label className="space-field">
                  <span>{action.fieldLabel}</span>
                  <input
                    className="control-input"
                    placeholder={action.fieldPlaceholder}
                    value={guidedInputs[action.id] ?? ""}
                    onChange={(event) => {
                      const nextValue = event.currentTarget.value;
                      setGuidedInputs((prev) => ({ ...prev, [action.id]: nextValue }));
                    }}
                    data-testid="shared-input-item-l3113"
                  />
                </label>
              ) : null}
              <Button
                className="control-button"
                isDisabled={guidedRunningId !== null}
                isPending={guidedRunningId === action.id}
                onPress={() => {
                  void runGuidedAction(action);
                }}
                data-testid="shared-btn-execution"
              >
                {guidedRunningId === action.id
                  ? t("ui.spaces.shared.execution_4b2d28")
                  : action.label}
              </Button>
            </div>
          </div>
        ))}
      </div>
      {readOnlySession ? (
        <p className="space-muted space-mt-1" role="status" data-testid="parity-readonly-notice">
          {t("ui.spaces.shared.session_en_lecture_seule_les_aa3abc")}{" "}
        </p>
      ) : null}
      {streamState ? (
        <div
          className="space-actions space-mt-2"
          role="status"
          data-testid="parity-active-stream-bar"
        >
          <span className="badge badge-success mono" data-testid="parity-stream-cursor-badge">
            {t("ui.spaces.shared.flux_depart_seq_e1d401")}
            {String(streamState.initialSequence)} {t("ui.spaces.shared.courant_seq_28ece4")}
            {String(streamState.currentSequence)}
          </span>
          {streamNotice ? (
            <span className="space-muted" data-testid="parity-stream-notice">
              {streamNotice}
            </span>
          ) : null}
          <Button
            className="control-button"
            onPress={stopStream}
            data-testid="shared-btn-arreter-l-abonnement"
          >
            {t("ui.spaces.shared.arreter_l_abonnement_1bf949")}{" "}
          </Button>
        </div>
      ) : null}
      {expertMode ? (
        <div className="space-parity-list" data-testid="parity-raw-catalog">
          {groups.map((group) => (
            <div key={group.id} className="space-parity-group">
              <div className="header-meta">
                <span className="badge mono" data-testid="shared-badge-item-l3171">
                  {group.id}
                </span>
                <span>{group.title}</span>
              </div>
              <div className="space-parity-ops">
                {group.operations.map((op) => {
                  const blockedReadOnly = readOnlySession && op.kind === "command";
                  const businessTitle = formatParityOperationTitle(op.operation);
                  return (
                    <Button
                      key={`${group.id}-${op.operation}`}
                      className="control-button mono"
                      data-operation={op.operation}
                      data-tauri-command={op.tauriCommand}
                      isDisabled={blockedReadOnly}
                      onPress={() => {
                        if (!blockedReadOnly) {
                          selectOperation(op);
                        }
                      }}
                      data-testid="shared-btn-item-l3179"
                    >
                      <span>{businessTitle}</span>
                      <span className="mono space-muted">
                        {" "}
                        {op.operation} ({op.tauriCommand})
                      </span>
                    </Button>
                  );
                })}
              </div>
            </div>
          ))}
        </div>
      ) : null}

      {expertMode && selectedOp ? (
        <section className="space-parity-editor" aria-labelledby={editorTitleId}>
          <div className="panel-header">
            <h4 id={editorTitleId} className="panel-title">
              {formatParityOperationTitle(selectedOp.operation)}
              <span className="mono space-muted">
                {" "}
                — {selectedOp.operation} ({selectedOp.kind} · {selectedOp.tauriCommand})
              </span>
            </h4>
            <Button
              className="control-button"
              onPress={closeEditor}
              data-testid="shared-btn-fermer-editeur"
            >
              {t("ui.spaces.shared.fermer_editeur_db336a")}{" "}
            </Button>
          </div>

          <div className="space-form-grid">
            {knownProjects.length > 0 ? (
              <fieldset className="space-field" data-testid="parity-project-fieldset">
                <legend>{t("ui.spaces.shared.projet_project_id_uuid_ou_vi_0f2fee")}</legend>
                <label className="space-field" htmlFor={projectSelectId}>
                  <span>{t("ui.spaces.shared.choisir_un_projet_connu_709145")}</span>
                  <UiSelect
                    id={projectSelectId}
                    className="control-input"
                    value={knownProjects.some((p) => p.id === projectInput) ? projectInput : ""}
                    onChange={(e) => {
                      setProjectInput(e.currentTarget.value);
                      setProjectInputTouched(true);
                      setConfirmedSignature(null);
                    }}
                    data-testid="shared-select-item-l3226"
                  >
                    <option value="">
                      {t("ui.spaces.shared.portee_globale_saisie_libre_54b4b1")}
                    </option>
                    {knownProjects.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name}
                      </option>
                    ))}
                  </UiSelect>
                </label>
                <label className="space-field" htmlFor={projectInputId}>
                  <span>{t("ui.spaces.shared.identifiant_libre_project_id_bffec6")}</span>
                  <input
                    id={projectInputId}
                    className="control-input mono"
                    aria-invalid={fieldErrors.project ? "true" : undefined}
                    aria-describedby={fieldErrors.project ? projectErrId : undefined}
                    placeholder={t("ui.spaces.shared.uuid_du_projet_ou_vide_fd913d")}
                    value={projectInput}
                    onChange={(e) => {
                      setProjectInput(e.currentTarget.value);
                      setProjectInputTouched(true);
                      setConfirmedSignature(null);
                    }}
                    data-testid="shared-input-item-l3247"
                  />
                </label>
                {fieldErrors.project ? (
                  <span
                    id={projectErrId}
                    className="badge badge-danger"
                    role="alert"
                    data-testid="shared-alert-item-l3261"
                  >
                    {fieldErrors.project}
                  </span>
                ) : null}
              </fieldset>
            ) : (
              <label className="space-field" htmlFor={projectInputId}>
                <span>{t("ui.spaces.shared.projet_project_id_uuid_ou_vi_0f2fee")}</span>
                <input
                  id={projectInputId}
                  className="control-input mono"
                  aria-invalid={fieldErrors.project ? "true" : undefined}
                  aria-describedby={fieldErrors.project ? projectErrId : undefined}
                  placeholder={t("ui.spaces.shared.uuid_du_projet_ou_vide_fd913d")}
                  value={projectInput}
                  onChange={(e) => {
                    setProjectInput(e.currentTarget.value);
                    setProjectInputTouched(true);
                    setConfirmedSignature(null);
                  }}
                  data-testid="shared-input-item-l3269"
                />
                {fieldErrors.project ? (
                  <span
                    id={projectErrId}
                    className="badge badge-danger"
                    role="alert"
                    data-testid="shared-alert-item-l3282"
                  >
                    {fieldErrors.project}
                  </span>
                ) : null}
              </label>
            )}
            {selectedOp.kind !== "query" ? (
              <label className="space-field">
                <span>{t("ui.spaces.shared.cible_aggregate_id_uuid_non__10cb2e")}</span>
                <input
                  className="control-input mono"
                  aria-invalid={fieldErrors.aggregate ? "true" : undefined}
                  aria-describedby={fieldErrors.aggregate ? aggregateErrId : undefined}
                  placeholder={t("ui.spaces.shared.uuid_non_nul_de_la_ressource_da7108")}
                  value={aggregateInput}
                  onChange={(e) => {
                    setAggregateInput(e.currentTarget.value);
                    setConfirmedSignature(null);
                  }}
                  data-testid="shared-input-item-l3291"
                />
                {fieldErrors.aggregate ? (
                  <span
                    id={aggregateErrId}
                    className="badge badge-danger"
                    role="alert"
                    data-testid="shared-alert-item-l3303"
                  >
                    {fieldErrors.aggregate}
                  </span>
                ) : null}
              </label>
            ) : null}
            {selectedOp.kind === "command" ? (
              <label className="space-field">
                <span>{t("ui.spaces.shared.revision_attendue_expected_r_fbea2f")}</span>
                <input
                  type="number"
                  min={0}
                  required
                  className="control-input mono"
                  aria-invalid={fieldErrors.revision ? "true" : undefined}
                  aria-describedby={fieldErrors.revision ? revisionErrId : undefined}
                  value={revisionInput}
                  onChange={(e) => {
                    setRevisionInput(e.currentTarget.value);
                    setConfirmedSignature(null);
                  }}
                  data-testid="shared-input-item-l3312"
                />
                {fieldErrors.revision ? (
                  <span
                    id={revisionErrId}
                    className="badge badge-danger"
                    role="alert"
                    data-testid="shared-alert-item-l3326"
                  >
                    {fieldErrors.revision}
                  </span>
                ) : null}
              </label>
            ) : null}
          </div>

          {selectedOp.kind !== "stream" ? (
            <label className="space-field">
              <span>{t("ui.spaces.shared.payload_json_type_845115")}</span>
              <textarea
                className="control-input mono"
                rows={4}
                aria-invalid={fieldErrors.payload ? "true" : undefined}
                aria-describedby={fieldErrors.payload ? payloadErrId : undefined}
                value={payloadText}
                onChange={(e) => {
                  setPayloadText(e.currentTarget.value);
                  setConfirmedSignature(null);
                }}
                data-testid="shared-input-item-l3337"
              />
              {fieldErrors.payload ? (
                <span
                  id={payloadErrId}
                  className="badge badge-danger"
                  role="alert"
                  data-testid="shared-alert-item-l3349"
                >
                  {fieldErrors.payload}
                </span>
              ) : null}
            </label>
          ) : null}

          {isSensitive ? (
            <div className="space-warning-box" role="alert" data-testid="parity-sensitive-confirm">
              <p className="space-muted">
                {t("ui.spaces.shared.recapitulatif_de_la_cible_8ad797")}{" "}
                <strong>{formatParityOperationTitle(selectedOp.operation)}</strong>{" "}
                {t("ui.spaces.shared.projet_be52dd")}{" "}
                <code className="mono">{projectInput.trim() || "global"}</code>{" "}
                {t("ui.spaces.shared.cible_9da0ab")}{" "}
                <code className="mono">
                  {aggregateInput.trim() || t("ui.spaces.shared.non_renseignee_183c75")}
                </code>{" "}
                {t("ui.spaces.shared.revision_65a1bc")}{" "}
                <code className="mono">{revisionInput.trim() || "vide"}</code>
                {t("ui.spaces.shared.toute_modification_d_un_cham_ae852d")}{" "}
              </p>
              <label className="space-checkbox">
                <UiCheckbox
                  checked={destructiveConfirmed}
                  onChange={(e) => {
                    setConfirmedSignature(e.currentTarget.checked ? targetSignature : null);
                  }}
                  data-testid="shared-toggle-item-l3372"
                />
                <span>
                  {t("ui.spaces.shared.je_confirme_l_execution_expl_8a2688")}{" "}
                  <code>{selectedOp.operation}</code>{" "}
                  {t("ui.spaces.shared.pour_cette_cible_exacte_5f497d")}{" "}
                </span>
              </label>
            </div>
          ) : null}

          <div className="space-actions">
            <Button
              className="control-button control-button-primary"
              isDisabled={
                isCommandBlockedByReadOnly ||
                isCommandSubmitting ||
                (isSensitive && !destructiveConfirmed) ||
                (selectedOp.kind === "stream" && streamConnecting)
              }
              isPending={isCommandSubmitting || (selectedOp.kind === "stream" && streamConnecting)}
              onPress={() => {
                void executeSelected();
              }}
              data-testid="shared-btn-connexion-au-flux"
            >
              {isCommandSubmitting
                ? "Envoi en cours…"
                : selectedOp.kind === "stream" && streamConnecting
                  ? t("ui.components.TimelinePanel.connexion_au_flux_935ecb")
                  : t("ui.spaces.shared.executer_l_operation_e7611a")}
            </Button>
          </div>
          {isCommandSubmitting ? (
            <p
              className="space-muted space-mt-1"
              role="status"
              data-testid="parity-command-in-flight-notice"
            >
              {t("ui.spaces.shared.une_commande_0e90f6")}
              {formatParityOperationTitle(cmd.state.operation)}
              {t("ui.spaces.shared.est_deja_en_cours_d_envoi_pa_e28091")}{" "}
            </p>
          ) : null}
        </section>
      ) : null}

      {validationError ? (
        <p
          className="badge badge-danger space-mt-2"
          role="alert"
          data-testid="shared-alert-item-l3424"
        >
          {validationError}
        </p>
      ) : null}

      {queryPreview !== null ? (
        <div
          className="space-mt-2"
          role="status"
          aria-live="polite"
          data-testid="shared-alert-resultat-p0"
        >
          {typeof queryPreview.data === "string" ? (
            <p className="space-muted">{queryPreview.data}</p>
          ) : (
            <StructuredDataView
              title={t("ui.spaces.shared.resultat_p0_cf2f23", {
                p0: formatParityOperationTitle(queryPreview.operation),
              })}
              compact
              includeIdentifiers
              data={queryPreview.data}
            />
          )}
        </div>
      ) : null}

      {streamEvents.length > 0 ? (
        <div
          className="space-mt-2"
          role="status"
          aria-live="polite"
          data-testid="shared-alert-item-l3447"
        >
          <StructuredDataView
            title={t("ui.spaces.shared.evenements_du_flux_26902a")}
            compact
            includeIdentifiers
            data={streamEvents}
          />
        </div>
      ) : null}

      <CommandFeedbackBox
        state={cmd.state}
        testId={`parity-feedback-${spaceId}`}
        onRetryPreserved={() => {
          void cmd.retryPreserved();
        }}
        onInspectReceipt={() => {
          void cmd.inspectReceipt();
        }}
        {...(cmd.clearStaleLineage ? { onClearStaleLineage: cmd.clearStaleLineage } : {})}
      />
    </UiDisclosure>
  );
}
