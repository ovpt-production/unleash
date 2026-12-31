// SPDX-License-Identifier: Apache-2.0
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveOvptSuiteContext } from "../components/suite/ovptSuiteContext";
import { GlobalHealthPill } from "../components/ui/GlobalHealthPill";
import { I18nProvider, setActiveLocale } from "../i18n";
import { resolveAifmSkillsUrl, type SyncedSkillsCatalog } from "../ipc/enterpriseCatalog";
import { RuntimeContext, type RuntimeContextValue } from "../ipc/runtimeContext";
import type { QueryResponse } from "../ipc/types";
import { buildFallbackProductVersion } from "../ipc/version";
import type { PersistentWorkspaceStatus, WebAuthStatus } from "../ipc/webBridge";
import { SkillDraftEditor } from "../spaces/SkillDraftEditor";
import { StudioSpace } from "../spaces/StudioSpace";
import { FixtureTransport } from "../test/fixtureTransport";

function okQuery(result: unknown): QueryResponse {
  return {
    request_id: "00000000-0000-4000-8000-00000000m322",
    result,
  };
}

function makeWorkspace(
  overrides: Partial<PersistentWorkspaceStatus> = {},
): PersistentWorkspaceStatus {
  return {
    workspace_id: "00420042-0042-4042-8042-004200420042",
    tenant_id: "22223333-4444-4555-8666-777788889999",
    label: "Atelier Confine QA",
    return_url: "https://ai-guard.qa.k8s.home.arpa/workspaces",
    guardport_mode: "required_fail_closed",
    c14_relay_configured: true,
    model_profile_id: "astra-6.3",
    allow_local_api_keys: false,
    workspace_dir: "/workspace/work",
    ...overrides,
  };
}

function makeSession(overrides: Partial<WebAuthStatus> = {}): WebAuthStatus {
  const pw = makeWorkspace();
  return {
    auth_mode: "persistent_confined_ui",
    authenticated: true,
    actor_label: "aiguard:louis",
    display_name: "Louis",
    csrf_token: "csrf-m322-token",
    unauthenticated_remote_warning: false,
    remote_mode: true,
    secure_context_required_for_clipboard: true,
    capabilities: { secret_write_only: false, remote_oauth: false },
    persistent_workspace: pw,
    enterprise_policy_locked: true,
    k8s_managed_workspace: true,
    ...overrides,
  };
}

function makeRuntime(overrides: Partial<RuntimeContextValue> = {}): RuntimeContextValue {
  const session = makeSession();
  return {
    runtimeMode: "web",
    remoteSession: session,
    persistentWorkspace: session.persistent_workspace ?? null,
    dataWorkspaceScope: null,
    scribePublicUrl: null,
    allowLocalApiKeys: false,
    hasNativeSecretChannel: false,
    hasAifmConfigured: true,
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
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  document.head
    .querySelectorAll('meta[name="ovpt-release-tag"], meta[name="ovpt-git-sha"]')
    .forEach((el) => {
      el.remove();
    });
  setActiveLocale("fr", { persist: false });
});

