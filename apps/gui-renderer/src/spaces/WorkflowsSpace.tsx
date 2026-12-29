// SPDX-License-Identifier: Apache-2.0

import { Suspense, useCallback, useContext, useEffect, useId, useRef, useState } from "react";
import { Button } from "react-aria-components";
import { Sparkles } from "lucide-react";
import { Skeleton } from "../components/Skeleton";
import { SpaceErrorBoundary } from "../components/SpaceErrorBoundary";
import { TimelinePanel } from "../components/TimelinePanel";
import { WorkflowRunPanel } from "../components/WorkflowRunPanel";
import {
  WorkflowCreationWizard,
  type WizardSubmissionEvent,
} from "../components/wizards/WorkflowCreationWizard";
import { WorkflowStartChoices } from "../components/workflows/WorkflowStartChoices";
import { ProjectContext } from "../ipc/projectContext";
import { NavigationTargetContext } from "../ipc/navigationTarget";
import { useRuntimeContext } from "../ipc/runtimeContext";
import type { CommandReceipt, TimelineEventItem, TransportAdapter } from "../ipc/types";
import { AutomationsSpace } from "./lazySpaces";
import { WorkflowDraftsSection, type LocalDraftSnapshot } from "./WorkflowDraftsSection";
import {
  InlineConfirmDialog,
  SpaceSubNav,
  readUrlSearchParam,
  useProjectDirectory,
  useUrlSearchParamSync,
} from "./shared";

type WorkflowView = "runs" | "drafts" | "automations" | "timeline";

function parseWorkflowViewFromLocation(): WorkflowView | null {
  const fromQuery = readUrlSearchParam("tab");
  if (
    fromQuery === "runs" ||
    fromQuery === "drafts" ||
    fromQuery === "automations" ||
    fromQuery === "timeline"
  ) {
    return fromQuery;
  }
  if (typeof window !== "undefined") {
    const seg = window.location.pathname.replace(/\/+$/, "").split("/").at(-1);
    if (seg === "runs" || seg === "drafts" || seg === "automations" || seg === "timeline") {
      return seg;
    }
  }
  return null;
}

function readInitialWorkflowView(initialView: WorkflowView, initialIntent?: string): WorkflowView {
  if (initialIntent) return "drafts";
  return parseWorkflowViewFromLocation() ?? initialView;
}

const WORKFLOW_SUBVIEW_PATH_RE = /\/workflows(?:\/(?:runs|drafts|automations|timeline))?\/?$/;

function resolveWorkflowPathname(pathname: string, nextView: WorkflowView): string {
  if (WORKFLOW_SUBVIEW_PATH_RE.test(pathname)) {
    return pathname.replace(WORKFLOW_SUBVIEW_PATH_RE, `/workflows/${nextView}`);
  }
  return pathname;
}

function pushWorkflowTabHistory(nextView: WorkflowView): void {
  if (typeof window === "undefined") return;
  try {
    const nextPathname = resolveWorkflowPathname(window.location.pathname, nextView);
    const params = new URLSearchParams(window.location.search);
    if (nextView === "runs") {
      params.delete("tab");
    } else {
      params.set("tab", nextView);
    }
    const nextSearch = params.toString();
    const nextUrl = `${nextPathname}${nextSearch ? `?${nextSearch}` : ""}`;
    if (nextUrl !== `${window.location.pathname}${window.location.search}`) {
      window.history.pushState(window.history.state, "", nextUrl);
    }
  } catch {
    // Ignore les environnements sans History API
  }
}

type TrackedWizardSubmission =
  | {
      readonly kind: "pending";
      readonly draftId: string;
      readonly name: string;
      readonly projectId: string;
      readonly phase: "create" | "validate";
    }
  | {
      readonly kind: "created";
      readonly draftId: string;
      readonly name: string;
      readonly source: string;
      readonly projectId: string;
      readonly validationWarning?: string | null;
    }
  | {
      readonly kind: "failed";
      readonly draftId: string;
      readonly name: string;
      readonly projectId: string;
      readonly message: string;
      readonly uncertain: boolean;
    };

