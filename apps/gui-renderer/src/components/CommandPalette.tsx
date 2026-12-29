// SPDX-License-Identifier: Apache-2.0
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { Button, Dialog, Modal, ModalOverlay } from "react-aria-components";
import {
  ArrowRight,
  Cpu,
  GitCompare,
  PlusCircle,
  Search,
  ShieldCheck,
  Sparkles,
  Terminal,
} from "lucide-react";
import { isEnterprisePolicyLocked, isK8sManagedWorkspace } from "../ipc/enterpriseCatalog";
import { useRuntimeContext } from "../ipc/runtimeContext";
import type { ThemeMode } from "../ipc/types";
import { getSpaceDefinition, PARITY_GROUPS } from "../spaces/registry";
import { ShellIcon } from "./ShellIcon";
import { type Destination, destinations, destinationLabel } from "./ShellNavigation";

function normalizeSearchText(value: string): string {
  return value
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .trim()
    .toLowerCase();
}

/** AUI-3452 / AUI-4856 : synonymes d'espaces couvrant les modes standard et entreprise. */
const DESTINATION_SEARCH_KEYWORDS: ReadonlyMap<Destination, readonly string[]> = new Map([
  ["chat", ["chat", "poser une question", "assistant", "conversation"]],
  ["overview", ["vue d'ensemble", "accueil", "overview", "tableau de bord"]],
  ["workflows", ["workflows", "procedures", "executions", "runs", "brouillons"]],
  ["automations", ["automatisations", "automations", "planification"]],
  ["conversations", ["missions", "echanges", "conversations", "objectifs"]],
  ["agents", ["agents", "hierarchie", "equipe"]],
  ["knowledge", ["connaissances", "knowledge", "documents", "index"]],
  ["activity", ["activite", "terminaux", "processus", "sauvegardes", "journal"]],
  ["reports", ["rapports", "reports", "diff"]],
  ["skills", ["competences", "roles", "rôles", "atelier", "studio", "skills", "contrats"]],
  ["connectors", ["connecteurs", "connectors", "comptes", "integrations"]],
  ["workspaces", ["espaces de travail", "dossier", "workspaces", "git", "worktrees"]],
  ["settings", ["parametres", "reglages", "modeles", "securite", "garde", "settings"]],
]);

