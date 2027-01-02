// SPDX-License-Identifier: Apache-2.0

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CloudProviderProfileForm } from "../components/CloudProviderProfileForm";
import { LocalProviderProfileForm } from "../components/LocalProviderProfileForm";
import { ProviderProfilesPanel } from "../components/ProviderProfilesPanel";
import { ModelCostComparisonChart } from "../components/charts/ModelCostComparisonChart";
import { AiLogicAssistModal } from "../components/ui/AiLogicAssistModal";
import { PROVIDER_WIZARD_PRESETS, inferModelCapabilities } from "../components/ui/modelCatalog";
import { ProviderSetupWizard } from "../components/wizards/ProviderSetupWizard";
import { RemoteAccessWizard } from "../components/wizards/RemoteAccessWizard";
import {
  fetchDynamicModels,
  fetchSyncedSkills,
  isEnterprisePolicyLocked,
  isK8sManagedWorkspace,
  syncAifmSkills,
  type DynamicModelCatalogResponse,
  type SyncedSkillsCatalog,
} from "../ipc/enterpriseCatalog";
import { RuntimeContext, type RuntimeContextValue } from "../ipc/runtimeContext";
import type { CommandReceipt, QueryResponse } from "../ipc/types";
import type { PersistentWorkspaceStatus, WebAuthStatus } from "../ipc/webBridge";
import { ChatSpace } from "../spaces/ChatSpace";
import { ConnectorsSpace } from "../spaces/ConnectorsSpace";
import { RegistryPreview } from "../spaces/RegistryPreview";
import { SettingsSpace } from "../spaces/SettingsSpace";
import { SkillDraftEditor } from "../spaces/SkillDraftEditor";
import { StudioSpace } from "../spaces/StudioSpace";
import { WorkspaceAddForm } from "../spaces/WorkspaceAddForm";
import { WorkspaceIntegration } from "../spaces/WorkspaceIntegration";
import { WorkspacesSpace } from "../spaces/WorkspacesSpace";
import { ChatHistory } from "../spaces/chat/ChatHistory";
import { ChatMessageView } from "../spaces/chat/ChatMessageView";
import { ChatModelPicker } from "../spaces/chat/ChatModelPicker";
import { ChatProvenance } from "../spaces/chat/ChatTurnStatus";
import { BudgetSettings } from "../spaces/settings/BudgetSettings";
import { DisplaySettings } from "../spaces/settings/DisplaySettings";
import { GuardSettings } from "../spaces/settings/GuardSettings";
import { MaintenanceSettings } from "../spaces/settings/MaintenanceSettings";
import { NativeSecretsSettings } from "../spaces/settings/NativeSecretsSettings";
import { FixtureTransport } from "../test/fixtureTransport";

const FORBIDDEN_HOST_CLI_RE = new RegExp(["CLI", "hôte"].join(" "), "i");
const FORBIDDEN_LOCAL_CLI_RE = new RegExp(
  [["CLI", "hôte"].join(" "), ["ligne de commande", "locale"].join(" "), "workspace confiné"].join(
    "|",
  ),
  "i",
);

const PROJECT_ID = "10000000-0000-4000-8000-000000000001";
const OTHER_PROJECT_ID = "10000000-0000-4000-8000-000000000099";
const CONV_A_ID = "20000000-0000-4000-8000-000000000001";
const CONV_B_ID = "20000000-0000-4000-8000-000000000002";
const PROFILE_ID = "30000000-0000-4000-8000-000000000001";
const WORKTREE_ID = "40000000-0000-4000-8000-000000000001";
const SECRET_ID = "50000000-0000-4000-8000-000000000001";
const SKILL_VERSION_ID = "60000000-0000-4000-8000-000000000001";
const DRAFT_ID = "60000000-0000-4000-8000-000000000002";
const HASH = `sha256:${"a".repeat(64)}`;
const OID_A = "a".repeat(40);
const EPOCH_MS = 1_767_221_280_000;

function okQuery(result: unknown): QueryResponse {
  return { request_id: "ux26-ux27-test", result };
}

function okReceipt(
  commandId: string,
  aggregateId: string,
  rev = 2,
  resultRef: string | null = null,
): CommandReceipt {
  return {
    receipt_id: aggregateId,
    command_id: commandId,
    aggregate_id: aggregateId,
    new_revision: rev,
    state: "completed",
    result_ref: resultRef,
    event_cursor: { stream_id: aggregateId, sequence: rev },
    accepted_at: "2026-12-26T10:00:00Z",
    operation_id: null,
  };
}

function makeEnterpriseSession(overrides?: Partial<WebAuthStatus>): WebAuthStatus {
  const workspace: PersistentWorkspaceStatus = {
    workspace_id: "00420042-0042-4042-8042-004200420042",
    tenant_id: "22223333-4444-4555-8666-777788889999",
    label: "Atelier Confine QA",
    return_url: "https://hector.qa.k8s.home.arpa/workspaces",
    guardport_mode: "required_fail_closed",
    c14_relay_configured: true,
    model_profile_id: "astra-6.3",
    allow_local_api_keys: false,
    workspace_dir: "/workspace/work",
    storage_limit_mib: 512,
    storage_used_bytes: 128 * 1024 * 1024,
    skills_dir: "/workspace/skills",
    skills_sync_status: {
      count: 2,
      synced_at: "2026-12-26T10:20:00Z",
      aifm_skills_url: "https://aifm.qa.k8s.home.arpa/skills",
    },
  };
  return {
    auth_mode: "persistent_confined_ui",
    authenticated: true,
    actor_label: "aiguard:alice",
    display_name: "Alice Martin",
    csrf_token: "csrf-ux26-token",
    unauthenticated_remote_warning: false,
    remote_mode: true,
    secure_context_required_for_clipboard: true,
    capabilities: { secret_write_only: false, remote_oauth: false },
    persistent_workspace: workspace,
    workspace_dir: "/workspace/work",
    storage_limit_mib: 512,
    storage_used_bytes: 128 * 1024 * 1024,
    skills_dir: "/workspace/skills",
    aifm_skills_url: "https://aifm.qa.k8s.home.arpa/skills",
    ai_guard_providers_url: "https://ai-guard.qa.k8s.home.arpa/providers",
    enterprise_policy_locked: true,
    k8s_managed_workspace: true,
    ...overrides,
  };
}

