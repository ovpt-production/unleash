// SPDX-License-Identifier: Apache-2.0

import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Suspense, useState } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../App";
import { CommandPalette } from "../components/CommandPalette";
import { HomeConnectionNotice } from "../components/HomeConnectionNotice";
import { PersistentWorkspaceBanner } from "../components/PersistentWorkspaceBanner";
import { RemoteAuthGate, SSO_SILENT_TRIED_STORAGE_KEY } from "../components/RemoteAuthGate";
import { ShellNavigation } from "../components/ShellNavigation";
import { SpaceErrorBoundary } from "../components/SpaceErrorBoundary";
import { TopBar } from "../components/TopBar";
import { CopyIdButton } from "../components/ui/CopyIdButton";
import { GlobalHealthPill } from "../components/ui/GlobalHealthPill";
import { ToastProvider, useToast } from "../components/ui/ToastProvider";
import {
  M0_MISSION_SUMMARY,
  M0_SAMPLE_MARKDOWN_REPORT,
  buildInitialReportAst,
} from "../data/m0Fixtures";
import { parseUnleashRoute, routeToNavigationTarget } from "../ipc/router";
import { RuntimeContext, type RuntimeContextValue } from "../ipc/runtimeContext";
import { createTauriTransportAdapter } from "../ipc/tauriBridge";
import type {
  CommandReceipt,
  MarkdownBlockNode,
  MarkdownInlineNode,
  StreamSubscription,
  TransportAdapter,
} from "../ipc/types";
import type { PersistentWorkspaceStatus, WebAuthStatus } from "../ipc/webBridge";
import { createRetryableLazy } from "../spaces/lazySpaces";
import {
  CommandFeedbackBox,
  ParityOperationDrawer,
  ProjectDirectoryProvider,
  useProjectDirectory,
  useSpaceCommand,
} from "../spaces/shared";
import { FixtureTransport } from "../test/fixtureTransport";

const STREAM_ID = "00000000-0000-4000-8000-000000000309";
const PROJECT_A = "11111111-1111-4111-8111-111111111111";
const PROJECT_B = "22222222-2222-4222-8222-222222222222";
const WORKSPACE_A = "33333333-3333-4333-8333-333333333333";
const TARGET_A = "44444444-4444-4444-8444-444444444444";
const REPORT_A = "55555555-5555-4555-8555-555555555555";
const MISSION_A = "66666666-6666-4666-8666-666666666666";
const RUN_A = "77777777-7777-4777-8777-777777777777";
const WORKFLOW_A = "88888888-8888-4888-8888-888888888888";

const rendererRoot = process.cwd();
const repoRoot = resolve(rendererRoot, "..", "..");

function okQuery(result: unknown) {
  return {
    request_id: "00000000-0000-4000-8000-000000000901",
    watermark: { stream_id: STREAM_ID, sequence: 1 },
    result,
  };
}

