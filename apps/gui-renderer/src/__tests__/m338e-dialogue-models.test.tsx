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
import { ChatModelPicker, formatFriendlyModelLabel } from "../spaces/chat/ChatModelPicker";
import { RuntimeContext, useRuntimeContext } from "../ipc/runtimeContext";
import type { ReactNode } from "react";
const d = "sha256:" + "a".repeat(64);
const profile = (pid: string, model: string, qualification = "qualified", version = 4) => ({
  profile_id: pid,
  profile_version: version,
  profile_version_ref: "provider-profile:" + pid + ":" + String(version),
  configuration_digest: d,
  configuration_receipt_id: other,
  provider_kind: "ollama",
  model,
  data_locality: "local_only",
  qualification,
  observations: [
    {
      probe_id: other,
      phase: "inventory",
      status: "inventory_observed",
      result_ref: "provider-probe:" + other,
      observed_at_ms: 1798761600000,
      inventory: { models: [{ name: "Qwen-Atlas" }, { name: "Luna-Atlas" }] },
    },
  ],
  latest_probe_outcome: {
    probe_id: other,
    phase: "inventory",
    state: "ended",
    outcome: "succeeded",
    observed_at_ms: 1798761600000,
  },
});
const beta = profile(other, "Beta");
const alpha = profile(id, "Alfa", "required");
const list = (profiles: unknown[], next_after_profile_id: string | null = null) =>
  q({ profiles, next_after_profile_id });
