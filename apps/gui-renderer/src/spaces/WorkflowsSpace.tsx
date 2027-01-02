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
import { useI18n } from "../i18n";
import { UiDisclosure, UiDisclosureSummary } from "../components/ui/UiDisclosure";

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
  const { t } = useI18n();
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
  const [pendingRestorePreservedDraft, setPendingRestorePreservedDraft] = useState<{
    readonly projectKey: string;
    readonly snapshot: LocalDraftSnapshot;
  } | null>(null);
  const projectKey = selectedProjectId ?? "__none__";
  const currentProjectSnapshot = draftSnapshotsByProject.get(projectKey) ?? null;
  const currentPreservedDraft = preservedLocalDrafts.get(projectKey) ?? null;
  const lastDraftsUrlRef = useRef<string | null>(
    typeof window !== "undefined" && parseWorkflowViewFromLocation() === "drafts"
      ? `${window.location.pathname}${window.location.search}`
      : null,
  );
  const pendingPopRestoreUrlRef = useRef<string | null>(null);

  const captureDraftsUrl = useCallback(() => {
    if (typeof window === "undefined") return;
    if (parseWorkflowViewFromLocation() === "drafts") {
      lastDraftsUrlRef.current = `${window.location.pathname}${window.location.search}`;
    }
  }, []);

  const handleLocalSnapshotChange = useCallback(
    (snapshot: LocalDraftSnapshot) => {
      captureDraftsUrl();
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
    [captureDraftsUrl, projectKey],
  );

  const subViewRef = useRef<WorkflowView>(subView);
  subViewRef.current = subView;
  const currentProjectDirtyRef = useRef<boolean>(currentProjectSnapshot?.dirty === true);
  currentProjectDirtyRef.current = currentProjectSnapshot?.dirty === true;
  const currentDraftStageRef = useRef<LocalDraftSnapshot["stage"] | null>(
    currentProjectSnapshot?.stage ?? null,
  );
  currentDraftStageRef.current = currentProjectSnapshot?.stage ?? null;

  useEffect(() => {
    if (subView === "drafts" && pendingSubViewChange === null) {
      captureDraftsUrl();
    }
  }, [captureDraftsUrl, currentProjectSnapshot, pendingSubViewChange, subView]);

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
          let restoredUrl = lastDraftsUrlRef.current;
          if (!restoredUrl) {
            const restoredPath = resolveWorkflowPathname(window.location.pathname, "drafts");
            const params = new URLSearchParams(window.location.search);
            params.set("tab", "drafts");
            if (currentDraftStageRef.current && currentDraftStageRef.current !== "goal") {
              params.set("draftStage", currentDraftStageRef.current);
            }
            const search = params.toString();
            restoredUrl = `${restoredPath}${search ? `?${search}` : ""}`;
          }
          pendingPopRestoreUrlRef.current = restoredUrl;
          window.history.replaceState(window.history.state, "", restoredUrl);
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

  const applyRestorePreservedDraft = useCallback(
    (
      targetProjectKey: string,
      snapshotToRestore: LocalDraftSnapshot,
      preserveCurrent?: LocalDraftSnapshot | null,
    ) => {
      setPreservedLocalDrafts((prev) => {
        const next = new Map(prev);
        if (preserveCurrent) {
          next.set(targetProjectKey, preserveCurrent);
        } else {
          next.delete(targetProjectKey);
        }
        return next;
      });
      setDraftSnapshotsByProject((prev) => {
        const next = new Map(prev);
        next.set(targetProjectKey, snapshotToRestore);
        return next;
      });
      setRestoredSnapshot({
        projectId: targetProjectKey,
        snapshot: snapshotToRestore,
        nonce: Date.now(),
      });
    },
    [],
  );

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
          name: draftName ?? t("ui.spaces.SkillDraftEditor.nouveau_brouillon_e5cde1"),
          source,
          projectId: targetProjectId,
        });
        return;
      }
      applyOpenCreatedDraft(id, source, targetProjectId);
    },
    [applyOpenCreatedDraft, draftSnapshotsByProject, t],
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
              <h1 id={headingId} className="panel-title">
                Workflows
              </h1>
              <p>{t("ui.spaces.WorkflowsSpace.creez_une_procedure_reutilis_f38040")}</p>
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
              <span>
                {t(
                  "ui.components.wizards.WorkflowCreationWizard.creer_un_workflow_a_partir_d_618a48",
                )}
              </span>
            </Button>
          </div>
          {!readOnlySession ? (
            <UiDisclosure
              className="ovpt-disclosure workflow-start-disclosure"
              data-testid="workflow-start-choices-disclosure"
              open={startChoicesOpen}
              onToggle={(event) => {
                setStartChoicesOpen(event.currentTarget.open);
              }}
            >
              <UiDisclosureSummary data-testid="workflows-disclosure-demarrer-un-nouveau-workflow">
                {t("ui.spaces.WorkflowsSpace.demarrer_un_nouveau_workflow_e59a0a")}
              </UiDisclosureSummary>
              <WorkflowStartChoices
                activeMode="neutral"
                onIntent={describe}
                onTemplate={templates}
              />
            </UiDisclosure>
          ) : null}
        </div>
      ) : (
        <div className="panel-header">
          <div>
            <h1 id={headingId} className="panel-title">
              {subView === "drafts"
                ? t("ui.spaces.WorkflowsSpace.workflows_brouillons_validat_740fd2")
                : subView === "automations"
                  ? t("ui.spaces.WorkflowsSpace.workflows_automatisations_03cd5c")
                  : t("ui.spaces.WorkflowsSpace.workflows_journal_5e373a")}
            </h1>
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
            <span>
              {t(
                "ui.components.wizards.WorkflowCreationWizard.creer_un_workflow_a_partir_d_618a48",
              )}
            </span>
          </Button>
        </div>
      )}

      {readOnlyWizardNotice ? (
        <p
          className="space-warning-box"
          role="status"
          data-testid="workflow-wizard-readonly-notice"
        >
          {t("ui.spaces.WorkflowsSpace.la_creation_guidee_de_workfl_00b317")}{" "}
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
                    ? t("ui.spaces.WorkflowsSpace.verification_du_brouillon_p0_1c54fd", {
                        p0: entry.name,
                      })
                    : t("ui.spaces.WorkflowsSpace.enregistrement_du_brouillon__464cc2", {
                        p0: entry.name,
                      })}
                </span>
              ) : entry.kind === "created" ? (
                <>
                  <span>
                    {t("ui.spaces.WorkflowsSpace.brouillon_d16e6c")} {entry.name}{" "}
                    {t("ui.spaces.WorkflowsSpace.enregistre_2926e8")}{" "}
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
                    data-testid="workflows-btn-ouvrir-le-brouillon"
                  >
                    {t("ui.spaces.WorkflowsSpace.ouvrir_le_brouillon_12c0a3")}{" "}
                  </Button>
                  <Button
                    className="control-button"
                    onPress={() => {
                      setBackgroundSubmissions((prev) =>
                        prev.filter((item) => item.draftId !== entry.draftId),
                      );
                    }}
                    data-testid="workflows-btn-close"
                  >
                    {t("shell.close")}{" "}
                  </Button>
                </>
              ) : (
                <>
                  <span>
                    {entry.uncertain
                      ? t("ui.spaces.WorkflowsSpace.issue_incertaine_pour_p0_p1__8dc342", {
                          p0: entry.name,
                          p1: entry.message,
                        })
                      : t("ui.spaces.WorkflowsSpace.echec_de_l_enregistrement_de_acedfc", {
                          p0: entry.name,
                          p1: entry.message,
                        })}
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
                    data-testid="workflows-btn-actualiser-les-brouillons"
                  >
                    {t("ui.spaces.WorkflowsSpace.actualiser_les_brouillons_c7091c")}{" "}
                  </Button>
                  <Button
                    className="control-button"
                    onPress={() => {
                      setBackgroundSubmissions((prev) =>
                        prev.filter((item) => item.draftId !== entry.draftId),
                      );
                    }}
                    data-testid="workflows-btn-close-2"
                  >
                    {t("shell.close")}{" "}
                  </Button>
                </>
              )}
            </div>
          ))}
        </div>
      ) : null}

      {createdDraft && createdDraft.projectId !== selectedProjectId ? (
        <div
          className="space-warning-box space-actions"
          role="status"
          data-testid="workflows-alert-item-l687"
        >
          <span>{t("ui.spaces.WorkflowsSpace.le_brouillon_cree_appartient_a2410b")} </span>
          <Button
            className="control-button"
            onPress={() => {
              setPreferredProjectId(createdDraft.projectId);
              setSelectedProjectId(createdDraft.projectId);
            }}
            data-testid="workflows-btn-basculer-vers-le-projet-cibl"
          >
            {t("ui.spaces.WorkflowsSpace.basculer_vers_le_projet_cibl_908251")}{" "}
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
          testId="workflows-subnav-views"
          label={t("ui.spaces.WorkflowsSpace.sous_vues_de_workflows_525c5b")}
          activeId={subView === "automations" ? "drafts" : subView}
          onChange={(id) => {
            if (id === "runs" || id === "drafts" || id === "timeline") {
              navigateSubView(id);
            }
          }}
          items={[
            { id: "runs", label: t("m321.workflows.tabRuns") },
            { id: "drafts", label: t("m321.workflows.tabBuild") },
            { id: "timeline", label: t("m321.workflows.tabTimeline") },
          ]}
        />
        {subView === "drafts" || subView === "automations" ? (
          <div
            className="space-actions space-mt-2"
            role="group"
            aria-label={t("m321.workflows.buildModeAria")}
            data-testid="workflow-unified-mode-switch"
          >
            <Button
              className={
                subView === "drafts" ? "control-button control-button-primary" : "control-button"
              }
              data-testid="workflow-mode-drafts"
              aria-pressed={subView === "drafts"}
              onPress={() => {
                navigateSubView("drafts");
              }}
            >
              {t("m321.workflows.modeDrafts")}
            </Button>
            <Button
              className={
                subView === "automations"
                  ? "control-button control-button-primary"
                  : "control-button"
              }
              data-testid="workflow-mode-automations"
              aria-pressed={subView === "automations"}
              onPress={() => {
                navigateSubView("automations");
              }}
            >
              {t("m321.workflows.modeAutomations")}
            </Button>
          </div>
        ) : null}
      </div>

      {/* AUI-0941 : avertissement et conservation en mémoire au changement d’onglet si brouillon modifié */}
      <InlineConfirmDialog
        open={pendingSubViewChange !== null}
        title={t("ui.spaces.AutomationsSpace.modifications_locales_non_en_160147")}
        description={t("ui.spaces.WorkflowsSpace.votre_brouillon_contient_des_9a3bf5")}
        confirmLabel={t("ui.spaces.WorkflowsSpace.changer_d_onglet_conserver_e_746e2b")}
        cancelLabel={t("ui.spaces.WorkflowsSpace.rester_sur_le_brouillon_c00671")}
        tone="warning"
        testId="workflow-subview-leave-confirm"
        onConfirm={() => {
          const target = pendingSubViewChange;
          pendingPopRestoreUrlRef.current = null;
          setPendingSubViewChange(null);
          if (target) {
            pushWorkflowTabHistory(target);
            setSubView(target);
          }
        }}
        onCancel={() => {
          const restoredUrl = pendingPopRestoreUrlRef.current;
          pendingPopRestoreUrlRef.current = null;
          if (restoredUrl && typeof window !== "undefined") {
            try {
              window.history.replaceState(window.history.state, "", restoredUrl);
            } catch {
              // Ignore les environnements sans History API
            }
          }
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
            {t("ui.spaces.WorkflowsSpace.votre_brouillon_local_preced_0a5d93")}{" "}
            {currentPreservedDraft.workflowId}{" "}
            {t("ui.spaces.WorkflowsSpace.reste_conserve_en_memoire_7aa702")}{" "}
          </span>
          <Button
            className="control-button"
            onPress={() => {
              const snapshotToRestore = currentPreservedDraft;
              if (currentProjectSnapshot?.dirty === true) {
                setPendingRestorePreservedDraft({
                  projectKey,
                  snapshot: snapshotToRestore,
                });
                return;
              }
              applyRestorePreservedDraft(projectKey, snapshotToRestore);
            }}
            data-testid="workflows-btn-revenir-au-brouillon-local-p"
          >
            {t("ui.spaces.WorkflowsSpace.revenir_au_brouillon_local_p_91c053")}{" "}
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
            data-testid="workflows-btn-close-3"
          >
            {t("shell.close")}{" "}
          </Button>
        </div>
      ) : null}

      <InlineConfirmDialog
        open={pendingRestorePreservedDraft !== null}
        title={t("ui.spaces.WorkflowsSpace.un_brouillon_local_contient__dd207e")}
        description={
          pendingRestorePreservedDraft
            ? t("ui.spaces.WorkflowsSpace.ouvrir_p0_remplacera_l_edite_6b8231", {
                p0: pendingRestorePreservedDraft.snapshot.workflowId,
              })
            : ""
        }
        confirmLabel={t("ui.spaces.WorkflowsSpace.revenir_au_brouillon_local_p_91c053")}
        cancelLabel={t("ui.spaces.WorkflowsSpace.rester_sur_mon_brouillon_mod_d93123")}
        tone="warning"
        testId="workflow-restore-preserved-draft-confirm"
        onConfirm={() => {
          const pending = pendingRestorePreservedDraft;
          setPendingRestorePreservedDraft(null);
          if (!pending) return;
          const currentEdited = draftSnapshotsByProject.get(pending.projectKey) ?? null;
          applyRestorePreservedDraft(
            pending.projectKey,
            pending.snapshot,
            currentEdited?.dirty === true ? currentEdited : null,
          );
        }}
        onCancel={() => {
          setPendingRestorePreservedDraft(null);
        }}
      />

      {/* AUI-4496 : confirmer avant d’ouvrir un brouillon créé par l’assistant si un brouillon local est modifié */}
      <InlineConfirmDialog
        open={pendingOpenCreatedDraft !== null}
        title={t("ui.spaces.WorkflowsSpace.un_brouillon_local_contient__dd207e")}
        description={
          pendingOpenCreatedDraft
            ? t("ui.spaces.WorkflowsSpace.ouvrir_p0_remplacera_l_edite_6b8231", {
                p0: pendingOpenCreatedDraft.name,
              })
            : ""
        }
        confirmLabel={t("ui.spaces.WorkflowsSpace.ouvrir_le_nouveau_brouillon__00038c")}
        cancelLabel={t("ui.spaces.WorkflowsSpace.rester_sur_mon_brouillon_mod_d93123")}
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
        <SpaceErrorBoundary
          spaceLabel={t("ui.spaces.WorkflowsSpace.les_automatisations_12a195")}
          resetKey={selectedProjectId ?? "none"}
        >
          <Suspense
            fallback={
              <Skeleton
                variant="space"
                label={t("ui.spaces.WorkflowsSpace.chargement_des_automatisatio_3c8827")}
              />
            }
          >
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
