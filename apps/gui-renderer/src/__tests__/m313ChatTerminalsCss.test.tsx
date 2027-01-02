// SPDX-License-Identifier: Apache-2.0

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RemoteAuthGate, SSO_SILENT_TRIED_STORAGE_KEY } from "../components/RemoteAuthGate";
import { SmartField } from "../components/SmartField";
import { computeInitials } from "../components/ui/humanIdentity";
import { modelOptionSlug } from "../components/ui/modelCatalog";
import { buildCanonicalUrl, parseUnleashRoute } from "../ipc/router";
import { RuntimeContext, type RuntimeContextValue } from "../ipc/runtimeContext";
import type {
  CommandReceipt,
  MarkdownDocumentAst,
  QueryResponse,
  StreamSubscription,
  TransportAdapter,
} from "../ipc/types";
import type { WebAuthStatus } from "../ipc/webBridge";
import { ChatSpace } from "../spaces/ChatSpace";
import { ChatMarkdown } from "../spaces/chat/ChatMarkdown";
import { ChatModelPicker } from "../spaces/chat/ChatModelPicker";
import { ChatReferencePicker } from "../spaces/chat/ChatReferencePicker";
import { TerminalsSpace } from "../spaces/TerminalsSpace";
import { ParityOperationDrawer } from "../spaces/shared";
import { FixtureTransport } from "../test/fixtureTransport";

const rendererRoot = resolve(process.cwd());

const PROJECT_ID = "11111111-1111-4111-8111-111111111111";
const CONV_ID = "22222222-2222-4222-8222-222222222222";
const PROFILE_LOCAL_ID = "33333333-3333-4333-8333-333333333333";
const PROFILE_REMOTE_ID = "44444444-4444-4444-8444-444444444444";
const ACTION_ID = "55555555-5555-4555-8555-555555555555";
const DISPATCH_ID = "66666666-6666-4666-8666-666666666666";
const STREAM_ID = "77777777-7777-4777-8777-777777777777";
const EVIDENCE_ID = "88888888-8888-4888-8888-888888888888";
const SHA_EVIDENCE = `sha256:${"a".repeat(64)}`;
const EPOCH = 1_767_221_280_000;

function okQuery(result: unknown): QueryResponse {
  return { request_id: "m313-req", result };
}

function makeAuthStatus(overrides: Partial<WebAuthStatus> = {}): WebAuthStatus {
  return {
    auth_mode: "oidc",
    authenticated: false,
    actor_label: null,
    csrf_token: null,
    unauthenticated_remote_warning: false,
    remote_mode: true,
    secure_context_required_for_clipboard: false,
    capabilities: { secret_write_only: true, remote_oauth: false },
    ...overrides,
  };
}

function makeRuntime(overrides: Partial<RuntimeContextValue> = {}): RuntimeContextValue {
  return {
    runtimeMode: "tauri",
    remoteSession: null,
    persistentWorkspace: null,
    allowLocalApiKeys: true,
    hasNativeSecretChannel: true,
    hasAifmConfigured: false,
    localOnlyEnforced: false,
    sseConnected: true,
    openProviderWizard: () => {},
    openWorkflowWizard: () => {},
    openQuickModelSwitch: () => {},
    openSecurityGuard: () => {},
    openDiffWorkspace: () => {},
    openTerminalActivity: () => {},
    ...overrides,
  };
}

function srgbToLinear(channel: number): number {
  const c = channel / 255;
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}

function relativeLuminance(hex: string): number {
  const normalized = hex.replace("#", "").trim();
  const value = Number.parseInt(normalized, 16);
  const r = (value >> 16) & 255;
  const g = (value >> 8) & 255;
  const b = value & 255;
  return 0.2126 * srgbToLinear(r) + 0.7152 * srgbToLinear(g) + 0.0722 * srgbToLinear(b);
}

function contrastRatio(hexA: string, hexB: string): number {
  const lumA = relativeLuminance(hexA);
  const lumB = relativeLuminance(hexB);
  const lighter = Math.max(lumA, lumB);
  const darker = Math.min(lumA, lumB);
  return (lighter + 0.05) / (darker + 0.05);
}

function installResponsiveMatchMedia(initialWidth: number) {
  let width = initialWidth;
  const listenersByQuery = new Map<string, Set<() => void>>();

  const evaluate = (query: string): boolean => {
    const minMatch = /\(min-width:\s*(\d+)px\)/.exec(query);
    if (minMatch) return width >= Number(minMatch[1]);
    const maxMatch = /\(max-width:\s*(\d+)px\)/.exec(query);
    if (maxMatch) return width <= Number(maxMatch[1]);
    return false;
  };

  Object.defineProperty(window, "innerWidth", {
    configurable: true,
    writable: true,
    value: width,
  });

  const matchMediaMock = vi.fn((query: string): MediaQueryList => {
    const listeners = listenersByQuery.get(query) ?? new Set<() => void>();
    listenersByQuery.set(query, listeners);
    return {
      get matches() {
        return evaluate(query);
      },
      media: query,
      onchange: null,
      addEventListener: (_type: string, cb: EventListenerOrEventListenerObject) => {
        if (typeof cb === "function") listeners.add(cb as () => void);
      },
      removeEventListener: (_type: string, cb: EventListenerOrEventListenerObject) => {
        if (typeof cb === "function") listeners.delete(cb as () => void);
      },
      dispatchEvent: () => true,
    } as unknown as MediaQueryList;
  });

  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    writable: true,
    value: matchMediaMock,
  });

  return {
    setWidth(nextWidth: number) {
      width = nextWidth;
      Object.defineProperty(window, "innerWidth", {
        configurable: true,
        writable: true,
        value: width,
      });
      for (const listeners of listenersByQuery.values()) {
        for (const cb of listeners) cb();
      }
      window.dispatchEvent(new Event("resize"));
    },
  };
}

