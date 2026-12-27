// SPDX-License-Identifier: Apache-2.0
import {
  memo,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { Lock, LogOut } from "lucide-react";
import type { ThemeMode } from "../ipc/types";
import {
  formatReadableWorkspaceLabel,
  formatWorkspaceScopeTooltip,
  type WebAuthMode,
  type WebAuthStatus,
} from "../ipc/webBridge";
import type { WorkspaceChoice } from "../ipc/projectContext";
import type { ProjectSummaryItem } from "../spaces/shared";
import { BrandLogo } from "./BrandLogo";
import { SmartField } from "./SmartField";
import { ShellIcon } from "./ShellIcon";
import { Icon } from "./Icons";
import { HumanUserChip } from "./ui/HumanUserChip";
import { resolveHumanActor } from "./ui/humanIdentity";
import { TechnicalDetails, type TechnicalDetailEntry } from "./ui/TechnicalDetails";
import "./dashboard.css";

function formatWebAuthModeLabel(mode: WebAuthMode): string {
  switch (mode) {
    case "none":
      return "Sans authentification";
    case "one_time_code":
      return "Code unique";
    case "password":
      return "Mot de passe";
    case "oidc":
      return "Connexion unique (SSO)";
    case "trusted_proxy":
      return "Proxy de confiance";
    case "persistent_confined_ui":
      return "Passerelle AI-Guard";
  }
}

function listRemoteModeLimits(session: WebAuthStatus): string[] {
  const limits: string[] = [];
  if (!session.capabilities.secret_write_only) {
    limits.push("Clés API isolées côté hôte (jamais stockées dans le navigateur).");
  }
  if (!session.capabilities.remote_oauth) {
    limits.push(
      "Connexion OAuth des connecteurs Google Drive / OneDrive réservée à un poste local.",
    );
  }
  const insecureContext = typeof window !== "undefined" && !window.isSecureContext;
  if (session.secure_context_required_for_clipboard && insecureContext) {
    limits.push("La copie dans le presse-papiers requiert une connexion chiffrée HTTPS.");
  }
  return limits;
}

function isApplePlatform(): boolean {
  if (typeof navigator === "undefined") {
    return false;
  }
  const nav = navigator as Navigator & { userAgentData?: { platform?: string } };
  const applePattern = /mac|iphone|ipad|ipod/i;
  return (
    applePattern.test(nav.userAgentData?.platform ?? "") || applePattern.test(navigator.userAgent)
  );
}

type Props = {
  projects: readonly ProjectSummaryItem[];
  workspaces: readonly WorkspaceChoice[];
  projectId: string | null;
  workspace: WorkspaceChoice | null;
  onSelect: (projectId: string, workspace: WorkspaceChoice | null) => void;
  onCreate: () => void;
  onCreateWorkspace?: () => void;
  gitState?: "clean" | "dirty" | "unknown";
  gitBranch?: string | null;
  onMenu: () => void;
  navExpanded: boolean;
  onPalette: () => void;
  theme: ThemeMode;
  onTheme: () => void;
  status: string;
  statusClass: string;
  diagnostics: ReactNode;
  projectsError: boolean;
  workspacesError: boolean;
  liveStatus: string;
  healthPill?: ReactNode;
  remoteSession?: WebAuthStatus | null;
  activeDataWorkspace?: string | null;
  onSelectDataWorkspace?: (slug: string) => void;
  onLogout?: () => void;
  loggingOut?: boolean;
};

export const TopBar = memo(function TopBar(props: Props) {
  const { projects, workspaces, projectId, workspace } = props;
  const bar = useRef<HTMLElement>(null);
  const connectionContainerRef = useRef<HTMLDivElement>(null);
  const connectionTriggerRef = useRef<HTMLButtonElement>(null);
  const [connectionOpen, setConnectionOpen] = useState(false);
  const connectionPanelId = useId();

  useEffect(() => {
    if (!connectionOpen) {
      return;
    }
    function closeOnEscape(event: KeyboardEvent) {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
        setConnectionOpen(false);
        connectionTriggerRef.current?.focus();
      }
    }
    function closeOnOutsidePointerDown(event: PointerEvent) {
      const container = connectionContainerRef.current;
      if (container && event.target instanceof Node && !container.contains(event.target)) {
        setConnectionOpen(false);
      }
    }
    function closeOnOutsideFocusIn(event: FocusEvent) {
      const container = connectionContainerRef.current;
      if (container && event.target instanceof Node && !container.contains(event.target)) {
        setConnectionOpen(false);
      }
    }
    document.addEventListener("keydown", closeOnEscape, true);
    document.addEventListener("pointerdown", closeOnOutsidePointerDown);
    document.addEventListener("focusin", closeOnOutsideFocusIn);
    return () => {
      document.removeEventListener("keydown", closeOnEscape, true);
      document.removeEventListener("pointerdown", closeOnOutsidePointerDown);
      document.removeEventListener("focusin", closeOnOutsideFocusIn);
    };
  }, [connectionOpen]);

  const paletteShortcut = isApplePlatform() ? "⌘K" : "Ctrl+K";

  useLayoutEffect(() => {
    const element = bar.current;
    if (!element || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      element.parentElement?.style.setProperty(
        "--shell-header-height",
        String(element.offsetHeight) + "px",
      );
    });
    observer.observe(element);
    return () => {
      observer.disconnect();
    };
  }, []);

  const projectOptions = useMemo(
    () =>
      projects.map((project) => ({
        value: project.id,
        label: project.name,
        keywords: [project.id],
      })),
    [projects],
  );

  const workspaceOptions = useMemo(
    () => [
      { value: "project-root", label: "Racine du projet", description: "Sans espace sélectionné" },
      ...workspaces
        .filter((item) => item.projectId === projectId)
        .map((item) => ({
          value: item.id,
          label: item.rootPath.split(/[\\/]/).filter(Boolean).at(-1) ?? item.rootPath,
          description:
            item.rootPath +
            (item.status === "retired"
              ? " · Retiré"
              : item.status === "stale"
                ? " · À actualiser"
                : ""),
          keywords: [item.id, item.rootPath],
        })),
    ],
    [projectId, workspaces],
  );

  const remoteSession = props.remoteSession ?? null;
  const readOnly = remoteSession?.read_only === true;
  const isConfinedK8s =
    remoteSession?.auth_mode === "persistent_confined_ui" ||
    remoteSession?.k8s_managed_workspace === true;
  const isEnterpriseMode = isConfinedK8s || remoteSession?.enterprise_policy_locked === true;

  const connectionPrefix = readOnly
    ? "Lecture seule"
    : remoteSession?.remote_mode
      ? "Connexion distante"
      : "Connexion locale";
  const connectionTitle = remoteSession
    ? remoteSession.remote_mode
      ? "Instance Web distante"
      : "Instance Web locale"
    : "Service local";
  const remoteLimits = remoteSession ? listRemoteModeLimits(remoteSession) : [];
  const showRemoteActorControls =
    remoteSession !== null && remoteSession.authenticated && remoteSession.auth_mode !== "none";
  const resolvedActor = remoteSession ? resolveHumanActor(remoteSession) : null;
  const gitState = props.gitState ?? "unknown";
  const hasKnownGitState = gitState === "clean" || gitState === "dirty";
  const gitStateLabel =
    gitState === "clean" ? "Git propre" : gitState === "dirty" ? "Git modifié" : "État Git inconnu";

  const technicalDetailEntries: TechnicalDetailEntry[] = [];
  if (resolvedActor?.technicalId) {
    technicalDetailEntries.push({
      label: "Identifiant du compte",
      value: resolvedActor.technicalId,
      copyable: true,
    });
  }
  if (workspace || projectId) {
    technicalDetailEntries.push({
      label: "État Git",
      value: gitStateLabel,
      mono: false,
    });
    if (props.gitBranch) {
      technicalDetailEntries.push({
        label: "Branche Git",
        value: props.gitBranch,
      });
    }
  }
  technicalDetailEntries.push({
    label: "Protocole",
    value: "IPC Unleash v2",
  });

  const createProjectTitle = readOnly
    ? "Nouveau projet (indisponible en session lecture seule)"
    : "Nouveau projet";
  const addWorkspaceDisabledReason = readOnly
    ? "indisponible en session lecture seule"
    : !projectId
      ? "sélectionnez d’abord un projet actif"
      : null;
  const addWorkspaceTitle = addWorkspaceDisabledReason
    ? `Ajouter un espace de travail (${addWorkspaceDisabledReason})`
    : "Ajouter un espace de travail";

  return (
    <header
      ref={bar}
      className="top-header project-topbar"
      aria-label="Barre d’outils OVPT · Unleash"
      data-enterprise-mode={isEnterpriseMode ? "true" : undefined}
    >
      <div className="shell-identity">
        <button
          type="button"
          className="shell-icon-button"
          aria-label="Menu de navigation"
          aria-expanded={props.navExpanded}
          aria-controls={props.navExpanded ? "shell-navigation" : undefined}
          onClick={props.onMenu}
        >
          <ShellIcon name="menu" />
        </button>
        <span className="brand-title">
          <BrandLogo theme={props.theme} size="sm" />
        </span>
      </div>

      {isConfinedK8s ? (
        <div className="shell-context" data-testid="confined-shell-context">
          {projects.length > 1 ? (
            <SmartField
              label="Projet actif"
              placeholder="Choisir un projet"
              options={projectOptions}
              value={projectId ?? ""}
              onValueChange={(value) => {
                if (projects.some((item) => item.id === value)) props.onSelect(value, null);
              }}
              emptyMessage={
                props.projectsError
                  ? "Liste des projets indisponible"
                  : "Aucun projet correspondant"
              }
            />
          ) : null}
        </div>
      ) : (
        <div className="shell-context shell-context-v2">
          <div className="shell-context-choice">
            <SmartField
              label="Projet actif"
              placeholder="Choisir un projet"
              options={projectOptions}
              value={projectId ?? ""}
              onValueChange={(value) => {
                if (projects.some((item) => item.id === value)) props.onSelect(value, null);
              }}
              emptyMessage={
                props.projectsError
                  ? "Liste des projets indisponible"
                  : "Aucun projet correspondant"
              }
            />
            <button
              type="button"
              className="shell-icon-button"
              aria-label="Nouveau projet"
              title={createProjectTitle}
              disabled={readOnly}
              onClick={props.onCreate}
            >
              <ShellIcon name="plus" />
            </button>
          </div>
          <div className="shell-context-choice">
            <SmartField
              label="Espace de travail"
              options={workspaceOptions}
              value={workspace?.id ?? "project-root"}
              disabled={!projectId}
              onValueChange={(value) => {
                if (!projectId) return;
                if (value === "project-root") props.onSelect(projectId, null);
                else {
                  const next = workspaces.find(
                    (item) => item.id === value && item.projectId === projectId,
                  );
                  if (next) props.onSelect(projectId, next);
                }
              }}
              emptyMessage={
                props.workspacesError
                  ? "Catalogue des espaces indisponible"
                  : "Aucun espace correspondant"
              }
            />
            {props.onCreateWorkspace ? (
              <button
                type="button"
                className="shell-icon-button"
                aria-label="Ajouter un espace de travail"
                title={addWorkspaceTitle}
                disabled={!projectId || readOnly}
                onClick={props.onCreateWorkspace}
              >
                <ShellIcon name="plus" />
              </button>
            ) : null}
          </div>
          {(workspace || projectId) && hasKnownGitState ? (
            <span
              className="shell-git-status"
              data-state={gitState}
              title={props.gitBranch ?? undefined}
            >
              <Icon name="dot" />
              {gitStateLabel}
            </span>
          ) : null}
        </div>
      )}

      <div className="shell-tools">
        {remoteSession?.data_workspace_scope &&
        remoteSession.auth_mode !== "persistent_confined_ui" ? (
          remoteSession.data_workspace_scope.authorized_workspaces.length > 1 &&
          props.onSelectDataWorkspace ? (
            <label
              className="badge"
              data-testid="data-workspace-scope-badge"
              title={formatWorkspaceScopeTooltip(remoteSession.data_workspace_scope)}
            >
              <Lock size={12} strokeWidth={2} aria-hidden="true" />
              <span>Espace :</span>
              <select
                aria-label="Espace actif"
                data-testid="data-workspace-scope-select"
                className="control-input"
                value={props.activeDataWorkspace ?? remoteSession.data_workspace_scope.slug}
                onChange={(event) => {
                  props.onSelectDataWorkspace?.(event.currentTarget.value);
                }}
              >
                {remoteSession.data_workspace_scope.authorized_workspaces.map((slug) => (
                  <option key={slug} value={slug}>
                    {formatReadableWorkspaceLabel(
                      slug === remoteSession.data_workspace_scope?.slug
                        ? remoteSession.data_workspace_scope.label
                        : slug,
                      slug,
                    )}
                  </option>
                ))}
              </select>
            </label>
          ) : (
            <span
              className="badge"
              data-testid="data-workspace-scope-badge"
              title={formatWorkspaceScopeTooltip(remoteSession.data_workspace_scope)}
            >
              <Lock size={12} strokeWidth={2} aria-hidden="true" /> Espace :{" "}
              {formatReadableWorkspaceLabel(
                remoteSession.data_workspace_scope.label,
                remoteSession.data_workspace_scope.slug,
              )}
            </span>
          )
        ) : null}

        {props.healthPill ?? null}

        <button
          type="button"
          aria-label={`Palette de commandes (${paletteShortcut})`}
          title={`Palette de commandes (${paletteShortcut})`}
          className="shell-icon-button shell-palette-trigger"
          onClick={props.onPalette}
        >
          <ShellIcon name="palette" />
          <kbd className="shell-kbd-hint" aria-hidden="true">
            {paletteShortcut}
          </kbd>
        </button>

        <div ref={connectionContainerRef} className="connection-popover">
          <button
            ref={connectionTriggerRef}
            type="button"
            className="inline-flex min-h-7 cursor-pointer items-center rounded-full border-0 bg-transparent px-1 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ovpt-focus"
            aria-expanded={connectionOpen}
            aria-controls={connectionPanelId}
            aria-label={`${connectionPrefix} · ${props.status}`}
            title={`${connectionPrefix} · ${props.status}`}
            data-testid="connection-popover-trigger"
            onClick={() => {
              setConnectionOpen((open) => !open);
            }}
          >
            <span
              className={props.statusClass}
              aria-live="polite"
              data-testid="connection-status-badge"
            >
              {connectionPrefix} · {props.status}
            </span>
          </button>
          {connectionOpen ? (
            <section
              id={connectionPanelId}
              role="dialog"
              className="connection-detail"
              aria-label="Détails de connexion"
              data-testid="connection-popover-panel"
            >
              <strong>{connectionTitle}</strong>
              <span>État · {props.status}</span>
              {remoteSession ? (
                <span>Authentification · {formatWebAuthModeLabel(remoteSession.auth_mode)}</span>
              ) : null}
              {resolvedActor ? (
                <span>
                  {readOnly ? "Lecture seule" : "Opérateur"} · {resolvedActor.displayName}
                </span>
              ) : null}
              {remoteSession?.auth_mode === "trusted_proxy" ? (
                <span>Session gérée par le proxy frontal</span>
              ) : remoteSession?.auth_mode === "persistent_confined_ui" ? (
                <span>Session confinée par la passerelle AI-Guard</span>
              ) : null}
              {props.diagnostics}
              {props.workspacesError ? (
                <span>
                  Catalogue des espaces indisponible ou incomplet. Le dernier choix est conservé.
                </span>
              ) : null}
              {remoteSession && remoteLimits.length > 0 ? (
                <div className="connection-remote-limits" data-testid="remote-mode-limits">
                  <strong>
                    {remoteSession.remote_mode
                      ? "Limites du mode distant"
                      : "Limites de l'interface Web"}
                  </strong>
                  <ul className="connection-limits-list">
                    {remoteLimits.map((limit) => (
                      <li key={limit}>{limit}</li>
                    ))}
                  </ul>
                </div>
              ) : null}
              {technicalDetailEntries.length > 0 ? (
                <TechnicalDetails title="Détails techniques" entries={technicalDetailEntries} />
              ) : null}
            </section>
          ) : null}
        </div>

        {showRemoteActorControls ? (
          <div className="remote-session-controls" data-testid="remote-session-controls">
            <HumanUserChip session={remoteSession} />
            {remoteSession.auth_mode === "trusted_proxy" ? (
              <span className="remote-proxy-session-note" data-testid="remote-proxy-session-note">
                Session gérée par le proxy frontal
              </span>
            ) : remoteSession.auth_mode === "persistent_confined_ui" ? (
              <span className="remote-proxy-session-note" data-testid="remote-proxy-session-note">
                Confiné par AI-Guard
              </span>
            ) : props.onLogout ? (
              <button
                type="button"
                className="control-button remote-logout-button"
                data-testid="remote-logout-button"
                aria-label={props.loggingOut === true ? "Déconnexion en cours" : "Se déconnecter"}
                title={props.loggingOut === true ? "Déconnexion en cours…" : "Se déconnecter"}
                disabled={props.loggingOut === true}
                onClick={props.onLogout}
              >
                <LogOut size={15} strokeWidth={1.85} aria-hidden="true" />
                <span className="remote-logout-label">
                  {props.loggingOut === true ? "Déconnexion…" : "Se déconnecter"}
                </span>
              </button>
            ) : null}
          </div>
        ) : null}

        <button
          type="button"
          className="shell-icon-button"
          data-testid="theme-toggle"
          aria-label={
            props.theme === "light" ? "Activer le thème sombre" : "Activer le thème clair"
          }
          title={props.theme === "light" ? "Activer le thème sombre" : "Activer le thème clair"}
          onClick={props.onTheme}
        >
          <ShellIcon name={props.theme === "light" ? "moon" : "sun"} />
        </button>
      </div>

      <span className="sr-only" role="status" aria-live="polite" data-testid="app-live-status">
        {props.liveStatus}
      </span>
    </header>
  );
});
