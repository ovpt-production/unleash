// SPDX-License-Identifier: Apache-2.0

import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { Button, Dialog, DialogTrigger, Popover } from "react-aria-components";
import { Activity, ArrowRight, Cpu, RefreshCw, ShieldCheck, Wifi, WifiOff } from "lucide-react";
import { AiGuardBlockCta } from "../suite/AiGuardBlockCta";
import type { ConnectionNoticeState } from "../HomeConnectionNotice";
import { profilePage, type ProviderProfileRow } from "../../ipc/providerProfileViews";
import { isWorkspaceScopedMultiTenant, useRuntimeContext } from "../../ipc/runtimeContext";
import type { GuiQueryInput, QueryResponse, TransportAdapter } from "../../ipc/types";
import { useIpcRead } from "../../ipc/useIpcRead";
import {
  asOptionalRecord,
  asRecord,
  decodeRecordList,
  readOptionalNumber,
  readOptionalString,
  readString,
} from "../../spaces/shared";
import { HumanTime } from "./HumanTime";
import { t, useI18n } from "../../i18n";

const MAX_PROFILE_PAGES = 10;
const STALE_DIAGNOSTIC_MS = 15_000;

type HealthSummary = {
  readonly status: string;
  readonly mode: string;
  readonly deadLetterCount: number;
};

type GuardSummary = {
  readonly guardMode: string;
  readonly healthStatus: string;
};

type ActiveProfilesSummary = {
  readonly profiles: readonly ProviderProfileRow[];
  readonly hasMore: boolean;
};

function decodeHealth(value: unknown): HealthSummary {
  const rec = asRecord(value);
  return {
    status: readString(rec, "status", "unknown"),
    mode: readString(rec, "mode", "ready"),
    deadLetterCount: readOptionalNumber(rec, "dead_letter_count") ?? 0,
  };
}

function decodeGuard(value: unknown): GuardSummary {
  if (value === null || value === undefined) {
    return { guardMode: "unknown", healthStatus: "unknown" };
  }
  const rec = asRecord(value);
  return {
    guardMode: readString(rec, "guard_mode", "unknown"),
    healthStatus: readString(rec, "health_status", "unknown"),
  };
}

function decodePendingApprovalsCount(value: unknown): number {
  return decodeRecordList(value, ["items", "pending_unknown_actions"]).filter(
    (rec) => readOptionalString(rec, "state") === "approval_required",
  ).length;
}

function decodeActiveProfiles(value: unknown): ActiveProfilesSummary {
  const page = profilePage(value);
  return {
    profiles: page.profiles.filter((p) => p.subjectStatus !== "revoked"),
    hasMore: page.next !== null,
  };
}

async function loadAllProviderProfiles(
  transport: TransportAdapter,
  request: GuiQueryInput,
  isCurrent: () => boolean,
): Promise<QueryResponse> {
  const collected: unknown[] = [];
  const seenCursors = new Set<string>();
  let cursor: string | null = null;
  let lastResponse: QueryResponse | null = null;
  let hasMore = false;

  for (let pageIndex = 0; pageIndex < MAX_PROFILE_PAGES; pageIndex += 1) {
    const response = await transport.executeQuery("ListProviderProfiles", {
      project_id: request.project_id,
      payload: { limit: 50, after_profile_id: cursor },
    });
    lastResponse = response;
    if (!isCurrent()) {
      return response;
    }
    const parsed = profilePage(response.result);
    const root = asOptionalRecord(response.result);
    if (root && Array.isArray(root.profiles)) {
      for (const item of root.profiles as unknown[]) {
        collected.push(item);
      }
    }
    if (parsed.next === null || seenCursors.has(parsed.next)) {
      hasMore = false;
      break;
    }
    seenCursors.add(parsed.next);
    cursor = parsed.next;
    hasMore = pageIndex === MAX_PROFILE_PAGES - 1;
  }

  if (!lastResponse) {
    throw new Error(t("ui.components.ui.GlobalHealthPill.lecture_des_profils_modeles__b88ddf"));
  }
  return {
    ...lastResponse,
    result: {
      profiles: collected,
      next_after_profile_id: hasMore ? cursor : null,
    },
  };
}

const EMPTY_REQ: GuiQueryInput = { project_id: null, payload: {} };
const PROFILES_REQ: GuiQueryInput = {
  project_id: null,
  payload: { limit: 50, after_profile_id: null },
};

type HealthTone = "ok" | "warn" | "error";

function toneSeverity(tone: HealthTone): number {
  if (tone === "error") return 2;
  if (tone === "warn") return 1;
  return 0;
}

