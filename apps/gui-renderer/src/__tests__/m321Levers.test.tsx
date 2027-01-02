// SPDX-License-Identifier: Apache-2.0
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { t } from "../i18n";
import { ActionInboxDrawer } from "../components/ActionInboxDrawer";
import { PersistentWorkspaceBanner } from "../components/PersistentWorkspaceBanner";
import { ShellNavigation } from "../components/ShellNavigation";
import { TopBar } from "../components/TopBar";
import { AiGuardBlockCta, inferAiGuardBlockKind } from "../components/suite/AiGuardBlockCta";
import { OvptAppSwitcher } from "../components/suite/OvptAppSwitcher";
import {
  OVPT_ALLOWED_ACTIONS,
  OVPT_ALLOWED_REASONS,
  buildAiGuardBlockDeepLink,
  buildUnleashToAifmPromoteSkillLink,
  buildUnleashToHectorArtifactLink,
  buildUnleashToScribeDeepLink,
  parseSuiteInboundContext,
  resolveOvptSuiteContext,
  validateSuiteReturnUrl,
} from "../components/suite/ovptSuiteContext";
import { WorkflowCreationWizard } from "../components/wizards/WorkflowCreationWizard";
import { ProjectContext } from "../ipc/projectContext";
import { RuntimeContext, type RuntimeContextValue } from "../ipc/runtimeContext";
import type { CommandReceipt, QueryResponse } from "../ipc/types";
import {
  DIAGNOSTIC_IPC_MODE_KEY,
  readDiagnosticIpcModePreference,
  writeDiagnosticIpcModePreference,
} from "../ipc/uiPreferences";
import type { PersistentWorkspaceStatus } from "../ipc/webBridge";
import { KnowledgeSpace } from "../spaces/KnowledgeSpace";
import { ReportsSpace } from "../spaces/ReportsSpace";
import { SettingsSpace } from "../spaces/SettingsSpace";
import { SkillDraftEditor } from "../spaces/SkillDraftEditor";
import { TerminalsSpace } from "../spaces/TerminalsSpace";
import { WorkflowDraftsSection } from "../spaces/WorkflowDraftsSection";
import { WorkflowsSpace } from "../spaces/WorkflowsSpace";
import { WorkspacesSpace } from "../spaces/WorkspacesSpace";
import { ChatHistory } from "../spaces/chat/ChatHistory";
import { ChatReferencePicker } from "../spaces/chat/ChatReferencePicker";
import { ChatTurnStatus } from "../spaces/chat/ChatTurnStatus";
import { openShellContextSelector } from "../spaces/shared";
import { FixtureTransport } from "../test/fixtureTransport";

const STREAM_ID = "00000000-0000-4000-8000-000000000001";
const PROJ_A = "00000000-0000-4000-8000-000000000101";
const PROJ_B = "00000000-0000-4000-8000-000000000102";
const ACTION_1 = "00000000-0000-4000-8000-000000000201";
const ACTION_2 = "00000000-0000-4000-8000-000000000202";
const EVIDENCE_1 = "00000000-0000-4000-8000-000000000301";
const MISSION_1 = "00000000-0000-4000-8000-000000000401";
const DRAFT_1 = "00000000-0000-4000-8000-000000000501";
const REPORT_1 = "00000000-0000-4000-8000-000000000601";
const REPORT_2 = "00000000-0000-4000-8000-000000000602";
const TERMINAL_1 = "00000000-0000-4000-8000-000000000701";
const PROC_1 = "00000000-0000-4000-8000-000000000702";
const LEASE_1 = "00000000-0000-4000-8000-000000000703";

function okQuery(result: unknown): QueryResponse {
  return {
    request_id: "00000000-0000-4000-8000-000000000099",
    watermark: { stream_id: STREAM_ID, sequence: 12 },
    result,
  };
}

function okReceipt(command_id: string, aggregate_id: string, new_revision = 1): CommandReceipt {
  return {
    receipt_id: `rcpt-${command_id.slice(0, 8)}`,
    command_id,
    aggregate_id,
    new_revision,
    state: "completed",
    accepted_at: "2026-12-30T18:00:00Z",
    operation_id: null,
    event_cursor: { stream_id: STREAM_ID, sequence: 13 },
    result_ref: aggregate_id,
  };
}

function makeRuntime(overrides: Partial<RuntimeContextValue> = {}): RuntimeContextValue {
  return {
    runtimeMode: "web",
    sseConnected: true,
    allowLocalApiKeys: true,
    hasNativeSecretChannel: true,
    hasAifmConfigured: false,
    localOnlyEnforced: false,
    openrouterFreeOnly: false,
    remoteSession: null,
    persistentWorkspace: null,
    dataWorkspaceScope: {
      slug: "finops",
      label: "FinOps",
      workspace_id: "ws-finops",
      allow_public_workspace_read: true,
      confined: false,
      authorized_workspaces: ["finops"],
    },
    scribePublicUrl: "https://scribe.demo.ovpt.test",
    openProviderWizard: () => {},
    openWorkflowWizard: () => {},
    openQuickModelSwitch: () => {},
    openSecurityGuard: () => {},
    openDiffWorkspace: () => {},
    openTerminalActivity: () => {},
    ...overrides,
  };
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  window.localStorage.removeItem(DIAGNOSTIC_IPC_MODE_KEY);
  window.localStorage.removeItem("unleash.nav.advancedOpen.v1");
  window.history.replaceState(null, "", "/");
});

