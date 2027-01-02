// SPDX-License-Identifier: Apache-2.0
// L'identifiant de catalogue fait foi, même si deux options portent le même nom affiché.
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, it, expect, vi } from "vitest";
import { FixtureTransport } from "../test/fixtureTransport";
import { RuntimeContext, useRuntimeContext } from "../ipc/runtimeContext";
import { ChatModelPicker } from "../spaces/chat/ChatModelPicker";
import { assistantTurn } from "../spaces/chat/chatViews";
import { findPresetByIdOrKind, estimateModelUsdPerMillion } from "../components/ui/modelCatalog";
import { setActiveLocale } from "../i18n";
const uid = (n: number) => "24000000-0000-4000-8000-" + String(n).padStart(12, "0");
const alphaId = uid(1),
  betaId = uid(2);
const profile = (pid: string, model: string, version = 4) => ({
  profile_id: pid,
  profile_version: version,
  profile_version_ref: "provider-profile:" + pid + ":" + String(version),
  configuration_digest: "sha256:" + "a".repeat(64),
  configuration_receipt_id: uid(3),
  provider_kind: "ollama",
  model,
  data_locality: "local_only",
  qualification: "qualified",
  observations: [],
});
const beta = profile(betaId, "Beta");
const alpha = profile(alphaId, "Alfa");
const q = (result: unknown) => ({ result, request_id: uid(4), watermark: null });
const visible = (ident: string, display: string, status = "active") => ({
  id: ident,
  display_name: display,
  status,
  capabilities: ["tools"],
  context_window: 65536,
  provider: "Local",
  is_default: ident === "Alfa",
});
const full = [
  visible("Alfa", "Éclair"),
  visible("Beta", "Éclair"),
  visible("gone", "Ancien", "deprecated"),
  visible("new", "Sans profil"),
];
const trigger = "chat-quick-model-trigger",
  search = "chat-model-picker-input-chat-enterprise-model-filter";
