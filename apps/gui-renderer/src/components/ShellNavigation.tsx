// SPDX-License-Identifier: Apache-2.0
import {
  memo,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
} from "react";
import { ArrowLeft, ChevronDown, ChevronRight, Compass, LogOut } from "lucide-react";
import { Dialog, Modal, ModalOverlay } from "react-aria-components";
import { t as translateGlobal, useI18n } from "../i18n";
import { buildCanonicalUrl, readDemoPreserveQuery } from "../ipc/router";
import type { SpaceId, ThemeMode } from "../ipc/types";
import { buildFallbackProductVersion, type ProductVersionInfo } from "../ipc/version";
import { sanitizeHttpsUrl, type WebAuthStatus } from "../ipc/webBridge";
import { getSpaceDefinition } from "../spaces/registry";
import { BrandLogo } from "./BrandLogo";
import { LanguageSelector } from "./LanguageSelector";
import { ShellIcon } from "./ShellIcon";
import { resolveHumanActor } from "./ui/humanIdentity";
import { VersionBadge } from "./VersionBadge";

export type Destination = SpaceId | "chat" | "automations" | "connectors";

const sectionDefs: ReadonlyArray<{ titleKey: string; items: readonly Destination[] }> = [
  { titleKey: "nav.section.start", items: ["chat", "overview"] },
  { titleKey: "nav.section.orchestrate", items: ["workflows", "conversations", "agents"] },
  { titleKey: "nav.section.explore", items: ["knowledge", "activity", "reports"] },
  { titleKey: "nav.section.configure", items: ["skills", "connectors", "workspaces", "settings"] },
];

export const ENTERPRISE_PRIMARY_DESTINATIONS: readonly Destination[] = [
  "chat",
  "overview",
  "skills",
  "workspaces",
  "workflows",
  "activity",
];

export const ENTERPRISE_ADVANCED_DESTINATIONS: readonly Destination[] = [
  "reports",
  "conversations",
  "agents",
  "knowledge",
  "connectors",
];

export const ENTERPRISE_PINNED_FOOTER_DESTINATIONS: readonly Destination[] = ["settings"];

const NAV_ADVANCED_OPEN_STORAGE_KEY = "unleash.nav.advancedOpen.v1";

function readStoredAdvancedOpen(): boolean | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.localStorage.getItem(NAV_ADVANCED_OPEN_STORAGE_KEY);
    if (raw === "1") return true;
    if (raw === "0") return false;
    return null;
  } catch {
    return null;
  }
}

function writeStoredAdvancedOpen(open: boolean): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(NAV_ADVANCED_OPEN_STORAGE_KEY, open ? "1" : "0");
  } catch {
    // Ignore storage restrictions.
  }
}

const navigationDestinations = sectionDefs.flatMap((section) => section.items);
// The guided automation destination stays addressable by the command palette.
export const destinations: readonly Destination[] = [...navigationDestinations, "automations"];

export function destinationLabel(id: Destination): string {
  if (id === "chat") return translateGlobal("nav.dest.chat");
  if (id === "activity") return translateGlobal("nav.dest.activity");
  if (id === "automations") return translateGlobal("nav.dest.automations");
  if (id === "connectors") return translateGlobal("nav.dest.connectors");
  return getSpaceDefinition(id).label;
}

function enterpriseDestinationLabel(id: Destination): string {
  if (id === "chat") return translateGlobal("nav.enterprise.chat");
  if (id === "skills") return translateGlobal("nav.enterprise.skills");
  if (id === "workspaces") return translateGlobal("nav.enterprise.workspaces");
  if (id === "workflows") return translateGlobal("nav.enterprise.workflows");
  if (id === "activity") return translateGlobal("nav.enterprise.activity");
  return destinationLabel(id);
}

