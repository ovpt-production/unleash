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
import { useRuntimeContext, type RuntimeContextValue } from "../ipc/runtimeContext";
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
  cancelLabel = "Annuler",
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
                isDisabled={isPending}
                onPress={onCancel}
              >
                {cancelLabel}
              </Button>
              <Button
                className="control-button control-button-danger"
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
  throw new Error("Liste IPC illisible");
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
  none_accepted: "Aucun profil externe",
  "unleash.guard_mapping.approval_v1": "Approbation sécurisée v1",
  observed_success: "Succès observé",
  observed_failure: "Échec observé",
  outcome_unknown: "Issue inconnue",
  approval_required: "Approbation humaine requise",
  observe_then_decide: "Observation avant décision",
  confirmed_failure_no_effect: "Échec confirmé sans effet externe",
  still_running: "Toujours en cours côté cible",
  conflict: "Conflit détecté côté cible",
  unknown: "Toujours incertain",
  confirmed_success: "Succès confirmé par preuve",
  abandon_effect: "Abandonner l'effet incertain",
  accept_risk_retry: "Autoriser une nouvelle action liée",
  external_effect: "Effet externe",
  model_dispatch: "Appel modèle",
  external_effect_confirmed_by_evidence: "Effet externe confirmé hors bande",
  forbidden: "Sans modèle (replay déterministe)",
  allowed_bounded: "Modèle borné autorisé",
  replay: "Replay sans modèle",
  supervised: "Supervision par blocs",
  ready: "Prêt",
  read_only_recovery: "Reprise en lecture seule",
  starting: "Démarrage",
  stopping: "Arrêt en cours",
  active: "Actif",
  dormant: "Dormant",
  eligible: "Éligible",
  blocked: "Bloqué",
  paused: "En pause",
  queued: "En file",
  waiting_tool: "Attente outil",
  error: "Erreur",
  retired: "Retiré",
  running: "En cours",
  waiting: "En attente",
  idle: "Inactif",
  none: "Aucune",
  validated: "Validée",
  complete: "Complète",
  incomplete: "Incomplète",
  invalid: "Invalide",
  handed_over: "Restauration remise (bascule manuelle requise)",
  human: "Validation humaine",
  owner_agent: "Agent propriétaire",
  mechanical: "Clôture mécanique",
  mechanical_gate: "Clôture mécanique",
  user: "Utilisateur",
  agent: "Agent",
  draining: "Transition en cours",
  stopped: "Arrêté",
  degraded: "Dégradé",
  requested: "Demandée",
  neutralizing: "Neutralisation en cours",
  capsule_ready: "Capsule prête",
  aborted: "Annulée",
  claimed: "Prise en charge",
  dispatching: "En cours de distribution",
  not_dispatched: "En attente d'envoi",
  completed: "Terminée",
  succeeded: "Réussie",
  failed: "Échouée",
  cancelled: "Annulée",
  authorized: "Autorisée",
  healthy: "Opérationnel",
  unhealthy: "Indisponible",
  unavailable: "Indisponible",
  unknown_after_send: "Issue inconnue après envoi",
  in_flight: "En cours d'exécution",
  awaiting_human: "En attente d'intervention",
  awaiting_approval: "Validation humaine requise",
  cancel_requested: "Annulation demandée",
  external_write: "Écriture externe",
  local_write: "Écriture locale",
  local_read: "Lecture locale",
  process_exec: "Exécution de processus",
  network_egress: "Sortie réseau",
  pending: "En attente",
  satisfied: "Satisfaite",
  unsatisfied: "Non satisfaite",
  open: "Ouvert",
  closed: "Fermé",
  reconciled: "Réconciliée",
  abandoned: "Abandonnée",
  disposed: "Traitée",
  current: "Courante",
  stale: "Obsolète",
  diverged: "Divergente",
  restored: "Restaurée",
  public: "Publique",
  project: "Projet",
  confidential: "Confidentielle",
  restricted: "Restreinte",
  published: "Publiée",
  deprecated: "Dépréciée",
  identity_mismatch: "Identité non concordante",
  lost: "Perdu",
  draft: "Brouillon",
  archived: "Archivée",
  revoked: "Révoqué",
  suspended: "Suspendu",
  exited: "Terminé",
  terminated: "Arrêté",
  timed_out: "Délai dépassé",
  unverified: "Non vérifiée",
  compatible: "Compatible",
  incompatible: "Incompatible",
  qualified: "Qualifié",
  unqualified: "Non qualifié",
  probation: "En mise à l’épreuve",
  activated: "Activée",
  ProjectCreated: "Projet créé",
  ProjectRevised: "Projet mis à jour",
  ProjectLeaderBootstrapped: "Responsable du projet créé",
  WorkflowDraftCreated: "Brouillon de workflow créé",
  WorkflowDraftCreatedFromIntent: "Brouillon de workflow préparé",
  WorkflowDraftValidated: "Brouillon de workflow validé",
  WorkflowVersionPublished: "Version du workflow publiée",
  RunCreated: "Exécution préparée",
  RunStarted: "Exécution démarrée",
  RunPaused: "Exécution mise en pause",
  RunResumed: "Exécution reprise",
  RunCompleted: "Exécution terminée",
  RunFailed: "Exécution échouée",
  RunCancelled: "Exécution annulée",
  RunCancelRequested: "Annulation du workflow demandée",
  RunTerminated: "Workflow arrêté",
  RunBlocked: "Exécution bloquée",
  NodeActivated: "Étape activée",
  MissionCreated: "Mission créée",
  MissionAssigned: "Mission attribuée",
  MissionCompleted: "Mission terminée",
  MissionPaused: "Mission mise en pause",
  MissionResumed: "Mission reprise",
  MissionCancelled: "Mission annulée",
  AgentCreated: "Agent créé",
  AgentReassignmentRequested: "Réaffectation demandée",
  InvocationAdmitted: "Exécution admise",
  InvocationQueued: "Exécution mise en file",
  InvocationStarted: "Exécution démarrée",
  InvocationCompleted: "Exécution terminée",
  InvocationFailed: "Échec d’exécution",
  ActionIntentRecorded: "Intention d’action enregistrée",
  ActionAuthorizationRequested: "Autorisation de l’action demandée",
  ActionAuthorized: "Action autorisée",
  ActionDispatchCommitted: "Envoi de l’action enregistré",
  ActionDispatchStarted: "Envoi de l’action démarré",
  ActionBlocked: "Action bloquée",
  ActionObserved: "Résultat de l’action observé",
  ActionOutcomeObserved: "Résultat de l’action observé",
  ActionObservedSuccess: "Succès d’action observé",
  ActionOutcomeUnknown: "Issue d’action inconnue",
  ActionReconciled: "Action réconciliée",
  ApprovalRequested: "Approbation demandée",
  DecisionRecorded: "Décision enregistrée",
  ProviderProfileConfigured: "Profil modèle configuré",
  ProviderProbeAdmitted: "Test du fournisseur admis",
  ProviderProbeCompleted: "Test du fournisseur terminé",
  ProviderProbeFailed: "Échec du test du fournisseur",
  ProcessStarted: "Processus démarré",
  ProcessLaunchPrepared: "Lancement du processus préparé",
  ProcessStopRequested: "Arrêt du processus demandé",
  ProcessStopObserved: "Arrêt du processus observé",
  ProcessExited: "Processus terminé",
  TerminalAcquired: "Contrôle du terminal obtenu",
  TerminalReleased: "Contrôle du terminal libéré",
  TerminalCapacityReleased: "Capacité du terminal libérée",
  TerminalInputPrepared: "Saisie du terminal préparée",
  TerminalInputWritePrepared: "Écriture dans le terminal préparée",
  ReplayWorkerAdmitted: "Relecture admise",
  ReplayWorkerQueued: "Relecture mise en file",
  ReplayWorkerStarted: "Relecture démarrée",
  ReplayWorkerEnded: "Relecture terminée",
  ReplayWorkerCheckpointed: "Point de reprise de relecture enregistré",
  BackupRequested: "Sauvegarde demandée",
  BackupValidated: "Sauvegarde validée",
  GoalCreated: "Objectif créé",
  HumanMessageSent: "Message envoyé",
  SubjectSuspended: "Accès suspendu",
  SubjectResumed: "Accès rétabli",
  SubjectRevoked: "Accès révoqué",
  BundleExported: "Paquet exporté",
  SourceSnapshotCaptured: "Instantané de source créé",
  IndexGenerationPublished: "Index de recherche publié",
  RoleDraftCreated: "Brouillon de rôle créé",
  RoleValidated: "Rôle validé",
  RoleVersionPublished: "Rôle publié",
  RoleEvaluationCompleted: "Évaluation du rôle terminée",
  RoleValidationCompleted: "Validation du rôle terminée",
  SkillDraftCreated: "Brouillon de compétence créé",
  SkillValidated: "Compétence validée",
  SkillVersionPublished: "Compétence publiée",
  AutomationDraftCreated: "Brouillon d’automatisation créé",
  AutomationDataImported: "Données d’automatisation importées",
  AutomationDataValidated: "Données d’automatisation validées",
  AutomationEvaluationCompleted: "Évaluation de l’automatisation terminée",
  AutomationValidationCompleted: "Validation de l’automatisation terminée",
  AutomationVersionPublished: "Automatisation publiée",
  GuidedSetupDraftCreated: "Préparation créée",
  GuidedSetupDraftApplied: "Préparation appliquée",
  GuidedSetupApplied: "Configuration guidée appliquée",
  GuidedSetupDraftSaved: "Configuration guidée enregistrée",
  GuidedSetupValidated: "Configuration guidée validée",
  TaskAssigned: "Tâche affectée",
  ReportSnapshotCreated: "Instantané de rapport créé",
  DiscoveryReceiptRecorded: "Recherche prise en compte",
  DiscoveryQueryExecuted: "Recherche effectuée",
  DiscoveryQueryRecorded: "Recherche enregistrée",
  WorkIntentDeclared: "Intention de travail enregistrée",
};

