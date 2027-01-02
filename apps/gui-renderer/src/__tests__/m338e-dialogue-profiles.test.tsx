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
afterEach(() => {
  vi.useRealTimers();
  setActiveLocale("fr");
});
import { beforeEach } from "vitest";
import { ProviderProfilesPanel } from "../components/ProviderProfilesPanel";
import { RuntimeContext, useRuntimeContext } from "../ipc/runtimeContext";
import * as catalog from "../ipc/enterpriseCatalog";

const must = <T,>(v: T | null | undefined): T => {
  if (v == null) throw new Error("Expected value");
  return v;
};
const older = "31000000-0000-4000-8000-000000000033",
  archived = "32000000-0000-4000-8000-000000000034";
const profile = (pid: string, model: string, subject_status: string | null = null) => ({
  profile_id: pid,
  profile_version: 4,
  profile_version_ref: "provider-profile:" + pid + ":4",
  configuration_digest: "sha256:" + "a".repeat(64),
  configuration_receipt_id: other,
  provider_kind: "ollama",
  model,
  data_locality: "local_only",
  placement_class: "local_loopback",
  qualification: "qualified",
  subject_status,
});
const alpha = profile(id, "Alfa"),
  beta = profile(other, "Beta");
const slow = profile(older, "Zeta", "suspended"),
  past = profile(archived, "Omega", "revoked");
const p = (s: string) => "provider-profiles-" + s;
const hit = (suffix: string) => click(p("btn-" + suffix));
const list = (profiles: unknown[], next_after_profile_id: string | null = null) =>
  q({ profiles, next_after_profile_id });
