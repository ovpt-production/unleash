// SPDX-License-Identifier: Apache-2.0

import {
  Suspense,
  memo,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { Button, Dialog, Heading, Modal, ModalOverlay } from "react-aria-components";
import { ActionInboxDrawer } from "./components/ActionInboxDrawer";
import {
  parseSuiteInboundContext,
  resolveOvptSuiteContext,
  type OvptSuiteInboundContext,
} from "./components/suite/ovptSuiteContext";
import { newUuid } from "./ipc/uuid";
import { WorkspaceAddForm } from "./spaces/WorkspaceAddForm";
import { ChatSpace } from "./spaces/ChatSpace";
import { operatorUidFromDaemonStatus } from "./spaces/chat/chatViews";
import { NavigationTargetContext, type NavigationTarget } from "./ipc/navigationTarget";
import { BrandLogo } from "./components/BrandLogo";
import { CommandPalette } from "./components/CommandPalette";
import { Icon } from "./components/Icons";
import { LanguageSelector } from "./components/LanguageSelector";
import {
  PersistentWorkspaceBanner,
  type PersistentModelsCatalogStatus,
} from "./components/PersistentWorkspaceBanner";
import {
  RemoteAuthGate,
  SSO_SILENT_TRIED_STORAGE_KEY,
  type AuthRetryOutcome,
} from "./components/RemoteAuthGate";
import { ShellIcon } from "./components/ShellIcon";
import { Skeleton } from "./components/Skeleton";
import { SpaceErrorBoundary } from "./components/SpaceErrorBoundary";
import { SmartField } from "./components/SmartField";
import { TopBar } from "./components/TopBar";
import { OvptGuidedTour } from "./components/tour/OvptGuidedTour";
import { shouldAutoStartTour } from "./components/tour/tour-types";
import { buildUnleashTourSteps, resolveUnleashTourRole } from "./components/tour/unleashTourSteps";
import { GlobalHealthPill } from "./components/ui/GlobalHealthPill";
import { t, translate, useI18n } from "./i18n";
import { RuntimeContext, type RuntimeContextValue } from "./ipc/runtimeContext";
import {
  ENTERPRISE_ADVANCED_DESTINATIONS,
  ShellNavigation,
  destinations,
  destinationLabel,
  type Destination,
} from "./components/ShellNavigation";
import { ProjectContext, type WorkspaceChoice } from "./ipc/projectContext";
import {
  fetchDynamicModels,
  isEnterprisePolicyLocked,
  isK8sManagedWorkspace,
} from "./ipc/enterpriseCatalog";
import {
  formatUnleashPageTitle,
  parseUnleashRoute,
  pushUnleashRoute,
  readDemoPreserveQuery,
  replaceUnleashRoute,
  routeToNavigationTarget,
  type RestoredRouteTarget,
} from "./ipc/router";
import { useWorkspaceCatalog } from "./ipc/useWorkspaceCatalog";
import {
  buildFallbackProductVersion,
  fetchProductVersion,
  type ProductVersionInfo,
} from "./ipc/version";
import { AgentTreePanel } from "./components/AgentTreePanel";
import {
  HomeConnectionNotice,
  type ConnectionNoticeState,
} from "./components/HomeConnectionNotice";
import { HomeDiagnostics } from "./components/HomeDiagnostics";
import { InspectorPanel } from "./components/InspectorPanel";
import { TimelinePanel } from "./components/TimelinePanel";
import {
  buildAgentTree,
  buildInitialReportAst,
  buildTenThousandLineDiff,
  M0_MISSION_SUMMARY,
  M0_SAMPLE_MARKDOWN_REPORT,
} from "./data/m0Fixtures";
import { decodeAgentTreeNodes, decodeDaemonOverview } from "./ipc/connectedProjections";
import {
  createTauriTransportAdapter,
  hasTauriInternals,
  isDemoQueryParamEnabled,
} from "./ipc/tauriBridge";
import {
  createWebTransportAdapter,
  formatReadableWorkspaceLabel,
  readWebBasePath,
  sanitizeHttpsUrl,
  type WebAuthStatus,
  type WebLogoutRevocationPropagation,
  type WebTransportAdapter,
} from "./ipc/webBridge";
import type {
  AgentNode,
  GuiQueryInput,
  MarkdownDocumentAst,
  PoolStatus,
  ThemeMode,
  TimelineEventItem,
  TransportAdapter,
} from "./ipc/types";
import { type Reading, useIpcRead } from "./ipc/useIpcRead";
import {
  DEFAULT_THEME_PREFERENCE,
  UI_PREFERENCES_CHANGED_EVENT,
  readShortcutModePreference,
  readSystemDarkPreference,
  readThemePreference,
  readUiScalePreference,
  resolveThemePreference,
  subscribeOvptThemeBridge,
  writeThemePreference,
  type SpaceShortcutMode,
  type ThemePreference,
  type UiScalePercent,
} from "./ipc/uiPreferences";
import { OverviewSpace, decodeDaemonStatusSummary } from "./spaces/OverviewSpace";
import {
  ConnectorsSpace,
  AgentsSpace,
  KnowledgeSpace,
  MissionsSpace,
  ReportsSpace,
  SettingsSpace,
  StudioSpace,
  TerminalsSpace,
  WorkflowsSpace,
  WorkspacesSpace,
} from "./spaces/lazySpaces";
import { SPACE_DEFINITIONS } from "./spaces/registry";
import {
  ProjectDirectoryProvider,
  asOptionalRecord,
  decodeRecordList,
  extractErrorDetails,
  formatEnumLabel,
  isOutcomeUnknownError,
  isSuccessReceiptState,
  readOptionalString,
  useProjectDirectory,
} from "./spaces/shared";

function decodeAppDaemonStatus(value: unknown) {
  return { ...decodeDaemonStatusSummary(value), operatorUid: operatorUidFromDaemonStatus(value) };
}

type AppDaemonStatus = ReturnType<typeof decodeAppDaemonStatus>;

function decodePersistentGuardHealth(
  value: unknown,
): "healthy" | "degraded" | "unavailable" | "unknown" {
  const rec =
    typeof value === "object" && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  const hs = typeof rec?.health_status === "string" ? rec.health_status : "unknown";
  if (hs === "healthy" || hs === "degraded" || hs === "unavailable") {
    return hs;
  }
  return "unknown";
}

function sameDaemonStatusData(a: AppDaemonStatus | undefined, b: AppDaemonStatus): boolean {
  if (!a) {
    return false;
  }
  return (
    a.mode === b.mode &&
    a.operatorUid === b.operatorUid &&
    a.activeSlots === b.activeSlots &&
    a.configuredLimit === b.configuredLimit &&
    a.hardMaxLimit === b.hardMaxLimit &&
    a.controlReserve === b.controlReserve
  );
}

function sameDaemonReading(a: Reading<AppDaemonStatus>, b: Reading<AppDaemonStatus>): boolean {
  if (a.state !== b.state) {
    return false;
  }
  if (a.state === "ready" && b.state === "ready") {
    return sameDaemonStatusData(a.data, b.data);
  }
  if (a.state === "error" && b.state === "error") {
    return (
      a.code === b.code &&
      a.message === b.message &&
      ((a.previousData === undefined && b.previousData === undefined) ||
        (a.previousData !== undefined &&
          b.previousData !== undefined &&
          sameDaemonStatusData(a.previousData, b.previousData)))
    );
  }
  if (a.state === "loading" && b.state === "loading") {
    return (
      (a.previousData === undefined && b.previousData === undefined) ||
      (a.previousData !== undefined &&
        b.previousData !== undefined &&
        sameDaemonStatusData(a.previousData, b.previousData))
    );
  }
  return false;
}

const DAEMON_STATUS_REQUEST: GuiQueryInput = { project_id: null, payload: {} };
const DAEMON_HEALTH_POLL_MS = 3000;
const RECONNECT_BACKOFF_MS = [1500, 3000, 5000, 10_000] as const;

type WorkflowRouteView = "runs" | "drafts" | "automations" | "timeline";

function routeSubViewToWorkflowView(subView: string | null): WorkflowRouteView | undefined {
  if (
    subView === "runs" ||
    subView === "drafts" ||
    subView === "automations" ||
    subView === "timeline"
  ) {
    return subView;
  }
  return undefined;
}

function decodeTopBarWorktrees(value: unknown) {
  return decodeRecordList(value, ["items", "worktrees"]).flatMap((record) => {
    const path = readOptionalString(record, "path");
    if (!path) return [];
    const status = record.dirty;
    const dirty: "clean" | "dirty" | "unknown" =
      status === "clean" || status === "dirty" ? status : "unknown";
    return [
      { path, dirty, branch: readOptionalString(asOptionalRecord(record) ?? {}, "branch_ref") },
    ];
  });
}

function formatHeaderConnectionLabel(state: ConnectionNoticeState): string {
  switch (state) {
    case "connected":
      return t("connection.connected");
    case "daemon non prêt":
      return t("connection.transitioning");
    case "disconnected":
      return t("connection.disconnected");
    case "connecting":
      return t("connection.connecting");
  }
}

function getHttpErrorStatus(error: unknown): number | null {
  if (
    error !== null &&
    typeof error === "object" &&
    "status" in error &&
    typeof (error as { status?: unknown }).status === "number"
  ) {
    return (error as { status: number }).status;
  }
  return null;
}

type WebAuthProbeState = "pending" | "ready" | "unreachable";

export function isTransportDisconnectError(error: unknown): boolean {
  const details = extractErrorDetails(error);
  if (details.code === "OutcomeUnknown") {
    return details.reasonCode === null;
  }
  if (details.code !== null && details.code !== "InternalFailure") {
    return false;
  }
  return /(?:connexion ipc|délai dépassé sur l'opération ipc|timeout ipc|client daemon non initialisé|erreur i\/o client ipc|issue inconnue pour la commande|erreur ipc backend|service indisponible|non démarré|no such file or directory|econnrefused|epipe|broken pipe|connection refused|socket[_ ]closed)/i.test(
    details.message,
  );
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) {
    return false;
  }
  if (target.isContentEditable) {
    return true;
  }
  const tag = target.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") {
    return true;
  }
  return Boolean(target.closest('[contenteditable="true"], .cm-editor, .xterm'));
}

function readNarrowNavMatches(scale: UiScalePercent): boolean {
  if (typeof window === "undefined") {
    return false;
  }
  const breakpoint = (800 * scale) / 100;
  if (
    typeof window.matchMedia === "function" &&
    window.matchMedia(`(max-width: ${String(breakpoint)}px)`).matches
  ) {
    return true;
  }
  return window.innerWidth > 0 && window.innerWidth <= breakpoint;
}

function connectionBadgeClass(state: ConnectionNoticeState): string {
  switch (state) {
    case "connected":
      return "badge badge-success";
    case "daemon non prêt":
      return "badge badge-attention";
    case "disconnected":
      return "badge badge-danger";
    case "connecting":
      return "badge";
  }
}

type SettingsSubView =
  | "profiles"
  | "budgets"
  | "guard_isolation"
  | "secrets"
  | "connectors"
  | "backups"
  | "accessibility"
  | "maintenance";

function routeSubViewToSettingsSubView(subView: string | null): SettingsSubView {
  switch (subView) {
    case "models":
      return "profiles";
    case "capacity":
      return "budgets";
    case "security":
    case "security/guard":
      return "guard_isolation";
    case "security/secrets":
      return "secrets";
    case "security/connectors":
      return "connectors";
    case "system":
    case "system/backups":
      return "backups";
    case "system/display":
      return "accessibility";
    case "system/maintenance":
      return "maintenance";
    default:
      return "profiles";
  }
}

function settingsSubViewToRouteSubView(subView: SettingsSubView): string {
  switch (subView) {
    case "profiles":
      return "models";
    case "budgets":
      return "capacity";
    case "guard_isolation":
      return "security/guard";
    case "secrets":
      return "security/secrets";
    case "connectors":
      return "security/connectors";
    case "backups":
      return "system/backups";
    case "accessibility":
      return "system/display";
    case "maintenance":
      return "system/maintenance";
  }
}

function isBareRootLocation(
  loc: Pick<Location, "pathname" | "search" | "hash">,
  basePath: string,
): boolean {
  const parsed = parseUnleashRoute(loc, { basePath, defaultToChat: false });
  if (parsed.wasLegacy) {
    return false;
  }
  const normalized = loc.pathname.startsWith("/") ? loc.pathname : `/${loc.pathname}`;
  const relative =
    basePath && (normalized === basePath || normalized.startsWith(`${basePath}/`))
      ? normalized.slice(basePath.length) || "/"
      : normalized;
  return relative === "/" || relative === "";
}

/** AUI-3446 : classification commune de présentation entreprise / espace géré Kubernetes. */
function isEnterpriseShellSession(status: WebAuthStatus | null | undefined): boolean {
  return isEnterprisePolicyLocked(status) || isK8sManagedWorkspace(status);
}

const FOCUSABLE_SELECTOR =
  'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

function getSessionStorageKey(suffix: string): string {
  return `ovpt-unleash:${suffix}:${readWebBasePath() || "/"}`;
}

function readStoredSessionValue(suffix: string): string | null {
  if (typeof window === "undefined") {
    return null;
  }
  try {
    const raw = window.sessionStorage.getItem(getSessionStorageKey(suffix));
    return raw !== null && raw.trim().length > 0 ? raw.trim() : null;
  } catch {
    return null;
  }
}

function writeStoredSessionValue(suffix: string, value: string | null): void {
  if (typeof window === "undefined") {
    return;
  }
  try {
    const key = getSessionStorageKey(suffix);
    if (value === null || value.trim().length === 0) {
      window.sessionStorage.removeItem(key);
    } else {
      window.sessionStorage.setItem(key, value.trim());
    }
  } catch {
    // Stockage de session indisponible
  }
}

type StoredWorkspaceRef = {
  readonly projectId: string;
  readonly workspaceId: string;
};

function readStoredWorkspaceRef(): StoredWorkspaceRef | null {
  const raw = readStoredSessionValue("active-workspace");
  if (!raw) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return null;
    }
    const rec = parsed as Record<string, unknown>;
    if (
      typeof rec.projectId === "string" &&
      rec.projectId.trim().length > 0 &&
      typeof rec.workspaceId === "string" &&
      rec.workspaceId.trim().length > 0
    ) {
      return { projectId: rec.projectId.trim(), workspaceId: rec.workspaceId.trim() };
    }
    return null;
  } catch {
    return null;
  }
}

function writeStoredWorkspaceRef(ref: StoredWorkspaceRef | null): void {
  writeStoredSessionValue("active-workspace", ref ? JSON.stringify(ref) : null);
}

function clearStoredNavigationContext(): void {
  writeStoredSessionValue("active-project", null);
  writeStoredWorkspaceRef(null);
  writeStoredSessionValue("data-workspace", null);
}

function clearSilentSsoFlag(): void {
  if (typeof window === "undefined") {
    return;
  }
  try {
    window.sessionStorage.removeItem(SSO_SILENT_TRIED_STORAGE_KEY);
  } catch {
    // Stockage de session indisponible
  }
}