function makeRuntime(overrides?: Partial<RuntimeContextValue>): RuntimeContextValue {
  const session = makeEnterpriseSession();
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

const SAMPLE_MODELS_PAYLOAD: DynamicModelCatalogResponse = {
  source: "aifm_c14",
  fetched_at: "2026-12-26T10:30:00Z",
  policy_locked: true,
  default_model_id: "astra-6.3",
  models: [
    {
      id: "astra-6.3",
      display_name: "Astra 6.3",
      provider: "OVPT Relais Souverain",
      capabilities: ["reasoning", "vision", "tools"],
      context_window: 262144,
      status: "active",
      is_default: true,
    },
    {
      id: "mistral-large-2411",
      display_name: "Mistral Large",
      provider: "Mistral",
      capabilities: ["chat", "tools"],
      context_window: 131072,
      status: "active",
      is_default: false,
    },
  ],
};

const SAMPLE_SKILLS_PAYLOAD: SyncedSkillsCatalog = {
  skills: [
    {
      id: "skill.audit-secu",
      name: "Audit Sécurité OVPT",
      description: "Vérifie les politiques AI-Guard et les sorties critiques.",
      version: "2.1.0",
      triggers: ["audit", "securite"],
      markdown: "# Consignes\n\nToujours vérifier les journaux.",
      source: "aifm_central",
      updated_at: "2026-12-26T09:45:00Z",
    },
    {
      id: "skill.redaction-synthese",
      name: "Synthèse Exécutive",
      description: "Produit un compte rendu structuré en français clair.",
      version: "1.4.0",
      triggers: ["synthese", "rapport"],
      markdown: "## Format\n\nTrois points clés maximum.",
      source: "aifm_central",
      updated_at: "2026-12-26T08:15:00Z",
    },
  ],
  synced_at: "2026-12-26T10:20:00Z",
  count: 2,
  source: "aifm_central",
  skills_dir: "/workspace/skills",
  aifm_skills_url: "https://aifm.qa.k8s.home.arpa/skills",
  enterprise_managed: true,
};

function installJsonFetchMock(
  routes: Record<string, { status?: number; body: unknown }>,
): ReturnType<typeof vi.fn> {
  const spy = vi.fn((input: URL | RequestInfo, init?: RequestInit) => {
    const rawUrl =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init?.method ?? "GET").toUpperCase();
    const key = `${method} ${rawUrl}`;
    const entry = routes[key] ?? routes[rawUrl];
    if (!entry) {
      return Promise.resolve(
        new Response(JSON.stringify({ error: `Unexpected route ${key}` }), {
          status: 404,
          headers: { "Content-Type": "application/json" },
        }),
      );
    }
    return Promise.resolve(
      new Response(JSON.stringify(entry.body), {
        status: entry.status ?? 200,
        headers: { "Content-Type": "application/json" },
      }),
    );
  });
  vi.stubGlobal("fetch", spy);
  return spy;
}

beforeEach(() => {
  window.history.replaceState(null, "", "/");
  window.localStorage.clear();
  window.sessionStorage.clear();
  document.documentElement.removeAttribute("data-theme");
  document.head.querySelector('meta[name="unleash-base-path"]')?.remove();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  window.history.replaceState(null, "", "/");
});

describe("UX-26 & UX-27 — Catalogue client enterpriseCatalog.ts & modelCatalog.ts", () => {
  it("détecte enterprise_policy_locked et k8s_managed_workspace et appelle les endpoints /api/v1/models et /api/v1/skills/*", async () => {
    const session = makeEnterpriseSession();
    expect(isEnterprisePolicyLocked(session)).toBe(true);
    expect(isK8sManagedWorkspace(session)).toBe(true);
    expect(isEnterprisePolicyLocked(null)).toBe(false);
    expect(isK8sManagedWorkspace(null)).toBe(false);

    const fetchSpy = installJsonFetchMock({
      "GET /ui-proxy/ws-1/api/v1/models": { body: SAMPLE_MODELS_PAYLOAD },
      "GET /ui-proxy/ws-1/api/v1/models?refresh=1": { body: SAMPLE_MODELS_PAYLOAD },
      "GET /ui-proxy/ws-1/api/v1/skills/synced": { body: SAMPLE_SKILLS_PAYLOAD },
      "POST /ui-proxy/ws-1/api/v1/skills/sync": { body: SAMPLE_SKILLS_PAYLOAD },
    });

    const models = await fetchDynamicModels({ basePath: "/ui-proxy/ws-1" });
    expect(models.default_model_id).toBe("astra-6.3");
    expect(models.models[0]?.display_name).toBe("Astra 6.3");

    await fetchDynamicModels({ basePath: "/ui-proxy/ws-1", refresh: true });
    const skills = await fetchSyncedSkills({ basePath: "/ui-proxy/ws-1" });
    expect(skills.count).toBe(2);
    expect(skills.enterprise_managed).toBe(true);

    await syncAifmSkills({ basePath: "/ui-proxy/ws-1", csrfToken: "csrf-ux26-token" });
    const postCall = fetchSpy.mock.calls.find(
      (call) => typeof call[0] === "string" && call[0].endsWith("/api/v1/skills/sync"),
    );
    expect(postCall).toBeDefined();
    expect((postCall?.[1] as RequestInit | undefined)?.method).toBe("POST");
    expect((postCall?.[1] as RequestInit | undefined)?.headers).toMatchObject({
      "X-Unleash-CSRF": "csrf-ux26-token",
    });
  });

  it("UNLEASH-UX-02 : purge gpt-4o de modelCatalog.ts, propose gpt-6-luna, active supportsInventoryProbe sur aifm_relay et enrichit Astra 6.3", () => {
    for (const provider of PROVIDER_WIZARD_PRESETS) {
      for (const suggestion of provider.models) {
        expect(suggestion.id.toLowerCase()).not.toContain("gpt-4o");
      }
    }
    const openai = PROVIDER_WIZARD_PRESETS.find((entry) => entry.providerKind === "openai");
    expect(openai?.models.some((s) => s.id === "gpt-6-luna")).toBe(true);
    const relay = PROVIDER_WIZARD_PRESETS.find((entry) => entry.providerKind === "aifm_relay");
    expect(relay).toBeDefined();
    expect(relay?.supportsInventoryProbe).toBe(true);
    expect(relay?.models.some((s) => s.id === "astra-6.3")).toBe(true);
    expect(inferModelCapabilities("astra-6.3")).toContain("reasoning");
  });
});