function Web({ children }: { children: ReactNode }) {
  const runtime = useRuntimeContext();
  return (
    <RuntimeContext.Provider value={{ ...runtime, runtimeMode: "web", allowLocalApiKeys: false }}>
      {children}
    </RuntimeContext.Provider>
  );
}
function mount(
  bus: FixtureTransport,
  scope: string | null = null,
  enterprise = false,
  fresh = false,
) {
  const select = vi.fn(),
    invalid = vi.fn(),
    cite = vi.fn(),
    configure = vi.fn();
  const view = (extra = {}) => (
    <ChatModelPicker
      transport={bus}
      projectId={scope}
      writeLocked={false}
      onReference={cite}
      onConfigureModel={configure}
      newConversation={fresh}
      onSelection={select}
      onValidationError={invalid}
      {...extra}
    />
  );
  const dom = render(enterprise ? <Web>{view()}</Web> : view());
  return {
    bus,
    select,
    invalid,
    cite,
    configure,
    rerender: (p: object) => {
      dom.rerender(enterprise ? <Web>{view(p)}</Web> : view(p));
    },
  };
}
function escapeFrom(control: HTMLElement) {
  act(() => {
    control.focus();
  });
  expect(control).toHaveFocus();
  fireEvent.keyDown(control, { key: "Escape", code: "Escape" });
  fireEvent.keyUp(control, { key: "Escape", code: "Escape" });
}
const mp = (suffix: string) => "chat-model-picker-" + suffix;
const btn = (suffix: string) => click(mp("btn-" + suffix));
const trigger = "chat-quick-model-trigger";
const open = () => click(trigger);
const input = mp("input-longueur-maximale-de-reponse");
function local(state: CommandReceipt["state"] = "completed") {
  let blocked = true;
  const bus = new FixtureTransport({
    queries: {
      ReadSettings: q({
        chat_default_profile: { profile_id: id, profile_version: 4, configuration_digest: d },
      }),
      ListProviderProfiles: () => list([blocked ? alpha : profile(id, "Alfa"), beta]),
      GetProviderProfile: (r) =>
        q(r.payload.profile_id === other ? beta : blocked ? alpha : profile(id, "Alfa")),
      ReadPolicySummary: q({ provider_probe_mandates: [] }),
    },
    commands: {
      TestProviderProfile: (r) => {
        if (state === "completed") blocked = false;
        return { ...ack(r), state };
      },
    },
  });
  return mount(bus, null, false, true);
}
it("P01 [257,258,259,260,261] · Choix de Beta via la liste, lecture du dernier inventaire, citation de sa version et fermeture", async () => {
  const x = local();
  await open();
  await click(mp("field-profil-de-modele-toggle"));
  await userEvent.click(await screen.findByRole("option", { name: /Beta/ }));
  expect(x.select).toHaveBeenLastCalledWith(
    expect.objectContaining({ profile_id: other, profile_version: 4 }),
  );
  await click(mp("disclosure-modele-detecte"));
  expect(screen.getByText("Qwen-Atlas")).toBeVisible();
  await click(mp("disclosure-administration-du-profil-inv"));
  expect(el("chat-profile-admin")).toHaveAttribute("open");
  await btn("citer-ce-profil");
  expect(x.cite).toHaveBeenCalledWith(
    expect.objectContaining({
      label: "Beta",
      attachment: { kind: "provider_profile", id: beta.profile_version_ref, digest: d },
    }),
  );
  expect(screen.queryByRole("dialog")).toBeNull();
});
it("P02 [255] · Le raccourci modèle prêt transfère la demande au second profil précis", async () => {
  const x = local();
  await click("chat-model-switch-recommended");
  expect(x.select).toHaveBeenLastCalledWith(
    expect.objectContaining({ profile_id: other, profile_version: 4 }),
  );
  expect(el(trigger)).toHaveTextContent("Beta");
  expect(screen.queryByTestId("chat-model-recovery-banner")).toBeNull();
});
it("P03 [256] · Qualification simulée achevée, relecture effective et disparition de la reprise", async () => {
  const x = local();
  await waitFor(() => {
    expect(x.select).toHaveBeenLastCalledWith(
      expect.objectContaining({ profile_id: id, profile_version: 4 }),
    );
  });
  x.bus.hold("TestProviderProfile");
  await click("chat-model-qualify-inline");
  expect(el("chat-model-qualify-inline")).toBeDisabled();
  const n = x.bus.queries("ListProviderProfiles").length;
  expect(x.bus.commands("TestProviderProfile")[0]?.request).toMatchObject({
    aggregate_id: id,
    expected_revision: 4,
    payload: { profile_id: id },
  });
  await act(async () => {
    await x.bus.release("TestProviderProfile");
    await Promise.resolve();
  });
  expect(x.bus.queries("ListProviderProfiles").length).toBeGreaterThan(n);
  expect(el("chat-model-qualified-notice")).toHaveTextContent(/prêt/);
  expect(screen.queryByTestId("chat-model-recovery-banner")).toBeNull();
});
for (const [tag, state] of [
  ["P04", "rejected"],
  ["P05", "accepted"],
] as const) {
  it(
    tag +
      " [256] · Un reçu " +
      state +
      " sur un modèle toujours non qualifié ne doit pas annoncer un succès",
    async () => {
      const x = local(state);
      await waitFor(() => {
        expect(x.select).toHaveBeenLastCalledWith(
          expect.objectContaining({ profile_id: id, profile_version: 4 }),
        );
      });
      await click("chat-model-qualify-inline");
      expect(x.bus.commands("TestProviderProfile")).toHaveLength(1);
      expect(x.bus.commands("TestProviderProfile")[0]?.request).toMatchObject({
        aggregate_id: id,
        expected_revision: 4,
      });
      expect(el("chat-model-recovery-banner")).toBeVisible();
      expect(screen.queryByTestId("chat-model-qualified-notice")?.textContent ?? "").not.toMatch(
        /qualifié et prêt/,
      );
    },
  );
}
it("P06 [257,266,267,269] · Bornes, entiers et état de validation après fermeture, réouverture puis réglages", async () => {
  const x = local();
  await open();
  await click(mp("disclosure-options-de-reponse"));
  expect(el(input)).toBeVisible();
  for (const v of ["0", "4097", "", "2.5"]) {
    change(input, v);
    expect(x.select).toHaveBeenLastCalledWith(null);
    expect(x.invalid).toHaveBeenLastCalledWith(expect.any(String));
    expect(el(input)).toHaveAttribute("aria-invalid", "true");
  }
  for (const v of ["1", "4096", "512", "637"]) {
    change(input, v);
    expect(x.select).toHaveBeenLastCalledWith({
      profile_id: id,
      profile_version: 4,
      model_policy: "allowed_bounded",
      ...(v === "512" ? {} : { max_output_tokens: Number(v) }),
    });
    expect(x.invalid).toHaveBeenLastCalledWith(null);
  }
  escapeFrom(el(input));
  expect(screen.queryByTestId(input)).toBeNull();
  await open();
  expect(el(input)).toHaveValue(637);
  await btn("ouvrir-les-parametres");
  expect(x.configure).toHaveBeenCalledTimes(1);
  expect(screen.queryByRole("dialog")).toBeNull();
});
it("P07 [266,267] · Une seule ouverture externe par demande d’options, avec focus sur la limite", async () => {
  const x = local();
  x.rerender({ openOptionsRequest: 12 });
  await waitFor(() => {
    expect(el(input)).toHaveFocus();
  });
  change(input, "5");
  escapeFrom(el(input));
  x.rerender({ openOptionsRequest: 12 });
  expect(screen.queryByTestId(input)).toBeNull();
  x.rerender({ openOptionsRequest: 13 });
  await waitFor(() => {
    expect(el(input)).toHaveFocus();
  });
  expect(el(input)).toHaveValue(5);
});
it("P08 [270,271,272] · Deux paginations distinctes et retour aux deux pages initiales", async () => {
  const bus = new FixtureTransport({
    queries: {
      ListProviderProfiles: (r) =>
        list(
          r.project_id ? [beta] : [alpha],
          r.payload.after_profile_id ? null : r.project_id ? other : id,
        ),
      GetProviderProfile: (r) => q(r.payload.profile_id === other ? beta : alpha),
    },
  });
  mount(bus, project);
  await open();
  const last = () => bus.queries("ListProviderProfiles").at(-1)?.request;
  await btn("autres-profils-du-projet");
  expect(last()).toMatchObject({ project_id: project, payload: { after_profile_id: other } });
  expect(screen.queryByTestId(mp("btn-autres-profils-du-projet"))).toBeNull();
  await btn("autres-profils-personnels");
  expect(last()).toMatchObject({ project_id: null, payload: { after_profile_id: id } });
  await btn("relire-les-profils");
  expect(
    bus
      .queries("ListProviderProfiles")
      .slice(-2)
      .map((c) => c.request.payload.after_profile_id),
  ).toEqual([null, null]);
  expect(el(mp("btn-autres-profils-personnels"))).toBeEnabled();
  expect(el(mp("btn-autres-profils-du-projet"))).toBeEnabled();
});
it("P09 [270] · Une liste rompue puis rétablie permet de sélectionner le profil après relecture", async () => {
  let offline = true;
  const bus = new FixtureTransport({
    queries: {
      ListProviderProfiles: () => {
        if (offline) throw new Error("Liste indisponible");
        return list([beta]);
      },
      GetProviderProfile: q(beta),
    },
  });
  const x = mount(bus);
  await open();
  expect(x.select).toHaveBeenLastCalledWith(null);
  offline = false;
  await btn("relire-les-profils");
  expect(x.select).toHaveBeenLastCalledWith(expect.objectContaining({ profile_id: other }));
  expect(screen.queryByTestId(mp("btn-relire-les-profils"))).toBeNull();
});
const localForm = (s: string) => "local-provider-profile-form-" + s;
function noModel() {
  return mount(
    new FixtureTransport({
      queries: {
        ListProviderProfiles: list([]),
        GetProviderProfile: (r) => q(profile(String(r.payload.profile_id), "Vega", "qualified", 1)),
      },
      commands: { SetProviderProfile: ack },
    }),
    project,
  );
}
it("P10 [268,273,274,275,276] · Deux entrées d’ajout à vide, Échap, fermeture explicite et accès aux paramètres", async () => {
  const x = noModel();
  await btn("ajouter-un-modele-local-2");
  expect(el(localForm("form-item-l345"))).toBeVisible();
  escapeFrom(el(mp("btn-close")));
  expect(screen.queryByTestId(localForm("form-item-l345"))).toBeNull();
  await open();
  await btn("ajouter-un-modele-local");
  expect(el(localForm("form-item-l345"))).toBeVisible();
  await btn("close");
  expect(screen.queryByTestId(localForm("form-item-l345"))).toBeNull();
  await btn("ajouter-un-modele-local-2");
  await btn("ouvrir-les-parametres-2");
  expect(x.configure).toHaveBeenCalledOnce();
  expect(x.bus.commands("SetProviderProfile")).toHaveLength(0);
});
it("P11 [12,13,14,15,16,273] · Fournisseur local, modèle libre et concurrence, refus local puis sauvegarde relue", async () => {
  const x = noModel();
  await btn("ajouter-un-modele-local-2");
  const provider = localForm("select-item-l352"),
    url = localForm("input-adresse-du-serveur"),
    runs = localForm("input-concurrent-runs-title");
  change(provider, "lmstudio");
  expect(el(url)).toHaveValue("http://127.0.0.1:1234/v1");
  change(url, "http://127.0.0.1:9091/v1");
  change(provider, "llama_cpp");
  expect(el(url)).toHaveValue("http://127.0.0.1:9091/v1");
  const field = el(localForm("field-modele-input"));
  await userEvent.type(field, "Vega");
  await userEvent.tab();
  expect(field).toHaveValue("Vega");
  const save = async () =>
    act(async () => {
      fireEvent.submit(el(localForm("form-item-l345")));
      await Promise.resolve();
    });
  for (const bad of ["0", "51", "2.8"]) {
    change(runs, bad);
    await save();
    expect(x.bus.commands("SetProviderProfile")).toHaveLength(0);
  }
  change(runs, "50");
  await save();
  const calls = x.bus.commands("SetProviderProfile");
  expect(calls).toHaveLength(1);
  expect(calls[0]?.request).toMatchObject({
    project_id: project,
    expected_revision: 0,
    payload: {
      provider_kind: "llama_cpp",
      model: "Vega",
      endpoint: "http://127.0.0.1:9091/v1",
      limits: { max_inflight: 50 },
    },
  });
  expect(x.bus.queries("GetProviderProfile").at(-1)?.request.payload).toMatchObject({
    profile_id: calls[0]?.request.aggregate_id,
    profile_version: 1,
  });
  expect(screen.queryByTestId(localForm("form-item-l345"))).toBeNull();
});
it("P12 [15] · Un identifiant de modèle suggéré est conservé après sélection explicite", async () => {
  noModel();
  await btn("ajouter-un-modele-local-2");
  await click(localForm("field-modele-toggle"));
  await userEvent.click(await screen.findByRole("option", { name: /qwen3:8b/ }));
  expect(el(localForm("field-modele-input"))).toHaveValue("qwen3:8b");
});
const enterpriseModel = (name: string, display: string, status = "active") => ({
  id: name,
  display_name: display,
  status,
  capabilities: ["reasoning", "tools", "vision"],
  context_window: 65536,
  provider: "Local",
  is_default: name === "Alfa",
});
function enterprise() {
  const models = [
    enterpriseModel("Alfa", "Éclair"),
    enterpriseModel("Beta", "Éclair"),
    enterpriseModel("gone", "Ancien", "deprecated"),
    enterpriseModel("new", "Sans profil"),
  ];
  let broken = false,
    next = models;
  const fetchMock = vi.fn<(url?: unknown) => Promise<Response>>(async () => {
    await Promise.resolve();
    if (broken) throw new Error("Actualisation en panne");
    return Response.json({
      source: "aifm_c14",
      fetched_at: "2026-12-26T10:30:00Z",
      policy_locked: true,
      default_model_id: "Alfa",
      models: next,
    });
  });
  vi.stubGlobal("fetch", fetchMock);
  const bus = new FixtureTransport({ queries: { ListProviderProfiles: list([alpha, beta]) } });
  return {
    ...mount(bus, null, true),
    fetchMock,
    breakList: (v: boolean) => {
      broken = v;
    },
    dropBeta: () => {
      next = models.filter((m) => m.id !== "Beta");
    },
  };
}
afterEach(() => vi.unstubAllGlobals());
const filter = mp("input-chat-enterprise-model-filter");
const option = (s: string) => "model-combobox-option-" + s;
it("P13 [250,252,253,254] · Catalogue entreprise en mémoire, homonymes, recherche accentuée et version de la cible", async () => {
  const x = enterprise();
  await open();
  await screen.findByTestId(filter);
  expect(el("chat-enterprise-model-list")).not.toHaveTextContent("Ancien");
  expect(el(option("new"))).toBeDisabled();
  change(filter, "eclair");
  expect(el(filter)).toHaveValue("eclair");
  expect(screen.getAllByTestId(/^model-combobox-option-/)).toHaveLength(2);
  change(filter, "zzz");
  expect(screen.queryAllByTestId(/^model-combobox-option-/)).toHaveLength(0);
  await btn("effacer-la-recherche");
  expect(el(filter)).toHaveValue("");
  await click(option("beta"));
  expect(x.select).toHaveBeenLastCalledWith({
    profile_id: other,
    profile_version: 4,
    model_policy: "allowed_bounded",
  });
  expect(screen.queryByRole("dialog")).toBeNull();
  await open();
  expect(el(option("beta"))).toHaveAttribute("aria-pressed", "true");
  expect(el(option("alfa"))).toHaveAttribute("aria-pressed", "false");
});
it("P14 [251,254] · Rafraîchissement échoué puis retrait du modèle sélectionné, aucune substitution implicite", async () => {
  const x = enterprise();
  await open();
  await click(option("beta"));
  await open();
  x.breakList(true);
  await click("chat-models-refresh");
  expect(String(x.fetchMock.mock.calls.at(-1)?.[0])).toContain("refresh=1");
  expect(el(mp("alert-actualisation-echouee-la-lis"))).toBeVisible();
  expect(el(option("beta"))).toHaveAttribute("aria-pressed", "true");
  x.breakList(false);
  x.dropBeta();
  await click("chat-models-refresh");
  expect(el("chat-enterprise-choice-lost")).toBeVisible();
  expect(x.select).toHaveBeenLastCalledWith(null);
});
it("P15 · Normalisation des variantes fournisseur sans perdre les noms courts", () => {
  for (const id of ["sovereign default", "sovereign-default", "sovereign_default"])
    expect(formatFriendlyModelLabel("Alias", id)).toMatch(/souverain/i);
  expect(formatFriendlyModelLabel("nvidia/nvidia-nemotron-3.5-bolt-e2b-2gb")).toBe(
    "Nemotron 3.5 Bolt 2B",
  );
  expect(formatFriendlyModelLabel("Collection", "nvidia-nemotron-3.5-bolt-2b")).toBe(
    "Nemotron 3.5 Bolt 2B",
  );
  expect(formatFriendlyModelLabel("a.b/a.b-model-test-E8B-4GB")).toBe("model test 8B");
  expect(formatFriendlyModelLabel("a.b/axb-model-test")).toContain("axb");
});

it("P16 [256] · Un clic avant la fin de la lecture de la version quatre ne doit jamais envoyer la version un", async () => {
  const x = local();
  x.bus.hold("GetProviderProfile");
  x.bus.hold("TestProviderProfile");
  await waitFor(() => {
    expect(x.bus.queries("GetProviderProfile").length).toBeGreaterThan(0);
  });
  expect(x.bus.queries("GetProviderProfile").at(-1)?.request.payload).toMatchObject({
    profile_id: id,
    profile_version: 4,
  });
  expect(x.select).toHaveBeenLastCalledWith(null);
  const control = screen.queryByTestId("chat-model-qualify-inline");
  if (control && !control.hasAttribute("disabled")) await click("chat-model-qualify-inline");
  const inFlight = x.bus.commands("TestProviderProfile").map((c) => c.request.expected_revision);
  await act(async () => {
    await x.bus.release("GetProviderProfile");
    await x.bus.release("TestProviderProfile");
    await Promise.resolve();
  });
  expect(inFlight).toEqual(inFlight.length === 0 ? [] : [4]);
});