describe("M321 LEV-16 & LEV-09 — ovptSuiteContext anti-open-redirect, Airgap & AI-Guard deep-links", () => {
  it("valide ?return= en fail-closed contre open-redirect, XSS, credentials et cross-lane Airgap", () => {
    const demoSuite = resolveOvptSuiteContext({
      currentApp: "unleash",
      location: {
        protocol: "https:",
        hostname: "unleash.demo.ovpt.test",
        port: "",
      },
    });
    expect(demoSuite.isPublicDemo).toBe(true);
    expect(demoSuite.byId["ops-console"]).toBeUndefined();

    // Autorisés dans la même suite
    expect(validateSuiteReturnUrl("https://hector.demo.ovpt.test/missions/m-1", demoSuite)).toBe(
      "https://hector.demo.ovpt.test/missions/m-1",
    );
    expect(validateSuiteReturnUrl("https://ai-guard.demo.ovpt.test/egress", demoSuite)).toBe(
      "https://ai-guard.demo.ovpt.test/egress",
    );

    // Rejetés fail-closed
    expect(validateSuiteReturnUrl("javascript:alert(1)", demoSuite)).toBeNull();
    expect(validateSuiteReturnUrl("data:text/html,<script>", demoSuite)).toBeNull();
    expect(validateSuiteReturnUrl("//evil.example.com/steal", demoSuite)).toBeNull();
    expect(validateSuiteReturnUrl("https://evil.example.com/phish", demoSuite)).toBeNull();
    expect(
      validateSuiteReturnUrl("https://user:pass@hector.demo.ovpt.test/", demoSuite),
    ).toBeNull();
    expect(
      validateSuiteReturnUrl(`https://hector.demo.ovpt.test/${"a".repeat(2100)}`, demoSuite),
    ).toBeNull();

    // Isolation Airgap : un lien Cloud externe est rejeté en Airgap
    const airgapSuite = resolveOvptSuiteContext({
      currentApp: "unleash",
      location: {
        protocol: "https:",
        hostname: "unleash-airgap.k8s.home.arpa",
        port: "",
      },
    });
    expect(airgapSuite.lane).toBe("airgap");
    expect(
      validateSuiteReturnUrl("https://hector.demo.ovpt.test/missions", airgapSuite),
    ).toBeNull();
    expect(validateSuiteReturnUrl("https://scribe-airgap.k8s.home.arpa/doc/d1", airgapSuite)).toBe(
      "https://scribe-airgap.k8s.home.arpa/doc/d1",
    );
  });

  it("parseSuiteInboundContext extrait handoff Hector & retour aiguard_resolved tout en filtrant ?return= malveillant", () => {
    const suite = resolveOvptSuiteContext({
      currentApp: "unleash",
      location: {
        protocol: "https:",
        hostname: "unleash.demo.ovpt.test",
        port: "",
      },
    });
    const safeReturn = encodeURIComponent("https://hector.demo.ovpt.test/missions/m-42");
    const parsed = parseSuiteInboundContext(
      `?from=hector&action=handoff&ws=finops&inspect=m-42&q=Audit%20Q4&return=${safeReturn}&aiguard_resolved=egress&aiguard_ref=req-9`,
      suite,
    );
    expect(parsed.from).toBe("hector");
    expect(parsed.action).toBe("handoff");
    expect(parsed.workspace).toBe("finops");
    expect(parsed.inspect).toBe("m-42");
    expect(parsed.query).toBe("Audit Q4");
    expect(parsed.returnUrl).toBe("https://hector.demo.ovpt.test/missions/m-42");
    expect(parsed.aiguardResolved).toBe("egress");
    expect(parsed.aiguardRef).toBe("req-9");

    const poisoned = parseSuiteInboundContext(
      "?from=hector&return=https%3A%2F%2Fevil.attacker.tld%2Fphish",
      suite,
    );
    expect(poisoned.returnUrl).toBeNull();
  });

  it("construit les deep-links canoniques AI-Guard (LEV-09), Scribe (LEV-16), Hector (LEV-07) et AIFM (LEV-18)", () => {
    const suite = resolveOvptSuiteContext({
      currentApp: "unleash",
      location: {
        protocol: "https:",
        hostname: "unleash.demo.ovpt.test",
        port: "",
      },
    });

    const egressUrl = buildAiGuardBlockDeepLink(suite, {
      kind: "egress",
      domain: "api.stripe.com",
      returnUrl: "https://unleash.demo.ovpt.test/chat",
      lang: "fr",
    });
    expect(egressUrl).toBeTruthy();
    const parsedEgress = new URL(egressUrl ?? "");
    expect(parsedEgress.pathname).toBe("/egress");
    expect(parsedEgress.searchParams.get("from")).toBe("unleash");
    expect(parsedEgress.searchParams.get("domain")).toBe("api.stripe.com");
    expect(parsedEgress.searchParams.get("return")).toBe("https://unleash.demo.ovpt.test/chat");

    const quotaUrl = buildAiGuardBlockDeepLink(suite, {
      kind: "quota",
      returnUrl: "https://unleash.demo.ovpt.test/settings/capacity",
    });
    expect(new URL(quotaUrl ?? "").pathname).toBe("/usage");

    const scribeUrl = buildUnleashToScribeDeepLink("https://scribe.demo.ovpt.test", {
      docId: "doc-99",
      workspace: "finops",
      returnUrl: "https://unleash.demo.ovpt.test/knowledge",
      lang: "en",
    });
    const parsedScribe = new URL(scribeUrl ?? "");
    expect(parsedScribe.pathname).toBe("/doc/doc-99");
    expect(parsedScribe.searchParams.get("from")).toBe("unleash");
    expect(parsedScribe.searchParams.get("doc")).toBe("doc-99");
    expect(parsedScribe.searchParams.get("ws")).toBe("finops");
    expect(parsedScribe.searchParams.get("lang")).toBe("en");

    const hectorUrl = buildUnleashToHectorArtifactLink(suite, {
      missionId: "m-7",
      title: "Rapport Q4",
      workspace: "finops",
      returnUrl: "https://unleash.demo.ovpt.test/reports",
    });
    const parsedHector = new URL(hectorUrl ?? "");
    expect(parsedHector.pathname).toBe("/missions");
    expect(parsedHector.searchParams.get("action")).toBe("attach");
    expect(parsedHector.searchParams.get("inspect")).toBe("m-7");

    const aifmUrl = buildUnleashToAifmPromoteSkillLink(suite, {
      skillSlug: "skill.audit",
      version: "0.2.0",
      returnUrl: "https://unleash.demo.ovpt.test/skills",
    });
    const parsedAifm = new URL(aifmUrl ?? "");
    expect(parsedAifm.pathname).toBe("/skills");
    expect(parsedAifm.searchParams.get("action")).toBe("publish");
    expect(parsedAifm.searchParams.get("q")).toBe("skill.audit@0.2.0");

    // B-06 contract alignment: actions/reasons sets, standalone ops-console exclusion & credential-free overrides
    expect(OVPT_ALLOWED_ACTIONS.has("import")).toBe(true);
    expect(OVPT_ALLOWED_ACTIONS.has("provision")).toBe(true);
    expect(OVPT_ALLOWED_ACTIONS.has("revoke")).toBe(true);
    expect(OVPT_ALLOWED_REASONS.has("policy")).toBe(true);
    const standaloneSuite = resolveOvptSuiteContext({
      currentApp: "unleash",
      location: { protocol: "https:", hostname: "custom-standalone.company.internal", port: "" },
      overrides: {
        "ops-console": "https://ops.company.internal",
        scribe: "https://user:pass@scribe.company.internal",
        dam: "https://dam.company.internal",
      },
    });
    expect(standaloneSuite.lane).toBe("standalone");
    expect(standaloneSuite.byId["ops-console"]).toBeUndefined();
    expect(standaloneSuite.byId.scribe).toBeUndefined();
    expect(standaloneSuite.byId.dam).toBe("https://dam.company.internal");

    expect(inferAiGuardBlockKind("Egress blocked for domain api.github.com")).toBe("egress");
    expect(inferAiGuardBlockKind("BUDGET_EXHAUSTED quota exceeded")).toBe("quota");
    expect(inferAiGuardBlockKind("awaiting_approval human validation")).toBe("approval");
  });
});