export function formatEnumLabel(value: string): string {
  return ENUM_LABELS[value] ?? value.replace(/_/g, " ");
}

export function formatApprovalReason(reason: string, commandSummary?: string | null): string {
  const trimmed = reason.trim();
  if (!trimmed || trimmed === "approval_required" || trimmed === "state:approval_required") {
    return commandSummary
      ? `Validation humaine requise · ${commandSummary}`
      : "Validation humaine requise";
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
    return projectName ? `${projectName} · périmètre vérifié` : "Portée globale vérifiée";
  }
  if (isValidUuid(trimmed) || /^[a-f0-9-]{24,}$/iu.test(trimmed)) {
    return projectName
      ? `${projectName} · opération protégée`
      : "Opération protégée (périmètre vérifié)";
  }
  if (trimmed === "external_effect") {
    return "Effet externe contrôlé";
  }
  if (trimmed === "backup" || trimmed === "backup_request") {
    return "Sauvegarde locale protégée";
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
          : "Erreur de communication locale",
    };
  }
  return {
    code: null,
    reasonCode: null,
    retryClass: null,
    message:
      typeof error === "string"
        ? sanitizeDaemonErrorText(error)
        : "Erreur de communication locale inconnue",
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
    PauseRun: "Demande de pause",
    ResumeRun: "Demande de reprise",
    CancelRun: "Demande d’annulation",
  }[op];
  setFeedback({
    kind: "pending",
    message: `${requestLabel} en cours…`,
    details: `${op} · run=${runId}`,
  });
  let nextRev = initialRevision;
  for (let attemptIdx = 0; attemptIdx < 12; attemptIdx += 1) {
    let getRunTransportFailed = false;
    try {
      const runSnap = await transport.executeQuery("GetRun", {
        project_id: projectId,
        payload: { run_id: runId },
      });
      const snapRec = asRecord(runSnap.result);
      const latestRev = readOptionalNumber(snapRec, "revision");
      if (latestRev !== null && latestRev > 0) {
        nextRev = latestRev;
      }
    } catch (snapErr) {
      // AUD-P5-UNLEASH-015 : si la lecture d'état échoue sur perte de service, le signaler
      // dès le premier essai au lieu de l'avaler silencieusement.
      const snapDetails = extractErrorDetails(snapErr);
      if (snapDetails.code === "ServiceUnavailable" || snapDetails.code === "DaemonUnavailable") {
        getRunTransportFailed = true;
      }
    }
    if (getRunTransportFailed && attemptIdx > 0) {
      setFeedback({
        kind: "error",
        message: `${requestLabel} impossible : service temporairement injoignable lors de la vérification d’état.`,
        details: `${op} · run=${runId}`,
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
      const receiptDetails = `${op} · run=${runId} · état du reçu=${receipt.state} · révision du reçu=${String(receipt.new_revision)} · cmd=${receipt.command_id} · reçu=${receipt.receipt_id}`;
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
        message: `${requestLabel} ${receipt.state === "accepted" ? "acceptée" : "traitée"}. L’état effectif est affiché dans le détail de l’exécution.`,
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
    message:
      "L’exécution a progressé plus vite que 12 tentatives consécutives ; réessayez ou annulez.",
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
function extractCurrentTerminalReceipt(
  inspectedResult: unknown,
  expectedCommandId: string,
): CommandReceipt | null {
  const inspection = asOptionalRecord(inspectedResult);
  if (!inspection || inspection.lineage_status !== "current") {
    return null;
  }
  const receipt = asOptionalRecord(inspection.receipt);
  const cursor = asOptionalRecord(receipt?.event_cursor);
  if (
    !receipt ||
    receipt.command_id !== expectedCommandId ||
    typeof receipt.receipt_id !== "string" ||
    typeof receipt.aggregate_id !== "string" ||
    typeof receipt.accepted_at !== "string" ||
    typeof receipt.new_revision !== "number" ||
    (receipt.operation_id !== null && typeof receipt.operation_id !== "string") ||
    typeof cursor?.stream_id !== "string" ||
    typeof cursor.sequence !== "number"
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
        setState({ kind: "receipt", operation, receipt, command });
        if (isSuccessReceiptState(receipt.state)) {
          onAfterReceipt?.(operation, receipt);
          return receipt;
        }
        onNonSuccessReceipt?.(operation, receipt);
        return null;
      } catch (error) {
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
      const reconciled = extractCurrentTerminalReceipt(response.result, currentCommand.command_id);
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

  return {
    state,
    submit,
    submitReceipt,
    retryPreserved,
    inspectReceipt,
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
  StopDaemon: "l’arrêt du service",
  PurgeHistory: "la purge de l’historique",
  ReadSettings: "la lecture des paramètres",
  GetCommandReceipt: "la vérification du reçu",
  GetRun: "la lecture de l’exécution",
  ResolveActionOutcome: "la résolution d’issue d’action",
  ReconcileAction: "la réconciliation d’action",
  ResolveActionApproval: "la décision d’approbation",
  ValidateBackup: "la validation de sauvegarde",
  RestoreBackup: "la restauration de sauvegarde",
  RequestBackup: "la création de sauvegarde",
  SubscribeEvents: "l’abonnement au flux d’événements",
  CreateProject: "la création du projet",
  ReviseProject: "la mise à jour du projet",
  CreateGoal: "la création d’objectif",
  CreateAgent: "la création d’agent",
  RevokeSubject: "la révocation d’accès",
  SuspendSubject: "la suspension d’accès",
  ResumeSubject: "la reprise d’accès",
  CancelRun: "l’annulation d’exécution",
  PauseRun: "la mise en pause d’exécution",
  ResumeRun: "la reprise d’exécution",
  StartRun: "le démarrage d’exécution",
  CancelMission: "l’annulation de mission",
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
    StopDaemon: "Arrêter le service",
    PurgeHistory: "Purger l’historique",
    ReadSettings: "Consulter les paramètres",
    GetCommandReceipt: "Vérifier un reçu de commande",
    GetRun: "Consulter une exécution",
    ResolveActionOutcome: "Résoudre une issue d’action",
    ReconcileAction: "Réconcilier une action",
    ResolveActionApproval: "Statuer sur une approbation",
    ValidateBackup: "Valider une sauvegarde",
    RestoreBackup: "Restaurer une sauvegarde",
    RequestBackup: "Demander une sauvegarde",
    SubscribeEvents: "S’abonner au flux d’événements",
    CreateProject: "Créer un projet",
    ReviseProject: "Modifier un projet",
    ListProjects: "Lister les projets",
    GetProject: "Consulter un projet",
    GetOverview: "Consulter la vue d’ensemble",
    RevokeSubject: "Révoquer un accès",
    SuspendSubject: "Suspendre un accès",
    ResumeSubject: "Rétablir un accès",
    CancelRun: "Annuler une exécution",
    PauseRun: "Mettre en pause une exécution",
    ResumeRun: "Reprendre une exécution",
    CancelMission: "Annuler une mission",
    StopProcess: "Arrêter un processus",
    ReleaseTerminal: "Libérer un terminal",
    RetireWorktree: "Retirer un espace de travail",
    DisconnectAccount: "Déconnecter un compte",
  };
  const direct = exact[operation];
  if (direct) {
    return direct;
  }
  const words = operation.replace(/([a-z])([A-Z])/g, "$1 $2").trim();
  const prefixes: ReadonlyArray<readonly [RegExp, string]> = [
    [/^List\s+/u, "Lister : "],
    [/^Get\s+/u, "Consulter : "],
    [/^Read\s+/u, "Lire : "],
    [/^Search\s+/u, "Rechercher : "],
    [/^Create\s+/u, "Créer : "],
    [/^Revise\s+/u, "Modifier : "],
    [/^Update\s+/u, "Mettre à jour : "],
    [/^Cancel\s+/u, "Annuler : "],
    [/^Revoke\s+/u, "Révoquer : "],
    [/^Suspend\s+/u, "Suspendre : "],
    [/^Resume\s+/u, "Reprendre : "],
    [/^Deprecate\s+/u, "Déprécier : "],
    [/^Request\s+/u, "Demander : "],
    [/^Record\s+/u, "Enregistrer : "],
    [/^Validate\s+/u, "Valider : "],
    [/^Publish\s+/u, "Publier : "],
  ];
  for (const [pattern, replacement] of prefixes) {
    if (pattern.test(words)) {
      return words.replace(pattern, replacement);
    }
  }
  return words;
}

function extractInspectionErrorFromReceipt(value: unknown): string | null {
  const rec = asOptionalRecord(value);
  if (!rec) {
    return null;
  }
  const keys = Object.keys(rec);
  if (keys.length === 1 && typeof rec.error === "string" && rec.error.trim().length > 0) {
    return rec.error;
  }
  return null;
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
  const legacyReceiptError = extractInspectionErrorFromReceipt(inspectedReceipt);
  const resolvedError =
    inspectionStatus === "error"
      ? (inspectionError ?? "Impossible de relire le reçu auprès du service.")
      : legacyReceiptError;
  const isLoading = inspectionStatus === "loading";
  const hasValidReceipt = !isLoading && resolvedError === null && inspectedReceipt !== null;

  return (
    <div className="space-receipt-card" role="alert">
      <div className="header-meta">
        <span className="badge badge-unknown">Issue inconnue — réconciliation requise</span>
        <span className="badge badge-danger">aucune réémission automatique</span>
      </div>
      <p className="space-receipt-note">
        La communication avec le service a été interrompue ou a expiré après l&apos;envoi :
        l&apos;action a peut-être été enregistrée côté serveur. Relisez le reçu avant toute nouvelle
        action.
      </p>
      {onInspectReceipt ? (
        <Button className="control-button space-mt-2" onPress={onInspectReceipt}>
          {resolvedError !== null ? "Réessayer l’inspection du reçu" : "Inspecter le reçu"}
        </Button>
      ) : null}
      <details className="ovpt-disclosure space-muted space-mt-1">
        <summary>Détails techniques</summary>
        <div className="header-meta space-mt-1">
          <span className="mono">OutcomeUnknown</span>
          <span className="mono">{operation}</span>
          <span className="mono">cmd={commandId}</span>
          <span className="mono">expected_rev={String(expectedRevision)}</span>
          <span>{reason}</span>
        </div>
      </details>
      {isLoading ? (
        <p
          className="space-muted space-mt-2"
          role="status"
          data-testid="receipt-inspection-loading"
        >
          Lecture du reçu en cours… L’issue de la commande reste inconnue jusqu’à réception du reçu.
        </p>
      ) : null}
      {resolvedError !== null ? (
        <div
          className="space-error-box space-mt-2"
          role="alert"
          data-testid="receipt-inspection-error"
        >
          <strong>Échec de la lecture du reçu</strong>
          <span>
            {resolvedError} — l’issue de la commande reste inconnue ; réessayez l’inspection sans
            réémettre la commande.
          </span>
        </div>
      ) : null}
      {hasValidReceipt ? (
        <StructuredDataView title="Reçu relu" compact data={inspectedReceipt} />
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
        <details className="ovpt-disclosure space-muted space-mt-1">
          <summary>Détails de la demande</summary>
          <p className="mono">{feedback.details}</p>
        </details>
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
          ? (state.refreshError ?? "Impossible d’actualiser l’état du service.")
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
            error: "L’actualisation de l’état courant n’a pas abouti.",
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
          <p className="badge" role="status">
            Envoi de {formatOperationHumanLabel(state.operation)} en cours…
          </p>
          <details className="ovpt-disclosure space-muted space-mt-1">
            <summary>Détails techniques</summary>
            <span className="mono">
              {state.operation} · cmd={state.commandId}
            </span>
          </details>
        </div>
      ) : null}
      {state.kind === "receipt" ? (
        <div className="space-receipt-card" role="status">
          <div className="header-meta">
            <span className={receiptBadgeClass(state.receipt.state)}>
              {formatReceiptStateLabel(state.receipt.state)}
            </span>
            <span className="space-muted">Révision {String(state.receipt.new_revision)}</span>
          </div>
          <details className="ovpt-disclosure space-muted space-mt-1">
            <summary>Détails techniques</summary>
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
          </details>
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
          <p className="badge badge-danger">
            Session du service obsolète : actualisez l&apos;état avant de réessayer ({state.message}
            ).
          </p>
          <p className="space-receipt-note">
            La préparation obsolète n&apos;est pas réémise automatiquement : actualisez l&apos;état
            courant pour écarter cette demande et préparer une nouvelle action.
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
                  ? "Actualisation de l’état…"
                  : staleRefreshError !== null
                    ? "Réessayer l’actualisation"
                    : "Actualiser et réinitialiser"}
              </Button>
            </div>
          ) : null}
          {staleRefreshBusy ? (
            <p
              className="space-muted space-mt-2"
              role="status"
              data-testid="stale-lineage-refresh-loading"
            >
              Relecture de l&apos;état courant du service… Les commandes restent verrouillées tant
              que l&apos;actualisation n&apos;a pas abouti.
            </p>
          ) : null}
          {staleRefreshError !== null ? (
            <div
              className="space-error-box space-mt-2"
              role="alert"
              data-testid="stale-lineage-refresh-error"
            >
              <strong>Échec de l&apos;actualisation</strong>
              <span>
                {staleRefreshError} — la préparation obsolète reste écartée et les commandes restent
                verrouillées jusqu&apos;à une actualisation réussie.
              </span>
            </div>
          ) : null}
        </div>
      ) : null}
      {state.kind === "retryable" ? (
        <div className="header-meta" role="alert">
          <span className="badge badge-attention">
            Service temporairement indisponible : {state.message}
          </span>
          {onRetryPreserved ? (
            <Button className="control-button" onPress={onRetryPreserved}>
              Réessayer la même demande en sécurité
            </Button>
          ) : null}
        </div>
      ) : null}
      {state.kind === "refused" ? (
        <div className="space-error-box" role="alert">
          <div>
            <strong>Action refusée :</strong> {state.message}
            <details className="ovpt-disclosure space-muted space-mt-1">
              <summary>Détails techniques</summary>
              <span className="mono">
                Refus {state.code}
                {state.reasonCode ? `/${state.reasonCode}` : ""} sur {state.operation}
              </span>
            </details>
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
  children,
}: {
  reading: Reading<T>;
  emptyCheck: (data: T) => boolean;
  emptyLabel: string;
  loadingLabel?: string;
  errorLabel?: string;
  onRetry?: () => void;
  children: (data: T) => ReactNode;
}) {
  if (reading.state === "loading" && reading.previousData === undefined) {
    return <Skeleton variant="inline" label={loadingLabel} />;
  }
  if (reading.state === "error") {
    return (
      <div className="space-error-box" role="alert">
        <div>
          {errorLabel ??
            (reading.code === "CapabilityDenied"
              ? "Accès refusé pour cette ressource."
              : reading.code === "InternalFailure" &&
                  /service indisponible/i.test(reading.message ?? "")
                ? "Le service est indisponible."
                : "Impossible de charger cette ressource.")}
          {reading.code && (
            <details className="space-muted">
              <summary>Détails techniques</summary>
              <code>{reading.code}</code>
            </details>
          )}
        </div>
        {onRetry ? (
          <Button className="control-button" onPress={onRetry}>
            Réessayer la lecture
          </Button>
        ) : null}
      </div>
    );
  }
  const activeData = reading.state === "ready" ? reading.data : reading.previousData;
  if (activeData === undefined) {
    return <Skeleton variant="inline" label={loadingLabel} />;
  }
  const isRefreshing = reading.state === "loading";
  return (
    <div className="query-state-content" aria-busy={isRefreshing || undefined}>
      {isRefreshing ? (
        <p className="space-muted" role="status" data-testid="query-refreshing-status">
          Actualisation en cours…
        </p>
      ) : null}
      {emptyCheck(activeData) ? (
        <p className="space-empty-note">{emptyLabel}</p>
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
}: {
  label: string;
  items: ReadonlyArray<{ id: string; label: string }>;
  activeId: string;
  onChange: (id: string) => void;
}) {
  return (
    <nav className="space-subnav" aria-label={label}>
      {items.map((item) => (
        <button
          key={item.id}
          type="button"
          className="control-button"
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
          label: "Vérifier l’état du service",
          description: "Consulte la disponibilité et la révision courante du service.",
          operation: "GetDaemonStatus",
          buildPayload: () => ({}),
        },
        {
          id: "search-events-default",
          label: "Rechercher dans le journal",
          description: "Interroge les derniers événements sans saisir de JSON.",
          operation: "SearchEvents",
          fieldLabel: "Mot-clé (optionnel)",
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

function extractNotificationSequence(
  notification: GuiStreamNotification,
  sub: StreamSubscription | null,
): number | null {
  let latest: number | null = null;
  if ("cursor" in notification) {
    latest = notification.cursor.sequence;
  }
  if (notification.kind === "events" && notification.events.length > 0) {
    for (const ev of notification.events) {
      if (latest === null || ev.sequence > latest) {
        latest = ev.sequence;
      }
    }
  }
  if (sub && typeof sub.cursor.sequence === "number") {
    if (latest === null || sub.cursor.sequence > latest) {
      latest = sub.cursor.sequence;
    }
  }
  return latest;
}

type ParityFieldErrors = {
  readonly project?: string;
  readonly aggregate?: string;
  readonly revision?: string;
  readonly payload?: string;
};

export function ParityOperationDrawer({
  spaceId,
  transport,
  projectId = null,
  defaultAggregateId = null,
  groupFilter,
}: {
  spaceId: SpaceId;
  transport: TransportAdapter;
  projectId?: string | null;
  defaultAggregateId?: string | null;
  groupFilter?: readonly ParityGroupId[];
}) {
  const runtime = useRuntimeContext();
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
  const mountedRef = useRef(true);
  const cmd = useSpaceCommand(transport);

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

  // UNLEASH-UX-131 : masquer le tiroir IPC brut en mode utilisateur confiné entreprise / AI-Guard.
  if (isConfinedEnterpriseSession(runtime)) {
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
  };

  const closeEditor = (): void => {
    stopStream();
    querySeqRef.current += 1;
    setSelectedOp(null);
    setConfirmedSignature(null);
    setValidationError(null);
    setFieldErrors({});
    setQueryPreview(null);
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
          const msg = "Les paramètres JSON doivent être un objet JSON (ex. {}).";
          setFieldErrors({ payload: msg });
          setValidationError(msg);
          return;
        }
        parsedPayload = parsed as Record<string, unknown>;
      } catch {
        const msg = "Paramètres JSON syntaxiquement invalides.";
        setFieldErrors({ payload: msg });
        setValidationError(msg);
        return;
      }
    }

    const effectiveProject = projectInput.trim() ? projectInput.trim() : null;
    if (effectiveProject && !isValidUuid(effectiveProject)) {
      const msg = "L’identifiant de projet doit être un UUID valide ou rester vide.";
      setFieldErrors({ project: msg });
      setValidationError(msg);
      return;
    }

    if (selectedOp.kind === "command") {
      if (isSensitive && !destructiveConfirmed) {
        setValidationError(
          `Confirmation explicite requise pour cette cible avant d'exécuter l'acte sensible ${selectedOp.operation}.`,
        );
        return;
      }
      const agg = aggregateInput.trim();
      if (!isValidNonNilUuid(agg)) {
        const msg = "L’identifiant de cible (aggregate_id) doit être un UUID valide non nul.";
        setFieldErrors({ aggregate: msg });
        setValidationError(msg);
        return;
      }
      const trimmedRev = revisionInput.trim();
      if (trimmedRev.length === 0 || !/^\d+$/.test(trimmedRev)) {
        const msg =
          "La révision attendue (expected_revision) est obligatoire et doit être un entier >= 0 (ex. 0).";
        setFieldErrors({ revision: msg });
        setValidationError(msg);
        return;
      }
      const parsedRev = Number(trimmedRev);
      if (!Number.isSafeInteger(parsedRev) || parsedRev < 0) {
        const msg = "La révision attendue (expected_revision) doit être un entier >= 0.";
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
        const msg =
          "L’identifiant de cible (aggregate_id) doit être un UUID valide non nul ou vide.";
        setFieldErrors({ aggregate: msg });
        setValidationError(msg);
        return;
      }
      try {
        const observedSeq = { value: null as number | null };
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
            setStreamEvents((prev) => [...prev, notification].slice(-20));
            const nextSeq = extractNotificationSequence(notification, streamSubRef.current);
            if (nextSeq !== null) {
              observedSeq.value =
                observedSeq.value === null ? nextSeq : Math.max(observedSeq.value, nextSeq);
              setStreamState((prev) =>
                prev && nextSeq > prev.currentSequence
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
        const initialCurrent =
          observedSeq.value !== null ? Math.max(startSeq, observedSeq.value) : startSeq;
        setStreamState({
          sub,
          streamId: sub.cursor.stream_id,
          initialSequence: startSeq,
          currentSequence: initialCurrent,
        });
        setStreamNotice(`Abonnement en direct actif (départ seq=${String(startSeq)}).`);
      } catch (error) {
        if (!mountedRef.current || attempt !== streamAttemptRef.current) {
          return;
        }
        const details = extractErrorDetails(error);
        setValidationError(`Erreur SubscribeEvents : ${details.message}`);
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
      const details = extractErrorDetails(error);
      setValidationError(`${formatParityOperationTitle(opName)} → erreur : ${details.message}`);
    }
  };

  const guidedActions = guidedParityActionsForSpace(spaceId);

  const runGuidedAction = async (action: GuidedParityActionSpec): Promise<void> => {
    if (guidedRunningId !== null) return;
    setValidationError(null);
    setFieldErrors({});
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
      if (mountedRef.current) {
        setGuidedRunningId(null);
      }
    }
  };

  return (
    <details
      className="space-parity-drawer"
      onToggle={(event) => {
        if (!event.currentTarget.open) {
          stopStream();
          querySeqRef.current += 1;
        }
      }}
    >
      <summary>Commandes avancées</summary>
      <div className="panel-header space-mt-1">
        <p className="space-muted">
          Actions guidées disponibles ·{" "}
          {expertMode
            ? `${String(groups.length)} catégories · ${String(groups.reduce((acc, g) => acc + g.operations.length, 0))} opérations techniques`
            : "catalogue technique masqué par défaut"}
          <span className="sr-only"> (Parité catalogue)</span>
        </p>
        <label className="space-checkbox">
          <input
            type="checkbox"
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
          <span>Mode développeur (catalogue technique et JSON brut)</span>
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
              >
                {guidedRunningId === action.id ? "Exécution…" : action.label}
              </Button>
            </div>
          </div>
        ))}
      </div>
      {readOnlySession ? (
        <p className="space-muted space-mt-1" role="status" data-testid="parity-readonly-notice">
          Session en lecture seule : les actions de modification sont désactivées ; les
          consultations et abonnements restent accessibles.
        </p>
      ) : null}
      {streamState ? (
        <div
          className="space-actions space-mt-2"
          role="status"
          data-testid="parity-active-stream-bar"
        >
          <span className="badge badge-success mono" data-testid="parity-stream-cursor-badge">
            flux départ seq={String(streamState.initialSequence)} · courant seq=
            {String(streamState.currentSequence)}
          </span>
          {streamNotice ? (
            <span className="space-muted" data-testid="parity-stream-notice">
              {streamNotice}
            </span>
          ) : null}
          <Button className="control-button" onPress={stopStream}>
            Arrêter l&apos;abonnement
          </Button>
        </div>
      ) : null}
      {expertMode ? (
        <div className="space-parity-list" data-testid="parity-raw-catalog">
          {groups.map((group) => (
            <div key={group.id} className="space-parity-group">
              <div className="header-meta">
                <span className="badge mono">{group.id}</span>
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
              {expertMode ? (
                <span className="mono space-muted">
                  {" "}
                  — {selectedOp.operation} ({selectedOp.kind} · {selectedOp.tauriCommand})
                </span>
              ) : null}
            </h4>
            <Button className="control-button" onPress={closeEditor}>
              Fermer éditeur
            </Button>
          </div>

          <div className="space-form-grid">
            {knownProjects.length > 0 ? (
              <fieldset className="space-field" data-testid="parity-project-fieldset">
                <legend>
                  {expertMode ? "Projet · project_id (UUID ou vide)" : "Projet cible (optionnel)"}
                </legend>
                <label className="space-field" htmlFor={projectSelectId}>
                  <span>Choisir un projet connu</span>
                  <select
                    id={projectSelectId}
                    className="control-input"
                    value={knownProjects.some((p) => p.id === projectInput) ? projectInput : ""}
                    onChange={(e) => {
                      setProjectInput(e.currentTarget.value);
                      setConfirmedSignature(null);
                    }}
                  >
                    <option value="">Portée globale / saisie libre</option>
                    {knownProjects.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="space-field" htmlFor={projectInputId}>
                  <span>
                    {expertMode
                      ? "Identifiant libre · project_id (UUID)"
                      : "Saisir un identifiant de projet (UUID)"}
                  </span>
                  <input
                    id={projectInputId}
                    className="control-input mono"
                    aria-invalid={fieldErrors.project ? "true" : undefined}
                    aria-describedby={fieldErrors.project ? projectErrId : undefined}
                    placeholder="UUID du projet ou vide"
                    value={projectInput}
                    onChange={(e) => {
                      setProjectInput(e.currentTarget.value);
                      setConfirmedSignature(null);
                    }}
                  />
                </label>
                {fieldErrors.project ? (
                  <span id={projectErrId} className="badge badge-danger" role="alert">
                    {fieldErrors.project}
                  </span>
                ) : null}
              </fieldset>
            ) : (
              <label className="space-field" htmlFor={projectInputId}>
                <span>
                  {expertMode ? "Projet · project_id (UUID ou vide)" : "Projet cible (optionnel)"}
                </span>
                <input
                  id={projectInputId}
                  className="control-input mono"
                  aria-invalid={fieldErrors.project ? "true" : undefined}
                  aria-describedby={fieldErrors.project ? projectErrId : undefined}
                  placeholder="UUID du projet ou vide"
                  value={projectInput}
                  onChange={(e) => {
                    setProjectInput(e.currentTarget.value);
                    setConfirmedSignature(null);
                  }}
                />
                {fieldErrors.project ? (
                  <span id={projectErrId} className="badge badge-danger" role="alert">
                    {fieldErrors.project}
                  </span>
                ) : null}
              </label>
            )}
            {selectedOp.kind !== "query" ? (
              <label className="space-field">
                <span>
                  {expertMode
                    ? "Cible · aggregate_id (UUID non nul)"
                    : "Identifiant de la cible (UUID non nul)"}
                </span>
                <input
                  className="control-input mono"
                  aria-invalid={fieldErrors.aggregate ? "true" : undefined}
                  aria-describedby={fieldErrors.aggregate ? aggregateErrId : undefined}
                  placeholder="UUID non nul de la ressource cible"
                  value={aggregateInput}
                  onChange={(e) => {
                    setAggregateInput(e.currentTarget.value);
                    setConfirmedSignature(null);
                  }}
                />
                {fieldErrors.aggregate ? (
                  <span id={aggregateErrId} className="badge badge-danger" role="alert">
                    {fieldErrors.aggregate}
                  </span>
                ) : null}
              </label>
            ) : null}
            {selectedOp.kind === "command" ? (
              <label className="space-field">
                <span>
                  {expertMode
                    ? "Révision attendue · expected_revision (entier >= 0)"
                    : "Révision attendue (entier >= 0, obligatoire)"}
                </span>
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
                />
                {fieldErrors.revision ? (
                  <span id={revisionErrId} className="badge badge-danger" role="alert">
                    {fieldErrors.revision}
                  </span>
                ) : null}
              </label>
            ) : null}
          </div>

          {selectedOp.kind !== "stream" ? (
            <label className="space-field">
              <span>{expertMode ? "Payload JSON typé" : "Paramètres complémentaires (JSON)"}</span>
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
              />
              {fieldErrors.payload ? (
                <span id={payloadErrId} className="badge badge-danger" role="alert">
                  {fieldErrors.payload}
                </span>
              ) : null}
            </label>
          ) : null}

          {isSensitive ? (
            <div className="space-warning-box" role="alert" data-testid="parity-sensitive-confirm">
              <p className="space-muted">
                Récapitulatif de la cible :{" "}
                <strong>{formatParityOperationTitle(selectedOp.operation)}</strong> · projet{" "}
                <code className="mono">{projectInput.trim() || "global"}</code> · cible{" "}
                <code className="mono">{aggregateInput.trim() || "non renseignée"}</code> · révision{" "}
                <code className="mono">{revisionInput.trim() || "vide"}</code>. Toute modification
                d’un champ annule cette confirmation.
              </p>
              <label className="space-checkbox">
                <input
                  type="checkbox"
                  checked={destructiveConfirmed}
                  onChange={(e) => {
                    setConfirmedSignature(e.currentTarget.checked ? targetSignature : null);
                  }}
                />
                <span>
                  Je confirme l&apos;exécution explicite de l&apos;acte sensible{" "}
                  <code>{selectedOp.operation}</code> pour cette cible exacte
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
            >
              {isCommandSubmitting
                ? "Envoi en cours…"
                : selectedOp.kind === "stream" && streamConnecting
                  ? "Connexion au flux…"
                  : "Exécuter l'opération"}
            </Button>
          </div>
          {isCommandSubmitting ? (
            <p
              className="space-muted space-mt-1"
              role="status"
              data-testid="parity-command-in-flight-notice"
            >
              Une commande ({formatParityOperationTitle(cmd.state.operation)}) est déjà en cours
              d&apos;envoi — patientez avant d&apos;en lancer une autre ; vos paramètres restent
              conservés.
            </p>
          ) : null}
        </section>
      ) : null}

      {validationError ? (
        <p className="badge badge-danger space-mt-2" role="alert">
          {validationError}
        </p>
      ) : null}

      {queryPreview !== null ? (
        <div className="space-mt-2" role="status" aria-live="polite">
          {typeof queryPreview.data === "string" ? (
            <p className="space-muted">{queryPreview.data}</p>
          ) : (
            <StructuredDataView
              title={`Résultat · ${formatParityOperationTitle(queryPreview.operation)}`}
              compact
              includeIdentifiers
              data={queryPreview.data}
            />
          )}
        </div>
      ) : null}

      {streamEvents.length > 0 ? (
        <div className="space-mt-2" role="status" aria-live="polite">
          <StructuredDataView
            title="Événements du flux"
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
    </details>
  );
}