describe("UX-26 — Modèles dynamiques (Astra 6.3), Chat et fin du cul-de-sac CLI", () => {
  it("UNLEASH-UX-09/117/118 : ChatModelPicker entreprise affiche tous les modèles découverts (>8), pré-sélectionne Astra 6.3 et actualise via ?refresh=1", async () => {
    const user = userEvent.setup();
    const tenModels: DynamicModelCatalogResponse = {
      ...SAMPLE_MODELS_PAYLOAD,
      models: [
        ...SAMPLE_MODELS_PAYLOAD.models,
        ...Array.from({ length: 8 }, (_, idx) => ({
          id: `enterprise-model-${String(idx + 1)}`,
          display_name: `Modèle Entreprise ${String(idx + 1)}`,
          provider: "OVPT",
          capabilities: ["chat"],
          context_window: 65536,
          status: "active",
          is_default: false,
        })),
      ],
    };
    const fetchSpy = installJsonFetchMock({
      "GET /api/v1/models": { body: tenModels },
      "GET /api/v1/models?refresh=1": { body: tenModels },
    });
    const onSelection = vi.fn();
    const transport = new FixtureTransport({
      queries: { ListProviderProfiles: okQuery({ profiles: [], next_after_profile_id: null }) },
    });

    render(
      <RuntimeContext.Provider value={makeRuntime()}>
        <ChatModelPicker
          transport={transport}
          projectId={PROJECT_ID}
          newConversation={true}
          writeLocked={false}
          onConfigureModel={vi.fn()}
          onReference={vi.fn()}
          onSelection={onSelection}
        />
      </RuntimeContext.Provider>,
    );

    const trigger = await screen.findByTestId("chat-quick-model-trigger");
    await waitFor(() => {
      expect(trigger).toHaveTextContent("Astra 6.3");
      expect(onSelection).toHaveBeenCalledWith(
        expect.objectContaining({
          profile_id: "astra-6.3",
          profile_version: 1,
          model_policy: "allowed_bounded",
        }),
      );
    });

    await user.click(trigger);
    const list = await screen.findByTestId("chat-enterprise-model-list");
    expect(within(list).getByText("Astra 6.3")).toBeVisible();
    expect(within(list).getByText("Modèle Entreprise 8")).toBeVisible();
    expect(within(list).getByText("Raisonnement")).toBeVisible();
    expect(within(list).getByText("Vision")).toBeVisible();
    expect(within(list).getAllByText("Outils").length).toBeGreaterThanOrEqual(1);
    expect(within(list).getByText("Par défaut")).toBeVisible();
    expect(screen.queryByText(/À qualifier/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/Configurer un modèle/i)).not.toBeInTheDocument();

    await user.click(screen.getByTestId("chat-models-refresh"));
    await waitFor(() => {
      expect(fetchSpy).toHaveBeenCalledWith("/api/v1/models?refresh=1", expect.anything());
    });
  });

  it("UNLEASH-UX-77/78 + UX-27 : ChatSpace synchronise /chat/:threadId, pré-injecte ?skill=<id> et masque Paramétrer les modèles en mode entreprise", async () => {
    const user = userEvent.setup();
    window.history.replaceState(null, "", "/chat?skill=skill.audit-secu");
    installJsonFetchMock({
      "GET /api/v1/models": { body: SAMPLE_MODELS_PAYLOAD },
      "GET /api/v1/skills/synced": { body: SAMPLE_SKILLS_PAYLOAD },
    });

    const transport = new FixtureTransport({
      queries: {
        ListProjects: okQuery([{ project_id: PROJECT_ID, name: "Projet Alpha" }]),
        ListConversations: okQuery({
          items: [
            {
              conversation_id: CONV_A_ID,
              project_id: PROJECT_ID,
              title: "Fil Audit",
              state: "open",
              revision: 1,
              created_at_ms: EPOCH_MS,
              updated_at_ms: EPOCH_MS,
            },
          ],
          next_cursor: null,
        }),
        GetConversation: okQuery({
          conversation: {
            conversation_id: CONV_A_ID,
            project_id: PROJECT_ID,
            title: "Fil Audit",
            state: "open",
            revision: 1,
            created_at_ms: EPOCH_MS,
            updated_at_ms: EPOCH_MS,
          },
          messages: [],
          assistant_turns: [],
        }),
        ListProviderProfiles: okQuery({ profiles: [], next_after_profile_id: null }),
        SearchSkills: okQuery({ items: [] }),
        ListWorkflows: okQuery({ items: [] }),
        SearchKnowledge: okQuery({ items: [] }),
      },
      commands: {
        SendHumanMessage: ({ command_id, aggregate_id }) => okReceipt(command_id, aggregate_id, 1),
      },
    });

    render(
      <RuntimeContext.Provider value={makeRuntime()}>
        <ChatSpace
          transport={transport}
          projectId={PROJECT_ID}
          active={true}
          onConfigureModel={vi.fn()}
        />
      </RuntimeContext.Provider>,
    );

    const banner = await screen.findByTestId("chat-active-skill-banner");
    expect(banner).toHaveTextContent("Audit Sécurité OVPT");
    expect(
      screen.queryByRole("button", { name: "Paramétrer les modèles" }),
    ).not.toBeInTheDocument();

    const historyToggle = screen.queryByRole("button", { name: /Historique/i });
    if (historyToggle && historyToggle.getAttribute("aria-expanded") === "false") {
      await user.click(historyToggle);
    }
    const filBtn = await screen.findByRole("button", { name: /Fil Audit/i });
    await user.click(filBtn);
    await waitFor(() => {
      expect(window.location.pathname).toBe(`/chat/${CONV_A_ID}`);
    });
  });

  it("UNLEASH-UX-114/116/120 : ChatHistory filtre avant emptyCheck et ChatMessageView/ChatProvenance restent épurés", async () => {
    const transport = new FixtureTransport({
      queries: {
        ListConversations: okQuery({
          items: [
            {
              conversation_id: CONV_B_ID,
              project_id: OTHER_PROJECT_ID,
              title: "Autre projet",
              state: "open",
              revision: 1,
              created_at_ms: EPOCH_MS,
              updated_at_ms: EPOCH_MS,
            },
          ],
          next_cursor: null,
        }),
      },
      markdown: {
        blocks: [{ kind: "paragraph", children: [{ kind: "text", text: "Réponse concise" }] }],
        total_nodes: 2,
        blocked_raw_html_count: 0,
        blocked_url_count: 0,
        truncated: false,
      },
    });
    render(
      <>
        <ChatHistory
          id="history-test"
          transport={transport}
          projectId={PROJECT_ID}
          activeId={null}
          enabled={true}
          selectionLocked={false}
          refresh={0}
          onSelect={vi.fn()}
          onNew={vi.fn()}
        />
        <ChatMessageView
          transport={transport}
          mine={false}
          item={{
            id: "m1",
            author: "assistant",
            body: "Réponse concise",
            receiptId: null,
            createdAt: EPOCH_MS,
            attachments: [],
            needsProcessing: false,
            invocationId: null,
          }}
        />
        <ChatProvenance
          turn={{
            id: "t1",
            messageId: "u1",
            responseMessageId: "m1",
            invocationId: "inv-1",
            attemptId: "att-1",
            state: "succeeded",
            reason: null,
            profileId: PROFILE_ID,
            profileVersion: 1,
            model: "astra-6.3",
            dataLocality: "approved_remote",
            observedLocality: "unknown",
            latencyMs: 320,
            inputTokens: 12,
            outputTokens: 48,
          }}
        />
      </>,
    );
    expect(await screen.findByText(/Vos conversations apparaîtront ici/i)).toBeVisible();
    expect(screen.queryByText("Autre projet")).not.toBeInTheDocument();
    expect(screen.queryByText(/daemon/i)).not.toBeInTheDocument();
    expect(screen.queryByText("Détails du message")).not.toBeInTheDocument();
    expect(screen.queryByText("Provenance complète")).not.toBeInTheDocument();
    expect(screen.queryByText(/Localité observée inconnue/i)).not.toBeInTheDocument();
    expect(screen.getByText("astra-6.3")).toBeVisible();
  });

  it("UNLEASH-UX-01/19/29/31/56 : fournisseurs verrouillés entreprise sans cul-de-sac CLI ni 127.0.0.1 et lien direct AI-Guard", async () => {
    installJsonFetchMock({
      "GET /api/v1/models": { body: SAMPLE_MODELS_PAYLOAD },
    });
    const transport = new FixtureTransport({
      queries: {
        ListProjects: okQuery([]),
        ListProviderProfiles: okQuery({ profiles: [], next_after_profile_id: null }),
      },
    });
    const enterpriseRuntime = makeRuntime();

    const { unmount } = render(
      <RuntimeContext.Provider value={enterpriseRuntime}>
        <ProviderProfilesPanel transport={transport} />
        <CloudProviderProfileForm
          transport={transport}
          scope={PROJECT_ID}
          onSaved={vi.fn()}
          suggestedModels={[]}
        />
        <LocalProviderProfileForm transport={transport} scope={PROJECT_ID} onSaved={vi.fn()} />
      </RuntimeContext.Provider>,
    );

    const panel = await screen.findByTestId("enterprise-models-panel");
    expect(within(panel).getByText("Astra 6.3")).toBeVisible();
    expect(screen.getByTestId("cloud-provider-enterprise-locked")).toBeVisible();
    expect(screen.getByTestId("local-provider-k8s-blocked")).toBeVisible();

    const aiGuardLinks = screen.getAllByRole("link", { name: /AI-Guard/i });
    expect(aiGuardLinks.length).toBeGreaterThanOrEqual(2);
    for (const link of aiGuardLinks) {
      expect(link).toHaveAttribute("href", "https://ai-guard.qa.k8s.home.arpa/providers");
      expect(link).toHaveAttribute("rel", "noopener noreferrer");
    }
    expect(screen.queryByText(FORBIDDEN_HOST_CLI_RE)).not.toBeInTheDocument();
    expect(screen.queryByDisplayValue(/127\.0\.0\.1/)).not.toBeInTheDocument();
    unmount();

    render(
      <RuntimeContext.Provider value={enterpriseRuntime}>
        <ProviderSetupWizard
          isOpen={true}
          onClose={vi.fn()}
          transport={transport}
          scope={PROJECT_ID}
          onSaved={vi.fn()}
        />
      </RuntimeContext.Provider>,
    );
    const wizardLocked = await screen.findByTestId("provider-wizard-enterprise-locked");
    expect(wizardLocked).toBeVisible();
    expect(within(wizardLocked).getByRole("link", { name: /AI-Guard/i })).toHaveAttribute(
      "href",
      "https://ai-guard.qa.k8s.home.arpa/providers",
    );
    expect(screen.queryByText(FORBIDDEN_HOST_CLI_RE)).not.toBeInTheDocument();
  });

  it("UNLEASH-UX-19/30/46/52 : CloudProviderProfileForm sous localOnlyEnforced, confirmation <dialog> avant RevokeSubject, ModelCostComparisonChart sans GPT-6 Luna et AiLogicAssistModal cleanup", async () => {
    const user = userEvent.setup();
    const localRuntime = makeRuntime({
      runtimeMode: "tauri",
      remoteSession: null,
      persistentWorkspace: null,
      allowLocalApiKeys: true,
      hasNativeSecretChannel: true,
      hasAifmConfigured: false,
      localOnlyEnforced: true,
    });
    const transport = new FixtureTransport({
      queries: {
        ListProjects: okQuery([]),
        ReadSettings: okQuery({ revision: 1, chat_default_profile: null }),
        GetDaemonStatus: okQuery({ authority_generation: PROJECT_ID }),
        ListProviderProfiles: okQuery({
          profiles: [
            {
              profile_id: PROFILE_ID,
              profile_version: 1,
              profile_version_ref: `provider-profile:${PROFILE_ID}:1`,
              provider_kind: "ollama",
              model: "qwen2.5:14b",
              data_locality: "local_only",
              placement_class: "local_loopback",
              qualification: "qualified",
            },
          ],
          next_after_profile_id: null,
        }),
      },
      commands: {
        RevokeSubject: ({ command_id, aggregate_id }) => okReceipt(command_id, aggregate_id, 2),
      },
    });

    const { unmount } = render(
      <RuntimeContext.Provider value={localRuntime}>
        <CloudProviderProfileForm
          transport={transport}
          scope={PROJECT_ID}
          onSaved={vi.fn()}
          suggestedModels={[]}
        />
        <ProviderProfilesPanel transport={transport} />
        <ModelCostComparisonChart profiles={[]} />
      </RuntimeContext.Provider>,
    );

    expect(screen.queryByText(/GPT-6 Luna/i)).not.toBeInTheDocument();
    const actionsMenu = await screen.findByTestId(`provider-profile-actions-${PROFILE_ID}`);
    await user.click(actionsMenu);
    const removeItem = await screen.findByRole("menuitem", { name: "Retirer" });
    await user.click(removeItem);
    const confirmDialog = await screen.findByTestId("provider-delete-confirm-dialog");
    expect(confirmDialog).toBeVisible();
    expect(transport.commands("RevokeSubject")).toHaveLength(0);
    await user.click(within(confirmDialog).getByRole("button", { name: "Confirmer le retrait" }));
    await waitFor(() => {
      expect(transport.commands("RevokeSubject")).toHaveLength(1);
    });
    unmount();

    installJsonFetchMock({
      "GET /api/v1/models": { body: SAMPLE_MODELS_PAYLOAD },
    });
    const { unmount: unmountModal } = render(
      <RuntimeContext.Provider value={makeRuntime()}>
        <AiLogicAssistModal
          isOpen={true}
          onClose={vi.fn()}
          transport={transport}
          projectId={PROJECT_ID}
          domain="workflow"
          errorSummary="JSON invalide"
          currentValue="{invalid"
          onApplyProposal={vi.fn()}
        />
      </RuntimeContext.Provider>,
    );
    expect(await screen.findByText(/Astra 6\.3/)).toBeVisible();
    expect(
      screen.queryByRole("button", { name: /Configurer un modèle IA/i }),
    ).not.toBeInTheDocument();
    expect(screen.queryByText(/127\.0\.0\.1:11434/)).not.toBeInTheDocument();
    unmountModal();
  });
});

