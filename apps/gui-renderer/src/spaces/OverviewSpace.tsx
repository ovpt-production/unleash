// SPDX-License-Identifier: Apache-2.0

import { Suspense, useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { Button } from "react-aria-components";
import { useI18n } from "../i18n";
import { HierarchyPanel } from "../components/HierarchyPanel";
import { Icon } from "../components/Icons";
import { ShellIcon } from "../components/ShellIcon";
import { Skeleton } from "../components/Skeleton";
import { SpaceErrorBoundary } from "../components/SpaceErrorBoundary";
import { CapacityGaugeChart } from "../components/charts/CapacityGaugeChart";
import { OverviewActivityChart } from "../components/charts/OverviewActivityChart";
import type { GuidedResumeTarget } from "../components/workflows/guidedSetupViews";
import { navigationTargetFromEvent, type NavigationTarget } from "../ipc/navigationTarget";
import { isWorkspaceScopedMultiTenant, useRuntimeContext } from "../ipc/runtimeContext";
import { decodeDaemonOverview, type DaemonOverviewProjection } from "../ipc/connectedProjections";
import {
  isProfileDetailQualified,
  profileDetail,
  profilePage,
  type ProviderProfileRow,
} from "../ipc/providerProfileViews";
import type {
  AgentNode,
  GuiQueryInput,
  SpaceId,
  TimelineEventItem,
  TransportAdapter,
} from "../ipc/types";
import { type Reading, useIpcRead } from "../ipc/useIpcRead";
import { AutomationsSpace } from "./lazySpaces";
import { OverviewProjectControls, type OverviewFocusRequest } from "./OverviewProjectControls";
import { OverviewResume } from "./OverviewResume";
import {
  OverviewActivity,
  OverviewSystemDetails,
  decodeDaemonStatusSummary,
  decodeOverviewAlerts,
  decodeOverviewRecovery,
  type DaemonStatusSummary,
} from "./OverviewSignals";
import {
  ParityOperationDrawer,
  asOptionalRecord,
  decodeRecordList,
  isConfinedEnterpriseSession,
  readOptionalString,
  readUrlSearchParam,
  syncUrlSearchParams,
  useProjectDirectory,
  useUrlSearchParamSync,
} from "./shared";
import "./orchestrationSpaces.css";

export { decodeDaemonStatusSummary } from "./OverviewSignals";
export type { DaemonStatusSummary } from "./OverviewSignals";

const GLOBAL_REQUEST: GuiQueryInput = { project_id: null, payload: {} };
const EMPTY_QUALIFIED_REFS: ReadonlySet<string> = new Set();

function isUsableProfile(profile: ProviderProfileRow): boolean {
  return profile.subjectStatus !== "revoked" && profile.subjectStatus !== "suspended";
}

function matchesEnterpriseModelProfile(profile: ProviderProfileRow, target: string): boolean {
  const normalized = target.trim().toLowerCase();
  if (!normalized) {
    return false;
  }
  return (
    profile.id.trim().toLowerCase() === normalized ||
    profile.model.trim().toLowerCase() === normalized ||
    profile.reference.trim().toLowerCase() === normalized
  );
}

// R2-V1-AUI-3103 : ne valider "Première action" que sur une exécution réellement terminée
// ou une conversation contenant au moins un message envoyé.
function decodeCompletedRunExists(value: unknown): boolean {
  return decodeRecordList(value, ["items", "runs"]).some((rec) => {
    const state = typeof rec.state === "string" ? rec.state.trim().toLowerCase() : "";
    return state === "succeeded" || state === "completed";
  });
}

function decodeActiveConversationExists(value: unknown): boolean {
  return decodeRecordList(value, ["items", "conversations"]).some((rec) => {
    const msgCount =
      typeof rec.message_count === "number"
        ? rec.message_count
        : typeof rec.messages_count === "number"
          ? rec.messages_count
          : typeof rec.turn_count === "number"
            ? rec.turn_count
            : typeof rec.turns_count === "number"
              ? rec.turns_count
              : null;
    if (msgCount !== null) {
      return msgCount > 0;
    }
    if (Array.isArray(rec.messages)) {
      return rec.messages.length > 0;
    }
    if (
      typeof rec.last_message_preview === "string" &&
      rec.last_message_preview.trim().length > 0
    ) {
      return true;
    }
    return Boolean(rec.last_message_at ?? rec.last_message_at_ms ?? rec.last_user_message_at);
  });
}

async function probeCompletedRunAcrossPages(
  transport: TransportAdapter,
  projectId: string,
  isCurrent: () => boolean,
): Promise<boolean> {
  let cursor: string | null = null;
  const seenCursors = new Set<string>();
  for (let page = 0; page < 10; page += 1) {
    if (!isCurrent()) return false;
    const response = await transport.executeQuery("ListRuns", {
      project_id: projectId,
      payload: cursor ? { page_size: 20, opaque_cursor: cursor } : { page_size: 20 },
    });
    if (!isCurrent()) return false;
    if (decodeCompletedRunExists(response.result)) {
      return true;
    }
    const rec = asOptionalRecord(response.result);
    const nextCursor = rec ? readOptionalString(rec, "next_cursor") : null;
    if (!nextCursor || seenCursors.has(nextCursor)) {
      return false;
    }
    seenCursors.add(nextCursor);
    cursor = nextCursor;
  }
  return false;
}

function pushGuidedSetupHistory(open: boolean, draftId: string | null): void {
  if (typeof window === "undefined") {
    return;
  }
  try {
    const params = new URLSearchParams(window.location.search);
    if (open) {
      params.set("guidedSetup", "1");
      if (draftId) {
        params.set("guidedDraft", draftId);
      } else {
        params.delete("guidedDraft");
      }
    } else {
      params.delete("guidedSetup");
      params.delete("guidedDraft");
    }
    const search = params.toString();
    window.history.pushState(
      window.history.state,
      "",
      `${window.location.pathname}${search ? `?${search}` : ""}`,
    );
  } catch {
    // Environnement sans History API
  }
}

export function OverviewSpace({
  transport,
  daemonStatus,
  overview,
  onNavigateSpace,
  onConfigureModel,
  onOpenApprovals,
  autoLoad = true,
  focusRequest = null,
  refreshSignal = 0,
  onRefresh,
  onMutation,
  demoAgents,
  onOpenTarget,
  onCreateAgent,
}: {
  transport: TransportAdapter;
  daemonStatus?: Reading<DaemonStatusSummary>;
  /** AUI-1071 : lecture GetOverview partagée avec le shell pour éviter un appel dupliqué au montage. */
  overview?: Reading<DaemonOverviewProjection>;
  onNavigateSpace: (spaceId: SpaceId | "chat") => void;
  onConfigureModel?: () => void;
  onOpenApprovals?: (approvalId?: string) => void;
  autoLoad?: boolean;
  focusRequest?: OverviewFocusRequest | null;
  refreshSignal?: number;
  onRefresh?: () => void;
  onMutation?: () => void;
  demoAgents?: readonly AgentNode[];
  onOpenTarget?: (target: NavigationTarget, event?: TimelineEventItem) => void;
  onCreateAgent?: (level?: AgentNode["level"]) => void;
}) {
  const { t } = useI18n();
  const headingId = useId();
  const runtime = useRuntimeContext();
  const readOnlySession = runtime.remoteSession?.read_only === true;
  const [attempt, setAttempt] = useState(0);
  const [loadedExplicitly, setLoadedExplicitly] = useState(false);

  // AUI-1072 : reprend la préparation guidée et le brouillon ciblé depuis l’URL.
  const [showGuidedSetup, setShowGuidedSetup] = useState(
    () => readUrlSearchParam("guidedSetup") === "1" || Boolean(readUrlSearchParam("guidedDraft")),
  );
  const [resumeDraftState, setResumeDraftState] = useState<{
    readonly projectId: string | null;
    readonly target: GuidedResumeTarget;
  } | null>(() => {
    const draftId = readUrlSearchParam("guidedDraft");
    return draftId
      ? {
          projectId: null,
          target: {
            draftId,
            name: "",
            templateVersionId: "",
            revision: 0,
            state: "draft",
            nonce: 1,
          },
        }
      : null;
  });

  const [showResolvedAlerts, setShowResolvedAlerts] = useState(false);
  const [alertPages, setAlertPages] = useState<{
    readonly scopeKey: string;
    readonly cursors: readonly string[];
  }>({ scopeKey: "", cursors: [] });

  const [internalFocusReq, setInternalFocusReq] = useState<OverviewFocusRequest | null>(null);
  const guidedHeadingRef = useRef<HTMLHeadingElement | null>(null);
  const resumeNonce = useRef(1);

  useEffect(() => {
    if (typeof window === "undefined") {
      return;
    }
    const onPopState = (): void => {
      const nextDraftId = readUrlSearchParam("guidedDraft");
      const nextOpen = readUrlSearchParam("guidedSetup") === "1" || Boolean(nextDraftId);
      setShowGuidedSetup(nextOpen);
      if (nextOpen && nextDraftId) {
        resumeNonce.current += 1;
        setResumeDraftState({
          projectId: null,
          target: {
            draftId: nextDraftId,
            name: "",
            templateVersionId: "",
            revision: 0,
            state: "draft",
            nonce: resumeNonce.current,
          },
        });
      } else if (!nextOpen) {
        setResumeDraftState(null);
      }
    };
    window.addEventListener("popstate", onPopState);
    return () => {
      window.removeEventListener("popstate", onPopState);
    };
  }, []);

  const effectiveAttempt = attempt + refreshSignal;
  const internalDaemonRead = useIpcRead(
    transport,
    "GetDaemonStatus",
    daemonStatus ? null : GLOBAL_REQUEST,
    decodeDaemonStatusSummary,
    effectiveAttempt,
  );
  const effectiveDaemon = daemonStatus ?? internalDaemonRead;
  const systemDetailsDaemon = useMemo<Reading<DaemonStatusSummary>>(() => {
    if (effectiveDaemon.state !== "error") {
      return effectiveDaemon;
    }
    const msg = effectiveDaemon.message ?? "";
    const code = effectiveDaemon.code ?? "";
    const isDecodeError = /mode du service absent|projection ipc illisible|illisible/i.test(msg);
    const isAlreadyUnavailable = /unavailable|indisponible|503|down/i.test(`${code} ${msg}`);
    const isLinkError =
      /déconnecté|disconnected|network|fetch|offline|timeout|econnrefused|unreachable|connexion/i.test(
        `${code} ${msg}`,
      );
    if (!isDecodeError && !isAlreadyUnavailable && !isLinkError) {
      return { ...effectiveDaemon, code: "ServiceUnavailable" };
    }
    return effectiveDaemon;
  }, [effectiveDaemon]);
  // AUI-4818 : en état déconnecté, ne pas lancer les lectures de synthèse avant le retour de la connexion.
  const daemonDisconnected = !autoLoad && effectiveDaemon.state === "error";
  const isLoaded = !daemonDisconnected && (loadedExplicitly || autoLoad);
  const projectsDir = useProjectDirectory(transport, null, effectiveAttempt, isLoaded);
  const projectId = projectsDir.selectedProjectId;
  const previousProjectIdRef = useRef<string | null>(projectId);

  // R2-V1-AUI-1162 : purger resumeDraftTarget dès que projectId change vers un autre projet.
  useEffect(() => {
    const prevProjectId = previousProjectIdRef.current;
    previousProjectIdRef.current = projectId;
    if (prevProjectId !== null && projectId !== prevProjectId) {
      setResumeDraftState((current) => {
        if (current === null) {
          return null;
        }
        if (current.projectId !== null && current.projectId === projectId) {
          return current;
        }
        return null;
      });
    }
  }, [projectId]);

  const resumeDraftTarget =
    resumeDraftState !== null &&
    (resumeDraftState.projectId === null ||
      projectId === null ||
      resumeDraftState.projectId === projectId)
      ? resumeDraftState.target
      : null;

  useUrlSearchParamSync({
    guidedSetup: showGuidedSetup ? "1" : null,
    guidedDraft: showGuidedSetup ? (resumeDraftTarget?.draftId ?? null) : null,
  });

  const global = isLoaded ? GLOBAL_REQUEST : null;

  // AUI-0805 : filtre les alertes actives par défaut et gère la pagination par curseur.
  const alertScopeKey = `${projectId ?? "all"}|${String(showResolvedAlerts)}|${String(effectiveAttempt)}`;
  const activeAlertCursors = alertPages.scopeKey === alertScopeKey ? alertPages.cursors : [];
  const alertCursor = activeAlertCursors.at(-1) ?? null;
  const alertsRequest = useMemo<GuiQueryInput | null>(
    () =>
      isLoaded
        ? {
            project_id: projectId,
            payload: {
              ...(showResolvedAlerts ? {} : { state: "active" }),
              ...(alertCursor ? { opaque_cursor: alertCursor } : {}),
            },
          }
        : null,
    [alertCursor, isLoaded, projectId, showResolvedAlerts],
  );
  const workspaceScoped = isWorkspaceScopedMultiTenant(runtime);
  const profilesRequest = useMemo<GuiQueryInput | null>(
    () =>
      isLoaded && !workspaceScoped
        ? { project_id: null, payload: { limit: 50, after_profile_id: null } }
        : null,
    [isLoaded, workspaceScoped],
  );
  const projectProfilesRequest = useMemo<GuiQueryInput | null>(
    () =>
      isLoaded && projectId !== null
        ? { project_id: projectId, payload: { limit: 50, after_profile_id: null } }
        : null,
    [isLoaded, projectId],
  );
  const recoveryRequest = useMemo<GuiQueryInput | null>(
    () => (isLoaded && !workspaceScoped ? { project_id: null, payload: {} } : null),
    [isLoaded, workspaceScoped],
  );
  // AUI-1071 : réutilise la lecture GetOverview fournie par le shell quand disponible.
  const internalOverviewRead = useIpcRead(
    transport,
    "GetOverview",
    overview ? null : global,
    decodeDaemonOverview,
    effectiveAttempt,
  );
  const overviewRead = overview ?? internalOverviewRead;

  // AUI-1068 : décode la page complète (profiles + next) pour détecter la troncature.
  const profilesRead = useIpcRead(
    transport,
    "ListProviderProfiles",
    profilesRequest,
    profilePage,
    effectiveAttempt,
  );
  const projectProfilesRead = useIpcRead(
    transport,
    "ListProviderProfiles",
    projectProfilesRequest,
    profilePage,
    effectiveAttempt,
  );
  const alertsRead = useIpcRead(
    transport,
    "ListAlerts",
    alertsRequest,
    decodeOverviewAlerts,
    effectiveAttempt,
  );
  const recoveryRead = useIpcRead(
    transport,
    "InspectRecovery",
    recoveryRequest,
    decodeOverviewRecovery,
    effectiveAttempt,
  );
  const effectiveRecoveryRead = useMemo<Reading<ReturnType<typeof decodeOverviewRecovery>>>(
    () =>
      workspaceScoped ? { state: "ready", data: { actions: [], blockedRuns: [] } } : recoveryRead,
    [recoveryRead, workspaceScoped],
  );

  const refresh = useCallback(() => {
    if (!daemonDisconnected) {
      setLoadedExplicitly(true);
    }
    setAttempt((previous) => previous + 1);
    onRefresh?.();
  }, [daemonDisconnected, onRefresh]);

  const displayedOverview =
    overviewRead.state === "ready" ? overviewRead.data : (overviewRead.previousData ?? null);
  const counterError = overviewRead.state === "error" || projectsDir.projectsRead.state === "error";
  const countersStale =
    displayedOverview !== null &&
    (overviewRead.state !== "ready" || projectsDir.projectsRead.state === "error");
  const hasProjects =
    projectsDir.projects.length > 0 ||
    (displayedOverview !== null && displayedOverview.projectsCount > 0);
  const projectsKnownEmpty =
    (projectsDir.projectsRead.state === "ready" && projectsDir.projects.length === 0) ||
    (displayedOverview !== null && displayedOverview.projectsCount === 0);

  const userProfilesPage = workspaceScoped
    ? null
    : profilesRead.state === "ready"
      ? profilesRead.data
      : (profilesRead.previousData ?? null);
  const projectProfilesPage =
    projectProfilesRead.state === "ready"
      ? projectProfilesRead.data
      : (projectProfilesRead.previousData ?? null);

  // AUI-1068 : évalue la complétude des lectures de profils avant de conclure à l’absence de modèle.
  const userProfilesComplete =
    workspaceScoped || (profilesRead.state === "ready" && profilesRead.data.next === null);
  const projectProfilesComplete =
    projectId === null ||
    (projectProfilesRead.state === "ready" && projectProfilesRead.data.next === null);
  const anyProfileReadError =
    (!workspaceScoped && profilesRead.state === "error") ||
    (projectId !== null && projectProfilesRead.state === "error");

  const scopedProfiles = useMemo(() => {
    if (userProfilesPage === null && projectProfilesPage === null) {
      return workspaceScoped ? [] : null;
    }
    const merged = new Map<
      string,
      { readonly profile: ProviderProfileRow; readonly scope: string | null }
    >();
    for (const profile of userProfilesPage?.profiles ?? []) {
      merged.set(`${profile.id}@${String(profile.version)}`, { profile, scope: null });
    }
    for (const profile of projectProfilesPage?.profiles ?? []) {
      merged.set(`${profile.id}@${String(profile.version)}`, { profile, scope: projectId });
    }
    return [...merged.values()];
  }, [projectId, projectProfilesPage, userProfilesPage, workspaceScoped]);

  // AUI-1069 : exclut les profils révoqués ou suspendus du calcul des modèles utilisables.
  const usableScopedProfiles = useMemo(
    () =>
      scopedProfiles ? scopedProfiles.filter(({ profile }) => isUsableProfile(profile)) : null,
    [scopedProfiles],
  );
  const profilesData = useMemo(
    () => (usableScopedProfiles ? usableScopedProfiles.map((entry) => entry.profile) : null),
    [usableScopedProfiles],
  );

  const [probeOutcome, setProbeOutcome] = useState<{
    readonly signature: string;
    readonly qualifiedRefs: ReadonlySet<string>;
    readonly failedCount: number;
  }>({
    signature: "",
    qualifiedRefs: EMPTY_QUALIFIED_REFS,
    failedCount: 0,
  });

  // AUI-3102 : sépare gouvernance d’organisation, relais configuré et disponibilité réellement vérifiée.
  const enterpriseManaged =
    isConfinedEnterpriseSession(runtime) ||
    Boolean(runtime.persistentWorkspace?.c14_relay_configured) ||
    runtime.hasAifmConfigured ||
    !runtime.allowLocalApiKeys;
  const enterpriseRelayConfigured =
    Boolean(runtime.persistentWorkspace?.c14_relay_configured) || runtime.hasAifmConfigured;
  const enterpriseModelLabel = runtime.persistentWorkspace?.model_profile_id?.trim() || null;

  const hasDirectlyQualifiedModel =
    profilesData !== null &&
    profilesData.some(
      (profile) =>
        isUsableProfile(profile) &&
        (profile.qualification === "qualified" || profile.qualification === "ready"),
    );
  // R2-V1-AUI-3102 : vérifier la qualification du profil exact désigné par enterpriseModelLabel.
  const enterpriseModelDirectlyQualified = Boolean(
    enterpriseModelLabel &&
    profilesData !== null &&
    profilesData.some(
      (profile) =>
        isUsableProfile(profile) &&
        (profile.qualification === "qualified" || profile.qualification === "ready") &&
        matchesEnterpriseModelProfile(profile, enterpriseModelLabel),
    ),
  );
  const needsProfileProbe =
    !hasDirectlyQualifiedModel ||
    Boolean(enterpriseModelLabel && !enterpriseModelDirectlyQualified);

  const unverifiedCandidates = useMemo(
    () =>
      usableScopedProfiles && needsProfileProbe
        ? usableScopedProfiles.filter(
            ({ profile }) =>
              profile.qualification !== "qualified" &&
              profile.qualification !== "ready" &&
              (!hasDirectlyQualifiedModel ||
                (enterpriseModelLabel !== null &&
                  matchesEnterpriseModelProfile(profile, enterpriseModelLabel))),
          )
        : [],
    [enterpriseModelLabel, hasDirectlyQualifiedModel, needsProfileProbe, usableScopedProfiles],
  );
  const pendingProbeSignature = useMemo(
    () =>
      unverifiedCandidates
        .slice(0, 3)
        .map(
          ({ profile, scope }) =>
            `${scope ?? "user"}:${profile.id}:${String(profile.version)}:${profile.reference}`,
        )
        .join("|"),
    [unverifiedCandidates],
  );
  const probeTruncatedCount = Math.max(0, unverifiedCandidates.length - 3);

  useEffect(() => {
    if (
      !isLoaded ||
      !usableScopedProfiles ||
      !needsProfileProbe ||
      pendingProbeSignature.length === 0
    ) {
      return;
    }
    const pendingEntries = unverifiedCandidates.slice(0, 3);
    const sig = pendingProbeSignature;
    let cancelled = false;
    void Promise.allSettled(
      pendingEntries.map(async ({ profile, scope }) => {
        const response = await transport.executeQuery("GetProviderProfile", {
          project_id: scope,
          payload: { profile_id: profile.id, profile_version: profile.version },
        });
        const detail = profileDetail(response.result);
        const usable =
          detail.subjectStatus !== "revoked" &&
          detail.subjectStatus !== "suspended" &&
          isProfileDetailQualified(detail);
        return usable ? profile.reference : null;
      }),
    ).then((results) => {
      if (cancelled) return;
      const next = new Set<string>();
      let failedCount = 0;
      for (const item of results) {
        if (item.status === "fulfilled" && item.value !== null) {
          next.add(item.value);
        } else if (item.status === "rejected") {
          failedCount += 1;
        }
      }
      setProbeOutcome({ signature: sig, qualifiedRefs: next, failedCount });
    });
    return () => {
      cancelled = true;
    };
  }, [
    effectiveAttempt,
    isLoaded,
    needsProfileProbe,
    pendingProbeSignature,
    transport,
    unverifiedCandidates,
    usableScopedProfiles,
  ]);

  const probeSettledForSignature =
    pendingProbeSignature.length === 0 || probeOutcome.signature === pendingProbeSignature;
  const effectiveObservedRefs =
    !isLoaded ||
    !usableScopedProfiles ||
    !probeSettledForSignature ||
    pendingProbeSignature.length === 0
      ? EMPTY_QUALIFIED_REFS
      : probeOutcome.qualifiedRefs;
  const probeFailedCount = probeSettledForSignature ? probeOutcome.failedCount : 0;

  const isOverviewProfileQualified = useCallback(
    (profile: ProviderProfileRow) =>
      isUsableProfile(profile) &&
      (profile.qualification === "qualified" ||
        profile.qualification === "ready" ||
        effectiveObservedRefs.has(profile.reference)),
    [effectiveObservedRefs],
  );
  const hasVerifiedQualifiedModel =
    profilesData !== null && profilesData.some(isOverviewProfileQualified);
  const enterpriseModelVerified = Boolean(
    enterpriseModelLabel &&
    profilesData !== null &&
    profilesData.some(
      (profile) =>
        isOverviewProfileQualified(profile) &&
        matchesEnterpriseModelProfile(profile, enterpriseModelLabel),
    ),
  );

  // R2-V1-AUI-1068 : inclure l'état de chargement des deux portées de profils dans
  // modelVerificationUnknown même lorsque la liste des projets est vide.
  const profilesStillLoading =
    isLoaded &&
    ((!workspaceScoped && profilesRead.state === "loading") ||
      (projectId !== null && projectProfilesRead.state === "loading") ||
      !probeSettledForSignature);
  const modelVerificationComplete =
    userProfilesComplete &&
    projectProfilesComplete &&
    probeSettledForSignature &&
    probeFailedCount === 0 &&
    probeTruncatedCount === 0;
  const modelsKnownUnconfigured =
    !enterpriseManaged && !hasVerifiedQualifiedModel && modelVerificationComplete;
  const modelVerificationUnknown =
    !hasVerifiedQualifiedModel &&
    !modelVerificationComplete &&
    (anyProfileReadError ||
      profilesStillLoading ||
      probeFailedCount > 0 ||
      probeTruncatedCount > 0 ||
      (!workspaceScoped && profilesRead.state === "ready") ||
      projectProfilesRead.state === "ready");

  const showQuickstart = isLoaded && (projectsKnownEmpty || modelsKnownUnconfigured);

  // R2-V1-AUI-3103 : vérifie la première action à partir d’une exécution réellement terminée,
  // d’une automatisation appliquée ou d’une conversation ayant effectivement reçu un message.
  const hasFirstActionFromOverview = Boolean(
    displayedOverview &&
    displayedOverview.guidedSetupDrafts.some((draft) => draft.state === "applied"),
  );
  const firstActionProbeReq = useMemo<GuiQueryInput | null>(
    () =>
      showQuickstart && !hasFirstActionFromOverview && projectId !== null
        ? { project_id: projectId, payload: { page_size: 20 } }
        : null,
    [hasFirstActionFromOverview, projectId, showQuickstart],
  );
  const [completedRunFound, setCompletedRunFound] = useState(false);
  useEffect(() => {
    if (!firstActionProbeReq || projectId === null) {
      setCompletedRunFound(false);
      return undefined;
    }
    let current = true;
    setCompletedRunFound(false);
    void probeCompletedRunAcrossPages(transport, projectId, () => current)
      .then((found) => {
        if (current) setCompletedRunFound(found);
      })
      .catch(() => {
        if (current) setCompletedRunFound(false);
      });
    return () => {
      current = false;
    };
  }, [effectiveAttempt, firstActionProbeReq, projectId, transport]);
  const anyConvRead = useIpcRead(
    transport,
    "ListConversations",
    firstActionProbeReq,
    decodeActiveConversationExists,
    effectiveAttempt,
  );
  const hasFirstActionDone =
    hasFirstActionFromOverview ||
    completedRunFound ||
    (anyConvRead.state === "ready" && anyConvRead.data);

  const effectiveFocusRequest =
    internalFocusReq && (!focusRequest || internalFocusReq.nonce >= focusRequest.nonce)
      ? internalFocusReq
      : focusRequest;
  const effectiveDaemonData =
    effectiveDaemon.state === "ready"
      ? effectiveDaemon.data
      : (effectiveDaemon.previousData ?? null);
  // AUI-4696 : vérifier qu’un dépôt Git (ou la démo) est disponible avant d’annoncer « Diff Git ».
  const hasGitRepo = Boolean(
    demoAgents ||
    projectsDir.selectedWorkspaceRepoId ||
    (projectsDir.selectedProject?.repositories.length ?? 0) > 0,
  );
  // AUI-4817 : mettre en avant la configuration du modèle lorsqu’un modèle reste à préparer.
  const needsModelConfigFirst = !hasVerifiedQualifiedModel && !enterpriseManaged;
  // AUI-4816 : distinguer la destination Journal de la destination Terminal.
  const openJournal = useCallback(() => {
    syncUrlSearchParams({ activitySection: "journal" });
    if (onOpenTarget) {
      onOpenTarget({
        kind: "event",
        projectId,
        nonce: Date.now(),
      });
    } else {
      onNavigateSpace("activity");
    }
  }, [onNavigateSpace, onOpenTarget, projectId]);
  const openTerminal = useCallback(() => {
    syncUrlSearchParams({ activitySection: null });
    onNavigateSpace("activity");
  }, [onNavigateSpace]);
  // AUI-4629 : expliciter le périmètre combiné des modèles dans la carte d’activité.
  const modelsScopeLabel = projectId
    ? projectsDir.selectedProject?.name
      ? t("ui.spaces.OverviewSpace.utilisateur_et_projet_p0_61d2db", {
          p0: projectsDir.selectedProject.name,
        })
      : t("ui.spaces.OverviewSpace.utilisateur_et_projet_couran_122a85")
    : t("ui.spaces.OverviewSpace.portee_utilisateur_2527e1");
  const profilesLoading =
    profilesRead.state === "loading" ||
    (projectId !== null && projectProfilesRead.state === "loading");
  const qualifiedModelsCount =
    profilesData !== null ? profilesData.filter(isOverviewProfileQualified).length : null;
  const totalModelsCount = profilesData !== null ? profilesData.length : null;
  const chartModelsStatus: "ready" | "loading" | "error" | "unknown" =
    profilesData === null
      ? anyProfileReadError
        ? "error"
        : profilesLoading
          ? "loading"
          : "unknown"
      : anyProfileReadError
        ? "error"
        : !modelVerificationComplete && !hasVerifiedQualifiedModel
          ? "unknown"
          : "ready";
  const configuredPoolLimit =
    displayedOverview?.configuredLimit ?? effectiveDaemonData?.configuredLimit ?? 5;
  const hardPoolLimit = displayedOverview?.hardMaxLimit ?? effectiveDaemonData?.hardMaxLimit ?? 50;
  const activePoolSlots =
    displayedOverview?.activeSlots ?? effectiveDaemonData?.activeSlots ?? null;
  const controlReserveSlots = effectiveDaemonData?.controlReserve ?? null;

  const stats = displayedOverview
    ? [
        {
          label: t("ui.spaces.OverviewSpace.projets_b1e8cd"),
          value: displayedOverview.projectsCount,
          kind: "project" as const,
          icon: "workspaces" as const,
        },
        {
          label: t("ui.spaces.OverviewSpace.objectifs_actifs_12c02a"),
          value: displayedOverview.activeGoalsCount,
          kind: "goal" as const,
          icon: "overview" as const,
        },
        {
          label: t("ui.spaces.OverviewSpace.missions_actives"),
          value: displayedOverview.activeMissionsCount,
          kind: "mission" as const,
          icon: "conversations" as const,
        },
        {
          label: t("ui.components.WorkflowRunPanel.executions_non_terminees_39ce33"),
          value: displayedOverview.activeRunsCount,
          kind: "run" as const,
          icon: "workflows" as const,
        },
      ]
    : [];

  const modelStepMessage = enterpriseManaged
    ? enterpriseModelLabel
      ? enterpriseModelVerified
        ? t("ui.spaces.OverviewSpace.modele_gouverne_verifie_p0_ed67ee", {
            p0: enterpriseModelLabel,
          })
        : hasVerifiedQualifiedModel
          ? t("ui.spaces.OverviewSpace.un_profil_gouverne_est_pret__5654b8")
          : enterpriseRelayConfigured
            ? t("ui.spaces.OverviewSpace.relais_d_entreprise_configur_3594b9", {
                p0: enterpriseModelLabel,
              })
            : t("ui.spaces.OverviewSpace.modeles_geres_par_l_organisa_98385e")
      : hasVerifiedQualifiedModel
        ? t("ui.spaces.OverviewSpace.un_modele_gouverne_verifie_e_69dad4")
        : enterpriseRelayConfigured
          ? t("ui.spaces.OverviewSpace.relais_d_entreprise_configur_111194")
          : t("ui.spaces.OverviewSpace.modeles_geres_par_l_organisa_98385e")
    : hasVerifiedQualifiedModel
      ? t("ui.spaces.OverviewSpace.un_modele_pret_a_l_emploi_es_1decd6")
      : profilesStillLoading && !anyProfileReadError
        ? t("ui.spaces.OverviewSpace.verification_des_modeles_en__ffc90a")
        : modelVerificationUnknown
          ? t("ui.spaces.OverviewSpace.disponibilite_des_modeles_no_d1667c")
          : t("ui.spaces.OverviewSpace.ajoutez_un_modele_local_ou_c_246c5b");

  const handleToggleGuidedSetup = useCallback(() => {
    const nextOpen = !showGuidedSetup;
    if (nextOpen) {
      setResumeDraftState(null);
    }
    setShowGuidedSetup(nextOpen);
    pushGuidedSetupHistory(nextOpen, null);
  }, [showGuidedSetup]);

  return (
    <section
      className="panel-card space-panel space-stack orchestration-space overview-space"
      aria-labelledby={headingId}
    >
      <div className="panel-header orchestration-header">
        <h1 id={headingId} className="panel-title">
          {t("ui.spaces.OverviewSpace.vue_d_ensemble_de0d96")}{" "}
        </h1>
        <Button
          className="control-button"
          onPress={refresh}
          data-testid="overview-btn-actualiser-la-vue"
        >
          {isLoaded
            ? t("ui.spaces.OverviewSpace.actualiser_la_vue_011f62")
            : daemonDisconnected
              ? t("ui.spaces.OverviewSpace.reconnecter_avant_de_charger_1cf5b2")
              : t("ui.spaces.OverviewSpace.charger_la_vue_1df8c4")}
        </Button>
      </div>
      {showQuickstart ? (
        <section className="overview-quickstart" aria-label={t("chat.quickstart.title")}>
          <div className="overview-quickstart-header">
            <h3>{t("chat.quickstart.title")}</h3>
            <span className="space-muted">
              {t("ui.spaces.OverviewSpace.mise_en_route_guidee_8774ff")}
            </span>
          </div>
          <ol className="overview-quickstart-steps">
            <li className="overview-quickstart-step" data-done={hasVerifiedQualifiedModel}>
              <div>
                <div className="overview-quickstart-step-head">
                  <span className="overview-quickstart-index" aria-hidden="true">
                    {hasVerifiedQualifiedModel ? <Icon name="check" /> : "1"}
                  </span>
                  <strong>{t("ui.components.ui.ModelCombobox.modele_ia_a6fcac")}</strong>
                </div>
                <p>{modelStepMessage}</p>
              </div>
              {enterpriseManaged ? (
                <span
                  className="badge badge-success"
                  data-testid="overview-badge-gouverne-par-l-entreprise"
                >
                  {t("ui.spaces.OverviewSpace.gouverne_par_l_entreprise_82e413")}
                </span>
              ) : (
                <div className="space-actions">
                  {modelVerificationUnknown ? (
                    <Button
                      className="control-button"
                      onPress={refresh}
                      data-testid="overview-btn-reverifier-les-modeles"
                    >
                      {t("ui.spaces.OverviewSpace.reverifier_les_modeles_1c0dad")}{" "}
                    </Button>
                  ) : null}
                  <Button
                    className={
                      needsModelConfigFirst
                        ? "control-button control-button-primary"
                        : "control-button"
                    }
                    onPress={() => {
                      if (onConfigureModel) {
                        onConfigureModel();
                      } else {
                        onNavigateSpace("settings");
                      }
                    }}
                    data-testid="overview-btn-configurer-un-modele-ia"
                  >
                    {t("ui.components.ui.AiLogicAssistModal.configurer_un_modele_ia_8092bf")}{" "}
                  </Button>
                </div>
              )}
            </li>
            <li className="overview-quickstart-step" data-done={hasProjects}>
              <div>
                <div className="overview-quickstart-step-head">
                  <span className="overview-quickstart-index" aria-hidden="true">
                    {hasProjects ? <Icon name="check" /> : "2"}
                  </span>
                  <strong>{t("ui.components.WorkflowRunPanel.projet_a9de3a")}</strong>
                </div>
                {/* prettier-ignore */}
                <p>
                  {hasProjects ? t("ui.spaces.OverviewSpace.projet_actif_disponible") : readOnlySession ? t("ui.spaces.OverviewSpace.premier_projet_lecture_seule") : t("overview.firstProjectStep")}
                </p>
              </div>
              {/* AUI-3188 : quand un projet actif existe déjà, orienter vers sa consultation et distinguer une nouvelle création. */}
              {hasProjects ? (
                <div className="space-actions">
                  <Button
                    className="control-button"
                    onPress={() => {
                      if (onOpenTarget) {
                        onOpenTarget({
                          kind: "project",
                          projectId,
                          nonce: Date.now(),
                        });
                      } else {
                        onNavigateSpace("workspaces");
                      }
                    }}
                    data-testid="overview-btn-consulter-le-projet-actif"
                  >
                    {t("ui.spaces.OverviewSpace.consulter_le_projet_actif_78af71")}{" "}
                  </Button>
                  {!readOnlySession ? (
                    <Button
                      className="control-button"
                      onPress={() => {
                        setInternalFocusReq({ target: "create_project", nonce: Date.now() });
                      }}
                      data-testid="overview-btn-creer-un-autre-projet"
                    >
                      {t("ui.spaces.OverviewSpace.creer_un_autre_projet_744d9d")}{" "}
                    </Button>
                  ) : null}
                </div>
              ) : (
                <Button
                  className={
                    !needsModelConfigFirst
                      ? "control-button control-button-primary"
                      : "control-button"
                  }
                  isDisabled={readOnlySession}
                  onPress={() => {
                    if (!readOnlySession) {
                      setInternalFocusReq({ target: "create_project", nonce: Date.now() });
                    }
                  }}
                  data-testid="overview-btn-step1-cta-create"
                >
                  {t("chat.quickstart.step1CtaCreate")}{" "}
                </Button>
              )}
            </li>
            <li className="overview-quickstart-step" data-done={hasFirstActionDone}>
              <div>
                <div className="overview-quickstart-step-head">
                  <span className="overview-quickstart-index" aria-hidden="true">
                    {hasFirstActionDone ? <Icon name="check" /> : "3"}
                  </span>
                  <strong>{t("ui.spaces.OverviewSpace.premiere_action_ceacc7")}</strong>
                </div>
                <p>{t("ui.spaces.OverviewSpace.interrogez_un_assistant_ou_l_9740a9")}</p>
              </div>
              <div className="space-actions">
                <Button
                  className={
                    !needsModelConfigFirst && hasProjects
                      ? "control-button control-button-primary"
                      : "control-button"
                  }
                  onPress={() => {
                    onNavigateSpace("chat");
                  }}
                  data-testid="overview-btn-chat"
                >
                  {t("nav.dest.chat")}{" "}
                </Button>
                <Button
                  className="control-button"
                  aria-expanded={showGuidedSetup}
                  onPress={handleToggleGuidedSetup}
                  data-testid="overview-btn-fermer-la-preparation"
                >
                  {showGuidedSetup
                    ? t("ui.spaces.OverviewSpace.fermer_la_preparation_b0aa66")
                    : t("ui.spaces.AutomationsSpace.preparer_une_automatisation_51238a")}
                </Button>
                <Button
                  className="control-button"
                  data-diff-ready={hasGitRepo ? "true" : "false"}
                  aria-label={
                    hasGitRepo
                      ? "Diff Git"
                      : t("ui.spaces.OverviewSpace.choisir_un_espace_git_aucun__54539f")
                  }
                  onPress={() => {
                    onNavigateSpace("workspaces");
                  }}
                  data-testid="overview-btn-choisir-un-espace-git"
                >
                  {hasGitRepo
                    ? "Diff Git"
                    : t("ui.spaces.OverviewSpace.choisir_un_espace_git_758271")}
                </Button>
                <Button
                  className="control-button"
                  onPress={openTerminal}
                  data-testid="overview-btn-terminal"
                >
                  Terminal
                </Button>
              </div>
            </li>
          </ol>
        </section>
      ) : (
        <div className="overview-start">
          <div className="space-actions">
            <Button
              className="control-button control-button-primary"
              onPress={() => {
                onNavigateSpace("chat");
              }}
              data-testid="overview-btn-chat-2"
            >
              {t("nav.dest.chat")}{" "}
            </Button>
            <Button
              className="control-button"
              aria-expanded={showGuidedSetup}
              onPress={handleToggleGuidedSetup}
              data-testid="overview-btn-fermer-la-preparation-2"
            >
              {showGuidedSetup
                ? t("ui.spaces.OverviewSpace.fermer_la_preparation_b0aa66")
                : t("ui.spaces.AutomationsSpace.preparer_une_automatisation_51238a")}
            </Button>
            <Button
              className="control-button"
              data-diff-ready={hasGitRepo ? "true" : "false"}
              aria-label={
                hasGitRepo
                  ? "Diff Git"
                  : t("ui.spaces.OverviewSpace.choisir_un_espace_git_aucun__54539f")
              }
              onPress={() => {
                onNavigateSpace("workspaces");
              }}
              data-testid="overview-btn-choisir-un-espace-git-2"
            >
              {hasGitRepo ? "Diff Git" : t("ui.spaces.OverviewSpace.choisir_un_espace_git_758271")}
            </Button>
            <Button
              className="control-button"
              onPress={openTerminal}
              data-testid="overview-btn-terminal-2"
            >
              Terminal
            </Button>
          </div>
          {isLoaded && !enterpriseManaged && anyProfileReadError && !hasVerifiedQualifiedModel ? (
            <div
              className="space-actions space-mt-2"
              role="status"
              data-testid="overview-alert-item-l995"
            >
              <span className="space-muted">
                {t("ui.spaces.OverviewSpace.verification_des_modeles_inc_1849ef")}{" "}
              </span>
              <Button
                className="control-button"
                onPress={refresh}
                data-testid="overview-btn-reessayer-la-verification"
              >
                {t("ui.spaces.OverviewSpace.reessayer_la_verification_4836a5")}{" "}
              </Button>
            </div>
          ) : null}
        </div>
      )}

      {showGuidedSetup ? (
        <SpaceErrorBoundary
          spaceLabel={t("ui.spaces.OverviewSpace.l_assistant_d_automatisation_5558b9")}
          resetKey={`${projectId ?? "all"}/${resumeDraftTarget?.draftId ?? "new"}`}
        >
          <Suspense
            fallback={
              <Skeleton
                variant="space"
                label={t("ui.spaces.OverviewSpace.chargement_de_l_assistant_d__539892")}
              />
            }
          >
            {/* R2-V1-AUI-1162 : isole l’état embarqué d’AutomationsSpace lors d’un changement de projet. */}
            <AutomationsSpace
              key={projectId ?? "none"}
              transport={transport}
              projectId={projectId}
              showParityDrawer={false}
              embeddedInOverview
              autoFocusHeading
              headingRef={guidedHeadingRef}
              resumeDraft={resumeDraftTarget}
              onDraftChanged={() => {
                setAttempt((previous) => previous + 1);
              }}
              onApplied={() => {
                refresh();
                onMutation?.();
              }}
              onNavigateWorkflows={() => {
                onNavigateSpace("workflows");
              }}
            />
          </Suspense>
        </SpaceErrorBoundary>
      ) : null}

      {isLoaded ? (
        <>
          {displayedOverview ? (
            <section aria-label={t("ui.spaces.OverviewSpace.indicateurs_de_tous_les_proj_adb0d0")}>
              <h3>{t("ui.spaces.OverviewSpace.en_un_coup_d_il_b9d624")}</h3>
              <dl className="overview-stats" data-testid="overview-daemon-counters">
                {stats.map((item) => (
                  <div key={item.label} className="overview-stat-action">
                    <dt>
                      <ShellIcon name={item.icon} />
                      {item.label}
                    </dt>
                    <dd>
                      <button
                        type="button"
                        aria-label={t("ui.spaces.OverviewSpace.voir_p0_p1_fc3cd3", {
                          p0: item.label.toLowerCase(),
                          p1: String(item.value),
                        })}
                        onClick={() => {
                          if (onOpenTarget)
                            onOpenTarget({
                              kind: item.kind,
                              projectId: null,
                              ...(item.kind !== "project" ? { filter: "active" as const } : {}),
                              nonce: Date.now(),
                            });
                          else
                            onNavigateSpace(
                              item.kind === "run"
                                ? "workflows"
                                : item.kind === "mission"
                                  ? "conversations"
                                  : "overview",
                            );
                        }}
                        data-testid="overview-btn-voir-p0-p1"
                      >
                        {item.value}
                      </button>
                    </dd>
                  </div>
                ))}
              </dl>
              {countersStale ? (
                <p
                  className="space-muted"
                  role="status"
                  data-testid="overview-alert-derniers-compteurs-lus-perim"
                >
                  {t("ui.spaces.OverviewSpace.derniers_compteurs_lus_perim_a8ff88")}{" "}
                </p>
              ) : null}
              <div
                className="ui-analytics-grid"
                aria-label={t("ui.spaces.OverviewSpace.visualisations_d_activite_et_debd61")}
              >
                {displayedOverview.projectsCount +
                  displayedOverview.activeGoalsCount +
                  displayedOverview.activeMissionsCount +
                  displayedOverview.activeRunsCount ===
                0 ? (
                  <section
                    className="overview-activity-empty"
                    data-testid="overview-activity-empty"
                    aria-label={t(
                      "ui.components.charts.OverviewActivityChart.activite_tous_les_projets_cc6beb",
                    )}
                  >
                    <div className="overview-capacity-header">
                      <strong>
                        {t(
                          "ui.components.charts.OverviewActivityChart.activite_tous_les_projets_cc6beb",
                        )}
                      </strong>
                      <span className="space-muted">{modelsScopeLabel}</span>
                    </div>
                    <p className="space-muted">
                      {t("ui.spaces.OverviewSpace.aucune_activite_enregistree__929e25")}{" "}
                    </p>
                  </section>
                ) : (
                  <OverviewActivityChart
                    data={[
                      { label: "Projets", count: displayedOverview.projectsCount, tone: "primary" },
                      {
                        label: "Objectifs",
                        count: displayedOverview.activeGoalsCount,
                        tone: "indigo",
                      },
                      {
                        label: "Missions",
                        count: displayedOverview.activeMissionsCount,
                        tone: "success",
                      },
                      {
                        label: "Exécutions",
                        count: displayedOverview.activeRunsCount,
                        tone: "amber",
                      },
                    ]}
                    qualifiedModels={qualifiedModelsCount}
                    totalModels={totalModelsCount}
                    modelsStatus={chartModelsStatus}
                    scopeTitle={t(
                      "ui.components.charts.OverviewActivityChart.activite_tous_les_projets_cc6beb",
                    )}
                    modelsScopeLabel={modelsScopeLabel}
                  />
                )}
                {(activePoolSlots ?? 0) === 0 ? (
                  <section
                    className="overview-capacity-card"
                    data-testid="overview-capacity-card"
                    aria-label={t("overview.concurrentRunsAria", {
                      limit: configuredPoolLimit,
                    })}
                  >
                    <div className="overview-capacity-header">
                      <strong>{t("overview.concurrentRunsTitle")}</strong>
                      <span className="space-muted">
                        {t("overview.allowedSlots", { limit: hardPoolLimit })}
                      </span>
                    </div>
                    <div className="overview-capacity-metric">
                      {t("overview.concurrentRunsMetric", { limit: configuredPoolLimit })}
                    </div>
                    <div
                      className="overview-capacity-bar-track"
                      role="progressbar"
                      aria-valuenow={0}
                      aria-valuemin={0}
                      aria-valuemax={configuredPoolLimit}
                      aria-label={t("overview.concurrentRunsAria", {
                        limit: configuredPoolLimit,
                      })}
                    >
                      <div className="overview-capacity-bar-fill" style={{ width: "0%" }} />
                    </div>
                    <p className="space-muted">
                      {t("overview.noActiveRun", { limit: configuredPoolLimit })}
                    </p>
                  </section>
                ) : (
                  <CapacityGaugeChart
                    activeSlots={activePoolSlots}
                    configuredLimit={configuredPoolLimit}
                    hardMaxLimit={hardPoolLimit}
                    controlReservedUnits={controlReserveSlots}
                    compact
                  />
                )}
              </div>
            </section>
          ) : !counterError ? (
            <Skeleton
              variant="inline"
              label={t("ui.spaces.OverviewSpace.chargement_des_indicateurs_b4327e")}
            />
          ) : null}
          {counterError ? (
            <div className="space-error-box" role="alert" data-testid="overview-alert-item-l1201">
              <span>{t("ui.spaces.OverviewSpace.compteurs_indisponibles_133558")}</span>
              <Button className="control-button" onPress={refresh} data-testid="overview-btn-retry">
                {t("errorBoundary.retry")}{" "}
              </Button>
            </div>
          ) : null}
          {onOpenTarget ? (
            <OverviewResume
              transport={transport}
              projectId={projectId}
              projectName={projectsDir.selectedProject?.name ?? null}
              enabled={isLoaded}
              attempt={effectiveAttempt}
              onOpenTarget={onOpenTarget}
            />
          ) : null}

          <OverviewActivity
            overview={displayedOverview}
            alerts={alertsRead}
            recovery={effectiveRecoveryRead}
            projects={projectsDir.projects}
            projectId={projectId}
            refresh={refresh}
            showResolvedAlerts={showResolvedAlerts}
            onToggleResolvedAlerts={(show) => {
              setShowResolvedAlerts(show);
              setAlertPages({ scopeKey: "", cursors: [] });
            }}
            hasPreviousAlertsPage={activeAlertCursors.length > 0}
            onPreviousAlertsPage={() => {
              setAlertPages({
                scopeKey: alertScopeKey,
                cursors: activeAlertCursors.slice(0, -1),
              });
            }}
            onNextAlertsPage={(nextCursor) => {
              setAlertPages({
                scopeKey: alertScopeKey,
                cursors: [...activeAlertCursors, nextCursor],
              });
            }}
            onReviewApprovals={(approvalId) => {
              // AUI-0806 : transmet l’approbation choisie et la synchronise dans ?approval= pour GuardSettings.
              if (onOpenApprovals) {
                onOpenApprovals(approvalId);
              } else {
                onNavigateSpace("settings");
              }
              if (approvalId) {
                syncUrlSearchParams({ approval: approvalId });
              }
            }}
            onOpenActivity={openJournal}
            onResumeDraft={(draft) => {
              if (draft.projectId) projectsDir.setSelectedProjectId(draft.projectId);
              resumeNonce.current += 1;
              setResumeDraftState({
                projectId: draft.projectId ?? projectId,
                target: {
                  draftId: draft.draftId,
                  name: draft.name,
                  templateVersionId: draft.templateVersionId,
                  revision: draft.revision,
                  state: draft.state,
                  nonce: resumeNonce.current,
                },
              });
              setShowGuidedSetup(true);
              pushGuidedSetupHistory(true, draft.draftId);
            }}
          />
        </>
      ) : null}

      <HierarchyPanel
        transport={transport}
        projectId={projectId}
        enabled={isLoaded}
        attempt={effectiveAttempt}
        onRefresh={refresh}
        showRefresh={false}
        compactEmpty
        compactOrganization
        onCreateAgent={
          onCreateAgent ??
          (() => {
            onNavigateSpace("agents");
          })
        }
        {...(onOpenTarget
          ? {
              onOpenRelated: (item) => {
                const target = navigationTargetFromEvent(item, Date.now());
                if (target.kind === "event") onOpenTarget(target, item);
                else onOpenTarget(target);
              },
            }
          : {})}
        onOpenActivity={openJournal}
        {...(demoAgents ? { demoAgents } : {})}
      />
      <OverviewProjectControls
        transport={transport}
        projectsDir={projectsDir}
        effectiveAttempt={effectiveAttempt}
        isLoaded={isLoaded}
        focusRequest={effectiveFocusRequest}
        refresh={refresh}
        onMutation={onMutation}
      />
      <OverviewSystemDetails
        daemon={systemDetailsDaemon}
        overview={displayedOverview}
        refresh={refresh}
      />
      <ParityOperationDrawer
        requireDiagnosticMode
        spaceId="overview"
        transport={transport}
        projectId={projectId}
      />
    </section>
  );
}
