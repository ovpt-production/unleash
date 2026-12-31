// SPDX-License-Identifier: Apache-2.0

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../App";
import { CommandPalette } from "../components/CommandPalette";
import { HomeConnectionNotice } from "../components/HomeConnectionNotice";
import { HomeDiagnosticsContents } from "../components/HomeDiagnosticsContents";
import { PersistentWorkspaceBanner } from "../components/PersistentWorkspaceBanner";
import { RemoteAuthGate, SSO_SILENT_TRIED_STORAGE_KEY } from "../components/RemoteAuthGate";
import { ShellNavigation } from "../components/ShellNavigation";
import { TopBar } from "../components/TopBar";
import { GlobalHealthPill } from "../components/ui/GlobalHealthPill";
import { HumanUserChip } from "../components/ui/HumanUserChip";
import { ToastProvider, useToast } from "../components/ui/ToastProvider";
import { RuntimeContext, type RuntimeContextValue } from "../ipc/runtimeContext";
import {
  OVPT_THEME_COOKIE_NAME,
  OVPT_THEME_STORAGE_KEY,
  THEME_PREFERENCE_KEY,
} from "../ipc/uiPreferences";
import type { PersistentWorkspaceStatus, WebAuthStatus } from "../ipc/webBridge";
import { FixtureTransport } from "../test/fixtureTransport";

const TITLE_RE = /^OVPT · Unleash( — .+)?$/;
const BASE_PREFIX = "/ui-proxy/workspaces/ws-m306";

