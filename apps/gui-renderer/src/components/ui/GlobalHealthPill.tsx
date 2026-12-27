// SPDX-License-Identifier: Apache-2.0

import { useEffect, useMemo, useState } from "react";
import { Button, Dialog, DialogTrigger, Popover } from "react-aria-components";
import { Activity, ArrowRight, Cpu, RefreshCw, ShieldCheck, Wifi } from "lucide-react";
import type { ConnectionNoticeState } from "../HomeConnectionNotice";
import { profilePage, type ProviderProfileRow } from "../../ipc/providerProfileViews";
import { useRuntimeContext } from "../../ipc/runtimeContext";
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
    throw new Error("Lecture des profils modèles incomplète");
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

export function GlobalHealthPill({
  transport,
  connectionState,
  enabled,
  refreshSignal,
  sharedGuardHealth,
}: {
  readonly transport: TransportAdapter;
  readonly connectionState: ConnectionNoticeState;
  readonly enabled: boolean;
  readonly refreshSignal: number;
  readonly sharedGuardHealth?: "healthy" | "degraded" | "unavailable" | "unknown" | null;
}) {
  const runtime = useRuntimeContext();
  const [open, setOpen] = useState(false);
  const [localRefresh, setLocalRefresh] = useState(0);
  const [lastCheckedAtMs, setLastCheckedAtMs] = useState<number | null>(null);

  const enterpriseManaged =
    !runtime.allowLocalApiKeys ||
    runtime.remoteSession?.enterprise_policy_locked === true ||
    runtime.remoteSession?.auth_mode === "persistent_confined_ui" ||
    runtime.persistentWorkspace !== null;

  // AUD-P5-UNLEASH-012 : exécuter les sondes de santé dès que `enabled` est vrai
  // (jamais uniquement quand le popover est ouvert), afin que la pastille reflète
  // immédiatement une panne de garde ou des validations en attente.
  // UNLEASH-UX-53 : réutiliser sharedGuardHealth quand App.tsx a déjà sondé ReadGuardHealth.
  const effectiveRefresh = refreshSignal + localRefresh;
  const req = enabled ? EMPTY_REQ : null;
  const guardReq = enabled && sharedGuardHealth === undefined ? EMPTY_REQ : null;
  const profilesReq = enabled ? PROFILES_REQ : null;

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
    req,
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
    approvalsRead.state !== "loading" &&
    profilesRead.state !== "loading" &&
    (guardReq === null || guardRead.state !== "loading");

  useEffect(() => {
    if (probesSettled) {
      setLastCheckedAtMs(Date.now());
    }
  }, [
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
      unleashLabel = "Service hors ligne";
    } else if (connectionState === "connecting") {
      unleashTone = "warn";
      unleashLabel = "Connexion en cours";
    } else if (connectionState === "daemon non prêt") {
      unleashTone = "warn";
      unleashLabel = "Service en transition";
    } else if (enabled && healthRead.state === "error") {
      unleashTone = "error";
      unleashLabel = "État du service indisponible";
    } else if (enabled && healthRead.state === "loading" && !healthData) {
      unleashTone = "warn";
      unleashLabel = "Vérification en cours…";
    } else if (!healthData) {
      unleashTone = "warn";
      unleashLabel = "État non vérifié";
    } else if (healthData.status === "degraded" || healthData.deadLetterCount > 0) {
      unleashTone = "warn";
      unleashLabel = "Service dégradé";
    } else if (
      healthData.status === "healthy" ||
      healthData.status === "ok" ||
      healthData.status === "ready"
    ) {
      unleashTone = "ok";
      unleashLabel = "Opérationnel";
    } else {
      unleashTone = "warn";
      unleashLabel = "État du service inconnu";
    }

    const approvalsErrored = enabled && approvalsRead.state === "error";
    const approvalsLoading =
      enabled && approvalsRead.state === "loading" && approvalsRead.previousData === undefined;
    const pendingApprovals =
      approvalsRead.state === "ready" ? approvalsRead.data : (approvalsRead.previousData ?? null);

    const usingSharedGuard = sharedGuardHealth !== undefined;
    const guardData = usingSharedGuard
      ? {
          guardMode: runtime.persistentWorkspace ? "required_fail_closed" : "broker_only",
          healthStatus: sharedGuardHealth ?? "unknown",
        }
      : guardRead.state === "ready"
        ? guardRead.data
        : (guardRead.previousData ?? null);
    const guardLoading =
      !usingSharedGuard && enabled && guardRead.state === "loading" && guardData === null;
    const guardProbeFailed = usingSharedGuard
      ? sharedGuardHealth === "unavailable"
      : enabled && guardRead.state === "error";
    const guardStatusUnknown =
      !guardProbeFailed &&
      !guardLoading &&
      (guardData === null || guardData.healthStatus === "unknown");

    let guardTone: HealthTone;
    let guardLabel: string;
    if (guardProbeFailed) {
      guardTone = "error";
      guardLabel = "Santé de la garde indisponible";
    } else if (guardLoading) {
      guardTone = "warn";
      guardLabel = "Vérification de la garde…";
    } else if (pendingApprovals !== null && pendingApprovals > 0) {
      guardTone = "warn";
      guardLabel = `${String(pendingApprovals)} ${pendingApprovals > 1 ? "validations en attente" : "validation en attente"}`;
    } else if (approvalsErrored) {
      guardTone = "warn";
      guardLabel = "Approbations indisponibles";
    } else if (approvalsLoading) {
      guardTone = "warn";
      guardLabel = "Vérification des approbations…";
    } else if (guardStatusUnknown) {
      guardTone = "warn";
      guardLabel = "État de la garde inconnu";
    } else if (guardData && guardData.guardMode !== "broker_only") {
      if (guardData.healthStatus === "healthy") {
        guardTone = "ok";
        guardLabel = "Garde externe active";
      } else {
        guardTone = "error";
        guardLabel = "Garde externe à vérifier";
      }
    } else {
      guardTone = "ok";
      guardLabel = "Protection locale active";
    }

    const profilesCatalog =
      profilesRead.state === "ready"
        ? profilesRead.data
        : (profilesRead.previousData ?? { profiles: [], hasMore: false });
    const profiles = profilesCatalog.profiles;
    const hasMoreProfiles = profilesCatalog.hasMore;
    const readyProfiles = profiles.filter(
      (p) => p.qualification === "qualified" || p.qualification === "ready",
    );
    const distinctReadyModels = new Set(readyProfiles.map((p) => `${p.provider}:${p.model}`)).size;

    let modelsTone: HealthTone;
    let modelsLabel: string;
    if (enterpriseManaged) {
      if (runtime.hasAifmConfigured || distinctReadyModels > 0) {
        modelsTone = "ok";
        modelsLabel =
          distinctReadyModels > 0
            ? hasMoreProfiles
              ? `Au moins ${String(distinctReadyModels)} ${distinctReadyModels > 1 ? "modèles entreprise prêts" : "modèle entreprise prêt"}`
              : `${String(distinctReadyModels)} ${distinctReadyModels > 1 ? "modèles entreprise prêts" : "modèle entreprise prêt"}`
            : "Modèles entreprise actifs";
      } else if (enabled && profilesRead.state === "error") {
        modelsTone = "warn";
        modelsLabel = "Catalogue des modèles entreprise indisponible";
      } else if (enabled && profilesRead.state === "loading" && !profilesRead.previousData) {
        modelsTone = "warn";
        modelsLabel = "Vérification des modèles entreprise…";
      } else {
        modelsTone = "warn";
        modelsLabel = "Modèles gérés par votre entreprise";
      }
    } else if (enabled && profilesRead.state === "error") {
      modelsTone = "error";
      modelsLabel = "Catalogue des modèles indisponible";
    } else if (enabled && profilesRead.state === "loading" && !profilesRead.previousData) {
      modelsTone = "warn";
      modelsLabel = "Vérification des modèles…";
    } else if (distinctReadyModels > 0) {
      modelsTone = "ok";
      if (hasMoreProfiles) {
        modelsLabel = `Au moins ${String(distinctReadyModels)} ${distinctReadyModels > 1 ? "modèles prêts" : "modèle prêt"} (liste partielle)`;
      } else if (readyProfiles.length > distinctReadyModels) {
        modelsLabel = `${String(distinctReadyModels)} ${distinctReadyModels > 1 ? "modèles prêts" : "modèle prêt"} (${String(readyProfiles.length)} profils)`;
      } else {
        modelsLabel = `${String(distinctReadyModels)} ${distinctReadyModels > 1 ? "modèles prêts" : "modèle prêt"}`;
      }
    } else if (hasMoreProfiles) {
      modelsTone = "warn";
      modelsLabel = "Aucun modèle prêt sur les premières pages (liste partielle)";
    } else if (profiles.length > 0) {
      modelsTone = "warn";
      modelsLabel = `${String(profiles.length)} ${profiles.length > 1 ? "profils à vérifier" : "profil à vérifier"}`;
    } else {
      modelsTone = "warn";
      modelsLabel = "Aucun modèle configuré";
    }

    const overallTone: HealthTone =
      unleashTone === "error" || guardTone === "error" || modelsTone === "error"
        ? "error"
        : unleashTone === "warn" || guardTone === "warn" || modelsTone === "warn"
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
    };
  }, [
    approvalsRead,
    connectionState,
    enabled,
    enterpriseManaged,
    guardRead,
    healthRead,
    profilesRead,
    runtime.hasAifmConfigured,
    runtime.persistentWorkspace,
    sharedGuardHealth,
  ]);

  const aiGuardProvidersUrl = runtime.remoteSession?.ai_guard_providers_url ?? null;
  const unauthenticatedRemote = runtime.remoteSession?.unauthenticated_remote_warning === true;
  const webAccessLabel = unauthenticatedRemote
    ? "Accès Web distant sans authentification applicative"
    : runtime.remoteSession
      ? runtime.remoteSession.remote_mode
        ? runtime.remoteSession.authenticated
          ? "Accès Web distant authentifié"
          : "Accès Web distant non authentifié"
        : runtime.remoteSession.auth_mode === "none"
          ? "Accès Web local (sans authentification)"
          : "Accès Web local authentifié"
      : "Accès Web";

  const handleOpenChange = (nextOpen: boolean): void => {
    setOpen(nextOpen);
    if (nextOpen && enabled && lastCheckedAtMs !== null) {
      const isStale = Date.now() - lastCheckedAtMs >= STALE_DIAGNOSTIC_MS;
      if (isStale) {
        setLocalRefresh((n) => n + 1);
      }
    }
  };

  return (
    <DialogTrigger isOpen={open} onOpenChange={handleOpenChange}>
      <Button
        className="ui-health-pill"
        data-testid="global-health-pill"
        data-tone={summary.overallTone}
        aria-label={`Santé globale : Unleash ${summary.unleashLabel}, Garde ${summary.guardLabel}, Modèles ${summary.modelsLabel}`}
      >
        <Activity size={14} strokeWidth={2} className="ui-health-icon" aria-hidden="true" />
        <span className="ui-health-dot" data-tone={summary.overallTone} aria-hidden="true" />
        <span className="ui-health-pill-text">Santé</span>
      </Button>
      <Popover className="ui-health-popover-shell" placement="bottom end" offset={8}>
        <Dialog
          className="ui-health-popover"
          aria-label="Diagnostic de santé global"
          data-testid="global-health-popover"
        >
          <div className="ui-health-popover-head">
            <strong>Santé de votre environnement</strong>
            <span className="ui-health-overall-badge" data-tone={summary.overallTone}>
              {summary.overallTone === "ok"
                ? "Tout fonctionne"
                : summary.overallTone === "warn"
                  ? "Attention requise"
                  : "Action requise"}
            </span>
          </div>
          <div className="ui-health-popover-head" data-testid="global-health-freshness">
            <span className="space-muted">
              {lastCheckedAtMs !== null ? (
                <>
                  Dernière vérification : <HumanTime value={lastCheckedAtMs} />
                </>
              ) : enabled ? (
                "Vérification en cours…"
              ) : (
                "Diagnostic en veille"
              )}
            </span>
            {enabled ? (
              <Button
                className="ui-health-jump"
                data-testid="global-health-refresh"
                aria-label="Actualiser le diagnostic global"
                onPress={() => {
                  setLocalRefresh((n) => n + 1);
                }}
              >
                <RefreshCw size={12} strokeWidth={2} aria-hidden="true" />
                <span>Actualiser</span>
              </Button>
            ) : null}
          </div>

          <ul className="ui-health-list">
            <li
              className="ui-health-row"
              data-testid="global-health-status-unleash"
              data-tone={summary.unleashTone}
            >
              <Activity size={15} strokeWidth={1.85} aria-hidden="true" />
              <div className="ui-health-row-body">
                <strong>Service Unleash</strong>
                <span>{summary.unleashLabel}</span>
              </div>
              <span className="ui-health-dot" data-tone={summary.unleashTone} aria-hidden="true" />
            </li>

            <li
              className="ui-health-row"
              data-testid="global-health-status-guard"
              data-tone={summary.guardTone}
            >
              <ShieldCheck size={15} strokeWidth={1.85} aria-hidden="true" />
              <div className="ui-health-row-body">
                <strong>Garde de sécurité</strong>
                <span>{summary.guardLabel}</span>
              </div>
              <Button
                className="ui-health-jump"
                onPress={() => {
                  setOpen(false);
                  runtime.openSecurityGuard();
                }}
              >
                <span>Ouvrir</span>
                <ArrowRight size={12} strokeWidth={2} aria-hidden="true" />
              </Button>
            </li>

            <li
              className="ui-health-row"
              data-testid="global-health-status-models"
              data-tone={summary.modelsTone}
            >
              <Cpu size={15} strokeWidth={1.85} aria-hidden="true" />
              <div className="ui-health-row-body">
                <strong>Modèles IA</strong>
                <span>{summary.modelsLabel}</span>
              </div>
              {enterpriseManaged ? (
                aiGuardProvidersUrl ? (
                  <a
                    href={aiGuardProvidersUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="ui-health-jump"
                    data-testid="global-health-enterprise-providers-link"
                    onClick={() => {
                      setOpen(false);
                    }}
                  >
                    <span>AI-Guard</span>
                    <ArrowRight size={12} strokeWidth={2} aria-hidden="true" />
                  </a>
                ) : (
                  <Button
                    className="ui-health-jump"
                    onPress={() => {
                      setOpen(false);
                      runtime.openProviderSettings?.();
                    }}
                  >
                    <span>Consulter</span>
                    <ArrowRight size={12} strokeWidth={2} aria-hidden="true" />
                  </Button>
                )
              ) : (
                <Button
                  className="ui-health-jump"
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
                >
                  <span>{summary.totalProfiles > 0 ? "Gérer" : "Ajouter"}</span>
                  <ArrowRight size={12} strokeWidth={2} aria-hidden="true" />
                </Button>
              )}
            </li>
          </ul>

          {runtime.runtimeMode === "web" ? (
            <div
              className="ui-health-web-footer"
              data-testid="global-health-web-footer"
              data-unauthenticated-warning={unauthenticatedRemote ? "true" : undefined}
            >
              <Wifi size={13} strokeWidth={2} aria-hidden="true" />
              <span>
                {webAccessLabel} · Flux temps réel{" "}
                {runtime.sseConnected ? "synchronisé" : "en reconnexion"}
              </span>
            </div>
          ) : null}
        </Dialog>
      </Popover>
    </DialogTrigger>
  );
}
