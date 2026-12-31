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
import {
  ChevronDown,
  Compass,
  FolderGit2,
  Layers,
  Lock,
  RefreshCw,
  Wifi,
  WifiOff,
} from "lucide-react";
import { useI18n } from "../i18n";
import { isEnterprisePolicyLocked, isK8sManagedWorkspace } from "../ipc/enterpriseCatalog";
import { useRuntimeContext } from "../ipc/runtimeContext";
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
import { LanguageSelector } from "./LanguageSelector";
import { SmartField } from "./SmartField";
import { ShellIcon } from "./ShellIcon";
import { Icon } from "./Icons";
import { OvptAppSwitcher } from "./suite/OvptAppSwitcher";
import { HumanUserChip } from "./ui/HumanUserChip";
import { resolveHumanActor } from "./ui/humanIdentity";
import { TechnicalDetails, type TechnicalDetailEntry } from "./ui/TechnicalDetails";
import "./dashboard.css";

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

function isInsideSmartFieldPortal(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) {
    return false;
  }
  return Boolean(
    target.closest(".smart-field-popover, [data-rac][role='listbox'], [role='option']"),
  );
}

type Props = {
  projects: readonly ProjectSummaryItem[];
  workspaces: readonly WorkspaceChoice[];
  projectId: string | null;
  workspace: WorkspaceChoice | null;
  onSelect: (projectId: string, workspace: WorkspaceChoice | null) => void;
  onCreate: () => void;
  onCreateProjectInline?: (name: string) => Promise<void>;
  onCreateWorkspace?: () => void;
  onOpenWorkspaceModal?: () => void;
  gitState?: "clean" | "dirty" | "unknown";
  gitBranch?: string | null;
  onMenu: () => void;
  navExpanded: boolean;
  onPalette: () => void;
  onStartTour?: () => void;
  theme: ThemeMode;
  onTheme: () => void;
  status: string;
  statusClass: string;
  diagnostics: ReactNode;
  projectsError: boolean;
  workspacesError: boolean;
  liveStatus: string;
  healthPill?: ReactNode;
  renderHealthPill?: (connectionDetails: ReactNode) => ReactNode;
  actionInbox?: ReactNode;
  pendingCount?: number;
  remoteSession?: WebAuthStatus | null;
  activeDataWorkspace?: string | null;
  onSelectDataWorkspace?: (slug: string) => void;
  onLogout?: () => void;
  loggingOut?: boolean;
};

