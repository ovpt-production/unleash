// SPDX-License-Identifier: Apache-2.0
import { act, fireEvent, render, screen } from "@testing-library/react";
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
import { beforeEach } from "vitest";
import { ChatSpace } from "../spaces/ChatSpace";
import { LocalProviderProfileForm } from "../components/LocalProviderProfileForm";
import { ProviderSetupWizard } from "../components/wizards/ProviderSetupWizard";
import { KnowledgeSpace } from "../spaces/KnowledgeSpace";
import { ProjectContext } from "../ipc/projectContext";

const must = <T,>(v: T | null | undefined): T => {
  if (v == null) throw new Error("Expected value");
  return v;
};
const box = "chat-composer-input",
  input = "chat-history-input-creation-desactivee-en-sessi";
const item = {
  conversation_id: id,
  project_id: project,
  title: "Premier rapport",
  state: "open",
  revision: 2,
  created_at_ms: 1798761600000,
  updated_at_ms: 1798761622000,
};
const read: Record<string, unknown> = {
  conversation: item,
  messages: [
    {
      message_id: other,
      author: "human",
      body: "Texte reçu",
      created_at_ms: 1798761600100,
      attachments: [],
    },
  ],
  assistant_turns: [],
  next_cursor: null,
};
const page = (items: unknown[]) => q({ items, next_cursor: null });
beforeEach(() => {
  window.sessionStorage.clear();
  window.localStorage.clear();
  window.history.replaceState(null, "", "/chat");
  vi.stubGlobal(
    "fetch",
    vi.fn(() => Promise.resolve(Response.json({ models: [], skills: [] }))),
  );
});
afterEach(() => {
  window.sessionStorage.clear();
  window.localStorage.clear();
  vi.unstubAllGlobals();
  window.history.replaceState(null, "", "/chat");
});
function setup() {
  let fail = false,
    search = false;
  const b = new FixtureTransport({
    queries: {
      ListConversations: page([item]),
      SearchConversations: () => {
        if (search) throw new Error("Recherche suspendue");
        return page([item]);
      },
      GetConversation: () => {
        if (fail) throw new Error("Version indisponible");
        return q(read);
      },
      ReadSettings: q({}),
      ListProviderProfiles: q({ profiles: [], next_after_profile_id: null }),
    },
  });
  const mount = () =>
    render(<ChatSpace transport={b} projectId={project} onConfigureModel={vi.fn()} />);
  return {
    b,
    mount,
    offline: (v: boolean) => {
      fail = v;
    },
    broken: (v: boolean) => {
      search = v;
    },
  };
}
async function history() {
  if (el("chat-btn-historique").getAttribute("aria-expanded") !== "true")
    await click("chat-btn-historique");
  await screen.findByTestId(input);
}
it("E01 [116,120] · Deux pannes sur le même fil, conservation du brouillon rédigé entre les deux lectures puis actualisation", async () => {
  const x = setup();
  sessionStorage.setItem("unleash.chat.thread." + project, id);
  x.offline(true);
  x.mount();
  await screen.findByTestId("chat-query-item-l2139-error");
  x.offline(false);
  await click("chat-query-item-l2139-retry");
  expect(screen.getByText("Texte reçu")).toBeVisible();
  change(box, "Précisions en cours");
  x.offline(true);
  await click("chat-btn-actualiser");
  expect(el(box)).toHaveValue("Précisions en cours");
  x.offline(false);
  await click("chat-query-item-l2271-retry");
  expect(el(box)).toHaveValue("Précisions en cours");
  expect(x.b.commands("SendHumanMessage")).toHaveLength(0);
});
it("E02 [240,242] · Le terme de recherche survit à la panne et au remontage, puis son effacement est mémorisé", async () => {
  const x = setup();
  x.broken(true);
  const v = x.mount();
  await history();
  change(input, "Bilan 2027");
  await screen.findByTestId("chat-history-query-item-l209-retry");
  x.broken(false);
  await click("chat-history-query-item-l209-retry");
  expect(el(input)).toHaveValue("Bilan 2027");
  expect(x.b.queries("SearchConversations").at(-1)?.request.payload.query).toBe("Bilan 2027");
  v.unmount();
  const next = x.mount();
  await history();
  expect(el(input)).toHaveValue("Bilan 2027");
  change(input, "");
  expect(sessionStorage.getItem("unleash.chat.history.search." + project)).toBeNull();
  next.unmount();
  x.mount();
  await history();
  expect(el(input)).toHaveValue("");
});
it("E03 · Simuler un rechargement du composant restaure le fil et son texte non encore envoyé", async () => {
  const x = setup();
  sessionStorage.setItem("unleash.chat.thread." + project, id);
  const v = x.mount();
  await screen.findByText("Texte reçu");
  change(box, "Question non envoyée");
  v.unmount();
  x.mount();
  await screen.findByText("Texte reçu");
  expect(x.b.queries("GetConversation").at(-1)?.request.payload.conversation_id).toBe(id);
  expect(el(box)).toHaveValue("Question non envoyée");
});
it("E04 [101] · En l’absence de navigation externe toutes les intentions deviennent du texte éditable", () => {
  setup().mount();
  const choices = screen.getAllByTestId("chat-btn-item-l1789");
  expect(choices.length).toBeGreaterThan(2);
  const text = new Set<string>();
  for (const choice of choices) {
    change(box, "");
    fireEvent.click(choice);
    const value = (el(box) as HTMLTextAreaElement).value;
    expect(value.trim().length).toBeGreaterThan(4);
    text.add(value);
  }
  expect(text.size).toBe(choices.length);
});
const l = (s: string) => "local-provider-profile-form-" + s;
it("E05 [12,13,14,15,16] · Le brouillon local est bien isolé par projet et la validation ne crée qu’une fiche malgré la double soumission", async () => {
  const saved = vi.fn();
  const b = new FixtureTransport({
    queries: {
      GetProviderProfile: (r) =>
        q({
          profile_id: r.payload.profile_id,
          profile_version: 1,
          profile_version_ref:
            "provider-profile:" +
            (typeof r.payload.profile_id === "string" ? r.payload.profile_id : "") +
            ":1",
          configuration_digest: "sha256:" + "a".repeat(64),
          configuration_receipt_id: other,
          provider_kind: "lmstudio",
          model: "Atlas",
          data_locality: "local_only",
          qualification: "required",
          observations: [],
        }),
    },
    commands: { SetProviderProfile: ack },
  });
  const mount = (scope: string) => (
    <LocalProviderProfileForm transport={b} scope={scope} onSaved={saved} />
  );
  const v = render(mount(project)),
    provider = l("select-item-l352"),
    url = l("input-adresse-du-serveur"),
    runs = l("input-concurrent-runs-title"),
    model = l("field-modele-input"),
    form = l("form-item-l345");
  change(provider, "lmstudio");
  change(url, "http://127.0.0.1:19086/v1");
  change(runs, "23");
  await userEvent.type(el(model), "Atlas");
  await userEvent.tab();
  v.rerender(mount(other));
  expect(el(provider)).toHaveValue("ollama");
  expect(el(model)).not.toHaveValue("Atlas");
  v.rerender(mount(project));
  expect(el(model)).toHaveValue("Atlas");
  expect(el(runs)).toHaveValue(23);
  b.hold("SetProviderProfile");
  await act(async () => {
    fireEvent.submit(el(form));
    await Promise.resolve();
  });
  fireEvent.submit(el(form));
  expect(b.commands("SetProviderProfile")).toHaveLength(1);
  expect(b.commands("SetProviderProfile")[0]?.request).toMatchObject({
    project_id: project,
    payload: {
      provider_kind: "lmstudio",
      model: "Atlas",
      endpoint: "http://127.0.0.1:19086/v1",
      limits: { max_inflight: 23 },
    },
  });
  await act(async () => {
    await b.release("SetProviderProfile");
    await Promise.resolve();
  });
  expect(saved).toHaveBeenCalledOnce();
});
it("E06 · Des brouillons locaux incompatibles reviennent aux valeurs par défaut sans soumission automatique", () => {
  const b = new FixtureTransport({});
  for (const raw of [
    "null",
    "[]",
    "{",
    "{}",
    JSON.stringify({
      providerKind: "absent",
      endpoint: "http://127.0.0.1:19086/v1",
      maxInflightInput: "4",
      model: "ancien",
    }),
  ]) {
    sessionStorage.setItem("unleash:local-provider-draft:" + project, raw);
    const v = render(<LocalProviderProfileForm transport={b} scope={project} onSaved={vi.fn()} />);
    expect(el(l("select-item-l352"))).toHaveValue("ollama");
    change(l("input-adresse-du-serveur"), "");
    fireEvent.submit(el(l("form-item-l345")));
    expect(b.commands("SetProviderProfile")).toHaveLength(0);
    v.unmount();
  }
});
it("E07 [69,70,76,81] · Les choix de l’assistant persistent dans la commande locale après navigation arrière", async () => {
  const b = new FixtureTransport({
    commands: { SetProviderProfile: ack, TestProviderProfile: ack },
  });
  render(
    <ProviderSetupWizard
      transport={b}
      scope={project}
      isOpen
      onClose={vi.fn()}
      onSaved={vi.fn()}
    />,
  );
  await click("provider-wizard-next");
  change("provider-wizard-name", "Atlas FR");
  change("provider-wizard-endpoint", "http://127.0.0.1:19086");
  await click("provider-setup-wizard-disclosure-options-avancees-certificats");
  change("provider-setup-wizard-input-item-l2239", "21");
  await click("provider-wizard-next");
  await click("model-combobox-custom-toggle");
  change("model-combobox-custom-input", "Vega");
  await click("provider-wizard-back");
  await click("provider-wizard-next");
  await click("provider-wizard-save");
  const data = must(b.commands("SetProviderProfile")[0]).request.payload;
  expect(data).toMatchObject({
    model: "Vega",
    endpoint: "http://127.0.0.1:19086",
    limits: { max_inflight: 21 },
  });
  expect(Object.values(data.extra_headers as Record<string, string>)).toContain("Atlas FR");
});
it("E08 [210,215] · La reprise des documents et des copies de travail conserve la même saisie de recherche", async () => {
  let offline = true;
  const pending = () => {
    if (offline) throw new Error("Relire");
  };
  const b = new FixtureTransport({
    queries: {
      ListProjects: q([
        {
          project_id: project,
          name: "Atlas",
          repositories: [{ repo_id: id, root_path: "/atlas", default_branch: "main" }],
        },
      ]),
      ListWorktrees: () => {
        pending();
        return q({ items: [{ path: "/atlas", branch_ref: "main", dirty: "no" }] });
      },
      SearchKnowledge: page([]),
      ListConnectorAccounts: page([
        { account_id: other, provider: "google_drive", status: "active" },
      ]),
      BrowseResources: () => {
        pending();
        return page([{ resource_id: "f", title: "Avenant" }]);
      },
    },
  });
  render(
    <ProjectContext.Provider value={{ projectId: project, setProjectId: vi.fn(), workspace: null }}>
      <KnowledgeSpace transport={b} />
    </ProjectContext.Provider>,
  );
  const field = await screen.findByTestId("knowledge-field-rechercher-dans-la-connaissa-input");
  await userEvent.type(field, "Montréal");
  await userEvent.tab();
  await click("knowledge-disclosure-documents-connectes");
  const git = await screen.findByTestId("knowledge-query-item-l1269-retry");
  const group = must(git.closest("details"));
  if (!group.open) fireEvent.click(must(group.querySelector("summary")));
  await screen.findByTestId("knowledge-query-item-l1179-retry");
  offline = false;
  await click("knowledge-query-item-l1179-retry");
  expect(field).toHaveValue("Montréal");
  await click("knowledge-query-item-l1269-retry");
  expect(field).toHaveValue("Montréal");
  expect(screen.getByText("Avenant")).toBeVisible();
});
