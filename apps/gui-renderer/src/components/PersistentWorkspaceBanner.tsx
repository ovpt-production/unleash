// SPDX-License-Identifier: Apache-2.0

import { AlertTriangle, ArrowLeft, Cpu, Lock, ShieldCheck } from "lucide-react";
import { useI18n } from "../i18n";
import {
  buildAiGuardBlockDeepLink,
  resolveOvptSuiteContext,
} from "./suite/ovptSuiteContext";
import {
  formatReadableWorkspaceLabel,
  formatWorkspaceScopeTooltip,
  sanitizeHttpsUrl,
  type DataWorkspaceScopeStatus,
  type PersistentWorkspaceStatus,
} from "../ipc/webBridge";

export type PersistentModelsCatalogStatus =
  "available" | "fallback_local" | "empty" | "loading" | "error";

export type PersistentWorkspaceBannerProps = {
  readonly workspace: PersistentWorkspaceStatus;
  readonly dataWorkspaceScope?: DataWorkspaceScopeStatus | null;
  readonly connected: boolean;
  readonly guardHealthStatus?: "healthy" | "degraded" | "unavailable" | "unknown" | null;
  readonly modelsCatalogStatus?: PersistentModelsCatalogStatus | null;
  readonly fallbackLocal?: boolean;
};