const ShellInspectorDrawer = memo(function ShellInspectorDrawer({
  selectedAgent,
  selectedEvent,
}: {
  readonly selectedAgent: AgentNode | null;
  readonly selectedEvent: TimelineEventItem | null;
}) {
  useI18n();
  const [open, setOpen] = useState(false);
  const panelId = useId();
  const titleId = useId();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const closeBtnRef = useRef<HTMLButtonElement>(null);
  const drawerRef = useRef<HTMLDivElement>(null);
  const closingRef = useRef(false);

  const closeAndRestoreFocus = useCallback(() => {
    closingRef.current = true;
    setOpen(false);
    triggerRef.current?.focus();
  }, []);

  useEffect(() => {
    if (!open) {
      closingRef.current = false;
      return;
    }
    closingRef.current = false;
    (closeBtnRef.current ?? drawerRef.current)?.focus();

    function handleInspectorKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") {
        if (event.defaultPrevented) {
          return;
        }
        event.preventDefault();
        closeAndRestoreFocus();
        return;
      }
      if (event.key !== "Tab") {
        return;
      }
      const container = drawerRef.current;
      if (!container) {
        return;
      }
      const focusables = Array.from(
        container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR),
      ).filter((el) => !el.hasAttribute("hidden") && el.getAttribute("aria-hidden") !== "true");
      if (focusables.length === 0) {
        event.preventDefault();
        container.focus();
        return;
      }
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      const activeEl = document.activeElement;
      if (!first || !last) {
        return;
      }
      if (!(activeEl instanceof Node) || !container.contains(activeEl)) {
        event.preventDefault();
        (event.shiftKey ? last : first).focus();
        return;
      }
      if (event.shiftKey && activeEl === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && activeEl === last) {
        event.preventDefault();
        first.focus();
      }
    }

    function containInspectorFocus(event: FocusEvent) {
      if (closingRef.current) {
        return;
      }
      const container = drawerRef.current;
      if (!container) {
        return;
      }
      const target = event.target;
      if (target instanceof Node && !container.contains(target)) {
        (closeBtnRef.current ?? container).focus();
      }
    }

    function closeInspectorOnOutsidePointerDown(event: PointerEvent) {
      const target = event.target;
      if (!(target instanceof Node)) {
        return;
      }
      if (drawerRef.current?.contains(target) || triggerRef.current?.contains(target)) {
        return;
      }
      closingRef.current = true;
      setOpen(false);
    }

    document.addEventListener("keydown", handleInspectorKeyDown);
    document.addEventListener("focusin", containInspectorFocus);
    document.addEventListener("pointerdown", closeInspectorOnOutsidePointerDown);
    return () => {
      document.removeEventListener("keydown", handleInspectorKeyDown);
      document.removeEventListener("focusin", containInspectorFocus);
      document.removeEventListener("pointerdown", closeInspectorOnOutsidePointerDown);
    };
  }, [closeAndRestoreFocus, open]);

  return (
    <aside
      className="shell-inspection inspector-disclosure"
      aria-label={t("ui.App.inspecter_la_selection_c12adf")}
      data-open={open ? "true" : "false"}
      data-testid="app-nav-inspecter-la-selection"
    >
      <button
        ref={triggerRef}
        type="button"
        className="control-button"
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        data-testid="inspector-toggle-button"
        onClick={() => {
          setOpen((current) => !current);
        }}
      >
        {t("ui.App.inspecter_la_selection_c12adf")}{" "}
      </button>
      <div
        id={open ? panelId : undefined}
        className={open ? "ui-drawer-backdrop" : undefined}
        hidden={!open}
        data-testid="inspector-drawer-panel"
      >
        <div
          ref={drawerRef}
          role={open ? "dialog" : undefined}
          aria-modal={open ? "true" : undefined}
          aria-labelledby={open ? titleId : undefined}
          tabIndex={open ? -1 : undefined}
          className="ui-drawer-modal ui-drawer-sm"
        >
          <div className="ui-drawer-header">
            <h2 id={titleId} className="ui-drawer-title">
              {t("ui.App.inspecter_la_selection_c12adf")}{" "}
            </h2>
            <button
              ref={closeBtnRef}
              type="button"
              className="control-button"
              aria-label={t("ui.App.fermer_l_inspecteur_8405e9")}
              onClick={closeAndRestoreFocus}
              data-testid="app-btn-close"
            >
              {t("shell.close")}{" "}
            </button>
          </div>
          <div className="ui-drawer-body">
            <InspectorPanel selectedAgent={selectedAgent} selectedEvent={selectedEvent} />
          </div>
        </div>
      </div>
    </aside>
  );
});

type RecoveryPollBus = {
  subscribe: (listener: () => void) => () => void;
  notify: () => void;
};

function createRecoveryPollBus(): RecoveryPollBus {
  const listeners = new Set<() => void>();
  return {
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    notify() {
      for (const listener of listeners) {
        listener();
      }
    },
  };
}

// R2-V1-AUI-0844 : isole le compteur de sondage read_only_recovery dans la bannière de reprise
// afin de ne jamais réévaluer le composant racine App ni la navigation.
const RecoveryAwareHomeConnectionNotice = memo(function RecoveryAwareHomeConnectionNotice({
  bus,
  connectedAttempt,
  status,
  mode,
  disconnectReason,
  transport,
  onRefresh,
  onOpenActivity,
}: {
  readonly bus: RecoveryPollBus;
  readonly connectedAttempt: number;
  readonly status: ConnectionNoticeState;
  readonly mode: string | null;
  readonly disconnectReason: string | null;
  readonly transport: TransportAdapter;
  readonly onRefresh: () => void;
  readonly onOpenActivity: () => void;
}) {
  useI18n();
  const [recoveryTick, setRecoveryTick] = useState(0);
  useEffect(() => {
    return bus.subscribe(() => {
      setRecoveryTick((n) => n + 1);
    });
  }, [bus]);
  return (
    <HomeConnectionNotice
      status={status}
      mode={mode}
      disconnectReason={disconnectReason}
      transport={transport}
      refreshSignal={connectedAttempt + recoveryTick}
      onRefresh={onRefresh}
      onOpenActivity={onOpenActivity}
    />
  );
});

export type AppProps = {
  transport?: TransportAdapter;
  initialTheme?: ThemeMode;
  demoMode?: boolean;
  agentCount?: number;
  eventTotalCount?: number;
  diffLineCount?: number;
  initialReportAst?: MarkdownDocumentAst;
  onRootRender?: () => void;
};

