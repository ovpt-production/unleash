// SPDX-License-Identifier: Apache-2.0

import { AlertTriangle, ArrowLeft, Cpu, Lock, ShieldCheck } from "lucide-react";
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

function normalizePersistentWorkspaceLabel(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return "";
  }
  // AUI-3835 : remplacer la seule valeur de secours anglaise par son équivalent français.
  if (/^workspace\s+persistant$/i.test(trimmed)) {
    return "Espace persistant";
  }
  return trimmed;
}

export function PersistentWorkspaceBanner({
  workspace,
  dataWorkspaceScope = null,
  connected,
  guardHealthStatus,
  modelsCatalogStatus,
  fallbackLocal = false,
}: PersistentWorkspaceBannerProps) {
  const safeReturnUrl = workspace.return_url ? sanitizeHttpsUrl(workspace.return_url) : null;
  const guardRequired = workspace.guardport_mode === "required_fail_closed";
  // R2-VIS-B-017 : machine d'état unifiée sécurité/modèles — ne jamais cumuler badge vert positif
  // et état indisponible/vérification en cours.
  const guardUnavailable = connected && guardRequired && guardHealthStatus === "unavailable";
  const guardDegraded = connected && guardRequired && guardHealthStatus === "degraded";
  const guardChecking =
    connected && guardRequired && (guardHealthStatus === "unknown" || guardHealthStatus === null);
  const guardVerifiedHealthy =
    connected && (guardHealthStatus === "healthy" || guardHealthStatus === undefined);
  const displayWorkspaceLabel = normalizePersistentWorkspaceLabel(workspace.label);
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
    ? "Confinement AI-Guard · indisponible"
    : guardDegraded
      ? "Confinement AI-Guard · dégradé"
      : guardChecking
        ? "Confinement AI-Guard · vérification en cours"
        : "Confiné par AI-Guard";
  const showSeparateGuardPill = !guardUnavailable && !guardDegraded && !guardChecking;

  const guardTooltip = guardRequired
    ? guardVerifiedHealthy
      ? "Protection GuardPort v1.1 active"
      : guardUnavailable
        ? "Protection GuardPort v1.1 indisponible"
        : connected
          ? "Protection GuardPort v1.1 en cours de vérification"
          : "Protection GuardPort v1.1 requise"
    : "Protection AI-Guard";
  const guardVisibleLabel = guardRequired
    ? guardVerifiedHealthy
      ? "Protection active"
      : "Protection requise"
    : "Protection AI-Guard";

  // R2-VIS-B-017 : ne déclarer les modèles entreprise actifs (classe positive) que lorsque le
  // catalogue confirme `available` sans repli local ni indisponibilité de la garde ; zéro mention (C14).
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
    ? "Modèle non raccordé — relais IA entreprise sans jeton d’atelier"
    : !connected
      ? workspace.model_profile_id
        ? `Relais IA entreprise configuré (${workspace.model_profile_id}) — connexion au service requise`
        : "Relais IA entreprise configuré — connexion au service requise"
      : isFallbackLocal
        ? "Passerelle IA entreprise indisponible — repli local sur les profils du service"
        : modelsCatalogStatus === "loading" ||
            modelsCatalogStatus === null ||
            modelsCatalogStatus === undefined
          ? "Vérification de la disponibilité des modèles entreprise en cours"
          : modelsCatalogStatus === "empty"
            ? "Relais IA entreprise configuré, mais aucun modèle n’est actuellement disponible"
            : modelsCatalogStatus === "error"
              ? "Relais IA entreprise configuré, mais le catalogue de modèles est indisponible"
              : workspace.model_profile_id
                ? `Relais IA entreprise · ${workspace.model_profile_id}`
                : "Relais IA entreprise actif";
  const modelsVisibleLabel = !workspace.c14_relay_configured
    ? "Modèle non raccordé"
    : !connected
      ? "Relais configuré (hors ligne)"
      : isFallbackLocal
        ? "Modèles · repli local"
        : modelsCatalogStatus === "loading" ||
            modelsCatalogStatus === null ||
            modelsCatalogStatus === undefined
          ? "Vérification des modèles…"
          : modelsCatalogStatus === "empty"
            ? "Relais configuré · aucun modèle"
            : modelsCatalogStatus === "error"
              ? "Relais configuré · catalogue indisponible"
              : "Modèles entreprise actifs";

  return (
    <div
      className="persistent-workspace-banner"
      role="region"
      aria-label="Espace persistant confiné"
      data-testid="persistent-workspace-banner"
      data-guard-health={guardHealthStatus ?? "unknown"}
    >
      <div className="persistent-workspace-banner-lead">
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
            aria-label={`Espace : ${scopeLabel} — ${scopeTooltip}`}
          >
            <Lock size={13} strokeWidth={2} aria-hidden="true" />
            <span>Espace : {scopeLabel}</span>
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
        {safeReturnUrl ? (
          <a
            href={safeReturnUrl}
            rel="noopener noreferrer"
            className="persistent-workspace-return-link"
            data-testid="persistent-workspace-return-link"
            title="Revenir dans AI-Guard"
          >
            <ArrowLeft size={14} strokeWidth={2} aria-hidden="true" />
            <span>Retour AI-Guard</span>
          </a>
        ) : null}
      </div>
    </div>
  );
}
