// SPDX-License-Identifier: Apache-2.0

import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DynamicModelCatalogResponse, SyncedSkillsCatalog } from "../ipc/enterpriseCatalog";
import { RuntimeContext, type RuntimeContextValue } from "../ipc/runtimeContext";
import type { CommandReceipt, GuiCommandInput, QueryResponse } from "../ipc/types";
import type { PersistentWorkspaceStatus, WebAuthStatus } from "../ipc/webBridge";
import { ChatSpace } from "../spaces/ChatSpace";
import { ChatHistory } from "../spaces/chat/ChatHistory";
import { ChatMarkdown } from "../spaces/chat/ChatMarkdown";
import { ChatMessageView } from "../spaces/chat/ChatMessageView";
import { ChatModelPicker } from "../spaces/chat/ChatModelPicker";
import { ChatReferencePicker } from "../spaces/chat/ChatReferencePicker";
import { ChatSendStatus } from "../spaces/chat/ChatSendStatus";
import { ChatProvenance } from "../spaces/chat/ChatTurnStatus";
import { assistantTurn, chatMessage } from "../spaces/chat/chatViews";
import chatCssRaw from "../spaces/chat/chat.css?raw";
import * as markdownExport from "../utils/markdownExport";
import { FixtureTransport } from "../test/fixtureTransport";

const PROJ_A = "11000000-0000-4000-8000-000000000001";
const CONV_A = "22000000-0000-4000-8000-000000000001";
const CONV_B = "22000000-0000-4000-8000-000000000002";
const PROF_1 = "33000000-0000-4000-8000-000000000001";
const PROF_2 = "33000000-0000-4000-8000-000000000002";
const STREAM_1 = "44000000-0000-4000-8000-000000000001";
const DIGEST_1 = `sha256:${"a".repeat(64)}`;
const EPOCH = 1_767_221_280_000;

function ok(result: unknown): QueryResponse {
  return { request_id: "m309v2-d", watermark: { stream_id: STREAM_1, sequence: 1 }, result };
}

function makeReceipt(
  cmd: GuiCommandInput,
  state: CommandReceipt["state"] = "completed",
  extra?: Partial<CommandReceipt>,
): CommandReceipt {
  return {
    receipt_id: cmd.command_id,
    command_id: cmd.command_id,
    aggregate_id: cmd.aggregate_id,
    accepted_at: "2026-12-27T12:00:00Z",
    new_revision: cmd.expected_revision + 1,
    operation_id: null,
    state,
    event_cursor: { stream_id: STREAM_1, sequence: 2 },
    result_ref: state === "completed" ? `message:${cmd.command_id}` : null,
    ...extra,
  };
}