export function App({
  transport: providedTransport,
  initialTheme,
  demoMode,
  agentCount = 1000,
  eventTotalCount = 100_000,
  diffLineCount = 10_000,
  initialReportAst,
  onRootRender,
}: AppProps) {
  useEffect(() => {
    onRootRender?.();
  });
  const effectiveDemoMode = demoMode ?? isDemoQueryParamEnabled();
  const isAutoWebMode = !providedTransport && !effectiveDemoMode && !hasTauriInternals();
  const authRequiredHandlerRef = useRef<() => void>(() => {});
  const webTransport = useMemo<WebTransportAdapter | null>(() => {
    if (!isAutoWebMode) {
      return null;
    }
    return createWebTransportAdapter({
      onAuthRequired: () => {
        authRequiredHandlerRef.current();
      },
    });
  }, [isAutoWebMode]);
  const baseTransport = useMemo<TransportAdapter>(
    () =>
      providedTransport ??
      webTransport ??
      createTauriTransportAdapter({ demoMode: effectiveDemoMode }),
    [effectiveDemoMode, providedTransport, webTransport],
  );
  const [webAuthStatus, setWebAuthStatus] = useState<WebAuthStatus | null>(null);
  const [productVersion, setProductVersion] = useState<ProductVersionInfo>(() =>
    buildFallbackProductVersion(),
  );
  const [webAuthProbeState, setWebAuthProbeState] = useState<WebAuthProbeState>(() =>
    isAutoWebMode ? "pending" : "ready",
  );
  const [sessionExpired, setSessionExpired] = useState(false);
  const [authProbeNonce, setAuthProbeNonce] = useState(0);
  const [loggingOut, setLoggingOut] = useState(false);
  const [postLogoutEndSessionUrl, setPostLogoutEndSessionUrl] = useState<string | null>(null);
  const [postLogoutPropagation, setPostLogoutPropagation] =
    useState<WebLogoutRevocationPropagation | null>(null);
  const webAuthStatusRef = useRef<WebAuthStatus | null>(null);
  const webAuthProbeStateRef = useRef<WebAuthProbeState>(isAutoWebMode ? "pending" : "ready");
  const loggingOutRef = useRef(false);
  const authProbeInFlightRef = useRef(false);
  const unreachableAutoRecoveryDoneRef = useRef(false);
  const retryDaemonAfterUnreachableProbeRef = useRef(false);
  const isWebAuthBlocked = isAutoWebMode && webAuthStatus !== null && !webAuthStatus.authenticated;
  const isWebAuthBlockedRef = useRef(isWebAuthBlocked);
  isWebAuthBlockedRef.current = isWebAuthBlocked;
  const isWebAuthPending = isAutoWebMode && webAuthProbeState === "pending";
  const isWebAuthUnreachable =
    isAutoWebMode && webAuthStatus === null && webAuthProbeState === "unreachable";
  const blockAutoDaemonReads = isWebAuthPending || isWebAuthBlocked || loggingOut;
  useEffect(() => {
    if (!isAutoWebMode || blockAutoDaemonReads || isWebAuthUnreachable) {
      return;
    }
    const controller = new AbortController();
    void fetchProductVersion({ signal: controller.signal }).then((resolved) => {
      if (!controller.signal.aborted) {
        setProductVersion(resolved);
      }
    });
    return () => {
      controller.abort();
    };
  }, [blockAutoDaemonReads, isAutoWebMode, isWebAuthUnreachable]);
  const [themePreference, setThemePreference] = useState<ThemePreference>(
    () => initialTheme ?? readThemePreference() ?? DEFAULT_THEME_PREFERENCE,
  );
  const [systemDark, setSystemDark] = useState<boolean>(() => readSystemDarkPreference());
  const theme = resolveThemePreference(themePreference, systemDark);
  const [uiScale, setUiScale] = useState<UiScalePercent>(() => readUiScalePreference());
  const [shortcutMode, setShortcutMode] = useState<SpaceShortcutMode>(() =>
    readShortcutModePreference(),
  );
  const initialRoute = useMemo(
    () =>
      parseUnleashRoute(typeof window !== "undefined" ? window.location : null, {
        basePath: readWebBasePath(),
        defaultToChat: false,
      }),
    [],
  );
  const initialIsNewWorkflow =
    initialRoute.destination === "workflows" && initialRoute.subView === "new";
  const initialQueryProject =
    initialRoute.query.get("project")?.trim() ||
    initialRoute.query.get("runProject")?.trim() ||
    initialRoute.query.get("draftProject")?.trim() ||
    null;
  const initialQueryWorkspace = initialRoute.query.get("workspace")?.trim() || null;
  const initialQueryDataWorkspace = initialRoute.query.get("dataWorkspace")?.trim() || null;

  const [composeRequest, setComposeRequest] = useState(0);
  const [chatModelSwitchRequest, setChatModelSwitchRequest] = useState(0);
  const [providerWizardRequest, setProviderWizardRequest] = useState(0);
  const [workflowWizardRequest, setWorkflowWizardRequest] = useState(() =>
    initialIsNewWorkflow ? 1 : 0,
  );
  const [workspaceCreateRequest, setWorkspaceCreateRequest] = useState(0);
  const nextProviderWizardIdRef = useRef(0);
  const nextWorkflowWizardIdRef = useRef(initialIsNewWorkflow ? 1 : 0);
  const nextAgentCreationSeqRef = useRef(0);
  const nextWorkflowIntentNonceRef = useRef(0);
  const nextNavTargetNonceRef = useRef(1);
  const [workflowIntent, setWorkflowIntent] = useState<{
    intent: string;
    sourceRef: string;
    nonce: number;
  }>();
  const [agentCreationRequest, setAgentCreationRequest] = useState<{
    level: AgentNode["level"];
    sequence: number;
  }>();
  const [terminalSelection, setTerminalSelection] = useState<
    | {
        id: string;
        projectId: string | null;
        nonce: number;
      }
    | undefined
  >(() =>
    initialRoute.destination === "activity" &&
    initialRoute.subView === "terminals" &&
    initialRoute.itemId
      ? {
          id: initialRoute.itemId,
          projectId: initialQueryProject,
          nonce: 1,
        }
      : undefined,
  );
  const [recoveryBackupsNonce, setRecoveryBackupsNonce] = useState(0);
  const [navigationTarget, setNavigationTarget] = useState<NavigationTarget | null>(null);
  const [routeTargetState, setRouteTargetState] = useState<RestoredRouteTarget | null>(() =>
    routeToNavigationTarget(initialRoute, {
      fallbackProjectId: null,
      nonce: 1,
    }),
  );
  const [preferredProjectId, setPreferredProjectId] = useState<string | null>(
    () => initialQueryProject ?? readStoredSessionValue("active-project"),
  );
  const [selectedDataWorkspace, setSelectedDataWorkspace] = useState<string | null>(
    () => initialQueryDataWorkspace ?? readStoredSessionValue("data-workspace"),
  );
  const [pendingWorkspaceRef, setPendingWorkspaceRef] = useState<StoredWorkspaceRef | null>(() => {
    if (initialQueryWorkspace) {
      const targetProj = initialQueryProject ?? readStoredSessionValue("active-project");
      return targetProj ? { projectId: targetProj, workspaceId: initialQueryWorkspace } : null;
    }
    return readStoredWorkspaceRef();
  });
  const [restoredContextNotice, setRestoredContextNotice] = useState<string | null>(null);
  const [navAdvancedOpen, setNavAdvancedOpen] = useState(true);
  const initialWasBareRootRef = useRef<boolean>(
    typeof window !== "undefined" ? isBareRootLocation(window.location, readWebBasePath()) : true,
  );
  const userNavigatedRef = useRef(false);
  const [activeSpace, setActiveSpace] = useState<Destination>(() => initialRoute.destination);
  const [unknownRoutePath, setUnknownRoutePath] = useState<string | null>(() =>
    initialRoute.notFound ? initialRoute.unknownPath : null,
  );
  const [workflowRouteView, setWorkflowRouteView] = useState<WorkflowRouteView | undefined>(() =>
    initialRoute.destination === "workflows"
      ? routeSubViewToWorkflowView(initialRoute.subView)
      : undefined,
  );
  const [connectedAttempt, setConnectedAttempt] = useState(0);
  const [daemonHealthChangeSignal, setDaemonHealthChangeSignal] = useState(0);
  const recoveryPollBusRef = useRef<RecoveryPollBus | null>(null);
  recoveryPollBusRef.current ??= createRecoveryPollBus();
  const [transportDisconnectDetected, setTransportDisconnectDetected] = useState(false);
  const transportDisconnectDetectedRef = useRef(false);
  const [transportDisconnectMessage, setTransportDisconnectMessage] = useState<string | null>(null);
  const transportDisconnectMessageRef = useRef<string | null>(null);
  const transportFailureSeqRef = useRef(0);
  const reconnectTimerRef = useRef<number | null>(null);
  const reconnectBackoffIndexRef = useRef(0);
  const pollNowRef = useRef<() => void>(() => {});
  const { t, locale } = useI18n();
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [tourOpen, setTourOpen] = useState<boolean>(() => shouldAutoStartTour("unleash"));
  const paletteCloseReasonRef = useRef<"cancel" | "navigate">("cancel");
  const pendingSpaceFocusRef = useRef<Destination | null>(null);
  const mainColumnRef = useRef<HTMLElement>(null);
  const [isNarrowNav, setIsNarrowNav] = useState<boolean>(() => readNarrowNavMatches(uiScale));
  const [settingsSubView, setSettingsSubView] = useState<SettingsSubView>(() =>
    initialRoute.destination === "settings"
      ? routeSubViewToSettingsSubView(initialRoute.subView)
      : "profiles",
  );
  const settingsSubViewRef = useRef<SettingsSubView>(settingsSubView);
  settingsSubViewRef.current = settingsSubView;
  const [settingsSubViewRequest, setSettingsSubViewRequest] = useState(0);
  const navigateSettingsSubView = useCallback((next: SettingsSubView) => {
    userNavigatedRef.current = true;
    settingsSubViewRef.current = next;
    setSettingsSubView(next);
    setSettingsSubViewRequest((n) => n + 1);
    if (typeof window !== "undefined") {
      const demoQuery = readDemoPreserveQuery();
      pushUnleashRoute(
        {
          destination: "settings",
          subView: settingsSubViewToRouteSubView(next),
          ...(demoQuery ? { query: demoQuery } : {}),
        },
        readWebBasePath(),
      );
    }
  }, []);
  const [overviewFocusReq, setOverviewFocusReq] = useState<{
    readonly target: "create_project";
    readonly nonce: number;
  } | null>(null);
  const [desktopExpanded, setDesktopExpanded] = useState(true);
  const [mobileExpanded, setMobileExpanded] = useState(false);
  const paletteOpenerRef = useRef<HTMLElement | null>(null);
  const wasPaletteOpenRef = useRef(false);

  const scheduleHealthProbe = useCallback((delayMs: number) => {
    if (reconnectTimerRef.current !== null) {
      return;
    }
    reconnectTimerRef.current = window.setTimeout(() => {
      reconnectTimerRef.current = null;
      pollNowRef.current();
    }, delayMs);
  }, []);

  useEffect(
    () => () => {
      if (reconnectTimerRef.current !== null) {
        window.clearTimeout(reconnectTimerRef.current);
        reconnectTimerRef.current = null;
      }
    },
    [],
  );

  const triggerUnreachableAuthRecovery = useCallback(() => {
    if (
      !isAutoWebMode ||
      webAuthStatusRef.current !== null ||
      webAuthProbeStateRef.current !== "unreachable" ||
      authProbeInFlightRef.current ||
      unreachableAutoRecoveryDoneRef.current
    ) {
      return;
    }
    unreachableAutoRecoveryDoneRef.current = true;
    authProbeInFlightRef.current = true;
    webAuthProbeStateRef.current = "pending";
    setWebAuthProbeState("pending");
    setAuthProbeNonce((n) => n + 1);
  }, [isAutoWebMode]);

  const transport = useMemo<TransportAdapter>(() => {
    const flagTransportDrop = (probeDelayMs: number, message?: string): void => {
      transportFailureSeqRef.current += 1;
      if (!transportDisconnectDetectedRef.current) {
        transportDisconnectDetectedRef.current = true;
        setTransportDisconnectDetected(true);
      }
      if (message && transportDisconnectMessageRef.current !== message) {
        transportDisconnectMessageRef.current = message;
        setTransportDisconnectMessage(message);
      }
      if (!effectiveDemoMode) {
        scheduleHealthProbe(probeDelayMs);
      }
    };
    const maybeRecoverUnreachableAuth = (error: unknown): void => {
      const status = getHttpErrorStatus(error);
      if (status === 401 || status === 403) {
        triggerUnreachableAuthRecovery();
      }
    };
    const rejectIfAuthBlocked = (): Promise<never> | null => {
      if (isWebAuthBlockedRef.current || loggingOutRef.current) {
        return Promise.reject(
          Object.assign(new Error(translate("ui.App.requete_annulee_637d13")), {
            code: "ClientCancelled",
            retry_class: "never",
          }),
        );
      }
      return null;
    };
    return {
      async executeQuery(operation, request) {
        const blocked = rejectIfAuthBlocked();
        if (blocked) {
          return blocked;
        }
        if (operation === "GetDaemonStatus") {
          const seqBefore = transportFailureSeqRef.current;
          try {
            const res = await baseTransport.executeQuery(operation, request);
            if (transportFailureSeqRef.current === seqBefore) {
              if (transportDisconnectDetectedRef.current) {
                transportDisconnectDetectedRef.current = false;
                setTransportDisconnectDetected(false);
              }
              if (transportDisconnectMessageRef.current !== null) {
                transportDisconnectMessageRef.current = null;
                setTransportDisconnectMessage(null);
              }
            }
            return res;
          } catch (error) {
            if (extractErrorDetails(error).code !== "ClientCancelled") {
              maybeRecoverUnreachableAuth(error);
              if (!transportDisconnectDetectedRef.current) {
                transportDisconnectDetectedRef.current = true;
                setTransportDisconnectDetected(true);
              }
              const errMsg = extractErrorDetails(error).message;
              if (transportDisconnectMessageRef.current !== errMsg) {
                transportDisconnectMessageRef.current = errMsg;
                setTransportDisconnectMessage(errMsg);
              }
            }
            throw error;
          }
        }
        try {
          return await baseTransport.executeQuery(operation, request);
        } catch (error) {
          if (extractErrorDetails(error).code !== "ClientCancelled") {
            maybeRecoverUnreachableAuth(error);
            if (isTransportDisconnectError(error)) {
              flagTransportDrop(80, extractErrorDetails(error).message);
            }
          }
          throw error;
        }
      },
      async submitCommand(operation, request) {
        const blocked = rejectIfAuthBlocked();
        if (blocked) {
          return blocked;
        }
        try {
          return await baseTransport.submitCommand(operation, request);
        } catch (error) {
          if (extractErrorDetails(error).code !== "ClientCancelled") {
            maybeRecoverUnreachableAuth(error);
            if (isTransportDisconnectError(error)) {
              flagTransportDrop(80, extractErrorDetails(error).message);
            }
          }
          throw error;
        }
      },
      async subscribeEvents(request, onNotification) {
        const blocked = rejectIfAuthBlocked();
        if (blocked) {
          return blocked;
        }
        try {
          return await baseTransport.subscribeEvents(request, (notification) => {
            onNotification(notification);
            if (notification.kind === "disconnected") {
              flagTransportDrop(150, notification.reason);
            }
          });
        } catch (error) {
          if (extractErrorDetails(error).code !== "ClientCancelled") {
            maybeRecoverUnreachableAuth(error);
            if (isTransportDisconnectError(error)) {
              flagTransportDrop(80, extractErrorDetails(error).message);
            }
          }
          throw error;
        }
      },
      renderMarkdownAst(markdown) {
        return baseTransport.renderMarkdownAst(markdown);
      },
      listExposedOperations() {
        return baseTransport.listExposedOperations();
      },
      ...(baseTransport.completeNativeSecretImport
        ? {
            completeNativeSecretImport(spec) {
              if (!baseTransport.completeNativeSecretImport) {
                return Promise.reject(new Error(translate("shell.nativeImportUnavailable")));
              }
              return baseTransport.completeNativeSecretImport(spec);
            },
          }
        : {}),
    };
  }, [baseTransport, effectiveDemoMode, scheduleHealthProbe, triggerUnreachableAuthRecovery]);

  useLayoutEffect(() => {
    const viewport = document.scrollingElement;
    if (viewport) {
      viewport.scrollTop = 0;
      viewport.scrollLeft = 0;
    }
  }, [activeSpace]);

  const lastAppliedThemeRef = useRef<ThemeMode | null>(null);

  useLayoutEffect(() => {
    lastAppliedThemeRef.current = theme;
    document.documentElement.setAttribute("data-theme", theme);
    document.documentElement.dataset.themePreference = themePreference;
  }, [theme, themePreference]);

  useLayoutEffect(() => {
    document.documentElement.setAttribute("data-ui-scale", String(uiScale));
  }, [uiScale]);

  useEffect(() => {
    if (initialRoute.wasLegacy && typeof window !== "undefined") {
      replaceUnleashRoute(
        {
          destination: initialRoute.destination,
          itemId: initialRoute.itemId,
          subView: initialRoute.subView,
          query: initialRoute.query,
        },
        readWebBasePath(),
      );
    }
  }, [initialRoute]);

  useEffect(() => {
    document.title = formatUnleashPageTitle(isWebAuthBlocked ? null : activeSpace);
  }, [activeSpace, isWebAuthBlocked, locale]);

  useEffect(() => {
    // R2-V1-AUI-0958 : lire event.detail en priorité avant tout repli localStorage
    // afin que taille/thème/raccourcis s'appliquent immédiatement même en stockage bloqué.
    const syncPreferences = (event?: Event): void => {
      const detail =
        event instanceof CustomEvent &&
        typeof event.detail === "object" &&
        event.detail !== null &&
        !Array.isArray(event.detail)
          ? (event.detail as Record<string, unknown>)
          : null;
      if (detail) {
        const rawScale = detail.scale;
        if (rawScale === 100 || rawScale === 125 || rawScale === 150 || rawScale === 200) {
          setUiScale(rawScale);
        }
        const rawMode = detail.mode;
        if (rawMode === "single_key" || rawMode === "alt_modifier" || rawMode === "disabled") {
          setShortcutMode(rawMode);
        }
        const rawTheme = detail.preference ?? detail.theme;
        if (rawTheme === "light" || rawTheme === "dark" || rawTheme === "system") {
          setThemePreference(rawTheme);
        }
        if (rawScale !== undefined || rawMode !== undefined || rawTheme !== undefined) {
          return;
        }
      }
      setUiScale(readUiScalePreference());
      setShortcutMode(readShortcutModePreference());
      const storedTheme = readThemePreference();
      if (storedTheme !== null) {
        setThemePreference(storedTheme);
      }
    };
    const unsubscribeTheme = subscribeOvptThemeBridge((snapshot) => {
      setThemePreference(snapshot.preference);
    });
    const themeAttrObserver = new MutationObserver(() => {
      const prefAttr = document.documentElement.dataset.themePreference;
      if (prefAttr === "system") {
        setThemePreference((cur) => (cur === "system" ? cur : "system"));
        return;
      }
      const attr = document.documentElement.getAttribute("data-theme");
      if (attr === "light" || attr === "dark") {
        if (attr === lastAppliedThemeRef.current) {
          return;
        }
        lastAppliedThemeRef.current = attr;
        setThemePreference((cur) => (cur === attr ? cur : attr));
      }
    });
    themeAttrObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme"],
    });
    window.addEventListener(UI_PREFERENCES_CHANGED_EVENT, syncPreferences);
    window.addEventListener("storage", syncPreferences);
    return () => {
      unsubscribeTheme();
      themeAttrObserver.disconnect();
      window.removeEventListener(UI_PREFERENCES_CHANGED_EVENT, syncPreferences);
      window.removeEventListener("storage", syncPreferences);
    };
  }, []);

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
      return;
    }
    const media = window.matchMedia("(prefers-color-scheme: dark)");
    const onSchemeChange = (): void => {
      setSystemDark(media.matches);
    };
    onSchemeChange();
    media.addEventListener("change", onSchemeChange);
    return () => {
      media.removeEventListener("change", onSchemeChange);
    };
  }, []);

  useEffect(() => {
    const updateOrientation = (): void => {
      setIsNarrowNav(readNarrowNavMatches(uiScale));
    };
    updateOrientation();
    const media =
      typeof window.matchMedia === "function"
        ? window.matchMedia(`(max-width: ${String((800 * uiScale) / 100)}px)`)
        : null;
    media?.addEventListener("change", updateOrientation);
    window.addEventListener("resize", updateOrientation);
    return () => {
      media?.removeEventListener("change", updateOrientation);
      window.removeEventListener("resize", updateOrientation);
    };
  }, [uiScale]);

  const hasInspector =
    activeSpace === "overview" ||
    activeSpace === "agents" ||
    activeSpace === "conversations" ||
    activeSpace === "activity";

  useEffect(() => {
    authRequiredHandlerRef.current = () => {
      webTransport?.setCsrfToken(null);
      if (webAuthStatusRef.current === null) {
        triggerUnreachableAuthRecovery();
        return;
      }
      const wasAuthenticated = webAuthStatusRef.current.authenticated;
      if (wasAuthenticated && !loggingOutRef.current) {
        setSessionExpired(true);
      }
      isWebAuthBlockedRef.current = isAutoWebMode;
      setWebAuthStatus((prev) => {
        const next = prev ? { ...prev, authenticated: false, csrf_token: null } : prev;
        webAuthStatusRef.current = next;
        return next;
      });
      setAuthProbeNonce((n) => n + 1);
    };
  }, [isAutoWebMode, triggerUnreachableAuthRecovery, webTransport]);

  const applyFetchedWebAuthStatus = useCallback(
    (status: WebAuthStatus | null): AuthRetryOutcome => {
      if (!webTransport) {
        return "unreachable";
      }
      if (status === null) {
        webAuthProbeStateRef.current = "unreachable";
        setWebAuthProbeState("unreachable");
        if (retryDaemonAfterUnreachableProbeRef.current) {
          retryDaemonAfterUnreachableProbeRef.current = false;
          setConnectedAttempt((n) => n + 1);
        }
        return "unreachable";
      }
      retryDaemonAfterUnreachableProbeRef.current = false;
      unreachableAutoRecoveryDoneRef.current = false;
      webTransport.setCsrfToken(status.csrf_token);
      webAuthStatusRef.current = status;
      isWebAuthBlockedRef.current = !status.authenticated;
      webAuthProbeStateRef.current = "ready";
      setWebAuthStatus(status);
      setWebAuthProbeState("ready");
      if (
        isEnterpriseShellSession(status) &&
        !userNavigatedRef.current &&
        initialWasBareRootRef.current &&
        typeof window !== "undefined"
      ) {
        initialWasBareRootRef.current = false;
        const currentQuery = new URLSearchParams(window.location.search);
        currentQuery.delete("view");
        currentQuery.delete("space");
        setActiveSpace("chat");
        replaceUnleashRoute({ destination: "chat", query: currentQuery }, readWebBasePath());
      }
      if (status.authenticated) {
        clearSilentSsoFlag();
        setSessionExpired(false);
        setPostLogoutEndSessionUrl(null);
        setPostLogoutPropagation(null);
        setTransportDisconnectDetected(false);
        setTransportDisconnectMessage(null);
        setConnectedAttempt((n) => n + 1);
        pollNowRef.current();
        return "authenticated";
      }
      return "unauthenticated";
    },
    [webTransport],
  );

  useEffect(() => {
    if (!isAutoWebMode || !webTransport) {
      webAuthProbeStateRef.current = "ready";
      setWebAuthProbeState("ready");
      return;
    }
    let cancelled = false;
    authProbeInFlightRef.current = true;
    void webTransport
      .fetchAuthStatus()
      .then((status) => {
        if (cancelled) {
          return;
        }
        applyFetchedWebAuthStatus(status);
      })
      .finally(() => {
        if (!cancelled) {
          authProbeInFlightRef.current = false;
        }
      });
    return () => {
      cancelled = true;
    };
  }, [applyFetchedWebAuthStatus, authProbeNonce, isAutoWebMode, webTransport]);

  const handleRetryAuthStatus = useCallback(async (): Promise<AuthRetryOutcome> => {
    if (!webTransport) {
      return "unreachable";
    }
    authProbeInFlightRef.current = true;
    try {
      const status = await webTransport.fetchAuthStatus();
      return applyFetchedWebAuthStatus(status);
    } finally {
      authProbeInFlightRef.current = false;
    }
  }, [applyFetchedWebAuthStatus, webTransport]);

  // AUI-0844 : isoler la sonde périodique GetDaemonStatus afin de ne réévaluer App
  // que lorsque l'état ou les valeurs décodées changent réellement.
  const [daemonStatus, setDaemonStatus] = useState<Reading<AppDaemonStatus>>({
    state: "loading",
  });
  const daemonStatusRef = useRef<Reading<AppDaemonStatus>>(daemonStatus);
  daemonStatusRef.current = daemonStatus;
  const lastDaemonValidRef = useRef<{
    readonly transport: TransportAdapter;
    readonly data: AppDaemonStatus;
  } | null>(null);
  const daemonPollOwnerRef = useRef<number | null>(null);
  const daemonPollSeqRef = useRef(0);
  const daemonPollPendingRerunRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    if (blockAutoDaemonReads) {
      return;
    }
    const cancelState = { cancelled: false };
    const isCancelled = (): boolean => cancelState.cancelled;
    let pollTimer: number | null = null;

    const commitReading = (next: Reading<AppDaemonStatus>): void => {
      if (isCancelled()) {
        return;
      }
      if (!sameDaemonReading(daemonStatusRef.current, next)) {
        const hadPreviousReady =
          daemonStatusRef.current.state === "ready" || daemonStatusRef.current.state === "error";
        daemonStatusRef.current = next;
        setDaemonStatus(next);
        // R2-V1-AUI-0875 : avertir GlobalHealthPill uniquement lors d'un changement réel de santé.
        if (hadPreviousReady && next.state !== "loading") {
          setDaemonHealthChangeSignal((n) => n + 1);
        }
      }
    };

    const scheduleNext = (healthy: boolean): void => {
      if (isCancelled() || effectiveDemoMode) {
        return;
      }
      if (pollTimer !== null) {
        window.clearTimeout(pollTimer);
        pollTimer = null;
      }
      if (healthy) {
        reconnectBackoffIndexRef.current = 0;
      }
      const delayMs = healthy
        ? DAEMON_HEALTH_POLL_MS
        : (RECONNECT_BACKOFF_MS[
            Math.min(reconnectBackoffIndexRef.current, RECONNECT_BACKOFF_MS.length - 1)
          ] ?? 5000);
      pollTimer = window.setTimeout(() => {
        pollTimer = null;
        if (!healthy) {
          reconnectBackoffIndexRef.current = Math.min(
            reconnectBackoffIndexRef.current + 1,
            RECONNECT_BACKOFF_MS.length - 1,
          );
        }
        void runProbe(false);
      }, delayMs);
    };

    const runProbe = async (isInitialOrExplicit: boolean): Promise<void> => {
      if (isCancelled()) {
        return;
      }
      // AUI-4499 : si une ancienne lecture est encore en cours, mémoriser la relance pour
      // l'exécuter dès que le propriétaire courant libère son verrou.
      if (daemonPollOwnerRef.current !== null) {
        daemonPollPendingRerunRef.current = () => {
          if (!isCancelled()) {
            void runProbe(isInitialOrExplicit);
          }
        };
        return;
      }
      const ownerToken = ++daemonPollSeqRef.current;
      daemonPollOwnerRef.current = ownerToken;
      if (isInitialOrExplicit) {
        const prev =
          lastDaemonValidRef.current?.transport === transport
            ? lastDaemonValidRef.current.data
            : undefined;
        commitReading(
          prev !== undefined ? { state: "loading", previousData: prev } : { state: "loading" },
        );
      }
      try {
        const { result } = await transport.executeQuery("GetDaemonStatus", DAEMON_STATUS_REQUEST);
        if (isCancelled()) {
          return;
        }
        try {
          const decoded = decodeAppDaemonStatus(result);
          lastDaemonValidRef.current = { transport, data: decoded };
          commitReading({ state: "ready", data: decoded });
          if (decoded.mode === "read_only_recovery" && !isInitialOrExplicit) {
            recoveryPollBusRef.current?.notify();
          }
          scheduleNext(decoded.mode === "ready");
        } catch (err) {
          const prev =
            lastDaemonValidRef.current?.transport === transport
              ? lastDaemonValidRef.current.data
              : undefined;
          commitReading({
            state: "error",
            message: err instanceof Error ? err.message : "Projection IPC illisible",
            ...(prev !== undefined ? { previousData: prev } : {}),
          });
          scheduleNext(false);
        }
      } catch (error: unknown) {
        if (isCancelled()) {
          return;
        }
        const details = extractErrorDetails(error);
        const prev =
          lastDaemonValidRef.current?.transport === transport
            ? lastDaemonValidRef.current.data
            : undefined;
        commitReading({
          state: "error",
          ...(details.code ? { code: details.code } : {}),
          ...(details.message ? { message: details.message } : {}),
          ...(prev !== undefined ? { previousData: prev } : {}),
        });
        scheduleNext(false);
      } finally {
        if (daemonPollOwnerRef.current === ownerToken) {
          daemonPollOwnerRef.current = null;
          const pendingRerun = daemonPollPendingRerunRef.current;
          daemonPollPendingRerunRef.current = null;
          if (pendingRerun) {
            pendingRerun();
          }
        }
      }
    };

    pollNowRef.current = () => {
      if (pollTimer !== null) {
        window.clearTimeout(pollTimer);
        pollTimer = null;
      }
      void runProbe(false);
    };

    void runProbe(true);

    return () => {
      cancelState.cancelled = true;
      if (pollTimer !== null) {
        window.clearTimeout(pollTimer);
        pollTimer = null;
      }
      pollNowRef.current = () => {};
    };
  }, [blockAutoDaemonReads, connectedAttempt, effectiveDemoMode, transport]);

  // Préserve le dernier statut prêt/mode lors des sondages de fond (loading + previousData)
  // afin de ne pas faire clignoter l'en-tête ni démonter/rouvrir TimelinePanel toutes les 3 s.
  const effectiveDaemonStatusData =
    daemonStatus.state === "ready"
      ? daemonStatus.data
      : daemonStatus.state === "loading"
        ? (daemonStatus.previousData ?? null)
        : null;
  const baseConnectionState: ConnectionNoticeState =
    effectiveDaemonStatusData !== null
      ? effectiveDaemonStatusData.mode === "ready"
        ? "connected"
        : "daemon non prêt"
      : daemonStatus.state === "error"
        ? "disconnected"
        : "connecting";
  const connectionState: ConnectionNoticeState = transportDisconnectDetected
    ? "disconnected"
    : baseConnectionState;
  const daemonReady = connectionState === "connected" && !blockAutoDaemonReads;
  const isReadOnlyRecovery =
    connectionState === "daemon non prêt" &&
    effectiveDaemonStatusData?.mode === "read_only_recovery";

  const [demoReportAstOverride, setDemoReportAstOverride] = useState<MarkdownDocumentAst | null>(
    null,
  );
  const [liveStatus, setLiveStatus] = useState(t("ui.App.ovpt_unleash_pret_cb2162"));
  const [logoutError, setLogoutError] = useState<string | null>(null);
  const [sseConnectedLive, setSseConnectedLive] = useState(true);

  useEffect(() => {
    if (!isAutoWebMode || !webTransport?.onSseConnectionChange) {
      return;
    }
    return webTransport.onSseConnectionChange((live) => {
      setSseConnectedLive(live);
    });
  }, [isAutoWebMode, webTransport]);

  const demoAgents = useMemo(
    () => (effectiveDemoMode ? buildAgentTree(agentCount) : []),
    [agentCount, effectiveDemoMode],
  );
  const demoDiff = useMemo(
    () => (effectiveDemoMode ? buildTenThousandLineDiff(diffLineCount) : null),
    [diffLineCount, effectiveDemoMode],
  );
  const demoReportAst = useMemo(
    () =>
      effectiveDemoMode
        ? (demoReportAstOverride ?? initialReportAst ?? buildInitialReportAst())
        : null,
    [demoReportAstOverride, effectiveDemoMode, initialReportAst],
  );

  // Projections réelles du daemon en mode connecté (désactivées si demoMode=true, sonde/auth bloquée ou avant mode ready)
  const shouldFetchConnectedHome = !effectiveDemoMode && !blockAutoDaemonReads && daemonReady;
  const contextCatalogueEnabled = effectiveDemoMode || (!blockAutoDaemonReads && daemonReady);
  const [sharedProjectsAttempt, setSharedProjectsAttempt] = useState(0);
  const refreshSharedProjects = useCallback(() => {
    setSharedProjectsAttempt((n) => n + 1);
  }, []);
  const connectedProjectsDir = useProjectDirectory(
    transport,
    preferredProjectId,
    connectedAttempt + sharedProjectsAttempt,
    contextCatalogueEnabled,
  );
  const selectedProjectId = connectedProjectsDir.selectedProjectId;
  const catalog = useWorkspaceCatalog(transport, contextCatalogueEnabled, connectedAttempt);
  const [workspaceSelection, setWorkspaceSelection] = useState<{
    choice: WorkspaceChoice;
    source: TransportAdapter;
  } | null>(null);

  const connectedProjects = connectedProjectsDir.projects;
  const connectedProjectsState = connectedProjectsDir.projectsRead.state;
  const setConnectedSelectedProjectId = connectedProjectsDir.setSelectedProjectId;

  // AUI-4249 : vérifier le projet restauré (URL / session) une fois la liste chargée.
  useEffect(() => {
    if (connectedProjectsState !== "ready" || preferredProjectId === null) {
      return;
    }
    const exists = connectedProjects.some((p) => p.id === preferredProjectId);
    if (!exists) {
      writeStoredSessionValue("active-project", null);
      writeStoredWorkspaceRef(null);
      setPreferredProjectId(null);
      setPendingWorkspaceRef(null);
      setConnectedSelectedProjectId(null);
      const fallbackName = connectedProjects[0]?.name ?? null;
      const notice = fallbackName
        ? translate("ui.App.le_projet_precedemment_selec_aafb50", { p0: fallbackName })
        : translate("ui.App.le_projet_precedemment_selec_45092d");
      setRestoredContextNotice(notice);
      setLiveStatus(notice);
    }
  }, [
    connectedProjects,
    connectedProjectsState,
    preferredProjectId,
    setConnectedSelectedProjectId,
  ]);

  // AUI-4249 : restaurer l'espace de travail actif (URL / session) après vérification du catalogue.
  useEffect(() => {
    if (
      !contextCatalogueEnabled ||
      catalog.error ||
      pendingWorkspaceRef === null ||
      selectedProjectId === null
    ) {
      return;
    }
    if (pendingWorkspaceRef.projectId !== selectedProjectId) {
      return;
    }
    const found = catalog.items.find(
      (item) => item.id === pendingWorkspaceRef.workspaceId && item.projectId === selectedProjectId,
    );
    if (found) {
      setWorkspaceSelection({ choice: found, source: transport });
      setPendingWorkspaceRef(null);
      return;
    }
    if (catalog.items.length > 0) {
      writeStoredWorkspaceRef(null);
      setPendingWorkspaceRef(null);
      const notice = translate("ui.App.l_espace_de_travail_precedem_f623a9");
      setRestoredContextNotice(notice);
      setLiveStatus(notice);
      return;
    }
    let cancelled = false;
    void transport
      .executeQuery("ListWorkspaces", {
        project_id: null,
        payload: { page_size: 200 },
      })
      .then(({ result }) => {
        if (cancelled) {
          return;
        }
        const rows = decodeRecordList(result, ["items", "workspaces"]);
        const present = rows.some(
          (row) =>
            readOptionalString(row, "workspace_id") === pendingWorkspaceRef.workspaceId &&
            readOptionalString(row, "project_id") === selectedProjectId,
        );
        if (!present) {
          writeStoredWorkspaceRef(null);
          setPendingWorkspaceRef(null);
          const notice = translate("ui.App.l_espace_de_travail_precedem_f623a9");
          setRestoredContextNotice(notice);
          setLiveStatus(notice);
        }
      })
      .catch(() => {
        // Erreur réseau transitoire : conserver la préférence en attente d'une lecture valide.
      });
    return () => {
      cancelled = true;
    };
  }, [
    catalog.error,
    catalog.items,
    contextCatalogueEnabled,
    pendingWorkspaceRef,
    selectedProjectId,
    transport,
  ]);
  const choice =
    workspaceSelection?.source === transport &&
    workspaceSelection.choice.projectId === selectedProjectId
      ? workspaceSelection.choice
      : null;
  const listedWorkspace = choice
    ? catalog.items.find((item) => item.id === choice.id && item.projectId === selectedProjectId)
    : null;
  const workspace = listedWorkspace ?? choice;
  const workspaceChoices = useMemo(
    () => (choice && !listedWorkspace ? [...catalog.items, choice] : catalog.items),
    [catalog.items, choice, listedWorkspace],
  );
  const clearTransientCreationIntents = useCallback((keepSpace?: Destination) => {
    if (keepSpace !== "workflows") {
      setWorkflowWizardRequest(0);
      setWorkflowIntent(undefined);
    }
    if (keepSpace !== "agents") {
      setAgentCreationRequest(undefined);
    }
    if (keepSpace !== "settings") {
      setProviderWizardRequest(0);
    }
    if (keepSpace !== "workspaces") {
      setWorkspaceCreateRequest(0);
    }
    if (keepSpace !== "overview") {
      setOverviewFocusReq(null);
    }
    if (keepSpace !== "activity") {
      setTerminalSelection(undefined);
    }
  }, []);

  const selectProject = connectedProjectsDir.setSelectedProjectId;
  const setGlobalProject = useCallback(
    (id: string | null) => {
      clearTransientCreationIntents();
      setRestoredContextNotice(null);
      setPreferredProjectId(id);
      setPendingWorkspaceRef(null);
      writeStoredSessionValue("active-project", id);
      writeStoredWorkspaceRef(null);
      setWorkspaceSelection(null);
      selectProject(id);
    },
    [clearTransientCreationIntents, selectProject],
  );
  const setGlobalWorkspace = useCallback(
    (next: WorkspaceChoice | null) => {
      setRestoredContextNotice(null);
      setPendingWorkspaceRef(null);
      if (next) {
        if (next.projectId !== selectedProjectId) {
          setPreferredProjectId(next.projectId);
          writeStoredSessionValue("active-project", next.projectId);
          selectProject(next.projectId);
        }
        writeStoredWorkspaceRef({ projectId: next.projectId, workspaceId: next.id });
        setWorkspaceSelection({ choice: next, source: transport });
      } else {
        writeStoredWorkspaceRef(null);
        setWorkspaceSelection(null);
      }
    },
    [selectProject, selectedProjectId, transport],
  );
  const globalContext = useMemo(
    () => ({
      projectId: selectedProjectId,
      setProjectId: setGlobalProject,
      workspace,
      setWorkspace: setGlobalWorkspace,
    }),
    [selectedProjectId, setGlobalProject, workspace, setGlobalWorkspace],
  );
  const activeRepoId =
    workspace?.repoId ?? connectedProjectsDir.selectedProject?.repositories[0]?.repoId ?? null;
  const activeRootPath =
    workspace?.rootPath ?? connectedProjectsDir.selectedProject?.primaryRootPath ?? null;
  const gitRequest = useMemo<GuiQueryInput | null>(
    () =>
      daemonReady && activeRepoId
        ? {
            project_id: selectedProjectId,
            payload: { repo_id: activeRepoId },
          }
        : null,
    [daemonReady, activeRepoId, selectedProjectId],
  );
  const gitRead = useIpcRead(
    transport,
    "ListWorktrees",
    gitRequest,
    decodeTopBarWorktrees,
    connectedAttempt,
  );
  const gitObservation =
    gitRead.state === "ready" ? gitRead.data.find((item) => item.path === activeRootPath) : null;
  const connectedRootReq = useMemo<GuiQueryInput | null>(
    () => (shouldFetchConnectedHome ? { project_id: null, payload: {} } : null),
    [shouldFetchConnectedHome],
  );
  const connectedScopedReq = useMemo<GuiQueryInput | null>(
    () => (shouldFetchConnectedHome ? { project_id: selectedProjectId, payload: {} } : null),
    [selectedProjectId, shouldFetchConnectedHome],
  );

  const connectedOverviewRead = useIpcRead(
    transport,
    "GetOverview",
    connectedRootReq,
    decodeDaemonOverview,
    connectedAttempt,
  );
  const connectedAgentsRead = useIpcRead(
    transport,
    "ListAgents",
    connectedScopedReq,
    decodeAgentTreeNodes,
    connectedAttempt,
  );
  const connectedAgents = useMemo(
    () => (connectedAgentsRead.state === "ready" ? connectedAgentsRead.data : []),
    [connectedAgentsRead],
  );
  const effectiveAgents = effectiveDemoMode ? demoAgents : connectedAgents;

  const connectedOverviewSummary =
    connectedOverviewRead.state === "ready"
      ? connectedOverviewRead.data
      : (connectedOverviewRead.previousData ?? null);

  const connectedPool = useMemo<PoolStatus | null>(() => {
    const ds = daemonStatus.state === "ready" ? daemonStatus.data : null;
    const ov = connectedOverviewSummary;
    const activeSlots = ov?.activeSlots ?? ds?.activeSlots ?? null;
    const configuredLimit = ov?.configuredLimit ?? ds?.configuredLimit ?? null;
    const hardMaxLimit = ov?.hardMaxLimit ?? ds?.hardMaxLimit ?? null;
    if (activeSlots === null || configuredLimit === null || hardMaxLimit === null) {
      return null;
    }
    return {
      activeSlots,
      configuredLimit,
      hardMaxLimit,
      controlReserve: ds?.controlReserve ?? null,
      queuedCount: null,
    };
  }, [connectedOverviewSummary, daemonStatus]);
  const effectivePool = effectiveDemoMode ? M0_MISSION_SUMMARY.pool : connectedPool;

  const [userSelectedAgent, setUserSelectedAgent] = useState<AgentNode | null>(null);
  const [selectedEvent, setSelectedEvent] = useState<TimelineEventItem | null>(null);
  const eventInProject =
    selectedEvent?.envelope.project_id === selectedProjectId || effectiveDemoMode
      ? selectedEvent
      : null;

  const effectiveSelectedAgent = useMemo(() => {
    if (userSelectedAgent) {
      const stillPresent = effectiveAgents.find((a) => a.id === userSelectedAgent.id);
      if (stillPresent) {
        return stillPresent;
      }
      if (effectiveDemoMode) {
        return userSelectedAgent;
      }
    }
    if (effectiveDemoMode) {
      return effectiveAgents[0] ?? null;
    }
    return null;
  }, [effectiveAgents, effectiveDemoMode, userSelectedAgent]);

  const refreshConnectedHome = useCallback(() => {
    if (isAutoWebMode && webAuthProbeStateRef.current === "unreachable") {
      unreachableAutoRecoveryDoneRef.current = false;
      retryDaemonAfterUnreachableProbeRef.current = true;
      webAuthProbeStateRef.current = "pending";
      setWebAuthProbeState("pending");
      setAuthProbeNonce((n) => n + 1);
      return;
    }
    setConnectedAttempt((n) => n + 1);
  }, [isAutoWebMode]);

  const prevConnectionStateRef = useRef<ConnectionNoticeState>(connectionState);
  useEffect(() => {
    const prev = prevConnectionStateRef.current;
    prevConnectionStateRef.current = connectionState;
    if (
      !effectiveDemoMode &&
      connectionState === "connected" &&
      (prev === "disconnected" || prev === "daemon non prêt")
    ) {
      refreshConnectedHome();
    }
  }, [connectionState, effectiveDemoMode, refreshConnectedHome]);

  const sharedProjectDirectory = useMemo(
    () => ({
      transport,
      enabled: contextCatalogueEnabled,
      projectsRead: connectedProjectsDir.projectsRead,
      projects: connectedProjectsDir.projects,
      onRefresh: refreshSharedProjects,
    }),
    [
      connectedProjectsDir.projects,
      connectedProjectsDir.projectsRead,
      contextCatalogueEnabled,
      refreshSharedProjects,
      transport,
    ],
  );

  const effectiveNavigationTarget = useMemo<NavigationTarget | null>(() => {
    if (navigationTarget !== null) {
      return navigationTarget;
    }
    if (routeTargetState === null) {
      return null;
    }
    if (routeTargetState.fromRouteWithoutProject) {
      return {
        ...routeTargetState.target,
        projectId: routeTargetState.target.projectId ?? selectedProjectId,
      };
    }
    return routeTargetState.target;
  }, [navigationTarget, routeTargetState, selectedProjectId]);

  const selectSpace = useCallback(
    (spaceId: Destination) => {
      userNavigatedRef.current = true;
      clearTransientCreationIntents(spaceId);
      setMobileExpanded(false);
      setUnknownRoutePath(null);
      if (spaceId !== "workflows") {
        setWorkflowRouteView(undefined);
      }
      setNavigationTarget(null);
      setRouteTargetState(null);
      setActiveSpace(spaceId);
      setLiveStatus(t("ui.App.espace_actif_p0_f1e732", { p0: destinationLabel(spaceId) }));
      if (typeof window !== "undefined") {
        const demoQuery = readDemoPreserveQuery();
        pushUnleashRoute(
          {
            destination: spaceId,
            ...(spaceId === "settings"
              ? { subView: settingsSubViewToRouteSubView(settingsSubViewRef.current) }
              : {}),
            ...(demoQuery ? { query: demoQuery } : {}),
          },
          readWebBasePath(),
        );
      }
    },
    [clearTransientCreationIntents, t],
  );
  const openTarget = useCallback(
    (target: NavigationTarget, event?: TimelineEventItem) => {
      if (target.kind === "event") setSelectedEvent(event ?? null);
      if (target.projectId && target.projectId !== selectedProjectId)
        setGlobalProject(target.projectId);
      const destinationsByKind: ReadonlyMap<NavigationTarget["kind"], Destination> = new Map([
        ["project", "overview"],
        ["goal", "overview"],
        ["mission", "conversations"],
        ["run", "workflows"],
        ["workflow", "workflows"],
        ["model", "settings"],
        ["report", "reports"],
        ["workspace", "workspaces"],
        ["event", "activity"],
      ]);
      if (target.kind === "model") navigateSettingsSubView("profiles");
      const nextDestination = destinationsByKind.get(target.kind) ?? "overview";
      selectSpace(nextDestination);
      if (typeof window !== "undefined" && target.id) {
        const nextQuery = readDemoPreserveQuery() ?? new URLSearchParams();
        if (target.projectId) {
          nextQuery.set("project", target.projectId);
        }
        if (target.kind === "workflow" && target.workflowVersionId) {
          nextQuery.set("workflowVersion", target.workflowVersionId);
        }
        const queryArg = nextQuery.toString().length > 0 ? { query: nextQuery } : {};
        if (target.kind === "run") {
          replaceUnleashRoute(
            {
              destination: "workflows",
              subView: "runs",
              itemId: target.id,
              ...queryArg,
            },
            readWebBasePath(),
          );
        } else if (
          target.kind === "workflow" ||
          target.kind === "mission" ||
          target.kind === "report" ||
          target.kind === "workspace"
        ) {
          replaceUnleashRoute(
            {
              destination: nextDestination,
              itemId: target.id,
              ...queryArg,
            },
            readWebBasePath(),
          );
        }
      }
      setRouteTargetState(null);
      setNavigationTarget(target);
    },
    [navigateSettingsSubView, selectedProjectId, setGlobalProject, selectSpace],
  );

  const openPalette = useCallback(() => {
    const activeEl = document.activeElement;
    paletteOpenerRef.current = activeEl instanceof HTMLElement ? activeEl : null;
    paletteCloseReasonRef.current = "cancel";
    setMobileExpanded(false);
    setPaletteOpen(true);
  }, []);

  const closePalette = useCallback((reason: "cancel" | "navigate" = "cancel") => {
    paletteCloseReasonRef.current = reason;
    setPaletteOpen(false);
  }, []);

  const focusSpaceDestination = useCallback((spaceId: Destination): (() => void) => {
    const tryFocusPanel = (): boolean => {
      const panel = document.getElementById(`space-panel-${spaceId}`);
      if (!panel || panel.hidden) {
        return false;
      }
      if (panel.querySelector(".space-loading")) {
        return false;
      }
      const heading = panel.querySelector<HTMLElement>("h1, h2");
      if (heading) {
        if (!heading.hasAttribute("tabindex")) {
          heading.setAttribute("tabindex", "-1");
        }
        heading.focus();
        return true;
      }
      const interactive = panel.querySelector<HTMLElement>(FOCUSABLE_SELECTOR);
      if (interactive) {
        interactive.focus();
        return true;
      }
      return false;
    };

    if (tryFocusPanel()) {
      return () => {};
    }

    mainColumnRef.current?.focus();
    const panel = document.getElementById(`space-panel-${spaceId}`);
    if (!panel || typeof MutationObserver === "undefined") {
      return () => {};
    }
    let settled = false;
    const observer = new MutationObserver(() => {
      if (!settled && tryFocusPanel()) {
        settled = true;
        observer.disconnect();
        window.clearTimeout(timerId);
      }
    });
    observer.observe(panel, { childList: true, subtree: true });
    const timerId = window.setTimeout(() => {
      if (!settled) {
        settled = true;
        observer.disconnect();
        tryFocusPanel();
      }
    }, 3000);
    return () => {
      settled = true;
      observer.disconnect();
      window.clearTimeout(timerId);
    };
  }, []);

  // AUI-4500 : ne jamais exécuter les raccourcis de la coque lorsqu'elle est masquée par l'écran d'auth/probe.
  const isShellHidden =
    (isAutoWebMode && webTransport !== null && (isWebAuthPending || isWebAuthUnreachable)) ||
    (isWebAuthBlocked && webTransport !== null);

  useEffect(() => {
    const onGlobalKeyDown = (event: globalThis.KeyboardEvent): void => {
      if (isShellHidden || event.defaultPrevented) {
        return;
      }
      const keyLower = event.key.toLowerCase();
      if (event.key === "Escape" && paletteOpen) {
        event.preventDefault();
        closePalette("cancel");
        return;
      }
      // AUI-0845 : respecter les champs éditables et ne jamais détourner Ctrl/Cmd+P (impression).
      if ((event.ctrlKey || event.metaKey) && keyLower === "k" && !isEditableTarget(event.target)) {
        event.preventDefault();
        if (paletteOpen) {
          closePalette("cancel");
        } else {
          openPalette();
        }
        return;
      }
      if (shortcutMode !== "disabled" && !paletteOpen && !isEditableTarget(event.target)) {
        const matchesModifier =
          shortcutMode === "single_key"
            ? !event.ctrlKey && !event.metaKey && !event.altKey
            : event.altKey && !event.ctrlKey && !event.metaKey;
        if (matchesModifier) {
          const digitMatch = /^Digit([0-9])$/.exec(event.code);
          const candidateKey = digitMatch ? digitMatch[1] : event.key;
          const matchedSpace = SPACE_DEFINITIONS.find((space) => space.shortcut === candidateKey);
          if (matchedSpace) {
            event.preventDefault();
            if (mobileExpanded) {
              pendingSpaceFocusRef.current = matchedSpace.id;
            }
            setMobileExpanded(false);
            selectSpace(matchedSpace.id);
          }
        }
      }
    };
    window.addEventListener("keydown", onGlobalKeyDown);
    return () => {
      window.removeEventListener("keydown", onGlobalKeyDown);
    };
  }, [
    closePalette,
    isShellHidden,
    mobileExpanded,
    openPalette,
    paletteOpen,
    selectSpace,
    shortcutMode,
  ]);

  // AUI-4672 / AUI-4705 : restituer le focus au déclencheur sur annulation, mais déplacer
  // le focus vers le titre ou l'action utile de la destination après navigation.
  useLayoutEffect(() => {
    if (paletteOpen) {
      wasPaletteOpenRef.current = true;
      return;
    }
    if (wasPaletteOpenRef.current) {
      wasPaletteOpenRef.current = false;
      if (paletteCloseReasonRef.current === "navigate") {
        return focusSpaceDestination(activeSpace);
      }
      paletteOpenerRef.current?.focus();
      return;
    }
    if (pendingSpaceFocusRef.current === activeSpace) {
      pendingSpaceFocusRef.current = null;
      return focusSpaceDestination(activeSpace);
    }
    return;
  }, [activeSpace, focusSpaceDestination, paletteOpen]);

  const handleWebLogout = useCallback(() => {
    if (!webTransport || loggingOut || loggingOutRef.current) {
      return;
    }
    loggingOutRef.current = true;
    setLoggingOut(true);
    void webTransport
      .logout()
      .then((result) => {
        webTransport.setCsrfToken(null);
        clearStoredNavigationContext();
        setPreferredProjectId(null);
        setPendingWorkspaceRef(null);
        setSelectedDataWorkspace(null);
        setRestoredContextNotice(null);
        selectProject(null);
        setWorkspaceSelection(null);
        const safeEndSession =
          result.end_session_url !== null ? sanitizeHttpsUrl(result.end_session_url) : null;
        setSessionExpired(false);
        setPostLogoutEndSessionUrl(safeEndSession);
        setPostLogoutPropagation(result.revocation_propagation);
        isWebAuthBlockedRef.current = isAutoWebMode;
        setWebAuthStatus((prev) => {
          const next = prev
            ? { ...prev, authenticated: false, actor_label: null, csrf_token: null }
            : prev;
          webAuthStatusRef.current = next;
          return next;
        });
        setLiveStatus(
          result.revocation_propagation === "confirmed"
            ? t("ui.App.session_distante_fermee_et_p_2216d7")
            : result.revocation_propagation === "local_only"
              ? t("ui.App.session_locale_fermee_3f06e1")
              : result.revocation_propagation === "pending_propagation"
                ? t("ui.App.session_locale_fermee_propag_aed967")
                : t("ui.App.session_locale_fermee_propag_6f414b"),
        );
        setLogoutError(null);
        setAuthProbeNonce((n) => n + 1);
      })
      .catch((error: unknown) => {
        const details = extractErrorDetails(error);
        const msg = t("ui.App.echec_de_deconnexion_p0_62da0d", { p0: details.message });
        setLogoutError(msg);
        setLiveStatus(msg);
      })
      .finally(() => {
        loggingOutRef.current = false;
        setLoggingOut(false);
      });
  }, [isAutoWebMode, loggingOut, selectProject, webTransport, t]);

  const handleRefreshAstFromHost = async (): Promise<void> => {
    try {
      const parsed = await transport.renderMarkdownAst(M0_SAMPLE_MARKDOWN_REPORT);
      setDemoReportAstOverride(parsed);
      setLiveStatus(
        t("ui.App.rendu_markdown_actualise_cot_b3bf71", { p0: String(parsed.total_nodes) }),
      );
    } catch (error: unknown) {
      setLiveStatus(
        t("ui.App.impossible_d_actualiser_le_r_567af7", { p0: extractErrorDetails(error).message }),
      );
    }
  };

  const projectsError = connectedProjectsDir.projectsRead.state === "error";

  const openProviderSettings = useCallback(() => {
    navigateSettingsSubView("profiles");
    selectSpace("settings");
  }, [navigateSettingsSubView, selectSpace]);

  const openProviderWizard = useCallback(() => {
    if (webAuthStatusRef.current?.read_only === true) {
      openProviderSettings();
      return;
    }
    navigateSettingsSubView("profiles");
    selectSpace("settings");
    nextProviderWizardIdRef.current += 1;
    setProviderWizardRequest(nextProviderWizardIdRef.current);
  }, [navigateSettingsSubView, openProviderSettings, selectSpace]);

  const openWorkflowWizard = useCallback(() => {
    if (webAuthStatusRef.current?.read_only === true) return;
    selectSpace("workflows");
    nextWorkflowWizardIdRef.current += 1;
    setWorkflowWizardRequest(nextWorkflowWizardIdRef.current);
  }, [selectSpace]);

  const openQuickModelSwitch = useCallback(() => {
    if (webAuthStatusRef.current?.read_only === true) return;
    selectSpace("chat");
    setChatModelSwitchRequest((n) => n + 1);
  }, [selectSpace]);

  const openSecurityGuard = useCallback(() => {
    navigateSettingsSubView("guard_isolation");
    selectSpace("settings");
  }, [navigateSettingsSubView, selectSpace]);

  const openDiffWorkspace = useCallback(() => {
    selectSpace("workspaces");
  }, [selectSpace]);

  const openTerminalActivity = useCallback(() => {
    selectSpace("activity");
  }, [selectSpace]);

  const persistentWorkspace = webAuthStatus?.persistent_workspace ?? null;
  const dataWorkspaceScope = webAuthStatus?.data_workspace_scope ?? null;
  const scribePublicUrl = webAuthStatus?.scribe_public_url ?? null;
  const isEnterpriseMode = isEnterpriseShellSession(webAuthStatus);
  const isEnterpriseModeRef = useRef(isEnterpriseMode);
  isEnterpriseModeRef.current = isEnterpriseMode;
  const allowLocalApiKeys = isEnterprisePolicyLocked(webAuthStatus)
    ? false
    : persistentWorkspace
      ? persistentWorkspace.allow_local_api_keys
      : true;

  useEffect(() => {
    if (
      !isEnterpriseMode ||
      userNavigatedRef.current ||
      !initialWasBareRootRef.current ||
      typeof window === "undefined"
    ) {
      return;
    }
    initialWasBareRootRef.current = false;
    const currentQuery = new URLSearchParams(window.location.search);
    currentQuery.delete("view");
    currentQuery.delete("space");
    setActiveSpace("chat");
    replaceUnleashRoute({ destination: "chat", query: currentQuery }, readWebBasePath());
  }, [isEnterpriseMode]);

  useEffect(() => {
    const handlePopState = (): void => {
      userNavigatedRef.current = true;
      clearTransientCreationIntents();
      // AUI-3441 : refermer palette et menu mobile lors d'un changement via l'historique.
      paletteCloseReasonRef.current = "navigate";
      setPaletteOpen(false);
      setMobileExpanded(false);
      const parsed = parseUnleashRoute(window.location, {
        basePath: readWebBasePath(),
        defaultToChat: isEnterpriseModeRef.current,
      });
      setUnknownRoutePath(parsed.notFound ? parsed.unknownPath : null);
      setWorkflowRouteView(
        parsed.destination === "workflows" ? routeSubViewToWorkflowView(parsed.subView) : undefined,
      );
      // AUI-3392 : restaurer la cible de détail et son projet depuis le chemin sur popstate.
      const rawPopProject =
        parsed.query.get("project")?.trim() ||
        parsed.query.get("runProject")?.trim() ||
        parsed.query.get("draftProject")?.trim() ||
        null;
      if (rawPopProject) {
        setPreferredProjectId(rawPopProject);
        selectProject(rawPopProject);
      }
      nextNavTargetNonceRef.current += 1;
      const restored = routeToNavigationTarget(parsed, {
        fallbackProjectId: null,
        nonce: nextNavTargetNonceRef.current,
      });
      setNavigationTarget(null);
      setRouteTargetState(restored);
      if (parsed.destination === "activity" && parsed.subView === "terminals" && parsed.itemId) {
        setTerminalSelection({
          id: parsed.itemId,
          projectId: rawPopProject,
          nonce: nextNavTargetNonceRef.current,
        });
      }
      // AUI-3393 : ouvrir l'assistant de création de workflow sur retour vers /workflows/new.
      if (parsed.destination === "workflows" && parsed.subView === "new") {
        nextWorkflowWizardIdRef.current += 1;
        setWorkflowWizardRequest(nextWorkflowWizardIdRef.current);
      }
      pendingSpaceFocusRef.current = parsed.destination;
      setActiveSpace(parsed.destination);
      if (parsed.destination === "settings") {
        const mapped = routeSubViewToSettingsSubView(parsed.subView);
        settingsSubViewRef.current = mapped;
        setSettingsSubView(mapped);
        setSettingsSubViewRequest((n) => n + 1);
      }
      setLiveStatus(
        t("ui.App.espace_actif_p0_f1e732", { p0: destinationLabel(parsed.destination) }),
      );
    };
    window.addEventListener("popstate", handlePopState);
    return () => {
      window.removeEventListener("popstate", handlePopState);
    };
  }, [clearTransientCreationIntents, selectProject, t]);

  const handleToggleTheme = useCallback(() => {
    const next: ThemeMode = theme === "light" ? "dark" : "light";
    setThemePreference(next);
    writeThemePreference(next);
  }, [theme]);

  // AUD-P5-UNLEASH-012 + AUI-0847 : sonde réelle ReadGuardHealth avec décodeur stable
  // au niveau module (jamais de boucle de requêtes en espace persistant).
  const persistentGuardRead = useIpcRead(
    transport,
    "ReadGuardHealth",
    persistentWorkspace && daemonReady ? DAEMON_STATUS_REQUEST : null,
    decodePersistentGuardHealth,
    connectedAttempt,
  );
  const persistentGuardHealth: "healthy" | "degraded" | "unavailable" | "unknown" =
    persistentGuardRead.state === "ready"
      ? persistentGuardRead.data
      : persistentGuardRead.state === "error"
        ? "unavailable"
        : "unknown";

  // R2-VIS-B-017 : vérifier réellement la disponibilité du catalogue dynamique avant d'afficher
  // « Modèles entreprise actifs » dans PersistentWorkspaceBanner (y compris repli local).
  const [persistentModelsStatus, setPersistentModelsStatus] =
    useState<PersistentModelsCatalogStatus | null>(null);

  useEffect(() => {
    if (
      !persistentWorkspace ||
      !persistentWorkspace.c14_relay_configured ||
      !isAutoWebMode ||
      !daemonReady
    ) {
      setPersistentModelsStatus(null);
      return;
    }
    const controller = new AbortController();
    setPersistentModelsStatus("loading");
    void fetchDynamicModels({ basePath: readWebBasePath(), signal: controller.signal })
      .then((catalogResponse) => {
        if (controller.signal.aborted) return;
        const normalizedSource = catalogResponse.source.trim().toLowerCase();
        if (
          normalizedSource === "active_profiles_fallback" ||
          normalizedSource === "fallback_local" ||
          normalizedSource === "local_fallback" ||
          normalizedSource.includes("fallback")
        ) {
          setPersistentModelsStatus("fallback_local");
        } else if (normalizedSource === "empty_unconfigured") {
          setPersistentModelsStatus("empty");
        } else {
          setPersistentModelsStatus(catalogResponse.models.length > 0 ? "available" : "empty");
        }
      })
      .catch(() => {
        if (controller.signal.aborted) return;
        setPersistentModelsStatus("error");
      });
    return () => {
      controller.abort();
    };
  }, [connectedAttempt, daemonReady, isAutoWebMode, persistentWorkspace]);

  const activeDataWorkspace =
    selectedDataWorkspace &&
    webAuthStatus?.data_workspace_scope?.authorized_workspaces.includes(selectedDataWorkspace)
      ? selectedDataWorkspace
      : (webAuthStatus?.data_workspace_scope?.slug ?? null);

  // AUI-3834 : valider l'espace de données restauré et annoncer tout repli si retiré des autorisations.
  useEffect(() => {
    const scope = webAuthStatus?.data_workspace_scope;
    if (!scope || selectedDataWorkspace === null) {
      return;
    }
    if (!scope.authorized_workspaces.includes(selectedDataWorkspace)) {
      const removedSlug = selectedDataWorkspace;
      writeStoredSessionValue("data-workspace", null);
      setSelectedDataWorkspace(null);
      const notice = translate("ui.App.l_espace_de_donnees_p0_n_est_3dc1de", {
        p0: removedSlug,
        p1: scope.label || scope.slug,
      });
      setRestoredContextNotice(notice);
      setLiveStatus(notice);
    }
  }, [selectedDataWorkspace, webAuthStatus?.data_workspace_scope]);

  useEffect(() => {
    webTransport?.setActiveWorkspace?.(activeDataWorkspace);
  }, [activeDataWorkspace, webTransport]);

  // R2-V1-AUI-0963 : synchronise le slug ET met à jour le libellé dans RuntimeContext lors d'un basculement d'espace A -> B.
  const effectiveDataWorkspaceScope = useMemo(() => {
    if (!dataWorkspaceScope) {
      return null;
    }
    if (!activeDataWorkspace || dataWorkspaceScope.slug === activeDataWorkspace) {
      return dataWorkspaceScope;
    }
    return {
      ...dataWorkspaceScope,
      workspace_id: null,
      slug: activeDataWorkspace,
      label: formatReadableWorkspaceLabel(null, activeDataWorkspace),
    };
  }, [activeDataWorkspace, dataWorkspaceScope]);

  const runtimeContextValue = useMemo<RuntimeContextValue>(
    () => ({
      runtimeMode: effectiveDemoMode ? "demo" : isAutoWebMode ? "web" : "tauri",
      remoteSession: webAuthStatus,
      persistentWorkspace,
      dataWorkspaceScope: effectiveDataWorkspaceScope,
      scribePublicUrl,
      allowLocalApiKeys,
      hasNativeSecretChannel: Boolean(transport.completeNativeSecretImport),
      hasAifmConfigured: Boolean(persistentWorkspace?.c14_relay_configured),
      localOnlyEnforced: webAuthStatus?.capabilities.local_only_enforced === true,
      openrouterFreeOnly: webAuthStatus?.capabilities.openrouter_free_only === true,
      sseConnected: isAutoWebMode
        ? sseConnectedLive && !transportDisconnectDetected && connectionState === "connected"
        : !transportDisconnectDetected && connectionState === "connected",
      openProviderWizard,
      openProviderSettings,
      openWorkflowWizard,
      openQuickModelSwitch,
      openSecurityGuard,
      openDiffWorkspace,
      openTerminalActivity,
    }),
    [
      allowLocalApiKeys,
      connectionState,
      effectiveDataWorkspaceScope,
      effectiveDemoMode,
      isAutoWebMode,
      openDiffWorkspace,
      openProviderSettings,
      openProviderWizard,
      openQuickModelSwitch,
      openSecurityGuard,
      openTerminalActivity,
      openWorkflowWizard,
      persistentWorkspace,
      scribePublicUrl,
      sseConnectedLive,
      transport.completeNativeSecretImport,
      transportDisconnectDetected,
      webAuthStatus,
    ],
  );

  const recoveryRuntimeContextValue = useMemo<RuntimeContextValue>(() => {
    if (!isReadOnlyRecovery) {
      return runtimeContextValue;
    }
    const baseSession: WebAuthStatus = runtimeContextValue.remoteSession ?? {
      auth_mode: "none",
      authenticated: true,
      actor_label: null,
      csrf_token: null,
      unauthenticated_remote_warning: false,
      remote_mode: false,
      secure_context_required_for_clipboard: false,
      capabilities: { secret_write_only: false, remote_oauth: true },
    };
    return {
      ...runtimeContextValue,
      remoteSession: { ...baseSession, read_only: true },
    };
  }, [isReadOnlyRecovery, runtimeContextValue]);

  const handleTopBarSelect = useCallback(
    (id: string, selectedChoice: WorkspaceChoice | null) => {
      clearTransientCreationIntents();
      setRestoredContextNotice(null);
      setPreferredProjectId(id);
      setPendingWorkspaceRef(null);
      writeStoredSessionValue("active-project", id);
      writeStoredWorkspaceRef(
        selectedChoice
          ? { projectId: selectedChoice.projectId, workspaceId: selectedChoice.id }
          : null,
      );
      selectProject(id);
      setWorkspaceSelection(selectedChoice ? { choice: selectedChoice, source: transport } : null);
    },
    [clearTransientCreationIntents, selectProject, transport],
  );

  const [workspaceModalOpen, setWorkspaceModalOpen] = useState(false);
  const [pendingInboxCount, setPendingInboxCount] = useState(0);
  const [suiteInbound, setSuiteInbound] = useState<OvptSuiteInboundContext | null>(() => {
    if (typeof window === "undefined" || !window.location.search) return null;
    const ctx = resolveOvptSuiteContext({ currentApp: "unleash" });
    const parsed = parseSuiteInboundContext(window.location.search, ctx);
    if (!parsed.from && !parsed.aiguardResolved && !parsed.action) return null;
    if (parsed.from && parsed.returnUrl) {
      const dismissed = readStoredSessionValue("dismissed-suite-inbound");
      if (dismissed === `${parsed.from}|${parsed.returnUrl}`) {
        return null;
      }
    }
    return parsed;
  });
  const [aiguardResolvedBanner, setAiguardResolvedBanner] = useState<{
    readonly reason: string;
    readonly refId: string | null;
  } | null>(() => {
    if (typeof window === "undefined" || !window.location.search) return null;
    const ctx = resolveOvptSuiteContext({ currentApp: "unleash" });
    const parsed = parseSuiteInboundContext(window.location.search, ctx);
    return parsed.aiguardResolved
      ? { reason: parsed.aiguardResolved, refId: parsed.aiguardRef }
      : null;
  });
  const [hectorHandoff, setHectorHandoff] = useState<{
    readonly missionId: string | null;
    readonly prompt: string | null;
    readonly returnUrl: string | null;
    readonly nonce: number;
  } | null>(() => {
    if (typeof window === "undefined" || !window.location.search) return null;
    const ctx = resolveOvptSuiteContext({ currentApp: "unleash" });
    const parsed = parseSuiteInboundContext(window.location.search, ctx);
    if (parsed.from === "hector" && (parsed.action === "handoff" || parsed.query)) {
      return {
        missionId: parsed.inspect,
        prompt: parsed.query,
        returnUrl: parsed.returnUrl,
        nonce: Date.now(),
      };
    }
    return null;
  });
  const [aiguardResumeSignal, setAiguardResumeSignal] = useState(0);

  useEffect(() => {
    if (!aiguardResolvedBanner) return;
    setConnectedAttempt((n) => n + 1);
    refreshConnectedHome();
    if (typeof window !== "undefined") {
      try {
        const nextUrl = new URL(window.location.href);
        nextUrl.searchParams.delete("aiguard_resolved");
        nextUrl.searchParams.delete("aiguard_ref");
        window.history.replaceState(
          window.history.state,
          "",
          `${nextUrl.pathname}${nextUrl.search}${nextUrl.hash}`,
        );
      } catch {
        // Ignore History API errors.
      }
    }
  }, [aiguardResolvedBanner, refreshConnectedHome]);

  useEffect(() => {
    if (hectorHandoff) {
      selectSpace("chat");
    }
  }, [hectorHandoff, selectSpace]);

  const pendingInlineCreateRef = useRef<{
    readonly name: string;
    readonly projectId: string;
    readonly commandId: string;
  } | null>(null);
  const retryBtnRef = useRef<HTMLButtonElement | null>(null);
  const restoreRetryFocusRef = useRef(false);

  useLayoutEffect(() => {
    if (!isWebAuthPending && isWebAuthUnreachable && restoreRetryFocusRef.current) {
      restoreRetryFocusRef.current = false;
      retryBtnRef.current?.focus();
    }
  }, [isWebAuthPending, isWebAuthUnreachable]);

  const handleCreateProjectInline = useCallback(
    async (projectName: string) => {
      const trimmed = projectName.trim();
      if (!trimmed) return;
      const existing = pendingInlineCreateRef.current;
      const intent =
        existing && existing.name === trimmed
          ? existing
          : { name: trimmed, projectId: newUuid(), commandId: newUuid() };
      pendingInlineCreateRef.current = intent;
      let receipt;
      try {
        receipt = await transport.submitCommand("CreateProject", {
          command_id: intent.commandId,
          project_id: intent.projectId,
          aggregate_id: intent.projectId,
          expected_revision: 0,
          payload: {
            name: trimmed,
          },
        });
      } catch (error) {
        const details = extractErrorDetails(error);
        const keepIntentForRetry =
          isOutcomeUnknownError(details) ||
          details.code === "OutcomeUnknown" ||
          details.code === "ResourceBusy" ||
          details.retryClass === "after_backoff" ||
          details.retryClass === "after_reconciliation" ||
          details.retryClass === "immediate";
        if (!keepIntentForRetry) {
          pendingInlineCreateRef.current = null;
        }
        throw error;
      }
      const receiptCursor = receipt.event_cursor;
      const receiptValid =
        receipt.command_id === intent.commandId &&
        receipt.aggregate_id === intent.projectId &&
        typeof receipt.receipt_id === "string" &&
        receipt.receipt_id.trim().length > 0 &&
        typeof receipt.accepted_at === "string" &&
        receipt.accepted_at.trim().length > 0 &&
        typeof receipt.new_revision === "number" &&
        Number.isSafeInteger(receipt.new_revision) &&
        receipt.new_revision >= 0 &&
        (receipt.operation_id === null || typeof receipt.operation_id === "string") &&
        typeof receiptCursor.stream_id === "string" &&
        receiptCursor.stream_id.trim().length > 0 &&
        typeof receiptCursor.sequence === "number" &&
        Number.isSafeInteger(receiptCursor.sequence) &&
        receiptCursor.sequence >= 0;
      if (!receiptValid) {
        throw new Error(t("ui.spaces.shared.recu_incoherent_avec_la_cible"));
      }
      pendingInlineCreateRef.current = null;
      if (!isSuccessReceiptState(receipt.state)) {
        throw new Error(formatEnumLabel(receipt.state));
      }
      handleTopBarSelect(intent.projectId, null);
      setConnectedAttempt((n) => n + 1);
      refreshConnectedHome();
      setLiveStatus(t("m321.topbar.inlineProjectCreated", { name: trimmed }));
    },
    [handleTopBarSelect, refreshConnectedHome, t, transport],
  );

  const handleTopBarCreate = useCallback(() => {
    selectSpace("overview");
    setOverviewFocusReq({ target: "create_project", nonce: Date.now() });
  }, [selectSpace]);

  const handleTopBarCreateWorkspace = useCallback(() => {
    setWorkspaceModalOpen(true);
  }, []);

  const handleTopBarMenu = useCallback(() => {
    if (isNarrowNav) setMobileExpanded((value) => !value);
    else setDesktopExpanded((value) => !value);
  }, [isNarrowNav]);

  const handleCloseMobileNav = useCallback(() => {
    setMobileExpanded(false);
  }, []);

  const handleSelectDataWorkspace = useCallback(
    (slug: string) => {
      setRestoredContextNotice(null);
      setSelectedDataWorkspace(slug);
      writeStoredSessionValue("data-workspace", slug);
      webTransport?.setActiveWorkspace?.(slug);
      setConnectedAttempt((n) => n + 1);
      setLiveStatus(t("shell.activeScopeSwitched", { slug }));
    },
    [t, webTransport],
  );

  const handleOpenRecoveryBackups = useCallback(() => {
    if (isReadOnlyRecovery && typeof window !== "undefined") {
      const nextQuery = readDemoPreserveQuery() ?? new URLSearchParams();
      nextQuery.set("activityTab", "backups");
      userNavigatedRef.current = true;
      clearTransientCreationIntents("activity");
      setUnknownRoutePath(null);
      setNavigationTarget(null);
      pushUnleashRoute({ destination: "activity", query: nextQuery }, readWebBasePath());
      setRecoveryBackupsNonce((n) => n + 1);
      setActiveSpace("activity");
      setLiveStatus(t("shell.activeSpaceChanged", { space: destinationLabel("activity") }));
      return;
    }
    selectSpace("activity");
  }, [clearTransientCreationIntents, isReadOnlyRecovery, selectSpace, t]);

  // AUI-0848 : ne pas monter la navigation ni les espaces pendant la vérification initiale
  // de session ou lorsque la vérification d'authentification Web est injoignable.
  if (isAutoWebMode && webTransport !== null && (isWebAuthPending || isWebAuthUnreachable)) {
    const probeThemeLabel =
      theme === "light" ? t("topbar.themeDarkAria") : t("topbar.themeLightAria");
    return (
      <div
        className="ovpt-auth-gate"
        data-theme={theme}
        data-testid={isWebAuthPending ? "web-auth-pending-gate" : "web-auth-unreachable-gate"}
        data-ovpt-auth-gate={isWebAuthPending ? "loading" : "error"}
      >
        <div className="ovpt-auth-gate__container">
          <div className="remote-auth-topbar">
            <div className="ovpt-auth-gate__brand">
              <BrandLogo theme={theme} size="md" />
            </div>
            <div className="remote-auth-topbar-actions">
              <LanguageSelector compact testId="web-auth-probe-language-selector" />
              <button
                type="button"
                className="shell-icon-button"
                data-testid="web-auth-probe-theme-toggle"
                aria-label={probeThemeLabel}
                title={probeThemeLabel}
                onClick={handleToggleTheme}
              >
                <ShellIcon name={theme === "light" ? "moon" : "sun"} />
              </button>
            </div>
          </div>
          <main
            className="ovpt-auth-gate__card"
            aria-labelledby="web-auth-probe-heading"
            data-testid="app-nav-item-l2742"
          >
            <div className="ovpt-auth-gate__body">
              <div className="remote-auth-header">
                <h1 id="web-auth-probe-heading" className="ovpt-auth-gate__title">
                  {isWebAuthPending
                    ? t("auth.probe.pendingTitle")
                    : t("auth.probe.unreachableTitle")}
                </h1>
                <p className="ovpt-auth-gate__message">
                  {isWebAuthPending
                    ? t("auth.probe.pendingMessage")
                    : t("auth.probe.unreachableMessage")}
                </p>
              </div>
              {isWebAuthPending ? (
                <div
                  className="ovpt-auth-gate__loading"
                  role="status"
                  aria-live="polite"
                  data-testid="app-alert-item-l2757"
                >
                  <span className="ovpt-auth-gate__spinner" aria-hidden="true" />
                  <span>{t("auth.probe.checking")}</span>
                </div>
              ) : (
                <>
                  <div
                    className="ovpt-auth-gate__alert ovpt-auth-gate__alert--danger"
                    role="alert"
                    data-testid="app-alert-item-l2763"
                  >
                    <Icon name="alert" />
                    <span>{t("auth.probe.unreachableAlert")}</span>
                  </div>
                  <div className="ovpt-auth-gate__actions">
                    <button
                      ref={retryBtnRef}
                      type="button"
                      className="ovpt-auth-gate__cta"
                      onClick={() => {
                        restoreRetryFocusRef.current = true;
                        refreshConnectedHome();
                      }}
                      data-testid="app-btn-retry"
                    >
                      {t("auth.probe.retry")}
                    </button>
                  </div>
                </>
              )}
            </div>
          </main>
        </div>
      </div>
    );
  }

  if (isWebAuthBlocked && webTransport !== null) {
    return (
      <RemoteAuthGate
        authStatus={webAuthStatus}
        theme={theme}
        sessionExpired={sessionExpired}
        onToggleTheme={handleToggleTheme}
        onSubmitLogin={(payload) => webTransport.login(payload)}
        onAuthenticated={(nextStatus) => {
          clearSilentSsoFlag();
          setSessionExpired(false);
          webTransport.setCsrfToken(nextStatus.csrf_token);
          unreachableAutoRecoveryDoneRef.current = false;
          isWebAuthBlockedRef.current = false;
          webAuthStatusRef.current = nextStatus;
          webAuthProbeStateRef.current = "ready";
          setPostLogoutEndSessionUrl(null);
          setPostLogoutPropagation(null);
          if (
            isEnterpriseShellSession(nextStatus) &&
            !userNavigatedRef.current &&
            initialWasBareRootRef.current &&
            typeof window !== "undefined"
          ) {
            initialWasBareRootRef.current = false;
            const currentQuery = new URLSearchParams(window.location.search);
            currentQuery.delete("view");
            currentQuery.delete("space");
            setActiveSpace("chat");
            replaceUnleashRoute({ destination: "chat", query: currentQuery }, readWebBasePath());
          }
          setWebAuthStatus(nextStatus);
          setWebAuthProbeState("ready");
          setTransportDisconnectDetected(false);
          setTransportDisconnectMessage(null);
          setConnectedAttempt((n) => n + 1);
          pollNowRef.current();
          setLiveStatus(t("shell.remoteAuthenticated"));
        }}
        onRetryStatus={handleRetryAuthStatus}
        postLogoutEndSessionUrl={postLogoutEndSessionUrl}
        postLogoutPropagation={postLogoutPropagation}
      />
    );
  }

  const isReadOnlySession = webAuthStatus?.read_only === true;
  const isK8sManaged = isK8sManagedWorkspace(webAuthStatus);
  const tourRole = resolveUnleashTourRole({
    readOnly: isReadOnlySession,
    isK8sManaged,
  });
  const tourSteps = buildUnleashTourSteps({
    isK8sManaged,
    projectCount: connectedProjectsDir.projects.length,
  });
  const isUnifiedNav = isEnterpriseMode || webAuthStatus?.remote_mode === true;
  const isProviderCreationBlocked =
    isEnterprisePolicyLocked(webAuthStatus) ||
    isK8sManaged ||
    persistentWorkspace !== null ||
    !allowLocalApiKeys;
  const headerConnectionPrefix = isReadOnlySession
    ? t("topbar.connectionReadOnly")
    : webAuthStatus
      ? webAuthStatus.remote_mode
        ? t("topbar.connectionRemote")
        : t("topbar.connectionLocal")
      : isAutoWebMode
        ? t("topbar.connectionWeb")
        : t("topbar.connectionLocal");
  const headerConnectionSummary = `${headerConnectionPrefix} · ${formatHeaderConnectionLabel(connectionState)}`;
  const mobileDrawerContext = isNarrowNav ? (
    <div className="space-stack" data-testid="mobile-drawer-context-controls">
      {isK8sManaged && persistentWorkspace ? (
        <span className="badge badge-success" data-testid="mobile-drawer-confined-scope">
          {t("m321.mobile.confinedScope", {
            label: formatReadableWorkspaceLabel(
              persistentWorkspace.data_workspace_label ?? persistentWorkspace.label,
              persistentWorkspace.data_workspace_slug ?? persistentWorkspace.workspace_id,
            ),
          })}
        </span>
      ) : null}
      <SmartField
        label={t("topbar.activeProject")}
        placeholder={t("topbar.chooseProject")}
        options={connectedProjectsDir.projects.map((p) => ({
          value: p.id,
          label: p.name,
          keywords: [p.id],
        }))}
        value={selectedProjectId ?? ""}
        onValueChange={(value) => {
          if (connectedProjectsDir.projects.some((p) => p.id === value)) {
            handleTopBarSelect(value, null);
          }
        }}
        testId="app-field-active-project"
      />
      <div data-testid="mobile-drawer-git-folder">
        <SmartField
          label={t("m321.mobile.gitFolderLabel")}
          placeholder={
            selectedProjectId ? t("topbar.chooseGitFolder") : t("topbar.selectProjectFirst")
          }
          options={[
            {
              value: "project-root",
              label: t("topbar.projectRoot"),
              description: t("topbar.noFolderSelected"),
            },
            ...workspaceChoices
              .filter((item) => item.projectId === selectedProjectId)
              .map((item) => ({
                value: item.id,
                label: item.rootPath.split(/[\\/]/).filter(Boolean).at(-1) ?? item.rootPath,
                description: item.rootPath,
                keywords: [item.id, item.rootPath],
              })),
          ]}
          value={selectedProjectId ? (workspace?.id ?? "project-root") : ""}
          disabled={!selectedProjectId}
          onValueChange={(value) => {
            if (!selectedProjectId) return;
            if (value === "project-root") {
              handleTopBarSelect(selectedProjectId, null);
            } else {
              const next = workspaceChoices.find(
                (item) => item.id === value && item.projectId === selectedProjectId,
              );
              if (next) handleTopBarSelect(selectedProjectId, next);
            }
          }}
          testId="app-field-git-folder-label"
        />
      </div>
      {!isReadOnlySession && !isK8sManaged ? (
        <div className="space-actions">
          <button
            type="button"
            className="control-button"
            data-testid="mobile-drawer-create-project"
            onClick={() => {
              handleCloseMobileNav();
              handleTopBarCreate();
            }}
          >
            {t("m321.mobile.newProject")}
          </button>
          <button
            type="button"
            className="control-button"
            data-testid="mobile-drawer-add-workspace"
            disabled={!selectedProjectId}
            onClick={() => {
              handleCloseMobileNav();
              setWorkspaceModalOpen(true);
            }}
          >
            {t("m321.mobile.addGitFolder")}
          </button>
        </div>
      ) : null}
      {webAuthStatus?.data_workspace_scope &&
      webAuthStatus.data_workspace_scope.authorized_workspaces.length > 1 ? (
        <label className="space-field">
          <span>{t("shell.mobileScopeLabel")}</span>
          <select
            aria-label={t("shell.mobileScopeAria")}
            className="control-input ovpt-select"
            value={activeDataWorkspace ?? webAuthStatus.data_workspace_scope.slug}
            onChange={(event) => {
              handleSelectDataWorkspace(event.currentTarget.value);
            }}
            data-testid="app-select-mobile-scope-aria"
          >
            {webAuthStatus.data_workspace_scope.authorized_workspaces.map((slug) => (
              <option key={slug} value={slug}>
                {formatReadableWorkspaceLabel(
                  slug === webAuthStatus.data_workspace_scope?.slug
                    ? webAuthStatus.data_workspace_scope.label
                    : null,
                  slug,
                )}
              </option>
            ))}
          </select>
        </label>
      ) : null}
    </div>
  ) : null;

  return (
    <RuntimeContext.Provider value={runtimeContextValue}>
      <ProjectDirectoryProvider value={sharedProjectDirectory}>
        <ProjectContext.Provider value={globalContext}>
          <NavigationTargetContext.Provider value={effectiveNavigationTarget}>
            <div
              className="app-shell"
              data-theme={theme}
              data-compact-nav={isNarrowNav}
              data-readonly-session={isReadOnlySession ? "true" : undefined}
            >
              <a
                href={`${
                  typeof window !== "undefined" &&
                  window.location.pathname.startsWith("/") &&
                  !window.location.pathname.startsWith("//")
                    ? window.location.pathname
                    : "/"
                }#main-content`}
                className="skip-to-main"
                data-testid="skip-to-main"
                onClick={(event) => {
                  event.preventDefault();
                  const target = document.getElementById("main-content");
                  target?.focus();
                  if (target && typeof target.scrollIntoView === "function") {
                    target.scrollIntoView({ block: "start" });
                  }
                }}
              >
                {t("shell.skipToMain")}
              </a>
              <TopBar
                projects={connectedProjectsDir.projects}
                workspaces={workspaceChoices}
                projectId={selectedProjectId}
                workspace={workspace}
                onSelect={handleTopBarSelect}
                onCreate={handleTopBarCreate}
                onCreateProjectInline={handleCreateProjectInline}
                onCreateWorkspace={handleTopBarCreateWorkspace}
                onOpenWorkspaceModal={handleTopBarCreateWorkspace}
                pendingCount={pendingInboxCount}
                actionInbox={
                  <ActionInboxDrawer
                    transport={transport}
                    projectId={selectedProjectId}
                    enabled={!effectiveDemoMode && !blockAutoDaemonReads && daemonReady}
                    refreshSignal={connectedAttempt}
                    onCountChange={setPendingInboxCount}
                    onNavigateSpace={(space) => {
                      selectSpace(space);
                    }}
                    onMutation={refreshConnectedHome}
                  />
                }
                gitState={gitObservation?.dirty ?? "unknown"}
                gitBranch={gitObservation?.branch ?? null}
                onMenu={handleTopBarMenu}
                navExpanded={isNarrowNav ? mobileExpanded : desktopExpanded}
                onPalette={openPalette}
                onStartTour={() => {
                  setTourOpen(true);
                }}
                theme={theme}
                onTheme={handleToggleTheme}
                status={formatHeaderConnectionLabel(connectionState)}
                statusClass={connectionBadgeClass(connectionState)}
                projectsError={projectsError}
                workspacesError={catalog.error || Boolean(choice && !listedWorkspace)}
                liveStatus={liveStatus}
                remoteSession={webAuthStatus}
                activeDataWorkspace={activeDataWorkspace}
                onSelectDataWorkspace={handleSelectDataWorkspace}
                {...(!isEnterpriseMode
                  ? {
                      renderHealthPill: (connectionDetails) => (
                        <GlobalHealthPill
                          transport={transport}
                          connectionState={connectionState}
                          enabled={!effectiveDemoMode && !blockAutoDaemonReads && daemonReady}
                          refreshSignal={connectedAttempt}
                          healthChangeSignal={daemonHealthChangeSignal}
                          connectionStatusSummary={headerConnectionSummary}
                          connectionDetails={connectionDetails}
                          onReconnect={refreshConnectedHome}
                          {...(persistentWorkspace
                            ? { sharedGuardHealth: persistentGuardHealth }
                            : {})}
                        />
                      ),
                    }
                  : {})}
                {...(webTransport ? { onLogout: handleWebLogout, loggingOut } : {})}
                diagnostics={
                  <>
                    {effectiveDemoMode ? (
                      <>
                        <span data-testid="daemon-mode-badge">
                          {t("shell.modeLabel", { mode: formatEnumLabel(M0_MISSION_SUMMARY.mode) })}
                        </span>
                        <Button
                          className="control-button"
                          onPress={() => {
                            void handleRefreshAstFromHost();
                          }}
                          data-testid="app-btn-refresh-render"
                        >
                          {t("shell.refreshRender")}
                        </Button>
                      </>
                    ) : (
                      effectiveDaemonStatusData && (
                        <span data-testid="daemon-mode-badge">
                          {isAutoWebMode ? t("shell.serviceUnleash") : t("shell.serviceLocal")} :{" "}
                          {formatEnumLabel(effectiveDaemonStatusData.mode)}
                        </span>
                      )
                    )}
                  </>
                }
              />
              {persistentWorkspace ? (
                <PersistentWorkspaceBanner
                  workspace={persistentWorkspace}
                  dataWorkspaceScope={effectiveDataWorkspaceScope}
                  connected={connectionState === "connected"}
                  guardHealthStatus={persistentGuardHealth}
                  modelsCatalogStatus={persistentModelsStatus}
                />
              ) : null}
              {logoutError ? (
                <div
                  className="remote-unauthenticated-banner"
                  role="alert"
                  data-testid="web-logout-error-banner"
                >
                  <Icon name="alert" />
                  <span>{logoutError}</span>
                  <Button
                    className="control-button"
                    onPress={() => {
                      setLogoutError(null);
                    }}
                    data-testid="app-btn-close-2"
                  >
                    {t("shell.close")}
                  </Button>
                </div>
              ) : null}
              {effectiveDemoMode && (
                <div className="demo-mode-banner" role="note" data-testid="demo-mode-banner">
                  {t("shell.demoBanner")}
                </div>
              )}
              {webAuthStatus?.unauthenticated_remote_warning && (
                <div
                  className="remote-unauthenticated-banner"
                  role="alert"
                  data-testid="remote-unauthenticated-banner"
                >
                  <Icon name="alert" />
                  <span>
                    {t("shell.unauthenticatedRemoteWarningPrefix")} <code>none</code>
                    {t("shell.unauthenticatedRemoteWarningSuffix")}
                  </span>
                </div>
              )}

              {isReadOnlySession && (
                <div
                  className="demo-mode-banner"
                  role="status"
                  data-testid="remote-readonly-banner"
                >
                  {t("shell.readOnlyBanner")}
                </div>
              )}

              {aiguardResolvedBanner ? (
                <div
                  className="space-receipt-card space-actions"
                  role="status"
                  data-testid="aiguard-resolved-banner"
                >
                  <div>
                    <strong>
                      {t("m321.aiguard.resolvedTitle", { reason: aiguardResolvedBanner.reason })}
                    </strong>
                    <span className="space-muted"> — {t("m321.aiguard.resolvedDesc")}</span>
                  </div>
                  <div className="space-actions">
                    <Button
                      className="control-button control-button-primary"
                      data-testid="aiguard-resume-action"
                      onPress={() => {
                        setAiguardResumeSignal((n) => n + 1);
                        setConnectedAttempt((n) => n + 1);
                        refreshConnectedHome();
                        setAiguardResolvedBanner(null);
                      }}
                    >
                      {t("m321.aiguard.resumeNow")}
                    </Button>
                    <Button
                      className="control-button"
                      onPress={() => {
                        setAiguardResolvedBanner(null);
                      }}
                      data-testid="app-btn-close-3"
                    >
                      {t("shell.close")}
                    </Button>
                  </div>
                </div>
              ) : null}

              {suiteInbound?.from && suiteInbound.returnUrl && !hectorHandoff ? (
                <div
                  className="space-receipt-card space-actions"
                  role="region"
                  data-testid="suite-inbound-return-banner"
                >
                  <span>{t("m321.suite.returnBanner", { app: suiteInbound.from })}</span>
                  <div className="space-actions">
                    <a
                      href={suiteInbound.returnUrl}
                      rel="noopener noreferrer"
                      className="control-button control-button-primary"
                      data-testid="suite-inbound-return-link"
                    >
                      {t("m321.suite.returnLink", { app: suiteInbound.from })}
                    </a>
                    <Button
                      className="control-button"
                      onPress={() => {
                        if (suiteInbound.from && suiteInbound.returnUrl) {
                          writeStoredSessionValue(
                            "dismissed-suite-inbound",
                            `${suiteInbound.from}|${suiteInbound.returnUrl}`,
                          );
                        }
                        if (typeof window !== "undefined") {
                          try {
                            const nextUrl = new URL(window.location.href);
                            nextUrl.searchParams.delete("from");
                            nextUrl.searchParams.delete("return");
                            nextUrl.searchParams.delete("return_url");
                            window.history.replaceState(
                              window.history.state,
                              "",
                              `${nextUrl.pathname}${nextUrl.search}${nextUrl.hash}`,
                            );
                          } catch {
                            // Ignore History API errors.
                          }
                        }
                        setSuiteInbound(null);
                      }}
                      data-testid="app-btn-close-4"
                    >
                      {t("shell.close")}
                    </Button>
                  </div>
                </div>
              ) : null}

              {workspaceModalOpen && selectedProjectId && !isReadOnlySession ? (
                <ModalOverlay
                  isOpen
                  isDismissable
                  className="chat-overlay"
                  onOpenChange={(open) => {
                    if (!open) setWorkspaceModalOpen(false);
                  }}
                >
                  <Modal className="chat-dialog-shell" data-testid="topbar-workspace-add-modal">
                    <Dialog
                      aria-label={t("m321.topbar.workspaceModalTitle")}
                      data-testid="app-dialog-workspace-modal-title"
                    >
                      <Heading slot="title">{t("m321.topbar.workspaceModalTitle")}</Heading>
                      <WorkspaceAddForm
                        transport={transport}
                        projectId={selectedProjectId}
                        demoMode={effectiveDemoMode}
                        onChange={() => {
                          setConnectedAttempt((n) => n + 1);
                          refreshConnectedHome();
                        }}
                        onSelected={(nextWorkspace) => {
                          handleTopBarSelect(selectedProjectId, nextWorkspace);
                          setWorkspaceModalOpen(false);
                        }}
                        onClose={() => {
                          setWorkspaceModalOpen(false);
                        }}
                      />
                    </Dialog>
                  </Modal>
                </ModalOverlay>
              ) : null}

              {paletteOpen && (
                <CommandPalette
                  theme={theme}
                  readOnly={isReadOnlySession}
                  allowAddProvider={!isProviderCreationBlocked}
                  selectSpace={selectSpace}
                  closePalette={closePalette}
                  onCreate={() => {
                    if (isReadOnlySession) return;
                    setOverviewFocusReq({ target: "create_project", nonce: Date.now() });
                  }}
                  {...(isReadOnlySession
                    ? {}
                    : {
                        onSwitchModel: openQuickModelSwitch,
                        ...(!isProviderCreationBlocked
                          ? { onAddProvider: openProviderWizard }
                          : { onOpenEnterpriseModels: openProviderSettings }),
                        onCreateWorkflow: openWorkflowWizard,
                      })}
                  onOpenSecurityGuard={openSecurityGuard}
                  onOpenDiff={openDiffWorkspace}
                  onOpenTerminals={openTerminalActivity}
                />
              )}

              <div
                className="workspace-grid redesigned-grid"
                data-space={activeSpace}
                data-collapsed={!desktopExpanded}
              >
                <ShellNavigation
                  active={activeSpace}
                  narrow={isNarrowNav}
                  expanded={isNarrowNav ? mobileExpanded : desktopExpanded}
                  enterpriseMode={isEnterpriseMode}
                  unifiedNav={isUnifiedNav}
                  theme={theme}
                  remoteSession={webAuthStatus}
                  mobileContext={mobileDrawerContext}
                  onStartTour={() => {
                    setTourOpen(true);
                  }}
                  {...(webTransport ? { onLogout: handleWebLogout, loggingOut } : {})}
                  versionInfo={productVersion}
                  onSelect={selectSpace}
                  onClose={handleCloseMobileNav}
                  onAdvancedOpenChange={setNavAdvancedOpen}
                />
                <main
                  id="main-content"
                  ref={mainColumnRef}
                  tabIndex={-1}
                  className="main-column"
                  aria-label={t("shell.spaceAria", { space: destinationLabel(activeSpace) })}
                  data-testid="app-nav-main-content"
                >
                  {restoredContextNotice !== null ? (
                    <div
                      className="space-warning-box"
                      role="status"
                      data-testid="restored-context-fallback-notice"
                    >
                      <span>{restoredContextNotice}</span>
                      <Button
                        className="control-button"
                        onPress={() => {
                          setRestoredContextNotice(null);
                        }}
                        data-testid="app-btn-close-5"
                      >
                        {t("shell.close")}
                      </Button>
                    </div>
                  ) : null}
                  {unknownRoutePath !== null ? (
                    <div
                      className="space-warning-box"
                      role="status"
                      data-testid="unknown-route-banner"
                    >
                      <span>
                        {t("shell.unknownRoutePrefix")}
                        <code className="mono">{unknownRoutePath}</code>
                        {t("shell.unknownRouteSuffix", { space: destinationLabel(activeSpace) })}
                      </span>
                      <div className="space-actions">
                        <Button
                          className="control-button"
                          onPress={() => {
                            selectSpace(isEnterpriseMode ? "chat" : "overview");
                          }}
                          data-testid="app-btn-open-chat"
                        >
                          {isEnterpriseMode ? t("shell.openChat") : t("shell.backToOverview")}
                        </Button>
                        <Button
                          className="control-button"
                          onPress={() => {
                            setUnknownRoutePath(null);
                          }}
                          data-testid="app-btn-close-6"
                        >
                          {t("shell.close")}
                        </Button>
                      </div>
                    </div>
                  ) : null}
                  {!effectiveDemoMode && (
                    <RecoveryAwareHomeConnectionNotice
                      bus={recoveryPollBusRef.current}
                      connectedAttempt={connectedAttempt}
                      status={connectionState}
                      mode={effectiveDaemonStatusData?.mode ?? null}
                      disconnectReason={
                        transportDisconnectMessage ??
                        (daemonStatus.state === "error" ? (daemonStatus.message ?? null) : null)
                      }
                      transport={transport}
                      onRefresh={refreshConnectedHome}
                      onOpenActivity={handleOpenRecoveryBackups}
                    />
                  )}
                  {destinations.map((id) => {
                    const isActive = id === activeSpace;
                    const tabId = id === "automations" ? "workflows" : id;
                    const tabIsMounted =
                      !isNarrowNav &&
                      (!isUnifiedNav ||
                        navAdvancedOpen ||
                        !ENTERPRISE_ADVANCED_DESTINATIONS.includes(tabId));
                    return (
                      <div
                        key={
                          id === "overview" ||
                          id === "chat" ||
                          id === "workflows" ||
                          id === "settings"
                            ? id
                            : id === "activity"
                              ? `${id}/${selectedProjectId ?? ""}/${choice?.id ?? ""}/${String(recoveryBackupsNonce)}`
                              : id + "/" + (selectedProjectId ?? "") + "/" + (choice?.id ?? "")
                        }
                        id={`space-panel-${id}`}
                        role="tabpanel"
                        data-testid={`space-panel-${id}`}
                        aria-labelledby={tabIsMounted ? `space-tab-${tabId}` : undefined}
                        aria-label={tabIsMounted ? undefined : destinationLabel(id)}
                        hidden={!isActive}
                        className="space-tabpanel"
                      >
                        <SpaceErrorBoundary
                          spaceLabel={destinationLabel(id)}
                          resetKey={`${id}:${selectedProjectId ?? ""}`}
                          onReturnHome={() => {
                            selectSpace("overview");
                          }}
                        >
                          <Suspense
                            fallback={
                              <Skeleton
                                variant="space"
                                label={t("shell.openingSpace")}
                                className="space-loading"
                              />
                            }
                          >
                            {id === "chat" ? (
                              <ChatSpace
                                active={isActive}
                                unifiedMode={isUnifiedNav}
                                onCreateProject={handleTopBarCreate}
                                onCreateProjectInline={handleCreateProjectInline}
                                onSelectProject={(nextProjectId) => {
                                  handleTopBarSelect(nextProjectId, null);
                                }}
                                {...(hectorHandoff
                                  ? {
                                      hectorHandoff,
                                      onDismissHectorHandoff: () => {
                                        setHectorHandoff(null);
                                      },
                                    }
                                  : {})}
                                {...(aiguardResumeSignal > 0 ? { aiguardResumeSignal } : {})}
                                {...(composeRequest > 0 ? { composeRequest } : {})}
                                {...(chatModelSwitchRequest > 0
                                  ? { modelSwitchRequest: chatModelSwitchRequest }
                                  : {})}
                                onOpenJourney={(destination, source) => {
                                  selectSpace(destination);
                                  if (destination === "workflows" && source) {
                                    nextWorkflowIntentNonceRef.current += 1;
                                    setWorkflowIntent({
                                      intent: source.intent,
                                      sourceRef: `message:${source.sourceMessageId}`,
                                      nonce: nextWorkflowIntentNonceRef.current,
                                    });
                                  }
                                }}
                                transport={transport}
                                projectId={selectedProjectId}
                                operatorUid={effectiveDaemonStatusData?.operatorUid ?? null}
                                daemonReady={daemonReady}
                                demoMode={effectiveDemoMode}
                                onConfigureModel={() => {
                                  navigateSettingsSubView("profiles");
                                  selectSpace("settings");
                                }}
                              />
                            ) : !isActive ? null : id === "connectors" ? (
                              <ConnectorsSpace
                                transport={transport}
                                projectId={selectedProjectId}
                                projectName={connectedProjectsDir.selectedProject?.name ?? null}
                              />
                            ) : id === "overview" ? (
                              <>
                                <OverviewSpace
                                  transport={transport}
                                  daemonStatus={daemonStatus}
                                  overview={connectedOverviewRead}
                                  onNavigateSpace={(id) => {
                                    if (id === "chat") setComposeRequest((n) => n + 1);
                                    selectSpace(id);
                                  }}
                                  onConfigureModel={() => {
                                    navigateSettingsSubView("profiles");
                                    selectSpace("settings");
                                  }}
                                  onOpenApprovals={() => {
                                    navigateSettingsSubView("guard_isolation");
                                    selectSpace("settings");
                                  }}
                                  focusRequest={overviewFocusReq}
                                  refreshSignal={connectedAttempt}
                                  onRefresh={refreshConnectedHome}
                                  autoLoad={
                                    !effectiveDemoMode && !blockAutoDaemonReads && daemonReady
                                  }
                                  onMutation={refreshConnectedHome}
                                  onOpenTarget={openTarget}
                                  onCreateAgent={(level) => {
                                    selectSpace("agents");
                                    nextAgentCreationSeqRef.current += 1;
                                    setAgentCreationRequest({
                                      level: level ?? "N+2",
                                      sequence: nextAgentCreationSeqRef.current,
                                    });
                                  }}
                                  {...(effectiveDemoMode ? { demoAgents: effectiveAgents } : {})}
                                />
                                <HomeDiagnostics
                                  status={connectionState}
                                  transport={transport}
                                  refreshSignal={connectedAttempt}
                                  onRefresh={refreshConnectedHome}
                                  projectId={selectedProjectId}
                                  project={connectedProjectsDir.selectedProject}
                                  projects={connectedProjectsDir.projectsRead}
                                  workspace={workspace}
                                  overview={connectedOverviewRead}
                                  initialReportAst={initialReportAst ?? null}
                                  demo={
                                    effectiveDemoMode
                                      ? { diff: demoDiff, reportAst: demoReportAst }
                                      : null
                                  }
                                  agentTree={{
                                    agents: effectiveAgents,
                                    pool: effectivePool,
                                    loading:
                                      shouldFetchConnectedHome &&
                                      connectedAgentsRead.state === "loading",
                                    errorMessage:
                                      shouldFetchConnectedHome &&
                                      connectedAgentsRead.state === "error"
                                        ? `Agents indisponibles${connectedAgentsRead.code ? ` (${connectedAgentsRead.code})` : ""}`
                                        : null,
                                    selectedAgentId: effectiveSelectedAgent?.id ?? null,
                                    onSelectAgent: (agent) => {
                                      setUserSelectedAgent(agent);
                                      setLiveStatus(`Agent sélectionné : ${agent.name}`);
                                    },
                                  }}
                                  timeline={{
                                    totalEvents: eventTotalCount,
                                    selectedEventId: eventInProject?.envelope.event_id ?? null,
                                    onSelectEvent: (item) => {
                                      setSelectedEvent(item);
                                      setLiveStatus(
                                        `Événement sélectionné : #${String(item.envelope.sequence)}`,
                                      );
                                    },
                                  }}
                                />
                              </>
                            ) : id === "agents" ? (
                              <AgentsSpace
                                onOpenRun={(runId) => {
                                  openTarget({
                                    kind: "run",
                                    id: runId,
                                    projectId: selectedProjectId,
                                    nonce: Date.now(),
                                  });
                                }}
                                onOpenTerminal={(terminalId) => {
                                  setTerminalSelection({
                                    id: terminalId,
                                    projectId: selectedProjectId,
                                    nonce: Date.now(),
                                  });
                                  selectSpace("activity");
                                }}
                                {...(agentCreationRequest
                                  ? { creationRequest: agentCreationRequest }
                                  : {})}
                                onNavigateSpace={selectSpace}
                                transport={transport}
                                {...(effectiveDemoMode ? { agents: effectiveAgents } : {})}
                                pool={effectivePool}
                                demoMode={effectiveDemoMode}
                                daemonReady={effectiveDemoMode || daemonReady}
                                selectedAgentId={effectiveSelectedAgent?.id ?? null}
                                onSelectAgent={(agent) => {
                                  setUserSelectedAgent(agent);
                                  setLiveStatus(`Agent sélectionné : ${agent.name}`);
                                }}
                              />
                            ) : id === "conversations" ? (
                              <MissionsSpace
                                transport={transport}
                                onNavigateSpace={selectSpace}
                                daemonReady={effectiveDemoMode || daemonReady}
                                {...(effectiveDemoMode ? { demoAgents: effectiveAgents } : {})}
                              />
                            ) : id === "workspaces" ? (
                              <WorkspacesSpace
                                transport={transport}
                                createRequest={workspaceCreateRequest}
                                {...(effectiveDemoMode
                                  ? { diff: demoDiff, reportAst: demoReportAst }
                                  : initialReportAst
                                    ? { reportAst: initialReportAst }
                                    : {})}
                                demoMode={effectiveDemoMode}
                                daemonReady={effectiveDemoMode || daemonReady}
                              />
                            ) : id === "workflows" || id === "automations" ? (
                              <WorkflowsSpace
                                {...(id === "workflows" && workflowIntent
                                  ? {
                                      initialIntent: workflowIntent.intent,
                                      intentRequest: workflowIntent.nonce,
                                      sourceRef: workflowIntent.sourceRef,
                                    }
                                  : {})}
                                {...(id === "workflows" && workflowWizardRequest > 0
                                  ? { wizardRequest: workflowWizardRequest }
                                  : {})}
                                onOpenMissions={() => {
                                  selectSpace("conversations");
                                }}
                                {...(id === "automations"
                                  ? { initialView: "automations" as const }
                                  : workflowRouteView
                                    ? { initialView: workflowRouteView }
                                    : {})}
                                transport={transport}
                                demoMode={effectiveDemoMode}
                                daemonReady={effectiveDemoMode || daemonReady}
                                connectionStatus={connectionState}
                                totalEvents={eventTotalCount}
                                laggingCount={effectiveDemoMode ? 0 : null}
                                selectedEventId={eventInProject?.envelope.event_id ?? null}
                                onSelectEvent={(item) => {
                                  setSelectedEvent(item);
                                  setLiveStatus(
                                    `Événement sélectionné : #${String(item.envelope.sequence)}`,
                                  );
                                }}
                                onApplied={refreshConnectedHome}
                                onMutation={refreshConnectedHome}
                              />
                            ) : id === "skills" ? (
                              <StudioSpace transport={transport} />
                            ) : id === "knowledge" ? (
                              <KnowledgeSpace
                                transport={transport}
                                {...(effectiveDemoMode
                                  ? { diff: demoDiff, reportAst: demoReportAst }
                                  : initialReportAst
                                    ? { reportAst: initialReportAst }
                                    : {})}
                                demoMode={effectiveDemoMode}
                                daemonReady={effectiveDemoMode || daemonReady}
                              />
                            ) : id === "activity" ? (
                              <>
                                <div className="local-page-header">
                                  <div>
                                    <h1 className="local-page-heading">
                                      {t("shell.activityHeading")}
                                    </h1>
                                  </div>
                                </div>
                                <RuntimeContext.Provider value={recoveryRuntimeContextValue}>
                                  <TerminalsSpace
                                    {...(terminalSelection &&
                                    (terminalSelection.projectId === selectedProjectId ||
                                      terminalSelection.projectId === null)
                                      ? {
                                          selectedTerminalId: terminalSelection.id,
                                          selectionRequest: terminalSelection.nonce,
                                        }
                                      : {})}
                                    transport={transport}
                                    demoMode={effectiveDemoMode}
                                    syncUrlActivityTab
                                    daemonReady={
                                      effectiveDemoMode || daemonReady || isReadOnlyRecovery
                                    }
                                    onMutation={refreshConnectedHome}
                                  />
                                </RuntimeContext.Provider>
                                <TimelinePanel
                                  compact
                                  transport={transport}
                                  demoMode={effectiveDemoMode}
                                  enabled={daemonReady}
                                  connectionStatus={connectionState}
                                  projectId={selectedProjectId}
                                  totalEvents={eventTotalCount}
                                  laggingCount={effectiveDemoMode ? 0 : null}
                                  selectedEventId={
                                    effectiveNavigationTarget?.kind === "event" &&
                                    effectiveNavigationTarget.projectId === selectedProjectId
                                      ? (effectiveNavigationTarget.id ?? null)
                                      : (eventInProject?.envelope.event_id ?? null)
                                  }
                                  onSelectEvent={(item) => {
                                    if (effectiveNavigationTarget?.kind === "event") {
                                      setNavigationTarget(null);
                                      setRouteTargetState(null);
                                    }
                                    setSelectedEvent(item);
                                    setLiveStatus(
                                      `Événement sélectionné : #${String(item.envelope.sequence)}`,
                                    );
                                  }}
                                  refreshSignal={connectedAttempt}
                                />
                                <AgentTreePanel
                                  compact
                                  agents={effectiveAgents}
                                  pool={effectivePool}
                                  loading={
                                    shouldFetchConnectedHome &&
                                    connectedAgentsRead.state === "loading"
                                  }
                                  errorMessage={
                                    shouldFetchConnectedHome &&
                                    connectedAgentsRead.state === "error"
                                      ? `Agents indisponibles${connectedAgentsRead.code ? ` (${connectedAgentsRead.code})` : ""}`
                                      : null
                                  }
                                  selectedAgentId={effectiveSelectedAgent?.id ?? null}
                                  onSelectAgent={(agent) => {
                                    setUserSelectedAgent(agent);
                                    setLiveStatus(`Agent sélectionné : ${agent.name}`);
                                  }}
                                />
                              </>
                            ) : id === "reports" ? (
                              <ReportsSpace
                                transport={transport}
                                {...(effectiveDemoMode
                                  ? { diff: demoDiff, reportAst: demoReportAst }
                                  : initialReportAst
                                    ? { reportAst: initialReportAst }
                                    : {})}
                                demoMode={effectiveDemoMode}
                                daemonReady={effectiveDemoMode || daemonReady}
                              />
                            ) : (
                              <SettingsSpace
                                transport={transport}
                                activeProject={selectedProjectId}
                                initialSubView={settingsSubView}
                                subViewRequest={settingsSubViewRequest}
                                {...(providerWizardRequest > 0 ? { providerWizardRequest } : {})}
                                onMutation={refreshConnectedHome}
                              />
                            )}
                          </Suspense>
                        </SpaceErrorBoundary>
                      </div>
                    );
                  })}
                </main>

                {hasInspector ? (
                  <ShellInspectorDrawer
                    selectedAgent={effectiveSelectedAgent}
                    selectedEvent={eventInProject}
                  />
                ) : null}
              </div>

              <OvptGuidedTour
                productKey="unleash"
                steps={tourSteps}
                activeRole={tourRole}
                isOpen={tourOpen}
                paused={paletteOpen || (isNarrowNav && mobileExpanded)}
                onClose={() => {
                  setTourOpen(false);
                }}
                t={t}
                currentRoute={`/${activeSpace}`}
              />
            </div>
          </NavigationTargetContext.Provider>
        </ProjectContext.Provider>
      </ProjectDirectoryProvider>
    </RuntimeContext.Provider>
  );
}
