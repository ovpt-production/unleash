// SPDX-License-Identifier: Apache-2.0
import { useState } from "react";
import { act, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { FixtureTransport } from "../test/fixtureTransport";
import { setActiveLocale } from "../i18n";
import type { GuiCommandInput, CommandReceipt } from "../ipc/types";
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
import { ChatModelPicker } from "../spaces/chat/ChatModelPicker";
import { CloudProviderProfileForm } from "../components/CloudProviderProfileForm";
import { LocalProviderProfileForm } from "../components/LocalProviderProfileForm";
import { ProviderSetupWizard } from "../components/wizards/ProviderSetupWizard";
import { RuntimeContext, useRuntimeContext } from "../ipc/runtimeContext";
import * as catalog from "../ipc/enterpriseCatalog";
import { beforeEach } from "vitest";

const must = <T,>(v: T | null | undefined): T => {
  if (v == null) throw new Error("Expected value");
  return v;
};
const w = (s: string) => "provider-wizard-" + s;
const setup = (s: string) => "provider-setup-wizard-" + s;
const next = () => click(w("next")),
  back = () => click(w("back")),
  save = () => click(w("save"));
const close = () => click(setup("btn-fermer-l-assistant-fournisse"));
const local = setup("disclosure-options-avancees-certificats"),
  runs = setup("input-item-l2239");
const named = w("name"),
  endpoint = w("endpoint"),
  auto = w("auto-test-default");
const dest = "https://models.example.invalid/catalogue";
const follow = (test: string) => {
  const a = el(test),
    called = vi.fn();
  a.addEventListener("click", (ev) => {
    ev.preventDefault();
    called((ev.currentTarget as HTMLAnchorElement).href);
  });
  fireEvent.click(a);
  expect(called).toHaveBeenCalledWith(dest);
};
beforeEach(() => {
  window.sessionStorage.clear();
  window.localStorage.clear();
  vi.stubGlobal(
    "fetch",
    vi.fn(() => Promise.resolve(Response.json({}))),
  );
  vi.spyOn(catalog, "resolveAiGuardProvidersUrl").mockReturnValue(dest);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  window.sessionStorage.clear();
  window.localStorage.clear();
});
function wizard(
  params: {
    state?: CommandReceipt["state"];
    managed?: boolean;
    offline?: boolean;
    cleanup?: "broken" | "rejected" | "pending";
    prices?: boolean;
    test?: CommandReceipt["state"];
  } = {},
) {
  let disposed = params.cleanup,
    write = params.state ?? "completed";
  const b = new FixtureTransport({
    queries: {
      GetDaemonStatus: () => {
        throw new Error("Hors ligne");
      },
    },
    commands: {
      SetProviderProfile: (r) => ({
        ...ack(r),
        state: write,
        new_revision: write === "accepted" ? 0 : 1,
      }),
      RevokeSubject: (r) => {
        if (disposed === "broken") throw new Error("Indisponible");
        return {
          ...ack(r),
          state:
            disposed === "rejected"
              ? "rejected"
              : disposed === "pending"
                ? "accepted"
                : "completed",
        };
      },
      TestProviderProfile: (r) => ({ ...ack(r), state: params.test ?? "completed" }),
    },
  });
  const done = vi.fn(),
    closed = vi.fn(),
    unavailable = vi.fn(() => {
      throw new Error("Hors périmètre, ne pas invoquer");
    });
  if (params.prices) Object.assign(b, { completeNativeSecretImport: unavailable });
  function Launcher() {
    const env = useRuntimeContext();
    const [active, setActive] = useState(true);
    return (
      <RuntimeContext.Provider
        value={{
          ...env,
          ...(params.managed
            ? {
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
              }
            : {}),
          ...(params.offline ? { runtimeMode: "web" as const, hasNativeSecretChannel: false } : {}),
        }}
      >
        <button
          onClick={() => {
            setActive(true);
          }}
        >
          Relancer
        </button>
        <ProviderSetupWizard
          transport={b}
          scope={project}
          isOpen={active}
          onClose={() => {
            closed();
            setActive(false);
          }}
          onSaved={done}
        />
      </RuntimeContext.Provider>
    );
  }
  const view = render(<Launcher />);
  return {
    view,
    b,
    done,
    closed,
    unavailable,
    restore: () => {
      disposed = undefined;
      write = "completed";
    },
    reopen: () => userEvent.click(screen.getByText("Relancer")),
  };
}
it("W01 [58,59,60,61] · Mode géré, lien sortant intercepté et fermeture par les deux boutons et le clavier", async () => {
  const x = wizard({ managed: true });
  for (const method of ["close", "close-2", "escape"]) {
    expect(el(w("enterprise-locked"))).toBeVisible();
    follow(w("aiguard-link"));
    if (method === "escape") await userEvent.keyboard("{Escape}");
    else await click(setup("btn-" + method));
    expect(screen.queryByTestId(w("enterprise-locked"))).toBeNull();
    if (method !== "escape") await x.reopen();
  }
  expect(x.closed).toHaveBeenCalledTimes(3);
});
it("W02 [62,63,88] · Fermetures ordinaires, aucune écriture de profil et réouverture au début", async () => {
  const x = wizard();
  await next();
  await close();
  expect(screen.queryByTestId(w("modal"))).toBeNull();
  await x.reopen();
  expect(el(w("step-1"))).toBeVisible();
  await click(setup("btn-annuler"));
  expect(x.closed).toHaveBeenCalledTimes(2);
  await x.reopen();
  await userEvent.keyboard("{Escape}");
  expect(x.closed).toHaveBeenCalledTimes(3);
  expect(x.b.commands("SetProviderProfile")).toHaveLength(0);
});
it("W03 [67,68] · Un filtre recadre les choix et les flèches parcourent les cartes en boucle", async () => {
  wizard();
  const all = screen.getAllByRole("radio");
  const tab = screen.getByRole("button", { name: /^Local \(/i });
  fireEvent.click(tab);
  expect(tab).toHaveAttribute("aria-pressed", "true");
  const few = screen.getAllByRole("radio");
  expect(few.length).toBeLessThan(all.length);
  expect(few.length).toBeGreaterThan(1);
  const first = must(few[0]),
    last = must(few.at(-1));
  await userEvent.click(first);
  await userEvent.keyboard("{ArrowLeft}");
  expect(last).toHaveAttribute("aria-checked", "true");
  expect(last).toHaveFocus();
  await userEvent.keyboard("{ArrowDown}");
  expect(first).toHaveAttribute("aria-checked", "true");
  await userEvent.keyboard("{ArrowRight}");
  expect(few[1]).toHaveAttribute("aria-checked", "true");
  await userEvent.keyboard("{ArrowUp}");
  expect(first).toHaveAttribute("aria-checked", "true");
});
it("W04 [69,70,75,76,87,89] · Validation ciblée du nom, de l’adresse et de la concurrence, puis aller-retour du brouillon", async () => {
  const x = wizard();
  await next();
  change(named, "Atelier Atlas");
  change(endpoint, "");
  await next();
  expect(el(endpoint)).toHaveFocus();
  expect(el(w("step2-error"))).toBeVisible();
  change(endpoint, "http://127.0.0.1:19086");
  await click(local);
  expect(el(runs)).toBeVisible();
  for (const bad of ["0", "51", "2.5"]) {
    change(runs, bad);
    await next();
    expect(el(runs)).toHaveFocus();
    expect(el(w("step2-error"))).toBeVisible();
  }
  change(runs, "50");
  await next();
  expect(el(w("step-3"))).toBeVisible();
  await back();
  expect(el(named)).toHaveValue("Atelier Atlas");
  expect(el(endpoint)).toHaveValue("http://127.0.0.1:19086");
  expect(el(runs)).toHaveValue(50);
  await back();
  expect(el(w("step-1"))).toBeVisible();
  expect(x.b.commands("SetProviderProfile")).toHaveLength(0);
});
async function modelStep() {
  await next();
  change(named, "Atelier Atlas");
  change(endpoint, "http://127.0.0.1:19086");
  await next();
  await click("model-combobox-custom-toggle");
  change("model-combobox-custom-input", "atlas:simule");
}
async function autoCheck(v: boolean) {
  if ((el(auto) as HTMLInputElement).checked !== v) await click(auto);
  expect((el(auto) as HTMLInputElement).checked).toBe(v);
}
it("W05 [69,70,81,86,90] · Enregistrement local en vol, concurrence maîtrisée et rappel unique sans test par défaut", async () => {
  const x = wizard();
  await modelStep();
  await autoCheck(false);
  x.b.hold("SetProviderProfile");
  await save();
  expect(el(w("save"))).toBeDisabled();
  await save();
  expect(x.b.commands("SetProviderProfile")).toHaveLength(1);
  expect(x.b.commands("SetProviderProfile")[0]?.request).toMatchObject({
    project_id: project,
    expected_revision: 0,
    payload: { provider_kind: "ollama", endpoint: "http://127.0.0.1:19086", model: "atlas:simule" },
  });
  await act(async () => {
    await x.b.release("SetProviderProfile");
    await Promise.resolve();
  });
  expect(x.b.commands("TestProviderProfile")).toHaveLength(0);
  expect(x.done).toHaveBeenCalledOnce();
  expect(x.closed).toHaveBeenCalledOnce();
});
it("W06 [86,90] · Qualification automatique liée au profil local créé et à sa révision", async () => {
  const x = wizard();
  await modelStep();
  await autoCheck(true);
  await save();
  const target = must(x.b.commands("SetProviderProfile")[0]).request.aggregate_id;
  expect(x.b.commands("TestProviderProfile")[0]?.request).toMatchObject({
    project_id: project,
    aggregate_id: target,
    expected_revision: 1,
    payload: { profile_id: target },
  });
  expect(window.localStorage.getItem("unleash.chat.profile." + project)).toBe(target);
  expect(x.done).toHaveBeenCalledOnce();
});
it("W07 [90] · Un refus conserve le modèle saisissable et la seconde tentative confirme la même cible", async () => {
  const x = wizard({ state: "rejected" });
  await modelStep();
  await autoCheck(false);
  await save();
  expect(x.done).not.toHaveBeenCalled();
  expect(el("model-combobox-custom-input")).toHaveValue("atlas:simule");
  x.restore();
  await save();
  const sent = x.b.commands("SetProviderProfile");
  expect(sent).toHaveLength(2);
  expect(must(sent[0]).request.aggregate_id).toBe(must(sent[1]).request.aggregate_id);
  expect(x.done).toHaveBeenCalledOnce();
});
it("W08 [90] · L’acceptation provisoire sans révision confirmée ne termine pas le parcours", async () => {
  const x = wizard({ state: "accepted" });
  await modelStep();
  await autoCheck(false);
  await save();
  expect(x.b.commands("SetProviderProfile")).toHaveLength(1);
  expect(x.done).not.toHaveBeenCalled();
});
it("W09 [86] · Un profil refusé au test automatique ne devient pas la préférence du Chat", async () => {
  const x = wizard({ test: "rejected" });
  await modelStep();
  await autoCheck(true);
  await save();
  expect(x.b.commands("TestProviderProfile")).toHaveLength(1);
  expect(window.localStorage.getItem("unleash.chat.profile." + project)).toBeNull();
});
it("W10 [64,74] · Détection locale interrompue, nettoyage du seul profil temporaire puis relance après incident", async () => {
  const x = wizard({ cleanup: "broken" });
  await next();
  await click(w("test-detect"));
  const target = must(x.b.commands("SetProviderProfile")[0]).request.aggregate_id;
  expect(x.b.queries("GetProviderProfile")[0]?.request.payload.profile_id).toBe(target);
  await close();
  expect(el(w("cleanup-error"))).toHaveTextContent(target);
  expect(x.closed).not.toHaveBeenCalled();
  x.restore();
  await click(setup("btn-reessayer-le-nettoyage"));
  expect(x.b.commands("RevokeSubject").map((c) => c.request.aggregate_id)).toEqual([
    target,
    target,
  ]);
  expect(x.closed).toHaveBeenCalledOnce();
  expect(x.done).not.toHaveBeenCalled();
});
it("W11 [65,74] · Annuler une création encore en vol, attendre la réponse puis reconnaître un nettoyage non confirmé", async () => {
  const x = wizard({ cleanup: "rejected" });
  await next();
  x.b.hold("SetProviderProfile");
  await click(w("test-detect"));
  await close();
  expect(x.closed).not.toHaveBeenCalled();
  expect(x.b.commands("RevokeSubject")).toHaveLength(0);
  await act(async () => {
    await x.b.release("SetProviderProfile");
    await Promise.resolve();
  });
  expect(el(w("cleanup-error"))).toBeVisible();
  await click(setup("btn-fermer-sans-confirmer-le-net"));
  expect(x.closed).toHaveBeenCalledOnce();
  expect(x.b.commands("RevokeSubject")).toHaveLength(1);
  expect(x.done).not.toHaveBeenCalled();
});
it("W12 [82,83,84,85] · Saisie des tarifs du modèle choisi et de l’échéance, persistance après changement d’étape sans écriture cloud", async () => {
  const x = wizard({ prices: true });
  await click("provider-preset-anthropic");
  await next();
  await next();
  await click("model-combobox-custom-toggle");
  change("model-combobox-custom-input", "modele-atelier");
  const price = setup("disclosure-tarifs-declares-obligatoires");
  if (!must(el(price).closest("details")).open) await click(price);
  const values = [
    ["2437", "1,50"],
    ["2455", "5,00"],
    ["2471", "2030-10-12"],
  ] as const;
  for (const [suffix, v] of values) {
    const key = setup("input-item-l" + suffix);
    change(key, v);
    expect(el(key)).toHaveValue(v);
  }
  await back();
  await next();
  for (const [suffix, v] of values) expect(el(setup("input-item-l" + suffix))).toHaveValue(v);
  expect(x.b.commands("SetProviderProfile")).toHaveLength(0);
  expect(x.unavailable).not.toHaveBeenCalled();
});
it("W13 [66] · La proposition de gestion externe ouvre la cible de catalogue déclarée, sans appel", () => {
  const x = wizard({ offline: true });
  follow(setup("link-ouvrir-ai-guard"));
  expect(x.b.commands("SetProviderProfile")).toHaveLength(0);
});
it("W14 [89] · Le bouton de progression de l’assistant est traduit en anglais", () => {
  setActiveLocale("en");
  wizard();
  expect(el(w("next")).textContent).not.toContain("Continuer");
});

it("W15 [71,73] · Ouvrir la destination de gestion depuis la deuxième étape sans lancer de connexion", async () => {
  const x = wizard();
  await click("provider-preset-vllm");
  await next();
  const placement = setup("fselect-mode-de-placement");
  await click(placement + "-toggle");
  await userEvent.click(screen.getByRole("option", { name: /Cloud externe/ }));
  expect(el(placement + "-search")).toHaveValue("Cloud externe chiffré");
  expect(el(w("next"))).toBeDisabled();
  follow(setup("link-ouvrir-ai-guard-2"));
  expect(x.b.commands("SetProviderProfile")).toHaveLength(0);
});
it("W16 [1,3,11] · Les trois liens des formulaires local et cloud respectent la destination synthétique déclarée", () => {
  const bus = new FixtureTransport({});
  function Forms({ managed }: { managed: boolean }) {
    const env = useRuntimeContext();
    return (
      <RuntimeContext.Provider
        value={{
          ...env,
          runtimeMode: "web",
          allowLocalApiKeys: true,
          hasNativeSecretChannel: false,
          persistentWorkspace: managed
            ? {
                workspace_id: project,
                tenant_id: other,
                label: "Atlas",
                return_url: null,
                guardport_mode: "local",
                c14_relay_configured: false,
                model_profile_id: null,
                allow_local_api_keys: false,
              }
            : null,
        }}
      >
        <CloudProviderProfileForm
          transport={bus}
          scope={project}
          onSaved={vi.fn()}
          suggestedModels={[]}
        />
        <LocalProviderProfileForm transport={bus} scope={project} onSaved={vi.fn()} />
      </RuntimeContext.Provider>
    );
  }
  const view = render(<Forms managed />);
  follow("cloud-provider-aiguard-link");
  follow("local-provider-profile-form-link-item-l327");
  view.rerender(<Forms managed={false} />);
  follow("cloud-provider-profile-form-link-ouvrir-ai-guard");
  expect(bus.commands("SetProviderProfile")).toHaveLength(0);
});

it("W17 [71,81,90] · Le choix local vient remplacer la portée hébergée de la fiche dans la commande du profil", async () => {
  const x = wizard();
  await click("provider-preset-vllm");
  await next();
  const placement = setup("fselect-mode-de-placement");
  await click(placement + "-toggle");
  await userEvent.click(screen.getByRole("option", { name: /Local uniquement/ }));
  expect(el(placement + "-search")).toHaveValue("Local uniquement (sur ce poste)");
  change(endpoint, "http://127.0.0.1:19086");
  await next();
  await click("model-combobox-custom-toggle");
  change("model-combobox-custom-input", "atelier");
  await autoCheck(false);
  await save();
  expect(x.b.commands("SetProviderProfile")[0]?.request.payload).toMatchObject({
    model: "atelier",
    placement_class: "local_loopback",
  });
});
it("W18 [2,10] · La fiche distante en mode Web enregistre un profil auto-hébergé factice sans ouvrir de connexion", async () => {
  const saved = vi.fn();
  const bus = new FixtureTransport({
    commands: { SetProviderProfile: ack },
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
          provider_kind: "vllm",
          model: "Atelier",
          data_locality: "approved_remote",
          placement_class: "self_hosted_private",
          qualification: "required",
          observations: [],
        }),
    },
  });
  function Form() {
    const env = useRuntimeContext();
    return (
      <RuntimeContext.Provider
        value={{
          ...env,
          runtimeMode: "web",
          allowLocalApiKeys: true,
          hasNativeSecretChannel: false,
        }}
      >
        <CloudProviderProfileForm
          transport={bus}
          scope={project}
          onSaved={saved}
          suggestedModels={[]}
        />
      </RuntimeContext.Provider>
    );
  }
  render(<Form />);
  const prefix = "cloud-provider-profile-form-";
  change(prefix + "select-item-l806", "vllm");
  change(prefix + "input-item-l873", "https://models.example.invalid/v1");
  const field = el(prefix + "field-modele-input");
  await userEvent.clear(field);
  await userEvent.type(field, "Atelier");
  await userEvent.tab();
  const header = prefix + "input-en-tetes-http-personnalises";
  const section = must(el(header).closest("details"));
  fireEvent.click(must(section.querySelector("summary")));
  change(header, "X-Title: Atlas FR");
  expect(el(header)).toHaveValue("X-Title: Atlas FR");
  await act(async () => {
    fireEvent.submit(el(prefix + "form-mode-web-sans-canal-de-cle-n"));
    await Promise.resolve();
  });
  expect(bus.commands("SetProviderProfile")[0]?.request).toMatchObject({
    project_id: project,
    payload: {
      provider_kind: "vllm",
      model: "Atelier",
      placement_class: "self_hosted_private",
      extra_headers: { "X-Title": "Atlas FR" },
    },
  });
  expect(saved).toHaveBeenCalledOnce();
});