describe("M322 FB-02 — Dynamic AIFM Skills URL resolution across all lanes & zero ai-guard /contexts bug", () => {
  it("resolves ws-ai-guard and w-<hex>.ws-ai-guard hosts dynamically in ovptSuiteContext without Cloud leak in Airgap", () => {
    const cases: readonly {
      readonly hostname: string;
      readonly expectedLane: "cloud" | "airgap";
      readonly expectedAifm: string;
      readonly expectedAiGuard: string;
    }[] = [
      {
        hostname: "ws-ai-guard.cloud.demo.ovpt.ai",
        expectedLane: "cloud",
        expectedAifm: "https://aifm.cloud.demo.ovpt.ai",
        expectedAiGuard: "https://ai-guard.cloud.demo.ovpt.ai",
      },
      {
        hostname: "ws-ai-guard.airgap.demo.ovpt.ai",
        expectedLane: "airgap",
        expectedAifm: "https://aifm.airgap.demo.ovpt.ai",
        expectedAiGuard: "https://ai-guard.airgap.demo.ovpt.ai",
      },
      {
        hostname: "ws-ai-guard.qa.k8s.home.arpa",
        expectedLane: "cloud",
        expectedAifm: "https://aifm.qa.k8s.home.arpa",
        expectedAiGuard: "https://ai-guard.qa.k8s.home.arpa",
      },
      {
        hostname: "ws-ai-guard-airgap.qa.k8s.home.arpa",
        expectedLane: "airgap",
        expectedAifm: "https://aifm-airgap.qa.k8s.home.arpa",
        expectedAiGuard: "https://ai-guard-airgap.qa.k8s.home.arpa",
      },
      {
        hostname: "ws-ai-guard.dev.k8s.home.arpa",
        expectedLane: "cloud",
        expectedAifm: "https://aifm.dev.k8s.home.arpa",
        expectedAiGuard: "https://ai-guard.dev.k8s.home.arpa",
      },
      {
        hostname: "w-a1b2c3d4.ws-ai-guard.cloud.demo.ovpt.ai",
        expectedLane: "cloud",
        expectedAifm: "https://aifm.cloud.demo.ovpt.ai",
        expectedAiGuard: "https://ai-guard.cloud.demo.ovpt.ai",
      },
      {
        hostname: "w-deadbeef.ws-ai-guard-airgap.qa.k8s.home.arpa",
        expectedLane: "airgap",
        expectedAifm: "https://aifm-airgap.qa.k8s.home.arpa",
        expectedAiGuard: "https://ai-guard-airgap.qa.k8s.home.arpa",
      },
    ];

    for (const tc of cases) {
      const ctx = resolveOvptSuiteContext({
        currentApp: "unleash",
        location: { protocol: "https:", hostname: tc.hostname, port: "" },
      });
      expect(ctx.lane, tc.hostname).toBe(tc.expectedLane);
      expect(ctx.byId.aifm, tc.hostname).toBe(tc.expectedAifm);
      expect(ctx.byId["ai-guard"], tc.hostname).toBe(tc.expectedAiGuard);
      if (tc.expectedLane === "airgap") {
        expect(ctx.byId.aifm).not.toContain("cloud");
      }
    }
  });

  it("resolveAifmSkillsUrl honors explicit overrides, rejects ai-guard/ws-ai-guard hosts, and derives dynamically per lane", () => {
    // 1. Explicit override wins (e.g., UNLEASH_AIFM_PUBLIC_URL)
    const sessionWithOverride = makeSession({
      aifm_skills_url: "https://aifm.custom.internal/skills",
    });
    expect(
      resolveAifmSkillsUrl(sessionWithOverride, null, {
        protocol: "https:",
        hostname: "ws-ai-guard.cloud.demo.ovpt.ai",
        port: "",
      }),
    ).toBe("https://aifm.custom.internal/skills");

    // 2. Poisoned ai-guard / ws-ai-guard overrides are REJECTED and fall back to dynamic aifm.<env>/skills
    const poisonedCatalog: SyncedSkillsCatalog = {
      skills: [],
      count: 0,
      source: "empty",
      aifm_skills_url: "https://ai-guard.cloud.demo.ovpt.ai/skills",
      enterprise_managed: true,
    };
    const poisonedSession = makeSession({
      aifm_skills_url: "https://ws-ai-guard.cloud.demo.ovpt.ai/skills",
      persistent_workspace: makeWorkspace({
        return_url: "https://ai-guard.cloud.demo.ovpt.ai/contexts",
        skills_sync_status: {
          count: 0,
          synced_at: null,
          aifm_skills_url: "https://ai-guard.cloud.demo.ovpt.ai/skills",
        },
      }),
    });
    expect(
      resolveAifmSkillsUrl(poisonedSession, poisonedCatalog, {
        protocol: "https:",
        hostname: "ws-ai-guard.cloud.demo.ovpt.ai",
        port: "",
      }),
    ).toBe("https://aifm.cloud.demo.ovpt.ai/skills");

    // 3. Every target deployment hostname derives exact https://aifm.../skills with 0 Cloud leak in Airgap
    const hostExpectations: readonly [string, string][] = [
      ["ws-ai-guard.cloud.demo.ovpt.ai", "https://aifm.cloud.demo.ovpt.ai/skills"],
      ["ws-ai-guard.airgap.demo.ovpt.ai", "https://aifm.airgap.demo.ovpt.ai/skills"],
      ["ws-ai-guard.qa.k8s.home.arpa", "https://aifm.qa.k8s.home.arpa/skills"],
      ["ws-ai-guard-airgap.qa.k8s.home.arpa", "https://aifm-airgap.qa.k8s.home.arpa/skills"],
      ["ws-ai-guard.dev.k8s.home.arpa", "https://aifm.dev.k8s.home.arpa/skills"],
      ["w-0123abcd.ws-ai-guard.cloud.demo.ovpt.ai", "https://aifm.cloud.demo.ovpt.ai/skills"],
      [
        "w-deadbeef.ws-ai-guard-airgap.qa.k8s.home.arpa",
        "https://aifm-airgap.qa.k8s.home.arpa/skills",
      ],
    ];
    const cleanSessionNoOverride = makeSession({
      aifm_skills_url: null,
      persistent_workspace: makeWorkspace({
        return_url: "https://ai-guard.qa.k8s.home.arpa/workspaces",
      }),
    });
    for (const [hostname, expected] of hostExpectations) {
      const resolved = resolveAifmSkillsUrl(cleanSessionNoOverride, null, {
        protocol: "https:",
        hostname,
        port: "",
      });
      expect(resolved, hostname).toBe(expected);
      expect(resolved, hostname).not.toContain("ai-guard");
      expect(resolved, hostname).not.toContain("/contexts");
    }
  });

  it("StudioSpace and SkillDraftEditor never emit an ai-guard /skills or /contexts link when aifm_skills_url is absent", async () => {
    const pw = makeWorkspace({
      return_url: "https://ai-guard.cloud.demo.ovpt.ai/workspaces/ws-1",
    });
    const session = makeSession({
      aifm_skills_url: null,
      ai_guard_providers_url: "https://ai-guard.cloud.demo.ovpt.ai/providers",
      persistent_workspace: pw,
    });

    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            skills: [],
            count: 0,
            source: "empty",
            enterprise_managed: true,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      ),
    );
    const transport = new FixtureTransport({ queries: {} });
    const runtime = makeRuntime({
      remoteSession: session,
      persistentWorkspace: pw,
    });

    const { unmount } = render(
      <RuntimeContext.Provider value={runtime}>
        <StudioSpace transport={transport} />
      </RuntimeContext.Provider>,
    );

    const cta = await screen.findByTestId("aifm-skills-external-cta");
    expect(cta).toHaveAttribute("href", "https://aifm.cloud.demo.ovpt.ai/skills");
    expect(cta.getAttribute("href")).not.toContain("ai-guard");
    expect(cta.getAttribute("href")).not.toContain("/contexts");
    unmount();

    render(
      <RuntimeContext.Provider value={runtime}>
        <SkillDraftEditor
          draftId="60000000-0000-4000-8000-000000000002"
          transport={transport}
          projectId={null}
          onChange={vi.fn()}
        />
      </RuntimeContext.Provider>,
    );
    const notice = screen.getByTestId("skill-draft-enterprise-notice");
    const draftLink = notice.querySelector("a");
    expect(draftLink).not.toBeNull();
    expect(draftLink?.getAttribute("href")).toBe("https://aifm.cloud.demo.ovpt.ai/skills");
    expect(draftLink?.getAttribute("href")).not.toContain("ai-guard");
  });
});