function okReceipt(
  commandId: string,
  aggregateId: string,
  state: CommandReceipt["state"] = "completed",
  revision = 2,
): CommandReceipt {
  return {
    receipt_id: "00000000-0000-4000-8000-000000000999",
    command_id: commandId,
    accepted_at: "2026-12-27T20:00:00Z",
    aggregate_id: aggregateId,
    new_revision: revision,
    operation_id: null,
    state,
    event_cursor: { stream_id: STREAM_ID, sequence: revision },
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
    workspace_id: "00420042-0042-4000-8000-000000000309",
    tenant_id: "22223333-4444-4000-8000-777788889999",
    label: "Atelier Alpha",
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

function resetBrowserState(): void {
  window.history.replaceState(null, "", "/");
  window.sessionStorage.clear();
  window.localStorage.clear();
  document.head.querySelector('meta[name="unleash-base-path"]')?.remove();
}

function flattenInlineText(nodes: readonly MarkdownInlineNode[]): string {
  return nodes
    .map((node) => {
      switch (node.kind) {
        case "text":
        case "code":
          return node.text;
        case "strong":
        case "emphasis":
        case "strikethrough":
        case "link":
          return flattenInlineText(node.children);
        case "soft_break":
        case "hard_break":
          return " ";
      }
    })
    .join("");
}

function flattenBlockText(blocks: readonly MarkdownBlockNode[]): string {
  return blocks
    .map((block) => {
      switch (block.kind) {
        case "heading":
        case "paragraph":
          return flattenInlineText(block.children);
        case "blockquote":
          return flattenBlockText(block.children);
        case "list":
          return block.items.map((item) => flattenBlockText(item)).join("\n");
        case "code_block":
          return block.code;
        case "table":
          return [
            ...block.headers.map(flattenInlineText),
            ...block.rows.flatMap((row) => row.map(flattenInlineText)),
          ].join(" ");
        case "thematic_break":
          return "";
      }
    })
    .join(" ");
}

describe("M309 v2 Shard B — Core Shell, Routing, TopBar, Auth, Palette, Health, shared.tsx", () => {
  beforeEach(() => {
    resetBrowserState();
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
    resetBrowserState();
  });

  it("AUI-3392 / AUI-3393 / AUI-3633 : routage détail au montage et popstate, sous-vues workflows et alias /studio", async () => {
    // AUI-3633 : l'alias /studio marque wasLegacy pour remplacement canonique vers /skills
    const studioParsed = parseUnleashRoute({
      pathname: "/studio/skill-alpha",
      search: "?demo=1",
      hash: "",
    });
    expect(studioParsed.destination).toBe("skills");
    expect(studioParsed.itemId).toBe("skill-alpha");
    expect(studioParsed.wasLegacy).toBe(true);
    expect(studioParsed.canonicalPath).toBe("/skills/skill-alpha");

    // AUI-3392 : conversion chemin -> NavigationTarget pour les 5 types de détail
    const runTarget = routeToNavigationTarget(
      parseUnleashRoute({
        pathname: `/workflows/runs/${RUN_A}`,
        search: `?project=${PROJECT_A}`,
        hash: "",
      }),
      { fallbackProjectId: null, nonce: 1 },
    );
    expect(runTarget).toEqual({
      target: { kind: "run", id: RUN_A, projectId: PROJECT_A, nonce: 1 },
      fromRouteWithoutProject: false,
    });

    const wfTarget = routeToNavigationTarget(
      parseUnleashRoute({
        pathname: `/workflows/${WORKFLOW_A}`,
        search: "?workflowVersion=v2",
        hash: "",
      }),
      { fallbackProjectId: PROJECT_A, nonce: 2 },
    );
    expect(wfTarget).toEqual({
      target: {
        kind: "workflow",
        id: WORKFLOW_A,
        projectId: PROJECT_A,
        workflowVersionId: "v2",
        nonce: 2,
      },
      fromRouteWithoutProject: true,
    });

    const reportTarget = routeToNavigationTarget(
      parseUnleashRoute({ pathname: `/reports/${REPORT_A}`, search: "", hash: "" }),
      { fallbackProjectId: PROJECT_A, nonce: 3 },
    );
    expect(reportTarget?.target).toMatchObject({
      kind: "report",
      id: REPORT_A,
      projectId: PROJECT_A,
    });

    const missionTarget = routeToNavigationTarget(
      parseUnleashRoute({ pathname: `/conversations/${MISSION_A}`, search: "", hash: "" }),
      { fallbackProjectId: PROJECT_A, nonce: 4 },
    );
    expect(missionTarget?.target).toMatchObject({
      kind: "mission",
      id: MISSION_A,
      projectId: PROJECT_A,
    });

    const wsTarget = routeToNavigationTarget(
      parseUnleashRoute({ pathname: `/workspaces/${WORKSPACE_A}`, search: "", hash: "" }),
      { fallbackProjectId: PROJECT_A, nonce: 5 },
    );
    expect(wsTarget?.target).toMatchObject({
      kind: "workspace",
      id: WORKSPACE_A,
      projectId: PROJECT_A,
    });

    // AUI-3393 + AUI-3392 : montage sur /workflows/new puis popstate vers /reports/:id et retour /workflows/new
    window.history.replaceState(null, "", "/workflows/new");
    const transport = new FixtureTransport({
      queries: {
        GetDaemonStatus: okQuery({ mode: "ready" }),
        GetOverview: okQuery({ mode: "ready", projects_count: 1 }),
        ListProjects: okQuery([{ project_id: PROJECT_A, name: "Atlas", revision: 1 }]),
        ListWorkspaces: okQuery({ items: [] }),
        ListWorkflows: okQuery({ items: [] }),
        ListRuns: okQuery({ items: [] }),
        ListReports: okQuery({
          items: [
            {
              report_id: REPORT_A,
              project_id: PROJECT_A,
              title: "Rapport Trimestriel",
              scope: "project",
              status: "complete",
              captured_at: "2026-12-27T10:00:00Z",
              revision: 1,
            },
          ],
        }),
        GetReportSnapshot: okQuery({
          report_id: REPORT_A,
          project_id: PROJECT_A,
          title: "Rapport Trimestriel",
          scope: "project",
          status: "complete",
          captured_at: "2026-12-27T10:00:00Z",
          sections: [],
          revision: 1,
        }),
        ListAgents: okQuery([]),
        ListProviderProfiles: okQuery({ profiles: [], next_after_profile_id: null }),
        ReadGuardHealth: okQuery({ guard_mode: "broker_only", health_status: "healthy" }),
        GetHealth: okQuery({ status: "healthy", mode: "ready", dead_letter_count: 0 }),
        InspectRecovery: okQuery({ items: [] }),
        SearchEvents: okQuery({ items: [], next_cursor: null }),
        GetActivitySnapshot: okQuery({
          stream_id: STREAM_ID,
          sequence: 1,
          active_runs: 0,
          active_terminals: 0,
          unknown_outcome_actions: 0,
          recent_events: [],
        }),
      },
      stream: { cursor: { stream_id: STREAM_ID, sequence: 1 } },
    });

    render(<App transport={transport} />);
    await waitFor(() => {
      expect(screen.getByRole("dialog")).toBeInTheDocument();
    });

    // Navigation popstate vers /reports/:id restaure la cible sans vider navigationTarget
    act(() => {
      window.history.pushState(null, "", `/reports/${REPORT_A}?project=${PROJECT_A}`);
      window.dispatchEvent(new PopStateEvent("popstate"));
    });
    expect(await screen.findByText(/Rapport Trimestriel/i)).toBeInTheDocument();

    // Alias /studio remplacé au montage par /skills
    cleanup();
    window.history.replaceState(null, "", "/studio");
    render(<App demoMode />);
    await waitFor(() => {
      expect(window.location.pathname).toBe("/skills");
    });
  });

  it("AUI-4516 : useSpaceCommand.inspectReceipt réconcilie outcome_unknown sur reçu courant définitif et conserve le verrou sur lignée historique ou échec", async () => {
    const user = userEvent.setup();
    const onAfterReceipt = vi.fn();
    const onNonSuccessReceipt = vi.fn();
    let mode: "historical" | "error" | "completed" | "rejected" = "historical";

    const transport = new FixtureTransport({
      commands: {
        ConnectAccount: () =>
          Promise.reject(Object.assign(new Error("Coupure réseau"), { code: "OutcomeUnknown" })),
      },
      queries: {
        GetCommandReceipt: ({ payload }) => {
          const cid = String(payload.command_id);
          if (mode === "error") {
            return Promise.reject(new Error("Serveur occupé"));
          }
          if (mode === "historical") {
            return okQuery({
              lineage_status: "historical",
              receipt: okReceipt(cid, TARGET_A, "completed", 4),
            });
          }
          return okQuery({
            lineage_status: "current",
            receipt: okReceipt(cid, TARGET_A, mode === "rejected" ? "rejected" : "completed", 5),
          });
        },
      },
    });

    function Harness() {
      const cmd = useSpaceCommand(transport, onAfterReceipt, undefined, onNonSuccessReceipt);
      const locked = cmd.state.kind === "outcome_unknown" || cmd.state.kind === "submitting";
      return (
        <div>
          <span data-testid="cmd-kind">{cmd.state.kind}</span>
          <button
            type="button"
            disabled={locked}
            data-testid="run-cmd"
            onClick={() => {
              void cmd.submit("ConnectAccount", {
                projectId: PROJECT_A,
                aggregateId: TARGET_A,
                expectedRevision: 1,
                payload: {},
              });
            }}
          >
            Lancer
          </button>
          <CommandFeedbackBox
            state={cmd.state}
            testId="cmd-feedback"
            onInspectReceipt={() => {
              void cmd.inspectReceipt();
            }}
          />
        </div>
      );
    }

    render(<Harness />);
    await user.click(screen.getByTestId("run-cmd"));
    expect(await screen.findByTestId("cmd-kind")).toHaveTextContent("outcome_unknown");
    expect(screen.getByTestId("run-cmd")).toBeDisabled();

    // 1. Reçu historique : reste verrouillé en outcome_unknown
    await user.click(screen.getByRole("button", { name: /Inspecter le reçu/i }));
    await waitFor(() => {
      expect(screen.getByText("Reçu relu")).toBeInTheDocument();
    });
    expect(screen.getByTestId("cmd-kind")).toHaveTextContent("outcome_unknown");
    expect(screen.getByTestId("run-cmd")).toBeDisabled();

    // 2. Échec d'inspection : reste verrouillé et affiche l'erreur
    mode = "error";
    await user.click(screen.getByRole("button", { name: /Inspecter le reçu/i }));
    expect(await screen.findByTestId("receipt-inspection-error")).toBeVisible();
    expect(screen.getByTestId("cmd-kind")).toHaveTextContent("outcome_unknown");

    // 3. Reçu courant terminé : passe en receipt, appelle onAfterReceipt, débloque sans réémettre
    mode = "completed";
    await user.click(screen.getByRole("button", { name: /Réessayer l’inspection du reçu/i }));
    await waitFor(() => {
      expect(screen.getByTestId("cmd-kind")).toHaveTextContent("receipt");
    });
    expect(screen.getByTestId("run-cmd")).toBeEnabled();
    expect(onAfterReceipt).toHaveBeenCalledTimes(1);
    expect(transport.commands("ConnectAccount")).toHaveLength(1);

    // 4. Reçu courant refusé : passe en receipt et appelle onNonSuccessReceipt
    mode = "rejected";
    await user.click(screen.getByTestId("run-cmd"));
    expect(await screen.findByTestId("cmd-kind")).toHaveTextContent("outcome_unknown");
    await user.click(screen.getByRole("button", { name: /Inspecter le reçu/i }));
    await waitFor(() => {
      expect(screen.getByTestId("cmd-kind")).toHaveTextContent("receipt");
    });
    expect(onNonSuccessReceipt).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("run-cmd")).toBeEnabled();
  });

  it("AUI-4517 : useSpaceCommand et CommandFeedbackBox permettent la reprise après stale_lineage avec relecture et gestion d'échec sans renvoi automatique", async () => {
    const user = userEvent.setup();
    let daemonRefreshOk = false;
    const transport = new FixtureTransport({
      commands: {
        PrepareIntegration: () =>
          Promise.reject(
            Object.assign(new Error("Génération d'autorité dépassée"), {
              code: "StaleFence",
              reason_code: "STALE_AUTHORITY_GENERATION",
            }),
          ),
      },
      queries: {
        GetDaemonStatus: () =>
          daemonRefreshOk
            ? Promise.resolve(okQuery({ mode: "ready" }))
            : Promise.reject(new Error("Service temporairement injoignable")),
      },
    });

    function StaleHarness() {
      const [resetKey, setResetKey] = useState(0);
      const cmd = useSpaceCommand(transport, undefined, undefined, undefined, { resetKey });
      const locked = cmd.state.kind === "stale_lineage" || cmd.state.kind === "submitting";
      return (
        <div>
          <span data-testid="stale-kind">{cmd.state.kind}</span>
          <button
            type="button"
            disabled={locked}
            data-testid="stale-submit"
            onClick={() => {
              void cmd.submit("PrepareIntegration", {
                projectId: PROJECT_A,
                aggregateId: TARGET_A,
                expectedRevision: 1,
                payload: {},
              });
            }}
          >
            Préparer
          </button>
          <button
            type="button"
            data-testid="bump-reset-key"
            onClick={() => {
              setResetKey((n) => n + 1);
            }}
          >
            Changer resetKey
          </button>
          <CommandFeedbackBox state={cmd.state} testId="stale-feedback" />
        </div>
      );
    }

    render(<StaleHarness />);
    await user.click(screen.getByTestId("stale-submit"));
    expect(await screen.findByTestId("stale-lineage-alert")).toBeVisible();
    expect(screen.getByTestId("stale-submit")).toBeDisabled();

    // 1. Échec d'actualisation : garde le verrou et affiche l'erreur
    await user.click(screen.getByTestId("stale-lineage-reset-button"));
    expect(await screen.findByTestId("stale-lineage-refresh-error")).toBeVisible();
    expect(screen.getByTestId("stale-kind")).toHaveTextContent("stale_lineage");
    expect(screen.getByTestId("stale-submit")).toBeDisabled();
    expect(transport.commands("PrepareIntegration")).toHaveLength(1);

    // 2. Succès d'actualisation : lève le verrou sans réémettre la commande obsolète
    daemonRefreshOk = true;
    await user.click(screen.getByTestId("stale-lineage-reset-button"));
    await waitFor(() => {
      expect(screen.getByTestId("stale-kind")).toHaveTextContent("idle");
    });
    expect(screen.getByTestId("stale-submit")).toBeEnabled();
    expect(transport.commands("PrepareIntegration")).toHaveLength(1);

    // 3. Changement de resetKey libère également stale_lineage
    await user.click(screen.getByTestId("stale-submit"));
    expect(await screen.findByTestId("stale-kind")).toHaveTextContent("stale_lineage");
    await user.click(screen.getByTestId("bump-reset-key"));
    expect(screen.getByTestId("stale-kind")).toHaveTextContent("idle");
  });

  it("AUI-3434 / AUI-3435 / AUI-3436 / AUI-3522 / AUI-3523 : RemoteAuthGate distingue vérification silencieuse et connexion manuelle, gère les erreurs SSO, le repli sans navigation et les retours préfixés", async () => {
    const user = userEvent.setup();
    const meta = document.createElement("meta");
    meta.setAttribute("name", "unleash-base-path");
    meta.setAttribute("content", "/unleash");
    document.head.appendChild(meta);

    // AUI-3434 + AUI-3522 + AUI-3436 : vérification silencieuse avec préfixe + requête + repli manuel
    window.history.replaceState(null, "", "/unleash?tab=1");
    const navigatedUrls: string[] = [];
    const { unmount } = render(
      <RemoteAuthGate
        authStatus={makeAuthStatus({ auth_mode: "oidc", authenticated: false })}
        theme="light"
        onToggleTheme={vi.fn()}
        onSubmitLogin={vi.fn()}
        onAuthenticated={vi.fn()}
        onRetryStatus={vi.fn()}
        onNavigateUrl={(url: string) => {
          navigatedUrls.push(url);
        }}
      />,
    );

    await waitFor(() => {
      expect(navigatedUrls).toHaveLength(1);
    });
    expect(navigatedUrls[0]).toContain("/unleash/api/v1/auth/oidc/login?");
    expect(navigatedUrls[0]).toContain("silent=1");
    expect(navigatedUrls[0]).toContain(`return_to=${encodeURIComponent("/unleash/?tab=1")}`);

    // Issue manuelle immédiate pendant l'attente + restauration sur pageshow sans 2e tentative auto
    expect(screen.getByTestId("remote-auth-oidc-manual-fallback")).toBeVisible();
    act(() => {
      window.dispatchEvent(new Event("pageshow"));
    });
    expect(await screen.findByTestId("remote-auth-sso-fallback-notice")).toBeVisible();
    const manualBtn = screen.getByTestId("remote-auth-oidc-button");
    expect(navigatedUrls).toHaveLength(1);

    // Clic manuel -> omet silent=1 et reste sous le préfixe /unleash (AUI-3434 / AUI-3523)
    await user.click(manualBtn);
    expect(navigatedUrls).toHaveLength(2);
    expect(navigatedUrls[1]).toContain("/unleash/api/v1/auth/oidc/login?");
    expect(navigatedUrls[1]).not.toContain("silent=1");
    unmount();

    // AUI-3435 : retour ?error= et ?auth_error= affiche une alerte générique et préserve le bouton manuel
    window.sessionStorage.removeItem(SSO_SILENT_TRIED_STORAGE_KEY);
    window.history.replaceState(null, "", "/unleash/?error=access_denied");
    const errNavUrls: string[] = [];
    const errRender = render(
      <RemoteAuthGate
        authStatus={makeAuthStatus({ auth_mode: "oidc", authenticated: false })}
        theme="light"
        onToggleTheme={vi.fn()}
        onSubmitLogin={vi.fn()}
        onAuthenticated={vi.fn()}
        onRetryStatus={vi.fn()}
        onNavigateUrl={(url: string) => {
          errNavUrls.push(url);
        }}
      />,
    );
    expect(screen.getByTestId("remote-auth-error")).toBeVisible();
    expect(screen.getByTestId("remote-auth-oidc-button")).toBeVisible();
    expect(errNavUrls).toHaveLength(0);
    // Vérifie aussi que error= est nettoyé du return_to lors de la relance manuelle
    await user.click(screen.getByTestId("remote-auth-oidc-button"));
    expect(errNavUrls[0]).not.toContain("access_denied");
    errRender.unmount();

    window.sessionStorage.removeItem(SSO_SILENT_TRIED_STORAGE_KEY);
    window.history.replaceState(null, "", "/unleash/?auth_error=session_expired");
    render(
      <RemoteAuthGate
        authStatus={makeAuthStatus({ auth_mode: "oidc", authenticated: false })}
        theme="light"
        onToggleTheme={vi.fn()}
        onSubmitLogin={vi.fn()}
        onAuthenticated={vi.fn()}
        onRetryStatus={vi.fn()}
      />,
    );
    expect(screen.getByTestId("remote-auth-error")).toBeVisible();
    expect(screen.getByTestId("remote-auth-oidc-button")).toBeVisible();
  });

  it("AUI-3127 / AUI-4699 / AUI-4700 / AUI-4701 : démonstrateur typé pour connecteurs/ressources et rapport français cohérent avant et après actualisation Web", async () => {
    // AUI-3127 : réponses typées pour les vues connecteurs, ressources et secrets en mode démo
    const demoTransport = createTauriTransportAdapter({ demoMode: true });
    const accounts = await demoTransport.executeQuery("ListConnectorAccounts", {
      project_id: PROJECT_A,
      payload: {},
    });
    expect(accounts.result).toEqual({ accounts: [], next_cursor: null });
    const assignments = await demoTransport.executeQuery("ListAssignments", {
      project_id: PROJECT_A,
      payload: {},
    });
    expect(assignments.result).toEqual({ assignments: [], next_cursor: null });
    const resources = await demoTransport.executeQuery("BrowseResources", {
      project_id: PROJECT_A,
      payload: {},
    });
    expect(resources.result).toEqual({ resources: [], next_cursor: null });
    const secrets = await demoTransport.executeQuery("GetSecretReferenceStatus", {
      project_id: PROJECT_A,
      payload: {},
    });
    expect(secrets.result).toEqual({ references: [], next_cursor: null });

    // AUI-4699 / AUI-4700 / AUI-4701 : virgule décimale FR + faits identiques + pas de délimiteurs Markdown bruts
    expect(M0_MISSION_SUMMARY.cost.estimatedUsd).toContain("1,40 USD");
    expect(M0_SAMPLE_MARKDOWN_REPORT).toContain("1,40 USD");
    expect(M0_SAMPLE_MARKDOWN_REPORT).toContain("0,82 USD");
    expect(M0_SAMPLE_MARKDOWN_REPORT).toContain("0,61 USD");
    expect(M0_SAMPLE_MARKDOWN_REPORT).not.toMatch(/\d\.\d{2}\s*USD/);

    const initialAst = buildInitialReportAst();
    const refreshedAst = await demoTransport.renderMarkdownAst(M0_SAMPLE_MARKDOWN_REPORT);
    expect(refreshedAst.blocks).toHaveLength(initialAst.blocks.length);

    const initialList = initialAst.blocks.find((b) => b.kind === "list");
    const refreshedList = refreshedAst.blocks.find((b) => b.kind === "list");
    expect(initialList?.kind).toBe("list");
    expect(refreshedList?.kind).toBe("list");
    if (initialList?.kind === "list" && refreshedList?.kind === "list") {
      expect(initialList.items).toHaveLength(4);
      expect(refreshedList.items).toHaveLength(4);
      expect(refreshedList.items.map((item) => flattenBlockText(item))).toEqual(
        initialList.items.map((item) => flattenBlockText(item)),
      );
    }
    const serializedRefreshed = JSON.stringify(refreshedAst.blocks);
    expect(serializedRefreshed).not.toContain("**");
    expect(serializedRefreshed).not.toContain("`");
    expect(serializedRefreshed).toContain('"kind":"strong"');
    expect(serializedRefreshed).toContain('"kind":"code"');
  });

  it("AUI-3445 / AUI-3446 / AUI-3835 : PersistentWorkspaceBanner vérifie la disponibilité des modèles, emploie Espace persistant et App aligne le mode K8s/entreprise", async () => {
    // AUI-3445 + AUI-3835 : états modèles hors ligne / chargement / vide / erreur / prêt et repli Espace persistant
    const wsFallback = makePersistentWorkspace({ label: "Workspace persistant" });
    const { rerender } = render(
      <PersistentWorkspaceBanner
        workspace={wsFallback}
        connected={false}
        modelsCatalogStatus={null}
      />,
    );
    expect(screen.getByTestId("persistent-workspace-banner")).toHaveTextContent(
      "Espace persistant",
    );
    expect(screen.getByTestId("persistent-workspace-banner")).not.toHaveTextContent(
      "Workspace persistant",
    );
    expect(screen.getByTestId("persistent-workspace-c14-pill")).toHaveTextContent(
      "Relais configuré (hors ligne)",
    );
    expect(screen.getByTestId("persistent-workspace-c14-pill")).not.toHaveClass(
      "persistent-workspace-pill-ok",
    );

    rerender(
      <PersistentWorkspaceBanner
        workspace={makePersistentWorkspace({ label: "Atelier Alpha" })}
        connected
        modelsCatalogStatus="loading"
      />,
    );
    expect(screen.getByTestId("persistent-workspace-banner")).toHaveTextContent("Atelier Alpha");
    expect(screen.getByTestId("persistent-workspace-c14-pill")).toHaveTextContent(
      "Vérification des modèles…",
    );

    rerender(
      <PersistentWorkspaceBanner
        workspace={makePersistentWorkspace({ label: "Atelier Alpha" })}
        connected
        modelsCatalogStatus="empty"
      />,
    );
    expect(screen.getByTestId("persistent-workspace-c14-pill")).toHaveTextContent(
      "Relais configuré · aucun modèle",
    );

    rerender(
      <PersistentWorkspaceBanner
        workspace={makePersistentWorkspace({ label: "Atelier Alpha" })}
        connected
        modelsCatalogStatus="available"
      />,
    );
    expect(screen.getByTestId("persistent-workspace-c14-pill")).toHaveTextContent(
      "Modèles entreprise actifs",
    );
    expect(screen.getByTestId("persistent-workspace-c14-pill")).toHaveClass(
      "persistent-workspace-pill-ok",
    );

    // AUI-3446 : k8s_managed_workspace seul active le shell entreprise (redirection / -> /chat + menu Avancé)
    cleanup();
    const fetchMock = vi.fn((input: RequestInfo | URL) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/api/v1/auth/status")) {
        return Promise.resolve(
          jsonResponse(
            makeAuthStatus({
              auth_mode: "oidc",
              authenticated: true,
              actor_label: "Alice",
              k8s_managed_workspace: true,
              enterprise_policy_locked: false,
            }),
          ),
        );
      }
      if (url.endsWith("/api/v1/query/GetDaemonStatus")) {
        return Promise.resolve(jsonResponse(okQuery({ mode: "ready" })));
      }
      if (url.includes("/api/v1/events")) {
        return Promise.resolve(
          new Response(": keepalive\n\n", {
            status: 200,
            headers: { "Content-Type": "text/event-stream" },
          }),
        );
      }
      if (url.includes("/api/v1/query/")) {
        return Promise.resolve(jsonResponse(okQuery({ items: [] })));
      }
      return Promise.resolve(jsonResponse({ models: [] }));
    });
    vi.stubGlobal("fetch", fetchMock);

    render(<App />);
    expect(await screen.findByTestId("nav-advanced-toggle")).toBeInTheDocument();
    await waitFor(() => {
      expect(window.location.pathname).toBe("/chat");
    });
  });

  it("AUI-3447 / AUI-3448 / AUI-4509 / AUI-4729 : GlobalHealthPill combine garde dégradée + approbations, compte les incidents, exclut les profils suspendus et reflète la reconnexion SSE", async () => {
    const user = userEvent.setup();
    let deadLetterCount = 3;
    let profilesPayload: Array<Record<string, unknown>> = [
      {
        profile_id: "00000000-0000-4000-8000-000000000010",
        profile_version: 1,
        profile_version_ref: "00000000-0000-4000-8000-000000000010@1",
        provider_kind: "openai",
        model: "gpt-6-luna",
        qualification: "qualified",
        subject_status: "suspended",
      },
    ];

    const transport = new FixtureTransport({
      queries: {
        GetHealth: () =>
          okQuery({ status: "healthy", mode: "ready", dead_letter_count: deadLetterCount }),
        ReadGuardHealth: () => okQuery({ guard_mode: "guard_required", health_status: "degraded" }),
        InspectRecovery: () =>
          okQuery({
            items: [
              { action_id: "a1", state: "approval_required" },
              { action_id: "a2", state: "approval_required" },
            ],
          }),
        ListProviderProfiles: () =>
          okQuery({ profiles: profilesPayload, next_after_profile_id: null }),
      },
    });

    const { rerender } = render(
      <RuntimeContext.Provider value={makeRuntime({ runtimeMode: "web", sseConnected: true })}>
        <GlobalHealthPill
          transport={transport}
          connectionState="connected"
          enabled
          refreshSignal={1}
        />
      </RuntimeContext.Provider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId("global-health-pill")).toHaveAttribute("data-tone", "error");
    });
    await user.click(screen.getByTestId("global-health-pill"));
    // AUI-3447 : garde dégradée + 2 validations -> tone=error et les deux informations visibles
    expect(screen.getByTestId("global-health-status-guard")).toHaveAttribute("data-tone", "error");
    expect(screen.getByTestId("global-health-status-guard")).toHaveTextContent(
      /Garde externe à vérifier · 2 validations en attente/,
    );
    // AUI-3448 : compteur d'incidents affiché
    expect(screen.getByTestId("global-health-status-unleash")).toHaveTextContent(
      /Service dégradé \(3 incidents à examiner\)/,
    );
    // AUI-4509 : profil suspendu seul n'est pas compté comme modèle prêt
    expect(screen.getByTestId("global-health-status-models")).toHaveAttribute("data-tone", "warn");
    expect(screen.getByTestId("global-health-status-models")).toHaveTextContent(
      "1 profil suspendu",
    );

    // Retour dead_letter_count=0 + ajout profil actif pour le même modèle + SSE en reconnexion (AUI-4729)
    deadLetterCount = 0;
    profilesPayload = [
      ...profilesPayload,
      {
        profile_id: "00000000-0000-4000-8000-000000000011",
        profile_version: 1,
        profile_version_ref: "00000000-0000-4000-8000-000000000011@1",
        provider_kind: "openai",
        model: "gpt-6-luna",
        qualification: "qualified",
        subject_status: "active",
      },
    ];
    const healthyTransport = new FixtureTransport({
      queries: {
        GetHealth: () => okQuery({ status: "healthy", mode: "ready", dead_letter_count: 0 }),
        ReadGuardHealth: () => okQuery({ guard_mode: "broker_only", health_status: "healthy" }),
        InspectRecovery: () => okQuery({ items: [] }),
        ListProviderProfiles: () =>
          okQuery({ profiles: profilesPayload, next_after_profile_id: null }),
      },
    });
    rerender(
      <RuntimeContext.Provider value={makeRuntime({ runtimeMode: "web", sseConnected: false })}>
        <GlobalHealthPill
          transport={healthyTransport}
          connectionState="connected"
          enabled
          refreshSignal={2}
        />
      </RuntimeContext.Provider>,
    );
    await waitFor(() => {
      expect(screen.getByTestId("global-health-status-unleash")).toHaveTextContent("Opérationnel");
      expect(screen.getByTestId("global-health-status-models")).toHaveTextContent("1 modèle prêt");
    });
    // AUI-4729 : SSE déconnecté empêche « Tout fonctionne »
    expect(screen.getByTestId("global-health-pill")).toHaveAttribute("data-tone", "warn");
    expect(screen.getByTestId("global-health-popover")).not.toHaveTextContent("Tout fonctionne");
    expect(screen.getByTestId("global-health-web-footer")).toHaveAttribute("data-tone", "warn");
  });

  it("AUI-4251 / AUI-4906 / AUI-4907 / AUI-4908 : panneau Santé style control-button, repères locaux de ligne, noms accessibles des boutons et action de reprise hors ligne", async () => {
    const user = userEvent.setup();
    const onReconnect = vi.fn();
    const transport = new FixtureTransport({
      queries: {
        GetHealth: okQuery({ status: "healthy", mode: "ready", dead_letter_count: 0 }),
        ReadGuardHealth: okQuery({ guard_mode: "broker_only", health_status: "healthy" }),
        InspectRecovery: okQuery({ items: [] }),
        ListProviderProfiles: okQuery({ profiles: [], next_after_profile_id: null }),
      },
    });

    render(
      <RuntimeContext.Provider value={makeRuntime()}>
        <GlobalHealthPill
          transport={transport}
          connectionState="disconnected"
          enabled={false}
          refreshSignal={0}
          onReconnect={onReconnect}
        />
      </RuntimeContext.Provider>,
    );

    await user.click(screen.getByTestId("global-health-pill"));
    const popover = await screen.findByTestId("global-health-popover");

    // AUI-4906 : repères locaux texte + point sur les 3 lignes
    expect(within(popover).getByTestId("global-health-tone-unleash")).toHaveTextContent("Action");
    expect(within(popover).getByTestId("global-health-tone-guard")).toBeVisible();
    expect(within(popover).getByTestId("global-health-tone-models")).toHaveTextContent("Attention");

    // AUI-4251 + AUI-4907 + AUI-4908 : boutons stylés control-button avec destinations accessibles et reprise hors ligne
    const reconnectBtn = within(popover).getByTestId("global-health-reconnect");
    expect(reconnectBtn).toHaveClass("control-button");
    expect(reconnectBtn).toHaveAccessibleName("Réessayer la connexion — Service Unleash");

    const guardBtn = within(popover).getByRole("button", { name: "Ouvrir — Garde de sécurité" });
    expect(guardBtn).toHaveClass("control-button");

    const addModelsBtn = within(popover).getByRole("button", { name: "Ajouter — Modèles IA" });
    expect(addModelsBtn).toHaveClass("control-button");

    await user.click(reconnectBtn);
    expect(onReconnect).toHaveBeenCalledTimes(1);
  });

  it("AUI-3449 / AUI-3450 / AUI-3451 / AUI-4704 / AUI-4856 : ShellNavigation préserve un onglet tabulable au repli Avancé, nomme Avancé, préserve ?demo=, diffère l'activation en tiroir mobile et signale Compétences & rôles", async () => {
    const user = userEvent.setup();
    window.history.replaceState(null, "", "/settings?demo=1");
    const onSelect = vi.fn();
    const onClose = vi.fn();
    const onAdvancedOpenChange = vi.fn();

    const { rerender } = render(
      <ShellNavigation
        active="settings"
        narrow={false}
        expanded
        enterpriseMode
        onSelect={onSelect}
        onClose={onClose}
        onAdvancedOpenChange={onAdvancedOpenChange}
      />,
    );

    // AUI-3451 : href préserve ?demo=1
    const chatTab = screen.getByRole("tab", { name: "Chat" });
    expect(chatTab.getAttribute("href")).toContain("?demo=1");

    // R2-VIS-B-021 : sous-libellé redondant « Compétences & rôles » retiré sous Compétences
    const skillsTab = screen.getByRole("tab", { name: "Compétences" });
    expect(skillsTab).not.toHaveTextContent("Compétences & rôles");

    // AUI-3450 + AUI-3449 : bouton Avancé nommé et repli conserve un onglet tabIndex=0 visible
    const advBtn = screen.getByTestId("nav-advanced-toggle");
    expect(advBtn).toHaveAccessibleName("Avancé");
    expect(advBtn).toHaveAttribute("title");
    await user.click(advBtn);
    expect(onAdvancedOpenChange).toHaveBeenLastCalledWith(false);
    expect(advBtn).not.toHaveAttribute("aria-controls");
    expect(screen.getByRole("tab", { name: "Chat" })).toHaveAttribute("tabindex", "0");

    // AUI-4704 : en mode tiroir mobile (narrow), les flèches déplacent le focus sans appeler onSelect avant Entrée/Espace
    onSelect.mockClear();
    rerender(
      <ShellNavigation
        active="chat"
        narrow
        expanded
        enterpriseMode={false}
        onSelect={onSelect}
        onClose={onClose}
      />,
    );
    const mobileChat = await screen.findByRole("tab", { name: "Poser une question" });
    mobileChat.focus();
    fireEvent.keyDown(mobileChat, { key: "ArrowDown" });
    expect(onSelect).not.toHaveBeenCalled();
    const overviewTab = screen.getByRole("tab", { name: "Vue d'ensemble" });
    expect(overviewTab).toHaveFocus();
    fireEvent.keyDown(overviewTab, { key: " " });
    expect(onSelect).toHaveBeenCalledWith("overview");
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("AUI-3452 / AUI-3453 / AUI-4601 / AUI-4707 / AUI-3178 : CommandPalette retrouve Chat et rôles, retire les options de l'ordre Tab, transfère le focus à l'expansion, adapte le pied au focus et raccourcit le placeholder", async () => {
    const user = userEvent.setup();
    const selectSpace = vi.fn();
    const closePalette = vi.fn();

    render(
      <RuntimeContext.Provider value={makeRuntime()}>
        <CommandPalette
          theme="light"
          selectSpace={selectSpace}
          closePalette={closePalette}
          onCreate={vi.fn()}
          onSwitchModel={vi.fn()}
          onAddProvider={vi.fn()}
        />
      </RuntimeContext.Provider>,
    );

    const search = screen.getByRole("combobox");
    // AUI-3178 : placeholder court pour mobile
    expect(search).toHaveAttribute("placeholder", "Page ou action…");

    // AUI-3453 : aucun bouton tabulable dans role="listbox"
    const listbox = screen.getByRole("listbox");
    const buttonsInListbox = within(listbox).getAllByRole("button");
    expect(buttonsInListbox.every((btn) => btn.tabIndex === -1)).toBe(true);

    // AUI-4707 : le pied d'aide s'adapte quand le focus quitte la recherche vers Fermer
    const footer = screen.getByTestId("command-palette-footer");
    expect(footer).toHaveAttribute("data-focus-context", "search");
    const closeBtn = screen.getByRole("button", { name: /Fermer/i });
    fireEvent.focus(closeBtn);
    fireEvent.blur(search);
    expect(footer).toHaveAttribute("data-focus-context", "controls");
    expect(screen.getByTestId("command-palette-model-switch")).not.toHaveClass(
      "ui-palette-dest-active",
    );

    // AUI-3452 : « chat » retrouve Poser une question et « rôles » retrouve Atelier Compétences
    fireEvent.focus(search);
    await user.type(search, "chat");
    expect(within(listbox).getByRole("option", { name: "Poser une question" })).toBeVisible();
    await user.clear(search);
    await user.type(search, "rôles");
    expect(within(listbox).getByRole("option", { name: "Atelier Compétences" })).toBeVisible();

    // AUI-4601 : développer les groupes tronqués replace le focus dans la recherche et active la première option révélée
    await user.clear(search);
    await user.type(search, "PAR-");
    const showAllBtn = screen.getByTestId("command-palette-show-all-groups");
    expect(listbox.contains(showAllBtn)).toBe(false);
    await user.click(showAllBtn);
    expect(search).toHaveFocus();
    expect(search.getAttribute("aria-activedescendant")).toContain("-group-");
  });

  it("AUI-3437 / AUI-3438 / AUI-3439 / AUI-4352 / AUI-4830 : TopBar marque mobile, repli du rail, aria-controls conditionnel, libellé neutre Web et espace vide sans projet", async () => {
    const user = userEvent.setup();
    const { rerender } = render(
      <RuntimeContext.Provider value={makeRuntime({ runtimeMode: "web", remoteSession: null })}>
        <TopBar
          projects={[]}
          workspaces={[]}
          projectId={null}
          workspace={null}
          onSelect={vi.fn()}
          onCreate={vi.fn()}
          onMenu={vi.fn()}
          navExpanded={false}
          onPalette={vi.fn()}
          theme="light"
          onTheme={vi.fn()}
          status="connexion…"
          statusClass="badge"
          diagnostics={null}
          projectsError={false}
          workspacesError={false}
          liveStatus=""
          remoteSession={null}
        />
      </RuntimeContext.Provider>,
    );

    // AUI-4352 : mode Web inconnu -> « Connexion Web », jamais « Connexion locale »
    const connTrigger = screen.getByTestId("connection-popover-trigger");
    expect(connTrigger).toHaveAccessibleName("Connexion Web · connexion…");
    // AUI-3439 : aria-controls absent tant que fermé, présent quand ouvert
    expect(connTrigger).not.toHaveAttribute("aria-controls");
    await user.click(connTrigger);
    const panel = screen.getByTestId("connection-popover-panel");
    expect(connTrigger).toHaveAttribute("aria-controls", panel.id);
    expect(panel).toHaveTextContent("Instance Web");

    // AUI-4830 : sans projet sélectionné, l'espace de travail ne prétend pas être « Racine du projet »
    await user.click(screen.getByTestId("shell-context-trigger"));
    const wsInput = screen.getByRole("combobox", { name: "Dossier Git" });
    expect(wsInput).toHaveValue("");
    expect(wsInput).toHaveAttribute("placeholder", "Sélectionnez d’abord un projet");
    expect(wsInput).toBeDisabled();

    // AUI-3438 + AUI-3437 : data-rail-collapsed posé quand navExpanded=false et BrandLogo présent
    const identity = document.querySelector(".shell-identity");
    expect(identity).toHaveAttribute("data-rail-collapsed", "true");
    expect(identity?.querySelector(".brand-title img")).not.toBeNull();

    // Client bureau (tauri) sans session distante : conserve « Connexion locale »
    rerender(
      <RuntimeContext.Provider value={makeRuntime({ runtimeMode: "tauri", remoteSession: null })}>
        <TopBar
          projects={[
            {
              id: PROJECT_A,
              name: "Atlas",
              description: "",
              weight: 1,
              primaryRootPath: "/p",
              sources: [],
              repositories: [],
              revision: 1,
            },
          ]}
          workspaces={[]}
          projectId={PROJECT_A}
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
          remoteSession={null}
        />
      </RuntimeContext.Provider>,
    );
    expect(screen.getByTestId("connection-popover-trigger")).toHaveAccessibleName(
      "Connexion locale · connecté",
    );
  });

  it("AUI-3440 / AUI-3441 / AUI-4500 / AUI-4672 / AUI-4705 : inspecteur modal piégeant Tab, popstate ferme palette/menu, garde raccourcis hors coque, focus destination après palette et fermeture menu mobile sur raccourci", async () => {
    const user = userEvent.setup();

    // AUI-4500 : raccourcis suspendus pendant l'écran de vérification Web (pending)
    const neverResolvingFetch = vi.fn(() => new Promise<Response>(() => {}));
    vi.stubGlobal("fetch", neverResolvingFetch);
    const pendingApp = render(<App />);
    expect(screen.getByTestId("web-auth-pending-gate")).toBeVisible();
    fireEvent.keyDown(window, { key: "k", ctrlKey: true });
    fireEvent.keyDown(window, { key: "2", code: "Digit2" });
    expect(screen.queryByTestId("command-palette-dialog")).toBeNull();
    expect(window.location.pathname).toBe("/");
    pendingApp.unmount();
    vi.unstubAllGlobals();

    // AUI-3440 + AUI-3441 + AUI-4672 : mode démo desktop
    const desktopApp = render(<App demoMode />);
    const inspectorBtn = screen.getByTestId("inspector-toggle-button");
    expect(inspectorBtn).not.toHaveAttribute("aria-controls");
    await user.click(inspectorBtn);
    const dialog = screen.getByRole("dialog", { name: "Inspecter la sélection" });
    expect(dialog).toHaveAttribute("aria-modal", "true");
    const closeInspector = within(dialog).getByRole("button", { name: "Fermer l’inspecteur" });
    expect(closeInspector).toHaveFocus();
    fireEvent.keyDown(document, { key: "Tab" });
    expect(dialog.contains(document.activeElement)).toBe(true);
    fireEvent.keyDown(document, { key: "Escape" });
    expect(inspectorBtn).toHaveFocus();

    // AUI-4672 : choix dans la palette déplace le focus hors de la TopBar vers la destination
    const paletteTrigger = screen.getByRole("button", { name: /Palette de commandes/i });
    await user.click(paletteTrigger);
    const paletteSearch = await screen.findByRole("combobox");
    await user.type(paletteSearch, "Automatisations");
    fireEvent.keyDown(paletteSearch, { key: "Enter" });
    await waitFor(() => {
      expect(screen.queryByTestId("command-palette-dialog")).toBeNull();
    });
    expect(document.activeElement).not.toBe(paletteTrigger);

    // AUI-3441 : popstate ferme la palette ouverte
    await user.click(paletteTrigger);
    expect(await screen.findByTestId("command-palette-dialog")).toBeVisible();
    act(() => {
      window.history.pushState(null, "", "/reports");
      window.dispatchEvent(new PopStateEvent("popstate"));
    });
    await waitFor(() => {
      expect(screen.queryByTestId("command-palette-dialog")).toBeNull();
    });
    desktopApp.unmount();

    // AUI-4705 : raccourci numérique ferme le menu mobile ouvert
    const origMatchMedia = window.matchMedia.bind(window);
    const matchMediaSpy = vi.spyOn(window, "matchMedia").mockImplementation((query: string) => {
      const list = origMatchMedia(query);
      Object.defineProperty(list, "matches", {
        configurable: true,
        value: query.includes("max-width: 800px"),
      });
      return list;
    });
    render(<App demoMode />);
    await user.click(screen.getByRole("button", { name: "Menu de navigation" }));
    expect(await screen.findByRole("button", { name: "Fermer le menu" })).toBeVisible();
    fireEvent.keyDown(window, { key: "2", code: "Digit2" });
    await waitFor(() => {
      expect(screen.queryByRole("button", { name: "Fermer le menu" })).toBeNull();
    });
    matchMediaSpy.mockRestore();
  });

  it("AUI-3834 / AUI-4249 / AUI-4499 / AUI-4886 : persistance rechargement de l'espace de données, du projet et de l'espace de travail avec repli explicite, et reprise du suivi GetDaemonStatus après relance chevauchante", async () => {
    const user = userEvent.setup();

    // AUI-4886 : useProjectDirectory valide preferredProjectId contre la liste prête et expose selectedProjectResolved
    const dirTransport = new FixtureTransport({
      queries: {
        ListProjects: okQuery([{ project_id: PROJECT_A, name: "Atlas", revision: 1 }]),
      },
    });
    function DirProbe() {
      const dir = useProjectDirectory(dirTransport, PROJECT_B, 0, true);
      return (
        <div>
          <span data-testid="dir-id">{dir.selectedProjectId ?? "none"}</span>
          <span data-testid="dir-resolved">{String(dir.selectedProjectResolved)}</span>
        </div>
      );
    }
    const dirRender = render(<DirProbe />);
    await waitFor(() => {
      expect(screen.getByTestId("dir-id")).toHaveTextContent(PROJECT_A);
      expect(screen.getByTestId("dir-resolved")).toHaveTextContent("true");
    });
    dirRender.unmount();

    // AUI-4249 + AUI-3834 : persistance projet + espace de travail + espace de données et avis si disparu
    window.sessionStorage.setItem("ovpt-unleash:active-project:/", PROJECT_B);
    window.sessionStorage.setItem(
      "ovpt-unleash:active-workspace:/",
      JSON.stringify({ projectId: PROJECT_B, workspaceId: WORKSPACE_A }),
    );
    let includeProjectB = true;
    const ctxTransport = new FixtureTransport({
      queries: {
        GetDaemonStatus: okQuery({ mode: "ready" }),
        GetOverview: okQuery({ mode: "ready", projects_count: 2 }),
        ListProjects: () =>
          okQuery(
            includeProjectB
              ? [
                  { project_id: PROJECT_A, name: "Atlas", revision: 1 },
                  { project_id: PROJECT_B, name: "Boreale", revision: 1 },
                ]
              : [{ project_id: PROJECT_A, name: "Atlas", revision: 1 }],
          ),
        ListWorkspaces: okQuery({
          items: [
            {
              workspace_id: WORKSPACE_A,
              project_id: PROJECT_B,
              repo_id: "repo-b",
              root_path: "/srv/boreale-wt",
              status: "active",
            },
          ],
        }),
        ListWorktrees: okQuery({ items: [] }),
        ListAgents: okQuery([]),
        ListProviderProfiles: okQuery({ profiles: [], next_after_profile_id: null }),
        ReadGuardHealth: okQuery({ guard_mode: "broker_only", health_status: "healthy" }),
        GetHealth: okQuery({ status: "healthy", mode: "ready", dead_letter_count: 0 }),
        InspectRecovery: okQuery({ items: [] }),
      },
      stream: { cursor: { stream_id: STREAM_ID, sequence: 1 } },
    });

    const firstMount = render(<App transport={ctxTransport} />);
    await waitFor(() => {
      const ctx = screen.getByTestId("shell-context-trigger");
      expect(ctx).toHaveTextContent("Boreale");
      expect(ctx).toHaveTextContent("boreale-wt");
    });
    await user.click(screen.getByTestId("shell-context-trigger"));
    expect(screen.getByRole("combobox", { name: "Projet actif" })).toHaveValue("Boreale");
    expect(screen.getByRole("combobox", { name: "Dossier Git" })).toHaveValue("boreale-wt");
    firstMount.unmount();

    // Si PROJECT_B disparaît au rechargement suivant : repli explicite annoncé
    includeProjectB = false;
    const secondMount = render(<App transport={ctxTransport} />);
    expect(await screen.findByTestId("restored-context-fallback-notice")).toHaveTextContent(
      /n’est plus disponible/i,
    );
    secondMount.unmount();

    // AUI-3834 : persistance de l'espace de données Web + avis si retiré
    window.sessionStorage.setItem("ovpt-unleash:data-workspace:/", "ws-juridique");
    let authorizedWorkspaces = ["ws-finance", "ws-juridique"];
    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url.endsWith("/api/v1/auth/status")) {
          return Promise.resolve(
            jsonResponse(
              makeAuthStatus({
                auth_mode: "oidc",
                authenticated: true,
                actor_label: "Alice",
                data_workspace_scope: {
                  workspace_id: "ws-id-1",
                  slug: "ws-finance",
                  label: "Finance",
                  allow_public_workspace_read: false,
                  confined: true,
                  authorized_workspaces: authorizedWorkspaces,
                },
              }),
            ),
          );
        }
        if (url.endsWith("/api/v1/query/GetDaemonStatus")) {
          return Promise.resolve(jsonResponse(okQuery({ mode: "ready" })));
        }
        if (url.includes("/api/v1/events")) {
          return Promise.resolve(
            new Response(": keepalive\n\n", {
              status: 200,
              headers: { "Content-Type": "text/event-stream" },
            }),
          );
        }
        return Promise.resolve(jsonResponse(okQuery({ items: [] })));
      }),
    );
    const webMount1 = render(<App />);
    const ctxTriggerWeb = await screen.findByTestId("shell-context-trigger");
    await waitFor(() => {
      expect(ctxTriggerWeb).toHaveTextContent(/Juridique/i);
    });
    await user.click(ctxTriggerWeb);
    const wsSelect = await screen.findByTestId("data-workspace-scope-select");
    expect(wsSelect).toHaveValue("ws-juridique");
    await user.selectOptions(wsSelect, "ws-finance");
    expect(window.sessionStorage.getItem("ovpt-unleash:data-workspace:/")).toBe("ws-finance");
    webMount1.unmount();

    window.sessionStorage.setItem("ovpt-unleash:data-workspace:/", "ws-retire");
    authorizedWorkspaces = ["ws-finance"];
    const webMount2 = render(<App />);
    expect(await screen.findByTestId("restored-context-fallback-notice")).toHaveTextContent(
      /ws-retire/,
    );
    webMount2.unmount();
    vi.unstubAllGlobals();

    // AUI-4499 : relance pendant une lecture GetDaemonStatus en cours ne bloque pas le suivi périodique
    let daemonCalls = 0;
    let rejectInFlight: ((err: Error) => void) | null = null;
    const pollTransport = new FixtureTransport({
      queries: {
        GetDaemonStatus: () => {
          daemonCalls += 1;
          if (daemonCalls === 1) {
            return Promise.reject(new Error("Service hors ligne"));
          }
          if (daemonCalls === 2) {
            return new Promise((_res, rej) => {
              rejectInFlight = rej;
            });
          }
          return Promise.resolve(okQuery({ mode: "ready" }));
        },
        GetOverview: okQuery({ mode: "ready", projects_count: 0 }),
        ListProjects: okQuery([]),
        ListWorkspaces: okQuery({ items: [] }),
        ListAgents: okQuery([]),
        ListProviderProfiles: okQuery({ profiles: [], next_after_profile_id: null }),
        ReadGuardHealth: okQuery({ guard_mode: "broker_only", health_status: "healthy" }),
        GetHealth: okQuery({ status: "healthy", mode: "ready", dead_letter_count: 0 }),
        InspectRecovery: okQuery({ items: [] }),
      },
      stream: { cursor: { stream_id: STREAM_ID, sequence: 1 } },
    });
    render(<App transport={pollTransport} />);
    const retryBtn = await screen.findByRole("button", { name: "Réessayer la connexion" });
    // 1er clic -> lance GetDaemonStatus #2 (bloqué en vol)
    await user.click(retryBtn);
    await waitFor(() => {
      expect(daemonCalls).toBe(2);
    });
    // 2e clic pendant que #2 est en vol -> annule effet #2 et mémorise la relance #3
    await user.click(retryBtn);
    // Rejet tardif de #2 -> doit relancer #3 automatiquement et restaurer la connexion
    act(() => {
      rejectInFlight?.(new Error("Ancienne lecture interrompue"));
    });
    await waitFor(() => {
      expect(daemonCalls).toBeGreaterThanOrEqual(3);
      expect(screen.getByTestId("connection-status-badge")).toHaveTextContent("connecté");
    });
  });

  it("AUI-4538 / AUI-4539 / AUI-4540 / AUI-4541 : ParityOperationDrawer étiquettes distinctes projet, mode expert, isolation flux/requête et blocage d'envoi concurrent", async () => {
    const user = userEvent.setup();
    let resolveStream: ((sub: StreamSubscription) => void) | null = null;
    let resolveCmd: ((r: CommandReceipt) => void) | null = null;

    const transport: TransportAdapter = {
      executeQuery: vi.fn((op) => {
        if (op === "SearchEvents") {
          return Promise.resolve(okQuery({ items: [{ event_id: "ev-1", summary: "Trouvé" }] }));
        }
        return Promise.resolve(okQuery({ items: [] }));
      }),
      submitCommand: vi.fn(
        () =>
          new Promise<CommandReceipt>((res) => {
            resolveCmd = res;
          }),
      ),
      subscribeEvents: vi.fn(
        () =>
          new Promise<StreamSubscription>((res) => {
            resolveStream = res;
          }),
      ),
      renderMarkdownAst: vi.fn(() => Promise.resolve(buildInitialReportAst())),
      listExposedOperations: () => Promise.resolve([]),
    };

    render(
      <RuntimeContext.Provider value={makeRuntime()}>
        <ProjectDirectoryProvider
          value={{
            transport,
            projectsRead: {
              state: "ready",
              data: [
                {
                  id: PROJECT_A,
                  name: "Atlas",
                  description: "",
                  weight: 1,
                  primaryRootPath: "/atlas",
                  sources: [],
                  repositories: [],
                  revision: 1,
                },
              ],
            },
            projects: [
              {
                id: PROJECT_A,
                name: "Atlas",
                description: "",
                weight: 1,
                primaryRootPath: "/atlas",
                sources: [],
                repositories: [],
                revision: 1,
              },
            ],
          }}
        >
          <ParityOperationDrawer
            spaceId="activity"
            transport={transport}
            projectId={PROJECT_A}
            defaultAggregateId={TARGET_A}
          />
        </ProjectDirectoryProvider>
      </RuntimeContext.Provider>,
    );

    await user.click(screen.getByText("Commandes avancées"));
    // R2-V1-AUI-0982 : mode développeur opt-in pour afficher le catalogue technique
    const devToggle = screen.getByTestId("parity-expert-mode-toggle");
    expect(devToggle).not.toBeChecked();
    await user.click(devToggle);
    const subBtn = screen.getByRole("button", { name: /SubscribeEvents/i });
    expect(subBtn).toHaveAttribute("data-operation", "SubscribeEvents");

    // AUI-4540 : ouvrir SubscribeEvents lent, basculer vers SearchEvents, résoudre SearchEvents puis SubscribeEvents
    await user.click(subBtn);
    // AUI-4538 : select et input ont chacun leur propre label explicite dans le fieldset
    expect(screen.getByTestId("parity-project-fieldset")).toBeInTheDocument();
    expect(screen.getByLabelText("Choisir un projet connu")).toHaveProperty("tagName", "SELECT");
    expect(
      screen.getByLabelText(/Identifiant libre · project_id|Saisir un identifiant de projet/i),
    ).toHaveProperty("tagName", "INPUT");

    await user.click(screen.getByRole("button", { name: "Exécuter l'opération" }));
    const searchEventsButtons = screen.getAllByRole("button", { name: /SearchEvents/i });
    expect(searchEventsButtons.length).toBeGreaterThanOrEqual(1);
    const searchEventsBtn = searchEventsButtons[0];
    expect(searchEventsBtn).toBeDefined();
    if (searchEventsBtn) {
      await user.click(searchEventsBtn);
    }
    await user.click(screen.getByRole("button", { name: "Exécuter l'opération" }));
    expect(await screen.findByText(/Résultat · Rechercher : Events/i)).toBeInTheDocument();

    act(() => {
      resolveStream?.({ cursor: { stream_id: STREAM_ID, sequence: 12 }, close: vi.fn() });
    });
    expect(await screen.findByTestId("parity-active-stream-bar")).toBeVisible();
    expect(screen.getByTestId("parity-stream-notice")).toHaveTextContent(/seq=12/);
    // Le résultat SearchEvents reste intact malgré la résolution tardive du flux !
    expect(screen.getByText(/Résultat · Rechercher : Events/i)).toBeInTheDocument();

    // AUI-4541 : commande en vol désactive tout nouvel envoi et préserve les champs d'une autre commande
    await user.click(screen.getByRole("button", { name: /ExportBundle/i }));
    await user.click(screen.getByRole("button", { name: "Exécuter l'opération" }));
    expect(await screen.findByTestId("parity-command-in-flight-notice")).toBeVisible();
    expect(screen.getByRole("button", { name: "Envoi en cours…" })).toBeDisabled();

    // Basculer sur AcquireTerminal pendant qu'ExportBundle est en vol : reste désactivé et conserve le payload saisi
    await user.click(screen.getByRole("button", { name: /AcquireTerminal/i }));
    const payloadArea = screen.getByLabelText(/Payload JSON typé|Paramètres complémentaires/i);
    fireEvent.change(payloadArea, { target: { value: '{"keep":"yes"}' } });
    expect(screen.getByRole("button", { name: "Envoi en cours…" })).toBeDisabled();

    act(() => {
      resolveCmd?.(okReceipt("cmd-1", TARGET_A, "completed", 1));
    });
    await waitFor(() => {
      expect(screen.queryByTestId("parity-command-in-flight-notice")).toBeNull();
    });
    expect(screen.getByRole("button", { name: "Exécuter l'opération" })).toBeEnabled();
    expect(payloadArea).toHaveValue('{"keep":"yes"}');
  });

  it("AUI-3454 / AUI-4628 / AUI-4243 / AUI-4247 / AUI-4472 : HomeConnectionNotice localité Web + Cause détaillée non redondante, CopyIdButton démonté, createRetryableLazy retry et ToastProvider préservation du toast focalisé", async () => {
    const user = userEvent.setup();
    const dummyTransport = new FixtureTransport({});

    // AUI-3454 + AUI-4628 : Web local ne dit pas « service distant », et « Service indisponible » masque Cause détaillée redondante
    const { rerender } = render(
      <RuntimeContext.Provider
        value={makeRuntime({
          runtimeMode: "web",
          remoteSession: makeAuthStatus({ remote_mode: false, authenticated: true }),
        })}
      >
        <HomeConnectionNotice
          status="disconnected"
          mode={null}
          disconnectReason="Service indisponible"
          transport={dummyTransport}
          refreshSignal={0}
          onRefresh={vi.fn()}
          onOpenActivity={vi.fn()}
        />
      </RuntimeContext.Provider>,
    );
    expect(
      screen.getByText(/Le service local Unleash est actuellement indisponible/i),
    ).toBeInTheDocument();
    expect(screen.queryByText(/service distant/i)).toBeNull();
    expect(screen.queryByText("Cause détaillée")).toBeNull();
    expect(screen.getByTestId("disconnect-no-extra-detail")).toBeVisible();

    rerender(
      <RuntimeContext.Provider
        value={makeRuntime({
          runtimeMode: "web",
          remoteSession: makeAuthStatus({ remote_mode: true, authenticated: true }),
        })}
      >
        <HomeConnectionNotice
          status="disconnected"
          mode={null}
          disconnectReason="Passerelle TLS expirée (502)"
          transport={dummyTransport}
          refreshSignal={0}
          onRefresh={vi.fn()}
          onOpenActivity={vi.fn()}
        />
      </RuntimeContext.Provider>,
    );
    expect(screen.getByText(/service distant Unleash/i)).toBeInTheDocument();
    expect(screen.getByText("Cause détaillée")).toBeInTheDocument();

    // AUI-4243 : CopyIdButton démonté avant résolution de clipboard.writeText ne reprogramme aucun timer
    let resolveCopy: (() => void) | null = null;
    const writeText = vi.fn(
      () =>
        new Promise<void>((res) => {
          resolveCopy = res;
        }),
    );
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
    const setTimeoutSpy = vi.spyOn(window, "setTimeout");
    const copyRender = render(
      <ToastProvider>
        <CopyIdButton value={PROJECT_A} label="Copier projet" />
      </ToastProvider>,
    );
    await user.click(screen.getByRole("button", { name: "Copier projet" }));
    const timeoutsBeforeUnmount = setTimeoutSpy.mock.calls.length;
    copyRender.unmount();
    await act(async () => {
      resolveCopy?.();
      await Promise.resolve();
    });
    const postUnmountCopyTimers = setTimeoutSpy.mock.calls
      .slice(timeoutsBeforeUnmount)
      .filter((call) => call[1] === 1800);
    expect(postUnmountCopyTimers).toHaveLength(0);

    // AUI-4247 : createRetryableLazy relance l'import différé sur Réessayer après un premier échec
    let loadCount = 0;
    const RetryableView = createRetryableLazy<Record<string, never>>(() => {
      loadCount += 1;
      if (loadCount === 1) {
        return Promise.reject(new Error("Chunk réseau interrompu"));
      }
      return Promise.resolve({
        default: function LoadedView() {
          return <div data-testid="retryable-loaded">Module chargé</div>;
        },
      });
    });
    const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    render(
      <SpaceErrorBoundary spaceLabel="Test" resetKey="k1" onReturnHome={vi.fn()}>
        <Suspense fallback={<span>Chargement…</span>}>
          <RetryableView />
        </Suspense>
      </SpaceErrorBoundary>,
    );
    await user.click(await screen.findByRole("button", { name: "Réessayer" }));
    expect(await screen.findByTestId("retryable-loaded")).toBeVisible();
    expect(loadCount).toBe(2);
    consoleErrorSpy.mockRestore();

    // AUI-4472 : une 5e notification préserve le toast qui a le focus clavier
    cleanup();
    function ToastBurst() {
      const { notify } = useToast();
      return (
        <button
          type="button"
          data-testid="push-toast"
          onClick={() => {
            notify({ title: `Note ${String(document.querySelectorAll(".ui-toast").length + 1)}` });
          }}
        >
          Ajouter toast
        </button>
      );
    }
    render(
      <ToastProvider>
        <ToastBurst />
      </ToastProvider>,
    );
    const pushBtn = screen.getByTestId("push-toast");
    await user.click(pushBtn);
    await user.click(pushBtn);
    await user.click(pushBtn);
    await user.click(pushBtn);
    const closeButtons = screen.getAllByRole("button", { name: "Fermer la notification" });
    const firstCloseBtn = closeButtons[0];
    expect(firstCloseBtn).toBeDefined();
    if (firstCloseBtn) {
      firstCloseBtn.focus();
      fireEvent.focus(firstCloseBtn);
    }
    fireEvent.click(pushBtn);
    expect(screen.getByText("Note 1")).toBeInTheDocument();
    expect(document.querySelectorAll(".ui-toast")).toHaveLength(4);
  });

  it("AUI-3176 / AUI-3177 / AUI-3181 / AUI-3423 / AUI-4626 : contrats CSS/DOM TopBar tablette, cible tactile 44px connexion mobile, anneau de focus gauche et largeur du popover SmartField", () => {
    const shellCss = readFileSync(resolve(rendererRoot, "src/styles/shell.css"), "utf8");

    // AUI-3423 + AUI-3177 : déclencheur bouton ciblé en 44px + icône et libellé court visibles sur mobile
    render(
      <RuntimeContext.Provider value={makeRuntime({ runtimeMode: "tauri" })}>
        <TopBar
          projects={[
            {
              id: PROJECT_A,
              name: "Projet Longue Dénomination Alpha",
              description: "",
              weight: 1,
              primaryRootPath: "/srv/alpha",
              sources: [],
              repositories: [],
              revision: 1,
            },
          ]}
          workspaces={[]}
          projectId={PROJECT_A}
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
        />
      </RuntimeContext.Provider>,
    );
    const trigger = screen.getByTestId("connection-popover-trigger");
    const statusBadge = screen.getByTestId("connection-status-badge");
    expect(trigger).toHaveClass("connection-popover-trigger");
    expect(trigger.querySelector(".connection-status-icon")).not.toBeNull();
    expect(statusBadge).toHaveAttribute("data-status-label", "connecté");
    expect(screen.getByText("Connexion locale · connecté")).toBe(statusBadge);
    // AUI-3176 : infobulle du nom complet présente sur le sélecteur de contexte compact ET dans le popover
    const ctxTriggerLong = screen.getByTestId("shell-context-trigger");
    expect(ctxTriggerLong).toHaveAttribute(
      "title",
      expect.stringContaining("Projet Longue Dénomination Alpha"),
    );
    fireEvent.click(ctxTriggerLong);
    expect(
      document.querySelector('.shell-context-choice[title*="Projet Longue Dénomination Alpha"]'),
    ).not.toBeNull();

    expect(shellCss).toMatch(
      /\.connection-popover > \.connection-popover-trigger[\s\S]*min-width:\s*44px;[\s\S]*min-height:\s*44px;/,
    );
    expect(shellCss).toContain("attr(data-status-label)");
    expect(shellCss).toMatch(
      /\.connection-popover :is\(summary, \.connection-popover-trigger\) \.badge::after/,
    );
    // AUI-3176 : disposition tablette <= 1200px sur 2 rangées sans plafond max-height: 64px
    expect(shellCss).toMatch(/@media \(max-width:\s*1200px\)[\s\S]*max-height:\s*none;/);
    // AUI-3181 : marge intérieure + overflow visible pour l'anneau gauche
    expect(shellCss).toMatch(
      /\.shell-context-v2[\s\S]*padding-inline:\s*4px;[\s\S]*overflow:\s*visible;/,
    );
    // AUI-4626 : largeur lisible du popover SmartField bornée au viewport
    expect(shellCss).toMatch(
      /\.react-aria-Popover\.smart-field-popover\s*\{[^}]*24rem[^}]*calc\(100vw - 24px\)/,
    );
  });

  it("AUI-4627 / AUI-4896 / AUI-4897 / AUI-3836 / AUI-3837 : contrats CSS/HTML écart focus mobile, palette colonne unique alignée, guide R7 clair/sombre et titre OVPT · Unleash", () => {
    const shellCss = readFileSync(resolve(rendererRoot, "src/styles/shell.css"), "utf8");
    const guidePath = [
      resolve(repoRoot, "COMMENCER-ICI.html"),
      resolve(rendererRoot, "COMMENCER-ICI.html"),
    ].find((candidate) => existsSync(candidate));
    expect(guidePath).toBeDefined();
    const guideHtml = readFileSync(guidePath ?? resolve(repoRoot, "COMMENCER-ICI.html"), "utf8");

    // AUI-4627 : espacement suffisant entre libellé et champ pour éviter tout recouvrement des jambages
    expect(shellCss).toMatch(
      /\.project-topbar \.shell-context-choice \.smart-field\s*\{[^}]*gap:\s*5px;/,
    );
    expect(shellCss).toMatch(
      /\.app-shell\[data-compact-nav="true"\] \.project-topbar \.shell-context-choice \.smart-field\s*\{[^}]*gap:\s*6px;/,
    );

    // AUI-4896 + AUI-4897 : colonne unique verticale + alignement au début + largeur fixe d'icône 18px
    expect(shellCss).toMatch(
      /\.palette-dialog \.space-shortcuts\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\);/,
    );
    expect(shellCss).toMatch(
      /\.palette-dialog \.space-shortcuts \.ui-palette-dest\s*\{[^}]*justify-content:\s*flex-start;/,
    );
    expect(shellCss).toMatch(
      /\.palette-dialog \.space-shortcuts \.ui-palette-dest > svg\s*\{[^}]*width:\s*18px;/,
    );

    // AUI-3836 + AUI-3837 : guide R7 variante claire écran + titre OVPT · Unleash avec séparateur
    expect(guideHtml).toMatch(/@media screen and \(prefers-color-scheme:\s*light\)/);
    expect(guideHtml).toContain("@media print");
    expect(guideHtml).toContain("<title>OVPT · Unleash — Commencer ici · R7</title>");
  });

  it("AUI-4257 : apps/gui-renderer/index.html fournit un repli initial français accessible et sûr CSP dans #root", () => {
    const indexHtml = readFileSync(resolve(rendererRoot, "index.html"), "utf8");
    expect(indexHtml).toContain('data-testid="app-boot-fallback"');
    expect(indexHtml).toContain('role="status"');
    expect(indexHtml).toContain("<noscript>");
    expect(indexHtml).toContain("Recharger la page");
    expect(indexHtml).not.toMatch(/<script(?![^>]*\bsrc=)/i);
    expect(indexHtml).not.toMatch(/\bon[a-z]+\s*=/i);
  });
});