function formatLocalToneLabel(tone: HealthTone): string {
  switch (tone) {
    case "ok":
      return t("health.toneOk");
    case "warn":
      return t("health.toneWarn");
    case "error":
      return t("health.toneError");
  }
}

export function GlobalHealthPill({
  transport,
  connectionState,
  enabled,
  refreshSignal,
  healthChangeSignal = 0,
  sharedGuardHealth,
  connectionStatusSummary = null,
  connectionDetails,
  onReconnect,
}: {
  readonly transport: TransportAdapter;
  readonly connectionState: ConnectionNoticeState;
  readonly enabled: boolean;
  readonly refreshSignal: number;
  readonly healthChangeSignal?: number;
  readonly sharedGuardHealth?: "healthy" | "degraded" | "unavailable" | "unknown" | null;
  readonly connectionStatusSummary?: string | null;
  readonly connectionDetails?: ReactNode;
  readonly onReconnect?: () => void;
}) {
  const { t } = useI18n();
  const runtime = useRuntimeContext();
  const unleashTitleId = useId();
  const guardTitleId = useId();
  const modelsTitleId = useId();
  const [open, setOpen] = useState(false);
  const [localRefresh, setLocalRefresh] = useState(0);
  const [lastCheckedAtMs, setLastCheckedAtMs] = useState<number | null>(null);

  const enterpriseManaged =
    !runtime.allowLocalApiKeys ||
    runtime.remoteSession?.enterprise_policy_locked === true ||
    runtime.remoteSession?.auth_mode === "persistent_confined_ui" ||
    runtime.persistentWorkspace !== null;

  // AUD-P5-UNLEASH-012 + R2-V1-AUI-0875 : exécuter les sondes de santé dès que `enabled` est vrai
  // et réagir immédiatement aux changements détectés par la sonde autonome d'App (`healthChangeSignal`).
  // UNLEASH-UX-53 : réutiliser sharedGuardHealth quand App.tsx a déjà sondé ReadGuardHealth.
  const workspaceScoped = isWorkspaceScopedMultiTenant(runtime);
  const effectiveRefresh = refreshSignal + healthChangeSignal + localRefresh;
  const req = enabled ? EMPTY_REQ : null;
  const guardReq =
    enabled && !workspaceScoped && sharedGuardHealth === undefined ? EMPTY_REQ : null;
  const approvalsReq = enabled && !workspaceScoped ? EMPTY_REQ : null;
  const profilesReq = enabled && !workspaceScoped ? PROFILES_REQ : null;

  useEffect(() => {
    if (!open || !enabled) {
      return;
    }
    const timer = window.setInterval(() => {
      setLocalRefresh((n) => n + 1);
    }, STALE_DIAGNOSTIC_MS);
    return () => {
      window.clearInterval(timer);
    };
  }, [enabled, open]);

  const healthRead = useIpcRead(transport, "GetHealth", req, decodeHealth, effectiveRefresh);
  const guardRead = useIpcRead(
    transport,
    "ReadGuardHealth",
    guardReq,
    decodeGuard,
    effectiveRefresh,
  );
  const approvalsRead = useIpcRead(
    transport,
    "InspectRecovery",
    approvalsReq,
    decodePendingApprovalsCount,
    effectiveRefresh,
  );
  const profilesRead = useIpcRead(
    transport,
    "ListProviderProfiles",
    profilesReq,
    decodeActiveProfiles,
    effectiveRefresh,
    loadAllProviderProfiles,
  );

  const probesSettled =
    enabled &&
    healthRead.state !== "loading" &&
    (approvalsReq === null || approvalsRead.state !== "loading") &&
    (profilesReq === null || profilesRead.state !== "loading") &&
    (guardReq === null || guardRead.state !== "loading");
  const anyProbeErrored =
    enabled &&
    (healthRead.state === "error" ||
      (approvalsReq !== null && approvalsRead.state === "error") ||
      (profilesReq !== null && profilesRead.state === "error") ||
      (guardReq !== null && guardRead.state === "error") ||
      (sharedGuardHealth !== undefined && sharedGuardHealth === "unavailable"));

  useEffect(() => {
    if (probesSettled && !anyProbeErrored) {
      setLastCheckedAtMs(Date.now());
    }
  }, [
    anyProbeErrored,
    probesSettled,
    effectiveRefresh,
    healthRead.state,
    approvalsRead.state,
    profilesRead.state,
    guardRead.state,
  ]);

  const summary = useMemo(() => {
    const healthData =
      healthRead.state === "ready" ? healthRead.data : (healthRead.previousData ?? null);
    let unleashTone: HealthTone;
    let unleashLabel: string;
    if (connectionState === "disconnected") {
      unleashTone = "error";
      unleashLabel = t("ui.components.ui.GlobalHealthPill.service_hors_ligne_7a625a");
    } else if (connectionState === "connecting") {
      unleashTone = "warn";
      unleashLabel = t("ui.components.ui.GlobalHealthPill.connexion_en_cours_b21b2f");
    } else if (connectionState === "daemon non prêt") {
      unleashTone = "warn";
      unleashLabel = t("ui.components.HomeConnectionNotice.service_en_transition_d555b2");
    } else if (enabled && healthRead.state === "error") {
      unleashTone = "error";
      unleashLabel = t("ui.components.ui.GlobalHealthPill.etat_du_service_indisponible_94945e");
    } else if (enabled && healthRead.state === "loading" && !healthData) {
      unleashTone = "warn";
      unleashLabel = t("auth.verifying");
    } else if (!healthData) {
      unleashTone = "warn";
      unleashLabel = t("ui.components.ui.GlobalHealthPill.etat_non_verifie_9364d8");
    } else if (healthData.status === "degraded" || healthData.deadLetterCount > 0) {
      unleashTone = "warn";
      unleashLabel =
        healthData.deadLetterCount > 0
          ? t("ui.components.ui.GlobalHealthPill.service_degrade_p0_p1_319bda", {
              p0: String(healthData.deadLetterCount),
              p1:
                healthData.deadLetterCount > 1
                  ? t("health.incidentPlural")
                  : t("health.incidentSingular"),
            })
          : t("ui.components.ui.GlobalHealthPill.service_degrade_a826ac");
    } else if (
      healthData.status === "healthy" ||
      healthData.status === "ok" ||
      healthData.status === "ready"
    ) {
      unleashTone = "ok";
      unleashLabel = t("ui.components.WorkflowRunPanel.operationnel_f4036a");
    } else {
      unleashTone = "warn";
      unleashLabel = t("ui.components.ui.GlobalHealthPill.etat_du_service_inconnu_013f96");
    }

    const approvalsErrored = approvalsReq !== null && approvalsRead.state === "error";
    const approvalsLoading =
      approvalsReq !== null &&
      approvalsRead.state === "loading" &&
      approvalsRead.previousData === undefined;
    const pendingApprovals =
      approvalsReq === null
        ? 0
        : approvalsRead.state === "ready"
          ? approvalsRead.data
          : (approvalsRead.previousData ?? null);

    const usingSharedGuard = sharedGuardHealth !== undefined;
    const guardData = usingSharedGuard
      ? {
          guardMode: runtime.persistentWorkspace ? "required_fail_closed" : "broker_only",
          healthStatus: sharedGuardHealth ?? "unknown",
        }
      : guardReq === null
        ? null
        : guardRead.state === "ready"
          ? guardRead.data
          : (guardRead.previousData ?? null);
    const guardLoading =
      !usingSharedGuard && guardReq !== null && guardRead.state === "loading" && guardData === null;
    const guardProbeFailed = usingSharedGuard
      ? sharedGuardHealth === "unavailable"
      : guardReq !== null && guardRead.state === "error";
    const guardStatusUnknown =
      !workspaceScoped &&
      !guardProbeFailed &&
      !guardLoading &&
      (guardData === null || guardData.healthStatus === "unknown");

    // AUI-3447 : évaluer séparément la santé de la garde et les validations en attente,
    // puis conserver la gravité maximale et afficher les deux signaux sans masquage.
    let guardHealthTone: HealthTone;
    let guardHealthLabel: string;
    if (workspaceScoped && !usingSharedGuard) {
      guardHealthTone = "ok";
      guardHealthLabel = t("workspaceScope.guardIsolated");
    } else if (guardProbeFailed) {
      guardHealthTone = "error";
      guardHealthLabel = t("ui.components.ui.GlobalHealthPill.sante_de_la_garde_indisponib_376be1");
    } else if (guardLoading) {
      guardHealthTone = "warn";
      guardHealthLabel = t("ui.components.ui.GlobalHealthPill.verification_de_la_garde_f594c5");
    } else if (guardStatusUnknown) {
      guardHealthTone = "warn";
      guardHealthLabel = t("ui.components.ui.GlobalHealthPill.etat_de_la_garde_inconnu_786c36");
    } else if (guardData && guardData.guardMode !== "broker_only") {
      if (guardData.healthStatus === "healthy") {
        guardHealthTone = "ok";
        guardHealthLabel = t("ui.components.ui.GlobalHealthPill.garde_externe_active_f24125");
      } else {
        guardHealthTone = "error";
        guardHealthLabel = t("ui.components.ui.GlobalHealthPill.garde_externe_a_verifier_2ea63c");
      }
    } else {
      guardHealthTone = "ok";
      guardHealthLabel = t("ui.components.ui.GlobalHealthPill.protection_locale_active_d4fe85");
    }

    // R2-V1-AUI-0876 : ne jamais masquer une erreur courante d'approvalsRead derrière un ancien compteur positif.
    let approvalsTone: HealthTone = "ok";
    let approvalsLabel: string | null = null;
    if (approvalsErrored) {
      approvalsTone = "warn";
      approvalsLabel =
        approvalsRead.previousData !== undefined && approvalsRead.previousData > 0
          ? t("ui.components.ui.GlobalHealthPill.approbations_indisponibles_d_175087", {
              p0: String(approvalsRead.previousData),
            })
          : t("health.approvalsUnavailable");
    } else if (pendingApprovals !== null && pendingApprovals > 0) {
      approvalsTone = "warn";
      approvalsLabel =
        pendingApprovals > 1
          ? t("health.pendingApprovalsPlural", { count: String(pendingApprovals) })
          : t("health.pendingApprovalsSingular", { count: String(pendingApprovals) });
    } else if (approvalsLoading) {
      approvalsTone = "warn";
      approvalsLabel = t("ui.components.ui.GlobalHealthPill.verification_des_approbation_126b86");
    }

    const guardTone: HealthTone =
      toneSeverity(guardHealthTone) >= toneSeverity(approvalsTone)
        ? guardHealthTone
        : approvalsTone;
    const guardLabel =
      guardHealthTone !== "ok" && approvalsLabel !== null
        ? `${guardHealthLabel} · ${approvalsLabel}`
        : (approvalsLabel ?? guardHealthLabel);

    const profilesCatalog =
      profilesRead.state === "ready"
        ? profilesRead.data
        : (profilesRead.previousData ?? { profiles: [], hasMore: false });
    const profiles = profilesCatalog.profiles;
    const hasMoreProfiles = profilesCatalog.hasMore;
    // AUI-4509 : un profil suspendu ne doit jamais être compté comme modèle prêt.
    const activeProfiles = profiles.filter((p) => p.subjectStatus !== "suspended");
    const suspendedProfilesCount = profiles.length - activeProfiles.length;
    const readyProfiles = activeProfiles.filter(
      (p) => p.qualification === "qualified" || p.qualification === "ready",
    );
    const distinctReadyModels = new Set(readyProfiles.map((p) => `${p.provider}:${p.model}`)).size;

    let modelsTone: HealthTone;
    let modelsLabel: string;
    if (workspaceScoped && profilesReq === null) {
      modelsTone = "ok";
      modelsLabel = t("workspaceScope.modelsIsolated");
    } else if (enterpriseManaged) {
      if (enabled && profilesRead.state === "error") {
        modelsTone = "warn";
        modelsLabel =
          distinctReadyModels > 0
            ? t("ui.components.ui.GlobalHealthPill.catalogue_des_modeles_entrep_35aec3")
            : t("ui.components.ui.GlobalHealthPill.catalogue_des_modeles_entrep_18b901");
      } else if (runtime.hasAifmConfigured || distinctReadyModels > 0) {
        modelsTone = "ok";
        modelsLabel =
          distinctReadyModels > 0
            ? hasMoreProfiles
              ? distinctReadyModels > 1
                ? t("health.enterpriseModelsAtLeastPlural", { count: String(distinctReadyModels) })
                : t("health.enterpriseModelsAtLeastSingular", {
                    count: String(distinctReadyModels),
                  })
              : distinctReadyModels > 1
                ? t("health.enterpriseModelsPlural", { count: String(distinctReadyModels) })
                : t("health.enterpriseModelsSingular", { count: String(distinctReadyModels) })
            : t("banner.modelsActive");
      } else if (enabled && profilesRead.state === "loading" && !profilesRead.previousData) {
        modelsTone = "warn";
        modelsLabel = t("ui.components.ui.GlobalHealthPill.verification_des_modeles_ent_55e847");
      } else {
        modelsTone = "warn";
        modelsLabel = t("ui.components.ui.GlobalHealthPill.modeles_geres_par_votre_entr_f9b55e");
      }
    } else if (enabled && profilesRead.state === "error") {
      modelsTone = "error";
      modelsLabel = t("ui.components.ui.GlobalHealthPill.catalogue_des_modeles_indisp_bf3b7b");
    } else if (enabled && profilesRead.state === "loading" && !profilesRead.previousData) {
      modelsTone = "warn";
      modelsLabel = t("banner.modelsChecking");
    } else if (distinctReadyModels > 0) {
      modelsTone = "ok";
      if (hasMoreProfiles) {
        modelsLabel =
          distinctReadyModels > 1
            ? t("health.modelsAtLeastPlural", { count: String(distinctReadyModels) })
            : t("health.modelsAtLeastSingular", { count: String(distinctReadyModels) });
      } else if (readyProfiles.length > distinctReadyModels) {
        modelsLabel =
          distinctReadyModels > 1
            ? t("health.modelsWithProfilesPlural", {
                count: String(distinctReadyModels),
                profiles: String(readyProfiles.length),
              })
            : t("health.modelsWithProfilesSingular", {
                count: String(distinctReadyModels),
                profiles: String(readyProfiles.length),
              });
      } else {
        modelsLabel =
          distinctReadyModels > 1
            ? t("health.modelsPlural", { count: String(distinctReadyModels) })
            : t("health.modelsSingular", { count: String(distinctReadyModels) });
      }
    } else if (hasMoreProfiles) {
      modelsTone = "warn";
      modelsLabel = t("ui.components.ui.GlobalHealthPill.aucun_modele_pret_sur_les_pr_49462e");
    } else if (activeProfiles.length > 0) {
      modelsTone = "warn";
      modelsLabel =
        activeProfiles.length > 1
          ? t("health.profilesToVerifyPlural", { count: String(activeProfiles.length) })
          : t("health.profilesToVerifySingular", { count: String(activeProfiles.length) });
    } else if (suspendedProfilesCount > 0) {
      modelsTone = "warn";
      modelsLabel =
        suspendedProfilesCount > 1
          ? t("health.profilesSuspendedPlural", { count: String(suspendedProfilesCount) })
          : t("health.profilesSuspendedSingular", { count: String(suspendedProfilesCount) });
    } else {
      modelsTone = "warn";
      modelsLabel = t("ui.components.ui.GlobalHealthPill.aucun_modele_configure_10bdd7");
    }

    // AUI-4729 : refléter la reconnexion du flux SSE Web dans le bilan global.
    const webStreamReconnecting = runtime.runtimeMode === "web" && !runtime.sseConnected;
    const overallTone: HealthTone =
      unleashTone === "error" || guardTone === "error" || modelsTone === "error"
        ? "error"
        : unleashTone === "warn" ||
            guardTone === "warn" ||
            modelsTone === "warn" ||
            webStreamReconnecting
          ? "warn"
          : "ok";

    return {
      overallTone,
      unleashTone,
      unleashLabel,
      guardTone,
      guardLabel,
      pendingApprovals: pendingApprovals ?? 0,
      modelsTone,
      modelsLabel,
      totalProfiles: profiles.length,
      webStreamReconnecting,
      hasProbeError: anyProbeErrored,
    };
  }, [
    anyProbeErrored,
    approvalsRead,
    approvalsReq,
    connectionState,
    enabled,
    enterpriseManaged,
    guardRead,
    guardReq,
    healthRead,
    profilesRead,
    profilesReq,
    runtime.hasAifmConfigured,
    runtime.persistentWorkspace,
    runtime.runtimeMode,
    runtime.sseConnected,
    sharedGuardHealth,
    t,
    workspaceScoped,
  ]);

  const aiGuardProvidersUrl = runtime.remoteSession?.ai_guard_providers_url ?? null;
  const unauthenticatedRemote = runtime.remoteSession?.unauthenticated_remote_warning === true;
  const webAccessLabel = unauthenticatedRemote
    ? t("ui.components.ui.GlobalHealthPill.acces_web_distant_sans_authe_0c869b")
    : runtime.remoteSession
      ? runtime.remoteSession.remote_mode
        ? runtime.remoteSession.authenticated
          ? t("ui.components.ui.GlobalHealthPill.acces_web_distant_authentifi_fd264b")
          : t("ui.components.ui.GlobalHealthPill.acces_web_distant_non_authen_c4f9bc")
        : runtime.remoteSession.auth_mode === "none"
          ? t("ui.components.ui.GlobalHealthPill.acces_web_local_sans_authent_1224e7")
          : t("ui.components.ui.GlobalHealthPill.acces_web_local_authentifie_4ea873")
      : t("ui.components.ui.GlobalHealthPill.acces_web_0231f7");

  const handleOpenChange = (nextOpen: boolean): void => {
    setOpen(nextOpen);
    if (nextOpen && enabled && lastCheckedAtMs !== null) {
      const isStale = Date.now() - lastCheckedAtMs >= STALE_DIAGNOSTIC_MS;
      if (isStale) {
        setLocalRefresh((n) => n + 1);
      }
    }
  };

  const pillButtonRef = useRef<HTMLButtonElement | null>(null);
  const pillTitle = connectionStatusSummary
    ? t("ui.components.ui.GlobalHealthPill.sante_globale_p0_066d5b", {
        p0: connectionStatusSummary,
      })
    : t("ui.components.ui.GlobalHealthPill.sante_globale_p0_5176e6", { p0: summary.unleashLabel });

  useEffect(() => {
    if (pillButtonRef.current) {
      pillButtonRef.current.title = pillTitle;
    }
  }, [pillTitle]);

  return (
    <DialogTrigger isOpen={open} onOpenChange={handleOpenChange}>
      <Button
        ref={pillButtonRef}
        className="ui-health-pill"
        data-testid="global-health-pill"
        data-tone={summary.overallTone}
        data-connection-state={connectionState}
        aria-label={t("health.ariaLabel", {
          conn: connectionStatusSummary ? ` (${connectionStatusSummary})` : "",
          unleash: summary.unleashLabel,
          guard: summary.guardLabel,
          models: summary.modelsLabel,
          stream: summary.webStreamReconnecting ? t("health.streamReconnectingSuffix") : "",
        })}
      >
        {connectionState === "disconnected" ? (
          <WifiOff size={14} strokeWidth={2} className="ui-health-icon" aria-hidden="true" />
        ) : connectionState === "connecting" || connectionState === "daemon non prêt" ? (
          <RefreshCw size={14} strokeWidth={2} className="ui-health-icon" aria-hidden="true" />
        ) : (
          <Wifi size={14} strokeWidth={2} className="ui-health-icon" aria-hidden="true" />
        )}
        <span className="ui-health-dot" data-tone={summary.overallTone} aria-hidden="true" />
        <span className="ui-health-pill-text">
          {t("ui.components.ui.GlobalHealthPill.sante_363690")}
        </span>
        {connectionStatusSummary ? (
          <span
            className={`sr-only badge ${
              connectionState === "connected"
                ? "badge-success"
                : connectionState === "disconnected"
                  ? "badge-danger"
                  : "badge-attention"
            }`}
            aria-live="polite"
            data-testid="connection-status-badge"
            data-status-label={connectionStatusSummary}
          >
            {connectionStatusSummary}
          </span>
        ) : null}
      </Button>
      <Popover className="ui-health-popover-shell" placement="bottom end" offset={8}>
        <Dialog
          className="ui-health-popover"
          aria-label={t("ui.components.ui.GlobalHealthPill.diagnostic_de_sante_global_835db7")}
          data-testid="global-health-popover"
        >
          <header className="ui-health-header" data-testid="global-health-pill-nav-item-l609">
            <div className="ui-health-popover-head">
              <h2 className="ui-health-title">
                {t("ui.components.ui.GlobalHealthPill.sante_de_votre_environnement_9a4b45")}
              </h2>
              <span className="ui-health-overall-badge" data-tone={summary.overallTone}>
                <span
                  className="ui-health-dot"
                  data-tone={summary.overallTone}
                  aria-hidden="true"
                />
                <span>
                  {summary.overallTone === "ok"
                    ? t("health.overallOk")
                    : summary.overallTone === "warn"
                      ? t("health.overallWarn")
                      : t("health.overallError")}
                </span>
              </span>
            </div>
            <div
              className="ui-health-meta"
              data-testid="global-health-freshness"
              data-stale={summary.hasProbeError ? "true" : undefined}
            >
              <span
                className="ui-health-freshness-text"
                role={summary.hasProbeError ? "status" : undefined}
              >
                {summary.hasProbeError ? (
                  lastCheckedAtMs !== null ? (
                    <>
                      {t("ui.components.ui.GlobalHealthPill.lecture_en_erreur_fraicheur__bf4bdf")}{" "}
                      <HumanTime value={lastCheckedAtMs} />)
                    </>
                  ) : (
                    t("ui.components.ui.GlobalHealthPill.lecture_en_erreur_fraicheur__515690")
                  )
                ) : lastCheckedAtMs !== null ? (
                  <>
                    {t("ui.components.ui.GlobalHealthPill.derniere_verification_1f1732")}{" "}
                    <HumanTime value={lastCheckedAtMs} />
                  </>
                ) : enabled ? (
                  t("auth.verifying")
                ) : (
                  t("ui.components.ui.GlobalHealthPill.diagnostic_en_veille_a50502")
                )}
              </span>
              {enabled ? (
                <Button
                  className="ui-health-refresh-btn"
                  data-testid="global-health-refresh"
                  aria-label={t(
                    "ui.components.ui.GlobalHealthPill.actualiser_le_diagnostic_glo_1060d9",
                  )}
                  onPress={() => {
                    setLocalRefresh((n) => n + 1);
                  }}
                >
                  <RefreshCw size={13} strokeWidth={2} aria-hidden="true" />
                  <span>{t("ui.components.HierarchyPanel.actualiser_9d3b2a")}</span>
                </Button>
              ) : null}
            </div>
          </header>

          <ul className="ui-health-list">
            <li
              className="ui-health-row"
              data-testid="global-health-status-unleash"
              data-tone={summary.unleashTone}
            >
              <span
                className="ui-health-row-icon"
                data-tone={summary.unleashTone}
                aria-hidden="true"
              >
                <Activity size={16} strokeWidth={1.85} />
              </span>
              <div className="ui-health-row-body">
                <div className="ui-health-row-head">
                  <strong id={unleashTitleId} className="ui-health-row-title">
                    {t("shell.serviceUnleash")}
                  </strong>
                  <span
                    className="ui-health-row-tone"
                    data-tone={summary.unleashTone}
                    data-testid="global-health-tone-unleash"
                  >
                    <span
                      className="ui-health-dot"
                      data-tone={summary.unleashTone}
                      aria-hidden="true"
                    />
                    <span>{formatLocalToneLabel(summary.unleashTone)}</span>
                  </span>
                </div>
                <span className="ui-health-row-desc">{summary.unleashLabel}</span>
              </div>
              {connectionState === "disconnected" || summary.unleashTone === "error" ? (
                <Button
                  className="control-button ui-health-jump"
                  data-testid="global-health-reconnect"
                  aria-label={t(
                    "ui.components.ui.GlobalHealthPill.reessayer_la_connexion_servi_09c07e",
                  )}
                  aria-describedby={unleashTitleId}
                  onPress={() => {
                    setOpen(false);
                    if (onReconnect) {
                      onReconnect();
                    } else {
                      setLocalRefresh((n) => n + 1);
                    }
                  }}
                >
                  <RefreshCw size={12} strokeWidth={2} aria-hidden="true" />
                  <span>{t("errorBoundary.retry")}</span>
                </Button>
              ) : null}
            </li>

            <li
              className="ui-health-row"
              data-testid="global-health-status-guard"
              data-tone={summary.guardTone}
            >
              <span className="ui-health-row-icon" data-tone={summary.guardTone} aria-hidden="true">
                <ShieldCheck size={16} strokeWidth={1.85} />
              </span>
              <div className="ui-health-row-body">
                <div className="ui-health-row-head">
                  <strong id={guardTitleId} className="ui-health-row-title">
                    {t("ui.components.ui.GlobalHealthPill.garde_de_securite_794648")}
                  </strong>
                  <span
                    className="ui-health-row-tone"
                    data-tone={summary.guardTone}
                    data-testid="global-health-tone-guard"
                  >
                    <span
                      className="ui-health-dot"
                      data-tone={summary.guardTone}
                      aria-hidden="true"
                    />
                    <span>{formatLocalToneLabel(summary.guardTone)}</span>
                  </span>
                </div>
                <span className="ui-health-row-desc">{summary.guardLabel}</span>
              </div>
              <Button
                className="control-button ui-health-jump"
                aria-label={t("ui.components.ui.GlobalHealthPill.ouvrir_garde_de_securite_e8dbac")}
                aria-describedby={guardTitleId}
                onPress={() => {
                  setOpen(false);
                  runtime.openSecurityGuard();
                }}
                data-testid="global-health-pill-btn-ouvrir-garde-de-securite"
              >
                <span>{t("ui.components.HierarchyPanel.ouvrir_42c077")}</span>
                <ArrowRight size={13} strokeWidth={2} aria-hidden="true" />
              </Button>
            </li>

            <li
              className="ui-health-row"
              data-testid="global-health-status-models"
              data-tone={summary.modelsTone}
            >
              <span
                className="ui-health-row-icon"
                data-tone={summary.modelsTone}
                aria-hidden="true"
              >
                <Cpu size={16} strokeWidth={1.85} />
              </span>
              <div className="ui-health-row-body">
                <div className="ui-health-row-head">
                  <strong id={modelsTitleId} className="ui-health-row-title">
                    {t("ui.components.ui.GlobalHealthPill.modeles_ia_efc4e1")}
                  </strong>
                  <span
                    className="ui-health-row-tone"
                    data-tone={summary.modelsTone}
                    data-testid="global-health-tone-models"
                  >
                    <span
                      className="ui-health-dot"
                      data-tone={summary.modelsTone}
                      aria-hidden="true"
                    />
                    <span>{formatLocalToneLabel(summary.modelsTone)}</span>
                  </span>
                </div>
                <span className="ui-health-row-desc">{summary.modelsLabel}</span>
              </div>
              {enterpriseManaged ? (
                aiGuardProvidersUrl ? (
                  <a
                    href={aiGuardProvidersUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="control-button ui-health-jump"
                    data-testid="global-health-enterprise-providers-link"
                    aria-label={t("ui.components.ui.GlobalHealthPill.ai_guard_modeles_ia_8e33a0")}
                    aria-describedby={modelsTitleId}
                    onClick={() => {
                      setOpen(false);
                    }}
                  >
                    <span>AI-Guard</span>
                    <ArrowRight size={13} strokeWidth={2} aria-hidden="true" />
                  </a>
                ) : (
                  <Button
                    className="control-button ui-health-jump"
                    aria-describedby={modelsTitleId}
                    onPress={() => {
                      setOpen(false);
                      runtime.openProviderSettings?.();
                    }}
                    data-testid="global-health-pill-btn-item-l824"
                  >
                    <span>{t("ui.components.ui.GlobalHealthPill.consulter_48eb49")}</span>
                    <ArrowRight size={13} strokeWidth={2} aria-hidden="true" />
                  </Button>
                )
              ) : (
                <Button
                  className="control-button ui-health-jump"
                  aria-describedby={modelsTitleId}
                  {...(summary.totalProfiles > 0
                    ? {}
                    : {
                        "aria-label": t(
                          "ui.components.ui.GlobalHealthPill.ajouter_modeles_ia_5fb9a9",
                        ),
                      })}
                  isDisabled={
                    runtime.remoteSession?.read_only === true && summary.totalProfiles === 0
                  }
                  onPress={() => {
                    setOpen(false);
                    if (summary.totalProfiles > 0 || runtime.remoteSession?.read_only === true) {
                      (runtime.openProviderSettings ?? runtime.openProviderWizard)();
                    } else {
                      runtime.openProviderWizard();
                    }
                  }}
                  data-testid="global-health-pill-btn-item-l837"
                >
                  <span>
                    {summary.totalProfiles > 0
                      ? t("ui.components.ui.GlobalHealthPill.gerer_c6fe5d")
                      : t("ui.components.ui.GlobalHealthPill.ajouter_87c57e")}
                  </span>
                  <ArrowRight size={13} strokeWidth={2} aria-hidden="true" />
                </Button>
              )}
            </li>
          </ul>

          {enterpriseManaged ? (
            <div className="ui-health-quota-card" data-testid="enterprise-quota-summary">
              <strong className="ui-health-connection-heading">
                {t("m321.budgets.enterpriseQuotaTitle")}
              </strong>
              <p className="ui-health-quota-hint">{t("m321.budgets.enterpriseQuotaHint")}</p>
              <AiGuardBlockCta kind="quota" compact />
            </div>
          ) : null}

          {runtime.runtimeMode === "web" ? (
            <div
              className="ui-health-web-footer"
              data-testid="global-health-web-footer"
              data-tone={runtime.sseConnected ? "ok" : "warn"}
              data-unauthenticated-warning={unauthenticatedRemote ? "true" : undefined}
            >
              <Wifi
                size={14}
                strokeWidth={2}
                className="ui-health-web-footer-icon"
                aria-hidden="true"
              />
              <span className="ui-health-web-footer-text">
                {webAccessLabel} {t("ui.components.ui.GlobalHealthPill.flux_temps_reel_a70d09")}{" "}
                {runtime.sseConnected
                  ? t("ui.components.ui.GlobalHealthPill.synchronise_7b168d")
                  : t("health.reconnecting")}
              </span>
            </div>
          ) : null}

          {connectionDetails ? (
            <div
              className="ui-health-connection-section"
              data-testid="global-health-connection-details"
            >
              <strong className="ui-health-connection-heading">
                {t("health.connectionSectionTitle")}
              </strong>
              {connectionDetails}
            </div>
          ) : null}
        </Dialog>
      </Popover>
    </DialogTrigger>
  );
}
