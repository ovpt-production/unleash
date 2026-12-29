// SPDX-License-Identifier: Apache-2.0

import { ArrowLeft, Cpu, Lock, ShieldCheck } from "lucide-react";
import {
  formatReadableWorkspaceLabel,
  formatWorkspaceScopeTooltip,
  sanitizeHttpsUrl,
  type DataWorkspaceScopeStatus,
  type PersistentWorkspaceStatus,
} from "../ipc/webBridge";

export type PersistentModelsCatalogStatus = "available" | "empty" | "loading" | "error";

export type PersistentWorkspaceBannerProps = {
  readonly workspace: PersistentWorkspaceStatus;
  readonly dataWorkspaceScope?: DataWorkspaceScopeStatus | null;
  readonly connected: boolean;
  readonly guardHealthStatus?: "healthy" | "degraded" | "unavailable" | "unknown" | null;
  readonly modelsCatalogStatus?: PersistentModelsCatalogStatus | null;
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
}: PersistentWorkspaceBannerProps) {
  const safeReturnUrl = workspace.return_url ? sanitizeHttpsUrl(workspace.return_url) : null;
  const guardRequired = workspace.guardport_mode === "required_fail_closed";
  // AUD-P5-UNLEASH-012 : lorsque `guardHealthStatus` est sondé (passé par App.tsx),
  // ne passer au vert « GuardPort v1.1 actif » que si ReadGuardHealth confirme `healthy`.
  const guardVerifiedHealthy =
    connected && (guardHealthStatus === undefined || guardHealthStatus === "healthy");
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

  const guardTooltip = guardRequired
    ? guardVerifiedHealthy
      ? "Protection GuardPort v1.1 active"
      : connected && guardHealthStatus === "unavailable"
        ? "Protection GuardPort v1.1 indisponible"
        : connected
          ? "Protection GuardPort v1.1 à vérifier"
          : "Protection GuardPort v1.1 requise"
    : "Protection GuardPort";
  const guardVisibleLabel = guardRequired
    ? guardVerifiedHealthy
      ? "Protection active"
      : connected && guardHealthStatus === "unavailable"
        ? "Protection indisponible"
        : connected
          ? "Protection à vérifier"
          : "Protection requise"
    : "Protection AI-Guard";
  // AUI-3445 + CLDB-194 : ne déclarer les modèles entreprise actifs (classe positive) que lorsque le service
  // est connecté et que la disponibilité des modèles n'est pas vide, en cours ou en erreur ;
  // sans relais C14 configuré, afficher explicitement « Modèle non raccordé ».
  const modelsVerifiedActive =
    workspace.c14_relay_configured &&
    connected &&
    (modelsCatalogStatus === undefined ||
      modelsCatalogStatus === null ||
      modelsCatalogStatus === "available");
  const effectiveModelsState = !workspace.c14_relay_configured
    ? "unconfigured"
    : !connected
      ? "offline"
      : (modelsCatalogStatus ?? "available");
  const modelsTooltip = !workspace.c14_relay_configured
    ? "Modèle non raccordé — relais C14 sans jeton d’atelier"
    : !connected
      ? workspace.model_profile_id
        ? `Relais IA entreprise configuré (${workspace.model_profile_id}) — connexion au service requise`
        : "Relais IA entreprise configuré — connexion au service requise"
      : modelsCatalogStatus === "loading"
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
      : modelsCatalogStatus === "loading"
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
    >
      <div className="persistent-workspace-banner-lead">
        <span className="persistent-workspace-badge" data-testid="persistent-workspace-badge">
          <ShieldCheck size={14} strokeWidth={2} aria-hidden="true" />
          <span>Confiné par AI-Guard</span>
        </span>
        {displayWorkspaceLabel.length > 0 ? (
          <strong className="persistent-workspace-name" data-testid="persistent-workspace-label">
            {displayWorkspaceLabel}
          </strong>
        ) : null}
        {scopeLabel && scopeTooltip ? (
          <span
            className="persistent-workspace-pill persistent-workspace-pill-ok"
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