export function WorkflowsSpace({
  transport,
  initialView = "runs",
  demoMode = false,
  daemonReady = true,
  connectionStatus = "connected",
  totalEvents = 1000,
  laggingCount = 0,
  selectedEventId = null,
  onSelectEvent,
  onApplied,
  onOpenMissions,
  onMutation,
  initialIntent,
  intentRequest,
  sourceRef,
  wizardRequest,
}: {
  transport: TransportAdapter;
  initialView?: WorkflowView;
  demoMode?: boolean;
  daemonReady?: boolean;
  connectionStatus?: "connected" | "daemon non prêt" | "disconnected" | "connecting";
  totalEvents?: number;
  laggingCount?: number | null;
  selectedEventId?: string | null;
  onSelectEvent?: (item: TimelineEventItem) => void;
  onOpenMissions?: () => void;
  onApplied?: (receipt: CommandReceipt) => void;
  onMutation?: () => void;
  initialIntent?: string;
  intentRequest?: number;
  sourceRef?: string;
  wizardRequest?: number;
}) {
  const headingId = useId();
  const runtime = useRuntimeContext();
  const readOnlySession = runtime.remoteSession?.read_only === true;
  const [subView, setSubView] = useState<WorkflowView>(() =>
    readInitialWorkflowView(initialView, initialIntent),
  );
  // AUI-3090 : bloquer la restauration ?wizard=new en session lecture seule et signaler la restriction.
  const [wizardOpen, setWizardOpen] = useState(
    () => !readOnlySession && readUrlSearchParam("wizard") === "new",
  );
  const [readOnlyWizardNotice, setReadOnlyWizardNotice] = useState(
    () => readOnlySession && readUrlSearchParam("wizard") === "new",
  );
  useEffect(() => {
    if (readOnlySession && wizardOpen) {
      setWizardOpen(false);
      setReadOnlyWizardNotice(true);
    }
  }, [readOnlySession, wizardOpen]);

  useUrlSearchParamSync({
    tab: subView === "runs" ? null : subView,
    wizard: !readOnlySession && wizardOpen ? "new" : null,
  });

  const [attempt, setAttempt] = useState(0);
  const [draftsRefreshSignal, setDraftsRefreshSignal] = useState(0);
  const [preferredProjectId, setPreferredProjectId] = useState<string | null>(null);
  const localCatalogue = useContext(ProjectContext) === null;
  const navigationTarget = useContext(NavigationTargetContext);
  const consumedNavigationNonceRef = useRef<number | null>(null);
  const [startChoicesOpen, setStartChoicesOpen] = useState<boolean>(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
      return true;
    }
    return !window.matchMedia("(max-width: 640px)").matches;
  });
  const { selectedProjectId, setSelectedProjectId } = useProjectDirectory(
    transport,
    preferredProjectId,
    attempt,
    localCatalogue && daemonReady && subView !== "runs",
  );

  // AUI-0941 & AUI-4496 : préserver les modifications locales par projet et conserver les copies remplacées pour retour arrière.
  const [draftSnapshotsByProject, setDraftSnapshotsByProject] = useState<
    ReadonlyMap<string, LocalDraftSnapshot>
  >(() => new Map());
  const [preservedLocalDrafts, setPreservedLocalDrafts] = useState<
    ReadonlyMap<string, LocalDraftSnapshot>
  >(() => new Map());
  const [restoredSnapshot, setRestoredSnapshot] = useState<{
    readonly projectId: string;
    readonly snapshot: LocalDraftSnapshot;
    readonly nonce: number;
  } | null>(null);
  const [pendingOpenCreatedDraft, setPendingOpenCreatedDraft] = useState<{
    readonly id: string;
    readonly name: string;
    readonly source: string;
    readonly projectId: string;
  } | null>(null);
  const [pendingSubViewChange, setPendingSubViewChange] = useState<WorkflowView | null>(null);
  const projectKey = selectedProjectId ?? "__none__";
  const currentProjectSnapshot = draftSnapshotsByProject.get(projectKey) ?? null;
  const currentPreservedDraft = preservedLocalDrafts.get(projectKey) ?? null;

  const handleLocalSnapshotChange = useCallback(
    (snapshot: LocalDraftSnapshot) => {
      setDraftSnapshotsByProject((prev) => {
        const existing = prev.get(projectKey);
        if (
          existing &&
          existing.draftId === snapshot.draftId &&
          existing.draftRevision === snapshot.draftRevision &&
          existing.draftSource === snapshot.draftSource &&
          existing.workflowId === snapshot.workflowId &&
          existing.expectedPrevVersion === snapshot.expectedPrevVersion &&
          existing.dirty === snapshot.dirty &&
          existing.stage === snapshot.stage &&
          existing.intent === snapshot.intent &&
          existing.intentSource === snapshot.intentSource &&
          (existing.intentEditedFromChat ?? false) === (snapshot.intentEditedFromChat ?? false)
        ) {
          return prev;
        }
        const next = new Map(prev);
        next.set(projectKey, snapshot);
        return next;
      });
    },
    [projectKey],
  );

  const subViewRef = useRef<WorkflowView>(subView);
  subViewRef.current = subView;
  const currentProjectDirtyRef = useRef<boolean>(currentProjectSnapshot?.dirty === true);
  currentProjectDirtyRef.current = currentProjectSnapshot?.dirty === true;

  const navigateSubView = useCallback(
    (next: WorkflowView, options?: { readonly skipDirtyPrompt?: boolean }) => {
      if (next === subView) return;
      if (
        subView === "drafts" &&
        !options?.skipDirtyPrompt &&
        currentProjectSnapshot?.dirty === true
      ) {
        setPendingSubViewChange(next);
        return;
      }
      pushWorkflowTabHistory(next);
      setSubView(next);
    },
    [currentProjectSnapshot?.dirty, subView],
  );

  // R2-V1-AUI-0940 + R2-V1-AUI-0941 : écouter popstate pour restaurer la sous-vue au Retour navigateur
  // tout en protégeant un brouillon modifié par confirmation explicite.
  useEffect(() => {
    if (typeof window === "undefined") return;
    const onPopState = () => {
      const fromLocation = parseWorkflowViewFromLocation() ?? "runs";
      if (
        subViewRef.current === "drafts" &&
        currentProjectDirtyRef.current &&
        fromLocation !== "drafts"
      ) {
        try {
          const restoredPath = resolveWorkflowPathname(window.location.pathname, "drafts");
          const params = new URLSearchParams(window.location.search);
          params.set("tab", "drafts");
          const search = params.toString();
          window.history.replaceState(
            window.history.state,
            "",
            `${restoredPath}${search ? `?${search}` : ""}`,
          );
        } catch {
          // Ignore les environnements sans History API
        }
        setPendingSubViewChange(fromLocation);
        return;
      }
      setSubView(fromLocation);
    };
    window.addEventListener("popstate", onPopState);
    return () => {
      window.removeEventListener("popstate", onPopState);
    };
  }, []);

  // AUI-0943 : lier toute intention venue du chat à son projet d’origine et l’acquitter après consommation.
  const intentKey = initialIntent?.trim() ? `${String(intentRequest ?? 0)}:${initialIntent}` : null;
  const [boundIntent, setBoundIntent] = useState<{
    readonly key: string;
    readonly originProjectId: string | null;
  } | null>(() => (intentKey ? { key: intentKey, originProjectId: selectedProjectId } : null));
  const [consumedIntentKeys, setConsumedIntentKeys] = useState<ReadonlySet<string>>(
    () => new Set(),
  );

  useEffect(() => {
    if (!intentKey) return;
    setBoundIntent((prev) =>
      prev?.key === intentKey ? prev : { key: intentKey, originProjectId: selectedProjectId },
    );
  }, [intentKey, selectedProjectId]);

  const handleIntentConsumed = useCallback((consumedKey: string) => {
    setConsumedIntentKeys((prev) => {
      if (prev.has(consumedKey)) return prev;
      const next = new Set(prev);
      next.add(consumedKey);
      return next;
    });
  }, []);

  const forwardIntentToDrafts = Boolean(
    intentKey &&
    !consumedIntentKeys.has(intentKey) &&
    boundIntent?.key === intentKey &&
    (boundIntent.originProjectId === null || boundIntent.originProjectId === selectedProjectId),
  );

  // AUI-0885, AUI-0886 & AUI-4496 : suivi des brouillons créés (y compris après changement de projet cible ou fermeture de modale).
  const [createdDraft, setCreatedDraft] = useState<{
    id: string;
    source: string;
    projectId: string;
    nonce: number;
    forceReplace?: boolean;
  } | null>(null);
  const [backgroundSubmissions, setBackgroundSubmissions] = useState<
    readonly TrackedWizardSubmission[]
  >([]);

  const handleCreatedDraftConsumed = useCallback((nonce: number) => {
    setCreatedDraft((prev) => (prev?.nonce === nonce ? null : prev));
  }, []);

  const handleRestoredSnapshotConsumed = useCallback((nonce: number) => {
    setRestoredSnapshot((prev) => (prev?.nonce === nonce ? null : prev));
  }, []);

  const applyOpenCreatedDraft = useCallback(
    (
      id: string,
      source: string,
      targetProjectId: string,
      options?: {
        readonly forceReplace?: boolean;
        readonly preservePrevious?: LocalDraftSnapshot | null;
      },
    ) => {
      if (options?.preservePrevious) {
        const prevSnapshot = options.preservePrevious;
        setPreservedLocalDrafts((prev) => {
          const next = new Map(prev);
          next.set(targetProjectId, prevSnapshot);
          return next;
        });
      }
      setCreatedDraft({
        id,
        source,
        projectId: targetProjectId,
        nonce: Date.now(),
        ...(options?.forceReplace ? { forceReplace: true } : {}),
      });
      if (targetProjectId !== selectedProjectId) {
        setPreferredProjectId(targetProjectId);
        setSelectedProjectId(targetProjectId);
      }
      pushWorkflowTabHistory("drafts");
      setSubView("drafts");
      setAttempt((n) => n + 1);
      onMutation?.();
    },
    [onMutation, selectedProjectId, setSelectedProjectId],
  );

  const openCreatedDraftInTargetProject = useCallback(
    (id: string, source: string, targetProjectId: string, draftName?: string) => {
      const existingSnapshot = draftSnapshotsByProject.get(targetProjectId) ?? null;
      if (existingSnapshot?.dirty === true && existingSnapshot.draftId !== id) {
        setPendingOpenCreatedDraft({
          id,
          name: draftName ?? "Nouveau brouillon",
          source,
          projectId: targetProjectId,
        });
        return;
      }
      applyOpenCreatedDraft(id, source, targetProjectId);
    },
    [applyOpenCreatedDraft, draftSnapshotsByProject],
  );

  const handleWizardSubmissionEvent = useCallback(
    (event: WizardSubmissionEvent) => {
      setBackgroundSubmissions((prev) => {
        const without = prev.filter((item) => item.draftId !== event.draftId);
        if (event.kind === "pending") {
          return [...without, event];
        }
        if (event.kind === "created") {
          if (!event.closedDuringRequest && !event.validationWarning) {
            return without;
          }
          return [
            ...without,
            {
              kind: "created",
              draftId: event.draftId,
              name: event.name,
              source: event.source,
              projectId: event.projectId,
              ...(event.validationWarning !== undefined
                ? { validationWarning: event.validationWarning }
                : {}),
            },
          ];
        }
        if (!event.closedDuringRequest && !event.uncertain) {
          return without;
        }
        return [
          ...without,
          {
            kind: "failed",
            draftId: event.draftId,
            name: event.name,
            projectId: event.projectId,
            message: event.message,
            uncertain: event.uncertain,
          },
        ];
      });
      if (event.kind === "created" && event.closedDuringRequest) {
        setAttempt((n) => n + 1);
        onMutation?.();
      }
    },
    [onMutation],
  );

  const handledWizardReq = useRef<number | undefined>(undefined);
  useEffect(() => {
    if (intentRequest) {
      pushWorkflowTabHistory("drafts");
      setSubView("drafts");
    }
  }, [intentRequest]);
  useEffect(() => {
    if (
      wizardRequest !== undefined &&
      wizardRequest > 0 &&
      wizardRequest !== handledWizardReq.current
    ) {
      handledWizardReq.current = wizardRequest;
      if (readOnlySession) {
        setReadOnlyWizardNotice(true);
        return;
      }
      setWizardOpen(true);
    }
  }, [readOnlySession, wizardRequest]);

  useEffect(() => {
    if (!navigationTarget) return;
    if (navigationTarget.projectId !== null && navigationTarget.projectId !== selectedProjectId) {
      return;
    }
    if (consumedNavigationNonceRef.current === navigationTarget.nonce) return;
    consumedNavigationNonceRef.current = navigationTarget.nonce;
    if (navigationTarget.kind === "run") navigateSubView("runs", { skipDirtyPrompt: true });
    if (navigationTarget.kind === "workflow") navigateSubView("drafts", { skipDirtyPrompt: true });
  }, [navigationTarget, navigateSubView, selectedProjectId]);

  const describe = () => {
    navigateSubView("drafts");
  };
  const templates = () => {
    navigateSubView("automations");
  };
  const runs = () => {
    navigateSubView("runs");
  };

  const visibleBackgroundSubmissions = wizardOpen
    ? backgroundSubmissions.filter((item) => item.kind !== "pending")
    : backgroundSubmissions;

  return (
    <section className="space-stack workflow-space" aria-labelledby={headingId}>
      {subView === "runs" ? (
        <div className="workflow-space-intro">
          <div className="panel-header">
            <div>
              <h2 id={headingId} className="panel-title">
                Workflows
              </h2>
              <p>Créez une procédure réutilisable ou suivez son exécution.</p>
            </div>
            <Button
              className="control-button control-button-primary"
              data-testid="workflow-wizard-open"
              isDisabled={readOnlySession}
              onPress={() => {
                if (!readOnlySession) setWizardOpen(true);
              }}
            >
              <Sparkles size={15} strokeWidth={1.85} aria-hidden="true" />
              <span>Créer un workflow à partir d’un modèle</span>
            </Button>
          </div>
          {!readOnlySession ? (
            <details
              className="ovpt-disclosure workflow-start-disclosure"
              data-testid="workflow-start-choices-disclosure"
              open={startChoicesOpen}
              onToggle={(event) => {
                setStartChoicesOpen(event.currentTarget.open);
              }}
            >
              <summary>Démarrer un nouveau workflow ou une automatisation</summary>
              <WorkflowStartChoices
                activeMode="neutral"
                onIntent={describe}
                onTemplate={templates}
              />
            </details>
          ) : null}
        </div>
      ) : (
        <div className="panel-header">
          <div>
            <h2 id={headingId} className="panel-title">
              {subView === "drafts"
                ? "Workflows · Brouillons & Validation"
                : subView === "automations"
                  ? "Workflows · Automatisations"
                  : "Workflows · Journal"}
            </h2>
          </div>
          <Button
            className="control-button control-button-primary"
            data-testid="workflow-wizard-open"
            isDisabled={readOnlySession}
            onPress={() => {
              if (!readOnlySession) setWizardOpen(true);
            }}
          >
            <Sparkles size={15} strokeWidth={1.85} aria-hidden="true" />
            <span>Créer un workflow à partir d’un modèle</span>
          </Button>
        </div>
      )}

      {readOnlyWizardNotice ? (
        <p
          className="space-warning-box"
          role="status"
          data-testid="workflow-wizard-readonly-notice"
        >
          La création guidée de workflow est indisponible en session lecture seule.
        </p>
      ) : null}

      {/* AUI-0886 : suivi persistant hors modale des enregistrements fermés en cours de vol */}
      {visibleBackgroundSubmissions.length > 0 ? (
        <div
          className="space-receipt-card space-stack"
          role="status"
          data-testid="wizard-submission-tracker"
        >
          {visibleBackgroundSubmissions.map((entry) => (
            <div key={entry.draftId} className="space-actions">
              {entry.kind === "pending" ? (
                <span>
                  {entry.phase === "validate"
                    ? `Vérification du brouillon « ${entry.name} » en cours en arrière-plan…`
                    : `Enregistrement du brouillon « ${entry.name} » en cours en arrière-plan…`}
                </span>
              ) : entry.kind === "created" ? (
                <>
                  <span>
                    Brouillon « {entry.name} » enregistré.
                    {entry.validationWarning ? ` ${entry.validationWarning}` : ""}
                  </span>
                  <Button
                    className="control-button control-button-primary"
                    onPress={() => {
                      const existingSnapshot = draftSnapshotsByProject.get(entry.projectId) ?? null;
                      const willConfirm =
                        existingSnapshot?.dirty === true &&
                        existingSnapshot.draftId !== entry.draftId;
                      if (!willConfirm) {
                        setBackgroundSubmissions((prev) =>
                          prev.filter((item) => item.draftId !== entry.draftId),
                        );
                      }
                      openCreatedDraftInTargetProject(
                        entry.draftId,
                        entry.source,
                        entry.projectId,
                        entry.name,
                      );
                    }}
                  >
                    Ouvrir le brouillon
                  </Button>
                  <Button
                    className="control-button"
                    onPress={() => {
                      setBackgroundSubmissions((prev) =>
                        prev.filter((item) => item.draftId !== entry.draftId),
                      );
                    }}
                  >
                    Fermer
                  </Button>
                </>
              ) : (
                <>
                  <span>
                    {entry.uncertain
                      ? `Issue incertaine pour « ${entry.name} » (${entry.message}). Vérifiez vos brouillons avant de recréer.`
                      : `Échec de l’enregistrement de « ${entry.name} » : ${entry.message}`}
                  </span>
                  <Button
                    className="control-button"
                    onPress={() => {
                      if (entry.projectId && entry.projectId !== selectedProjectId) {
                        setPreferredProjectId(entry.projectId);
                        setSelectedProjectId(entry.projectId);
                      }
                      setAttempt((n) => n + 1);
                      setDraftsRefreshSignal((n) => n + 1);
                      navigateSubView("drafts");
                    }}
                  >
                    Actualiser les brouillons
                  </Button>
                  <Button
                    className="control-button"
                    onPress={() => {
                      setBackgroundSubmissions((prev) =>
                        prev.filter((item) => item.draftId !== entry.draftId),
                      );
                    }}
                  >
                    Fermer
                  </Button>
                </>
              )}
            </div>
          ))}
        </div>
      ) : null}

      {createdDraft && createdDraft.projectId !== selectedProjectId ? (
        <div className="space-warning-box space-actions" role="status">
          <span>
            Le brouillon créé appartient au projet cible sélectionné. Bascule vers ce projet en
            cours…
          </span>
          <Button
            className="control-button"
            onPress={() => {
              setPreferredProjectId(createdDraft.projectId);
              setSelectedProjectId(createdDraft.projectId);
            }}
          >
            Basculer vers le projet cible
          </Button>
        </div>
      ) : null}

      <WorkflowCreationWizard
        isOpen={wizardOpen && !readOnlySession}
        onClose={() => {
          setWizardOpen(false);
        }}
        transport={transport}
        initialProjectId={selectedProjectId}
        onCreated={(id, source, targetProjectId) => {
          openCreatedDraftInTargetProject(id, source, targetProjectId);
        }}
        onSubmissionStateChange={handleWizardSubmissionEvent}
      />

      <div className="workflow-space-nav">
        <SpaceSubNav
          label="Sous-vues de Workflows"
          activeId={subView}
          onChange={(id) => {
            if (id === "runs" || id === "drafts" || id === "automations" || id === "timeline") {
              navigateSubView(id);
            }
          }}
          items={[
            { id: "runs", label: "Exécutions" },
            { id: "drafts", label: "Brouillons & Validation" },
            { id: "automations", label: "Automatisations" },
            { id: "timeline", label: "Journal" },
          ]}
        />
      </div>

      {/* AUI-0941 : avertissement et conservation en mémoire au changement d’onglet si brouillon modifié */}
      <InlineConfirmDialog
        open={pendingSubViewChange !== null}
        title="Modifications locales non enregistrées"
        description="Votre brouillon contient des modifications non enregistrées. En changeant d’onglet, vos modifications seront conservées en mémoire pour votre retour sur Brouillons."
        confirmLabel="Changer d’onglet (conserver en mémoire)"
        cancelLabel="Rester sur le brouillon"
        tone="warning"
        testId="workflow-subview-leave-confirm"
        onConfirm={() => {
          const target = pendingSubViewChange;
          setPendingSubViewChange(null);
          if (target) {
            pushWorkflowTabHistory(target);
            setSubView(target);
          }
        }}
        onCancel={() => {
          setPendingSubViewChange(null);
        }}
      />

      {subView === "drafts" && currentPreservedDraft ? (
        <div
          className="space-warning-box space-actions"
          role="status"
          data-testid="workflow-preserved-local-draft-banner"
        >
          <span>
            Votre brouillon local précédent (« {currentPreservedDraft.workflowId} ») reste conservé
            en mémoire.
          </span>
          <Button
            className="control-button"
            onPress={() => {
              const snapshotToRestore = currentPreservedDraft;
              setPreservedLocalDrafts((prev) => {
                const next = new Map(prev);
                next.delete(projectKey);
                return next;
              });
              setDraftSnapshotsByProject((prev) => {
                const next = new Map(prev);
                next.set(projectKey, snapshotToRestore);
                return next;
              });
              setRestoredSnapshot({
                projectId: projectKey,
                snapshot: snapshotToRestore,
                nonce: Date.now(),
              });
            }}
          >
            Revenir au brouillon local précédent
          </Button>
          <Button
            className="control-button"
            onPress={() => {
              setPreservedLocalDrafts((prev) => {
                const next = new Map(prev);
                next.delete(projectKey);
                return next;
              });
            }}
          >
            Fermer
          </Button>
        </div>
      ) : null}

      {/* AUI-4496 : confirmer avant d’ouvrir un brouillon créé par l’assistant si un brouillon local est modifié */}
      <InlineConfirmDialog
        open={pendingOpenCreatedDraft !== null}
        title="Un brouillon local contient des modifications non enregistrées"
        description={
          pendingOpenCreatedDraft
            ? `Ouvrir « ${pendingOpenCreatedDraft.name} » remplacera l’éditeur courant. Vos modifications locales actuelles seront conservées en mémoire pour vous permettre d’y revenir.`
            : ""
        }
        confirmLabel="Ouvrir le nouveau brouillon (conserver l’ancien en mémoire)"
        cancelLabel="Rester sur mon brouillon modifié"
        tone="warning"
        testId="workflow-created-draft-replace-confirm"
        onConfirm={() => {
          const next = pendingOpenCreatedDraft;
          setPendingOpenCreatedDraft(null);
          if (!next) return;
          const existingSnapshot = draftSnapshotsByProject.get(next.projectId) ?? null;
          setBackgroundSubmissions((prev) => prev.filter((item) => item.draftId !== next.id));
          applyOpenCreatedDraft(next.id, next.source, next.projectId, {
            forceReplace: true,
            preservePrevious: existingSnapshot,
          });
        }}
        onCancel={() => {
          const deferred = pendingOpenCreatedDraft;
          setPendingOpenCreatedDraft(null);
          if (!deferred) return;
          setBackgroundSubmissions((prev) => {
            if (prev.some((item) => item.draftId === deferred.id)) return prev;
            return [
              ...prev,
              {
                kind: "created",
                draftId: deferred.id,
                name: deferred.name,
                source: deferred.source,
                projectId: deferred.projectId,
              },
            ];
          });
        }}
      />

      {subView === "runs" ? (
        <WorkflowRunPanel
          transport={transport}
          daemonReady={daemonReady}
          onMutation={onMutation}
          onPublishWorkflow={describe}
          {...(!readOnlySession
            ? {
                onCreateWorkflow: () => {
                  setWizardOpen(true);
                },
              }
            : {})}
          {...(onOpenMissions ? { onOpenMissions } : {})}
        />
      ) : null}
      {subView === "drafts" ? (
        <WorkflowDraftsSection
          {...(forwardIntentToDrafts && initialIntent !== undefined ? { initialIntent } : {})}
          {...(forwardIntentToDrafts && intentRequest !== undefined ? { intentRequest } : {})}
          {...(forwardIntentToDrafts && sourceRef !== undefined ? { sourceRef } : {})}
          onIntentConsumed={handleIntentConsumed}
          initialSnapshot={currentProjectSnapshot}
          onLocalSnapshotChange={handleLocalSnapshotChange}
          refreshSignal={draftsRefreshSignal}
          {...(restoredSnapshot && restoredSnapshot.projectId === projectKey
            ? {
                restoredSnapshot: {
                  snapshot: restoredSnapshot.snapshot,
                  nonce: restoredSnapshot.nonce,
                },
                onRestoredSnapshotConsumed: handleRestoredSnapshotConsumed,
              }
            : {})}
          {...(createdDraft && createdDraft.projectId === selectedProjectId
            ? { createdDraft, onCreatedDraftConsumed: handleCreatedDraftConsumed }
            : {})}
          key={selectedProjectId ?? "none"}
          transport={transport}
          projectId={selectedProjectId}
          onNavigateRuns={runs}
          {...(onMutation ? { onMutation } : {})}
        />
      ) : null}
      {subView === "automations" ? (
        <SpaceErrorBoundary spaceLabel="les automatisations" resetKey={selectedProjectId ?? "none"}>
          <Suspense fallback={<Skeleton variant="space" label="Chargement des automatisations…" />}>
            <AutomationsSpace
              key={selectedProjectId ?? "none"}
              transport={transport}
              projectId={selectedProjectId}
              onDescribeWorkflow={describe}
              onApplied={(receipt) => {
                setAttempt((n) => n + 1);
                onApplied?.(receipt);
              }}
              onNavigateWorkflows={runs}
            />
          </Suspense>
        </SpaceErrorBoundary>
      ) : null}
      {subView === "timeline" ? (
        <TimelinePanel
          key={selectedProjectId ?? "none"}
          transport={transport}
          demoMode={demoMode}
          enabled={daemonReady}
          connectionStatus={connectionStatus}
          projectId={selectedProjectId}
          compact
          totalEvents={totalEvents}
          laggingCount={laggingCount}
          selectedEventId={selectedEventId}
          onSelectEvent={(item) => {
            onSelectEvent?.(item);
          }}
          refreshSignal={attempt}
        />
      ) : null}
    </section>
  );
}