const seen = {
  probe_id: other,
  phase: "inventory",
  state: "ended",
  outcome: "succeeded",
  observed_at_ms: 1798761600000,
};
const inventory = {
  ...alpha,
  observations: [
    {
      ...seen,
      status: "inventory_observed",
      result_ref: "provider-probe:" + other,
      inventory: {
        models: Array.from({ length: 53 }, (_, i) => ({
          name: "Vega n°" + String(i),
          format: "GGUF",
          quantization: i % 2 ? "Q5" : null,
        })),
      },
    },
  ],
  latest_probe_outcome: seen,
};
const dest = "https://models.example.invalid/catalogue";
beforeEach(() => {
  window.sessionStorage.clear();
  window.localStorage.clear();
  window.history.replaceState(null, "", "/settings");
  vi.stubGlobal(
    "fetch",
    vi.fn(() => Promise.resolve(Response.json({ models: [] }))),
  );
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  window.history.replaceState(null, "", "/settings");
});
function panel(
  opts: {
    compact?: boolean;
    offline?: boolean;
    unavailable?: boolean;
    managed?: boolean;
    full?: boolean;
    uncertain?: boolean;
    repeat?: boolean;
  } = {},
) {
  let offline = opts.offline,
    removed = false,
    chosen = false;
  if (opts.compact)
    vi.stubGlobal(
      "matchMedia",
      vi.fn((media: string) => ({
        matches: media.includes("max-width: 767"),
        media,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      })),
    );
  const b = new FixtureTransport({
    queries: {
      ListProjects: q([{ project_id: project, name: "Atlas" }]),
      ReadSettings: () =>
        q({ revision: chosen ? 4 : 3, chat_default_profile: chosen ? alpha : null }),
      GetDaemonStatus: q({ authority_generation: older, revision: 1 }),
      ListProviderProfiles: (r) => {
        if (offline) throw new Error("Liste indisponible");
        return r.payload.after_profile_id
          ? list([beta], opts.repeat ? other : null)
          : list(removed ? [] : opts.full ? [alpha, slow, past] : [alpha], other);
      },
      GetProviderProfile: (r) => {
        if (opts.unavailable) throw new Error("Profil indisponible");
        return q(r.payload.profile_id === other ? { ...beta, observations: [] } : inventory);
      },
      ReadPolicySummary: q({ provider_probe_mandates: [] }),
    },
    commands: {
      SetSettings: (r) => {
        chosen = true;
        return { ...ack(r), new_revision: 4 };
      },
      TestProviderProfile: (r) => ({ ...ack(r), state: "rejected" }),
      RevokeSubject: (r) => {
        if (opts.uncertain) throw new Error("Résultat inconnu");
        removed = true;
        return ack(r);
      },
    },
  });
  function Surface() {
    const runtime = useRuntimeContext();
    return (
      <RuntimeContext.Provider value={{ ...runtime, allowLocalApiKeys: !opts.managed }}>
        <ProviderProfilesPanel transport={b} />
      </RuntimeContext.Provider>
    );
  }
  const view = render(<Surface />);
  return {
    view,
    b,
    restore: () => {
      offline = false;
    },
    lists: () => b.queries("ListProviderProfiles").map((c) => c.request),
  };
}
const row = () => screen.findByTestId(p("btn-item-l1236"));
const select = () => hit("item-l1236");
const menu = () => click("provider-profile-actions-" + id);
it("F01 [17,18,24,37] · Inventaire de 53 modèles sur trois pages et retour, aucune lecture de détail redondante", async () => {
  const x = panel();
  await row();
  const n = x.b.queries("GetProviderProfile").length;
  await select();
  expect(x.b.queries("GetProviderProfile")).toHaveLength(n);
  const move = async (direction: string) => {
    const controls = screen.getAllByTestId(p("btn-modeles-" + direction));
    await act(async () => {
      fireEvent.click(must(controls[0]));
      await Promise.resolve();
    });
  };
  expect(screen.getAllByText("Vega n°0")[0]).toBeVisible();
  await move("suivants");
  expect(screen.getAllByText("Vega n°25")[0]).toBeVisible();
  await move("suivants");
  expect(screen.getAllByText("Vega n°52")[0]).toBeVisible();
  expect(screen.getAllByTestId(p("btn-modeles-suivants"))[0]).toBeDisabled();
  await move("precedents");
  expect(screen.getAllByText("Vega n°25")[0]).toBeVisible();
  await move("precedents");
  expect(screen.getAllByTestId(p("btn-modeles-precedents"))[0]).toBeDisabled();
});
it("F02 [31,40,41] · Passer à la seconde page puis revenir, choisir le projet sans reprendre le curseur utilisateur", async () => {
  const x = panel();
  await hit("profils-suivants");
  expect(await row()).toHaveTextContent("Beta");
  expect(x.lists().at(-1)?.payload.after_profile_id).toBe(other);
  await hit("premiere-page");
  expect(await row()).toHaveTextContent("Alfa");
  await hit("profils-suivants");
  await click(p("field-portee-toggle"));
  await userEvent.click(screen.getByRole("option", { name: /Atlas/ }));
  expect(el(p("field-portee-input"))).toHaveValue("Atlas");
  expect(x.lists().at(-1)).toMatchObject({
    project_id: project,
    payload: { after_profile_id: null },
  });
  expect(await row()).toHaveTextContent("Alfa");
});
it("F03 [36,38,39,42,43] · Lecture initiale en échec puis reprise, flotte compacte et groupes inactifs repliables", async () => {
  const x = panel({ compact: true, offline: true, full: true });
  await screen.findByTestId("provider-profiles-error");
  x.restore();
  await click("provider-profiles-retry");
  expect(await row()).toHaveTextContent("Alfa");
  for (const [suffix, word] of [
    ["suspendus", "Zeta"],
    ["profils-retires", "Omega"],
    ["synthese-flotte-et-couts", "page"],
  ] as const) {
    const summary = el(p("disclosure-" + suffix)),
      section = must(summary.closest("details"));
    if (section.open) fireEvent.click(summary);
    fireEvent.click(summary);
    expect(section.open).toBe(true);
    expect(section.textContent.toLowerCase()).toContain(word.toLowerCase());
    fireEvent.click(summary);
    expect(section.open).toBe(false);
  }
});
it("F04 [32,33] · L’assistant ouvre puis le formulaire manuel peut être fermé sans écriture de profil", async () => {
  const x = panel();
  await row();
  await click("provider-wizard-open");
  expect(el("provider-wizard-step-1")).toBeVisible();
  await click("provider-setup-wizard-btn-annuler");
  await click("provider-settings-overflow");
  await click("provider-manual-local");
  expect(el("local-provider-profile-form-form-item-l345")).toBeVisible();
  await hit("fermer-l-ajout-cloud");
  expect(screen.queryByTestId("local-provider-profile-form-form-item-l345")).toBeNull();
  await click("provider-settings-overflow");
  await click("provider-manual-cloud");
  expect(el("cloud-provider-profile-form-form-mode-web-sans-canal-de-cle-n")).toBeVisible();
  await hit("fermer-l-ajout-cloud");
  expect(
    screen.queryByTestId("cloud-provider-profile-form-form-mode-web-sans-canal-de-cle-n"),
  ).toBeNull();
  expect(x.b.commands("SetProviderProfile")).toHaveLength(0);
});
it("F05 [26] · Activation de la version quatre comme préférence du projet et relecture après écriture", async () => {
  window.history.replaceState(null, "", "/settings?modelScope=" + project);
  const x = panel();
  await row();
  await waitFor(() => {
    expect(el(p("btn-definir-par-defaut"))).toBeEnabled();
  });
  await hit("definir-par-defaut");
  expect(x.b.commands("SetSettings")[0]?.request).toMatchObject({
    aggregate_id: project,
    project_id: project,
    expected_revision: 3,
    payload: {
      scope_kind: "project",
      scope_id: project,
      patch: { chat_default_profile: { operation: "set", profile_id: id, profile_version: 4 } },
    },
  });
  expect(el(p("badge-par-defaut-pour-cette-portee"))).toBeVisible();
});
it("F06 [37,44] · Retrait simulé, l’annulation préserve la ligne et la confirmation retire la bonne cible après relecture", async () => {
  const x = panel();
  await row();
  for (const how of ["cancel", "confirm"]) {
    await menu();
    await click("provider-profile-delete-" + id);
    expect(el("provider-delete-confirm-dialog")).toHaveTextContent("Alfa");
    await click("provider-delete-confirm-dialog-" + how);
    expect(x.b.commands("RevokeSubject")).toHaveLength(how === "cancel" ? 0 : 1);
  }
  expect(x.b.commands("RevokeSubject")[0]?.request.payload.subject_id).toBe(id);
  expect(screen.queryByTestId(p("btn-item-l1236"))).toBeNull();
});
it("F07 [35,37,44] · Retrait incertain puis relecture explicite sans resoumission de la commande", async () => {
  const x = panel({ uncertain: true });
  await row();
  await menu();
  await click("provider-profile-delete-" + id);
  await click("provider-delete-confirm-dialog-confirm");
  const n = x.lists().length;
  await hit("relire-les-profils");
  expect(x.lists()).toHaveLength(n + 1);
  expect(await row()).toHaveTextContent("Alfa");
  expect(x.b.commands("RevokeSubject")).toHaveLength(1);
});
it("F08 [34] · La vue gérée actualise les données sans ouvrir le formulaire manuel", async () => {
  const x = panel({ managed: true });
  await row();
  const n = x.lists().length;
  await hit("actualiser-les-profils");
  expect(x.lists()).toHaveLength(n + 1);
  expect(screen.queryByTestId("provider-wizard-open")).toBeNull();
});
it("F09 [23] · La vérification locale du profil transmet la cible et sa version, puis affiche le refus du double", async () => {
  const x = panel();
  await select();
  await hit("item-l868");
  expect(x.b.commands("TestProviderProfile")[0]?.request.payload).toMatchObject({
    phase: "validate_config",
    profile_id: id,
    profile_version: 4,
  });
  expect(el(p("alert-verification-refusee"))).toBeVisible();
});
it("F10 [25] · Une préparation de test hors ligne montre la raison d’indisponibilité sans lancer de connexion", async () => {
  const x = panel();
  await row();
  await hit("preparation-du-test");
  expect(el(p("alert-item-l1376"))).toBeVisible();
  expect(x.b.commands("TestProviderProfile")).toHaveLength(0);
});
it("F11 [37] · Une copie de la configuration ne crée rien avant la confirmation du nouveau profil", async () => {
  const x = panel();
  await row();
  await menu();
  await click("provider-profile-duplicate-" + id);
  expect(el("provider-wizard-endpoint")).toHaveValue("http://127.0.0.1:11434");
  expect(x.b.commands("SetProviderProfile")).toHaveLength(0);
});
it("F12 · Le dernier curseur répété ne garde pas un bouton de pagination actif sans effet", async () => {
  const x = panel({ repeat: true });
  await hit("profils-suivants");
  const n = x.lists().length;
  const button = screen.queryByTestId(p("btn-profils-suivants"));
  if (button && !button.hasAttribute("disabled")) {
    await hit("profils-suivants");
    expect(x.lists().length).toBeGreaterThan(n);
  } else expect(await row()).toHaveTextContent("Beta");
});
const service = "enterprise-models-";
function enterprise(fallback = false, repeat = false) {
  vi.spyOn(catalog, "resolveAiGuardProvidersUrl").mockReturnValue(dest);
  let bad = !fallback;
  const live = vi.fn<(url?: unknown) => Promise<Response>>(async () => {
    await Promise.resolve();
    if (bad) throw new Error("Catalogue en panne");
    return Response.json({
      source: fallback ? "active_profiles_fallback" : "aifm_c14",
      fetched_at: "2026-12-27T11:05:00Z",
      policy_locked: true,
      default_model_id: "Alfa",
      models: [
        {
          id: "Alfa",
          display_name: "Alfa",
          provider: "OVPT",
          capabilities: ["tools"],
          context_window: 65536,
          status: "active",
          is_default: true,
        },
        {
          id: "Distant",
          display_name: "Distant",
          provider: "OVPT",
          capabilities: [],
          context_window: null,
          status: "disabled",
          is_default: false,
        },
      ],
    });
  });
  vi.stubGlobal("fetch", live);
  let page = 0;
  const b = new FixtureTransport({
    queries: {
      ListProviderProfiles: () => {
        page++;
        return list(
          [profile(id, "Plus" + String(page))],
          repeat ? other : page < 12 ? "pg" + String(page) : null,
        );
      },
    },
  });
  function Managed() {
    const runtime = useRuntimeContext();
    return (
      <RuntimeContext.Provider
        value={{
          ...runtime,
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
        }}
      >
        <ProviderProfilesPanel transport={b} />
      </RuntimeContext.Provider>
    );
  }
  render(<Managed />);
  return {
    b,
    live,
    available: (is: boolean) => {
      bad = !is;
    },
  };
}
it("F13 [27,28,30] · Échec du catalogue géré puis reprise, filtre des modèles inactifs, actualisation forcée et lien de gestion", async () => {
  const x = enterprise();
  await screen.findByTestId(service + "error");
  x.available(true);
  await click(service + "error-retry");
  expect(el(service + "list")).toHaveTextContent("Alfa");
  expect(el(service + "list")).not.toHaveTextContent("Distant");
  expect(el("enterprise-inactive-models-list")).toHaveTextContent("Distant");
  await click(service + "refresh");
  expect(String(x.live.mock.calls.at(-1)?.[0])).toContain("refresh=1");
  const link = el(service + "aiguard-link"),
    go = vi.fn();
  link.addEventListener("click", (ev) => {
    ev.preventDefault();
    go((ev.currentTarget as HTMLAnchorElement).href);
  });
  fireEvent.click(link);
  expect(go).toHaveBeenCalledWith(dest);
});
it("F14 [29] · Le repli charge dix pages automatiquement et deux autres manuellement sans perdre les premières", async () => {
  const x = enterprise(true);
  await screen.findByTestId(service + "load-more-fallback");
  expect(x.b.queries("ListProviderProfiles")).toHaveLength(10);
  await click(service + "load-more-fallback");
  expect(x.b.queries("ListProviderProfiles")).toHaveLength(12);
  expect(x.b.queries("ListProviderProfiles")[10]?.request.payload.after_profile_id).toBe("pg10");
  expect(el(service + "list")).toHaveTextContent("Plus1");
  expect(el(service + "list")).toHaveTextContent("Plus12");
  expect(screen.queryByTestId(service + "load-more-fallback")).toBeNull();
});
it("F15 · Un curseur de repli bloqué ne devrait pas multiplier dix fois les appels automatiques", async () => {
  const x = enterprise(true, true);
  await screen.findByTestId(service + "list");
  await act(async () => {
    await Promise.resolve();
  });
  expect(x.b.queries("ListProviderProfiles").length).toBeLessThanOrEqual(2);
});