function useMobileDrawerDismissFocus(narrow: boolean, expanded: boolean, onClose: () => void) {
  const restoreTriggerFocusRef = useRef(false);

  const dismissDrawer = useCallback(() => {
    restoreTriggerFocusRef.current = true;
    onClose();
  }, [onClose]);

  useEffect(() => {
    if (!narrow || !expanded) return;
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      if (
        event.target instanceof Element &&
        event.target.closest("[role='combobox'][aria-expanded='true'], [role='listbox']")
      ) {
        return;
      }
      event.preventDefault();
      dismissDrawer();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [dismissDrawer, expanded, narrow]);

  useLayoutEffect(() => {
    if (!narrow || expanded || !restoreTriggerFocusRef.current) return;
    restoreTriggerFocusRef.current = false;
    const trigger = document.querySelector<HTMLElement>('[data-testid="topbar-nav-menu-btn"]');
    if (trigger && trigger.isConnected) {
      trigger.focus();
    }
  }, [expanded, narrow]);

  return dismissDrawer;
}

export const ShellNavigation = memo(function ShellNavigation({
  active,
  narrow,
  expanded,
  enterpriseMode = false,
  unifiedNav = false,
  theme = "light",
  remoteSession = null,
  onLogout,
  loggingOut = false,
  onStartTour,
  mobileContext,
  versionInfo,
  onSelect,
  onClose,
  onAdvancedOpenChange,
}: {
  active: Destination;
  narrow: boolean;
  expanded: boolean;
  enterpriseMode?: boolean;
  unifiedNav?: boolean;
  theme?: ThemeMode;
  remoteSession?: WebAuthStatus | null;
  onLogout?: () => void;
  loggingOut?: boolean;
  onStartTour?: () => void;
  mobileContext?: ReactNode;
  versionInfo?: ProductVersionInfo;
  onSelect: (id: Destination) => void;
  onClose: () => void;
  onAdvancedOpenChange?: (open: boolean) => void;
}) {
  const { t } = useI18n();
  const dismissDrawer = useMobileDrawerDismissFocus(narrow, expanded, onClose);
  const isUnifiedNav = enterpriseMode || unifiedNav;
  const resolvedVersion = useMemo(
    () => versionInfo ?? buildFallbackProductVersion(),
    [versionInfo],
  );
  const tabs = useRef<Map<Destination, HTMLAnchorElement>>(new Map());
  const skillsDescId = useId();
  const activeTab = active === "automations" ? "workflows" : active;
  const activeIsAdvanced = ENTERPRISE_ADVANCED_DESTINATIONS.includes(activeTab);
  const [advancedOpen, setAdvancedOpen] = useState<boolean>(() => {
    if (!isUnifiedNav) return false;
    if (activeIsAdvanced) return true;
    return readStoredAdvancedOpen() ?? false;
  });

  useEffect(() => {
    if (isUnifiedNav && activeIsAdvanced) {
      setAdvancedOpen(true);
    }
  }, [activeIsAdvanced, isUnifiedNav]);

  useEffect(() => {
    onAdvancedOpenChange?.(isUnifiedNav ? advancedOpen : true);
  }, [advancedOpen, isUnifiedNav, onAdvancedOpenChange]);

  const visibleNavigationDestinations = useMemo<readonly Destination[]>(() => {
    if (!isUnifiedNav) {
      return navigationDestinations;
    }
    return advancedOpen
      ? [
          ...ENTERPRISE_PRIMARY_DESTINATIONS,
          ...ENTERPRISE_ADVANCED_DESTINATIONS,
          ...ENTERPRISE_PINNED_FOOTER_DESTINATIONS,
        ]
      : [...ENTERPRISE_PRIMARY_DESTINATIONS, ...ENTERPRISE_PINNED_FOOTER_DESTINATIONS];
  }, [advancedOpen, isUnifiedNav]);

  const resolvedActor =
    remoteSession && remoteSession.authenticated && remoteSession.auth_mode !== "none"
      ? resolveHumanActor(remoteSession)
      : null;
  const safeReturnUrl = remoteSession?.persistent_workspace?.return_url
    ? sanitizeHttpsUrl(remoteSession.persistent_workspace.return_url)
    : null;
  const showDrawerLogout =
    Boolean(onLogout) &&
    remoteSession !== null &&
    remoteSession.authenticated &&
    remoteSession.auth_mode !== "none" &&
    remoteSession.auth_mode !== "trusted_proxy";

  const activeIsVisible = visibleNavigationDestinations.includes(activeTab);
  const firstVisibleDestination = visibleNavigationDestinations[0] ?? null;
  const demoQuery = readDemoPreserveQuery();

  function onKey(event: KeyboardEvent, id: Destination) {
    if (narrow && (event.key === "Enter" || event.key === " ")) {
      event.preventDefault();
      onSelect(id);
      onClose();
      return;
    }
    const index = visibleNavigationDestinations.indexOf(id);
    if (index === -1) return;
    let delta: number | undefined;
    switch (event.key) {
      case "ArrowDown":
      case "ArrowRight":
        delta = 1;
        break;
      case "ArrowUp":
      case "ArrowLeft":
        delta = -1;
        break;
      default:
        delta = undefined;
    }
    const next =
      event.key === "Home"
        ? 0
        : event.key === "End"
          ? visibleNavigationDestinations.length - 1
          : delta !== undefined
            ? (index + delta + visibleNavigationDestinations.length) %
              visibleNavigationDestinations.length
            : -1;
    const target = visibleNavigationDestinations[next];
    if (!target) return;
    event.preventDefault();
    if (!narrow) {
      onSelect(target);
    }
    tabs.current.get(target)?.focus();
  }

  function handleNavClick(event: MouseEvent<HTMLAnchorElement>, id: Destination) {
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) {
      return;
    }
    event.preventDefault();
    onSelect(id);
    if (narrow) onClose();
  }

  const renderNavLink = (id: Destination, label: string) => {
    const isSelected = id === activeTab;
    const isTabStop = isSelected || (!activeIsVisible && id === firstVisibleDestination);
    const navSubtitle = id === "skills" ? getSpaceDefinition("skills").navSubtitle : undefined;
    const href = buildCanonicalUrl({
      destination: id,
      ...(demoQuery ? { query: demoQuery } : {}),
    });
    return (
      <a
        key={id}
        id={"space-tab-" + id}
        data-testid={`shell-nav-tab-${id}`}
        ref={(el) => {
          if (el) {
            tabs.current.set(id, el);
          } else {
            tabs.current.delete(id);
          }
        }}
        href={href}
        role="tab"
        className="nav-button"
        data-tour={`unleash-nav-${id}`}
        aria-label={label}
        aria-describedby={navSubtitle ? skillsDescId : undefined}
        title={navSubtitle ? `${label} — ${navSubtitle}` : label}
        data-selected={isSelected}
        aria-selected={isSelected}
        aria-current={isSelected ? "page" : undefined}
        aria-controls={narrow ? undefined : "space-panel-" + (isSelected ? active : id)}
        tabIndex={isTabStop ? 0 : -1}
        onKeyDown={(event) => {
          onKey(event, id);
        }}
        onClick={(event) => {
          handleNavClick(event, id);
        }}
      >
        <ShellIcon name={id} />
        {navSubtitle ? (
          <span className="nav-label-stack">
            <span>{label}</span>
            <span className="nav-sublabel" aria-hidden="true">
              {navSubtitle}
            </span>
          </span>
        ) : (
          <span>{label}</span>
        )}
      </a>
    );
  };

  const nav = (
    <nav
      id="shell-navigation"
      className="sidebar-nav"
      aria-label={t("nav.mainAria")}
      data-testid="shell-nav"
      data-enterprise-mode={isUnifiedNav ? "true" : undefined}
    >
      <span id={skillsDescId} className="sr-only">
        {t("nav.skillsDesc")}
      </span>
      {narrow && (
        <div className="drawer-header" data-testid="mobile-drawer-brand">
          <BrandLogo theme={theme} size="sm" />
          <button
            className="drawer-close"
            type="button"
            data-testid="shell-nav-close-btn"
            onClick={dismissDrawer}
          >
            {t("nav.closeMenu")}
          </button>
        </div>
      )}
      {narrow && mobileContext ? (
        <div className="drawer-mobile-context" data-testid="mobile-drawer-context">
          {mobileContext}
        </div>
      ) : null}
      {isUnifiedNav ? (
        <div className="nav-list">
          <div
            role="tablist"
            aria-label={t("nav.primaryAria")}
            aria-orientation="vertical"
            className="nav-section"
            data-testid="nav-primary-section"
          >
            {ENTERPRISE_PRIMARY_DESTINATIONS.map((id) =>
              renderNavLink(id, enterpriseDestinationLabel(id)),
            )}
          </div>
          <div className="nav-section" data-testid="nav-advanced-container">
            <button
              type="button"
              className="nav-button"
              aria-label={t("nav.advanced")}
              title={advancedOpen ? t("nav.advancedHideTitle") : t("nav.advancedShowTitle")}
              aria-expanded={advancedOpen}
              aria-controls={advancedOpen ? "shell-nav-advanced-section" : undefined}
              data-testid="nav-advanced-toggle"
              onClick={() => {
                setAdvancedOpen((current) => {
                  const next = !current;
                  writeStoredAdvancedOpen(next);
                  return next;
                });
              }}
            >
              {advancedOpen ? (
                <ChevronDown size={15} strokeWidth={1.85} aria-hidden="true" />
              ) : (
                <ChevronRight size={15} strokeWidth={1.85} aria-hidden="true" />
              )}
              <span>{t("nav.advanced")}</span>
            </button>
            {advancedOpen ? (
              <div
                id="shell-nav-advanced-section"
                role="tablist"
                aria-label={t("nav.advancedAria")}
                aria-orientation="vertical"
                className="nav-section"
                data-testid="nav-advanced-section"
              >
                {ENTERPRISE_ADVANCED_DESTINATIONS.map((id) =>
                  renderNavLink(id, destinationLabel(id)),
                )}
              </div>
            ) : null}
          </div>
          <div
            role="tablist"
            aria-label={destinationLabel("settings")}
            aria-orientation="vertical"
            className="nav-section nav-pinned-footer"
            data-testid="nav-settings-footer"
          >
            {ENTERPRISE_PINNED_FOOTER_DESTINATIONS.map((id) =>
              renderNavLink(id, destinationLabel(id)),
            )}
          </div>
        </div>
      ) : (
        <div
          role="tablist"
          aria-label={t("nav.navigationAria")}
          aria-orientation="vertical"
          className="nav-list"
          data-testid="shell-nav-tablist"
        >
          {sectionDefs.map((section) => (
            <div key={section.titleKey} className="nav-section" role="presentation">
              <p className="nav-group-title" aria-hidden="true">
                {t(section.titleKey)}
              </p>
              {section.items.map((id) => renderNavLink(id, destinationLabel(id)))}
            </div>
          ))}
        </div>
      )}
      {narrow ? (
        <div className="drawer-utility-footer" data-testid="mobile-drawer-utilities">
          {onStartTour ? (
            <button
              type="button"
              className="control-button drawer-tour-button"
              data-tour-trigger="true"
              data-testid="mobile-drawer-tour-trigger"
              aria-label={t("tour.triggerAria")}
              onClick={() => {
                onClose();
                onStartTour();
              }}
            >
              <Compass size={16} strokeWidth={1.9} aria-hidden="true" />
              <span>{t("tour.triggerLabelLong")}</span>
            </button>
          ) : null}
          <LanguageSelector testId="mobile-drawer-language-selector" />
        </div>
      ) : null}
      {narrow && resolvedActor ? (
        <div className="drawer-account-footer" data-testid="mobile-drawer-account">
          <div className="drawer-account-identity">
            <span className="ui-user-avatar" aria-hidden="true">
              {resolvedActor.initials}
            </span>
            <span className="drawer-account-name">{resolvedActor.displayName}</span>
          </div>
          {safeReturnUrl ? (
            <a
              href={safeReturnUrl}
              rel="noopener noreferrer"
              className="control-button drawer-return-link"
              data-testid="mobile-drawer-return-link"
            >
              <ArrowLeft size={14} strokeWidth={2} aria-hidden="true" />
              <span>{t("nav.returnAiGuard")}</span>
            </a>
          ) : null}
          {showDrawerLogout ? (
            <button
              type="button"
              className="control-button drawer-logout-button"
              data-testid="mobile-drawer-logout"
              disabled={loggingOut}
              onClick={() => {
                onClose();
                onLogout?.();
              }}
            >
              <LogOut size={15} strokeWidth={1.85} aria-hidden="true" />
              <span>{loggingOut ? t("topbar.signingOut") : t("topbar.signOut")}</span>
            </button>
          ) : null}
        </div>
      ) : null}
      <div className="sidebar-version-footer">
        <VersionBadge version={resolvedVersion} />
      </div>
    </nav>
  );

  if (!narrow) return nav;
  return (
    <ModalOverlay
      className="navigation-backdrop"
      isDismissable
      isOpen={expanded}
      onOpenChange={(open) => {
        if (!open) dismissDrawer();
      }}
    >
      <Modal className="navigation-modal">
        <Dialog aria-label={t("nav.drawerDialogAria")} data-testid="shell-nav-drawer-dialog">
          {nav}
        </Dialog>
      </Modal>
    </ModalOverlay>
  );
});