export function PersistentWorkspaceBanner({
  workspace,
  dataWorkspaceScope = null,
  connected,
  guardHealthStatus,
  modelsCatalogStatus,
  fallbackLocal = false,
}: PersistentWorkspaceBannerProps) {
  const { t, locale } = useI18n();
  const safeReturnUrl = workspace.return_url ? sanitizeHttpsUrl(workspace.return_url) : null;
  const returnOrigin = (() => {
    if (!safeReturnUrl) return null;
    try {
      return new URL(safeReturnUrl).origin;
    } catch {
      return null;
    }
  })();
  const suiteCtx = resolveOvptSuiteContext({
    currentApp: "unleash",
    ...(returnOrigin ? { overrides: { "ai-guard": returnOrigin } } : {}),
  });
  const confinedAiGuardHref = buildAiGuardBlockDeepLink(suiteCtx, {
    kind: "confined",
    aiGuardBaseOverride: returnOrigin,
    workspaceId: workspace.workspace_id,
    lang: locale,
  });
  const wakeWorkspaceHref =
    !connected && (returnOrigin || suiteCtx.byId["ai-guard"])
      ? buildAiGuardBlockDeepLink(suiteCtx, {
          kind: "confined",
          aiGuardBaseOverride: returnOrigin,
          workspaceId: workspace.workspace_id,
          lang: locale,
        })
      : null;
  const guardRequired = workspace.guardport_mode === "required_fail_closed";
  const guardUnavailable = connected && guardRequired && guardHealthStatus === "unavailable";
  const guardDegraded = connected && guardRequired && guardHealthStatus === "degraded";
  const guardChecking =
    connected && guardRequired && (guardHealthStatus === "unknown" || guardHealthStatus === null);
  const guardVerifiedHealthy =
    connected && (guardHealthStatus === "healthy" || guardHealthStatus === undefined);

  const trimmedLabel = workspace.label.trim();
  const displayWorkspaceLabel = /^workspace\s+persistant$/i.test(trimmedLabel)
    ? t("banner.persistentWorkspaceFallback")
    : trimmedLabel;

  const effectiveScope: DataWorkspaceScopeStatus | null =
    dataWorkspaceScope ??
    (workspace.data_workspace_id || workspace.data_workspace_slug || workspace.data_workspace_label
      ? {
          workspace_id: workspace.data_workspace_id ?? null,
          slug: workspace.data_workspace_slug ?? "workspace",
          label: formatReadableWorkspaceLabel(
            workspace.data_workspace_label,
            workspace.data_workspace_slug,
          ),
          allow_public_workspace_read: workspace.allow_public_workspace_read === true,
          confined: true,
          authorized_workspaces: [],
        }
      : null);
  const scopeLabel = effectiveScope
    ? formatReadableWorkspaceLabel(effectiveScope.label, effectiveScope.slug)
    : null;
  const scopeTooltip = effectiveScope ? formatWorkspaceScopeTooltip(effectiveScope) : null;

  const badgeTone: "ok" | "warn" | "error" | "neutral" = guardUnavailable
    ? "error"
    : guardDegraded || guardChecking
      ? "warn"
      : connected
        ? "ok"
        : "neutral";
  const confinementBadgeLabel = guardUnavailable
    ? t("banner.confinedUnavailable")
    : guardDegraded
      ? t("banner.confinedDegraded")
      : guardChecking
        ? t("banner.confinedChecking")
        : t("banner.confined");
  const showSeparateGuardPill = !guardUnavailable && !guardDegraded && !guardChecking;

  const guardTooltip = guardRequired
    ? guardVerifiedHealthy
      ? t("banner.guardTooltipActive")
      : guardUnavailable
        ? t("banner.guardTooltipUnavailable")
        : connected
          ? t("banner.guardTooltipChecking")
          : t("banner.guardTooltipRequired")
    : t("banner.guardTooltipGeneric");
  const guardVisibleLabel = guardRequired
    ? guardVerifiedHealthy
      ? t("banner.guardActive")
      : t("banner.guardRequired")
    : t("banner.guardGeneric");

  const isFallbackLocal = fallbackLocal || modelsCatalogStatus === "fallback_local";
  const effectiveModelsState = !workspace.c14_relay_configured
    ? "unconfigured"
    : !connected
      ? "offline"
      : isFallbackLocal
        ? "fallback_local"
        : (modelsCatalogStatus ?? "loading");
  const modelsVerifiedActive =
    workspace.c14_relay_configured &&
    connected &&
    !guardUnavailable &&
    !isFallbackLocal &&
    modelsCatalogStatus === "available";
  const modelsTooltip = !workspace.c14_relay_configured
    ? t("banner.modelsUnconfiguredTooltip")
    : !connected
      ? workspace.model_profile_id
        ? t("banner.modelsOfflineTooltipProfile", { profile: workspace.model_profile_id })
        : t("banner.modelsOfflineTooltip")
      : isFallbackLocal
        ? t("banner.modelsFallbackTooltip")
        : modelsCatalogStatus === "loading" ||
            modelsCatalogStatus === null ||
            modelsCatalogStatus === undefined
          ? t("banner.modelsCheckingTooltip")
          : modelsCatalogStatus === "empty"
            ? t("banner.modelsEmptyTooltip")
            : modelsCatalogStatus === "error"
              ? t("banner.modelsErrorTooltip")
              : workspace.model_profile_id
                ? t("banner.modelsActiveTooltipProfile", { profile: workspace.model_profile_id })
                : t("banner.modelsActiveTooltip");
  const modelsVisibleLabel = !workspace.c14_relay_configured
    ? t("banner.modelsUnconfigured")
    : !connected
      ? t("banner.modelsOffline")
      : isFallbackLocal
        ? t("banner.modelsFallback")
        : modelsCatalogStatus === "loading" ||
            modelsCatalogStatus === null ||
            modelsCatalogStatus === undefined
          ? t("banner.modelsChecking")
          : modelsCatalogStatus === "empty"
            ? t("banner.modelsEmpty")
            : modelsCatalogStatus === "error"
              ? t("banner.modelsError")
              : t("banner.modelsActive");

  return (
    <div
      className="persistent-workspace-banner"
      role="region"
      aria-label={t("banner.regionAria")}
      data-testid="persistent-workspace-banner"
      data-guard-health={guardHealthStatus ?? "unknown"}
    >
      <div className="persistent-workspace-banner-lead">
        {confinedAiGuardHref ? (
          <a
            href={confinedAiGuardHref}
            rel="noopener noreferrer"
            className="persistent-workspace-badge"
            data-testid="persistent-workspace-badge"
            data-tone={badgeTone}
            title={guardTooltip}
          >
            {guardUnavailable || guardDegraded ? (
              <AlertTriangle size={14} strokeWidth={2} aria-hidden="true" />
            ) : (
              <ShieldCheck size={14} strokeWidth={2} aria-hidden="true" />
            )}
            <span>{confinementBadgeLabel}</span>
          </a>
        ) : (
          <span
            className="persistent-workspace-badge"
            data-testid="persistent-workspace-badge"
            data-tone={badgeTone}
            title={guardTooltip}
          >
            {guardUnavailable || guardDegraded ? (
              <AlertTriangle size={14} strokeWidth={2} aria-hidden="true" />
            ) : (
              <ShieldCheck size={14} strokeWidth={2} aria-hidden="true" />
            )}
            <span>{confinementBadgeLabel}</span>
          </span>
        )}
        {displayWorkspaceLabel.length > 0 ? (
          <strong className="persistent-workspace-name" data-testid="persistent-workspace-label">
            {displayWorkspaceLabel}
          </strong>
        ) : null}
        {scopeLabel && scopeTooltip ? (
          <span
            className={
              guardUnavailable
                ? "persistent-workspace-pill"
                : "persistent-workspace-pill persistent-workspace-pill-ok"
            }
            data-testid="data-workspace-scope-badge"
            title={scopeTooltip}
            aria-label={t("banner.scopeAria", { label: scopeLabel, tooltip: scopeTooltip })}
          >
            <Lock size={13} strokeWidth={2} aria-hidden="true" />
            <span>{t("banner.scopeText", { label: scopeLabel })}</span>
          </span>
        ) : null}
      </div>

      <div className="persistent-workspace-banner-meta">
        {showSeparateGuardPill ? (
          <span
            className={
              guardRequired && guardVerifiedHealthy
                ? "persistent-workspace-pill persistent-workspace-pill-ok"
                : "persistent-workspace-pill"
            }
            data-testid="persistent-workspace-guard-pill"
            data-guard-health={guardHealthStatus ?? "unknown"}
            title={guardTooltip}
          >
            <ShieldCheck size={13} strokeWidth={2} aria-hidden="true" />
            <span>{guardVisibleLabel}</span>
          </span>
        ) : null}
        <span
          className={
            modelsVerifiedActive
              ? "persistent-workspace-pill persistent-workspace-pill-ok"
              : "persistent-workspace-pill"
          }
          data-testid="persistent-workspace-c14-pill"
          data-models-status={effectiveModelsState}
          title={modelsTooltip}
        >
          <Cpu size={13} strokeWidth={2} aria-hidden="true" />
          <span>{modelsVisibleLabel}</span>
        </span>
        {wakeWorkspaceHref ? (
          <a
            href={wakeWorkspaceHref}
            rel="noopener noreferrer"
            className="control-button control-button-primary"
            data-testid="persistent-workspace-wake-link"
          >
            <span>{t("m321.aiguard.wakeAndResume")}</span>
          </a>
        ) : null}
        {safeReturnUrl ? (
          <a
            href={safeReturnUrl}
            rel="noopener noreferrer"
            className="persistent-workspace-return-link"
            data-testid="persistent-workspace-return-link"
            title={t("banner.returnTitle")}
          >
            <ArrowLeft size={14} strokeWidth={2} aria-hidden="true" />
            <span>{t("banner.returnLabel")}</span>
          </a>
        ) : null}
      </div>
    </div>
  );
}