const list = "chat-enterprise-model-list";
const click = async (element: HTMLElement) => {
  expect(element).toBeEnabled();
  await act(async () => {
    fireEvent.click(element);
    await Promise.resolve();
  });
};
const open = async () => {
  await click(await screen.findByTestId(trigger));
  await screen.findByTestId(list);
};
const option = (model: string) => within(screen.getByTestId(list)).getByTitle(model);
const request = (pid: string, version: number) => ({
  profile_id: pid,
  profile_version: version,
  model_policy: "allowed_bounded",
});
const pin = assistantTurn({
  turn_id: uid(5),
  message_id: uid(6),
  invocation_id: uid(7),
  state: "completed",
  profile_id: betaId,
  profile_version: 4,
  model_id: "Beta",
  data_locality: "local_only",
});
type Row = ReturnType<typeof profile>;
function mount(seen: Row[] = [alpha, beta], pinned = false, items = full) {
  let rows = seen;
  let models = items;
  let offline = false;
  const fetchMock = vi.fn<typeof fetch>(() => {
    if (offline) return Promise.reject(new Error("Lecture indisponible"));
    return Promise.resolve(
      Response.json({
        source: "aifm_c14",
        fetched_at: "2027-01-02T03:04:05Z",
        default_model_id: "Alfa",
        models,
      }),
    );
  });
  vi.stubGlobal("fetch", fetchMock);
  const bus = new FixtureTransport({
    queries: { ListProviderProfiles: () => q({ profiles: rows, next_after_profile_id: null }) },
  });
  const select = vi.fn();
  function Picker() {
    const runtime = useRuntimeContext();
    return (
      <RuntimeContext.Provider value={{ ...runtime, runtimeMode: "web", allowLocalApiKeys: false }}>
        <ChatModelPicker
          transport={bus}
          projectId={null}
          writeLocked={false}
          onReference={vi.fn()}
          onConfigureModel={vi.fn()}
          newConversation={!pinned}
          onSelection={select}
          {...(pinned ? { conversationProfile: pin } : {})}
        />
      </RuntimeContext.Provider>
    );
  }
  render(<Picker />);
  return {
    bus,
    select,
    fetchMock,
    profiles: (next: Row[]) => {
      rows = next;
    },
    fail: (value: boolean) => {
      offline = value;
    },
    drop: () => {
      models = models.filter((m) => m.id !== "Beta");
    },
  };
}
afterEach(() => {
  vi.unstubAllGlobals();
  setActiveLocale("fr");
});
it("FM01 · Deux libellés identiques gardent des sélecteurs distincts et le filtre accentué cible le bon profil", async () => {
  const x = mount();
  await open();
  expect(screen.getByTestId(list)).not.toHaveTextContent("Ancien");
  expect(option("new")).toBeDisabled();
  const searchInput = screen.getByTestId(search);
  fireEvent.change(searchInput, { target: { value: "eclair" } });
  const buttons = within(screen.getByTestId(list)).getAllByRole("button");
  expect(buttons).toHaveLength(2);
  const keys = buttons.map((button) => button.getAttribute("data-testid"));
  expect(new Set(keys).size).toBe(2);
  for (const key of keys) expect(key).toMatch(/^model-combobox-option-[a-z0-9]+(?:-[a-z0-9]+)*$/);
  fireEvent.change(searchInput, { target: { value: "zzz" } });
  expect(screen.queryAllByTestId(/^model-combobox-option-/)).toHaveLength(0);
  await click(screen.getByTestId("chat-model-picker-btn-effacer-la-recherche"));
  expect(searchInput).toHaveValue("");
  await click(option("Beta"));
  expect(x.select).toHaveBeenLastCalledWith(request(betaId, 4));
  expect(screen.queryByRole("dialog")).toBeNull();
  await open();
  expect(option("Beta")).toHaveAttribute("aria-pressed", "true");
  expect(option("Alfa")).toHaveAttribute("aria-pressed", "false");
});
it("FM02 · Après une erreur, la reprise signale le retrait du choix manuel sans envoyer de modèle de substitution", async () => {
  const x = mount();
  await open();
  await click(option("Beta"));
  await open();
  x.fail(true);
  await click(screen.getByTestId("chat-models-refresh"));
  expect(x.fetchMock.mock.calls.at(-1)?.[0]).toContain("refresh=1");
  expect(screen.getByTestId("chat-model-picker-alert-actualisation-echouee-la-lis")).toBeVisible();
  expect(option("Beta")).toHaveAttribute("aria-pressed", "true");
  x.fail(false);
  x.drop();
  await click(screen.getByTestId("chat-models-refresh"));
  expect(await screen.findByTestId("chat-enterprise-choice-lost")).toBeVisible();
  expect(x.select).toHaveBeenLastCalledWith(null);
});
it.each([
  ["FM03", [beta, profile(uid(8), "Beta")]],
  ["FM04", [profile(uid(8), "Beta"), beta]],
] as const)(
  "%s · Reprendre le dernier tour utilise son profil exact même si deux profils proposent le même modèle",
  async (_c, rows) => {
    const x = mount([...rows], true);
    await open();
    expect(option("Beta")).toHaveAttribute("aria-pressed", "true");
    const current = x.select.mock.calls.at(-1)?.[0] as unknown;
    expect(current, JSON.stringify(current)).toEqual(request(betaId, 4));
  },
);
it("FM05 · Un simple changement d’ordre des profils au rafraîchissement ne peut pas changer la cible de la conversation", async () => {
  const duplicate = profile(uid(8), "Beta");
  const x = mount([beta, duplicate], true);
  await open();
  await waitFor(() => {
    expect(x.select).toHaveBeenLastCalledWith(request(betaId, 4));
  });
  x.profiles([duplicate, beta]);
  await click(screen.getByTestId("chat-models-refresh"));
  expect(x.bus.queries("ListProviderProfiles")).toHaveLength(2);
  expect(option("Beta")).toHaveAttribute("aria-pressed", "true");
  const current = x.select.mock.calls.at(-1)?.[0] as unknown;
  expect(current, JSON.stringify(current)).toEqual(request(betaId, 4));
});
it("FM06 · Le retrait du modèle du dernier tour exige un choix explicite", async () => {
  const x = mount([alpha], true);
  await open();
  expect(screen.getByTestId("chat-enterprise-pinned-lost")).toBeVisible();
  expect(x.select).toHaveBeenLastCalledWith(null);
  await click(option("Alfa"));
  expect(x.select).toHaveBeenLastCalledWith(request(alphaId, 4));
});
it.each([
  ["openai", "gpt-6-luna"],
  ["anthropic", "claude-haiku-5-5"],
  ["gemini", "gemini-3.5-flash-lite"],
] as const)(
  "FM07 · %s propose %s, le coût estimé reprend les deux tarifs de la fiche du produit",
  (provider, model) => {
    const preset = findPresetByIdOrKind(provider);
    expect(preset).toBeDefined();
    const entry = preset?.models.find((m) => m.id === model);
    expect(entry).toBeDefined();
    expect(estimateModelUsdPerMillion(model, "cloud")).toEqual({
      input: entry?.inputUsdPerMillion,
      output: entry?.outputUsdPerMillion,
      estimated: true,
    });
  },
);
