// SPDX-License-Identifier: Apache-2.0

import { ArrowLeft, Cpu, Lock, ShieldCheck } from "lucide-react";
import {
  formatReadableWorkspaceLabel,
  formatWorkspaceScopeTooltip,
  sanitizeHttpsUrl,
  type DataWorkspaceScopeStatus,
  type PersistentWorkspaceStatus,
} from "../ipc/webBridge";

export type PersistentWorkspaceBannerProps = {
  readonly workspace: PersistentWorkspaceStatus;
  readonly dataWorkspaceScope?: DataWorkspaceScopeStatus | null;
  readonly connected: boolean;
  readonly guardHealthStatus?: "healthy" | "degraded" | "unavailable" | "unknown" | null;
};

export function PersistentWorkspaceBanner({
  workspace,
  dataWorkspaceScope = null,
  connected,
  guardHealthStatus,
}: PersistentWorkspaceBannerProps) {
  const safeReturnUrl = workspace.return_url ? sanitizeHttpsUrl(workspace.return_url) : null;
  const guardRequired = workspace.guardport_mode === "required_fail_closed";
  // AUD-P5-UNLEASH-012 : lorsque `guardHealthStatus` est sondé (passé par App.tsx),
  // ne passer au vert « GuardPort v1.1 actif » que si ReadGuardHealth confirme `healthy`.
  const guardVerifiedHealthy =
    connected && (guardHealthStatus === undefined || guardHealthStatus === "healthy");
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
  const modelsTooltip = workspace.c14_relay_configured
    ? workspace.model_profile_id
      ? `Relais IA entreprise · ${workspace.model_profile_id}`
      : "Relais IA entreprise actif"
    : "Modèle non raccordé — relais C14 sans jeton d’atelier";
  const modelsVisibleLabel = workspace.c14_relay_configured
    ? "Modèles entreprise actifs"
    : "Modèle non raccordé";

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
        {workspace.label.length > 0 ? (
          <strong className="persistent-workspace-name" data-testid="persistent-workspace-label">
            {workspace.label}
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
            workspace.c14_relay_configured
              ? "persistent-workspace-pill persistent-workspace-pill-ok"
              : "persistent-workspace-pill"
          }
          data-testid="persistent-workspace-c14-pill"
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
