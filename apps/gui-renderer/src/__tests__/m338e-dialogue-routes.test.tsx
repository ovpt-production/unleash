// SPDX-License-Identifier: Apache-2.0
import { act, fireEvent, render, screen } from "@testing-library/react";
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
const box = "chat-composer-input",
  send = "chat-composer-send";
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
import { parseUnleashRoute, pushUnleashRoute } from "../ipc/router";
const title = "Bilan 2027 · été & provisions";
const compose = title + " (" + cid + ")";
const report = () => pushUnleashRoute({ destination: "chat", query: { compose } });
function route(id: string | null) {
  pushUnleashRoute({ destination: "chat", itemId: id });
  window.dispatchEvent(new PopStateEvent("popstate"));
}
function mount(composeRequest?: number) {
  const bus = new FixtureTransport({
    queries: {
      ...empty,
      ...profiles,
      GetConversation: (r) =>
        detail({
          conversation: { ...summary, conversation_id: r.payload.conversation_id },
          messages: [row(r.payload.conversation_id === cid ? "Fil A" : "Fil B")],
        }),
    },
    commands: { SendHumanMessage: commit },
  });
  return chat(bus, composeRequest === undefined ? {} : { composeRequest });
}
it("U01 · Le lien de rapport transmet le titre Unicode, les délimiteurs et l’identifiant au routeur", () => {
  report();
  const parsed = parseUnleashRoute();
  expect(parsed.destination).toBe("chat");
  expect(parsed.query.get("compose")).toBe(compose);
  expect(parsed.itemId).toBeNull();
});
it("U02 · Un démarrage direct sur le lien du rapport préremplit la question exacte sans l’envoyer", async () => {
  report();
  const x = mount();
  await act(async () => {
    await Promise.resolve();
  });
  expect(x.bus.commands("SendHumanMessage")).toHaveLength(0);
  expect(el(box)).toHaveValue(compose);
});
it("U03 · Une navigation interne vers Discuter dans le Chat préremplit le rapport et ne crée aucun message", async () => {
  const x = mount();
  await act(async () => {
    report();
    window.dispatchEvent(new PopStateEvent("popstate"));
    await Promise.resolve();
  });
  expect(parseUnleashRoute().query.get("compose")).toBe(compose);
  expect(x.bus.commands("SendHumanMessage")).toHaveLength(0);
  expect(el(box)).toHaveValue(compose);
});
it("U04 · Une demande de composition reçoit le focus et garde le contexte du rapport après activation", async () => {
  report();
  const x = mount(19);
  await act(async () => {
    x.rerender({ composeRequest: 20 });
    await Promise.resolve();
  });
  expect(el(box)).toHaveFocus();
  expect(el(box)).toHaveValue(compose);
});
it("U05 · Une navigation de rapport conserve le texte déjà présent dans le brouillon", async () => {
  const x = mount();
  change(box, "Notes initiales");
  await act(async () => {
    report();
    window.dispatchEvent(new PopStateEvent("popstate"));
    await Promise.resolve();
  });
  expect((el(box) as HTMLTextAreaElement).value).toContain("Notes initiales");
  expect(x.bus.commands("SendHumanMessage")).toHaveLength(0);
});
it("U06 · L’identifiant explicite du fil l’emporte sur le dernier fil stocké et le retour restitue le brouillon", async () => {
  sessionStorage.setItem("unleash.chat.thread." + project, other);
  pushUnleashRoute({ destination: "chat", itemId: cid });
  const x = mount();
  await screen.findByText("Fil A");
  expect(x.bus.queries("GetConversation")[0]?.request.payload.conversation_id).toBe(cid);
  change(box, "Brouillon A");
  await act(async () => {
    route(other);
    await Promise.resolve();
  });
  expect(await screen.findByText("Fil B")).toBeVisible();
  expect(el(box)).toHaveValue("");
  change(box, "Brouillon B");
  window.history.back();
  await screen.findByText("Fil A");
  expect(el(box)).toHaveValue("Brouillon A");
  window.history.forward();
  await screen.findByText("Fil B");
  expect(el(box)).toHaveValue("Brouillon B");
});
it("U07 · Une navigation pendant l’envoi n’attache pas la confirmation à un autre fil", async () => {
  pushUnleashRoute({ destination: "chat", itemId: cid });
  const x = mount();
  await screen.findByText("Fil A");
  x.bus.hold("SendHumanMessage");
  change(box, "En cours");
  await click(send);
  expect(el(send)).toBeDisabled();
  await act(async () => {
    route(other);
    await Promise.resolve();
  });
  expect(parseUnleashRoute().itemId).toBe(cid);
  expect(
    x.bus.queries("GetConversation").every((r) => r.request.payload.conversation_id === cid),
  ).toBe(true);
  await act(async () => {
    await x.bus.release("SendHumanMessage");
    await Promise.resolve();
  });
  expect(x.bus.commands("SendHumanMessage")).toHaveLength(1);
  expect(sessionStorage.getItem("unleash.chat.thread." + project)).toBe(cid);
});
it("U08 · Une bascule du projet et le retour au projet initial conservent les deux brouillons séparés", async () => {
  const x = mount();
  change(box, "Texte Atlas");
  await act(async () => {
    x.rerender({ projectId: other });
    await Promise.resolve();
  });
  expect(el(box)).toHaveValue("");
  change(box, "Texte Iris");
  await act(async () => {
    x.rerender({ projectId: project });
    await Promise.resolve();
  });
  expect(el(box)).toHaveValue("Texte Atlas");
  await act(async () => {
    x.rerender({ projectId: other });
    await Promise.resolve();
  });
  expect(el(box)).toHaveValue("Texte Iris");
});
