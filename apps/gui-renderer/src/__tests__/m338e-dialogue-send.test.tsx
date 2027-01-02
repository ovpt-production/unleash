// SPDX-License-Identifier: Apache-2.0
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { FixtureTransport } from "../test/fixtureTransport";
import { setActiveLocale } from "../i18n";
import type { GuiCommandInput, CommandReceipt } from "../ipc/types";
const id = "24000000-0000-4000-8000-000000000001";
const other = "24000000-0000-4000-8000-000000000002";
const project = "24000000-0000-4000-8000-000000000003";
const q = (result: unknown) => ({ request_id: "local", watermark: null, result });
const ack = (req: GuiCommandInput): CommandReceipt => ({
  receipt_id: other,
  command_id: req.command_id,
  aggregate_id: req.aggregate_id,
  accepted_at: "2026-12-27T12:00:00Z",
  new_revision: 1,
  operation_id: null,
  state: "completed",
  event_cursor: { stream_id: project, sequence: 1 },
  result_ref: null,
});
const el = (s: string) => screen.getByTestId(s);
const click = async (s: string) => {
  const target = await screen.findByTestId(s);
  await act(async () => {
    fireEvent.click(target);
    await Promise.resolve();
  });
};
const change = (s: string, v: string) => fireEvent.change(el(s), { target: { value: v } });
afterEach(() => {
  vi.useRealTimers();
  setActiveLocale("fr");
});
import { ChatSpace } from "../spaces/ChatSpace";
import { RuntimeContext, useRuntimeContext } from "../ipc/runtimeContext";
import type { ReactNode, ComponentProps } from "react";
import { beforeEach } from "vitest";

const must = <T,>(v: T | null | undefined): T => {
  if (v == null) throw new Error("Expected value");
  return v;
};
const box = "chat-composer-input",
  send = "chat-composer-send";
const hit = (suffix: string) => click("chat-btn-" + suffix);
const model = {
  profile_id: id,
  profile_version: 7,
  profile_version_ref: "provider-profile:" + id + ":7",
  configuration_digest: "sha256:" + "a".repeat(64),
  configuration_receipt_id: other,
  provider_kind: "ollama",
  model: "Vega",
  data_locality: "local_only",
  qualification: "qualified",
  observations: [],
};
const profiles = {
  ReadSettings: q({}),
  ListProviderProfiles: q({ profiles: [model], next_after_profile_id: null }),
  GetProviderProfile: q(model),
};
const cid = "22000000-0000-4000-8000-000000000033";
const mid = "22000000-0000-4000-8000-000000000044";
const summary = {
  conversation_id: cid,
  project_id: project,
  title: "Fil Atlas",
  state: "open",
  revision: 2,
  created_at_ms: 1798761600000,
  updated_at_ms: 1798761622000,
};
const row = (text: string, id = mid) => ({
  message_id: id,
  author: "human",
  body: text,
  created_at_ms: 1798761622000,
  attachments: [],
});
const page = (items: unknown[], next_cursor: string | null = null) => q({ items, next_cursor });
const detail = (more = {}) =>
  q({
    conversation: summary,
    messages: [row("Début de conversation")],
    assistant_turns: [],
    next_cursor: null,
    ...more,
  });
const empty = {
  ListConversations: page([]),
  ListProviderProfiles: q({ profiles: [], next_after_profile_id: null }),
  ReadSettings: q({}),
};
const commit = (r: GuiCommandInput): CommandReceipt => ({
  ...ack(r),
  new_revision: r.expected_revision + 1,
  result_ref: "message:" + mid,
});
const netless = (v: unknown) =>
  vi.stubGlobal(
    "fetch",
    vi.fn(() => Promise.resolve(Response.json(v))),
  );