describe("M321 LEV-11 — Rail, TopBar inline creation, Mobile 390px, Empty CTAs, Workspaces, Terminals, Flat Settings", () => {
  it("TopBar crée un projet et déclenche l'ajout dossier Git inline dans le popover contexte + openShellContextSelector répare les CTA", async () => {
    const user = userEvent.setup();
    const onCreateProjectInline = vi.fn().mockResolvedValue(undefined);
    const onOpenWorkspaceModal = vi.fn();

    render(
      <TopBar
        projects={[
          {
            id: PROJ_A,
            name: "Atelier",
            description: "Principal",
            weight: 1,
            primaryRootPath: "/workspace/atlas",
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
        onCreateProjectInline={onCreateProjectInline}
        onOpenWorkspaceModal={onOpenWorkspaceModal}
        onMenu={vi.fn()}
        navExpanded
        onPalette={vi.fn()}
        theme="light"
        onTheme={vi.fn()}
        status="Connecté"
        statusClass="connected"
        diagnostics={null}
        projectsError={false}
        workspacesError={false}
        liveStatus="En direct"
      />,
    );

    // openShellContextSelector ouvre le popover contexte fermé (réparation CTA état vide)
    act(() => {
      expect(openShellContextSelector()).toBe(true);
    });
    await user.click(await screen.findByTestId("topbar-new-project-trigger"));
    const inlineForm = await screen.findByTestId("topbar-inline-create-project-form");
    const input = within(inlineForm).getByTestId("topbar-inline-project-input");
    await user.type(input, "Projet FinOps");
    await user.click(within(inlineForm).getByTestId("topbar-inline-project-submit"));
    await waitFor(() => {
      expect(onCreateProjectInline).toHaveBeenCalledWith("Projet FinOps");
    });

    // Rouvrir le popover puis cliquer + Dossier Git
    act(() => {
      expect(openShellContextSelector()).toBe(true);
    });
    await user.click(await screen.findByTestId("topbar-add-workspace-trigger"));
    expect(onOpenWorkspaceModal).toHaveBeenCalledTimes(1);
  });

  it("ShellNavigation épingle Vue d'ensemble en primaire, Paramètres en footer, et rend le contexte mobile 390px", () => {
    render(
      <ShellNavigation
        active="overview"
        narrow
        expanded
        enterpriseMode
        onSelect={vi.fn()}
        onClose={vi.fn()}
        mobileContext={
          <div data-testid="mobile-drawer-custom">
            <select data-testid="mobile-drawer-workspace-select" aria-label="Dossier">
              <option value="ws-1">/workspace/repo</option>
            </select>
          </div>
        }
      />,
    );

    const primary = screen.getByTestId("nav-primary-section");
    expect(within(primary).getByRole("tab", { name: "Vue d'ensemble" })).toBeInTheDocument();
    expect(screen.getByTestId("nav-settings-footer")).toBeInTheDocument();
    expect(screen.getByTestId("mobile-drawer-context")).toBeInTheDocument();
    expect(screen.getByTestId("mobile-drawer-custom")).toBeInTheDocument();
    expect(screen.getByTestId("mobile-drawer-workspace-select")).toBeInTheDocument();
  });

  it("WorkspacesSpace propose import de fichiers et clone Git inline sécurisé (rejette URL non-Git)", async () => {
    const user = userEvent.setup();
    const transport = new FixtureTransport({
      queries: {
        ListProjects: okQuery([{ project_id: PROJ_A, name: "Atelier", revision: 1 }]),
        ListWorkspaces: okQuery({
          items: [
            {
              workspace_id: "ws-1",
              root_path: "/workspace/atlas",
              kind: "directory",
              status: "active",
            },
          ],
          next_cursor: null,
        }),
        ListWorktrees: okQuery({
          items: [],
          object_format: "sha1",
          coverage: { status: "complete" },
        }),
        GetWorkspaceDiff: okQuery({ files: [] }),
      },
      commands: {
        DeclareWorkIntent: ({ command_id, aggregate_id }) => okReceipt(command_id, aggregate_id),
      },
    });

    const persistentWs: PersistentWorkspaceStatus = {
      workspace_id: "ws-atlas",
      tenant_id: "t-1",
      label: "Atlas",
      return_url: "https://ai-guard.demo.ovpt.test/workspaces/ws-atlas",
      guardport_mode: "broker_only",
      c14_relay_configured: true,
      model_profile_id: null,
      allow_local_api_keys: false,
      workspace_dir: "/workspace/atlas",
    };

    render(
      <RuntimeContext.Provider value={makeRuntime({ persistentWorkspace: persistentWs })}>
        <ProjectContext.Provider
          value={{
            projectId: PROJ_A,
            setProjectId: vi.fn(),
            workspace: {
              id: "ws-1",
              projectId: PROJ_A,
              rootPath: "/workspace/atlas",
              repoId: null,
              worktreeId: null,
              status: "active",
            },
          }}
        >
          <WorkspacesSpace transport={transport} />
        </ProjectContext.Provider>
      </RuntimeContext.Provider>,
    );

    await user.click(await screen.findByText(/Importer des fichiers/i));
    expect(await screen.findByTestId("workspace-inline-import-zone")).toBeInTheDocument();
    await user.click(screen.getByText(/Cloner un dépôt Git/i));
    const urlInput = await screen.findByTestId("workspace-inline-clone-url");
    await user.type(urlInput, "javascript:alert(1)");
    await user.click(screen.getByTestId("workspace-inline-clone-submit"));
    expect(screen.getByTestId("workspace-inline-clone-status")).toHaveAttribute("role", "alert");
    expect(transport.commands("DeclareWorkIntent")).toHaveLength(0);

    await user.clear(urlInput);
    await user.type(urlInput, "https://git.ovpt.test/org/finops.git");
    await user.click(screen.getByTestId("workspace-inline-clone-submit"));
    await waitFor(() => {
      expect(transport.commands("DeclareWorkIntent")).toHaveLength(1);
    });
  });

  it("TerminalsSpace acquiert automatiquement le bail à la 1re commande et expose le raccourci Sauvegardes", async () => {
    const user = userEvent.setup();
    let acquired = false;
    const transport = new FixtureTransport({
      queries: {
        ListProjects: okQuery([{ project_id: PROJ_A, name: "Atelier", revision: 2 }]),
        ListProcesses: () =>
          okQuery({
            items: [
              {
                terminal_id: TERMINAL_1,
                process_run_uuid: PROC_1,
                cwd_canonical: "/workspace/atlas",
                state: "live",
                revision: 2,
                control_revision: acquired ? 1 : 0,
                resource_fence: acquired ? 2 : 1,
                lease_id: acquired ? LEASE_1 : null,
              },
            ],
          }),
        InspectRecovery: okQuery({ items: [] }),
        SearchEvents: okQuery({ items: [] }),
        ReadTerminalLog: okQuery({ text: "ready\n", next_offset: null }),
      },
      commands: {
        AcquireTerminal: ({ command_id, aggregate_id }) => {
          acquired = true;
          return {
            ...okReceipt(command_id, aggregate_id, 1),
            result_ref: `terminal-control:${LEASE_1}`,
          };
        },
        SendTerminalInput: ({ command_id, aggregate_id }) => okReceipt(command_id, aggregate_id, 2),
      },
    });

    render(<TerminalsSpace transport={transport} selectedTerminalId={TERMINAL_1} />);
    const input = await screen.findByTestId("terminals-pty-input");
    expect(input).toBeEnabled();
    expect(screen.getByTestId("terminals-auto-lease-hint")).toBeVisible();

    await user.type(input, "ls -la{Enter}");
    await waitFor(() => {
      expect(transport.commands("AcquireTerminal")).toHaveLength(1);
      expect(transport.commands("SendTerminalInput")).toHaveLength(1);
    });
    expect(screen.getByTestId("terminals-open-settings-backups")).toBeInTheDocument();
  });

  it("SettingsSpace propose une navigation plate sans doublon Connecteurs et BudgetSettings expose presets + Tout enregistrer", async () => {
    const user = userEvent.setup();
    const transport = new FixtureTransport({
      queries: {
        ListProviderProfiles: okQuery({ profiles: [], next_after_profile_id: null }),
        ListProjects: okQuery([{ project_id: PROJ_A, name: "Atelier" }]),
        GetDaemonStatus: okQuery({
          mode: "ready",
          authority_generation: "00000000-0000-4000-8000-000000000900",
        }),
        ReadSettings: okQuery({
          revision: 1,
          effective_isolation_mode: "strict",
          execution_pool: {
            max_active_executions: 5,
            hard_max_active_executions: 32,
            control_reserve_mode: "soft",
            control_reserved_units: 1,
            control_burst_limit: 2,
            checkpoint_escalation_s: 30,
            project_weight: 1,
          },
          budget_account: {
            scope_type: "global",
            scope_id: "global",
            currency: "USD",
            limit_micros: 100_000_000,
          },
        }),
        ReadPolicySummary: okQuery({}),
        ReadGuardHealth: okQuery({
          guard_mode: "broker_only",
          health_status: "healthy",
          capabilities: [],
        }),
      },
      commands: {
        SetSettings: ({ command_id, aggregate_id }) => okReceipt(command_id, aggregate_id, 2),
      },
    });

    render(<SettingsSpace transport={transport} />);
    const flatNav = screen.getByTestId("settings-flat-nav");
    expect(within(flatNav).queryByRole("button", { name: "Connecteurs" })).toBeNull();

    await user.click(screen.getByTestId("settings-flat-item-capacity"));
    await user.click(await screen.findByTestId("budget-preset-concurrency-10"));
    await user.click(await screen.findByTestId("budget-preset-usd-100"));
    const saveAll = await screen.findByTestId("budget-save-all");
    expect(saveAll).toBeEnabled();
    await user.click(saveAll);
    await waitFor(() => {
      expect(transport.commands("SetSettings")).toHaveLength(1);
    });
  });
});

describe("M321 LEV-20 — ChatReferencePicker multi-select, ChatHistory cross-project, ChatTurnStatus AI-Guard CTA", () => {
  it("ChatReferencePicker filtre par catégorie et permet la multi-sélection en 1 ouverture", async () => {
    const user = userEvent.setup();
    const onSelectMany = vi.fn();
    const transport = new FixtureTransport({
      queries: {
        SearchSkills: okQuery({
          items: [
            {
              id: "skill.audit",
              version_id: "sv-1",
              version: 1,
              status: "published",
              summary: "Audit",
            },
          ],
        }),
        ListWorkflows: okQuery({
          items: [
            {
              workflow_id: "wf.finops",
              workflow_version_id: "wv-1",
              version: 1,
              status: "published",
            },
          ],
        }),
        SearchKnowledge: okQuery({ items: [] }),
        ListProjects: okQuery([{ project_id: PROJ_A, name: "Atelier", description: "Principal" }]),
      },
    });

    render(
      <ChatReferencePicker
        transport={transport}
        projectId={PROJ_A}
        onSelect={vi.fn()}
        onSelectMany={onSelectMany}
        onClose={vi.fn()}
      />,
    );

    expect(await screen.findByTestId("chat-ref-category-filters")).toBeInTheDocument();
    const checkboxes = await screen.findAllByRole("checkbox");
    expect(checkboxes.length).toBeGreaterThanOrEqual(2);
    const firstCheckbox = checkboxes[0];
    const secondCheckbox = checkboxes[1];
    if (!firstCheckbox || !secondCheckbox) {
      throw new Error("Expected at least two reference checkboxes");
    }
    await user.click(firstCheckbox);
    await user.click(secondCheckbox);

    const confirmBtn = screen.getByTestId("chat-ref-confirm-multi");
    expect(confirmBtn).toBeEnabled();
    await user.click(confirmBtn);
    expect(onSelectMany).toHaveBeenCalledTimes(1);
    expect(onSelectMany.mock.calls[0]?.[0]).toHaveLength(2);
  });

  it("ChatHistory recherche en mode Tous les projets et bascule de projet au clic", async () => {
    const user = userEvent.setup();
    const onSelect = vi.fn();
    const onSelectProject = vi.fn();
    const transport = new FixtureTransport({
      queries: {
        ListProjects: okQuery([
          { project_id: PROJ_A, name: "Projet Alpha" },
          { project_id: PROJ_B, name: "Projet Beta" },
        ]),
        ListConversations: ({ project_id }) =>
          okQuery({
            items:
              project_id === null
                ? [
                    {
                      conversation_id: "conv-a1",
                      project_id: PROJ_A,
                      title: "Fil Alpha",
                      state: "open",
                      revision: 1,
                      created_at_ms: 1_765_000_000_000,
                      updated_at_ms: 1_765_000_000_000,
                    },
                    {
                      conversation_id: "conv-b1",
                      project_id: PROJ_B,
                      title: "Synthese FinOps Beta",
                      state: "open",
                      revision: 1,
                      created_at_ms: 1_765_000_000_000,
                      updated_at_ms: 1_765_000_000_000,
                    },
                  ]
                : project_id === PROJ_B
                  ? [
                      {
                        conversation_id: "conv-b1",
                        project_id: PROJ_B,
                        title: "Synthese FinOps Beta",
                        state: "open",
                        revision: 1,
                        created_at_ms: 1_765_000_000_000,
                        updated_at_ms: 1_765_000_000_000,
                      },
                    ]
                  : [
                      {
                        conversation_id: "conv-a1",
                        project_id: PROJ_A,
                        title: "Fil Alpha",
                        state: "open",
                        revision: 1,
                        created_at_ms: 1_765_000_000_000,
                        updated_at_ms: 1_765_000_000_000,
                      },
                    ],
          }),
        SearchConversations: ({ project_id }) =>
          okQuery({
            items:
              project_id === PROJ_B
                ? [
                    {
                      conversation_id: "conv-b1",
                      project_id: PROJ_B,
                      title: "Synthese FinOps Beta",
                      state: "open",
                      updated_at_ms: 1_765_000_000_000,
                    },
                  ]
                : [],
          }),
      },
    });

    render(
      <ChatHistory
        id="chat-hist-m321"
        transport={transport}
        projectId={PROJ_A}
        activeId={null}
        enabled
        selectionLocked={false}
        refresh={0}
        onSelect={onSelect}
        onSelectProject={onSelectProject}
        onNew={vi.fn()}
      />,
    );

    const toggle = await screen.findByTestId("chat-history-all-projects-toggle");
    await user.click(toggle);
    const betaThread = await screen.findByText("Synthese FinOps Beta");
    await user.click(betaThread);
    expect(onSelectProject).toHaveBeenCalledWith(PROJ_B);
    expect(onSelect).toHaveBeenCalledWith("conv-b1");
  });

  it("ChatTurnStatus affiche un CTA AI-Guard contextuel et une reprise directe en cas d'échec", async () => {
    const user = userEvent.setup();
    const onDirectRetry = vi.fn();
    const transport = new FixtureTransport({});

    render(
      <RuntimeContext.Provider
        value={makeRuntime({
          persistentWorkspace: {
            workspace_id: "ws-finops",
            tenant_id: "t-1",
            label: "FinOps",
            return_url: "https://ai-guard.demo.ovpt.test/workspaces/ws-finops",
            guardport_mode: "broker_only",
            c14_relay_configured: true,
            model_profile_id: null,
            allow_local_api_keys: false,
          },
        })}
      >
        <ChatTurnStatus
          turn={{
            id: "turn-1",
            messageId: "msg-1",
            responseMessageId: null,
            invocationId: "inv-1",
            attemptId: "att-1",
            state: "failed",
            reason: "BUDGET_EXHAUSTED quota exceeded for workspace finops",
            profileId: "prof-1",
            profileVersion: 1,
            model: "qwen3-coder",
            dataLocality: "local",
            observedLocality: "local",
            latencyMs: 120,
            inputTokens: 100,
            outputTokens: 0,
          }}
          projectId={PROJ_A}
          transport={transport}
          onRefresh={vi.fn()}
          canStop={false}
          canRetry
          onRetry={vi.fn()}
          onDirectRetry={onDirectRetry}
        />
      </RuntimeContext.Provider>,
    );

    const directBtn = screen.getByTestId("chat-turn-retry-direct");
    await user.click(directBtn);
    expect(onDirectRetry).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("aiguard-block-cta-quota")).toBeInTheDocument();
  });
});

describe("M321 LEV-04 — ActionInboxDrawer unifié (4 files) & badge OvptAppSwitcher", () => {
  it("consolide Approbations, Réconciliations (preuve auto), Alertes et Décisions Missions et agit sans changer d'espace", async () => {
    const user = userEvent.setup();
    const onCountChange = vi.fn();
    const transport = new FixtureTransport({
      queries: {
        InspectRecovery: okQuery({
          items: [
            {
              action_id: ACTION_1,
              project_id: PROJ_A,
              state: "approval_required",
              revision: 2,
              summary: "Approuver appel API externe",
            },
            {
              action_id: ACTION_2,
              project_id: PROJ_A,
              state: "outcome_unknown",
              revision: 3,
              summary: "Vérifier déploiement worker",
            },
          ],
        }),
        ListAlerts: okQuery({
          items: [
            {
              alert_id: "alert-1",
              state: "open",
              severity: "danger",
              summary: "Latence critique daemon",
            },
          ],
        }),
        ListMissions: okQuery({
          items: [
            {
              mission_id: MISSION_1,
              project_id: PROJ_A,
              title: "Validation budget Q4",
              state: "awaiting_decision",
              revision: 1,
            },
          ],
        }),
        SearchEvents: okQuery({
          items: [
            {
              event_id: EVIDENCE_1,
              event_type: "ObservationRecorded",
              payload: { summary: "Deploy verified" },
            },
          ],
        }),
      },
      commands: {
        ResolveActionApproval: ({ command_id, aggregate_id }) =>
          okReceipt(command_id, aggregate_id, 3),
        ReconcileAction: ({ command_id, aggregate_id }) => okReceipt(command_id, aggregate_id, 4),
        ResolveActionOutcome: ({ command_id, aggregate_id }) =>
          okReceipt(command_id, aggregate_id, 4),
        RecordMissionDecision: ({ command_id, aggregate_id }) =>
          okReceipt(command_id, aggregate_id, 2),
      },
    });

    render(
      <RuntimeContext.Provider
        value={makeRuntime({
          dataWorkspaceScope: {
            slug: "finops",
            label: "FinOps",
            workspace_id: "ws-finops",
            allow_public_workspace_read: true,
            confined: true,
            authorized_workspaces: ["finops"],
          },
        })}
      >
        <ActionInboxDrawer
          transport={transport}
          projectId={PROJ_A}
          enabled
          onCountChange={onCountChange}
        />
      </RuntimeContext.Provider>,
    );

    const trigger = screen.getByTestId("topbar-action-inbox-trigger");
    await waitFor(() => {
      expect(onCountChange).toHaveBeenCalledWith(4);
    });
    expect(trigger).toHaveTextContent("4");

    await user.click(trigger);
    const drawer = await screen.findByTestId("action-inbox-drawer");
    expect(drawer).toBeInTheDocument();
    // #29 visual polish: overlay is portaled directly under document.body to escape .project-topbar backdrop-filter stacking
    expect(screen.getByTestId("action-inbox-overlay").parentElement).toBe(document.body);

    // 1. Approbation via puce motif rapide
    const approvalCard = screen.getByTestId(`action-inbox-approval-${ACTION_1}`);
    const quickChip = approvalCard.querySelector<HTMLButtonElement>(".action-inbox-chip");
    if (!quickChip) {
      throw new Error("Expected quick approval reason chip");
    }
    await user.click(quickChip);
    await user.click(screen.getByTestId(`inbox-approve-${ACTION_1}`));
    await waitFor(() => {
      expect(transport.commands("ResolveActionApproval")).toHaveLength(1);
    });

    // 2. Réconciliation avec preuve auto-suggérée
    await user.click(screen.getByTestId("action-inbox-tab-reconciliations"));
    expect(await screen.findByTestId(`inbox-suggested-proof-${ACTION_2}`)).toHaveTextContent(
      "Deploy verified",
    );
    await user.click(screen.getByTestId(`inbox-reconcile-confirm-${ACTION_2}`));
    await waitFor(() => {
      expect(transport.commands("ReconcileAction")).toHaveLength(1);
    });

    // 3. Décision Mission
    await user.click(screen.getByTestId("action-inbox-tab-missions"));
    const missionCard = await screen.findByTestId(`action-inbox-mission-${MISSION_1}`);
    await user.type(within(missionCard).getByRole("textbox"), "Budget Q4 validé");
    await user.click(screen.getByTestId(`inbox-mission-decide-${MISSION_1}`));
    await waitFor(() => {
      expect(transport.commands("RecordMissionDecision")).toHaveLength(1);
    });
  });

  it("OvptAppSwitcher affiche le badge compteur en attente (LEV-04)", () => {
    render(
      <OvptAppSwitcher
        currentApp="unleash"
        pendingCount={7}
        t={t}
        overrides={{
          dam: "https://dam.demo.ovpt.test",
          "ai-guard": "https://ai-guard.demo.ovpt.test",
        }}
      />,
    );
    expect(screen.getByTestId("ovpt-app-switcher-badge")).toHaveTextContent("7");
  });
});

describe("M321 LEV-13, LEV-18, LEV-09, LEV-07, LEV-01 — Workflows unifiés, Studio, Knowledge OAuth, Reports DAM/Hector", () => {
  it("WorkflowsSpace fusionne les entrées en 3 onglets + sélecteur de mode + import/validation CSV inline dans le Wizard", async () => {
    const user = userEvent.setup();
    const transport = new FixtureTransport({
      queries: {
        ListProjects: okQuery([{ project_id: PROJ_A, name: "Atelier" }]),
        ListRuns: okQuery({
          project_id: PROJ_A,
          coverage: { status: "complete" },
          items: [],
          next_cursor: null,
        }),
        ListWorkflows: okQuery({ items: [], next_cursor: null }),
        ListGuidedTemplates: okQuery({ items: [] }),
        ListProviderProfiles: okQuery({ profiles: [], next_after_profile_id: null }),
      },
    });

    render(
      <ProjectContext.Provider
        value={{ projectId: PROJ_A, setProjectId: vi.fn(), workspace: null }}
      >
        <WorkflowsSpace transport={transport} />
      </ProjectContext.Provider>,
    );

    // 3 onglets primaires unifiés
    expect(screen.getByRole("button", { name: "Exécutions" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Modèles & Brouillons" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Journal" })).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Modèles & Brouillons" }));
    expect(screen.getByTestId("workflow-unified-mode-switch")).toBeInTheDocument();
    expect(screen.getByTestId("workflow-mode-drafts")).toBeInTheDocument();
    expect(screen.getByTestId("workflow-mode-automations")).toBeInTheDocument();

    // Import & validation CSV inline dans WorkflowCreationWizard
    render(
      <WorkflowCreationWizard
        isOpen
        onClose={vi.fn()}
        transport={transport}
        initialProjectId={PROJ_A}
        onCreated={vi.fn()}
      />,
    );
    await user.click(screen.getByTestId("workflow-wizard-next"));
    const csvInput = screen.getByTestId("workflow-inline-csv-input");
    const csvFile = new File(["id,montant,devise\n1,120,EUR\n2,340,EUR\n"], "factures.csv", {
      type: "text/csv",
    });
    await user.upload(csvInput, csvFile);
    expect(await screen.findByTestId("workflow-inline-csv-valid")).toHaveTextContent(
      "factures.csv",
    );
  });

  it("WorkflowDraftsSection enchaîne Enregistrer → Valider → Publier → Lancer en 1 clic et affiche le fil d'Ariane retour Chat", async () => {
    const user = userEvent.setup();
    const onNavigateRuns = vi.fn();
    const expectedDigest = `sha256:${"a".repeat(64)}`;
    let reportId = "";
    const transport = new FixtureTransport({
      queries: {
        ListWorkflows: okQuery({ items: [], next_cursor: null }),
        ListRuns: okQuery({
          project_id: PROJ_A,
          coverage: { status: "complete" },
          items: [],
          next_cursor: null,
        }),
        GetWorkflowValidation: (req) => {
          expect(req.payload.validation_report_id).toBe(reportId);
          return okQuery({
            project_id: PROJ_A,
            draft_id: DRAFT_1,
            draft_revision: 1,
            validation_report_id: reportId,
            status: "valid",
            normalized_digest: expectedDigest,
          });
        },
      },
      commands: {
        CreateWorkflowDraft: ({ command_id, aggregate_id }) =>
          okReceipt(command_id, aggregate_id, 1),
        ValidateWorkflowDraft: ({ command_id, aggregate_id }) => {
          reportId = aggregate_id;
          return {
            ...okReceipt(command_id, aggregate_id, 1),
            result_ref: `workflow-validation:${aggregate_id}`,
          };
        },
        PublishWorkflowVersion: ({ command_id, aggregate_id }) =>
          okReceipt(command_id, aggregate_id, 1),
      },
    });

    render(
      <WorkflowDraftsSection
        transport={transport}
        projectId={PROJ_A}
        initialIntent="Rapprocher les écritures"
        intentRequest={1}
        sourceRef="msg-chat-1"
        onNavigateRuns={onNavigateRuns}
        initialSnapshot={{
          draftId: DRAFT_1,
          draftRevision: 1,
          draftSource: JSON.stringify({
            schema_version: "unleash.workflow.v1.2",
            workflow_id: "wf.finops",
            version: 1,
            name: "FinOps",
            model_policy: "forbidden",
            bindings: {},
            budget: {
              max_duration_seconds: 60,
              max_step_activations: 1,
              max_llm_calls: 0,
              max_output_tokens: 0,
              max_cost_microusd: 0,
              max_agent_executions: 0,
              max_concurrent_action_executions: 0,
            },
            body: { id: "root", kind: "fail", code: "DONE", message: "ok" },
            completion: { success_when: { op: "exists", path: "/results/root/status" } },
          }),
          workflowId: "wf.finops",
          expectedPrevVersion: 0,
          dirty: false,
          stage: "review",
          intent: "Rapprocher les écritures",
          intentSource: "msg-chat-1",
        }}
      />,
    );

    const pipelineBtn = await screen.findByTestId("workflow-one-click-pipeline");
    await user.click(pipelineBtn);
    await waitFor(() => {
      expect(transport.commands("ValidateWorkflowDraft")).toHaveLength(1);
      expect(transport.commands("PublishWorkflowVersion")).toHaveLength(1);
      expect(transport.commands("PublishWorkflowVersion")[0]?.request.payload).toMatchObject({
        validation_report_id: reportId,
        normalized_digest: expectedDigest,
      });
      expect(onNavigateRuns).toHaveBeenCalledTimes(1);
    });
  });

  it("SkillDraftEditor réalise la découverte inline, Vérifier & Publier et promeut vers le catalogue AIFM (LEV-18)", async () => {
    const user = userEvent.setup();
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          status: "promoted",
          mode: "server_bridge",
          contract: {
            skill_slug: "skill.relecture",
            version: "0.1.0",
            source_app: "unleash",
            manifest: { name: "skill.relecture" },
          },
          correlation_id: "corr-1",
          audited_at: "2026-12-30T18:00:00Z",
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );
    vi.stubGlobal("fetch", fetchMock);

    const transport = new FixtureTransport({
      queries: {
        ListProjects: okQuery([{ project_id: PROJ_A, name: "Atelier" }]),
        SearchKnowledge: okQuery({ items: [] }),
        GetEvaluationReport: okQuery({ status: "passed" }),
      },
      commands: {
        CreateSkillDraft: ({ command_id, aggregate_id }) => okReceipt(command_id, aggregate_id, 1),
        DiscoverResources: ({ command_id, aggregate_id }) => okReceipt(command_id, aggregate_id, 1),
        RecordDiscoveryDecision: ({ command_id, aggregate_id }) =>
          okReceipt(command_id, aggregate_id, 1),
        ValidateSkill: ({ command_id, aggregate_id }) => okReceipt(command_id, aggregate_id, 1),
        PublishSkillVersion: ({ command_id, aggregate_id }) =>
          okReceipt(command_id, aggregate_id, 1),
      },
    });

    render(
      <RuntimeContext.Provider value={makeRuntime()}>
        <SkillDraftEditor
          draftId={DRAFT_1}
          transport={transport}
          projectId={PROJ_A}
          onChange={vi.fn()}
        />
      </RuntimeContext.Provider>,
    );

    await user.click(screen.getByText("Nouvelle compétence", { selector: "summary" }));
    await user.click(screen.getByRole("button", { name: "Créer le brouillon" }));

    // Découverte anti-doublon inline
    await user.click(await screen.findByTestId("skill-inline-discovery-btn"));
    await waitFor(() => {
      expect(transport.commands("DiscoverResources")).toHaveLength(1);
      expect(transport.commands("RecordDiscoveryDecision")).toHaveLength(1);
    });

    // Promotion vers catalogue AIFM (LEV-18)
    await user.click(screen.getByTestId("skill-promote-aifm-btn"));
    expect(await screen.findByTestId("skill-promote-aifm-status")).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledWith(
      expect.stringContaining("/api/v1/command/PromoteSkillToAifm"),
      expect.objectContaining({ method: "POST" }),
    );
    const rawBody = fetchMock.mock.calls[0]?.[1]?.body;
    const body = JSON.parse(typeof rawBody === "string" ? rawBody : "{}") as Record<
      string,
      unknown
    >;
    expect(body).toMatchObject({
      skill_slug: "skill.relecture",
      source_app: "unleash",
    });
  });

  it("KnowledgeSpace détecte un connecteur expiré et permet le renouvellement OAuth sur place + Utiliser dans le Chat", async () => {
    const user = userEvent.setup();
    const transport = new FixtureTransport({
      queries: {
        ListProjects: okQuery([{ project_id: PROJ_A, name: "Atelier" }]),
        ListConnectorAccounts: okQuery({
          accounts: [
            {
              account_id: "acc-notion-1",
              provider: "notion",
              status: "expired",
              display_name: "Notion Prod",
            },
          ],
        }),
        SearchKnowledge: okQuery({
          items: [
            {
              entry_id: "ke-1",
              title: "Guide FinOps",
              entry_kind: "document",
              summary: "Procedures budget",
              freshness: "fresh",
              provenance: { source_kind: "aifm_index", source_ref: "doc-1" },
            },
          ],
        }),
      },
      commands: {
        ConnectAccount: ({ command_id, aggregate_id }) => okReceipt(command_id, aggregate_id, 2),
      },
    });

    render(
      <RuntimeContext.Provider
        value={makeRuntime({
          dataWorkspaceScope: {
            slug: "finops",
            label: "FinOps",
            workspace_id: "ws-finops",
            allow_public_workspace_read: true,
            confined: true,
            authorized_workspaces: ["finops"],
          },
        })}
      >
        <KnowledgeSpace transport={transport} />
      </RuntimeContext.Provider>,
    );

    await user.click(await screen.findByText(/Documents connectés/i));
    expect(await screen.findByTestId("knowledge-connector-reauth-banner")).toBeInTheDocument();
    await user.click(screen.getByTestId("knowledge-connector-renew-btn-acc-notion-1"));
    await waitFor(() => {
      expect(transport.commands("ConnectAccount")).toHaveLength(1);
    });
    expect(screen.getByTestId("knowledge-use-in-chat-ke-1")).toBeInTheDocument();
  });

  it("PersistentWorkspaceBanner expose le badge cliquable Confiné par AI-Guard avec &return= (LEV-09)", () => {
    window.history.replaceState(null, "", "/chat");
    const status: PersistentWorkspaceStatus = {
      workspace_id: "ws-finops-01",
      tenant_id: "tenant-1",
      label: "FinOps",
      return_url: "https://ai-guard.demo.ovpt.test/workspaces/ws-finops-01",
      guardport_mode: "broker_only",
      c14_relay_configured: true,
      model_profile_id: "prof-1",
      allow_local_api_keys: false,
      data_workspace_slug: "finops",
      workspace_dir: "/workspace/finops",
    };
    render(
      <RuntimeContext.Provider
        value={makeRuntime({
          persistentWorkspace: status,
          remoteSession: {
            authenticated: true,
            auth_mode: "trusted_proxy",
            remote_mode: true,
            read_only: false,
            actor_label: "alice",
            csrf_token: "csrf-test",
            unauthenticated_remote_warning: false,
            secure_context_required_for_clipboard: false,
            capabilities: { secret_write_only: true, remote_oauth: true },
            persistent_workspace: status,
          },
        })}
      >
        <PersistentWorkspaceBanner workspace={status} connected />
      </RuntimeContext.Provider>,
    );

    const confinedLink = screen.getByTestId("persistent-workspace-badge");
    expect(confinedLink.tagName).toBe("A");
    const href = confinedLink.getAttribute("href") ?? "";
    expect(href).toContain("return=");
  });

  it("ReportsSpace expose Comparer N-1, Déposer dans DAM/Scribe (LEV-01), Remonter dans Hector (LEV-07), Chat et Journal", async () => {
    const user = userEvent.setup();
    const fetchMock = vi.fn<typeof fetch>().mockImplementation((input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/api/v1/command/SendArtifactToHector")) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              status: "ingested",
              mode: "server_bridge",
              artifact_id: "hec-art-42",
              mission_id: REPORT_1,
              title: "Rapport Q4",
              hector_params: {
                from: "unleash",
                action: "attach",
                inspect: REPORT_1,
                q: "Rapport Q4",
              },
              correlation_id: "c-2",
              audited_at: "2026-12-30T18:01:00Z",
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          ),
        );
      }
      return Promise.resolve(
        new Response(
          JSON.stringify({
            status: "published",
            mode: "server_bridge",
            asset_id: "dam-asset-77",
            dam_workspace_id: PROJ_A,
            title: "Rapport Q4",
            format: "md",
            scribe_params: { from: "unleash", action: "publish", q: "Rapport Q4", ws: PROJ_A },
            correlation_id: "c-1",
            audited_at: "2026-12-30T18:00:00Z",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      );
    });
    vi.stubGlobal("fetch", fetchMock);

    const transport = new FixtureTransport({
      queries: {
        ListProjects: okQuery([{ project_id: PROJ_A, name: "Atelier" }]),
        ListReports: okQuery({
          items: [
            {
              report_id: REPORT_1,
              title: "Rapport Q4",
              scope: "mission",
              mission_id: "mission-q4-1",
              status: "ready",
              revision: 1,
            },
            {
              report_id: REPORT_2,
              title: "Rapport Q3",
              scope: "project",
              status: "ready",
              revision: 1,
            },
          ],
          next_cursor: null,
        }),
        GetReportSnapshot: okQuery({
          report_id: REPORT_1,
          title: "Rapport Q4",
          scope: "project",
          status: "ready",
          sections: [],
        }),
        CompareReports: okQuery({ entries: [], missing_sections: [], truncated: false }),
        SearchAutomations: okQuery({ items: [], next_cursor: null }),
      },
    });

    render(
      <RuntimeContext.Provider value={makeRuntime()}>
        <ReportsSpace transport={transport} />
      </RuntimeContext.Provider>,
    );

    expect(await screen.findByTestId("report-compare-previous")).toBeInTheDocument();
    expect(screen.getByTestId("report-discuss-chat")).toBeInTheDocument();
    expect(screen.getByTestId("report-inspect-timeline")).toBeInTheDocument();

    await user.click(screen.getByTestId("publish-artifact-dam-btn"));
    expect(await screen.findByTestId("report-dam-publish-status")).toHaveTextContent(
      "dam-asset-77",
    );
    expect(fetchMock).toHaveBeenCalledWith(
      expect.stringContaining("/api/v1/command/PublishArtifactToDam"),
      expect.objectContaining({ method: "POST" }),
    );

    // W-04: Remonter dans la mission Hector via SendArtifactToHector
    await user.click(screen.getByTestId("report-send-to-hector"));
    expect(await screen.findByTestId("report-hector-ingest-status")).toHaveTextContent(
      "hec-art-42",
    );
    expect(fetchMock).toHaveBeenCalledWith(
      expect.stringContaining("/api/v1/command/SendArtifactToHector"),
      expect.objectContaining({ method: "POST" }),
    );
  });

  it("AiGuardBlockCta ne hardcode aucune URL et inclut from=unleash et return=", () => {
    render(
      <RuntimeContext.Provider
        value={makeRuntime({
          persistentWorkspace: {
            workspace_id: "ws-1",
            tenant_id: "t-1",
            label: "WS 1",
            return_url: "https://ai-guard.demo.ovpt.test/workspaces/ws-1",
            guardport_mode: "broker_only",
            c14_relay_configured: true,
            model_profile_id: null,
            allow_local_api_keys: false,
            workspace_dir: "/workspace",
          },
        })}
      >
        <AiGuardBlockCta kind="egress" domain="api.openai.com" />
      </RuntimeContext.Provider>,
    );
    const link = screen.getByTestId("aiguard-block-cta-egress");
    const parsed = new URL(link.getAttribute("href") ?? "");
    expect(parsed.origin).toBe("https://ai-guard.demo.ovpt.test");
    expect(parsed.pathname).toBe("/egress");
    expect(parsed.searchParams.get("from")).toBe("unleash");
    expect(parsed.searchParams.get("domain")).toBe("api.openai.com");
    expect(parsed.searchParams.get("return")).toBeTruthy();
  });

  it("DIAGNOSTIC_IPC_MODE_KEY active/désactive proprement le mode diagnostic IPC", () => {
    writeDiagnosticIpcModePreference(true);
    expect(window.localStorage.getItem(DIAGNOSTIC_IPC_MODE_KEY)).toBe("1");
    expect(readDiagnosticIpcModePreference()).toBe(true);
    writeDiagnosticIpcModePreference(false);
    expect(window.localStorage.getItem(DIAGNOSTIC_IPC_MODE_KEY)).toBeNull();
    expect(readDiagnosticIpcModePreference()).toBe(false);
  });
});