function makeEnterpriseRuntime(overrides?: Partial<RuntimeContextValue>): RuntimeContextValue {
  const workspace: PersistentWorkspaceStatus = {
    workspace_id: "00420042-0042-4042-8042-004200420042",
    tenant_id: "22223333-4444-4555-8666-777788889999",
    label: "Espace Entreprise",
    return_url: "https://hector.qa.k8s.home.arpa/workspaces",
    guardport_mode: "required_fail_closed",
    c14_relay_configured: true,
    model_profile_id: PROF_1,
    allow_local_api_keys: false,
    workspace_dir: "/workspace/work",
    storage_limit_mib: 512,
    storage_used_bytes: 64 * 1024 * 1024,
    skills_dir: "/workspace/skills",
  };
  const session: WebAuthStatus = {
    auth_mode: "persistent_confined_ui",
    authenticated: true,
    actor_label: "aiguard:alice",
    display_name: "Alice",
    read_only: false,
    csrf_token: "csrf-1",
    unauthenticated_remote_warning: false,
    remote_mode: true,
    secure_context_required_for_clipboard: true,
    capabilities: { secret_write_only: false, remote_oauth: false },
    persistent_workspace: workspace,
    enterprise_policy_locked: true,
    k8s_managed_workspace: true,
  };
  return {
    runtimeMode: "web",
    remoteSession: session,
    persistentWorkspace: workspace,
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

function makeLocalRuntime(overrides?: Partial<RuntimeContextValue>): RuntimeContextValue {
  return {
    runtimeMode: "tauri",
    remoteSession: null,
    persistentWorkspace: null,
    dataWorkspaceScope: null,
    scribePublicUrl: null,
    allowLocalApiKeys: true,
    hasNativeSecretChannel: true,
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

function makeProfileRow(id: string, model: string, version = 1, extra?: Record<string, unknown>) {
  return {
    profile_id: id,
    profile_version: version,
    profile_version_ref: `provider-profile:${id}:${String(version)}`,
    provider_kind: "aifm_relay",
    model,
    data_locality: "approved_remote",
    qualification: "qualified",
    configuration_receipt_id: STREAM_1,
    configuration_digest: DIGEST_1,
    observations: [],
    ...extra,
  };
}

function stubMatchMedia(matcher: (query: string) => boolean) {
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: matcher(query),
    media: query,
    onchange: null,
    addListener: vi.fn(),
    removeListener: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    dispatchEvent: vi.fn(),
  }));
}

beforeEach(() => {
  window.sessionStorage.clear();
  window.history.replaceState(null, "", "/chat");
  stubMatchMedia((q) => q.includes("min-width: 1024px"));
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("M309 v2 Shard D — Chat Space & Model Picker", () => {
  it("AUI-3426, AUI-3524, AUI-3525 : modèle entreprise sans repli commun, casse exacte et homonymes distingués", async () => {
    const user = userEvent.setup();
    const catalog: DynamicModelCatalogResponse = {
      source: "aifm_c14",
      fetched_at: "2026-12-27T10:00:00Z",
      policy_locked: true,
      default_model_id: "Model-A",
      models: [
        {
          id: "Model-A",
          display_name: "Modèle Alpha",
          provider: "OVPT",
          capabilities: ["reasoning"],
          context_window: 128000,
          status: "active",
          is_default: true,
        },
        {
          id: "model-a",
          display_name: "Modèle Alpha",
          provider: "OVPT",
          capabilities: ["reasoning"],
          context_window: 128000,
          status: "active",
          is_default: false,
        },
        {
          id: "unmapped-x",
          display_name: "Sans Profil X",
          provider: "OVPT",
          capabilities: ["chat"],
          context_window: 64000,
          status: "active",
          is_default: false,
        },
        {
          id: "unmapped-y",
          display_name: "Sans Profil Y",
          provider: "OVPT",
          capabilities: ["chat"],
          context_window: 64000,
          status: "active",
          is_default: false,
        },
      ],
    };
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify(catalog), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      ),
    );
    const onSelection = vi.fn();
    const transport = new FixtureTransport({
      queries: {
        ListProviderProfiles: ({ project_id }) =>
          ok({
            profiles:
              project_id === PROJ_A
                ? [makeProfileRow(PROF_1, "Model-A", 2), makeProfileRow(PROF_2, "model-a", 5)]
                : [],
            next_after_profile_id: null,
          }),
      },
    });

    render(
      <RuntimeContext.Provider value={makeEnterpriseRuntime()}>
        <ChatModelPicker
          transport={transport}
          projectId={PROJ_A}
          newConversation
          writeLocked={false}
          onConfigureModel={vi.fn()}
          onReference={vi.fn()}
          onSelection={onSelection}
        />
      </RuntimeContext.Provider>,
    );

    const trigger = await screen.findByTestId("chat-quick-model-trigger");
    await waitFor(() => {
      // AUI-3525 : le bouton distingue les homonymes
      expect(trigger).toHaveTextContent("Modèle Alpha (Model-A)");
      // AUI-3524 : correspondance exacte sensible à la casse
      expect(onSelection).toHaveBeenLastCalledWith({
        profile_id: PROF_1,
        profile_version: 2,
        model_policy: "allowed_bounded",
      });
    });

    await user.click(trigger);
    const list = await screen.findByTestId("chat-enterprise-model-list");
    // AUI-3426 : les modèles sans profil associé sont désactivés avec explication (aucun repli commun)
    const unmappedXBtn = within(list).getByRole("button", { name: /Sans Profil X/i });
    const unmappedYBtn = within(list).getByRole("button", { name: /Sans Profil Y/i });
    expect(unmappedXBtn).toBeDisabled();
    expect(unmappedYBtn).toBeDisabled();
    expect(within(unmappedXBtn).getByText("Aucun profil associé")).toBeVisible();

    // AUI-3524 & AUI-3525 : choisir la variante minuscule sélectionne PROF_2 (v5), distinct de PROF_1 (v2)
    await user.click(within(list).getByRole("button", { name: /Modèle Alpha \(model-a\)/ }));
    await waitFor(() => {
      expect(onSelection).toHaveBeenLastCalledWith({
        profile_id: PROF_2,
        profile_version: 5,
        model_policy: "allowed_bounded",
      });
    });
  });

  it("AUI-3427, AUI-3428, AUI-3432 : modèles désactivés non réactivés, attente profils avant sélection et distinction erreur/vide", async () => {
    const user = userEvent.setup();
    const disabledOnly: DynamicModelCatalogResponse = {
      source: "aifm_c14",
      fetched_at: "2026-12-27T10:00:00Z",
      policy_locked: true,
      default_model_id: "m-off",
      models: [
        {
          id: "m-off",
          display_name: "Modèle Désactivé",
          provider: "OVPT",
          capabilities: [],
          status: "disabled",
          is_default: true,
        },
        {
          id: "m-dep",
          display_name: "Modèle Obsolète",
          provider: "OVPT",
          capabilities: [],
          status: "deprecated",
          is_default: false,
        },
      ],
    };
    const activeCatalog: DynamicModelCatalogResponse = {
      source: "aifm_c14",
      fetched_at: "2026-12-27T10:00:00Z",
      policy_locked: true,
      default_model_id: "m-real",
      models: [
        {
          id: "m-real",
          display_name: "Modèle Réel",
          provider: "OVPT",
          capabilities: [],
          status: "active",
          is_default: true,
        },
      ],
    };

    // 1) AUI-3427 : catalogue 100% disabled/deprecated -> aucune réactivation
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify(disabledOnly), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      ),
    );
    const onSelectionDisabled = vi.fn();
    const transportEmpty = new FixtureTransport({
      queries: { ListProviderProfiles: ok({ profiles: [], next_after_profile_id: null }) },
    });
    const first = render(
      <RuntimeContext.Provider value={makeEnterpriseRuntime()}>
        <ChatModelPicker
          transport={transportEmpty}
          projectId={PROJ_A}
          newConversation
          writeLocked={false}
          onConfigureModel={vi.fn()}
          onReference={vi.fn()}
          onSelection={onSelectionDisabled}
        />
      </RuntimeContext.Provider>,
    );
    await user.click(await screen.findByTestId("chat-quick-model-trigger"));
    expect(await screen.findByText(/Aucun modèle entreprise actif pour le moment/i)).toBeVisible();
    expect(screen.queryByText("Modèle Désactivé")).toBeNull();
    expect(onSelectionDisabled).toHaveBeenLastCalledWith(null);
    first.unmount();

    // 2) AUI-3428 : profils encore en attente -> pas d'émission provisoire version 1
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify(activeCatalog), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      ),
    );
    const onSelectionHeld = vi.fn();
    const transportHeld = new FixtureTransport({
      queries: {
        ListProviderProfiles: ({ project_id }) =>
          ok({
            profiles: project_id === PROJ_A ? [makeProfileRow(PROF_1, "m-real", 4)] : [],
            next_after_profile_id: null,
          }),
      },
    });
    transportHeld.hold("ListProviderProfiles");
    const second = render(
      <RuntimeContext.Provider value={makeEnterpriseRuntime()}>
        <ChatModelPicker
          transport={transportHeld}
          projectId={PROJ_A}
          newConversation
          writeLocked={false}
          onConfigureModel={vi.fn()}
          onReference={vi.fn()}
          onSelection={onSelectionHeld}
        />
      </RuntimeContext.Provider>,
    );
    await waitFor(() => {
      expect(transportHeld.queries("ListProviderProfiles").length).toBeGreaterThanOrEqual(1);
    });
    expect(onSelectionHeld).not.toHaveBeenCalledWith(
      expect.objectContaining({ profile_version: 1 }),
    );
    await act(async () => {
      await transportHeld.release("ListProviderProfiles");
      await transportHeld.release("ListProviderProfiles");
    });
    await waitFor(() => {
      expect(onSelectionHeld).toHaveBeenLastCalledWith({
        profile_id: PROF_1,
        profile_version: 4,
        model_policy: "allowed_bounded",
      });
    });
    second.unmount();

    // 3) AUI-3432 : panne de découverte != absence de modèles actifs
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("Passerelle injoignable")));
    render(
      <RuntimeContext.Provider value={makeEnterpriseRuntime()}>
        <ChatModelPicker
          transport={transportEmpty}
          projectId={PROJ_A}
          newConversation
          writeLocked={false}
          onConfigureModel={vi.fn()}
          onReference={vi.fn()}
          onSelection={vi.fn()}
        />
      </RuntimeContext.Provider>,
    );
    await user.click(await screen.findByTestId("chat-quick-model-trigger"));
    expect(await screen.findByRole("alert")).toHaveTextContent("Passerelle injoignable");
    expect(screen.queryByText(/Aucun modèle entreprise actif pour le moment/i)).toBeNull();
  });

  it("AUI-3429, AUI-3430, AUI-3431, AUI-3433 : pagination complète profils entreprise, reprise dernier tour, choix disparu et abort au démontage", async () => {
    const user = userEvent.setup();
    let catalogPhase: "initial" | "without_b" | "b_back" = "initial";
    let lastManualSignal: AbortSignal | undefined;
    let holdManualRefresh = false;

    const makeCatalog = (): DynamicModelCatalogResponse => ({
      source: "aifm_c14",
      fetched_at: "2026-12-27T10:00:00Z",
      policy_locked: true,
      default_model_id: "model-a",
      models:
        catalogPhase === "without_b"
          ? [
              {
                id: "model-a",
                display_name: "Modèle A",
                provider: "OVPT",
                capabilities: [],
                status: "active",
                is_default: true,
              },
            ]
          : [
              {
                id: "model-a",
                display_name: "Modèle A",
                provider: "OVPT",
                capabilities: [],
                status: "active",
                is_default: true,
              },
              {
                id: "model-b",
                display_name: "Modèle B",
                provider: "OVPT",
                capabilities: [],
                status: "active",
                is_default: false,
              },
            ],
    });

    vi.stubGlobal(
      "fetch",
      vi.fn((input: URL | RequestInfo, init?: RequestInit) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url.includes("refresh=1") && holdManualRefresh) {
          lastManualSignal = init?.signal ?? undefined;
          return new Promise<Response>(() => {});
        }
        return Promise.resolve(
          new Response(JSON.stringify(makeCatalog()), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          }),
        );
      }),
    );

    // AUI-3429 : profil de model-b uniquement en page 2
    const transport = new FixtureTransport({
      queries: {
        ListProviderProfiles: ({ project_id, payload }) => {
          if (project_id === PROJ_A && payload.after_profile_id === null) {
            return ok({
              profiles: [makeProfileRow(PROF_1, "model-a", 1)],
              next_after_profile_id: PROF_1,
            });
          }
          if (project_id === PROJ_A && payload.after_profile_id === PROF_1) {
            return ok({
              profiles: [makeProfileRow(PROF_2, "model-b", 3)],
              next_after_profile_id: null,
            });
          }
          return ok({ profiles: [], next_after_profile_id: null });
        },
      },
    });

    const onSelection = vi.fn();
    const pinnedTurn = assistantTurn({
      turn_id: "t-b",
      message_id: "m-1",
      invocation_id: "inv-1",
      state: "succeeded",
      profile_id: PROF_2,
      profile_version: 3,
      model_id: "model-b",
      data_locality: "approved_remote",
    });

    const { unmount } = render(
      <RuntimeContext.Provider value={makeEnterpriseRuntime()}>
        <ChatModelPicker
          transport={transport}
          projectId={PROJ_A}
          newConversation={false}
          conversationProfile={pinnedTurn}
          writeLocked={false}
          onConfigureModel={vi.fn()}
          onReference={vi.fn()}
          onSelection={onSelection}
        />
      </RuntimeContext.Provider>,
    );

    // AUI-3429 + AUI-3430 : retrouve PROF_2 en page 2 et reprend le modèle B du dernier tour
    await waitFor(() => {
      expect(screen.getByTestId("chat-quick-model-trigger")).toHaveTextContent("Modèle B");
      expect(onSelection).toHaveBeenLastCalledWith({
        profile_id: PROF_2,
        profile_version: 3,
        model_policy: "allowed_bounded",
      });
    });

    // AUI-3431 : choix manuel B puis disparition puis retour -> suspend sans bascule silencieuse
    await user.click(screen.getByTestId("chat-quick-model-trigger"));
    const list = await screen.findByTestId("chat-enterprise-model-list");
    await user.click(within(list).getByRole("button", { name: /Modèle B/i }));

    catalogPhase = "without_b";
    await user.click(screen.getByTestId("chat-quick-model-trigger"));
    await user.click(screen.getByTestId("chat-models-refresh"));
    expect(await screen.findByTestId("chat-enterprise-choice-lost")).toBeVisible();
    await waitFor(() => {
      expect(onSelection).toHaveBeenLastCalledWith(null);
      expect(screen.getByTestId("chat-models-refresh")).toBeEnabled();
    });

    // Même si B réapparaît au refresh suivant, l'utilisateur doit confirmer explicitement
    catalogPhase = "b_back";
    await user.click(screen.getByTestId("chat-models-refresh"));
    expect(await screen.findByTestId("chat-enterprise-choice-lost")).toBeVisible();
    await waitFor(() => {
      expect(screen.getByTestId("chat-models-refresh")).toBeEnabled();
    });
    expect(onSelection).toHaveBeenLastCalledWith(null);

    // AUI-3433 : une actualisation manuelle en cours est annulée au démontage
    holdManualRefresh = true;
    await user.click(screen.getByTestId("chat-models-refresh"));
    expect(lastManualSignal?.aborted).toBe(false);
    unmount();
    expect(lastManualSignal?.aborted).toBe(true);
  });

  it("AUI-3456, AUI-3457 : verrou popstate, brouillon lié à la commande au départ et réponse tardive sans écraser un autre espace", async () => {
    const user = userEvent.setup();
    let submittedCmd: GuiCommandInput | undefined;
    let verifySucceeds = false;
    let resolveLateSend: ((r: CommandReceipt) => void) | undefined;
    let lateMode = false;

    const prof = makeProfileRow(PROF_1, "local-m", 1, {
      provider_kind: "ollama",
      data_locality: "local_only",
    });

    const transport = new FixtureTransport({
      queries: {
        ListConversations: ok({
          items: [
            {
              conversation_id: CONV_A,
              project_id: PROJ_A,
              title: "Fil A",
              state: "open",
              revision: 1,
              created_at_ms: EPOCH,
              updated_at_ms: EPOCH,
            },
            {
              conversation_id: CONV_B,
              project_id: PROJ_A,
              title: "Fil B",
              state: "open",
              revision: 1,
              created_at_ms: EPOCH,
              updated_at_ms: EPOCH,
            },
          ],
          next_cursor: null,
        }),
        ReadSettings: ok({ chat_default_profile: null }),
        ListProviderProfiles: ok({ profiles: [prof], next_after_profile_id: null }),
        GetProviderProfile: ok(prof),
        GetConversation: ({ payload }) =>
          ok({
            conversation: {
              conversation_id: String(payload.conversation_id),
              project_id: PROJ_A,
              title: payload.conversation_id === CONV_A ? "Fil A" : "Fil B",
              state: "open",
              revision: 1,
              created_at_ms: EPOCH,
              updated_at_ms: EPOCH,
            },
            messages: [],
            assistant_turns: [],
            next_cursor: null,
          }),
        GetCommandReceipt: () => {
          if (!submittedCmd || !verifySucceeds) {
            throw Object.assign(new Error("absent"), { code: "NotFoundOrHidden" });
          }
          return ok({ receipt: makeReceipt(submittedCmd), lineage_status: "current" });
        },
      },
      commands: {
        SendHumanMessage: (input) => {
          submittedCmd = input;
          if (lateMode) {
            return new Promise<CommandReceipt>((resolve) => {
              resolveLateSend = resolve;
            });
          }
          throw new Error("Connexion perdue après l’envoi");
        },
      },
    });

    window.history.replaceState(null, "", `/chat/${CONV_A}`);
    const { rerender } = render(
      <ChatSpace transport={transport} projectId={PROJ_A} onConfigureModel={vi.fn()} />,
    );
    await screen.findByRole("heading", { name: "Fil A" });
    await user.type(screen.getByTestId("chat-composer-input"), "Brouillon précieux A");

    // Ouvrir le fil B et déclencher un envoi à issue inconnue
    await user.click(await screen.findByRole("button", { name: /Fil B/ }));
    await screen.findByRole("heading", { name: "Fil B" });
    await user.type(screen.getByTestId("chat-composer-input"), "Message incertain B");
    await waitFor(() => {
      expect(screen.getByTestId("chat-composer-send")).toBeEnabled();
    });
    await user.click(screen.getByTestId("chat-composer-send"));
    await screen.findByText("Envoi à vérifier.");

    // AUI-3456 : un popstate vers Fil A pendant sender.locked ne bascule pas sur A
    act(() => {
      window.history.replaceState(null, "", `/chat/${CONV_A}`);
      window.dispatchEvent(new PopStateEvent("popstate"));
    });
    expect(screen.getByRole("heading", { name: "Fil B" })).toBeVisible();
    expect(window.location.pathname).toBe(`/chat/${CONV_B}`);

    // La vérification réussie de B supprime le brouillon B mais préserve intégralement celui de A
    verifySucceeds = true;
    await user.click(screen.getByRole("button", { name: "Vérifier l’envoi" }));
    await waitFor(() => {
      expect(screen.getByTestId("chat-composer-input")).toHaveValue("");
    });
    await user.click(screen.getByRole("button", { name: /Fil A/ }));
    await screen.findByRole("heading", { name: "Fil A" });
    expect(screen.getByTestId("chat-composer-input")).toHaveValue("Brouillon précieux A");

    // AUI-3457 : réponse tardive alors que l'utilisateur a navigué vers /reports
    lateMode = true;
    await waitFor(() => {
      expect(screen.getByTestId("chat-composer-send")).toBeEnabled();
    });
    await user.click(screen.getByTestId("chat-composer-send"));
    window.history.pushState(null, "", "/reports");
    rerender(
      <ChatSpace
        transport={transport}
        projectId={PROJ_A}
        active={false}
        onConfigureModel={vi.fn()}
      />,
    );
    await act(async () => {
      if (submittedCmd && resolveLateSend) {
        resolveLateSend(makeReceipt(submittedCmd));
      }
      await Promise.resolve();
    });
    expect(window.location.pathname).toBe("/reports");
  });

  it("AUI-3458, AUI-3459, AUI-3460, AUI-3461 : cycle de vie ?skill= annulé, introuvable/erreur sans 1.0.0 inventé, bandeau dérivé et paramètre consommé", async () => {
    const user = userEvent.setup();
    const skillsCatalog: SyncedSkillsCatalog = {
      skills: [
        {
          id: "skill.valid",
          name: "Audit Validé",
          description: "Contrôle sécurité réel",
          version: "2.3.0",
          triggers: [],
          markdown: "# Audit",
          source: "aifm",
        },
      ],
      count: 1,
      source: "aifm",
      enterprise_managed: true,
    };

    const transport = new FixtureTransport({
      queries: {
        ListConversations: ok({
          items: [
            {
              conversation_id: CONV_A,
              project_id: PROJ_A,
              title: "Autre fil",
              state: "open",
              revision: 1,
              created_at_ms: EPOCH,
              updated_at_ms: EPOCH,
            },
          ],
          next_cursor: null,
        }),
        GetConversation: ok({
          conversation: {
            conversation_id: CONV_A,
            project_id: PROJ_A,
            title: "Autre fil",
            state: "open",
            revision: 1,
            created_at_ms: EPOCH,
            updated_at_ms: EPOCH,
          },
          messages: [],
          assistant_turns: [],
        }),
        ReadSettings: ok({ chat_default_profile: null }),
        ListProviderProfiles: ok({ profiles: [], next_after_profile_id: null }),
      },
    });

    // 1) AUI-3459 : compétence absente -> erreur explicite, jamais de bandeau actif ni version 1.0.0
    window.history.replaceState(null, "", "/chat?skill=skill.unknown&keep=1");
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify(skillsCatalog), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      ),
    );
    const missingRender = render(
      <ChatSpace transport={transport} projectId={PROJ_A} onConfigureModel={vi.fn()} />,
    );
    expect(await screen.findByTestId("chat-skill-issue-banner")).toHaveTextContent(
      /Compétence introuvable/i,
    );
    expect(screen.queryByTestId("chat-active-skill-banner")).toBeNull();
    // Retirer consomme ?skill tout en préservant keep=1
    await user.click(
      within(screen.getByTestId("chat-skill-issue-banner")).getByRole("button", {
        name: "Retirer",
      }),
    );
    expect(window.location.search).toBe("?keep=1");
    missingRender.unmount();

    // 2) AUI-3458 : compétence annulée avant résolution peut être réappliquée au retour
    let resolveDelayed: ((res: Response) => void) | undefined;
    let callCount = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(() => {
        callCount += 1;
        if (callCount === 1) {
          return new Promise<Response>((resolve) => {
            resolveDelayed = resolve;
          });
        }
        return Promise.resolve(
          new Response(JSON.stringify(skillsCatalog), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          }),
        );
      }),
    );
    window.history.replaceState(null, "", "/chat?skill=skill.valid&keep=2");
    const { rerender } = render(
      <ChatSpace transport={transport} projectId={PROJ_A} active onConfigureModel={vi.fn()} />,
    );
    // Masquer avant résolution annule la 1re tentative
    rerender(
      <ChatSpace
        transport={transport}
        projectId={PROJ_A}
        active={false}
        onConfigureModel={vi.fn()}
      />,
    );
    resolveDelayed?.(
      new Response(JSON.stringify(skillsCatalog), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );
    // Réactiver applique bien la compétence
    rerender(
      <ChatSpace transport={transport} projectId={PROJ_A} active onConfigureModel={vi.fn()} />,
    );
    expect(await screen.findByTestId("chat-active-skill-banner")).toHaveTextContent("Audit Validé");
    // AUI-3461 : ?skill= consommé après application, keep=2 préservé
    expect(window.location.search).toBe("?keep=2");

    // AUI-3460 : retirer la pastille retire aussi le bandeau Compétence active
    await user.click(screen.getByRole("button", { name: "Retirer Audit Validé" }));
    expect(screen.queryByTestId("chat-active-skill-banner")).toBeNull();
  });

  it("AUI-3474, AUI-3475, AUI-3462 : préservation du focus lors de la résolution tardive de compétence, verrou retrait et statut entreprise du composeur", async () => {
    const user = userEvent.setup();
    let resolveSkills: ((res: Response) => void) | undefined;
    const skillsCatalog: SyncedSkillsCatalog = {
      skills: [
        {
          id: "skill.focus",
          name: "Compétence Focus",
          description: "Ne vole pas le focus",
          version: "1.2.0",
          triggers: [],
          markdown: "# Focus",
          source: "aifm",
        },
      ],
      count: 1,
      source: "aifm",
      enterprise_managed: true,
    };

    vi.stubGlobal(
      "fetch",
      vi.fn((input: URL | RequestInfo) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url.includes("/api/v1/skills/synced")) {
          return new Promise<Response>((resolve) => {
            resolveSkills = resolve;
          });
        }
        // AUI-3462 : catalogue entreprise vide terminé
        return Promise.resolve(
          new Response(
            JSON.stringify({
              source: "aifm_c14",
              fetched_at: "2026-12-27T10:00:00Z",
              policy_locked: true,
              models: [],
            } satisfies DynamicModelCatalogResponse),
            { status: 200, headers: { "Content-Type": "application/json" } },
          ),
        );
      }),
    );

    const transport = new FixtureTransport({
      queries: {
        ListConversations: ok({ items: [], next_cursor: null }),
        ListProviderProfiles: ok({ profiles: [], next_after_profile_id: null }),
      },
    });
    window.history.replaceState(null, "", "/chat?skill=skill.focus");

    const firstView = render(
      <RuntimeContext.Provider value={makeEnterpriseRuntime()}>
        <ChatSpace transport={transport} projectId={PROJ_A} onConfigureModel={vi.fn()} />
      </RuntimeContext.Provider>,
    );

    // AUI-3462 : une fois le catalogue vide chargé, la notice ne dit plus « Chargement du modèle entreprise… »
    await waitFor(() => {
      expect(screen.queryByText("Chargement du modèle entreprise…")).toBeNull();
    });
    expect(screen.getByText(/Aucun modèle entreprise actif/i)).toBeVisible();
    expect(screen.getByRole("button", { name: "Ouvrir les modèles" })).toBeVisible();

    // AUI-3474 : l'utilisateur met le focus sur la recherche historique avant résolution du catalogue de compétences
    const searchInput = screen.getByRole("searchbox", { name: "Rechercher une conversation" });
    await user.click(searchInput);
    expect(document.activeElement).toBe(searchInput);

    await act(async () => {
      resolveSkills?.(
        new Response(JSON.stringify(skillsCatalog), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      );
      await Promise.resolve();
    });

    expect(await screen.findByTestId("chat-active-skill-banner")).toBeVisible();
    // Le focus est resté sur la recherche historique !
    expect(document.activeElement).toBe(searchInput);
    firstView.unmount();

    // AUI-3475 : vérifier que Retirer du bandeau est verrouillé pendant un envoi retryable
    const retryableProf = makeProfileRow(PROF_1, "m-lock", 1, {
      provider_kind: "ollama",
      data_locality: "local_only",
    });
    const retryTransport = new FixtureTransport({
      queries: {
        ListConversations: ok({ items: [] }),
        ReadSettings: ok({ chat_default_profile: null }),
        ListProviderProfiles: ok({ profiles: [retryableProf], next_after_profile_id: null }),
        GetProviderProfile: ok(retryableProf),
      },
      commands: {
        SendHumanMessage: () => {
          throw Object.assign(new Error("Service occupé"), {
            code: "Unavailable",
            retry_class: "after_backoff",
          });
        },
      },
    });
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify(skillsCatalog), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      ),
    );
    window.history.replaceState(null, "", "/chat?skill=skill.focus");
    const lockedView = render(
      <RuntimeContext.Provider value={makeLocalRuntime()}>
        <ChatSpace transport={retryTransport} projectId={PROJ_A} onConfigureModel={vi.fn()} />
      </RuntimeContext.Provider>,
    );
    const skillBanner = await within(lockedView.container).findByTestId("chat-active-skill-banner");
    const composer = within(lockedView.container).getByTestId("chat-composer-input");
    await user.type(composer, "Question verrouillée");
    await waitFor(() => {
      expect(within(lockedView.container).getByTestId("chat-composer-send")).toBeEnabled();
    });
    await user.click(within(lockedView.container).getByTestId("chat-composer-send"));
    await within(lockedView.container).findByText("Service temporairement indisponible.");
    expect(
      within(skillBanner).getByRole("button", { name: "Retirer la compétence Compétence Focus" }),
    ).toBeDisabled();
  });

  it("AUI-3186, AUI-3187, AUI-4768, AUI-4773 : volet mobile superposé, libellés de configuration modèle distincts, suggestions différenciées et raccourcis groupés", async () => {
    const user = userEvent.setup();
    stubMatchMedia((q) => q.includes("max-width: 1023px"));
    const transport = new FixtureTransport({
      queries: {
        ListConversations: ok({ items: [], next_cursor: null }),
        ReadSettings: ok({ chat_default_profile: null }),
        ListProviderProfiles: ok({ profiles: [], next_after_profile_id: null }),
      },
    });
    const onOpenJourney = vi.fn();

    const mobileView = render(
      <RuntimeContext.Provider value={makeLocalRuntime()}>
        <ChatSpace
          transport={transport}
          projectId={PROJ_A}
          onConfigureModel={vi.fn()}
          onOpenJourney={onOpenJourney}
        />
      </RuntimeContext.Provider>,
    );

    // AUI-3186 : sur mobile <= 768px, l'historique est fermé au départ et s'ouvre en volet superposé refermable
    expect(screen.queryByTestId("chat-history-mobile-drawer")).toBeNull();
    await user.click(screen.getByRole("button", { name: "Historique" }));
    const drawer = await screen.findByTestId("chat-history-mobile-drawer");
    expect(drawer).toHaveAttribute("role", "dialog");
    expect(drawer).toHaveAttribute("aria-modal", "true");
    await user.click(within(drawer).getByRole("button", { name: "Nouvelle question" }));
    expect(screen.queryByTestId("chat-history-mobile-drawer")).toBeNull();

    // AUI-3187 : les deux entrées de réglage modèle portent des libellés distincts
    expect(
      await screen.findByRole("button", { name: "Gérer les profils de modèles" }),
    ).toBeVisible();
    expect(await screen.findByRole("button", { name: "Ajouter un modèle local" })).toBeVisible();

    // AUI-4768 : préremplissage vs navigation vers un autre espace clairement différenciés
    const prefillBtn = screen.getByRole("button", { name: "Faire le point" });
    const navWfBtn = screen.getByRole("button", { name: "Créer un workflow" });
    expect(prefillBtn).toHaveAttribute("data-action", "prefill");
    expect(navWfBtn).toHaveAttribute("data-action", "navigate");
    expect(prefillBtn).toHaveAccessibleDescription(/Préremplit/i);
    expect(navWfBtn).toHaveAccessibleDescription(/Ouvre l’espace Workflows/i);
    mobileView.unmount();

    // AUI-4773 : les deux raccourcis clavier sont regroupés chacun dans un item indivisible
    const prof = makeProfileRow(PROF_1, "local-ok", 1, {
      provider_kind: "ollama",
      data_locality: "local_only",
    });
    const readyTransport = new FixtureTransport({
      queries: {
        ListConversations: ok({ items: [] }),
        ReadSettings: ok({ chat_default_profile: null }),
        ListProviderProfiles: ok({ profiles: [prof], next_after_profile_id: null }),
        GetProviderProfile: ok(prof),
      },
    });
    const readyView = render(
      <RuntimeContext.Provider value={makeLocalRuntime()}>
        <ChatSpace transport={readyTransport} projectId={PROJ_A} onConfigureModel={vi.fn()} />
      </RuntimeContext.Provider>,
    );
    await waitFor(() => {
      expect(readyView.container.querySelectorAll(".chat-shortcut-item")).toHaveLength(2);
    });
    expect(chatCssRaw).toContain(".chat-shortcut-item {\n  white-space: nowrap;\n}");
  });

  it("AUI-3422, AUI-3464, AUI-4256 : provenance distant observé vs approuvé, distinction des participants et liens nouvel onglet annoncés", async () => {
    const transport = new FixtureTransport({
      markdown: {
        blocks: [
          {
            kind: "paragraph",
            children: [
              {
                kind: "link",
                href: "https://example.org/docs",
                title: "Documentation",
                children: [{ kind: "text", text: "Voir la doc" }],
              },
              { kind: "text", text: " · " },
              {
                kind: "link",
                href: "javascript:alert(1)",
                title: null,
                children: [{ kind: "text", text: "Lien rejeté" }],
              },
            ],
          },
        ],
        total_nodes: 5,
        blocked_raw_html_count: 0,
        blocked_url_count: 1,
        truncated: false,
      },
    });

    const baseTurn = {
      turn_id: "t1",
      message_id: "m1",
      response_message_id: "r1",
      invocation_id: "inv1",
      state: "succeeded",
      profile_id: PROF_1,
      profile_version: 1,
      model_id: "m-test",
    };

    const { container } = render(
      <RuntimeContext.Provider value={makeLocalRuntime()}>
        <ChatProvenance
          turn={assistantTurn({
            ...baseTurn,
            data_locality: "approved_remote",
            observed_locality: "remote",
          })}
        />
        <ChatProvenance
          turn={assistantTurn({
            ...baseTurn,
            turn_id: "t2",
            data_locality: "approved_remote",
            observed_locality: "approved_remote",
          })}
        />
        <ChatProvenance
          turn={assistantTurn({
            ...baseTurn,
            turn_id: "t3",
            data_locality: "local_only",
            observed_locality: "local",
          })}
        />
        <ChatMessageView
          item={chatMessage({
            message_id: "msg-p1",
            author: "uid:501",
            body: "Message opérateur 501",
            created_at_ms: EPOCH,
            attachments: [],
          })}
          mine={false}
          operatorUid={999}
          transport={transport}
        />
        <ChatMessageView
          item={chatMessage({
            message_id: "msg-p2",
            author: "uid:502",
            body: "Message opérateur 502",
            created_at_ms: EPOCH,
            attachments: [],
          })}
          mine={false}
          operatorUid={999}
          transport={transport}
        />
        <ChatMarkdown body="[Voir la doc](https://example.org/docs)" transport={transport} />
      </RuntimeContext.Provider>,
    );

    // AUI-3422 : remote -> Distant observé, approved_remote -> Distant approuvé, local -> Local observé
    expect(screen.getByText("Distant observé")).toBeVisible();
    expect(screen.getByText("Distant approuvé")).toBeVisible();
    expect(screen.getByText("Local observé")).toBeVisible();

    // AUI-3464 : deux participants distincts sont identifiables
    expect(screen.getByText("Compte #501")).toBeVisible();
    expect(screen.getByText("Compte #502")).toBeVisible();

    // AUI-4256 : le lien validé annonce l'ouverture dans un nouvel onglet (et conserve textContent)
    const link = await screen.findByRole("link", { name: "Voir la doc" });
    expect(link).toHaveAttribute("target", "_blank");
    expect(link).toHaveAccessibleDescription("Ouvre dans un nouvel onglet");
    expect(link).toHaveAttribute("title", "Documentation (ouvre dans un nouvel onglet)");
    expect(link.textContent).toBe("Voir la doc");
    expect(screen.getByText("Lien rejeté").closest("a")).toBeNull();
    expect(container.querySelectorAll("a")).toHaveLength(1);
    expect(chatCssRaw).toContain('.chat-markdown a[target="_blank"]::after');
  });

  it("AUI-3850, AUI-4261, AUI-3463, AUI-4772 : persistance recherche historique au repli, lecteur sans création, retour page valide en erreur et recherche hors ligne distincte", async () => {
    const user = userEvent.setup();
    let failCursor: string | null = null;
    const transport = new FixtureTransport({
      queries: {
        ListConversations: ({ payload }) => {
          const cur = typeof payload.opaque_cursor === "string" ? payload.opaque_cursor : null;
          if (cur !== null && cur === failCursor) {
            throw new Error(`Erreur page ${cur}`);
          }
          return ok({
            items: [
              {
                conversation_id: cur ? CONV_B : CONV_A,
                project_id: PROJ_A,
                title: cur ? `Fil ${cur}` : "Fil Page 1",
                state: "open",
                revision: 1,
                created_at_ms: EPOCH,
                updated_at_ms: EPOCH,
              },
            ],
            next_cursor: cur === null ? "p2" : cur === "p2" ? "p3" : null,
          });
        },
        SearchConversations: ({ payload }) =>
          ok({
            items: [
              {
                conversation_id: CONV_B,
                project_id: PROJ_A,
                title: `Résultat ${String(payload.query)}`,
                state: "open",
                revision: 1,
                created_at_ms: EPOCH,
                updated_at_ms: EPOCH,
              },
            ],
            next_cursor: payload.opaque_cursor ? null : "search-p2",
          }),
        GetConversation: ok({
          conversation: {
            conversation_id: CONV_A,
            project_id: PROJ_A,
            title: "Fil Page 1",
            state: "open",
            revision: 1,
            created_at_ms: EPOCH,
            updated_at_ms: EPOCH,
          },
          messages: [],
          assistant_turns: [],
        }),
        ReadSettings: ok({ chat_default_profile: null }),
        ListProviderProfiles: ok({ profiles: [], next_after_profile_id: null }),
      },
    });

    // 1) AUI-3850 : refermer puis rouvrir l'historique conserve le filtre et la page
    const viewA = render(
      <ChatSpace transport={transport} projectId={PROJ_A} onConfigureModel={vi.fn()} />,
    );
    const searchBox = screen.getByRole("searchbox", { name: "Rechercher une conversation" });
    await user.type(searchBox, "audit");
    await screen.findByRole("button", { name: /Résultat audit/ });
    await user.click(screen.getByRole("button", { name: "Conversations suivantes" }));
    // Refermer puis rouvrir l'historique
    await user.click(screen.getByRole("button", { name: "Historique" }));
    expect(screen.queryByRole("searchbox", { name: "Rechercher une conversation" })).toBeNull();
    await user.click(screen.getByRole("button", { name: "Historique" }));
    expect(screen.getByRole("searchbox", { name: "Rechercher une conversation" })).toHaveValue(
      "audit",
    );
    expect(screen.getByRole("button", { name: "Page précédente" })).toBeVisible();
    viewA.unmount();

    // 2) AUI-4261 : lecteur ne peut pas ouvrir Nouvelle question (historique ouvert et fermé) mais peut lire un fil
    const readOnlyRuntime = makeLocalRuntime({
      runtimeMode: "web",
      remoteSession: {
        auth_mode: "oidc",
        authenticated: true,
        actor_label: "oidc:reader",
        display_name: "Lecteur",
        read_only: true,
        csrf_token: null,
        unauthenticated_remote_warning: false,
        remote_mode: true,
        secure_context_required_for_clipboard: true,
        capabilities: { secret_write_only: false, remote_oauth: false },
      },
    });
    const viewRO = render(
      <RuntimeContext.Provider value={readOnlyRuntime}>
        <ChatSpace transport={transport} projectId={PROJ_A} onConfigureModel={vi.fn()} />
      </RuntimeContext.Provider>,
    );
    const newBtnInHistory = screen.getByRole("button", { name: "Nouvelle question" });
    expect(newBtnInHistory).toBeDisabled();
    expect(newBtnInHistory).toHaveAccessibleDescription(/lecture seule/i);
    // Fermer l'historique -> bouton d'en-tête également désactivé avec explication
    await user.click(screen.getByRole("button", { name: "Historique" }));
    const newBtnInHeader = screen.getByRole("button", { name: "Nouvelle question" });
    expect(newBtnInHeader).toBeDisabled();
    expect(newBtnInHeader).toHaveAccessibleDescription(/lecture seule/i);
    viewRO.unmount();

    // 3) AUI-3463 & AUI-4772 : retour page valide sur erreur page 2/3 + recherche hors ligne distincte
    const { rerender } = render(
      <ChatHistory
        id="h-p"
        transport={transport}
        projectId={PROJ_A}
        activeId={null}
        enabled
        selectionLocked={false}
        refresh={0}
        onSelect={vi.fn()}
        onNew={vi.fn()}
      />,
    );
    await screen.findByRole("button", { name: /Fil Page 1/ });
    await user.click(screen.getByRole("button", { name: "Conversations suivantes" }));
    await screen.findByRole("button", { name: /Fil p2/ });
    failCursor = "p3";
    await user.click(screen.getByRole("button", { name: "Conversations suivantes" }));
    expect(await screen.findByRole("button", { name: "Page précédente" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Début" })).toBeVisible();

    rerender(
      <ChatHistory
        id="h-p"
        transport={transport}
        projectId={PROJ_A}
        activeId={null}
        enabled={false}
        selectionLocked={false}
        refresh={0}
        onSelect={vi.fn()}
        onNew={vi.fn()}
      />,
    );
    const offlineSearch = screen.getByRole("searchbox", { name: "Rechercher une conversation" });
    expect(offlineSearch).toBeDisabled();
    expect(offlineSearch).toHaveAttribute("data-unavailable", "true");
    expect(offlineSearch).toHaveAccessibleDescription(/connecté/i);
  });

  it("AUI-3851, AUI-4566 : vérification sans mention de service local ni cause inventée pour un reçu bloqué", () => {
    const baseSender = {
      locked: true,
      checking: false,
      submit: vi.fn(),
      verify: vi.fn(),
      retry: vi.fn(),
      reset: vi.fn(),
    };
    const dummyCommand: GuiCommandInput = {
      command_id: "cmd-1",
      aggregate_id: CONV_A,
      project_id: PROJ_A,
      expected_revision: 0,
      payload: {},
    };

    const { rerender } = render(
      <ChatSendStatus
        active
        sender={{
          ...baseSender,
          state: {
            kind: "unknown",
            command: dummyCommand,
            check: "unconfirmed",
            details: "en attente",
          },
        }}
      />,
    );
    // AUI-3851 : ne parle pas de service local
    expect(screen.getByText(/service de conversation ne confirme pas encore/i)).toBeVisible();
    expect(screen.queryByText(/service local/i)).toBeNull();

    rerender(
      <ChatSendStatus
        active
        sender={{
          ...baseSender,
          state: {
            kind: "unknown",
            command: dummyCommand,
            check: "historical",
            details: "ancienne lignée",
          },
        }}
      />,
    );
    expect(screen.getByText(/redémarrage antérieur du service de conversation/i)).toBeVisible();

    // AUI-4566 : reçu bloqué sans motif ne présume ni sécurité ni budget
    rerender(
      <ChatSendStatus
        active
        sender={{
          ...baseSender,
          locked: false,
          state: { kind: "refused", code: "blocked", details: "rcpt-1", reason: null },
        }}
      />,
    );
    expect(screen.getByText(/raison non précisée par le service/i)).toBeVisible();
    expect(screen.queryByText(/politique de sécurité ou de budget/i)).toBeNull();

    // Avec motif explicite confirmé, la cause est annoncée
    rerender(
      <ChatSendStatus
        active
        sender={{
          ...baseSender,
          locked: false,
          state: {
            kind: "refused",
            code: "blocked",
            details: "rcpt-2",
            reason: "budget_exhausted",
          },
        }}
      />,
    );
    expect(screen.getByText(/budget configuré est atteint/i)).toBeVisible();
  });

  it("AUI-4528, AUI-4529, AUI-4530, AUI-4771 : préférence hors page avec nom réel, exclusion profils suspendus, relance après erreur directe et description ARIA de qualification", async () => {
    const user = userEvent.setup();
    const suspendedRow = makeProfileRow(PROF_2, "modele-suspendu", 1, {
      provider_kind: "ollama",
      data_locality: "local_only",
      subject_status: "suspended",
    });
    let failDirectLookup = true;

    const transport = new FixtureTransport({
      queries: {
        ReadSettings: ok({
          chat_default_profile: {
            profile_id: PROF_1,
            profile_version: 2,
            configuration_digest: DIGEST_1,
          },
        }),
        ListProviderProfiles: ok({
          profiles: [suspendedRow],
          next_after_profile_id: null,
        }),
        GetProviderProfile: ({ payload }) => {
          if (payload.profile_id === PROF_1 && failDirectLookup) {
            throw Object.assign(new Error("Erreur temporaire"), { code: "InternalError" });
          }
          return ok(
            makeProfileRow(PROF_1, "qwen3-offpage:14b", 2, {
              provider_kind: "ollama",
              data_locality: "local_only",
              qualification: "required",
            }),
          );
        },
        ReadPolicySummary: ok({ provider_probe_mandates: [] }),
      },
    });

    const onSelection = vi.fn();
    render(
      <RuntimeContext.Provider value={makeLocalRuntime()}>
        <ChatModelPicker
          transport={transport}
          projectId={PROJ_A}
          newConversation
          writeLocked={false}
          onConfigureModel={vi.fn()}
          onReference={vi.fn()}
          onSelection={onSelection}
        />
      </RuntimeContext.Provider>,
    );

    const trigger = await screen.findByTestId("chat-quick-model-trigger");
    await user.click(trigger);

    // AUI-4529 : le profil suspendu n'est pas auto-sélectionné et un avis l'indique indisponible
    expect(await screen.findByTestId("chat-suspended-profiles-notice")).toHaveTextContent(
      /modele-suspendu/,
    );
    expect(onSelection).toHaveBeenLastCalledWith(null);

    // AUI-4530 : après échec temporaire de la lecture directe, le bouton « Relire les profils » est disponible
    const reloadBtn = await screen.findByRole("button", { name: "Relire les profils" });
    failDirectLookup = false;
    await user.click(reloadBtn);

    // AUI-4528 : la préférence retrouvée hors page affiche le vrai nom du modèle (jamais provider-profile:...)
    await waitFor(() => {
      expect(trigger).toHaveTextContent("qwen3-offpage:14b");
    });
    expect(trigger).not.toHaveTextContent(`provider-profile:${PROF_1}`);

    // AUI-4771 : l'état de qualification est relié via aria-describedby au bouton du sélecteur
    expect(trigger).toHaveAccessibleName("Choisir un modèle, qwen3-offpage:14b");
    expect(trigger).toHaveAccessibleDescription("À qualifier");
  });

  it("AUI-4531, AUI-4532, AUI-4533 : pagination tardive ignorée, page de brouillons sans version_id et statuts workflow localisés en français une seule fois", async () => {
    const user = userEvent.setup();
    let resolveStaleKnowledge: ((r: QueryResponse) => void) | undefined;
    const skillCursors: (string | undefined)[] = [];

    const transport = new FixtureTransport({
      queries: {
        ListProjects: ok([]),
        ListWorkflows: ok({
          items: [
            { workflow_id: PROJ_A, workflow_version_id: "wfv-1", version: 1, status: "published" },
            { workflow_id: CONV_A, workflow_version_id: "wfv-2", version: 2, status: "deprecated" },
            { workflow_id: CONV_B, workflow_version_id: "wfv-3", version: 3, status: "revoked" },
            { workflow_id: PROF_1, workflow_version_id: "wfv-4", version: 4, status: "draft" },
          ],
          next_cursor: null,
        }),
        SearchSkills: ({ payload }) => {
          const cur = typeof payload.opaque_cursor === "string" ? payload.opaque_cursor : undefined;
          skillCursors.push(cur);
          if (cur === undefined) {
            return ok({
              items: [{ id: "skill-pub-1", version_id: "sv-1", version: "1.0.0" }],
              next_cursor: "sk-p2",
            });
          }
          if (cur === "sk-p2") {
            // Page 2 composée uniquement de brouillons sans version_id
            return ok({
              items: [{ id: "skill-draft-only", version_id: null, version: "0.0.0" }],
              next_cursor: "sk-p3",
            });
          }
          return ok({
            items: [{ id: "skill-pub-3", version_id: "sv-3", version: "3.0.0" }],
            next_cursor: null,
          });
        },
        SearchKnowledge: ({ payload }) => {
          const query = typeof payload.query === "string" ? payload.query : "";
          const cur = typeof payload.opaque_cursor === "string" ? payload.opaque_cursor : undefined;
          if (query === "" && cur === "kn-stale-p2") {
            return new Promise<QueryResponse>((resolve) => {
              resolveStaleKnowledge = resolve;
            });
          }
          if (query === "beta") {
            return ok({
              items: [{ entry_id: "k-beta", kind: "document", title: "Doc Beta" }],
              next_cursor: "kn-beta-p2",
            });
          }
          return ok({
            items: [{ entry_id: "k-init", kind: "document", title: "Doc Initial" }],
            next_cursor: "kn-stale-p2",
          });
        },
      },
    });

    render(
      <ChatReferencePicker
        transport={transport}
        projectId={PROJ_A}
        onSelect={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    // AUI-4532 : charger la page 2 de brouillons avance bien vers sk-p3 puis termine à null
    await user.click(await screen.findByRole("button", { name: "Charger plus de compétences" }));
    await user.click(await screen.findByRole("button", { name: "Charger plus de compétences" }));
    expect(skillCursors).toEqual([undefined, "sk-p2", "sk-p3"]);
    expect(screen.queryByRole("button", { name: "Charger plus de compétences" })).toBeNull();

    // AUI-4531 : lancer Charger plus de connaissances (page 2 ancienne), changer de terme vers « beta », puis résoudre la page tardive
    await user.click(await screen.findByRole("button", { name: "Charger plus de connaissances" }));
    const searchInput = screen.getByRole("combobox", { name: "Rechercher une référence" });
    await user.type(searchInput, "beta");
    await waitFor(() => {
      expect(
        transport.queries("SearchKnowledge").some((q) => q.request.payload.query === "beta"),
      ).toBe(true);
    });
    await act(async () => {
      resolveStaleKnowledge?.(
        ok({
          items: [{ entry_id: "k-old", kind: "document", title: "Doc Obsolète Terme A" }],
          next_cursor: "kn-wrong-cursor",
        }),
      );
      await Promise.resolve();
    });

    // AUI-4533 : les 4 statuts sont localisés en français une seule fois (pas de published/draft/revoked/deprecated)
    await user.clear(searchInput);
    if (searchInput.getAttribute("aria-expanded") !== "true") {
      await user.click(
        screen.getByRole("button", { name: "Afficher les choix pour Rechercher une référence" }),
      );
    }
    await waitFor(() => {
      const options = screen.getAllByRole("option");
      const texts = options.map((opt) => opt.textContent);
      expect(texts.some((t) => t.includes("(publié)") && !t.includes("published"))).toBe(true);
      expect(texts.some((t) => t.includes("(obsolète)") && !t.includes("deprecated"))).toBe(true);
      expect(texts.some((t) => t.includes("(révoqué)") && !t.includes("revoked"))).toBe(true);
      expect(texts.some((t) => t.includes("(brouillon)") && !t.includes("draft"))).toBe(true);
      expect(texts.some((t) => t.includes("Doc Obsolète Terme A"))).toBe(false);
    });
  });

  it("AUI-4560, AUI-4561, AUI-4562, AUI-4563 : export multi-pages complet, restauration brouillon par fil, isolation distincte des nouvelles questions et annonce non déclenchée au chargement initial", async () => {
    const user = userEvent.setup();
    const exportSpy = vi.spyOn(markdownExport, "downloadMarkdownFile").mockReturnValue(true);

    let extraAssistantReply = false;
    const prof = makeProfileRow(PROF_1, "local-exp", 1, {
      provider_kind: "ollama",
      data_locality: "local_only",
    });

    const transport = new FixtureTransport({
      queries: {
        ListConversations: ok({
          items: [
            {
              conversation_id: CONV_A,
              project_id: PROJ_A,
              title: "Fil 3 Pages",
              state: "open",
              revision: 3,
              created_at_ms: EPOCH,
              updated_at_ms: EPOCH,
            },
            {
              conversation_id: CONV_B,
              project_id: PROJ_A,
              title: "Fil Cible B",
              state: "open",
              revision: 1,
              created_at_ms: EPOCH,
              updated_at_ms: EPOCH,
            },
          ],
          next_cursor: null,
        }),
        ReadSettings: ok({ chat_default_profile: null }),
        ListProviderProfiles: ok({ profiles: [prof], next_after_profile_id: null }),
        GetProviderProfile: ok(prof),
        GetConversation: ({ payload }) => {
          const cid = String(payload.conversation_id);
          const cur = typeof payload.opaque_cursor === "string" ? payload.opaque_cursor : undefined;
          if (cid === CONV_B) {
            return ok({
              conversation: {
                conversation_id: CONV_B,
                project_id: PROJ_A,
                title: "Fil Cible B",
                state: "open",
                revision: 1,
                created_at_ms: EPOCH,
                updated_at_ms: EPOCH,
              },
              messages: [],
              assistant_turns: [],
              next_cursor: null,
            });
          }
          if (cur === "tail_before_2") {
            return ok({
              conversation: {
                conversation_id: CONV_A,
                project_id: PROJ_A,
                title: "Fil 3 Pages",
                state: "open",
                revision: 3,
                created_at_ms: EPOCH,
                updated_at_ms: EPOCH,
              },
              messages: [
                {
                  message_id: "m-p2",
                  author: "uid:0",
                  body: "Message page 2",
                  created_at_ms: EPOCH + 2,
                  attachments: [],
                },
              ],
              assistant_turns: [],
              next_cursor: "tail_before_1",
            });
          }
          if (cur === "tail_before_1") {
            return ok({
              conversation: {
                conversation_id: CONV_A,
                project_id: PROJ_A,
                title: "Fil 3 Pages",
                state: "open",
                revision: 3,
                created_at_ms: EPOCH,
                updated_at_ms: EPOCH,
              },
              messages: [
                {
                  message_id: "m-p1",
                  author: "uid:0",
                  body: "Message page 1",
                  created_at_ms: EPOCH + 1,
                  attachments: [],
                },
              ],
              assistant_turns: [],
              next_cursor: null,
            });
          }
          return ok({
            conversation: {
              conversation_id: CONV_A,
              project_id: PROJ_A,
              title: "Fil 3 Pages",
              state: "open",
              revision: 3,
              created_at_ms: EPOCH,
              updated_at_ms: EPOCH,
            },
            messages: [
              {
                message_id: "m-p3",
                author: "assistant",
                body: "Ancienne réponse page 3",
                created_at_ms: EPOCH + 3,
                attachments: [],
              },
              ...(extraAssistantReply
                ? [
                    {
                      message_id: "m-p4",
                      author: "assistant",
                      body: "Nouvelle réponse en direct",
                      created_at_ms: EPOCH + 4,
                      attachments: [],
                    },
                  ]
                : []),
            ],
            assistant_turns: [],
            next_cursor: "tail_before_2",
          });
        },
        GetCommandReceipt: () => {
          throw Object.assign(new Error("Expiré"), {
            reason_code: "IDEMPOTENCY_WINDOW_EXPIRED",
          });
        },
      },
      commands: {
        SendHumanMessage: () => {
          throw new Error("Connexion perdue après l’envoi");
        },
      },
    });

    window.history.replaceState(null, "", `/chat/${CONV_A}`);
    const { container } = render(
      <ChatSpace
        transport={transport}
        projectId={PROJ_A}
        operatorUid={0}
        onConfigureModel={vi.fn()}
      />,
    );

    // AUI-4563 : l'ouverture initiale d'un fil contenant déjà une réponse n'annonce pas de nouvelle réponse
    await screen.findByText("Ancienne réponse page 3");
    const liveRegion = container.querySelector('[aria-live="polite"]');
    expect(liveRegion?.textContent).not.toContain("Nouvelle réponse de l’assistant reçue.");

    // Une réponse ultérieure arrivant après l'ouverture déclenche bien l'annonce
    extraAssistantReply = true;
    await user.click(screen.getByRole("button", { name: "Actualiser" }));
    await screen.findByText("Nouvelle réponse en direct");
    expect(liveRegion?.textContent).toContain("Nouvelle réponse de l’assistant reçue.");

    // AUI-4560 : l'export récupère les 3 pages complètes avant téléchargement
    await user.click(screen.getByTestId("chat-export-markdown"));
    await waitFor(() => {
      expect(exportSpy).toHaveBeenCalledTimes(1);
    });
    const exportedContent = exportSpy.mock.calls[0]?.[1] ?? "";
    expect(exportedContent).toContain("Message page 1");
    expect(exportedContent).toContain("Message page 2");
    expect(exportedContent).toContain("Ancienne réponse page 3");

    // AUI-4561 : la restauration de brouillon reste liée à son fil et n'apparaît pas dans Fil B
    await user.click(screen.getByRole("button", { name: "Nouvelle question" }));
    await user.type(screen.getByTestId("chat-composer-input"), "Brouillon origine nouveau");
    await user.click(screen.getByRole("button", { name: "Faire le point" }));
    await user.click(screen.getByRole("button", { name: "Remplacer le texte" }));
    expect(screen.getByRole("button", { name: "Restaurer le brouillon précédent" })).toBeVisible();

    await user.click(screen.getByRole("button", { name: /Fil Cible B/ }));
    await screen.findByRole("heading", { name: "Fil Cible B" });
    await user.type(screen.getByTestId("chat-composer-input"), "Brouillon distinct B");
    expect(screen.queryByRole("button", { name: "Restaurer le brouillon précédent" })).toBeNull();

    // AUI-4562 : deux créations successives à reçu expiré conservent chacune leur suivi et repartent d'un brouillon vide
    await user.click(screen.getByRole("button", { name: "Nouvelle question" }));
    const composer = screen.getByTestId("chat-composer-input");
    await user.clear(composer);
    await user.type(composer, "Nouvelle question incertaine 1");
    await waitFor(() => {
      expect(screen.getByTestId("chat-composer-send")).toBeEnabled();
    });
    await user.click(screen.getByTestId("chat-composer-send"));
    await user.click(await screen.findByRole("button", { name: "Vérifier l’envoi" }));
    await user.click(
      await screen.findByRole("button", { name: "Conserver le suivi et ouvrir un autre fil" }),
    );
    expect(composer).toHaveValue("");

    await user.type(composer, "Nouvelle question incertaine 2");
    await waitFor(() => {
      expect(screen.getByTestId("chat-composer-send")).toBeEnabled();
    });
    await user.click(screen.getByTestId("chat-composer-send"));
    await user.click(await screen.findByRole("button", { name: "Vérifier l’envoi" }));
    await user.click(
      await screen.findByRole("button", { name: "Conserver le suivi et ouvrir un autre fil" }),
    );
    expect(composer).toHaveValue("");
    const isolatedBanner = await screen.findByTestId("chat-isolated-new-unknowns-banner");
    expect(isolatedBanner).toHaveTextContent(/2 nouvelles questions précédentes non confirmées/i);
    expect(isolatedBanner).toHaveTextContent("Nouvelle question incertaine 1");
    expect(isolatedBanner).toHaveTextContent("Nouvelle question incertaine 2");
  });

  it("AUI-4564, AUI-4565 : signal options modèle consommé par fil et erreur explicite sur échec des messages précédents", async () => {
    const user = userEvent.setup();
    let failOlder = true;
    const prof = makeProfileRow(PROF_1, "local-opt", 1, {
      provider_kind: "ollama",
      data_locality: "local_only",
    });

    const transport = new FixtureTransport({
      queries: {
        ListConversations: ok({
          items: [
            {
              conversation_id: CONV_A,
              project_id: PROJ_A,
              title: "Fil Limite A",
              state: "open",
              revision: 2,
              created_at_ms: EPOCH,
              updated_at_ms: EPOCH,
            },
            {
              conversation_id: CONV_B,
              project_id: PROJ_A,
              title: "Fil Limite B",
              state: "open",
              revision: 2,
              created_at_ms: EPOCH,
              updated_at_ms: EPOCH,
            },
          ],
          next_cursor: null,
        }),
        ReadSettings: ok({ chat_default_profile: null }),
        ListProviderProfiles: ok({ profiles: [prof], next_after_profile_id: null }),
        GetProviderProfile: ok(prof),
        ReadPolicySummary: ok({ provider_probe_mandates: [] }),
        GetConversation: ({ payload }) => {
          const cid = String(payload.conversation_id);
          if (payload.opaque_cursor === "tail_before_1") {
            if (failOlder) throw new Error("Page antérieure indisponible");
            return ok({
              conversation: {
                conversation_id: cid,
                project_id: PROJ_A,
                title: "Fil Limite A",
                state: "open",
                revision: 2,
                created_at_ms: EPOCH,
                updated_at_ms: EPOCH,
              },
              messages: [
                {
                  message_id: "m-old-1",
                  author: "uid:0",
                  body: "Ancien message récupéré",
                  created_at_ms: EPOCH - 10,
                  attachments: [],
                },
              ],
              assistant_turns: [],
              next_cursor: null,
            });
          }
          return ok({
            conversation: {
              conversation_id: cid,
              project_id: PROJ_A,
              title: cid === CONV_A ? "Fil Limite A" : "Fil Limite B",
              state: "open",
              revision: 2,
              created_at_ms: EPOCH,
              updated_at_ms: EPOCH,
            },
            messages: [
              {
                message_id: `m-cur-${cid}`,
                author: "uid:0",
                body: `Message actuel ${cid === CONV_A ? "A" : "B"}`,
                created_at_ms: EPOCH,
                attachments: [],
              },
            ],
            assistant_turns: [],
            next_cursor: cid === CONV_A ? "tail_before_1" : null,
          });
        },
      },
    });

    window.history.replaceState(null, "", `/chat/${CONV_A}`);
    render(
      <RuntimeContext.Provider value={makeLocalRuntime()}>
        <ChatSpace transport={transport} projectId={PROJ_A} onConfigureModel={vi.fn()} />
      </RuntimeContext.Provider>,
    );

    // AUI-4565 : échec de loadOlderPages affiche une alerte dédiée avec Réessayer puis charge après reprise
    await screen.findByText("Message actuel A");
    await user.click(screen.getByRole("button", { name: "Afficher les messages précédents" }));
    const errBox = await screen.findByTestId("chat-older-pages-error");
    expect(errBox).toHaveAttribute("role", "alert");
    expect(screen.getByText("Message actuel A")).toBeVisible();
    failOlder = false;
    await user.click(within(errBox).getByRole("button", { name: "Réessayer" }));
    expect(await screen.findByText("Ancien message récupéré")).toBeVisible();

    // AUI-4564 : Corriger la limite dans Fil A ne rouvre pas les options dans Fil B
    await user.click(await screen.findByRole("button", { name: /Choisir un modèle, local-opt/ }));
    await user.click(screen.getByText("Options de réponse"));
    const limitInput = screen.getByRole("spinbutton", {
      name: "Longueur maximale de réponse (jetons)",
    });
    await user.clear(limitInput);
    await user.type(limitInput, "9999");
    await user.keyboard("{Escape}");
    await user.click(screen.getByRole("button", { name: "Corriger la limite" }));
    expect(await screen.findByRole("dialog", { name: "Choisir un modèle" })).toBeVisible();
    await user.keyboard("{Escape}");

    await user.click(screen.getByRole("button", { name: /Fil Limite B/ }));
    await screen.findByRole("heading", { name: "Fil Limite B" });
    expect(screen.queryByRole("dialog", { name: "Choisir un modèle" })).toBeNull();
  });

  it("AUI-3980, AUI-4769, AUI-3981, AUI-4770 : CSS responsive groupe actions, sous-titre équilibré, repli resize vertical et alignement Envoyer", () => {
    // AUI-3980 & AUI-4770 : le groupe Référence + Envoyer s'aligne à droite et autorise le retour à la ligne + rétrécissement
    expect(chatCssRaw).toMatch(
      /\.chat-compose-submit-group\s*\{[^}]*flex-wrap:\s*wrap;[^}]*justify-content:\s*flex-end;[^}]*margin-inline-start:\s*auto;[^}]*min-inline-size:\s*0;[^}]*max-inline-size:\s*100%;/s,
    );
    // AUI-4769 : sous-titre équilibré et élargi dans la colonne disponible
    expect(chatCssRaw).toMatch(
      /\.chat-welcome-subtitle\s*\{[^}]*max-inline-size:\s*42rem;[^}]*text-wrap:\s*balance;/s,
    );
    // AUI-3981 : resize: vertical dans la règle de base, resize: none réservé à @supports (field-sizing: content)
    expect(chatCssRaw).toMatch(/\.chat-compose-form textarea\s*\{[^}]*resize:\s*vertical;/s);
    expect(chatCssRaw).toMatch(
      /@supports\s*\(field-sizing:\s*content\)\s*\{\s*\.chat-compose-form textarea\s*\{[^}]*field-sizing:\s*content;[^}]*resize:\s*none;/s,
    );
  });
});
