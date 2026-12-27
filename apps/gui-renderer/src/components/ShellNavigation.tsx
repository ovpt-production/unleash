// SPDX-License-Identifier: Apache-2.0
import {
  memo,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
} from "react";
import { ChevronDown, ChevronRight } from "lucide-react";
import { Dialog, Modal, ModalOverlay } from "react-aria-components";
import { buildCanonicalUrl } from "../ipc/router";
import type { SpaceId } from "../ipc/types";
import { getSpaceDefinition } from "../spaces/registry";
import { ShellIcon } from "./ShellIcon";

export type Destination = SpaceId | "chat" | "automations" | "connectors";

const sections: ReadonlyArray<{ title: string; items: readonly Destination[] }> = [
  { title: "Commencer", items: ["chat", "overview"] },
  { title: "Orchestrer", items: ["workflows", "conversations", "agents"] },
  { title: "Explorer", items: ["knowledge", "activity", "reports"] },
  { title: "Configurer", items: ["skills", "connectors", "workspaces", "settings"] },
];

export const ENTERPRISE_PRIMARY_DESTINATIONS: readonly Destination[] = [
  "chat",
  "workspaces",
  "skills",
  "workflows",
  "reports",
];

export const ENTERPRISE_ADVANCED_DESTINATIONS: readonly Destination[] = [
  "overview",
  "conversations",
  "agents",
  "knowledge",
  "activity",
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
  if (id === "workspaces") return "Dossier";
  if (id === "skills") return "Compétences";
  return destinationLabel(id);
}

export const ShellNavigation = memo(function ShellNavigation({
  active,
  narrow,
  expanded,
  enterpriseMode = false,
  onSelect,
  onClose,
}: {
  active: Destination;
  narrow: boolean;
  expanded: boolean;
  enterpriseMode?: boolean;
  onSelect: (id: Destination) => void;
  onClose: () => void;
}) {
  const tabs = useRef<Partial<Record<Destination, HTMLAnchorElement | null>>>({});
  const activeTab = active === "automations" ? "workflows" : active;
  const activeIsAdvanced = ENTERPRISE_ADVANCED_DESTINATIONS.includes(activeTab);
  const [advancedOpen, setAdvancedOpen] = useState<boolean>(
    () => enterpriseMode && activeIsAdvanced,
  );

  useEffect(() => {
    if (enterpriseMode && activeIsAdvanced) {
      setAdvancedOpen(true);
    }
  }, [activeIsAdvanced, enterpriseMode]);

  const visibleNavigationDestinations = useMemo<readonly Destination[]>(() => {
    if (!enterpriseMode) {
      return navigationDestinations;
    }
    return advancedOpen
      ? [...ENTERPRISE_PRIMARY_DESTINATIONS, ...ENTERPRISE_ADVANCED_DESTINATIONS]
      : ENTERPRISE_PRIMARY_DESTINATIONS;
  }, [advancedOpen, enterpriseMode]);

  function onKey(event: KeyboardEvent, id: Destination) {
    const index = visibleNavigationDestinations.indexOf(id);
    if (index === -1) return;
    const offsets: Record<string, number> = {
      ArrowDown: 1,
      ArrowRight: 1,
      ArrowUp: -1,
      ArrowLeft: -1,
    };
    const delta = offsets[event.key];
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
    onSelect(target);
    tabs.current[target]?.focus();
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
    const href = buildCanonicalUrl({ destination: id });
    return (
      <a
        key={id}
        id={"space-tab-" + id}
        ref={(el) => {
          tabs.current[id] = el;
        }}
        href={href}
        role="tab"
        className="nav-button"
        aria-label={label}
        title={label}
        data-selected={isSelected}
        aria-selected={isSelected}
        aria-current={isSelected ? "page" : undefined}
        aria-controls={narrow ? undefined : "space-panel-" + (isSelected ? active : id)}
        tabIndex={isSelected ? 0 : -1}
        onKeyDown={(event) => {
          onKey(event, id);
        }}
        onClick={(event) => {
          handleNavClick(event, id);
        }}
      >
        <ShellIcon name={id} />
        <span>{label}</span>
      </a>
    );
  };

  const nav = (
    <nav
      id="shell-navigation"
      className="sidebar-nav"
      aria-label="Espaces principaux OVPT · Unleash"
      data-enterprise-mode={enterpriseMode ? "true" : undefined}
    >
      {narrow && (
        <button className="drawer-close" type="button" onClick={onClose}>
          Fermer le menu
        </button>
      )}
      {enterpriseMode ? (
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
              aria-expanded={advancedOpen}
              aria-controls="shell-nav-advanced-section"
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
