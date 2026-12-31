// SPDX-License-Identifier: Apache-2.0
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../App";
import { CommandPalette } from "../components/CommandPalette";
import { PersistentWorkspaceBanner } from "../components/PersistentWorkspaceBanner";
import { ShellNavigation } from "../components/ShellNavigation";
import { TopBar } from "../components/TopBar";
import { WorkflowRunPanel } from "../components/WorkflowRunPanel";
import { GlobalHealthPill } from "../components/ui/GlobalHealthPill";
import { ProjectContext } from "../ipc/projectContext";
import { RuntimeContext, type RuntimeContextValue } from "../ipc/runtimeContext";
import type { GuiQueryInput, QueryResponse } from "../ipc/types";
import { UI_PREFERENCES_CHANGED_EVENT } from "../ipc/uiPreferences";
import {
  formatReadableWorkspaceLabel,
  type PersistentWorkspaceStatus,
  type WebAuthStatus,
} from "../ipc/webBridge";
import { OverviewSpace } from "../spaces/OverviewSpace";
import { getSpaceDefinition } from "../spaces/registry";
import { FixtureTransport } from "../test/fixtureTransport";

const STREAM_ID = "00000000-0000-4000-8000-000000000001";
const PROJ_A = "00000000-0000-4000-8000-000000000101";
const PROJ_B = "00000000-0000-4000-8000-000000000102";
const RUN_A = "00000000-0000-4000-8000-000000000201";
const RUN_B = "00000000-0000-4000-8000-000000000202";
const DRAFT_A = "00000000-0000-4000-8000-000000000301";
const AUTH_GEN = "00000000-0000-4000-8000-000000000900";