it("W19 [86] · Choisir le profil par défaut dans l’assistant se retrouve dans le sélecteur au prochain échange", async () => {
  const x = wizard();
  await modelStep();
  await autoCheck(true);
  await save();
  const target = must(x.b.commands("SetProviderProfile")[0]).request.aggregate_id;
  expect(x.done).toHaveBeenCalledOnce();
  const profile = (pid: string, model: string) => ({
    profile_id: pid,
    profile_version: 1,
    profile_version_ref: "provider-profile:" + pid + ":1",
    configuration_digest: "sha256:" + "a".repeat(64),
    configuration_receipt_id: other,
    provider_kind: "ollama",
    model,
    data_locality: "local_only",
    qualification: "qualified",
    observations: [],
  });
  const created = profile(target, "atlas:simule"),
    existing = profile(other, "Vega");
  const configured = x.b.commands("SetSettings").some((c) => c.request.project_id === project);
  const reader = new FixtureTransport({
    queries: {
      ListProviderProfiles: (r) =>
        q({ profiles: r.project_id ? [created, existing] : [], next_after_profile_id: null }),
      ReadSettings: (r) => q({ chat_default_profile: r.project_id && configured ? created : null }),
      GetProviderProfile: (r) => q(r.payload.profile_id === target ? created : existing),
    },
  });
  const select = vi.fn();
  await act(async () => {
    render(
      <ChatModelPicker
        transport={reader}
        projectId={project}
        writeLocked={false}
        onReference={vi.fn()}
        onConfigureModel={vi.fn()}
        newConversation
        onSelection={select}
      />,
    );
    await Promise.resolve();
  });
  expect(reader.queries("ListProviderProfiles")).toHaveLength(2);
  expect(select).toHaveBeenLastCalledWith(expect.objectContaining({ profile_id: target }));
});
it("W20 [80] · Un en-tête de présentation non secret rejoint la commande fictive du modèle hébergé", async () => {
  const x = wizard();
  await click("provider-preset-vllm");
  await next();
  change(endpoint, "https://models.example.invalid/v1");
  await click(local);
  const header = setup("input-item-l2323");
  expect(el(header)).toBeVisible();
  change(header, "X-Title: Édition Atlas");
  await next();
  expect(el(w("step-3"))).toBeVisible();
  await click("model-combobox-custom-toggle");
  change("model-combobox-custom-input", "Vega");
  await autoCheck(false);
  await save();
  expect(x.b.commands("SetProviderProfile")[0]?.request.payload.extra_headers).toMatchObject({
    "X-Title": "Édition Atlas",
  });
});
it("W21 [5] · Le choix de placement hébergé est préservé dans la fiche après la fermeture du panneau", async () => {
  const blocked = vi.fn(() => {
    throw new Error("Hors périmètre, ne pas invoquer");
  });
  const bus = Object.assign(new FixtureTransport({}), { completeNativeSecretImport: blocked });
  render(
    <CloudProviderProfileForm
      transport={bus}
      scope={project}
      onSaved={vi.fn()}
      suggestedModels={[]}
    />,
  );
  const prefix = "cloud-provider-profile-form-",
    placement = prefix + "select-item-l1015";
  change(prefix + "select-item-l806", "vllm");
  const group = must(el(placement).closest("details")),
    toggle = must(group.querySelector("summary"));
  fireEvent.click(toggle);
  expect(el(placement)).toBeVisible();
  await userEvent.selectOptions(el(placement), "external_cloud");
  expect(el(placement)).toHaveValue("external_cloud");
  await userEvent.selectOptions(el(placement), "self_hosted_private");
  fireEvent.click(toggle);
  expect(el(placement)).not.toBeVisible();
  fireEvent.click(toggle);
  expect(el(placement)).toHaveValue("self_hosted_private");
  expect(blocked).not.toHaveBeenCalled();
  expect(bus.commands("SetProviderProfile")).toHaveLength(0);
});
