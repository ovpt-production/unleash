// SPDX-License-Identifier: Apache-2.0
import {
  memo,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
} from "react";
import { ArrowLeft, ChevronDown, ChevronRight, LogOut } from "lucide-react";
import { Dialog, Modal, ModalOverlay } from "react-aria-components";
import { buildCanonicalUrl, readDemoPreserveQuery } from "../ipc/router";
import type { SpaceId, ThemeMode } from "../ipc/types";
import { buildFallbackProductVersion, type ProductVersionInfo } from "../ipc/version";
import { sanitizeHttpsUrl, type WebAuthStatus } from "../ipc/webBridge";
import { getSpaceDefinition } from "../spaces/registry";
import { BrandLogo } from "./BrandLogo";
import { ShellIcon } from "./ShellIcon";
import { resolveHumanActor } from "./ui/humanIdentity";
import { VersionBadge } from "./VersionBadge";

export type Destination = SpaceId | "chat" | "automations" | "connectors";

const sections: ReadonlyArray<{ title: string; items: readonly Destination[] }> = [
  { title: "Commencer", items: ["chat", "overview"] },
  { title: "Orchestrer", items: ["workflows", "conversations", "agents"] },
  { title: "Explorer", items: ["knowledge", "activity", "reports"] },
  { title: "Configurer", items: ["skills", "connectors", "workspaces", "settings"] },
];

export const ENTERPRISE_PRIMARY_DESTINATIONS: readonly Destination[] = [
  "chat",
  "skills",
  "workspaces",
  "workflows",
  "activity",
];

export const ENTERPRISE_ADVANCED_DESTINATIONS: readonly Destination[] = [
  "overview",
  "reports",
  "conversations",
  "agents",
  "knowledge",
  "connectors",
  "settings",
];

const navigationDestinations = sections.flatMap((section) => section.items);
// The guided automation destination stays addressable by the command palette.
export const destinations: readonly Destination[] = [...navigationDestinations, "automations"];

export function destinationLabel(id: Destination): string {
  if (id === "chat") return "Poser une question";
  if (id === "activity") return "Activité et terminaux";
  if (id === "automations") return "Automatisations";
  if (id === "connectors") return "Connecteurs";
  return getSpaceDefinition(id).label;
}

function enterpriseDestinationLabel(id: Destination): string {
  if (id === "chat") return "Chat";
  if (id === "skills") return "Compétences";
  if (id === "workspaces") return "Dossier";
  if (id === "workflows") return "Workflows";
  if (id === "activity") return "Activité";
  return destinationLabel(id);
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
  mobileContext?: ReactNode;
  versionInfo?: ProductVersionInfo;
  onSelect: (id: Destination) => void;
  onClose: () => void;
  onAdvancedOpenChange?: (open: boolean) => void;
}) {
  const isUnifiedNav = enterpriseMode || unifiedNav;
  const resolvedVersion = useMemo(
    () => versionInfo ?? buildFallbackProductVersion(),
    [versionInfo],
  );
  const tabs = useRef<Map<Destination, HTMLAnchorElement>>(new Map());
  const skillsDescId = useId();
  const activeTab = active === "automations" ? "workflows" : active;
  const activeIsAdvanced = ENTERPRISE_ADVANCED_DESTINATIONS.includes(activeTab);
  const [advancedOpen, setAdvancedOpen] = useState<boolean>(() => isUnifiedNav && activeIsAdvanced);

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
      ? [...ENTERPRISE_PRIMARY_DESTINATIONS, ...ENTERPRISE_ADVANCED_DESTINATIONS]
      : ENTERPRISE_PRIMARY_DESTINATIONS;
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
      aria-label="Espaces principaux OVPT · Unleash"
      data-enterprise-mode={isUnifiedNav ? "true" : undefined}
    >
      <span id={skillsDescId} className="sr-only">
        Inclut la gestion des compétences, des rôles et des contrats
      </span>
      {narrow && (
        <div className="drawer-header" data-testid="mobile-drawer-brand">
          <BrandLogo theme={theme} size="sm" />
          <button className="drawer-close" type="button" onClick={onClose}>
            Fermer le menu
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
            aria-label="Navigation principale"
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
              aria-label="Avancé"
              title={
                advancedOpen
                  ? "Avancé — masquer les vues avancées"
                  : "Avancé — afficher les vues avancées"
              }
              aria-expanded={advancedOpen}
              aria-controls={advancedOpen ? "shell-nav-advanced-section" : undefined}
              data-testid="nav-advanced-toggle"
              onClick={() => {
                setAdvancedOpen((current) => !current);
              }}
            >
              {advancedOpen ? (
                <ChevronDown size={15} strokeWidth={1.85} aria-hidden="true" />
              ) : (
                <ChevronRight size={15} strokeWidth={1.85} aria-hidden="true" />
              )}
              <span>Avancé</span>
            </button>
            {advancedOpen ? (
              <div
                id="shell-nav-advanced-section"
                role="tablist"
                aria-label="Vues avancées"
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
        </div>
      ) : (
        <div
          role="tablist"
          aria-label="Navigation"
          aria-orientation="vertical"
          className="nav-list"
        >
          {sections.map((section) => (
            <div key={section.title} className="nav-section" role="presentation">
              <p className="nav-group-title" aria-hidden="true">
                {section.title}
              </p>
              {section.items.map((id) => renderNavLink(id, destinationLabel(id)))}
            </div>
          ))}
        </div>
      )}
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
              <span>Retour AI-Guard</span>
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
              <span>{loggingOut ? "Déconnexion…" : "Se déconnecter"}</span>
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
        if (!open) onClose();
      }}
    >
      <Modal className="navigation-modal">
        <Dialog aria-label="Menu de navigation">{nav}</Dialog>
      </Modal>
    </ModalOverlay>
  );
});