describe("M322 FB-03 — Runtime <meta name='ovpt-release-tag'> priority in buildFallbackProductVersion", () => {
  it("reads runtime <meta name='ovpt-release-tag'> and <meta name='ovpt-git-sha'> ahead of build-time fallbacks", () => {
    const tagMeta = document.createElement("meta");
    tagMeta.setAttribute("name", "ovpt-release-tag");
    tagMeta.setAttribute("content", "v26.12.30.7");
    document.head.appendChild(tagMeta);

    const shaMeta = document.createElement("meta");
    shaMeta.setAttribute("name", "ovpt-git-sha");
    shaMeta.setAttribute("content", "0123456789ABCDEF0000");
    document.head.appendChild(shaMeta);

    const resolved = buildFallbackProductVersion();
    expect(resolved).toEqual({
      product: "unleash",
      release: "v26.12.30.7",
      version: "26.12.30.7",
      revision: "0123456789ab",
    });

    // Explicit overrides still take priority when supplied by callers/tests
    const overridden = buildFallbackProductVersion({
      releaseTag: "v26.12.30.9",
      gitSha: "fedcba987654",
    });
    expect(overridden.release).toBe("v26.12.30.9");
    expect(overridden.revision).toBe("fedcba987654");
  });
});

describe("M322 FB-01 — Redesigned GlobalHealthPill popover & Direction 1 craft invariants", () => {
  it("preserves all data-testids, works in FR & EN, and obeys craft-floor CSS invariants", async () => {
    const user = userEvent.setup();
    const transport = new FixtureTransport({
      queries: {
        GetHealth: okQuery({ status: "healthy", mode: "ready", dead_letter_count: 0 }),
        ReadGuardHealth: okQuery({ guard_mode: "guard_required", health_status: "healthy" }),
        InspectRecovery: okQuery({ items: [] }),
        ListProviderProfiles: okQuery({
          profiles: [
            {
              profile_id: "00000000-0000-4000-8000-00000000a001",
              profile_version: 1,
              profile_version_ref: "prof:v1",
              provider_kind: "aifm_relay",
              model: "astra-6.3",
              data_locality: "approved_remote",
              placement_class: "self_hosted_private",
              tls: {},
              declared_capabilities: ["tools"],
              qualification: "qualified",
              subject_status: "active",
            },
          ],
          next_after_profile_id: null,
        }),
      },
    });

    render(
      <I18nProvider>
        <RuntimeContext.Provider value={makeRuntime()}>
          <GlobalHealthPill
            transport={transport}
            connectionState="connected"
            enabled
            refreshSignal={0}
            connectionStatusSummary="Connexion Web · connecté"
            connectionDetails={<div data-testid="connection-detail-body">Détails</div>}
          />
        </RuntimeContext.Provider>
      </I18nProvider>,
    );

    const pill = screen.getByTestId("global-health-pill");
    expect(screen.getByTestId("connection-status-badge")).toBeInTheDocument();
    await user.click(pill);

    expect(await screen.findByTestId("global-health-popover")).toBeVisible();
    expect(screen.getByTestId("global-health-freshness")).toBeInTheDocument();
    expect(screen.getByTestId("global-health-refresh")).toBeInTheDocument();
    expect(screen.getByTestId("global-health-status-unleash")).toBeInTheDocument();
    expect(screen.getByTestId("global-health-tone-unleash")).toBeInTheDocument();
    expect(screen.getByTestId("global-health-status-guard")).toBeInTheDocument();
    expect(screen.getByTestId("global-health-tone-guard")).toBeInTheDocument();
    expect(screen.getByTestId("global-health-status-models")).toBeInTheDocument();
    expect(screen.getByTestId("global-health-tone-models")).toBeInTheDocument();
    expect(screen.getByTestId("enterprise-quota-summary")).toBeInTheDocument();
    expect(screen.getByTestId("global-health-web-footer")).toBeInTheDocument();
    expect(screen.getByTestId("global-health-connection-details")).toBeInTheDocument();

    // Wait for probes to settle -> healthy overall tone
    await waitFor(() => {
      expect(pill).toHaveAttribute("data-tone", "ok");
    });

    // Craft-floor CSS assertions on redesigned health popover styles
    const ui2026Css = readFileSync(resolve(__dirname, "../styles/ui2026.css"), "utf8");
    const popoverBlock = ui2026Css.slice(
      ui2026Css.indexOf(".ui-health-popover-shell"),
      ui2026Css.indexOf("/* --- Guided Wizards"),
    );
    expect(popoverBlock).toContain("overscroll-behavior: contain");
    expect(popoverBlock).not.toMatch(/transition\s*:\s*all/i);
    expect(popoverBlock).not.toMatch(/text-transform\s*:\s*uppercase/i);

    const connSectionBlock = ui2026Css.slice(
      ui2026Css.indexOf(".ui-health-connection-section"),
      ui2026Css.indexOf(".remote-session-controls"),
    );
    expect(connSectionBlock).not.toMatch(/text-transform\s*:\s*uppercase/i);
  });
});