function okQuery(result: unknown): QueryResponse {
  return {
    request_id: "00000000-0000-4000-8000-000000000099",
    watermark: { stream_id: STREAM_ID, sequence: 10 },
    result,
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function makePersistentWorkspace(
  overrides?: Partial<PersistentWorkspaceStatus>,
): PersistentWorkspaceStatus {
  return {
    workspace_id: "00420042-0042-0042-0042-004200420042",
    tenant_id: "22223333-4444-5555-6666-777788889999",
    label: "Atelier Confidentiel",
    return_url: "https://ai-guard.cloud.demo.ovpt.ai/workspaces?launch=unleash",
    guardport_mode: "required_fail_closed",
    c14_relay_configured: true,
    model_profile_id: "astra-6.3",
    allow_local_api_keys: false,
    data_workspace_id: "dw-1",
    data_workspace_slug: "direction-a",
    data_workspace_label: "Direction A",
    allow_public_workspace_read: false,
    ...overrides,
  };
}

function makeAuthStatus(overrides?: Partial<WebAuthStatus>): WebAuthStatus {
  return {
    auth_mode: "oidc",
    authenticated: true,
    actor_label: "user1-entrepriseA",
    display_name: "User 1 Entreprise A",
    csrf_token: "csrf-test-token",
    unauthenticated_remote_warning: false,
    remote_mode: true,
    secure_context_required_for_clipboard: false,
    capabilities: { secret_write_only: true, remote_oauth: false },
    ...overrides,
  };
}

function makeRuntime(overrides?: Partial<RuntimeContextValue>): RuntimeContextValue {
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

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  window.history.replaceState(null, "", "/");
  window.sessionStorage.clear();
  window.localStorage.clear();
});

describe("M313 Phase 1 — Shell / TopBar / PersistentWorkspaceBanner / Overview / Palette / Health", () => {
  it("R2-VIS-B-016: TopBar Airgap évite la troncature/débordement, fusionne Connexion distante dans Santé, padde le select périmètre et contraint le header mobile <= 64px", async () => {
    const shellCss = readFileSync(resolve(process.cwd(), "src/styles/shell.css"), "utf8");
    const appCss = readFileSync(resolve(process.cwd(), "src/styles/app.css"), "utf8");
    const airgapSession = makeAuthStatus({
      auth_mode: "oidc",
      remote_mode: true,
      data_workspace_scope: {
        workspace_id: null,
        slug: "direction-a",
        label: "Direction A",
        allow_public_workspace_read: true,
        confined: false,
        authorized_workspaces: ["direction-a", "direction-b"],
      },
    });
    const transport = new FixtureTransport({
      queries: {
        GetHealth: okQuery({ status: "healthy", mode: "ready", dead_letter_count: 0 }),
        ReadGuardHealth: okQuery({ guard_mode: "broker_only", health_status: "healthy" }),
        InspectRecovery: okQuery({ items: [] }),
        ListProviderProfiles: okQuery({ profiles: [], next_after_profile_id: null }),
      },
    });

    render(
      <RuntimeContext.Provider value={makeRuntime({ remoteSession: airgapSession })}>
        <TopBar
          projects={[
            {
              id: PROJ_A,
              name: "Projet Alpha",
              description: "",
              weight: 1,
              primaryRootPath: null,
              sources: [],
              repositories: [],
              revision: 1,
            },
          ]}
          workspaces={[]}
          projectId={PROJ_A}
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
          remoteSession={airgapSession}
          activeDataWorkspace="direction-a"
          onSelectDataWorkspace={vi.fn()}
          onLogout={vi.fn()}
          healthPill={
            <GlobalHealthPill
              transport={transport}
              connectionState="connected"
              enabled
              refreshSignal={0}
              connectionStatusSummary="Connexion distante · connecté"
            />
          }
        />
      </RuntimeContext.Provider>,
    );

    const header = screen.getByRole("banner");
    expect(header).toHaveAttribute("data-single-row-mobile", "true");

    // 1. Le select périmètre (regroupé dans le sélecteur de contexte hiérarchique UNLEASH-B01)
    //    utilise la classe .ovpt-select avec padding-inline-end: 2.25rem dans shell.css
    const ctxTrigger = within(header).getByTestId("shell-context-trigger");
    fireEvent.click(ctxTrigger);
    const scopeSelect = within(header).getByTestId("data-workspace-scope-select");
    expect(scopeSelect).toHaveClass("ovpt-select");
    expect(shellCss).toMatch(/\.ovpt-select[\s\S]*padding-inline-end:\s*2\.25rem;/);

    // 2. La mention "Connexion distante · connecté" est fusionnée dans la pilule Santé unique
    //    et aucun bouton connexion redondant ne consomme d'espace dans .shell-tools quand healthPill est actif.
    const healthPill = within(header).getByTestId("global-health-pill");
    expect(healthPill).toHaveAttribute(
      "title",
      expect.stringContaining("Connexion distante · connecté"),
    );
    expect(within(header).queryByTestId("connection-popover-trigger")).not.toBeInTheDocument();

    // 3. Règle CSS mobile <= 64px sur une rangée + non-enroulement des labels contextuels desktop
    //    + exclusion stricte de [data-single-row-mobile="true"] dans app.css (@media max-width: 560px)
    //    pour empêcher :has(.shell-context-v2):has(.remote-session-controls) de renvoyer .shell-tools en rangée 2.
    expect(shellCss).toMatch(
      /header\.top-header\.project-topbar\[data-single-row-mobile="true"\][\s\S]*max-height:\s*64px;/,
    );
    expect(shellCss).toMatch(
      /header\.top-header\.project-topbar\[data-single-row-mobile="true"\][\s\S]*>\s*\.shell-tools\s*\{[\s\S]*grid-column:\s*2;[\s\S]*grid-row:\s*1;[\s\S]*justify-self:\s*end;/,
    );
    expect(shellCss).toMatch(
      /header\.top-header\.project-topbar\[data-single-row-mobile="true"\][\s\S]*>\s*\.shell-tools\s*>\s*\[data-testid="theme-toggle"\]\s*\{[\s\S]*margin-inline-start:\s*0;/,
    );
    expect(shellCss).toMatch(
      /\.project-topbar \.shell-context-choice \.smart-field-label[\s\S]*white-space:\s*nowrap;/,
    );
    expect(appCss).toMatch(
      /@media \(max-width:\s*560px\)[\s\S]*header\.top-header\.project-topbar:not\(\[data-single-row-mobile="true"\]\):has\(\s*\.shell-context-v2\s*\):has\(\s*\.remote-session-controls\s*\)/,
    );
    expect(appCss).toMatch(
      /@media \(min-width:\s*641px\)[\s\S]*\.app-shell\[data-compact-nav="true"\][\s\S]*header\.top-header\.project-topbar:has\(\s*\.shell-context-v2\s*\):has\(\s*\.remote-session-controls\s*\)/,
    );
    await waitFor(() => {
      expect(transport.queries("GetHealth").length).toBeGreaterThanOrEqual(1);
    });
  });

  it("R2-V1-AUI-0963: basculer d’espace de données A -> B dans App met à jour slug ET libellé sans conserver le libellé précédent de A", async () => {
    const user = userEvent.setup();
    const authStatus = makeAuthStatus({
      auth_mode: "oidc",
      data_workspace_scope: {
        workspace_id: "ws-id-alpha",
        slug: "ws-alpha",
        label: "Direction Alpha",
        allow_public_workspace_read: false,
        confined: false,
        authorized_workspaces: ["ws-alpha", "ws-beta"],
      },
    });
    const fetchMock = vi.fn<typeof fetch>((input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith("/api/v1/auth/status")) {
        return Promise.resolve(jsonResponse(authStatus));
      }
      if (url.endsWith("/api/v1/query/GetDaemonStatus")) {
        return Promise.resolve(
          jsonResponse(okQuery({ mode: "ready", authority_generation: AUTH_GEN })),
        );
      }
      if (url.endsWith("/api/v1/query/InspectRecovery")) {
        return Promise.resolve(
          jsonResponse(
            okQuery({
              items: [
                {
                  action_id: "00000000-0000-4000-8000-000000000777",
                  project_id: PROJ_A,
                  scope_key: "connector:write",
                  state: "approval_required",
                  classification: "external_write",
                  payload_hash: "sha256:aaa",
                  reason: "Validation requise",
                  revision: 1,
                },
              ],
            }),
          ),
        );
      }
      if (url.endsWith("/api/v1/query/ReadGuardHealth")) {
        return Promise.resolve(
          jsonResponse(okQuery({ guard_mode: "broker_only", health_status: "healthy" })),
        );
      }
      if (url.endsWith("/api/v1/query/ReadPolicySummary")) {
        return Promise.resolve(
          jsonResponse(
            okQuery({
              effective_isolation_mode: "strict",
              active_suspensions_count: 0,
              active_revocations_count: 0,
            }),
          ),
        );
      }
      if (url.endsWith("/api/v1/events")) {
        return Promise.resolve(
          new Response(": keepalive\n\n", {
            status: 200,
            headers: { "Content-Type": "text/event-stream" },
          }),
        );
      }
      return Promise.resolve(jsonResponse(okQuery({ items: [], profiles: [] })));
    });
    vi.stubGlobal("fetch", fetchMock);

    window.history.replaceState(null, "", "/settings/security/guard");
    render(<App />);

    const ctxTriggerScope = await screen.findByTestId("shell-context-trigger");
    await waitFor(() => {
      expect(ctxTriggerScope).toHaveTextContent("Direction Alpha");
    });
    await user.click(ctxTriggerScope);
    const scopeSelect = await screen.findByTestId<HTMLSelectElement>("data-workspace-scope-select");
    // L'option ws-beta doit afficher le libellé lisible ("Beta") et non le slug brut ("ws-beta")
    const betaOption = within(scopeSelect).getByRole("option", { name: "Beta" });
    expect(betaOption).toHaveAttribute("value", "ws-beta");
    expect(formatReadableWorkspaceLabel(null, "ws-beta")).toBe("Beta");

    // Avant bascule, GuardSettings affiche "Direction Alpha"
    const badgeBefore = await screen.findByTestId("guard-approval-workspace-badge");
    expect(badgeBefore).toHaveTextContent("Direction Alpha");

    // Basculer vers ws-beta -> le badge dans GuardSettings DOIT refléter "Beta" et JAMAIS conserver "Direction Alpha"
    await user.selectOptions(scopeSelect, "ws-beta");
    await waitFor(() => {
      const badgeAfter = screen.getByTestId("guard-approval-workspace-badge");
      expect(badgeAfter).toHaveTextContent("Beta");
      expect(badgeAfter).not.toHaveTextContent("Direction Alpha");
    });
  });

  it("R2-V1-AUI-1162: OverviewSpace purge resumeDraftTarget au changement de projectId et remonte AutomationsSpace avec key par projet", async () => {
    const user = userEvent.setup();
    const transport = new FixtureTransport({
      queries: {
        ListProjects: okQuery([
          { project_id: PROJ_A, name: "Projet Alpha", revision: 1 },
          { project_id: PROJ_B, name: "Projet Beta", revision: 1 },
        ]),
        GetOverview: okQuery({
          projects_count: 2,
          active_goals_count: 0,
          active_missions_count: 0,
          active_runs_count: 0,
          guided_setup_drafts: [
            {
              draft_id: DRAFT_A,
              name: "Brouillon Projet Alpha",
              project_id: PROJ_A,
              template_version_id: "tpl.csv@1",
              state: "draft",
              revision: 2,
            },
          ],
          pending_tasks: [],
        }),
        ListGuidedTemplates: okQuery([
          { template_id: "template.reconcile-csv", version: 1, mode: "forbidden", status: "ready" },
        ]),
        ListProviderProfiles: okQuery({ profiles: [], next_after_profile_id: null }),
        GetDaemonStatus: okQuery({ mode: "ready" }),
        ListAlerts: okQuery({ items: [], next_cursor: null }),
        InspectRecovery: okQuery({ items: [] }),
        ListGoals: okQuery({ items: [] }),
        ListMissions: okQuery({ items: [] }),
        ListRuns: okQuery({ items: [] }),
        ListAgents: okQuery({ items: [] }),
        GetActivitySnapshot: okQuery({ recent_events: [] }),
      },
    });

    const { rerender } = render(
      <ProjectContext.Provider
        value={{ projectId: PROJ_A, setProjectId: vi.fn(), workspace: null }}
      >
        <OverviewSpace transport={transport} onNavigateSpace={vi.fn()} />
      </ProjectContext.Provider>,
    );

    await user.click(await screen.findByRole("button", { name: "Reprendre" }));
    await waitFor(() => {
      expect(new URLSearchParams(window.location.search).get("guidedDraft")).toBe(DRAFT_A);
    });
    const nameInputA = await screen.findByLabelText(/Nom du brouillon/i);
    await waitFor(() => {
      expect(nameInputA).toHaveValue("Brouillon Projet Alpha");
    });

    // Bascule vers Projet B : resumeDraftTarget doit être purgé et ne jamais réapparaître dans AutomationsSpace pour Projet B
    rerender(
      <ProjectContext.Provider
        value={{ projectId: PROJ_B, setProjectId: vi.fn(), workspace: null }}
      >
        <OverviewSpace transport={transport} onNavigateSpace={vi.fn()} />
      </ProjectContext.Provider>,
    );

    await waitFor(() => {
      expect(new URLSearchParams(window.location.search).get("guidedDraft")).toBeNull();
      expect(screen.getByLabelText(/Nom du brouillon/i)).toHaveValue("");
    });
  });

  it("R2-V1-AUI-3102: OverviewSpace vérifie la qualification du profil exact désigné par enterpriseModelLabel avant de l’annoncer vérifié", async () => {
    const transport = new FixtureTransport({
      queries: {
        ListProjects: okQuery([]),
        GetOverview: okQuery({
          projects_count: 0,
          active_goals_count: 0,
          active_missions_count: 0,
          active_runs_count: 0,
          guided_setup_drafts: [],
          pending_tasks: [],
        }),
        ListProviderProfiles: okQuery({
          profiles: [
            {
              profile_id: "prof-other-local",
              profile_version: 1,
              profile_version_ref: "prof-other-local@1",
              model: "mistral-local-7b",
              provider_kind: "ollama",
              qualification: "qualified",
              subject_status: "active",
            },
            {
              profile_id: "astra-6.3",
              profile_version: 1,
              profile_version_ref: "astra-6.3@1",
              model: "astra-6.3",
              provider_kind: "aifm_relay",
              qualification: "required",
              subject_status: "active",
            },
          ],
          next_after_profile_id: null,
        }),
        GetProviderProfile: okQuery({
          profile_id: "astra-6.3",
          profile_version: 1,
          qualification: "required",
          subject_status: "active",
          observations: [],
        }),
        GetDaemonStatus: okQuery({ mode: "ready" }),
        ListAlerts: okQuery({ items: [] }),
        InspectRecovery: okQuery({ items: [] }),
      },
    });

    render(
      <RuntimeContext.Provider
        value={makeRuntime({
          allowLocalApiKeys: false,
          hasAifmConfigured: true,
          persistentWorkspace: makePersistentWorkspace({ model_profile_id: "astra-6.3" }),
        })}
      >
        <OverviewSpace transport={transport} onNavigateSpace={vi.fn()} />
      </RuntimeContext.Provider>,
    );

    const quickstart = await screen.findByRole("region", { name: "Démarrer en 3 étapes" });
    await waitFor(() => {
      // Un autre profil (mistral-local-7b) est qualifié, mais astra-6.3 ne l'est PAS :
      // l'accueil ne doit JAMAIS annoncer "Modèle gouverné vérifié : astra-6.3."
      expect(quickstart.textContent).not.toContain("Modèle gouverné vérifié : astra-6.3");
    });
  });

  it("R2-VIS-B-017: PersistentWorkspaceBanner unifie la machine d’état sécurité/modèles (jamais indisponible + vert positif, jamais actif sur null/fallback_local, zéro C14)", () => {
    const ws = makePersistentWorkspace({ c14_relay_configured: true });

    // Cas 1 : GuardPort indisponible -> un seul état honnête, zéro badge vert positif simultané
    const { rerender } = render(
      <PersistentWorkspaceBanner
        workspace={ws}
        connected
        guardHealthStatus="unavailable"
        modelsCatalogStatus="available"
      />,
    );
    const banner = screen.getByTestId("persistent-workspace-banner");
    expect(banner.textContent).toMatch(/Confinement AI-Guard · indisponible/i);
    expect(banner.querySelectorAll(".persistent-workspace-pill-ok")).toHaveLength(0);
    expect(banner.textContent).not.toContain("C14");

    // Cas 2 : modelsCatalogStatus null/undefined -> ne doit JAMAIS afficher "Modèles entreprise actifs" en vert
    rerender(
      <PersistentWorkspaceBanner
        workspace={ws}
        connected
        guardHealthStatus="healthy"
        modelsCatalogStatus={null}
      />,
    );
    const c14PillNull = screen.getByTestId("persistent-workspace-c14-pill");
    expect(c14PillNull.textContent).not.toContain("Modèles entreprise actifs");
    expect(c14PillNull).not.toHaveClass("persistent-workspace-pill-ok");

    // Cas 3 : repli local (fallback_local) -> jamais "Modèles entreprise actifs" en vert
    rerender(
      <PersistentWorkspaceBanner
        workspace={ws}
        connected
        guardHealthStatus="healthy"
        modelsCatalogStatus="fallback_local"
      />,
    );
    const c14PillFallback = screen.getByTestId("persistent-workspace-c14-pill");
    expect(c14PillFallback.textContent).not.toContain("Modèles entreprise actifs");
    expect(c14PillFallback.textContent).toMatch(/repli local/i);
    expect(c14PillFallback).not.toHaveClass("persistent-workspace-pill-ok");

    // Cas 4 : sans relais configuré -> zéro mention "C14" même dans l'infobulle
    rerender(
      <PersistentWorkspaceBanner
        workspace={makePersistentWorkspace({ c14_relay_configured: false })}
        connected
        guardHealthStatus="healthy"
        modelsCatalogStatus="empty"
      />,
    );
    const c14PillUnconfigured = screen.getByTestId("persistent-workspace-c14-pill");
    expect(c14PillUnconfigured.getAttribute("title") ?? "").not.toMatch(/\bC14\b/);
    expect(c14PillUnconfigured.textContent).not.toMatch(/\bC14\b/);
  });

  it("R2-VIS-B-021: unifie la navigation Cloud/Airgap (Chat, Compétences, Dossier, Workflows, Activité), retire Compétences & rôles, ajoute profil/Déconnexion au tiroir mobile, affiche 0 / 5 actives et masque filtres/Ouvrir par identifiant à 0 run", async () => {
    // 1. registry.ts ne porte plus le sous-titre redondant "Compétences & rôles"
    expect(getSpaceDefinition("skills").navSubtitle).toBeUndefined();

    // 2. ShellNavigation unifiée pour Cloud (enterpriseMode) et Airgap (unifiedNav) + tiroir mobile avec logo, profil et Déconnexion
    const onLogout = vi.fn();
    const airgapSession = makeAuthStatus({
      auth_mode: "oidc",
      display_name: "Alice Martin",
    });
    const { rerender } = render(
      <ShellNavigation
        active="chat"
        narrow={false}
        expanded
        enterpriseMode
        onSelect={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    const primaryCloud = screen.getByTestId("nav-primary-section");
    expect(
      within(primaryCloud)
        .getAllByRole("tab")
        .map((el) => el.textContent.trim()),
    ).toEqual(["Chat", "Vue d'ensemble", "Compétences", "Dossier", "Workflows", "Activité"]);

    rerender(
      <ShellNavigation
        active="chat"
        narrow
        expanded
        unifiedNav
        theme="light"
        remoteSession={airgapSession}
        onLogout={onLogout}
        onSelect={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    const primaryAirgap = screen.getByTestId("nav-primary-section");
    expect(
      within(primaryAirgap)
        .getAllByRole("tab")
        .map((el) => el.textContent.trim()),
    ).toEqual(["Chat", "Vue d'ensemble", "Compétences", "Dossier", "Workflows", "Activité"]);
    expect(screen.getByTestId("mobile-drawer-brand")).toBeInTheDocument();
    expect(screen.getByTestId("mobile-drawer-account")).toHaveTextContent("Alice Martin");
    expect(screen.getByTestId("mobile-drawer-logout")).toBeInTheDocument();

    cleanup();

    // 3. OverviewSpace à 0 activité / 0 slot actif : affiche "0 / 5 actives" et un état vide propre au lieu d'un graphe gradué 0..4
    const emptyTransport = new FixtureTransport({
      queries: {
        ListProjects: okQuery([]),
        GetOverview: okQuery({
          projects_count: 0,
          active_goals_count: 0,
          active_missions_count: 0,
          active_runs_count: 0,
          active_slots: 0,
          configured_limit: 5,
          hard_max_limit: 50,
          guided_setup_drafts: [],
          pending_tasks: [],
        }),
        ListProviderProfiles: okQuery({ profiles: [], next_after_profile_id: null }),
        GetDaemonStatus: okQuery({
          mode: "ready",
          active_slots: 0,
          configured_limit: 5,
          hard_max_limit: 50,
        }),
        ListAlerts: okQuery({ items: [] }),
        InspectRecovery: okQuery({ items: [] }),
      },
    });
    render(<OverviewSpace transport={emptyTransport} onNavigateSpace={vi.fn()} />);
    const capacityCard = await screen.findByTestId("overview-capacity-card");
    expect(capacityCard).toHaveTextContent("0 / 5 actives");
    expect(capacityCard).not.toHaveTextContent("5 sur 50");
    expect(screen.getByTestId("overview-activity-empty")).toBeInTheDocument();
    expect(screen.queryByTestId("overview-activity-chart")).toBeNull();

    cleanup();

    // 4. WorkflowRunPanel à 0 exécution : masque la barre de filtres et l'accordéon dev « Ouvrir par identifiant »
    const emptyRunsTransport = new FixtureTransport({
      queries: {
        ListRuns: okQuery({
          project_id: PROJ_A,
          coverage: { status: "complete" },
          items: [],
          next_cursor: null,
        }),
        ListWorkflows: okQuery({ items: [] }),
        ListMissions: okQuery({ items: [] }),
      },
    });
    render(
      <ProjectContext.Provider
        value={{ projectId: PROJ_A, setProjectId: vi.fn(), workspace: null }}
      >
        <WorkflowRunPanel transport={emptyRunsTransport} />
      </ProjectContext.Provider>,
    );
    expect(await screen.findByText("Aucune exécution sur cette page.")).toBeVisible();
    expect(screen.queryByTestId("workflow-run-filters")).toBeNull();
    expect(screen.queryByTestId("workflow-run-open-by-id")).toBeNull();
    expect(screen.queryByText("Ouvrir par identifiant")).toBeNull();
  });

  it("R2-V1-AUI-0861: TopBar et PersistentWorkspaceBanner ne dupliquent pas « Confiné par AI-Guard » en mode confiné sur grand écran", () => {
    const ws = makePersistentWorkspace();
    const confinedSession = makeAuthStatus({
      auth_mode: "persistent_confined_ui",
      authenticated: true,
      actor_label: "aiguard:alice",
      display_name: "Alice Martin",
      enterprise_policy_locked: true,
      persistent_workspace: ws,
    });

    const { container } = render(
      <RuntimeContext.Provider
        value={makeRuntime({
          remoteSession: confinedSession,
          persistentWorkspace: ws,
          allowLocalApiKeys: false,
        })}
      >
        <TopBar
          projects={[]}
          workspaces={[]}
          projectId={null}
          workspace={null}
          onSelect={vi.fn()}
          onCreate={vi.fn()}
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
          remoteSession={confinedSession}
        />
        <PersistentWorkspaceBanner
          workspace={ws}
          connected
          guardHealthStatus="healthy"
          modelsCatalogStatus="available"
        />
      </RuntimeContext.Provider>,
    );

    const occurrences = container.textContent.match(/Confiné par AI-Guard/g) ?? [];
    expect(occurrences).toHaveLength(1);
    expect(within(screen.getByRole("banner")).queryByText("Confiné par AI-Guard")).toBeNull();
  });

  it("R2-V1-AUI-3103: la coche « Première action » reste fausse avec une exécution préparée ou une conversation vide et ne passe à vrai que sur action réelle", async () => {
    const transportNotReallyDone = new FixtureTransport({
      queries: {
        ListProjects: okQuery([{ project_id: PROJ_A, name: "Atlas", revision: 1 }]),
        GetOverview: okQuery({
          projects_count: 1,
          active_goals_count: 0,
          active_missions_count: 0,
          active_runs_count: 0,
          guided_setup_drafts: [],
          pending_tasks: [],
        }),
        ListProviderProfiles: okQuery({ profiles: [], next_after_profile_id: null }),
        GetDaemonStatus: okQuery({ mode: "ready" }),
        ListAlerts: okQuery({ items: [] }),
        InspectRecovery: okQuery({ items: [] }),
        // Une exécution seulement "prepared" (non terminée) + une conversation vide (0 message) :
        // NE DOIVENT PAS cocher "Première action" !
        ListRuns: okQuery({
          items: [{ run_id: RUN_A, workflow_version_id: "wf.demo", state: "prepared" }],
          next_cursor: null,
        }),
        ListConversations: okQuery({
          items: [{ conversation_id: "conv-empty", title: "Vide", message_count: 0 }],
          next_cursor: null,
        }),
      },
    });

    const firstRender = render(
      <ProjectContext.Provider
        value={{ projectId: PROJ_A, setProjectId: vi.fn(), workspace: null }}
      >
        <OverviewSpace transport={transportNotReallyDone} onNavigateSpace={vi.fn()} />
      </ProjectContext.Provider>,
    );

    const qs1 = await screen.findByRole("region", { name: "Démarrer en 3 étapes" });
    await waitFor(() => {
      expect(transportNotReallyDone.queries("ListRuns").length).toBeGreaterThanOrEqual(1);
      expect(transportNotReallyDone.queries("ListConversations").length).toBeGreaterThanOrEqual(1);
    });
    expect(qs1.querySelectorAll("li.overview-quickstart-step")[2]).toHaveAttribute(
      "data-done",
      "false",
    );
    firstRender.unmount();

    // Avec une exécution réellement terminée (succeeded), Première action passe à true
    const transportSucceeded = new FixtureTransport({
      queries: {
        ListProjects: okQuery([{ project_id: PROJ_A, name: "Atlas", revision: 1 }]),
        GetOverview: okQuery({
          projects_count: 1,
          active_goals_count: 0,
          active_missions_count: 0,
          active_runs_count: 0,
          guided_setup_drafts: [],
          pending_tasks: [],
        }),
        ListProviderProfiles: okQuery({ profiles: [], next_after_profile_id: null }),
        GetDaemonStatus: okQuery({ mode: "ready" }),
        ListAlerts: okQuery({ items: [] }),
        InspectRecovery: okQuery({ items: [] }),
        ListRuns: okQuery({
          items: [{ run_id: RUN_A, workflow_version_id: "wf.demo", state: "succeeded" }],
          next_cursor: null,
        }),
        ListConversations: okQuery({ items: [], next_cursor: null }),
      },
    });

    render(
      <ProjectContext.Provider
        value={{ projectId: PROJ_A, setProjectId: vi.fn(), workspace: null }}
      >
        <OverviewSpace transport={transportSucceeded} onNavigateSpace={vi.fn()} />
      </ProjectContext.Provider>,
    );
    const qs2 = await screen.findByRole("region", { name: "Démarrer en 3 étapes" });
    await waitFor(() => {
      expect(qs2.querySelectorAll("li.overview-quickstart-step")[2]).toHaveAttribute(
        "data-done",
        "true",
      );
    });
  });

  it("R2-V1-AUI-0844: les sondes périodiques en mode read_only_recovery ne réévaluent pas la racine App", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let statusCalls = 0;
    let recoveryCalls = 0;
    const transport = new FixtureTransport({
      queries: {
        GetDaemonStatus: () => {
          statusCalls += 1;
          return okQuery({ mode: "read_only_recovery" });
        },
        InspectRecovery: () => {
          recoveryCalls += 1;
          return okQuery({
            restore_requests: [{ restore_id: "r-1", state: "handed_over" }],
            frozen_scopes: [],
          });
        },
      },
    });

    let appRenderCount = 0;
    render(
      <App
        transport={transport}
        onRootRender={() => {
          appRenderCount += 1;
        }}
      />,
    );

    await screen.findByTestId("read-only-recovery-card");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    const statusCallsBaseline = statusCalls;
    const recoveryCallsBaseline = recoveryCalls;
    const rendersBaseline = appRenderCount;

    // 2 cycles distincts de sondage en read_only_recovery : InspectRecovery est relancé dans la
    // bannière isolée à chaque cycle, mais App racine ne doit subir AUCUN re-rendu supplémentaire !
    await act(async () => {
      await vi.advanceTimersByTimeAsync(4000);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(6000);
    });

    expect(statusCalls).toBeGreaterThanOrEqual(statusCallsBaseline + 2);
    expect(recoveryCalls).toBeGreaterThanOrEqual(recoveryCallsBaseline + 2);
    expect(appRenderCount).toBe(rendersBaseline);
  });

  it("R2-V1-AUI-0958: App applique la taille d’interface depuis event.detail même lorsque localStorage reste bloqué sur une ancienne valeur", async () => {
    const transport = new FixtureTransport({
      queries: {
        GetDaemonStatus: okQuery({ mode: "ready" }),
        ListProjects: okQuery([]),
        ListWorkspaces: okQuery({ items: [] }),
        ListAgents: okQuery([]),
        GetOverview: okQuery({ mode: "ready", projects_count: 0 }),
      },
    });

    // Simuler un stockage local saturé : getItem retourne l'ancienne valeur "100", setItem échoue
    window.localStorage.setItem("unleash.gui.uiScale", "100");
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("QuotaExceededError");
    });

    render(<App transport={transport} />);
    await screen.findByRole("banner");
    expect(document.documentElement).toHaveAttribute("data-ui-scale", "100");

    // Émettre l'événement de préférence avec detail.scale = 200 alors que localStorage contient encore "100"
    act(() => {
      window.dispatchEvent(
        new CustomEvent(UI_PREFERENCES_CHANGED_EVENT, { detail: { scale: 200 } }),
      );
    });

    await waitFor(() => {
      expect(document.documentElement).toHaveAttribute("data-ui-scale", "200");
    });
  });

  it("R2-V1-AUI-1067: cliquer le compteur global « Exécutions non terminées » ouvre la liste en mode « Tous les projets » et affiche les exécutions du projet B", async () => {
    const user = userEvent.setup();
    const transport = new FixtureTransport({
      queries: {
        GetDaemonStatus: okQuery({
          mode: "ready",
          active_slots: 1,
          configured_limit: 5,
          hard_max_limit: 50,
        }),
        ListProjects: okQuery([
          { project_id: PROJ_A, name: "Projet Alpha", revision: 1 },
          { project_id: PROJ_B, name: "Projet Beta", revision: 1 },
        ]),
        ListWorkspaces: okQuery({ items: [] }),
        ListAgents: okQuery([]),
        GetOverview: okQuery({
          projects_count: 2,
          active_goals_count: 0,
          active_missions_count: 0,
          active_runs_count: 1,
          active_slots: 1,
          configured_limit: 5,
          hard_max_limit: 50,
          guided_setup_drafts: [],
          pending_tasks: [],
        }),
        ListProviderProfiles: okQuery({ profiles: [], next_after_profile_id: null }),
        ListAlerts: okQuery({ items: [] }),
        InspectRecovery: okQuery({ items: [] }),
        ListGoals: okQuery({ items: [] }),
        ListMissions: okQuery({ items: [] }),
        ListWorkflows: okQuery({ items: [] }),
        ListRuns: (req: GuiQueryInput) => {
          if (req.project_id === PROJ_B) {
            return okQuery({
              project_id: PROJ_B,
              coverage: { status: "complete" },
              items: [{ run_id: RUN_B, workflow_version_id: "wf.beta", state: "running" }],
              next_cursor: null,
            });
          }
          return okQuery({
            project_id: req.project_id,
            coverage: { status: "complete" },
            items: [],
            next_cursor: null,
          });
        },
      },
    });

    render(<App transport={transport} />);
    const runsCounterBtn = await screen.findByRole("button", {
      name: /Voir exécutions non terminées · 1/i,
    });
    await user.click(runsCounterBtn);

    // Projet A est sélectionné par défaut, mais le run actif appartient au Projet B :
    // WorkflowRunPanel doit activer le mode "Tous les projets" et afficher le run de Projet B !
    expect(await screen.findByText(/Tous les projets/i)).toBeVisible();
    expect(
      await screen.findByRole("button", { name: new RegExp(`Ouvrir .*${RUN_B.slice(-8)}`) }),
    ).toBeVisible();
  });

  it("R2-V1-AUI-1068: avec une liste de projets vide et des profils encore en chargement, OverviewSpace garde modelVerificationUnknown vrai sans inviter à configurer", async () => {
    const neverResolving = new Promise<QueryResponse>(() => {});
    const transport = new FixtureTransport({
      queries: {
        ListProjects: okQuery([]),
        GetOverview: okQuery({
          projects_count: 0,
          active_goals_count: 0,
          active_missions_count: 0,
          active_runs_count: 0,
          guided_setup_drafts: [],
          pending_tasks: [],
        }),
        ListProviderProfiles: () => neverResolving,
        GetDaemonStatus: okQuery({ mode: "ready" }),
        ListAlerts: okQuery({ items: [] }),
        InspectRecovery: okQuery({ items: [] }),
      },
    });

    render(<OverviewSpace transport={transport} onNavigateSpace={vi.fn()} />);
    const quickstart = await screen.findByRole("region", { name: "Démarrer en 3 étapes" });
    expect(quickstart.textContent).not.toContain("Ajoutez un modèle local ou cloud pour démarrer.");
    expect(quickstart.textContent).toMatch(/Vérification des modèles|non vérifiée/i);
  });

  it("R2-V1-AUI-1117: CommandPalette aligne son prédicat sur ProviderProfilesPanel pour un espace K8s géré sans politique verrouillée et substitue « Voir les modèles de l’organisation »", () => {
    const managedSession = makeAuthStatus({
      auth_mode: "oidc",
      k8s_managed_workspace: true,
      enterprise_policy_locked: false,
      workspace_dir: "/workspace/work",
    });

    render(
      <RuntimeContext.Provider
        value={makeRuntime({
          remoteSession: managedSession,
          allowLocalApiKeys: true,
          persistentWorkspace: null,
        })}
      >
        <CommandPalette
          theme="light"
          selectSpace={vi.fn()}
          closePalette={vi.fn()}
          onCreate={vi.fn()}
          onAddProvider={vi.fn()}
          onOpenEnterpriseModels={vi.fn()}
        />
      </RuntimeContext.Provider>,
    );

    expect(screen.queryByText("Ajouter un fournisseur IA")).toBeNull();
    const enterpriseAction = screen.getByTestId("command-palette-enterprise-models");
    expect(enterpriseAction).toHaveTextContent("Voir les modèles de l’organisation");
  });

  it("R2-V1-AUI-0875: GlobalHealthPill se rafraîchit immédiatement quand la sonde autonome d’App détecte un changement réel de santé", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let activeSlots = 0;
    let healthCalls = 0;
    let pendingApprovals = 0;

    const transport = new FixtureTransport({
      queries: {
        GetDaemonStatus: () =>
          okQuery({
            mode: "ready",
            active_slots: activeSlots,
            configured_limit: 5,
            hard_max_limit: 50,
          }),
        GetHealth: () => {
          healthCalls += 1;
          return okQuery({ status: "healthy", mode: "ready", dead_letter_count: 0 });
        },
        ReadGuardHealth: okQuery({ guard_mode: "broker_only", health_status: "healthy" }),
        InspectRecovery: () =>
          okQuery({
            items: pendingApprovals > 0 ? [{ action_id: "act-1", state: "approval_required" }] : [],
          }),
        ListProviderProfiles: okQuery({ profiles: [], next_after_profile_id: null }),
        ListProjects: okQuery([]),
        ListWorkspaces: okQuery({ items: [] }),
        ListAgents: okQuery([]),
        GetOverview: okQuery({ mode: "ready", projects_count: 0 }),
      },
    });

    render(<App transport={transport} />);
    await screen.findByTestId("global-health-pill");
    await waitFor(() => {
      expect(healthCalls).toBeGreaterThanOrEqual(1);
    });
    const baselineHealthCalls = healthCalls;

    // Simuler un changement réel détecté par la sonde autonome GetDaemonStatus (sans ouvrir ni attendre 15 s)
    activeSlots = 2;
    pendingApprovals = 1;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3500);
    });

    await waitFor(() => {
      expect(healthCalls).toBeGreaterThan(baselineHealthCalls);
      expect(screen.getByTestId("global-health-pill")).toHaveAttribute(
        "aria-label",
        expect.stringContaining("1 validation en attente"),
      );
    });
  });

  it("R2-V1-AUI-0876: GlobalHealthPill signale explicitement l’erreur/fraîcheur périmée si approvalsRead échoue après un ancien compteur positif", async () => {
    const user = userEvent.setup();
    let failApprovals = false;
    const transport = new FixtureTransport({
      queries: {
        GetHealth: okQuery({ status: "healthy", mode: "ready", dead_letter_count: 0 }),
        ReadGuardHealth: okQuery({ guard_mode: "broker_only", health_status: "healthy" }),
        InspectRecovery: () => {
          if (failApprovals) {
            return Promise.reject(new Error("recovery unavailable"));
          }
          return okQuery({
            items: [
              { action_id: "a1", state: "approval_required" },
              { action_id: "a2", state: "approval_required" },
            ],
          });
        },
        ListProviderProfiles: okQuery({ profiles: [], next_after_profile_id: null }),
      },
    });

    render(
      <RuntimeContext.Provider value={makeRuntime()}>
        <GlobalHealthPill
          transport={transport}
          connectionState="connected"
          enabled
          refreshSignal={0}
        />
      </RuntimeContext.Provider>,
    );

    await user.click(screen.getByTestId("global-health-pill"));
    const guardRow = await screen.findByTestId("global-health-status-guard");
    await waitFor(() => {
      expect(guardRow).toHaveTextContent("2 validations en attente");
    });

    // Maintenant InspectRecovery échoue sur actualisation :
    // GlobalHealthPill NE DOIT PAS conserver silencieusement "2 validations en attente" comme frais !
    failApprovals = true;
    await user.click(screen.getByTestId("global-health-refresh"));

    await waitFor(() => {
      expect(guardRow).toHaveTextContent(/Approbations indisponibles/i);
      expect(screen.getByTestId("global-health-freshness")).toHaveTextContent(/erreur|périmée/i);
    });
  });
});