function okQuery(result: unknown) {
  return {
    request_id: "00000000-0000-4000-8000-000000000306",
    watermark: { stream_id: "00000000-0000-4000-8000-000000000307", sequence: 1 },
    result,
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function makeAuthStatus(overrides: Partial<WebAuthStatus> = {}): WebAuthStatus {
  return {
    auth_mode: "oidc",
    authenticated: false,
    actor_label: null,
    csrf_token: null,
    unauthenticated_remote_warning: false,
    remote_mode: true,
    secure_context_required_for_clipboard: true,
    capabilities: { secret_write_only: false, remote_oauth: false },
    ...overrides,
  };
}

function makePersistentWorkspace(
  overrides: Partial<PersistentWorkspaceStatus> = {},
): PersistentWorkspaceStatus {
  return {
    workspace_id: "00420042-0042-4000-8000-000000000306",
    tenant_id: "22223333-4444-4000-8000-777788889999",
    label: "Atelier Entreprise A",
    return_url: "https://ai-guard.qa.k8s.home.arpa/workspaces",
    guardport_mode: "required_fail_closed",
    c14_relay_configured: true,
    model_profile_id: "astra-6.3-enterprise",
    allow_local_api_keys: false,
    data_workspace_id: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
    data_workspace_slug: "ws-finance",
    data_workspace_label: "Finance",
    allow_public_workspace_read: true,
    ...overrides,
  };
}

function makeRuntime(overrides: Partial<RuntimeContextValue> = {}): RuntimeContextValue {
  return {
    runtimeMode: "web",
    remoteSession: null,
    persistentWorkspace: null,
    dataWorkspaceScope: null,
    scribePublicUrl: null,
    allowLocalApiKeys: true,
    hasNativeSecretChannel: false,
    hasAifmConfigured: false,
    localOnlyEnforced: false,
    openrouterFreeOnly: false,
    sseConnected: true,
    openProviderWizard: vi.fn(),
    openProviderSettings: vi.fn(),
    openWorkflowWizard: vi.fn(),
    openQuickModelSwitch: vi.fn(),
    openSecurityGuard: vi.fn(),
    openDiffWorkspace: vi.fn(),
    openTerminalActivity: vi.fn(),
    ...overrides,
  };
}

function resetEnvironment(): void {
  window.history.replaceState(null, "", "/");
  window.localStorage.removeItem(THEME_PREFERENCE_KEY);
  window.localStorage.removeItem(OVPT_THEME_STORAGE_KEY);
  window.sessionStorage.removeItem(SSO_SILENT_TRIED_STORAGE_KEY);
  document.cookie = `${OVPT_THEME_COOKIE_NAME}=; Path=/; Max-Age=0`;
  document.documentElement.removeAttribute("data-theme");
  document.documentElement.removeAttribute("data-theme-preference");
  document.head.querySelector('meta[name="unleash-base-path"]')?.remove();
  delete window.OvptTheme;
}

describe("M306 Vague 2B — Routeur UX-30, Shell OVPT v2 & AuthGate OIDC silencieux", () => {
  beforeEach(() => {
    resetEnvironment();
  });

  afterEach(() => {
    cleanup();
    resetEnvironment();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("UNLEASH-UX-05 / UX-29 / UX-30 : initialise depuis l’URL, canonicalise les routes legacy, gère pushState + popstate et document.title", async () => {
    const user = userEvent.setup();
    window.history.replaceState(null, "", "/?space=skills");

    const transport = new FixtureTransport({
      queries: {
        GetDaemonStatus: okQuery({ mode: "ready" }),
        ListProjects: okQuery([]),
        ListWorkspaces: okQuery({ items: [] }),
        ListAgents: okQuery([]),
        ListMissions: okQuery([]),
        ListGoals: okQuery([]),
        ListReports: okQuery([]),
        ListProcesses: okQuery([]),
        SearchSkills: okQuery({ items: [] }),
        SearchRoles: okQuery({ items: [] }),
        ListProviderProfiles: okQuery({ profiles: [], next_after_profile_id: null }),
        ReadSettings: okQuery({ revision: 1, settings: {} }),
        ReadGuardHealth: okQuery({ guard_mode: "broker_only", health_status: "healthy" }),
        ReadPolicySummary: okQuery({ effective_isolation_mode: "standard" }),
        InspectRecovery: okQuery({ items: [] }),
        GetOverview: okQuery({ mode: "ready", projects_count: 0 }),
      },
    });

    render(<App transport={transport} />);

    // Canonicalisation immédiate de ?space=skills -> /skills
    await waitFor(() => {
      expect(window.location.pathname).toBe("/skills");
      expect(window.location.search).toBe("");
      expect(window.location.hash).toBe("");
    });
    expect(document.title).toMatch(TITLE_RE);
    expect(document.title).toBe("OVPT · Unleash — Compétences");
    expect(screen.getByRole("tab", { name: "Atelier Compétences" })).toHaveAttribute(
      "aria-current",
      "page",
    );

    // Navigation vers Paramètres -> pousse /settings/models et met à jour document.title
    await user.click(screen.getByRole("tab", { name: "Paramètres" }));
    expect(window.location.pathname).toBe("/settings/models");
    expect(document.title).toBe("OVPT · Unleash — Paramètres");

    // Retour navigateur (popstate) -> restaure /skills
    act(() => {
      window.history.replaceState(null, "", "/skills");
      window.dispatchEvent(new PopStateEvent("popstate"));
    });
    await waitFor(() => {
      expect(document.title).toBe("OVPT · Unleash — Compétences");
      expect(screen.getByRole("tab", { name: "Atelier Compétences" })).toHaveAttribute(
        "aria-current",
        "page",
      );
    });
  });

  it("UNLEASH-UX-06 / UX-06 : ouvre /chat par défaut en mode persistent_confined_ui sous basePath et plie les vues techniques dans Avancé", async () => {
    const user = userEvent.setup();
    const meta = document.createElement("meta");
    meta.setAttribute("name", "unleash-base-path");
    meta.setAttribute("content", BASE_PREFIX);
    document.head.appendChild(meta);
    window.history.replaceState(null, "", `${BASE_PREFIX}/`);

    const ws = makePersistentWorkspace();
    const session = makeAuthStatus({
      auth_mode: "persistent_confined_ui",
      authenticated: true,
      actor_label: "aiguard:michel",
      display_name: "Michel Comptable",
      csrf_token: "csrf-confined",
      enterprise_policy_locked: true,
      k8s_managed_workspace: true,
      persistent_workspace: ws,
    });

    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>((input) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url === `${BASE_PREFIX}/api/v1/auth/status`) {
          return Promise.resolve(jsonResponse(session));
        }
        if (url === `${BASE_PREFIX}/api/v1/query/GetDaemonStatus`) {
          return Promise.resolve(jsonResponse(okQuery({ mode: "ready" })));
        }
        if (url === `${BASE_PREFIX}/api/v1/query/ReadGuardHealth`) {
          return Promise.resolve(
            jsonResponse(okQuery({ guard_mode: "required_fail_closed", health_status: "healthy" })),
          );
        }
        if (url.startsWith(`${BASE_PREFIX}/api/v1/events`)) {
          return Promise.resolve(
            new Response(": keepalive\n\n", {
              status: 200,
              headers: { "Content-Type": "text/event-stream" },
            }),
          );
        }
        return Promise.resolve(jsonResponse(okQuery({ items: [], profiles: [] })));
      }),
    );

    render(<App />);

    await waitFor(() => {
      expect(window.location.pathname).toBe(`${BASE_PREFIX}/chat`);
    });
    expect(document.title).toBe("OVPT · Unleash — Chat");

    // M321 LEV-11 (UNLEASH-L01) : 6 entrées primaires (Vue d'ensemble promue) + Paramètres épinglé en pied de rail, Avancé replié
    const primary = screen.getByTestId("nav-primary-section");
    expect(within(primary).getAllByRole("tab")).toHaveLength(6);
    expect(within(primary).getByRole("tab", { name: "Chat" })).toHaveAttribute(
      "aria-current",
      "page",
    );
    expect(within(primary).getByRole("tab", { name: "Vue d'ensemble" })).toHaveAttribute(
      "href",
      `${BASE_PREFIX}/overview`,
    );
    expect(within(primary).getByRole("tab", { name: "Dossier" })).toHaveAttribute(
      "href",
      `${BASE_PREFIX}/workspaces`,
    );
    expect(within(primary).getByRole("tab", { name: "Compétences" })).toHaveAttribute(
      "href",
      `${BASE_PREFIX}/skills`,
    );
    expect(within(primary).getByRole("tab", { name: "Workflows" })).toHaveAttribute(
      "href",
      `${BASE_PREFIX}/workflows`,
    );
    expect(within(primary).getByRole("tab", { name: "Activité" })).toHaveAttribute(
      "href",
      `${BASE_PREFIX}/activity`,
    );
    expect(screen.getByTestId("nav-settings-footer")).toBeInTheDocument();
    expect(screen.getByTestId("nav-advanced-toggle")).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByTestId("nav-advanced-section")).not.toBeInTheDocument();

    // TopBar compacte : pas de bouton chemin local "Ajouter un espace de travail" ni global-health-pill
    expect(screen.queryByRole("button", { name: "Ajouter un espace de travail" })).toBeNull();
    expect(screen.queryByTestId("global-health-pill")).toBeNull();

    // Ouverture manuelle de Avancé -> expose les 5 vues techniques restantes
    await user.click(screen.getByTestId("nav-advanced-toggle"));
    expect(screen.getByTestId("nav-advanced-toggle")).toHaveAttribute("aria-expanded", "true");
    expect(within(screen.getByTestId("nav-advanced-section")).getAllByRole("tab")).toHaveLength(5);
  });

  it("UNLEASH-UX-06 / UNLEASH-UX-34 : ShellNavigation ouvre automatiquement Avancé quand la route active est technique", () => {
    render(
      <ShellNavigation
        active="agents"
        narrow={false}
        expanded
        enterpriseMode
        onSelect={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    const nav = screen.getByRole("navigation", { name: "Espaces principaux OVPT · Unleash" });
    expect(nav).toBeInTheDocument();
    expect(screen.getByTestId("nav-advanced-toggle")).toHaveAttribute("aria-expanded", "true");
    const agentsTab = screen.getByRole("tab", { name: "Agents" });
    expect(agentsTab).toHaveAttribute("aria-current", "page");
    expect(agentsTab).toHaveAttribute("id", "space-tab-agents");
    expect(agentsTab).toHaveAttribute("href", "/agents");
    const settingsTab = screen.getByRole("tab", { name: "Paramètres" });
    expect(settingsTab).toHaveAttribute("href", "/settings");
  });

  it("UNLEASH-UX-13 / UX-05 : défaut Light même sous prefers-color-scheme dark + synchronisation window.OvptTheme et postMessage", async () => {
    const user = userEvent.setup();
    const origMatchMedia = window.matchMedia.bind(window);
    vi.spyOn(window, "matchMedia").mockImplementation((query: string) => {
      const list = origMatchMedia(query);
      Object.defineProperty(list, "matches", {
        configurable: true,
        value: query === "(prefers-color-scheme: dark)",
      });
      return list;
    });

    const setPreference = vi.fn().mockReturnValue({ theme: "dark", preference: "dark" });
    window.OvptTheme = { setPreference };

    render(<App demoMode agentCount={2} eventTotalCount={4} diffLineCount={4} />);

    // Défaut strict Light même si le système préfère sombre
    expect(document.documentElement).toHaveAttribute("data-theme", "light");

    // Clic bascule thème -> appelle window.OvptTheme.setPreference("dark")
    await user.click(screen.getByTestId("theme-toggle"));
    expect(document.documentElement).toHaveAttribute("data-theme", "dark");
    expect(setPreference).toHaveBeenCalledWith("dark");

    // Synchronisation live postMessage depuis origine OVPT autorisée -> light
    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          origin: "https://ai-guard.qa.k8s.home.arpa",
          data: { type: "ovpt:theme-change", theme: "light" },
        }),
      );
    });
    expect(document.documentElement).toHaveAttribute("data-theme", "light");

    // Origine étrangère ignorée
    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          origin: "https://untrusted.example.com",
          data: { type: "ovpt:theme-change", theme: "dark" },
        }),
      );
    });
    expect(document.documentElement).toHaveAttribute("data-theme", "light");
  });

  it("UNLEASH-UX-32 / UNLEASH-UX-33 / UX-02 / UX-04 : RemoteAuthGate déclenche l’auto-redirect OIDC silencieux puis affiche le CTA OVPT SSO si ?sso=required", async () => {
    const user = userEvent.setup();
    const onNavigateUrl = vi.fn();
    window.history.replaceState(null, "", "/workflows/wf-9?tab=runs");

    const { container, unmount } = render(
      <RemoteAuthGate
        authStatus={makeAuthStatus({ auth_mode: "oidc", authenticated: false })}
        theme="light"
        onToggleTheme={vi.fn()}
        onSubmitLogin={vi.fn()}
        onAuthenticated={vi.fn()}
        onRetryStatus={vi.fn()}
        onNavigateUrl={onNavigateUrl}
      />,
    );

    // Logo officiel (WebP/PNG), 0 SVG dans BrandLogo, gabarit .ovpt-auth-gate, zéro style inline
    expect(container.querySelector(".ovpt-auth-gate")).not.toBeNull();
    expect(container.querySelector(".ovpt-auth-gate__card")).not.toBeNull();
    expect(container.querySelector(".ovpt-brand-logo svg")).toBeNull();
    expect(screen.getByRole("img", { name: "OVPT · Unleash" })).toBeInTheDocument();
    expect(container.querySelector("[style]")).toBeNull();
    expect(container.textContent).not.toContain("Cookie HttpOnly");

    // Auto-redirect OIDC silencieux déclenché une fois avec silent=1 + return_to encodé
    await waitFor(() => {
      expect(onNavigateUrl).toHaveBeenCalledTimes(1);
    });
    expect(onNavigateUrl).toHaveBeenCalledWith(
      `/api/v1/auth/oidc/login?silent=1&return_to=${encodeURIComponent("/workflows/wf-9?tab=runs")}`,
    );
    expect(window.sessionStorage.getItem(SSO_SILENT_TRIED_STORAGE_KEY)).toBe("1");
    expect(screen.getByTestId("remote-auth-sso-loading")).toHaveTextContent(
      "Vérification de votre session OVPT SSO…",
    );
    unmount();

    // Retour avec ?sso=required : zéro boucle auto-redirect, CTA unique "Se connecter avec OVPT SSO"
    onNavigateUrl.mockClear();
    window.sessionStorage.removeItem(SSO_SILENT_TRIED_STORAGE_KEY);
    window.history.replaceState(null, "", "/workflows/wf-9?tab=runs&sso=required");

    render(
      <RemoteAuthGate
        authStatus={makeAuthStatus({ auth_mode: "oidc", authenticated: false })}
        theme="dark"
        onToggleTheme={vi.fn()}
        onSubmitLogin={vi.fn()}
        onAuthenticated={vi.fn()}
        onRetryStatus={vi.fn()}
        onNavigateUrl={onNavigateUrl}
      />,
    );

    expect(onNavigateUrl).not.toHaveBeenCalled();
    const ssoBtn = screen.getByTestId("remote-auth-oidc-button");
    expect(ssoBtn).toHaveTextContent("Se connecter avec OVPT SSO");
    await user.click(ssoBtn);
    expect(onNavigateUrl).toHaveBeenCalledWith(
      `/api/v1/auth/oidc/login?return_to=${encodeURIComponent("/workflows/wf-9?tab=runs")}`,
    );
  });

  it("UNLEASH-UX-33 : RemoteAuthGate en mode persistent_confined_ui affiche Rouvrir mon espace dans AI-Guard et n’émet jamais de lien mort", () => {
    const ws = makePersistentWorkspace();
    const { rerender, container } = render(
      <RemoteAuthGate
        authStatus={makeAuthStatus({
          auth_mode: "persistent_confined_ui",
          authenticated: false,
          persistent_workspace: ws,
        })}
        theme="light"
        onSubmitLogin={vi.fn()}
        onAuthenticated={vi.fn()}
        onRetryStatus={vi.fn()}
      />,
    );

    const link = screen.getByTestId("remote-auth-workspace-return-link");
    expect(link).toHaveAttribute("href", "https://ai-guard.qa.k8s.home.arpa/workspaces");
    expect(link).toHaveTextContent("Rouvrir mon espace dans AI-Guard");
    expect(container.textContent.toLowerCase()).not.toContain("workspace");

    // URL non-HTTPS rejetée : aucun <a> mort rendu
    rerender(
      <RemoteAuthGate
        authStatus={makeAuthStatus({
          auth_mode: "persistent_confined_ui",
          authenticated: false,
          persistent_workspace: makePersistentWorkspace({ return_url: "javascript:alert(1)" }),
        })}
        theme="light"
        onSubmitLogin={vi.fn()}
        onAuthenticated={vi.fn()}
        onRetryStatus={vi.fn()}
      />,
    );
    expect(screen.queryByTestId("remote-auth-workspace-return-link")).not.toBeInTheDocument();
  });

  it("UNLEASH-UX-07 / 39 / 40 / 41 : TopBar (logo officiel, 0 h1, popover bouton accessible, Espace :, disabled expliqué) & PersistentWorkspaceBanner épuré", async () => {
    const user = userEvent.setup();
    const ws = makePersistentWorkspace();
    const oidcSession = makeAuthStatus({
      auth_mode: "oidc",
      authenticated: true,
      actor_label: "oidc:alice",
      display_name: "Alice Martin",
      read_only: true,
      data_workspace_scope: {
        workspace_id: null,
        slug: "ws-rh",
        label: "RH",
        allow_public_workspace_read: true,
        confined: false,
        authorized_workspaces: ["ws-rh", "public"],
      },
    });

    const { container } = render(
      <>
        <TopBar
          projects={[]}
          workspaces={[]}
          projectId={null}
          workspace={null}
          onSelect={vi.fn()}
          onCreate={vi.fn()}
          onCreateWorkspace={vi.fn()}
          onMenu={vi.fn()}
          navExpanded
          onPalette={vi.fn()}
          theme="light"
          onTheme={vi.fn()}
          status="connecté"
          statusClass="badge badge-success"
          diagnostics={null}
          projectsError={false}
          workspacesError={false}
          liveStatus=""
          remoteSession={oidcSession}
          activeDataWorkspace="ws-rh"
          onSelectDataWorkspace={vi.fn()}
        />
        <PersistentWorkspaceBanner
          workspace={ws}
          connected
          guardHealthStatus="healthy"
          modelsCatalogStatus="available"
        />
      </>,
    );

    // Logo officiel, zéro <h1> dans TopBar, zéro <details class="connection-popover">
    expect(container.querySelector("header h1")).toBeNull();
    expect(container.querySelector(".ovpt-brand-logo img")).toHaveAttribute(
      "alt",
      "OVPT · Unleash",
    );
    expect(container.querySelector("details.connection-popover")).toBeNull();

    // Franglais supprimé & terminologie UNLEASH-A02 / UNLEASH-B01 (Périmètre / Dossier Git dans le sélecteur hiérarchique)
    const topBar = screen.getByRole("banner");
    await user.click(within(topBar).getByTestId("shell-context-trigger"));
    expect(within(topBar).getByTestId("data-workspace-scope-badge")).toHaveTextContent(
      "Périmètre :",
    );
    expect(within(topBar).getByTestId("data-workspace-scope-select")).toHaveAttribute(
      "aria-label",
      "Périmètre actif",
    );

    // Explication des boutons disabled
    expect(screen.getByRole("button", { name: "Nouveau projet" })).toHaveAttribute(
      "title",
      expect.stringMatching(/lecture seule/i),
    );
    expect(screen.getByRole("button", { name: "Ajouter un dossier Git" })).toHaveAttribute(
      "title",
      expect.stringMatching(/lecture seule/i),
    );

    // Popover de connexion accessible par bouton (Escape + retour focus)
    const connTrigger = screen.getByTestId("connection-popover-trigger");
    expect(connTrigger).toHaveAttribute("aria-expanded", "false");
    await user.click(connTrigger);
    expect(connTrigger).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByTestId("connection-popover-panel")).toBeVisible();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(connTrigger).toHaveAttribute("aria-expanded", "false");
    expect(connTrigger).toHaveFocus();

    // PersistentWorkspaceBanner sans jargon GuardPort v1.1 ni model_profile_id en surface
    const banner = screen.getByTestId("persistent-workspace-banner");
    expect(banner).toHaveTextContent("Confiné par AI-Guard");
    expect(banner).toHaveTextContent("Modèles entreprise actifs");
    expect(banner).toHaveTextContent("Retour AI-Guard");
    expect(banner).not.toHaveTextContent("GuardPort v1.1");
    expect(banner).not.toHaveTextContent("astra-6.3-enterprise");
    expect(screen.getByTestId("persistent-workspace-guard-pill")).toHaveAttribute(
      "title",
      expect.stringContaining("GuardPort v1.1"),
    );
    expect(screen.getByTestId("persistent-workspace-c14-pill")).toHaveAttribute(
      "title",
      expect.stringContaining("astra-6.3-enterprise"),
    );
  });

  it("UNLEASH-UX-20 / 21 / 53 / 54 / 55 / 26 / 28 : accessibilité combobox, mode entreprise sans CLI, HumanUserChip sans details, ToastProvider permanent et diagnostics FR", async () => {
    const user = userEvent.setup();
    const openProviderWizard = vi.fn();
    const openProviderSettings = vi.fn();
    const enterpriseRuntime = makeRuntime({
      runtimeMode: "web",
      allowLocalApiKeys: false,
      hasAifmConfigured: true,
      persistentWorkspace: makePersistentWorkspace(),
      remoteSession: makeAuthStatus({
        auth_mode: "persistent_confined_ui",
        authenticated: true,
        actor_label: "aiguard:alice",
        display_name: "Alice Martin",
        enterprise_policy_locked: true,
        persistent_workspace: makePersistentWorkspace(),
      }),
      openProviderWizard,
      openProviderSettings,
    });

    const transport = new FixtureTransport({
      queries: {
        GetHealth: okQuery({ status: "healthy", mode: "ready", dead_letter_count: 0 }),
        InspectRecovery: okQuery({ items: [] }),
        ListProviderProfiles: okQuery({ profiles: [], next_after_profile_id: null }),
      },
    });

    function ToastTrigger() {
      const { notify } = useToast();
      return (
        <button
          type="button"
          onClick={() => {
            notify({ title: "Erreur critique", tone: "danger", durationMs: 0 });
          }}
        >
          Déclencher alerte
        </button>
      );
    }

    // 1. CommandPalette isolée (React Aria Modal masque le reste du DOM avec aria-hidden)
    const paletteRender = render(
      <RuntimeContext.Provider value={enterpriseRuntime}>
        <CommandPalette
          theme="light"
          selectSpace={vi.fn()}
          closePalette={vi.fn()}
          onCreate={vi.fn()}
          onAddProvider={openProviderWizard}
          onOpenEnterpriseModels={openProviderSettings}
        />
      </RuntimeContext.Provider>,
    );

    const combobox = screen.getByRole("combobox", { name: "Filtrer un espace ou une action" });
    expect(combobox).toHaveAttribute("aria-expanded", "true");
    expect(combobox).toHaveAttribute("aria-controls");
    expect(combobox).toHaveAttribute("aria-activedescendant");
    expect(screen.queryByText("Ajouter un fournisseur IA")).not.toBeInTheDocument();
    expect(screen.getByTestId("command-palette-enterprise-models")).toBeInTheDocument();
    await user.type(combobox, "parametres");
    expect(screen.getByRole("option", { name: "Paramètres" })).toBeInTheDocument();
    paletteRender.unmount();

    // 2. ToastProvider, GlobalHealthPill, HumanUserChip, HomeConnectionNotice et HomeDiagnosticsContents
    const { container } = render(
      <ToastProvider>
        <RuntimeContext.Provider value={enterpriseRuntime}>
          <ToastTrigger />
          <GlobalHealthPill
            transport={transport}
            connectionState="connected"
            enabled
            refreshSignal={0}
            sharedGuardHealth="healthy"
          />
          <HumanUserChip
            session={makeAuthStatus({
              auth_mode: "oidc",
              authenticated: true,
              actor_label: "oidc:1234",
              display_name: "Alice Martin",
            })}
          />
          <HomeConnectionNotice
            status="disconnected"
            mode={null}
            disconnectReason="service indisponible"
            transport={transport}
            refreshSignal={0}
            onRefresh={vi.fn()}
            onOpenActivity={vi.fn()}
          />
          <HomeDiagnosticsContents
            status="connected"
            transport={transport}
            refreshSignal={0}
            onRefresh={vi.fn()}
            projectId={null}
            project={null}
            projects={{ state: "ready", data: [] }}
            workspace={null}
            overview={{
              state: "ready",
              data: {
                mode: "ready",
                effectiveIsolationMode: null,
                projectsCount: 2,
                activeGoalsCount: 3,
                activeMissionsCount: 1,
                activeRunsCount: 4,
                activeSlots: 1,
                configuredLimit: 5,
                hardMaxLimit: 50,
                pendingTasks: [],
                alerts: [],
                guidedSetupDrafts: [],
                cost: null,
                costSummaryText: null,
              },
            }}
            initialReportAst={null}
            demo={null}
            agentTree={{
              agents: [],
              pool: {
                activeSlots: 1,
                configuredLimit: 5,
                hardMaxLimit: 50,
                controlReserve: null,
                queuedCount: null,
              },
              selectedAgentId: null,
              onSelectAgent: vi.fn(),
            }}
            timeline={{ totalEvents: 0, selectedEventId: null, onSelectEvent: vi.fn() }}
          />
        </RuntimeContext.Provider>
      </ToastProvider>,
    );

    // ToastProvider: region live montée en permanence même à 0 toast + role="alert" pour danger
    const toastViewport = screen.getByTestId("toast-viewport");
    expect(toastViewport).toHaveAttribute("aria-live", "polite");
    await user.click(screen.getByRole("button", { name: "Déclencher alerte" }));
    expect(within(toastViewport).getByRole("alert")).toHaveTextContent("Erreur critique");

    // GlobalHealthPill: zéro ReadGuardHealth dupliqué, zéro "profils à qualifier", pas de openProviderWizard
    expect(transport.queries("ReadGuardHealth")).toHaveLength(0);
    await user.click(screen.getByTestId("global-health-pill"));
    const popover = await screen.findByTestId("global-health-popover");
    expect(popover).toHaveTextContent("Modèles entreprise actifs");
    expect(popover).not.toHaveTextContent(/qualifier/i);
    await user.click(within(popover).getByRole("button", { name: "Consulter" }));
    expect(openProviderSettings).toHaveBeenCalledTimes(1);
    expect(openProviderWizard).not.toHaveBeenCalled();

    // HumanUserChip: bouton disclosure (0 <details class="ui-user-popover">), wording propre
    expect(container.querySelector("details.ui-user-popover")).toBeNull();
    const userChip = screen.getByTestId("remote-actor-badge");
    expect(userChip.tagName).toBe("BUTTON");
    expect(userChip).toHaveAttribute("aria-expanded", "false");
    await user.click(userChip);
    expect(userChip).toHaveAttribute("aria-expanded", "true");
    const userMenu = screen.getByTestId("human-user-menu");
    expect(userMenu).toHaveTextContent("Connexion unique SSO");
    expect(userMenu).toHaveTextContent("Session sécurisée protégée côté serveur.");
    expect(userMenu).not.toHaveTextContent("Cookie HttpOnly");
    expect(userMenu).not.toHaveTextContent("SSO OIDC");

    // HomeConnectionNotice: pas de "service local" en mode Web confiné
    const noticeText = screen.getAllByTestId("connected-home-summary")[0]?.textContent ?? "";
    expect(noticeText).not.toMatch(/service local|sur votre poste|daemon/i);

    // HomeDiagnosticsContents: Objectifs, Exécutions, Capacité globale (plus Goals/Runs/Pool global)
    const diagText = screen.getAllByTestId("connected-home-summary")[1]?.textContent ?? "";
    expect(diagText).toContain("Objectifs : 3");
    expect(diagText).toContain("Exécutions : 4");
    expect(diagText).toContain("Capacité globale : 1/5 (max 50)");
    expect(diagText).not.toContain("Pool global");
    expect(diagText).not.toContain("Goals :");
  });
});