function minimalChatTransport() {
  return new FixtureTransport({
    queries: {
      ListConversations: okQuery({ items: [], next_cursor: null }),
      ReadSettings: okQuery({ chat_default_profile: null }),
      ListProviderProfiles: okQuery({ profiles: [], next_after_profile_id: null }),
      ReadPolicySummary: okQuery({ provider_probe_mandates: [] }),
    },
  });
}

afterEach(() => {
  vi.restoreAllMocks();
  window.sessionStorage.clear();
  window.localStorage.clear();
  window.history.replaceState(null, "", "/");
});

describe("M313 Phase 1 — Chat, Terminals, CSS, A11y, Identity & Router (16 anomalies)", () => {
  it("R2-VIS-B-015: ChatSpace ferme Conversations récentes par défaut < 1024px (montage et resize) et ferme sur scrim et Escape", async () => {
    const user = userEvent.setup();
    const responsive = installResponsiveMatchMedia(390);
    const transport = minimalChatTransport();

    // 1. Montage initial sur mobile 390px (< 1024px) : aucun tiroir ouvert automatiquement
    const mobileView = render(
      <ChatSpace transport={transport} projectId={PROJECT_ID} onConfigureModel={vi.fn()} />,
    );
    expect(screen.queryByTestId("chat-history-mobile-drawer")).toBeNull();
    mobileView.unmount();

    // 2. Montage desktop 1440px puis passage tablette/mobile (900px puis 390px) : fermeture automatique
    responsive.setWidth(1440);
    render(<ChatSpace transport={transport} projectId={PROJECT_ID} onConfigureModel={vi.fn()} />);
    expect(screen.getByRole("complementary", { name: "Conversations récentes" })).toBeVisible();

    act(() => {
      responsive.setWidth(900);
    });
    expect(screen.queryByTestId("chat-history-mobile-drawer")).toBeNull();

    act(() => {
      responsive.setWidth(390);
    });
    expect(screen.queryByTestId("chat-history-mobile-drawer")).toBeNull();

    // 3. Ouverture manuelle puis fermeture par scrim et par Escape
    await user.click(screen.getByTestId("chat-btn-historique"));
    expect(screen.getByTestId("chat-history-mobile-drawer")).toBeVisible();
    await user.click(document.querySelector(".chat-history-mobile-scrim") as HTMLButtonElement);
    expect(screen.queryByTestId("chat-history-mobile-drawer")).toBeNull();

    await user.click(screen.getByTestId("chat-btn-historique"));
    expect(screen.getByTestId("chat-history-mobile-drawer")).toBeVisible();
    await user.keyboard("{Escape}");
    expect(screen.queryByTestId("chat-history-mobile-drawer")).toBeNull();
  });

  it("R2-V1-AUI-0938: TerminalsSpace envoie evidence_id (jamais digest) à ReadEvidence pour réconciliation et décision humaine", async () => {
    const user = userEvent.setup();
    const seenReadEvidencePayloads: Record<string, unknown>[] = [];
    const transport = new FixtureTransport({
      queries: {
        ListProjects: okQuery([{ project_id: PROJECT_ID, name: "Atelier" }]),
        ListProcesses: okQuery({ items: [], next_cursor: null }),
        InspectRecovery: okQuery({
          items: [
            {
              action_id: ACTION_ID,
              project_id: PROJECT_ID,
              state: "outcome_unknown",
              classification: "external_side_effect",
              reconcile_strategy: "manual_observation",
              reason: "Délai dépassé après envoi",
              last_dispatch_id: DISPATCH_ID,
              revision: 2,
            },
          ],
        }),
        SearchEvents: okQuery({
          items: [
            {
              payload: {
                action_id: ACTION_ID,
                evidence_id: EVIDENCE_ID,
                digest: SHA_EVIDENCE,
                summary: "Observation horodatée",
              },
            },
          ],
          next_cursor: null,
        }),
        ReadEvidence: ({ payload }) => {
          seenReadEvidencePayloads.push(payload);
          return okQuery({
            evidence: {
              evidence_id: (payload as { evidence_id?: string }).evidence_id ?? EVIDENCE_ID,
              action_id: ACTION_ID,
              digest: SHA_EVIDENCE,
              availability: "available",
            },
          });
        },
      },
    });

    render(<TerminalsSpace transport={transport} />);
    await user.click(await screen.findByText(/Actions à réconcilier/i, { selector: "summary" }));
    await user.click(await screen.findByRole("button", { name: "Sélectionner" }));

    await user.selectOptions(screen.getByLabelText("Issue constatée"), "confirmed_success");
    const reconcilePicker = screen.getByTestId("reconcile-evidence-picker");
    const reconcileInput = within(reconcilePicker).getByRole("combobox");
    await user.type(reconcileInput, SHA_EVIDENCE);

    await waitFor(() => {
      expect(seenReadEvidencePayloads.length).toBeGreaterThanOrEqual(1);
    });
    expect(seenReadEvidencePayloads.at(-1)).toEqual({ evidence_id: EVIDENCE_ID });
    expect(seenReadEvidencePayloads.at(-1)).not.toHaveProperty("digest");

    await user.selectOptions(
      screen.getByLabelText("Décision humaine"),
      "external_effect_confirmed_by_evidence",
    );
    const resolvePicker = screen.getByTestId("resolve-evidence-picker");
    const resolveInput = within(resolvePicker).getByRole("combobox");
    await user.type(resolveInput, SHA_EVIDENCE);

    await waitFor(() => {
      expect(seenReadEvidencePayloads.length).toBeGreaterThanOrEqual(2);
    });
    expect(seenReadEvidencePayloads.at(-1)).toEqual({ evidence_id: EVIDENCE_ID });
    expect(seenReadEvidencePayloads.at(-1)).not.toHaveProperty("digest");
  });

  it("R2-V1-AUI-0862: RemoteAuthGate conserve urlQueryState.currentRelPath au clic manuel OIDC même après réécriture de window.location", async () => {
    const user = userEvent.setup();
    window.sessionStorage.setItem(SSO_SILENT_TRIED_STORAGE_KEY, "1");
    window.history.replaceState(null, "", "/workflows/wf-deep?tab=runs&sso=required");

    const navigatedUrls: string[] = [];
    render(
      <RemoteAuthGate
        authStatus={makeAuthStatus({ auth_mode: "oidc", authenticated: false })}
        theme="light"
        onSubmitLogin={vi.fn().mockResolvedValue(makeAuthStatus({ authenticated: true }))}
        onAuthenticated={vi.fn()}
        onRetryStatus={vi.fn().mockResolvedValue("unauthenticated")}
        onNavigateUrl={(url) => {
          navigatedUrls.push(url);
        }}
      />,
    );

    // Simule une réécriture de l'URL courante vers "/" avant le clic manuel sur le bouton SSO
    window.history.replaceState(null, "", "/");

    await user.click(screen.getByTestId("remote-auth-oidc-button"));
    expect(navigatedUrls).toEqual([
      `/api/v1/auth/oidc/login?return_to=${encodeURIComponent("/workflows/wf-deep?tab=runs")}`,
    ]);
  });

  it("R2-VIS-B-018: TerminalsSpace conserve un seul h1 sans phrase méta de scroll, h2 Terminaux distinct et CSS Journal/pagination propre", async () => {
    const transport = new FixtureTransport({
      queries: {
        ListProjects: okQuery([{ project_id: PROJECT_ID, name: "Atelier" }]),
        ListProcesses: okQuery({ items: [], next_cursor: null }),
        InspectRecovery: okQuery({ items: [] }),
      },
    });

    const { container } = render(<TerminalsSpace transport={transport} showActivityHeading />);

    await waitFor(() => {
      expect(screen.getByRole("heading", { level: 2, name: /Terminaux/i })).toBeVisible();
    });
    await act(async () => {
      await new Promise((resolveTimer) => setTimeout(resolveTimer, 0));
    });

    const h1s = container.querySelectorAll("h1");
    expect(h1s).toHaveLength(1);
    expect(h1s[0]).toHaveTextContent("Activité et terminaux");
    expect(screen.queryByTestId("activity-sections-subtitle")).toBeNull();
    expect(screen.queryByText(/en bas de page/i)).toBeNull();

    const settingsTerminalsCss = readFileSync(
      resolve(rendererRoot, "src/styles/settings-terminals.css"),
      "utf8",
    );
    expect(settingsTerminalsCss).toMatch(/\.readable-timeline[\s\S]*?align-items:\s*flex-end;/);
    expect(settingsTerminalsCss).toMatch(/width:\s*fit-content;/);
    expect(settingsTerminalsCss).toMatch(/flex:\s*0 0 auto;/);
    expect(settingsTerminalsCss).toMatch(
      /\.timeline-pagination[\s\S]*?:disabled[\s\S]*?opacity:\s*0\.\d+;/,
    );
  });

  it("R2-VIS-B-019: ChatSpace pleine largeur ancré à la sidebar, Exporter .md masqué à 0 message, libellés modèles conviviaux et 3 puces sur 1 rangée >= 1024px", async () => {
    const chatCss = readFileSync(resolve(rendererRoot, "src/spaces/chat/chat.css"), "utf8");
    const ui2026Css = readFileSync(resolve(rendererRoot, "src/styles/ui2026.css"), "utf8");

    expect(chatCss).toMatch(/\.chat-space\s*\{[^}]*width:\s*100%;[^}]*max-width:\s*none;/);
    expect(chatCss).toMatch(
      /@media \(min-width: 1024px\)\s*\{[\s\S]*?\.chat-intentions\s*\{[^}]*grid-template-columns:\s*repeat\(3,\s*minmax\(0,\s*1fr\)\);/,
    );
    expect(ui2026Css).toMatch(
      /\.redesigned-grid\[data-space="chat"\]\s+\.main-column\s*\{[^}]*max-width:\s*none;/,
    );

    // 0 message -> Exporter .md absent du DOM
    const transport = minimalChatTransport();
    render(<ChatSpace transport={transport} projectId={PROJECT_ID} onConfigureModel={vi.fn()} />);
    expect(screen.queryByTestId("chat-export-markdown")).toBeNull();

    // Libellés conviviaux de modèles + ID complet dans title
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(
        JSON.stringify({
          source: "aifm_live",
          fetched_at: "2026-12-29T10:00:00Z",
          policy_locked: true,
          default_model_id: "Sovereign Default",
          models: [
            {
              id: "Sovereign Default",
              display_name: "Sovereign Default",
              provider: "AI-Guard",
              capabilities: ["tools"],
              status: "active",
              is_default: true,
            },
            {
              id: "nvidia/NVIDIA-Nemotron-3.5-Bolt-E2B-2GB",
              display_name: "nvidia/NVIDIA-Nemotron-3.5-Bolt-E2B-2GB",
              provider: "vLLM",
              capabilities: ["reasoning"],
              status: "active",
              is_default: false,
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );
    const user = userEvent.setup();
    render(
      <RuntimeContext.Provider
        value={makeRuntime({
          runtimeMode: "web",
          allowLocalApiKeys: false,
          remoteSession: makeAuthStatus({
            authenticated: true,
            enterprise_policy_locked: true,
          }),
        })}
      >
        <ChatModelPicker
          transport={transport}
          projectId={null}
          newConversation
          writeLocked={false}
          onConfigureModel={vi.fn()}
          onReference={vi.fn()}
          onSelection={vi.fn()}
        />
      </RuntimeContext.Provider>,
    );

    const trigger = await screen.findByRole("button", {
      name: /Modèle par défaut \(Souverain\)/i,
    });
    expect(within(trigger).getByText("Modèle par défaut (Souverain)")).toHaveAttribute(
      "title",
      "Sovereign Default",
    );
    await user.click(trigger);
    const nemotronOpt = await screen.findByTestId(
      `model-combobox-option-${modelOptionSlug("nvidia/NVIDIA-Nemotron-3.5-Bolt-E2B-2GB")}`,
    );
    expect(nemotronOpt).toHaveTextContent("Nemotron 3.5 Bolt 2B");
    expect(nemotronOpt).toHaveAttribute("title", "nvidia/NVIDIA-Nemotron-3.5-Bolt-E2B-2GB");
    fetchMock.mockRestore();
  });

  it("R2-V1-AUI-0868: app.css et TerminalPanel exposent --terminal-ansi-0..15 WCAG AA >= 4.5:1 en Light et Dark sans Cobalt ni hex v1", () => {
    const appCss = readFileSync(resolve(rendererRoot, "src/styles/app.css"), "utf8");
    const terminalPanelTsx = readFileSync(
      resolve(rendererRoot, "src/components/TerminalPanel.tsx"),
      "utf8",
    );

    const lightBlock =
      /\[data-theme="light"\][^{]*\{([^}]*--terminal-ansi-0:[^}]*)\}/m.exec(appCss)?.[1] ?? "";
    const darkBlock =
      /\[data-theme="dark"\][^{]*\{([^}]*--terminal-ansi-0:[^}]*)\}/m.exec(appCss)?.[1] ?? "";

    const parseAnsi = (block: string): Map<number, string> => {
      const map = new Map<number, string>();
      for (const m of block.matchAll(/--terminal-ansi-(\d+)\s*:\s*(#[0-9a-f]{6})/gi)) {
        map.set(Number(m[1]), (m[2] ?? "").toLowerCase());
      }
      return map;
    };

    const lightAnsi = parseAnsi(lightBlock);
    const darkAnsi = parseAnsi(darkBlock);

    expect(lightAnsi.size).toBe(16);
    expect(darkAnsi.size).toBe(16);

    const forbidden = new Set([
      "#2563eb",
      "#3b82f6",
      "#1d4ed8",
      "#60a5fa",
      "#151713",
      "#161714",
      "#1c1f19",
      "#272b23",
      "#e2f471",
      "#d6ea56",
      "#c8de44",
      "#efffa1",
      "#171b07",
    ]);

    for (let i = 0; i < 16; i += 1) {
      const lightColor = lightAnsi.get(i);
      const darkColor = darkAnsi.get(i);
      expect(lightColor, `--terminal-ansi-${String(i)} manquant en light`).toBeDefined();
      expect(darkColor, `--terminal-ansi-${String(i)} manquant en dark`).toBeDefined();
      expect(forbidden.has(lightColor ?? "")).toBe(false);
      expect(forbidden.has(darkColor ?? "")).toBe(false);
      expect(
        contrastRatio(lightColor ?? "#ffffff", "#f1f5f9"),
        `contraste light --terminal-ansi-${String(i)} (${lightColor ?? ""}) sur #f1f5f9`,
      ).toBeGreaterThanOrEqual(4.5);
      expect(
        contrastRatio(lightColor ?? "#ffffff", "#ffffff"),
        `contraste light --terminal-ansi-${String(i)} (${lightColor ?? ""}) sur #ffffff`,
      ).toBeGreaterThanOrEqual(4.5);
      expect(
        contrastRatio(darkColor ?? "#0b0f14", "#0b0f14"),
        `contraste dark --terminal-ansi-${String(i)} (${darkColor ?? ""}) sur #0b0f14`,
      ).toBeGreaterThanOrEqual(4.5);
      expect(appCss).toContain(`var(--terminal-ansi-${String(i)})`);
    }

    expect(terminalPanelTsx).toContain("--terminal-ansi-0");
    expect(terminalPanelTsx).toContain("--terminal-ansi-15");
  });

  it("R2-V1-AUI-1056: ChatSpace émet une annonce aria-live unique à chaque réponse successive de l’assistant", async () => {
    const user = userEvent.setup();
    let replyStep = 0;
    const transport = new FixtureTransport({
      queries: {
        ListConversations: okQuery({ items: [], next_cursor: null }),
        ReadSettings: okQuery({ chat_default_profile: null }),
        ListProviderProfiles: okQuery({ profiles: [], next_after_profile_id: null }),
        ReadPolicySummary: okQuery({ provider_probe_mandates: [] }),
        GetConversation: () =>
          okQuery({
            conversation: {
              conversation_id: CONV_ID,
              project_id: PROJECT_ID,
              title: "Suivi live",
              state: "open",
              revision: replyStep + 1,
              created_at_ms: EPOCH,
              updated_at_ms: EPOCH + replyStep * 1000,
            },
            messages: [
              {
                message_id: "m-init",
                author: "assistant",
                body: "Message initial",
                created_at_ms: EPOCH,
                attachments: [],
              },
              ...(replyStep >= 1
                ? [
                    {
                      message_id: "m-r1",
                      author: "assistant",
                      body: "Première nouvelle réponse",
                      created_at_ms: EPOCH + 1000,
                      attachments: [],
                    },
                  ]
                : []),
              ...(replyStep >= 2
                ? [
                    {
                      message_id: "m-r2",
                      author: "assistant",
                      body: "Première nouvelle réponse",
                      created_at_ms: EPOCH + 2000,
                      attachments: [],
                    },
                  ]
                : []),
            ],
            assistant_turns: [],
            next_cursor: null,
          }),
      },
    });

    window.history.replaceState(null, "", `/chat/${CONV_ID}`);
    const { container } = render(
      <ChatSpace transport={transport} projectId={PROJECT_ID} onConfigureModel={vi.fn()} />,
    );
    await screen.findByText("Message initial");
    const liveRegion = container.querySelector('[aria-live="polite"]');

    replyStep = 1;
    await user.click(screen.getByRole("button", { name: "Actualiser" }));
    await screen.findByText("Première nouvelle réponse");
    const firstAnnouncement = liveRegion?.textContent.trim() ?? "";
    expect(firstAnnouncement).toContain("Nouvelle réponse de l’assistant reçue.");

    replyStep = 2;
    await user.click(screen.getByRole("button", { name: "Actualiser" }));
    await waitFor(() => {
      expect(liveRegion?.textContent.trim()).not.toBe(firstAnnouncement);
    });
    const secondAnnouncement = liveRegion?.textContent.trim() ?? "";
    expect(secondAnnouncement).toContain("Nouvelle réponse de l’assistant reçue.");
    expect(secondAnnouncement).not.toBe(firstAnnouncement);
  });

  it("R2-V1-AUI-0951: ChatModelPicker limite les options du menu rapide au nom et à la disponibilité et relègue localité/transport au volet administration", async () => {
    const user = userEvent.setup();
    const localProfile = {
      profile_id: PROFILE_LOCAL_ID,
      profile_version: 1,
      profile_version_ref: `provider-profile:${PROFILE_LOCAL_ID}:1`,
      configuration_digest: SHA_EVIDENCE,
      configuration_receipt_id: "rec-1",
      provider_kind: "ollama",
      model: "qwen3:8b",
      data_locality: "local_only",
      placement_class: "local_loopback",
      qualification: "qualified",
      observations: [],
    };
    const remoteProfile = {
      profile_id: PROFILE_REMOTE_ID,
      profile_version: 1,
      profile_version_ref: `provider-profile:${PROFILE_REMOTE_ID}:1`,
      configuration_digest: SHA_EVIDENCE,
      configuration_receipt_id: "rec-2",
      provider_kind: "vllm",
      model: "llama-3.3-70b",
      data_locality: "approved_remote",
      placement_class: "self_hosted_private",
      tls: { ca_cert_file: "/ca.pem", client_cert_file: "/c.pem", client_key_file: "/k.pem" },
      qualification: "required",
      observations: [],
    };
    const transport = new FixtureTransport({
      queries: {
        ListProviderProfiles: okQuery({
          profiles: [localProfile, remoteProfile],
          next_after_profile_id: null,
        }),
        GetProviderProfile: ({ payload }) =>
          okQuery(
            (payload as { profile_id?: string }).profile_id === PROFILE_REMOTE_ID
              ? remoteProfile
              : localProfile,
          ),
        ReadPolicySummary: okQuery({ provider_probe_mandates: [] }),
      },
    });

    render(
      <ChatModelPicker
        transport={transport}
        projectId={null}
        newConversation={false}
        writeLocked={false}
        onConfigureModel={vi.fn()}
        onReference={vi.fn()}
        onSelection={vi.fn()}
      />,
    );

    await user.click(await screen.findByRole("button", { name: /Choisir un modèle/i }));
    const dialog = within(screen.getByRole("dialog", { name: "Choisir un modèle" }));
    const openChoicesBtn = dialog.getByRole("button", { name: /Afficher les choix/i });
    await user.click(openChoicesBtn);

    const options = screen.getAllByRole("option");
    expect(options).toHaveLength(2);
    const optionsText = options.map((opt) => opt.textContent).join(" | ");
    expect(optionsText).toContain("qwen3:8b");
    expect(optionsText).toContain("Prêt");
    expect(optionsText).toContain("llama-3.3-70b");
    expect(optionsText).toContain("À qualifier");
    // Aucun jargon de localité / placement / transport / TLS dans les options rapides
    expect(optionsText).not.toMatch(
      /Local uniquement|Auto-hébergé|CA privée|mTLS|· serveur|· API/i,
    );

    const secondOption = options[1];
    expect(secondOption).toBeDefined();
    if (secondOption) await user.click(secondOption);
    const adminDetails = dialog.getByTestId<HTMLDetailsElement>("chat-profile-admin");
    expect(adminDetails.open).toBe(false);
    expect(within(adminDetails).getByText("Auto-hébergé")).toBeInTheDocument();
    expect(within(adminDetails).getByText("CA privée + mTLS")).toBeInTheDocument();
    expect(within(adminDetails).getByText(/vLLM · serveur/i)).toBeInTheDocument();
  });

  it("R2-V1-AUI-0955: ChatReferencePicker fusionne les avertissements de couverture et de fraîcheur des pages suivantes", async () => {
    const user = userEvent.setup();
    const transport = new FixtureTransport({
      queries: {
        ListProjects: okQuery([]),
        ListWorkflows: okQuery({ items: [], next_cursor: null }),
        SearchSkills: okQuery({ items: [], next_cursor: null }),
        SearchKnowledge: ({ payload }) => {
          const cursor = (payload as { opaque_cursor?: string }).opaque_cursor ?? null;
          if (cursor === null) {
            return okQuery({
              items: [{ entry_id: "k-1", kind: "doc", title: "Guide page 1", freshness: "fresh" }],
              next_cursor: "cursor-page-2",
              coverage_status: "complete",
              freshness_status: "fresh",
              limitations: [],
            });
          }
          return okQuery({
            items: [{ entry_id: "k-2", kind: "doc", title: "Note périmée", freshness: "stale" }],
            next_cursor: null,
            coverage_status: "partial",
            freshness_status: "stale",
            limitations: ["Index tronqué sur la page 2"],
          });
        },
      },
    });

    render(
      <ChatReferencePicker
        transport={transport}
        projectId={PROJECT_ID}
        onSelect={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    const loadMoreBtn = await screen.findByRole("button", {
      name: "Charger plus de connaissances",
    });
    expect(screen.queryByText(/couverture ou fraîcheur limitée/i)).toBeNull();

    await user.click(loadMoreBtn);
    const warning = await screen.findByText(/couverture ou fraîcheur limitée/i);
    expect(warning).toHaveTextContent(/couverture partielle de l’index/i);
    expect(warning).toHaveTextContent(/périmée/i);
    expect(warning).toHaveTextContent(/Index tronqué sur la page 2/i);
  });

  it("R2-V1-AUI-1001: SmartField compose un aria-label explicite incluant le libellé du champ sur le bouton d’ouverture", () => {
    render(
      <div>
        <SmartField
          label="Projet actif"
          options={[{ value: "p1", label: "Atlas" }]}
          value="p1"
          onValueChange={vi.fn()}
        />
        <SmartField
          label="Connecteur"
          options={[{ value: "c1", label: "Notion" }]}
          value="c1"
          onValueChange={vi.fn()}
        />
      </div>,
    );

    const buttons = screen.getAllByRole("button");
    const ariaLabels = buttons.map((btn) => btn.getAttribute("aria-label"));
    expect(ariaLabels).toContain("Afficher les choix pour Projet actif");
    expect(ariaLabels).toContain("Afficher les choix pour Connecteur");
  });

  it("R2-V1-AUI-0982: ParityOperationDrawer propose des formulaires guidés pour les actions courantes et masque le catalogue technique JSON derrière le mode développeur opt-in", async () => {
    const user = userEvent.setup();
    const transport = new FixtureTransport({
      queries: {
        SearchEvents: okQuery({ items: [{ event_id: "ev-1", summary: "Trouvé" }] }),
      },
    });

    render(
      <RuntimeContext.Provider value={makeRuntime({ runtimeMode: "tauri" })}>
        <ParityOperationDrawer spaceId="activity" transport={transport} projectId={PROJECT_ID} />
      </RuntimeContext.Provider>,
    );

    await user.click(screen.getByText("Commandes avancées", { selector: "summary" }));
    // Des formulaires guidés sont proposés sans exiger le mode développeur
    expect(screen.getByTestId("parity-guided-actions")).toBeVisible();
    // Le catalogue technique brut / JSON est masqué tant que le mode développeur opt-in n'est pas activé
    const devToggle = screen.getByTestId("parity-expert-mode-toggle");
    expect(devToggle).not.toBeChecked();
    expect(screen.queryByTestId("parity-raw-catalog")).toBeNull();

    // L'activation opt-in du mode développeur révèle le catalogue technique complet
    await user.click(devToggle);
    expect(devToggle).toBeChecked();
    expect(screen.getByTestId("parity-raw-catalog")).toBeVisible();
  });

  it("R2-V1-AUI-0979: ParityOperationDrawer invalide et ferme immédiatement une souscription tardive si le tiroir est replié avant résolution", async () => {
    const user = userEvent.setup();
    const closeSpy = vi.fn();
    let resolveSub: ((sub: StreamSubscription) => void) | null = null;
    const subscribeEventsSpy = vi.fn(
      () =>
        new Promise<StreamSubscription>((resolve) => {
          resolveSub = resolve;
        }),
    );
    const transport: TransportAdapter = {
      executeQuery: vi.fn().mockResolvedValue(okQuery({ items: [] })),
      submitCommand: vi.fn().mockResolvedValue({
        command_id: "cmd-1",
        receipt_id: "rec-1",
        aggregate_id: ACTION_ID,
        state: "accepted",
        new_revision: 1,
        accepted_at: "2026-12-29T10:00:00Z",
        operation_id: null,
        result_ref: null,
        event_cursor: { stream_id: STREAM_ID, sequence: 1 },
      } satisfies CommandReceipt),
      subscribeEvents: subscribeEventsSpy,
      renderMarkdownAst: vi.fn().mockResolvedValue({ blocks: [], truncated: false }),
      listExposedOperations: () => Promise.resolve([]),
    };

    const { container } = render(
      <RuntimeContext.Provider value={makeRuntime({ runtimeMode: "tauri" })}>
        <ParityOperationDrawer
          spaceId="activity"
          transport={transport}
          projectId={PROJECT_ID}
          defaultAggregateId={ACTION_ID}
        />
      </RuntimeContext.Provider>,
    );

    const details = container.querySelector<HTMLDetailsElement>("details.space-parity-drawer");
    expect(details).not.toBeNull();
    await user.click(screen.getByText("Commandes avancées", { selector: "summary" }));
    // Si mode développeur requis pour accéder à SubscribeEvents brut, l'activer si besoin
    if (!screen.queryByRole("button", { name: /SubscribeEvents/i })) {
      await user.click(screen.getByTestId("parity-expert-mode-toggle"));
    }
    await user.click(screen.getByRole("button", { name: /SubscribeEvents/i }));
    await user.click(screen.getByRole("button", { name: /Exécuter l'opération/i }));
    expect(subscribeEventsSpy).toHaveBeenCalledTimes(1);

    // Replier le tiroir AVANT que subscribeEvents ne résolve et laisser l'événement toggle s'exécuter
    if (details) {
      details.open = false;
      fireEvent(details, new Event("toggle"));
    }
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    // Résolution tardive de subscribeEvents -> doit fermer immédiatement la souscription
    act(() => {
      resolveSub?.({
        cursor: { stream_id: STREAM_ID, sequence: 9 },
        close: closeSpy,
      });
    });

    await waitFor(() => {
      expect(closeSpy).toHaveBeenCalledTimes(1);
    });
    expect(screen.queryByTestId("parity-active-stream-bar")).toBeNull();
  });

  it("R2-V1-AUI-3051: router.ts échappe les IDs de workflow réservés (casse incluse) via /workflows/item/:id sans casser les sous-vues", () => {
    for (const reserved of [
      "runs",
      "drafts",
      "new",
      "timeline",
      "item",
      "RUNS",
      "Drafts",
      "NEW",
      "Timeline",
      "Item",
    ]) {
      const url = buildCanonicalUrl({ destination: "workflows", itemId: reserved }, "");
      expect(url).toBe(`/workflows/item/${encodeURIComponent(reserved)}`);
      const parsed = parseUnleashRoute({ pathname: url, search: "", hash: "" });
      expect(parsed.destination).toBe("workflows");
      expect(parsed.itemId).toBe(reserved);
      expect(parsed.subView).toBeNull();
      expect(parsed.notFound).toBe(false);
    }

    // Rétrocompatibilité totale des sous-vues existantes
    expect(parseUnleashRoute({ pathname: "/workflows", search: "", hash: "" })).toMatchObject({
      destination: "workflows",
      itemId: null,
      subView: null,
      notFound: false,
    });
    expect(parseUnleashRoute({ pathname: "/workflows/runs", search: "", hash: "" })).toMatchObject({
      destination: "workflows",
      itemId: null,
      subView: "runs",
      notFound: false,
    });
    expect(
      parseUnleashRoute({ pathname: "/workflows/drafts", search: "", hash: "" }),
    ).toMatchObject({
      destination: "workflows",
      itemId: null,
      subView: "drafts",
      notFound: false,
    });
    expect(parseUnleashRoute({ pathname: "/workflows/new", search: "", hash: "" })).toMatchObject({
      destination: "workflows",
      itemId: null,
      subView: "new",
      notFound: false,
    });
    expect(
      parseUnleashRoute({ pathname: "/workflows/timeline", search: "", hash: "" }),
    ).toMatchObject({
      destination: "workflows",
      itemId: null,
      subView: "timeline",
      notFound: false,
    });
  });

  it("R2-UNL-027: aucun outline: none dans les 5 feuilles CSS, focus-visible utilise var(--ovpt-focus) et select réserve 2.25rem pour le chevron", () => {
    const cssPaths = [
      "src/styles/ui2026.css",
      "src/styles/app.css",
      "src/components/providerProfilesV2.css",
      "src/components/smartField.css",
      "src/styles/settings-terminals.css",
    ];
    for (const rel of cssPaths) {
      const content = readFileSync(resolve(rendererRoot, rel), "utf8");
      // Zéro outline: none partout dans les 5 feuilles CSS (remplacé par outline-color: transparent sur :focus:not(:focus-visible))
      expect(content, `${rel} ne doit contenir aucun outline: none`).not.toMatch(
        /outline\s*:\s*none\b/i,
      );
      expect(content, `${rel} doit exposer :focus-visible avec --ovpt-focus`).toMatch(
        /outline:\s*2px solid var\(--ovpt-focus/,
      );
      expect(content, `${rel} doit préserver forced-colors via outline-color: transparent`).toMatch(
        /outline-color:\s*transparent;/,
      );
    }

    const appCss = readFileSync(resolve(rendererRoot, "src/styles/app.css"), "utf8");
    const ui2026Css = readFileSync(resolve(rendererRoot, "src/styles/ui2026.css"), "utf8");
    expect(`${appCss}\n${ui2026Css}`).toMatch(/select[^{]*\{[^}]*padding-inline-end:\s*2\.25rem;/);
  });

  it("R2-V1-AUI-0944: ChatMarkdown conserve aria-level 7 et 8 sur h6 pour les niveaux Markdown 5 et 6", async () => {
    const ast: MarkdownDocumentAst = {
      truncated: false,
      total_nodes: 4,
      blocked_raw_html_count: 0,
      blocked_url_count: 0,
      blocks: [
        { kind: "heading", level: 1, children: [{ kind: "text", text: "Niveau 1" }] },
        { kind: "heading", level: 4, children: [{ kind: "text", text: "Niveau 4" }] },
        { kind: "heading", level: 5, children: [{ kind: "text", text: "Niveau 5" }] },
        { kind: "heading", level: 6, children: [{ kind: "text", text: "Niveau 6" }] },
      ],
    };
    const transport: TransportAdapter = {
      executeQuery: vi.fn(),
      submitCommand: vi.fn(),
      subscribeEvents: vi.fn(),
      renderMarkdownAst: vi.fn().mockResolvedValue(ast),
      listExposedOperations: () => Promise.resolve([]),
    };

    render(<ChatMarkdown body="# N1\n#### N4\n##### N5\n###### N6" transport={transport} />);

    const h3 = await screen.findByRole("heading", { level: 3, name: "Niveau 1" });
    expect(h3.tagName).toBe("H3");

    const h6Level4 = screen.getByRole("heading", { level: 6, name: "Niveau 4" });
    expect(h6Level4.tagName).toBe("H6");

    const h6Level5 = screen.getByRole("heading", { level: 7, name: "Niveau 5" });
    expect(h6Level5.tagName).toBe("H6");
    expect(h6Level5).toHaveAttribute("aria-level", "7");

    const h6Level6 = screen.getByRole("heading", { level: 8, name: "Niveau 6" });
    expect(h6Level6.tagName).toBe("H6");
    expect(h6Level6).toHaveAttribute("aria-level", "8");
  });

  it("R2-VIS-B-035: computeInitials segmente les transitions lettre/chiffre (User 1 == user1-entrepriseA == U1, U5, AM)", () => {
    expect(computeInitials("User 1 Entreprise A")).toBe("U1");
    expect(computeInitials("user1-entrepriseA")).toBe("U1");
    expect(computeInitials("User 5 Entreprise A")).toBe("U5");
    expect(computeInitials("user5-entrepriseA")).toBe("U5");
    expect(computeInitials("user1")).toBe("U1");
    expect(computeInitials("Alice Martin")).toBe("AM");
  });
});