export const TopBar = memo(function TopBar(props: Props) {
  const { projects, workspaces, projectId, workspace } = props;
  const { t } = useI18n();
  const runtime = useRuntimeContext();
  const bar = useRef<HTMLElement>(null);
  const contextContainerRef = useRef<HTMLDivElement>(null);
  const contextTriggerRef = useRef<HTMLButtonElement>(null);
  const [contextOpen, setContextOpen] = useState(false);
  const [inlineProjectOpen, setInlineProjectOpen] = useState(false);
  const [inlineProjectName, setInlineProjectName] = useState("");
  const [inlineProjectBusy, setInlineProjectBusy] = useState(false);
  const [inlineProjectError, setInlineProjectError] = useState<string | null>(null);
  const contextPanelId = useId();
  const connectionContainerRef = useRef<HTMLDivElement>(null);
  const connectionTriggerRef = useRef<HTMLButtonElement>(null);
  const [connectionOpen, setConnectionOpen] = useState(false);
  const connectionPanelId = useId();

  useEffect(() => {
    if (!contextOpen) {
      return;
    }
    function closeOnEscape(event: KeyboardEvent) {
      if (event.key !== "Escape") {
        return;
      }
      if (document.querySelector(".smart-field-popover")) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
      setContextOpen(false);
      contextTriggerRef.current?.focus();
    }
    function closeOnOutsidePointerDown(event: PointerEvent) {
      const container = contextContainerRef.current;
      if (
        container &&
        event.target instanceof Node &&
        !container.contains(event.target) &&
        !isInsideSmartFieldPortal(event.target)
      ) {
        setContextOpen(false);
      }
    }
    function closeOnOutsideFocusIn(event: FocusEvent) {
      const container = contextContainerRef.current;
      if (
        container &&
        event.target instanceof Node &&
        !container.contains(event.target) &&
        !isInsideSmartFieldPortal(event.target)
      ) {
        setContextOpen(false);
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
  }, [contextOpen]);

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
      {
        value: "project-root",
        label: t("topbar.projectRoot"),
        description: t("topbar.noFolderSelected"),
      },
      ...workspaces
        .filter((item) => item.projectId === projectId)
        .map((item) => ({
          value: item.id,
          label: item.rootPath.split(/[\\/]/).filter(Boolean).at(-1) ?? item.rootPath,
          description:
            item.rootPath +
            (item.status === "retired"
              ? t("topbar.folderRetired")
              : item.status === "stale"
                ? t("topbar.folderStale")
                : ""),
          keywords: [item.id, item.rootPath],
        })),
    ],
    [projectId, t, workspaces],
  );

  const formatWebAuthModeLabel = (mode: WebAuthMode): string => t(`topbar.authMode.${mode}`);

  const listRemoteModeLimits = (session: WebAuthStatus): string[] => {
    const limits: string[] = [];
    if (!session.capabilities.secret_write_only) {
      limits.push(t("topbar.limitApiKeys"));
    }
    if (!session.capabilities.remote_oauth) {
      limits.push(t("topbar.limitRemoteOauth"));
    }
    const insecureContext = typeof window !== "undefined" && !window.isSecureContext;
    if (session.secure_context_required_for_clipboard && insecureContext) {
      limits.push(t("topbar.limitClipboardHttps"));
    }
    return limits;
  };

  const remoteSession = props.remoteSession ?? null;
  const readOnly = remoteSession?.read_only === true;
  const isConfinedK8s = isK8sManagedWorkspace(remoteSession);
  const isEnterpriseMode = isConfinedK8s || isEnterprisePolicyLocked(remoteSession);
  const isWebSessionUnknown = remoteSession === null && runtime.runtimeMode === "web";

  const connectionPrefix = readOnly
    ? t("topbar.connectionReadOnly")
    : remoteSession
      ? remoteSession.remote_mode
        ? t("topbar.connectionRemote")
        : t("topbar.connectionLocal")
      : isWebSessionUnknown
        ? t("topbar.connectionWeb")
        : t("topbar.connectionLocal");
  const connectionTitle = remoteSession
    ? remoteSession.remote_mode
      ? t("topbar.instanceRemoteWeb")
      : t("topbar.instanceLocalWeb")
    : isWebSessionUnknown
      ? t("topbar.instanceWeb")
      : t("topbar.instanceLocal");
  const activeProjectLabel = projects.find((item) => item.id === projectId)?.name ?? null;
  const activeWorkspaceLabel = !projectId
    ? t("topbar.selectProjectFirst")
    : workspace
      ? (workspace.rootPath.split(/[\\/]/).filter(Boolean).at(-1) ?? workspace.rootPath)
      : t("topbar.projectRoot");
  const remoteLimits = remoteSession ? listRemoteModeLimits(remoteSession) : [];
  const showRemoteActorControls =
    remoteSession !== null && remoteSession.authenticated && remoteSession.auth_mode !== "none";
  const resolvedActor = remoteSession ? resolveHumanActor(remoteSession) : null;
  const gitState = props.gitState ?? "unknown";
  const hasKnownGitState = gitState === "clean" || gitState === "dirty";
  const gitStateLabel =
    gitState === "clean"
      ? t("topbar.gitClean")
      : gitState === "dirty"
        ? t("topbar.gitDirty")
        : t("topbar.gitUnknown");

  const dataWorkspaceScope =
    remoteSession?.data_workspace_scope && remoteSession.auth_mode !== "persistent_confined_ui"
      ? remoteSession.data_workspace_scope
      : null;
  const activeScopeSlug = props.activeDataWorkspace ?? dataWorkspaceScope?.slug ?? null;
  const activeScopeLabel = dataWorkspaceScope
    ? formatReadableWorkspaceLabel(
        activeScopeSlug === dataWorkspaceScope.slug ? dataWorkspaceScope.label : null,
        activeScopeSlug ?? dataWorkspaceScope.slug,
      )
    : null;

  const technicalDetailEntries: TechnicalDetailEntry[] = [];
  if (resolvedActor?.technicalId) {
    technicalDetailEntries.push({
      label: t("topbar.accountId"),
      value: resolvedActor.technicalId,
      copyable: true,
    });
  }
  if (workspace || projectId) {
    technicalDetailEntries.push({
      label: t("topbar.gitState"),
      value: gitStateLabel,
      mono: false,
    });
    if (props.gitBranch) {
      technicalDetailEntries.push({
        label: t("topbar.gitBranch"),
        value: props.gitBranch,
      });
    }
  }
  technicalDetailEntries.push({
    label: t("topbar.protocol"),
    value: "IPC Unleash v2",
  });

  const createProjectTitle = readOnly ? t("topbar.newProjectReadOnly") : t("topbar.newProject");
  const addWorkspaceDisabledReason = readOnly
    ? t("topbar.reasonReadOnly")
    : !projectId
      ? t("topbar.reasonNoProject")
      : null;
  const addWorkspaceTitle = addWorkspaceDisabledReason
    ? t("topbar.addGitFolderDisabled", { reason: addWorkspaceDisabledReason })
    : t("topbar.addGitFolder");

  const paletteAriaLabel = t("topbar.paletteLabel", { shortcut: paletteShortcut });
  const themeToggleLabel =
    props.theme === "light" ? t("topbar.themeDarkAria") : t("topbar.themeLightAria");

  const connectionDetailsContent = (
    <div className="connection-detail-body" data-testid="connection-detail-body">
      <strong>{connectionTitle}</strong>
      <span>{t("topbar.stateLine", { status: props.status })}</span>
      {remoteSession ? (
        <span>
          {t("topbar.authLine", { mode: formatWebAuthModeLabel(remoteSession.auth_mode) })}
        </span>
      ) : null}
      {resolvedActor ? (
        <span>
          {t("topbar.actorLine", {
            role: readOnly ? t("topbar.roleReadOnly") : t("topbar.roleOperator"),
            name: resolvedActor.displayName,
          })}
        </span>
      ) : null}
      {remoteSession?.auth_mode === "trusted_proxy" ? (
        <span>{t("topbar.proxySessionNote")}</span>
      ) : remoteSession?.auth_mode === "persistent_confined_ui" ? (
        <span>{t("topbar.confinedSessionNote")}</span>
      ) : null}
      {props.diagnostics}
      {props.workspacesError ? <span>{t("topbar.foldersCatalogWarning")}</span> : null}
      {remoteSession && remoteLimits.length > 0 ? (
        <div className="connection-remote-limits" data-testid="remote-mode-limits">
          <strong>
            {remoteSession.remote_mode ? t("topbar.remoteLimitsTitle") : t("topbar.webLimitsTitle")}
          </strong>
          <ul className="connection-limits-list">
            {remoteLimits.map((limit) => (
              <li key={limit}>{limit}</li>
            ))}
          </ul>
        </div>
      ) : null}
      {technicalDetailEntries.length > 0 ? (
        <TechnicalDetails title={t("topbar.technicalDetails")} entries={technicalDetailEntries} />
      ) : null}
    </div>
  );

  const renderedHealthPill = props.renderHealthPill
    ? props.renderHealthPill(connectionDetailsContent)
    : (props.healthPill ?? null);
  const hasMergedHealthPill = Boolean(renderedHealthPill);

  const contextSummaryParts: string[] = [];
  if (activeScopeLabel) {
    contextSummaryParts.push(`${t("topbar.scopePrefix")} ${activeScopeLabel}`);
  }
  contextSummaryParts.push(activeProjectLabel ?? t("topbar.chooseProject"));
  if (!isConfinedK8s && projectId) {
    contextSummaryParts.push(activeWorkspaceLabel);
  }
  const contextSummaryText = contextSummaryParts.join(" · ");

  const showUnifiedContextTrigger =
    !isConfinedK8s || projects.length > 1 || Boolean(dataWorkspaceScope);

  return (
    <header
      ref={bar}
      className="top-header project-topbar"
      aria-label={t("topbar.ariaLabel")}
      data-testid="topbar-header"
      data-enterprise-mode={isEnterpriseMode ? "true" : undefined}
      data-single-row-mobile="true"
    >
      <div className="shell-identity" data-rail-collapsed={!props.navExpanded ? "true" : undefined}>
        <button
          type="button"
          className="shell-icon-button"
          data-testid="topbar-nav-menu-btn"
          aria-label={t("topbar.navMenu")}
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

      <div
        ref={contextContainerRef}
        className={
          isConfinedK8s
            ? "shell-context shell-context-unified"
            : "shell-context shell-context-unified shell-context-v2"
        }
        data-testid={isConfinedK8s ? "confined-shell-context" : "shell-context-unified"}
        data-tour="unleash-context-bar"
      >
        {showUnifiedContextTrigger ? (
          <>
            <button
              ref={contextTriggerRef}
              type="button"
              className="shell-context-trigger"
              data-testid="shell-context-trigger"
              aria-expanded={contextOpen}
              aria-controls={contextOpen ? contextPanelId : undefined}
              aria-haspopup="dialog"
              aria-label={t("topbar.contextTriggerAria", { summary: contextSummaryText })}
              title={contextSummaryText}
              onClick={() => {
                setContextOpen((open) => !open);
              }}
            >
              {activeScopeLabel ? (
                <>
                  <span
                    className="shell-context-crumb shell-context-crumb-scope"
                    data-testid="shell-context-scope-summary"
                  >
                    <Lock size={12} strokeWidth={2} aria-hidden="true" />
                    <span>{activeScopeLabel}</span>
                  </span>
                  <span className="shell-context-sep" aria-hidden="true">
                    /
                  </span>
                </>
              ) : null}
              <span className="shell-context-crumb shell-context-crumb-project">
                <Layers size={13} strokeWidth={1.9} aria-hidden="true" />
                <span>{activeProjectLabel ?? t("topbar.chooseProject")}</span>
              </span>
              {!isConfinedK8s && projectId ? (
                <>
                  <span className="shell-context-sep" aria-hidden="true">
                    /
                  </span>
                  <span className="shell-context-crumb shell-context-crumb-folder">
                    <FolderGit2 size={13} strokeWidth={1.9} aria-hidden="true" />
                    <span>{activeWorkspaceLabel}</span>
                  </span>
                </>
              ) : null}
              {(workspace || projectId) && hasKnownGitState ? (
                <span
                  className="shell-git-dot"
                  data-state={gitState}
                  title={props.gitBranch ? `${gitStateLabel} · ${props.gitBranch}` : gitStateLabel}
                  aria-hidden="true"
                />
              ) : null}
              <ChevronDown
                size={14}
                strokeWidth={2}
                className="shell-context-chevron"
                aria-hidden="true"
              />
            </button>

            {contextOpen ? (
              <section
                id={contextPanelId}
                role="dialog"
                className="shell-context-popover"
                aria-label={t("topbar.contextPopoverAria")}
                data-testid="shell-context-popover"
              >
                {dataWorkspaceScope ? (
                  <div className="shell-context-block" data-testid="shell-context-block-scope">
                    <span className="shell-context-block-title">
                      <Lock size={12} strokeWidth={2} aria-hidden="true" />
                      {t("topbar.contextBlockScope")}
                    </span>
                    {dataWorkspaceScope.authorized_workspaces.length > 1 &&
                    props.onSelectDataWorkspace ? (
                      <label
                        className="badge shell-context-scope-field"
                        data-testid="data-workspace-scope-badge"
                        title={formatWorkspaceScopeTooltip(dataWorkspaceScope)}
                      >
                        <span>{t("topbar.scopePrefix")}</span>
                        <select
                          aria-label={t("topbar.activeScopeAria")}
                          data-testid="data-workspace-scope-select"
                          className="control-input ovpt-select"
                          value={activeScopeSlug ?? dataWorkspaceScope.slug}
                          onChange={(event) => {
                            props.onSelectDataWorkspace?.(event.currentTarget.value);
                          }}
                        >
                          {dataWorkspaceScope.authorized_workspaces.map((slug) => (
                            <option key={slug} value={slug}>
                              {formatReadableWorkspaceLabel(
                                slug === dataWorkspaceScope.slug ? dataWorkspaceScope.label : null,
                                slug,
                              )}
                            </option>
                          ))}
                        </select>
                      </label>
                    ) : (
                      <span
                        className="badge shell-context-scope-readonly"
                        data-testid="data-workspace-scope-badge"
                        title={formatWorkspaceScopeTooltip(dataWorkspaceScope)}
                      >
                        <Lock size={12} strokeWidth={2} aria-hidden="true" />{" "}
                        {t("topbar.scopePrefix")}{" "}
                        {formatReadableWorkspaceLabel(
                          dataWorkspaceScope.label,
                          dataWorkspaceScope.slug,
                        )}
                      </span>
                    )}
                  </div>
                ) : null}

                <div className="shell-context-block" data-testid="shell-context-block-project">
                  <div
                    className="shell-context-choice"
                    title={
                      activeProjectLabel
                        ? t("topbar.activeProjectTitle", { name: activeProjectLabel })
                        : t("topbar.chooseProject")
                    }
                  >
                    <SmartField
                      testId="top-bar-field-active-project"
                      label={t("topbar.activeProject")}
                      placeholder={t("topbar.chooseProject")}
                      options={projectOptions}
                      value={projectId ?? ""}
                      onValueChange={(value) => {
                        if (projects.some((item) => item.id === value)) {
                          props.onSelect(value, null);
                        }
                      }}
                      emptyMessage={
                        props.projectsError
                          ? t("topbar.projectsUnavailable")
                          : t("topbar.noMatchingProject")
                      }
                    />
                    {!isConfinedK8s ? (
                      <button
                        type="button"
                        className="shell-icon-button"
                        data-testid="topbar-new-project-trigger"
                        aria-label={t("topbar.newProject")}
                        title={createProjectTitle}
                        disabled={readOnly}
                        onClick={() => {
                          if (props.onCreateProjectInline) {
                            setInlineProjectError(null);
                            setInlineProjectOpen((curr) => !curr);
                          } else {
                            setContextOpen(false);
                            props.onCreate();
                          }
                        }}
                      >
                        <ShellIcon name="plus" />
                      </button>
                    ) : null}
                  </div>
                  {inlineProjectOpen && props.onCreateProjectInline && !readOnly ? (
                    <form
                      className="space-inline-form space-mt-2"
                      data-testid="topbar-inline-create-project-form"
                      onSubmit={(event) => {
                        event.preventDefault();
                        const trimmed = inlineProjectName.trim();
                        if (!trimmed || inlineProjectBusy) return;
                        setInlineProjectBusy(true);
                        setInlineProjectError(null);
                        void props
                          .onCreateProjectInline?.(trimmed)
                          .then(() => {
                            setInlineProjectName("");
                            setInlineProjectOpen(false);
                            setContextOpen(false);
                          })
                          .catch((err: unknown) => {
                            const msg = err instanceof Error ? err.message : String(err);
                            setInlineProjectError(
                              t("m321.topbar.inlineProjectError", { error: msg }),
                            );
                          })
                          .finally(() => {
                            setInlineProjectBusy(false);
                          });
                      }}
                    >
                      <input
                        type="text"
                        className="control-input"
                        data-testid="topbar-inline-project-input"
                        value={inlineProjectName}
                        placeholder={t("m321.topbar.inlineProjectPlaceholder")}
                        aria-label={t("m321.topbar.inlineProjectPlaceholder")}
                        disabled={inlineProjectBusy}
                        onChange={(e) => {
                          setInlineProjectName(e.currentTarget.value);
                        }}
                      />
                      <button
                        type="submit"
                        className="control-button control-button-primary"
                        data-testid="topbar-inline-project-submit"
                        disabled={inlineProjectBusy || inlineProjectName.trim().length === 0}
                      >
                        {t("m321.topbar.inlineProjectCreate")}
                      </button>
                      <button
                        type="button"
                        className="control-button"
                        onClick={() => {
                          setInlineProjectOpen(false);
                          setInlineProjectError(null);
                        }}
                        data-testid="top-bar-btn-inline-project-cancel"
                      >
                        {t("m321.topbar.inlineProjectCancel")}
                      </button>
                      {inlineProjectError ? (
                        <span
                          className="space-error-box"
                          role="alert"
                          data-testid="top-bar-alert-item-l686"
                        >
                          {inlineProjectError}
                        </span>
                      ) : null}
                    </form>
                  ) : null}
                </div>

                {!isConfinedK8s ? (
                  <div className="shell-context-block" data-testid="shell-context-block-git">
                    <div
                      className="shell-context-choice"
                      title={t("topbar.gitFolderTitle", { name: activeWorkspaceLabel })}
                    >
                      <SmartField
                        testId="topbar-git-folder-field"
                        label={t("topbar.gitFolder")}
                        placeholder={
                          projectId ? t("topbar.chooseGitFolder") : t("topbar.selectProjectFirst")
                        }
                        options={workspaceOptions}
                        value={projectId ? (workspace?.id ?? "project-root") : ""}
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
                            ? t("topbar.foldersUnavailable")
                            : t("topbar.noMatchingFolder")
                        }
                      />
                      {props.onOpenWorkspaceModal || props.onCreateWorkspace ? (
                        <button
                          type="button"
                          className="shell-icon-button"
                          data-testid="topbar-add-workspace-trigger"
                          aria-label={t("topbar.addGitFolder")}
                          title={addWorkspaceTitle}
                          disabled={!projectId || readOnly}
                          onClick={() => {
                            setContextOpen(false);
                            if (props.onOpenWorkspaceModal) {
                              props.onOpenWorkspaceModal();
                            } else {
                              props.onCreateWorkspace?.();
                            }
                          }}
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
                        {props.gitBranch ? ` · ${props.gitBranch}` : ""}
                      </span>
                    ) : null}
                  </div>
                ) : null}
              </section>
            ) : null}
          </>
        ) : null}
      </div>

      <div className="shell-tools">
        {props.actionInbox}
        {renderedHealthPill}

        {!hasMergedHealthPill ? (
          <div ref={connectionContainerRef} className="connection-popover">
            <button
              ref={connectionTriggerRef}
              type="button"
              className="connection-popover-trigger"
              aria-expanded={connectionOpen}
              aria-controls={connectionOpen ? connectionPanelId : undefined}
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
                data-status-label={props.status}
              >
                {props.statusClass.includes("badge-success") ? (
                  <Wifi
                    size={13}
                    strokeWidth={2}
                    className="connection-status-icon"
                    aria-hidden="true"
                  />
                ) : props.statusClass.includes("badge-danger") ? (
                  <WifiOff
                    size={13}
                    strokeWidth={2}
                    className="connection-status-icon"
                    aria-hidden="true"
                  />
                ) : (
                  <RefreshCw
                    size={13}
                    strokeWidth={2}
                    className="connection-status-icon"
                    aria-hidden="true"
                  />
                )}
                {`${connectionPrefix} · ${props.status}`}
              </span>
            </button>
            {connectionOpen ? (
              <section
                id={connectionPanelId}
                role="dialog"
                className="connection-detail"
                aria-label={t("topbar.connectionDetailsAria")}
                data-testid="connection-popover-panel"
              >
                {connectionDetailsContent}
              </section>
            ) : null}
          </div>
        ) : null}

        <button
          type="button"
          aria-label={paletteAriaLabel}
          title={paletteAriaLabel}
          className="shell-icon-button shell-palette-trigger"
          data-testid="topbar-command-palette-btn"
          onClick={props.onPalette}
        >
          <ShellIcon name="palette" />
          <kbd className="shell-kbd-hint" aria-hidden="true">
            {paletteShortcut}
          </kbd>
        </button>

        {/* Canonical OVPT utility zone: [App Switcher 3×3] · [Guide] · [FR/EN] · [Theme] · [Profile ▾] */}
        <OvptAppSwitcher currentApp="unleash" t={t} pendingCount={props.pendingCount ?? 0} />

        {props.onStartTour ? (
          <button
            type="button"
            className="shell-icon-button shell-tour-trigger"
            data-tour-trigger="true"
            data-testid="topbar-tour-trigger"
            aria-label={t("tour.triggerAria")}
            title={t("tour.triggerAria")}
            onClick={props.onStartTour}
          >
            <Compass size={16} strokeWidth={1.9} aria-hidden="true" />
            <span className="shell-tour-label">{t("tour.triggerLabel")}</span>
          </button>
        ) : null}

        <LanguageSelector compact testId="topbar-language-selector" />

        <button
          type="button"
          className="shell-icon-button"
          data-testid="theme-toggle"
          aria-label={themeToggleLabel}
          title={themeToggleLabel}
          onClick={props.onTheme}
        >
          <ShellIcon name={props.theme === "light" ? "moon" : "sun"} />
        </button>

        {showRemoteActorControls ? (
          <div className="remote-session-controls" data-testid="remote-session-controls">
            <HumanUserChip
              session={remoteSession}
              {...(props.onLogout ? { onLogout: props.onLogout } : {})}
              {...(props.loggingOut !== undefined ? { loggingOut: props.loggingOut } : {})}
            />
          </div>
        ) : null}
      </div>

      <span className="sr-only" role="status" aria-live="polite" data-testid="app-live-status">
        {props.liveStatus}
      </span>
    </header>
  );
});