function Hosted({ children }: { children: ReactNode }) {
  const runtime = useRuntimeContext();
  return (
    <RuntimeContext.Provider
      value={{
        ...runtime,
        runtimeMode: "web",
        persistentWorkspace: {
          workspace_id: project,
          tenant_id: other,
          label: "Atlas",
          return_url: null,
          guardport_mode: "local",
          c14_relay_configured: false,
          model_profile_id: null,
          allow_local_api_keys: false,
        },
        allowLocalApiKeys: false,
        scribePublicUrl: "https://scribe.example.invalid",
      }}
    >
      {children}
    </RuntimeContext.Provider>
  );
}
beforeEach(() => {
  window.history.replaceState(null, "", "/chat");
  window.sessionStorage.clear();
  window.localStorage.clear();
  netless({ models: [], skills: [] });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  window.history.replaceState(null, "", "/chat");
});
function chat(
  bus: FixtureTransport,
  custom: Partial<ComponentProps<typeof ChatSpace>> = {},
  hosted = false,
) {
  const configure = vi.fn(),
    navigate = vi.fn(),
    create = vi.fn(),
    dismiss = vi.fn();
  const view = (extra = {}) => (
    <ChatSpace
      transport={bus}
      projectId={project}
      onConfigureModel={configure}
      onOpenJourney={navigate}
      onCreateProject={create}
      onDismissHectorHandoff={dismiss}
      {...custom}
      {...extra}
    />
  );
  const dom = render(hosted ? <Hosted>{view()}</Hosted> : view());
  return {
    configure,
    navigate,
    create,
    dismiss,
    bus,
    dom,
    rerender: (p: object) => {
      dom.rerender(hosted ? <Hosted>{view(p)}</Hosted> : view(p));
    },
  };
}
const tools = {
  ListProjects: q([{ project_id: project, name: "Atlas" }]),
  SearchSkills: page([{ id: "skill.capsule", version_id: "sk", version: 7, status: "published" }]),
  SearchKnowledge: page([
    { entry_id: "f", title: "Dossier", kind: "file", confidence: "inferred", freshness: "stale" },
  ]),
  ListWorkflows: page([
    {
      workflow_id: "wf.tri",
      workflow_version_id: "w",
      name: "Rapport",
      version: 5,
      digest: "empreinte",
      status: "published",
    },
  ]),
};
type Authored = (r: GuiCommandInput) => CommandReceipt;
const refuse: Authored = (r) => ({ ...ack(r), state: "rejected" });
function session(respond: Authored = refuse, extra = {}, existing = false) {
  if (existing) sessionStorage.setItem("unleash.chat.thread." + project, cid);
  const bus = new FixtureTransport({
    queries: {
      ...empty,
      ...profiles,
      ...tools,
      ListConversations: page([summary]),
      GetConversation: (r) =>
        detail({ conversation: { ...summary, conversation_id: r.payload.conversation_id } }),
      ...extra,
    },
    commands: { SendHumanMessage: respond },
  });
  const x = chat(bus);
  return { ...x, calls: () => bus.commands("SendHumanMessage").map((c) => c.request) };
}
async function draft(text = "  Question précise  ") {
  change(box, text);
  await waitFor(() => {
    expect(el(send)).toBeEnabled();
  });
}
const key = (props = {}) => fireEvent.keyDown(el(box), { key: "Enter", ...props });
it("S01 [130,131,134] · Entrée simple et blocage en vol, composition IME, modificateurs et validation du reçu", async () => {
  const x = session(commit);
  x.bus.hold("SendHumanMessage");
  await draft();
  for (const props of [
    { shiftKey: true },
    { metaKey: true },
    { ctrlKey: true },
    { altKey: true },
    { isComposing: true },
  ])
    key(props);
  expect(x.calls()).toHaveLength(0);
  key();
  expect(el(send)).toBeDisabled();
  fireEvent.submit(el("chat-form-references-jointes"));
  key();
  expect(x.calls()).toHaveLength(1);
  expect(x.calls()[0]).toMatchObject({
    project_id: project,
    expected_revision: 0,
    payload: {
      body: "Question précise",
      audience: "project",
      assistant_request: { profile_id: id, profile_version: 7, model_policy: "allowed_bounded" },
    },
  });
  await act(async () => {
    await x.bus.release("SendHumanMessage");
    await Promise.resolve();
  });
  expect(sessionStorage.getItem("unleash.chat.thread." + project)).toBe(x.calls()[0]?.aggregate_id);
  expect(el(box)).toHaveValue("");
  expect(x.calls()).toHaveLength(1);
});
it("S02 [130,131,132,133,134,138] · Trois références, retrait de la compétence et poste exact des deux restantes", async () => {
  const x = session();
  await draft("Cas Atlas ");
  key({ key: "@", ctrlKey: true });
  expect(screen.queryByTestId("chat-ref-confirm-multi")).toBeNull();
  await hit("reference");
  await click("chat-ref-checkbox-w");
  await click("chat-ref-checkbox-sk");
  await click("chat-ref-checkbox-f");
  expect(el("chat-ref-confirm-multi")).toHaveTextContent("3");
  await click("chat-ref-confirm-multi");
  expect(el(box)).toHaveFocus();
  expect(screen.queryByTestId("chat-ref-confirm-multi")).toBeNull();
  const controls = screen.getAllByTestId(/^chat-btn-retirer-ref-/);
  expect(controls).toHaveLength(3);
  const skill =
    controls.find((e) => e.getAttribute("aria-label")?.includes("capsule")) ??
    controls.find((e) => e.parentElement?.textContent.includes("capsule"));
  expect(skill).toBeDefined();
  fireEvent.click(must(skill));
  expect(screen.getAllByTestId(/^chat-btn-retirer-ref-/)).toHaveLength(2);
  await click(send);
  expect(x.calls()[0]?.payload.attachments).toEqual([
    { kind: "workflow_version", id: "w", version: "5", digest: "empreinte" },
    { kind: "file", id: "f" },
  ]);
  expect(el(box)).toHaveValue("Cas Atlas ");
  expect(el("chat-send-status-alert-item-l72")).toBeVisible();
});
it("S03 [131,138] · Raccourci arobase uniquement en début de mot, choix clavier et fermeture avec retour au compositeur", async () => {
  const x = session();
  await draft("préfixe");
  key({ key: "@" });
  expect(screen.queryByTestId("chat-ref-confirm-multi")).toBeNull();
  change(box, "préfixe ");
  act(() => {
    el(box).focus();
  });
  await userEvent.keyboard("@");
  await screen.findByTestId("chat-ref-checkbox-w");
  const combo = screen.getByRole("combobox");
  await userEvent.type(combo, "Rapport");
  await userEvent.keyboard("{ArrowDown}{Enter}");
  expect(screen.getByTestId(/^chat-btn-retirer-ref-/)).toBeVisible();
  await waitFor(
    () => {
      expect(el(box)).toHaveFocus();
    },
    { timeout: 300 },
  );
  await click(send);
  expect(x.calls()[0]?.payload.attachments).toEqual([
    { kind: "workflow_version", id: "w", version: "5", digest: "empreinte" },
  ]);
});
it("S04 [130,134,288] · Une relance après indisponibilité garde strictement la commande, la révision et le message", async () => {
  let unavailable = true;
  const x = session((r) => {
    if (unavailable)
      throw Object.assign(new Error("Service occupé"), {
        code: "Unavailable",
        retry_class: "after_backoff",
      });
    return commit(r);
  });
  await draft();
  await click(send);
  expect(el(send)).toBeDisabled();
  unavailable = false;
  await click("chat-send-status-btn-reessayer-cet-envoi");
  expect(x.calls()).toHaveLength(2);
  expect(x.calls()[0]).toEqual(x.calls()[1]);
  expect(el(box)).toHaveValue("");
});
it("S05 [130,134] · Conflit de révision, nouvelle lecture sans renvoi et texte conservé", async () => {
  const x = session(
    () => {
      throw Object.assign(new Error("Conflit"), { code: "RevisionConflict", retry_class: "never" });
    },
    {},
    true,
  );
  await draft("Ne pas perdre");
  const before = x.bus.queries("GetConversation").length;
  await click(send);
  expect(x.calls()[0]).toMatchObject({ aggregate_id: cid, expected_revision: 2 });
  expect(x.calls()).toHaveLength(1);
  expect(x.bus.queries("GetConversation").length).toBeGreaterThan(before);
  expect(el(box)).toHaveValue("Ne pas perdre");
});
it("S06 [122,290,291] · Une nouvelle question au résultat historique peut être isolée puis masquée sans renvoi", async () => {
  const x = session(ack, { GetCommandReceipt: q({ lineage_status: "historical" }) });
  await draft();
  await click(send);
  await click("chat-send-status-btn-verifying");
  expect(x.bus.queries("GetCommandReceipt")[0]?.request.payload.command_id).toBe(
    x.calls()[0]?.command_id,
  );
  await click("chat-send-status-btn-conserver-le-suivi-et-ouvrir");
  expect(el("chat-isolated-new-unknowns-banner")).toHaveTextContent(must(x.calls()[0]).command_id);
  expect(el(box)).toHaveValue("");
  await hit("hide");
  expect(screen.queryByTestId("chat-isolated-new-unknowns-banner")).toBeNull();
  expect(x.calls()).toHaveLength(1);
});
it("S07 [121,290,291] · Isoler un envoi expiré du fil, rouvrir le fil et masquer le rappel exact", async () => {
  const x = session(
    ack,
    {
      GetCommandReceipt: () => {
        throw Object.assign(new Error("Fenêtre expirée"), {
          reason_code: "IDEMPOTENCY_WINDOW_EXPIRED",
        });
      },
    },
    true,
  );
  await draft();
  await click(send);
  await click("chat-send-status-btn-verifying");
  await click("chat-send-status-btn-conserver-le-suivi-et-ouvrir");
  expect(screen.queryByTestId("chat-tracked-unknown-banner")).toBeNull();
  if (el("chat-btn-historique").getAttribute("aria-expanded") !== "true") await hit("historique");
  await click("chat-history-btn-history-project-badge");
  expect(el("chat-tracked-unknown-banner")).toHaveTextContent(must(x.calls()[0]).command_id);
  await hit("masquer-ce-rappel");
  expect(screen.queryByTestId("chat-tracked-unknown-banner")).toBeNull();
  expect(x.calls()).toHaveLength(1);
});
it("S08 [290] · Une réponse initiale incomplète suivie du reçu courant ouvre exactement le fil confirmé", async () => {
  let receipt: CommandReceipt | null = null;
  const x = session(
    (r) => {
      receipt = commit(r);
      return ack(r);
    },
    { GetCommandReceipt: () => q({ lineage_status: "current", receipt }) },
  );
  await draft();
  await click(send);
  expect(el(box)).toHaveValue("  Question précise  ");
  await click("chat-send-status-btn-verifying");
  expect(x.calls()).toHaveLength(1);
  expect(el(box)).toHaveValue("");
  expect(sessionStorage.getItem("unleash.chat.thread." + project)).toBe(x.calls()[0]?.aggregate_id);
});
it("S09 [135,267] · Une limite invalide empêche l’envoi puis le raccourci rouvre le bon champ, corrige et transmet", async () => {
  const x = session();
  await draft();
  await click("chat-quick-model-trigger");
  await click("chat-model-picker-disclosure-options-de-reponse");
  const limit = "chat-model-picker-input-longueur-maximale-de-reponse";
  change(limit, "5000");
  await userEvent.keyboard("{Escape}");
  expect(el(send)).toBeDisabled();
  await hit("corriger-la-limite");
  await waitFor(() => {
    expect(el(limit)).toHaveFocus();
  });
  expect(el(limit)).toHaveValue(5000);
  change(limit, "257");
  await userEvent.keyboard("{Escape}");
  expect(el(send)).toBeEnabled();
  await click(send);
  expect(x.calls()[0]?.payload.assistant_request).toMatchObject({
    max_output_tokens: 257,
    profile_id: id,
  });
});
it("S10 [133,138] · Plusieurs références activées exposent des retraits distincts aux tests de parcours", async () => {
  session();
  await draft();
  await hit("reference");
  await click("chat-ref-checkbox-w");
  await click("chat-ref-checkbox-f");
  await click("chat-ref-confirm-multi");
  const controls = screen.getAllByRole("button", { name: /^Retirer / });
  expect(controls).toHaveLength(2);
  expect(new Set(controls.map((c) => c.getAttribute("data-testid"))).size).toBe(2);
});
it("S11 [131] · La même référence sélectionnée deux fois reste unique dans le transport", async () => {
  const x = session();
  await draft();
  for (let n = 0; n < 2; n++) {
    await hit("reference");
    await click("chat-ref-checkbox-w");
    await click("chat-ref-confirm-multi");
  }
  expect(screen.getAllByTestId(/^chat-btn-retirer-ref-/)).toHaveLength(1);
  await click(send);
  expect(x.calls()[0]?.payload.attachments).toHaveLength(1);
});