export function CommandPalette({
  theme,
  readOnly = false,
  allowAddProvider,
  selectSpace,
  closePalette,
  onCreate,
  onSwitchModel,
  onAddProvider,
  onOpenEnterpriseModels,
  onCreateWorkflow,
  onOpenSecurityGuard,
  onOpenDiff,
  onOpenTerminals,
  onOpenDiffTerminal,
}: {
  theme: ThemeMode;
  readOnly?: boolean;
  allowAddProvider?: boolean;
  selectSpace: (id: Destination) => void;
  closePalette: (reason?: "cancel" | "navigate") => void;
  onCreate: () => void;
  onSwitchModel?: () => void;
  onAddProvider?: () => void;
  onOpenEnterpriseModels?: () => void;
  onCreateWorkflow?: () => void;
  onOpenSecurityGuard?: () => void;
  onOpenDiff?: () => void;
  onOpenTerminals?: () => void;
  onOpenDiffTerminal?: () => void;
}) {
  const runtime = useRuntimeContext();
  const listboxId = useId();
  const searchInputRef = useRef<HTMLInputElement>(null);
  const [searchFocused, setSearchFocused] = useState(true);
  const [paletteQuery, setPaletteQuery] = useState("");
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [showAllGroups, setShowAllGroups] = useState(false);

  useEffect(() => {
    searchInputRef.current?.focus();
  }, []);

  // R2-V1-AUI-1117 : aligner strictement sur ProviderProfilesPanel (y compris espace géré K8s).
  const isEnterpriseLocked =
    isEnterprisePolicyLocked(runtime.remoteSession) ||
    isK8sManagedWorkspace(runtime.remoteSession) ||
    runtime.persistentWorkspace !== null ||
    !runtime.allowLocalApiKeys;
  const canAddProvider =
    (allowAddProvider ?? !isEnterpriseLocked) &&
    !isEnterpriseLocked &&
    !readOnly &&
    Boolean(onAddProvider);

  const matchingPaletteGroups = useMemo(() => {
    const needle = normalizeSearchText(paletteQuery);
    if (!needle) {
      return [];
    }
    return PARITY_GROUPS.filter((group) => {
      const normalizedTitle = normalizeSearchText(group.title);
      return (
        normalizeSearchText(group.id).includes(needle) ||
        normalizedTitle.includes(needle) ||
        normalizeSearchText(group.spaceId).includes(needle) ||
        group.operations.some((op) => normalizeSearchText(op.operation).includes(needle))
      );
    });
  }, [paletteQuery]);

  const filteredPaletteGroups = useMemo(
    () => (showAllGroups ? matchingPaletteGroups : matchingPaletteGroups.slice(0, 12)),
    [matchingPaletteGroups, showAllGroups],
  );
  const hiddenGroupsCount = matchingPaletteGroups.length - filteredPaletteGroups.length;

  const visibleDestinations = useMemo(() => {
    const query = normalizeSearchText(paletteQuery);
    return destinations.filter((id) => {
      if (!query) return true;
      const keywords = DESTINATION_SEARCH_KEYWORDS.get(id) ?? [];
      if (
        normalizeSearchText(destinationLabel(id)).includes(query) ||
        normalizeSearchText(id).includes(query) ||
        keywords.some((kw) => normalizeSearchText(kw).includes(query))
      ) {
        return true;
      }
      if (id === "chat" || id === "automations" || id === "connectors") {
        return false;
      }
      const space = getSpaceDefinition(id);
      return (
        normalizeSearchText(space.description).includes(query) ||
        space.parityGroupIds.some((pid) => normalizeSearchText(pid).includes(query))
      );
    });
  }, [paletteQuery]);

  const quickActions = useMemo(() => {
    const items: Array<{
      id: string;
      label: string;
      keywords?: readonly string[];
      testId?: string;
      icon: "cpu" | "plus" | "sparkles" | "diff" | "terminal" | "shield";
      run: () => void;
    }> = [];
    if (!readOnly) {
      items.push({
        id: "switch-model",
        label: "Changer de modèle…",
        testId: "command-palette-model-switch",
        icon: "cpu",
        run: () => {
          if (onSwitchModel) {
            onSwitchModel();
          } else {
            selectSpace("chat");
          }
          closePalette("navigate");
        },
      });
      items.push({
        id: "create-project",
        label: "Créer un projet",
        keywords: ["creer projet", "nouveau projet", "createproject"],
        testId: "command-palette-create-project",
        icon: "plus",
        run: () => {
          selectSpace("overview");
          onCreate();
          closePalette("navigate");
        },
      });
    }
    if (canAddProvider && onAddProvider) {
      items.push({
        id: "add-provider",
        label: "Ajouter un fournisseur IA",
        icon: "plus",
        run: () => {
          onAddProvider();
          closePalette("navigate");
        },
      });
    } else if (
      !readOnly &&
      (isEnterpriseLocked || allowAddProvider === false) &&
      (onOpenEnterpriseModels || runtime.openProviderSettings)
    ) {
      items.push({
        id: "enterprise-models",
        label: "Voir les modèles de l’organisation",
        keywords: ["modeles", "entreprise", "organisation", "fournisseur", "provider"],
        testId: "command-palette-enterprise-models",
        icon: "cpu",
        run: () => {
          if (onOpenEnterpriseModels) {
            onOpenEnterpriseModels();
          } else {
            runtime.openProviderSettings?.();
          }
          closePalette("navigate");
        },
      });
    }
    if (!readOnly && onCreateWorkflow) {
      items.push({
        id: "create-workflow",
        label: "Nouveau workflow guidé",
        icon: "sparkles",
        run: () => {
          onCreateWorkflow();
          closePalette("navigate");
        },
      });
    }
    if (onOpenDiff) {
      items.push({
        id: "open-diff",
        label: "Voir les différences",
        keywords: ["diff", "git", "modifications"],
        testId: "command-palette-open-diff",
        icon: "diff",
        run: () => {
          onOpenDiff();
          closePalette("navigate");
        },
      });
    }
    if (onOpenTerminals) {
      items.push({
        id: "open-terminals",
        label: "Ouvrir les terminaux",
        keywords: ["terminal", "console", "activite", "processus"],
        testId: "command-palette-open-terminals",
        icon: "terminal",
        run: () => {
          onOpenTerminals();
          closePalette("navigate");
        },
      });
    }
    if (!onOpenDiff && !onOpenTerminals && onOpenDiffTerminal) {
      items.push({
        id: "open-diff-terminal",
        label: "Ouvrir Diff & Terminal",
        icon: "diff",
        run: () => {
          onOpenDiffTerminal();
          closePalette("navigate");
        },
      });
    }
    if (onOpenSecurityGuard) {
      items.push({
        id: "open-security-guard",
        label: "Sécurité & approbations",
        icon: "shield",
        run: () => {
          onOpenSecurityGuard();
          closePalette("navigate");
        },
      });
    }
    return items;
  }, [
    allowAddProvider,
    canAddProvider,
    closePalette,
    isEnterpriseLocked,
    onAddProvider,
    onCreate,
    onCreateWorkflow,
    onOpenDiff,
    onOpenDiffTerminal,
    onOpenEnterpriseModels,
    onOpenSecurityGuard,
    onOpenTerminals,
    onSwitchModel,
    readOnly,
    runtime,
    selectSpace,
  ]);

  const visibleQuickActions = useMemo(() => {
    const query = normalizeSearchText(paletteQuery);
    if (!query) return quickActions;
    return quickActions.filter(
      (action) =>
        normalizeSearchText(action.label).includes(query) ||
        (action.keywords?.some((kw) => normalizeSearchText(kw).includes(query)) ?? false),
    );
  }, [paletteQuery, quickActions]);

  const destStart = visibleQuickActions.length;
  const groupStart = destStart + visibleDestinations.length;
  const resultCount = groupStart + filteredPaletteGroups.length;
  const clampedIndex = resultCount > 0 ? Math.min(selectedIndex, resultCount - 1) : 0;

  const optionIds = useMemo(
    () => [
      ...visibleQuickActions.map((action) => `${listboxId}-action-${action.id}`),
      ...visibleDestinations.map((id) => `${listboxId}-dest-${id}`),
      ...filteredPaletteGroups.map((group) => `${listboxId}-group-${group.id}`),
    ],
    [filteredPaletteGroups, listboxId, visibleDestinations, visibleQuickActions],
  );
  const activeOptionId = resultCount > 0 ? optionIds[clampedIndex] : undefined;

  useEffect(() => {
    if (!activeOptionId || typeof document === "undefined") {
      return;
    }
    const activeEl = document.getElementById(activeOptionId);
    activeEl?.scrollIntoView({ block: "nearest" });
  }, [activeOptionId]);

  function openGroup(group: (typeof filteredPaletteGroups)[number]) {
    selectSpace(group.spaceId);
    closePalette("navigate");
  }

  return (
    <ModalOverlay
      className="palette-backdrop"
      data-theme={theme}
      isOpen
      onOpenChange={(open) => {
        if (!open) {
          closePalette("cancel");
        }
      }}
      isDismissable
    >
      <Modal className="palette-modal" data-theme={theme}>
        <Dialog aria-label="Palette de commandes OVPT · Unleash">
          <div
            data-theme={theme}
            className="palette-dialog panel-card ui-palette-2026"
            data-testid="command-palette-dialog"
          >
            <div className="ui-palette-search-bar">
              <Search
                size={18}
                strokeWidth={1.85}
                className="ui-palette-search-icon"
                aria-hidden="true"
              />
              <label className="sr-only" htmlFor="palette-search-input">
                Filtrer un espace ou une action
              </label>
              <input
                id="palette-search-input"
                ref={searchInputRef}
                type="search"
                role="combobox"
                aria-expanded={resultCount > 0}
                aria-controls={listboxId}
                aria-autocomplete="list"
                aria-activedescendant={searchFocused ? activeOptionId : undefined}
                className="ui-palette-input"
                placeholder="Page ou action…"
                value={paletteQuery}
                onFocus={() => {
                  setSearchFocused(true);
                }}
                onBlur={() => {
                  setSearchFocused(false);
                }}
                onKeyDown={(event) => {
                  if (event.nativeEvent.isComposing) return;
                  if (resultCount === 0) return;
                  if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                    event.preventDefault();
                    const delta = event.key === "ArrowDown" ? 1 : -1;
                    setSelectedIndex((clampedIndex + delta + resultCount) % resultCount);
                  } else if (event.key === "Enter") {
                    event.preventDefault();
                    if (event.repeat) return;
                    const quickAction = visibleQuickActions[clampedIndex];
                    const destination = visibleDestinations[clampedIndex - destStart];
                    const group = filteredPaletteGroups[clampedIndex - groupStart];
                    if (quickAction) {
                      quickAction.run();
                    } else if (destination) {
                      selectSpace(destination);
                      closePalette("navigate");
                    } else if (group) {
                      openGroup(group);
                    }
                  }
                }}
                onChange={(e) => {
                  setPaletteQuery(e.currentTarget.value);
                  setSelectedIndex(0);
                  setShowAllGroups(false);
                }}
              />
              <Button
                className="ui-palette-esc"
                onPress={() => {
                  closePalette("cancel");
                }}
              >
                <span>Fermer</span>
                <kbd>Échap</kbd>
              </Button>
            </div>

            <div
              id={listboxId}
              role="listbox"
              aria-label="Résultats de la palette de commandes"
              className="ui-palette-body"
            >
              <h2 className="sr-only">Palette de commandes et espaces</h2>
              {visibleQuickActions.length > 0 ? (
                <div className="palette-section">
                  <h3 className="ui-palette-section-title">Actions rapides</h3>
                  <div className="space-shortcuts quick-actions">
                    {visibleQuickActions.map((action, idx) => {
                      const optId = `${listboxId}-action-${action.id}`;
                      const isActive = idx === clampedIndex;
                      const isVisuallyActive = searchFocused && isActive;
                      return (
                        <div
                          key={action.id}
                          id={optId}
                          role="option"
                          tabIndex={-1}
                          aria-selected={isActive}
                          aria-label={action.label}
                          onMouseEnter={() => {
                            setSelectedIndex(idx);
                          }}
                        >
                          <button
                            type="button"
                            tabIndex={-1}
                            className={
                              isVisuallyActive
                                ? "control-button ui-palette-dest ui-palette-dest-active"
                                : "control-button ui-palette-dest"
                            }
                            {...(action.testId ? { "data-testid": action.testId } : {})}
                            onClick={action.run}
                          >
                            {action.icon === "cpu" ? (
                              <Cpu size={15} strokeWidth={1.85} aria-hidden="true" />
                            ) : action.icon === "plus" ? (
                              <PlusCircle size={15} strokeWidth={1.85} aria-hidden="true" />
                            ) : action.icon === "sparkles" ? (
                              <Sparkles size={15} strokeWidth={1.85} aria-hidden="true" />
                            ) : action.icon === "diff" ? (
                              <GitCompare size={15} strokeWidth={1.85} aria-hidden="true" />
                            ) : action.icon === "terminal" ? (
                              <Terminal size={15} strokeWidth={1.85} aria-hidden="true" />
                            ) : (
                              <ShieldCheck size={15} strokeWidth={1.85} aria-hidden="true" />
                            )}
                            <span>{action.label}</span>
                          </button>
                        </div>
                      );
                    })}
                  </div>
                </div>
              ) : null}

              <div className="palette-section">
                {visibleDestinations.length > 0 && (
                  <h3 className="ui-palette-section-title">Destinations</h3>
                )}
                <div className="space-shortcuts">
                  {visibleDestinations.map((id, idx) => {
                    const optId = `${listboxId}-dest-${id}`;
                    const optionIndex = idx + destStart;
                    const isActive = optionIndex === clampedIndex;
                    const isVisuallyActive = searchFocused && isActive;
                    const label = destinationLabel(id);
                    return (
                      <div
                        key={id}
                        id={optId}
                        role="option"
                        tabIndex={-1}
                        aria-selected={isActive}
                        aria-label={label}
                        onMouseEnter={() => {
                          setSelectedIndex(optionIndex);
                        }}
                      >
                        <button
                          type="button"
                          tabIndex={-1}
                          className={
                            isVisuallyActive
                              ? "control-button ui-palette-dest ui-palette-dest-active"
                              : "control-button ui-palette-dest"
                          }
                          onClick={() => {
                            selectSpace(id);
                            closePalette("navigate");
                          }}
                        >
                          <ShellIcon name={id} />
                          <span>{label}</span>
                        </button>
                      </div>
                    );
                  })}
                </div>
              </div>

              <div className="palette-section">
                {filteredPaletteGroups.length > 0 && (
                  <h3 className="ui-palette-section-title">
                    {hiddenGroupsCount > 0
                      ? `Actions et commandes disponibles (${String(filteredPaletteGroups.length)} sur ${String(matchingPaletteGroups.length)})`
                      : `Actions et commandes disponibles (${String(matchingPaletteGroups.length)})`}
                  </h3>
                )}
                {resultCount === 0 && (
                  <p role="status" className="ui-palette-empty">
                    Aucune commande correspondante.
                  </p>
                )}
                {filteredPaletteGroups.length > 0 ? (
                  <ul className="space-list">
                    {filteredPaletteGroups.map((group, index) => {
                      const optId = `${listboxId}-group-${group.id}`;
                      const optionIndex = index + groupStart;
                      const isActive = optionIndex === clampedIndex;
                      const isVisuallyActive = searchFocused && isActive;
                      return (
                        <li
                          key={group.id}
                          id={optId}
                          role="option"
                          aria-selected={isActive}
                          aria-label={group.title}
                          className="space-list-row ui-palette-command-row"
                          onMouseEnter={() => {
                            setSelectedIndex(optionIndex);
                          }}
                        >
                          <div className="ui-palette-command-info">
                            <strong>{group.title}</strong>
                            <span className="space-muted mono ui-palette-command-meta">
                              {group.id} · {group.operations.map((op) => op.operation).join(", ")}
                            </span>
                          </div>
                          <button
                            type="button"
                            tabIndex={-1}
                            className={
                              isVisuallyActive
                                ? "control-button ui-palette-dest-active"
                                : "control-button"
                            }
                            onClick={() => {
                              openGroup(group);
                            }}
                          >
                            <span>Aller à {getSpaceDefinition(group.spaceId).label}</span>
                            <ArrowRight size={14} strokeWidth={1.85} aria-hidden="true" />
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                ) : null}
              </div>
            </div>

            {hiddenGroupsCount > 0 ? (
              <div
                className="space-actions ui-palette-truncated-bar"
                role="status"
                data-testid="command-palette-truncated-notice"
              >
                <span className="space-muted">
                  {String(hiddenGroupsCount)} autres groupes correspondent à cette recherche —
                  affinez le filtre ou développez la liste.
                </span>
                <Button
                  className="control-button"
                  data-testid="command-palette-show-all-groups"
                  onPress={() => {
                    const firstRevealedIndex = groupStart + filteredPaletteGroups.length;
                    setShowAllGroups(true);
                    setSelectedIndex(firstRevealedIndex);
                    setSearchFocused(true);
                    searchInputRef.current?.focus();
                  }}
                >
                  Afficher les {String(hiddenGroupsCount)} autres résultats
                </Button>
              </div>
            ) : null}

            <footer
              className="ui-palette-footer"
              aria-hidden="true"
              data-testid="command-palette-footer"
              data-focus-context={searchFocused ? "search" : "controls"}
            >
              {searchFocused ? (
                <>
                  <span>
                    <kbd>↑</kbd> <kbd>↓</kbd> naviguer
                  </span>
                  <span>
                    <kbd>↵</kbd> ouvrir
                  </span>
                  <span>
                    <kbd>Échap</kbd> fermer
                  </span>
                </>
              ) : (
                <>
                  <span>
                    <kbd>Maj</kbd>+<kbd>Tab</kbd> revenir à la recherche
                  </span>
                  <span>
                    <kbd>↵</kbd> activer le bouton ciblé
                  </span>
                  <span>
                    <kbd>Échap</kbd> fermer
                  </span>
                </>
              )}
            </footer>
          </div>
        </Dialog>
      </Modal>
    </ModalOverlay>
  );
}