describe("UX-27 — Dossier persistant K8s auto-monté & Compétences centralisées AIFM", () => {
  it("UNLEASH-UX-03/80 : WorkspacesSpace affiche la carte persistante avec jauge disque et masque WorkspaceAddForm + AssignDocumentScope en K8s", async () => {
    const transport = new FixtureTransport({
      queries: {
        ListProjects: okQuery([
          {
            project_id: PROJECT_ID,
            name: "Atelier K8s",
            repositories: [
              { repo_id: "work", root_path: "/workspace/work", default_branch: "main" },
            ],
          },
        ]),
        ListWorkspaces: okQuery([
          {
            workspace_id: "ws-k8s",
            repo_id: "work",
            root_path: "/workspace/work",
            status: "active",
          },
        ]),
        ListWorktrees: okQuery({
          object_format: "sha1",
          coverage: { status: "complete" },
          items: [{ path: "/workspace/work", branch_ref: "refs/heads/main", dirty: "clean" }],
        }),
        GetWorkspaceDiff: okQuery({}),
        ListConnectorAccounts: okQuery({ items: [] }),
        ListAssignments: okQuery({ items: [] }),
        GetSecretReferenceStatus: okQuery({ items: [] }),
      },
    });

    render(
      <RuntimeContext.Provider value={makeRuntime()}>
        <WorkspacesSpace transport={transport} />
        <WorkspaceAddForm
          transport={transport}
          projectId={PROJECT_ID}
          onChange={vi.fn()}
          onSelected={vi.fn()}
          onClose={vi.fn()}
        />
        <ConnectorsSpace transport={transport} projectId={PROJECT_ID} />
      </RuntimeContext.Provider>,
    );

    const card = await screen.findByTestId("persistent-workspace-card");
    expect(card).toBeVisible();
    expect(screen.getByTestId("persistent-workspace-badge")).toHaveTextContent(
      "Persistant · conservé au redémarrage",
    );
    expect(screen.getByTestId("persistent-workspace-dir")).toHaveTextContent("/workspace/work");
    expect(screen.getByTestId("persistent-workspace-storage-gauge")).toHaveTextContent(
      "128 Mio / 512 Mio",
    );
    expect(screen.queryByText("Ajouter un espace de travail")).not.toBeInTheDocument();
    expect(screen.getByTestId("workspace-add-k8s-blocked")).toBeVisible();
    expect(screen.getByTestId("connectors-k8s-workspace-note")).toBeVisible();
    expect(screen.queryByText(/Autoriser un dossier en lecture/i)).not.toBeInTheDocument();
  });

  it("UNLEASH-UX-79/110/112 : WorkspacesSpace exige confirmation avant RetireWorktree, WorkspaceIntegration et ConnectorsSpace exposent les champs requis", async () => {
    const user = userEvent.setup();
    const transport = new FixtureTransport({
      queries: {
        ListProjects: okQuery([
          {
            project_id: PROJECT_ID,
            name: "Atlas",
            repositories: [{ repo_id: "atlas", root_path: "/repos/atlas", default_branch: "main" }],
          },
        ]),
        ListWorkspaces: okQuery([
          {
            workspace_id: "ws-1",
            kind: "git_worktree",
            repo_id: "atlas",
            worktree_id: WORKTREE_ID,
            root_path: "/repos/atlas-wt",
            status: "active",
          },
        ]),
        ListWorktrees: okQuery({
          object_format: "sha1",
          coverage: { status: "complete" },
          items: [
            {
              path: "/repos/atlas-wt",
              branch_ref: "refs/heads/topic",
              head_oid: { format: "sha1", hex: OID_A },
              dirty: "clean",
              ownership: "managed",
            },
          ],
        }),
        GetWorktree: okQuery({
          worktree_id: WORKTREE_ID,
          repo_id: "atlas",
          canonical_path: "/repos/atlas-wt",
          state: "active",
          revision: 1,
        }),
        GetWorkspaceDiff: okQuery({}),
        ListMissions: okQuery([]),
        ListRuns: okQuery({ items: [] }),
        ReadPolicySummary: okQuery({}),
        ListConnectorAccounts: okQuery({ items: [] }),
        ListAssignments: okQuery({ items: [] }),
        GetSecretReferenceStatus: okQuery({ items: [] }),
      },
      commands: {
        RetireWorktree: ({ command_id, aggregate_id }) => okReceipt(command_id, aggregate_id, 2),
      },
    });

    render(
      <>
        <WorkspacesSpace transport={transport} />
        <WorkspaceIntegration
          transport={transport}
          activeProject={PROJECT_ID}
          activeRepoId="atlas"
          source={{
            worktreeId: WORKTREE_ID,
            path: "/repos/atlas-wt",
            branchRef: "refs/heads/topic",
            headOid: { format: "sha1", hex: OID_A },
            dirty: "clean",
            ownership: "managed",
          }}
          worktrees={[]}
          attempt={0}
          defaultBranch="main"
          onChange={vi.fn()}
          onPrepared={vi.fn()}
        />
        <ConnectorsSpace transport={transport} projectId={PROJECT_ID} />
      </>,
    );

    const prepareSummary = screen.getAllByText("Préparer une intégration", { selector: "summary" });
    const standaloneSummary = prepareSummary.at(-1);
    if (standaloneSummary) await user.click(standaloneSummary);
    expect((await screen.findAllByText(/Prérequis manquants/i)).length).toBeGreaterThanOrEqual(1);

    await user.click(await screen.findByText("Ajouter un compte", { selector: "summary" }));
    expect(screen.getByRole("combobox", { name: "Profil client" })).toBeVisible();

    await user.click(await screen.findByText("Retirer la copie gérée", { selector: "summary" }));
    const retireBtn = await screen.findByRole("button", { name: "Retirer cette copie" });
    await user.click(retireBtn);
    const dialog = await screen.findByTestId("worktree-retire-confirm-dialog");
    expect(transport.commands("RetireWorktree")).toHaveLength(0);
    await user.click(within(dialog).getByRole("button", { name: "Confirmer le retrait" }));
    await waitFor(() => {
      expect(transport.commands("RetireWorktree")).toHaveLength(1);
    });
  });

  it("UNLEASH-UX-04/101/102 : StudioSpace affiche les Compétences synchronisées AIFM, recherche, aperçu /skills/:id, POST /api/v1/skills/sync et Utiliser dans le chat", async () => {
    const user = userEvent.setup();
    const fetchSpy = installJsonFetchMock({
      "GET /api/v1/skills/synced": { body: SAMPLE_SKILLS_PAYLOAD },
      "POST /api/v1/skills/sync": { body: SAMPLE_SKILLS_PAYLOAD },
    });
    const transport = new FixtureTransport({
      queries: {
        ListProjects: okQuery([{ project_id: PROJECT_ID, name: "Atelier" }]),
        SearchSkills: okQuery({ items: [] }),
        SearchRoles: okQuery({ items: [] }),
      },
      markdown: {
        blocks: [
          {
            kind: "paragraph",
            children: [{ kind: "text", text: "Toujours vérifier les journaux." }],
          },
        ],
        total_nodes: 2,
        blocked_raw_html_count: 0,
        blocked_url_count: 0,
        truncated: false,
      },
    });

    render(
      <RuntimeContext.Provider value={makeRuntime()}>
        <StudioSpace transport={transport} />
      </RuntimeContext.Provider>,
    );

    const view = await screen.findByTestId("aifm-skills-view");
    expect(within(view).getByText("Audit Sécurité OVPT")).toBeVisible();
    expect(within(view).getByText("Synthèse Exécutive")).toBeVisible();
    expect(screen.queryByText("Nouvelle compétence")).not.toBeInTheDocument();
    expect(screen.queryByText("Nouveau rôle")).not.toBeInTheDocument();

    const aifmLink = within(view).getByRole("link", {
      name: /Ouvrir l’Atelier Compétences AIFM/i,
    });
    expect(aifmLink).toHaveAttribute("href", "https://aifm.qa.k8s.home.arpa/skills");
    expect(aifmLink).toHaveAttribute("rel", "noopener noreferrer");

    await user.click(within(view).getByRole("button", { name: "Actualiser" }));
    await waitFor(() => {
      const syncCall = fetchSpy.mock.calls.find((call) => call[0] === "/api/v1/skills/sync");
      expect(syncCall).toBeDefined();
      const init = syncCall?.[1] as RequestInit | undefined;
      expect(init?.method).toBe("POST");
      expect(init?.headers).toMatchObject({ "X-Unleash-CSRF": "csrf-ux26-token" });
    });

    const previewBtn = within(view).getAllByRole("button", { name: "Voir les consignes" })[0];
    expect(previewBtn).toBeDefined();
    if (previewBtn) await user.click(previewBtn);
    await waitFor(() => {
      expect(window.location.pathname).toBe("/skills/skill.audit-secu");
    });

    const useInChatBtn = within(view).getAllByRole("button", { name: "Utiliser dans le chat" })[0];
    expect(useInChatBtn).toBeDefined();
    if (useInChatBtn) await user.click(useInChatBtn);
    await waitFor(() => {
      expect(window.location.pathname).toBe("/chat");
      expect(window.location.search).toBe("?skill=skill.audit-secu");
    });
  });

  it("UNLEASH-UX-04/95 : SkillDraftEditor local ne bloque pas silencieusement sans discovery_receipt_id et RegistryPreview désactive l’export en lecture seule", async () => {
    const transport = new FixtureTransport({
      queries: {
        SearchKnowledge: okQuery({ items: [] }),
        GetSkillVersion: okQuery({
          version_id: SKILL_VERSION_ID,
          id: "skill.demo",
          scope_kind: "project",
          namespace: "default",
          version: 1,
          entry_kind: "skill",
          status: "published",
          content_hash: HASH,
        }),
        GetEvaluationReport: okQuery({ result: "passed" }),
      },
      commands: {
        CreateSkillDraft: ({ command_id, aggregate_id }) => okReceipt(command_id, aggregate_id, 1),
        ValidateSkill: ({ command_id, aggregate_id }) =>
          okReceipt(command_id, aggregate_id, 2, `evaluation-report:${DRAFT_ID}`),
        PublishSkillVersion: ({ command_id, aggregate_id }) =>
          okReceipt(command_id, aggregate_id, 3),
      },
    });
    const user = userEvent.setup();
    const readOnlyRuntime = makeRuntime({
      runtimeMode: "web",
      remoteSession: {
        ...makeEnterpriseSession({
          auth_mode: "oidc",
          enterprise_policy_locked: false,
          k8s_managed_workspace: false,
          persistent_workspace: null,
          workspace_dir: null,
          read_only: true,
        }),
      },
      persistentWorkspace: null,
      allowLocalApiKeys: true,
    });

    render(
      <>
        <SkillDraftEditor
          draftId={DRAFT_ID}
          transport={transport}
          projectId={PROJECT_ID}
          onChange={vi.fn()}
        />
        <RuntimeContext.Provider value={readOnlyRuntime}>
          <RegistryPreview
            transport={transport}
            projectId={PROJECT_ID}
            kind="skill"
            aggregateId={SKILL_VERSION_ID}
            draft={false}
          />
        </RuntimeContext.Provider>
      </>,
    );

    await user.click(screen.getByText("Nouvelle compétence", { selector: "summary" }));
    await user.click(screen.getByRole("button", { name: "Créer le brouillon" }));
    await user.click(screen.getByRole("button", { name: "Vérifier le brouillon" }));
    const publishBtn = screen.getByRole("button", { name: "Publier la compétence" });
    await waitFor(() => {
      expect(publishBtn).toBeEnabled();
    });
    await user.click(publishBtn);
    expect(transport.commands("PublishSkillVersion")).toHaveLength(1);

    const previewBtn = await screen.findByRole("button", { name: "Charger l’aperçu" });
    expect(previewBtn).toBeDisabled();
  });
});

describe("SettingsSpace, DisplaySettings, Guard, Budget, Maintenance, Secrets & RemoteAccessWizard", () => {
  it("UNLEASH-UX-99/100 : SettingsSpace synchronise /settings/* et masque les sections techniques en mode entreprise confiné", async () => {
    const user = userEvent.setup();
    installJsonFetchMock({
      "GET /api/v1/models": { body: SAMPLE_MODELS_PAYLOAD },
    });
    const transport = new FixtureTransport({
      queries: {
        ListProjects: okQuery([{ project_id: PROJECT_ID, name: "Atelier" }]),
        ListProviderProfiles: okQuery({ profiles: [], next_after_profile_id: null }),
        ReadPolicySummary: okQuery({}),
        ReadGuardHealth: okQuery({
          guard_mode: "required_fail_closed",
          health_status: "healthy",
          capabilities: [],
        }),
      },
    });

    const { unmount } = render(
      <RuntimeContext.Provider value={makeRuntime()}>
        <SettingsSpace transport={transport} />
      </RuntimeContext.Provider>,
    );

    expect(await screen.findByRole("tab", { name: "Modèles entreprise" })).toBeVisible();
    expect(screen.getByRole("tab", { name: "Gouvernance AI-Guard" })).toBeVisible();
    expect(screen.getByRole("tab", { name: "Affichage" })).toBeVisible();
    expect(screen.queryByRole("tab", { name: "Budgets & Capacité" })).not.toBeInTheDocument();
    expect(screen.queryByRole("tab", { name: "Système & Sauvegardes" })).not.toBeInTheDocument();

    await user.click(screen.getByRole("tab", { name: "Gouvernance AI-Guard" }));
    await waitFor(() => {
      expect(window.location.pathname).toBe("/settings/security");
    });
    expect(await screen.findByTestId("enterprise-guard-summary")).toBeVisible();
    unmount();

    // Local mode: full 4 tabs + URL sync
    window.history.replaceState(null, "", "/settings/capacity");
    render(<SettingsSpace transport={transport} />);
    await waitFor(() => {
      expect(screen.getByRole("tab", { name: "Budgets & Capacité" })).toHaveAttribute(
        "aria-selected",
        "true",
      );
    });
    await user.click(screen.getByRole("tab", { name: "Système & Sauvegardes" }));
    expect(window.location.pathname).toBe("/settings/system");
  });

  it("UNLEASH-UX-124 : DisplaySettings utilise light par défaut et synchronise window.OvptTheme", async () => {
    const user = userEvent.setup();
    const setPreference = vi.fn((preference: "light" | "dark" | "system") => ({
      theme: preference === "dark" ? ("dark" as const) : ("light" as const),
      preference,
    }));
    window.OvptTheme = {
      getPreference: () => "light",
      setPreference,
    };
    render(<DisplaySettings />);
    const themeSelect = screen.getByLabelText("Thème de l'interface");
    expect(themeSelect).toHaveValue("light");
    await user.selectOptions(themeSelect, "dark");
    expect(setPreference).toHaveBeenCalledWith("dark");
    delete window.OvptTheme;
  });

  it("UNLEASH-UX-57/122/125/126/127/128/129/130 : garde-fous entreprise sur Budget, Guard, Maintenance, Secrets et RemoteAccessWizard + confirmation révocation locale", async () => {
    const user = userEvent.setup();
    const transport = new FixtureTransport({
      queries: {
        ReadPolicySummary: okQuery({}),
        ReadGuardHealth: okQuery({
          guard_mode: "required_fail_closed",
          health_status: "healthy",
          capabilities: [],
        }),
        GetSecretReferenceStatus: okQuery({
          items: [
            {
              secret_ref_id: SECRET_ID,
              namespace: "providers.openai",
              purpose: "api_key",
              status: "active",
              revision: 3,
              scope_kind: "project",
              scope_id: PROJECT_ID,
            },
          ],
        }),
        ListProjects: okQuery([{ project_id: PROJECT_ID, name: "Atelier" }]),
      },
      commands: {
        RevokeSecretReference: ({ command_id, aggregate_id }) =>
          okReceipt(command_id, aggregate_id, 4),
      },
    });

    const { unmount } = render(
      <RuntimeContext.Provider value={makeRuntime()}>
        <BudgetSettings transport={transport} />
        <GuardSettings transport={transport} />
        <MaintenanceSettings transport={transport} />
        <NativeSecretsSettings transport={transport} />
        <RemoteAccessWizard />
      </RuntimeContext.Provider>,
    );

    expect(screen.getByTestId("enterprise-budget-summary")).toBeVisible();
    expect(screen.getByTestId("enterprise-guard-summary")).toBeVisible();
    expect(screen.getByTestId("maintenance-k8s-managed-notice")).toBeVisible();
    expect(screen.getByTestId("secrets-aiguard-providers-link")).toBeVisible();
    expect(screen.queryByRole("button", { name: "Arrêter le service" })).not.toBeInTheDocument();
    expect(screen.queryByText(/unleash worker pair/i)).not.toBeInTheDocument();
    expect(screen.queryByText(FORBIDDEN_LOCAL_CLI_RE)).not.toBeInTheDocument();
    unmount();

    // Local NativeSecretsSettings: requires explicit selection (AUI-1098) and <dialog> confirmation before RevokeSecretReference
    render(<NativeSecretsSettings transport={transport} />);
    expect(await screen.findByText("providers.openai")).toBeVisible();
    const revokeBtn = screen.getByRole("button", { name: "Révoquer la référence" });
    expect(revokeBtn).toBeDisabled();
    await user.click(screen.getByRole("button", { name: "Sélectionner" }));
    expect(revokeBtn).toBeEnabled();
    await user.click(revokeBtn);
    const confirmDialog = await screen.findByTestId("secret-revoke-confirm-dialog");
    expect(transport.commands("RevokeSecretReference")).toHaveLength(0);
    fireEvent.click(within(confirmDialog).getByRole("button", { name: "Confirmer la révocation" }));
    await waitFor(() => {
      expect(transport.commands("RevokeSecretReference")).toHaveLength(1);
    });
  });
});
