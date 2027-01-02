// SPDX-License-Identifier: Apache-2.0
// Réponses synthétiques en mémoire et clics vers un domaine .invalid interceptés avant navigation.
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { expect, it, vi, afterEach, beforeEach } from "vitest";
import { StudioSpace } from "../spaces/StudioSpace";
import { RuntimeContext, useRuntimeContext } from "../ipc/runtimeContext";
import { FixtureTransport } from "../test/fixtureTransport";
import { setActiveLocale } from "../i18n";
function present<T>(value: T | null | undefined): T {
  if (value == null) throw new Error("Élément attendu dans le scénario de test.");
  return value;
}

const entry = {
  id: "skill.rapport",
  name: "Synthèse à jour",
  description: "Rédaction",
  version: "2",
  triggers: ["reçu"],
  markdown: "Préparer le compte rendu",
  source: "aifm",
};
const other = {
  ...entry,
  id: "skill.factures",
  name: "Synthèse mensuelle",
  description: "Paiements",
  triggers: ["facturation"],
};
const abroad = "https://atelier.example.invalid/skills";
const catalog = {
  enterprise_managed: true,
  skills: [entry, other],
  count: 2,
  source: "aifm_live",
  checked_at: "2026-03-14T08:00:00Z",
  aifm_skills_url: abroad,
};
const empty = { ...catalog, skills: [], count: 0, source: "empty" };
const response = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const find = (id: string) => screen.findByTestId(id);
const by = (id: string) => screen.getByTestId(id);
const hit = (s: string) => fireEvent.click(by("studio-btn-" + s));
const edit = (value: string) =>
  fireEvent.change(by("studio-input-item-l1057"), { target: { value } });
const card = (id: string) => "aifm-skill-card-" + id;
const query = () => new URL(window.location.href).searchParams;
const refresh = () => fireEvent.click(by("aifm-skills-refresh"));
function mount(
  path = "/skills",
  initial: unknown = catalog,
  next: () => Response | Promise<Response> = () => response(catalog),
) {
  window.history.replaceState(null, "", path);
  let n = 0;
  const api = vi.fn<typeof fetch>(async () => (++n === 1 ? response(initial) : await next()));
  vi.stubGlobal("fetch", api);
  const useInChat = vi.fn();
  const bus = new FixtureTransport({
    markdown: {
      blocks: [{ kind: "paragraph", children: [{ kind: "text", text: "Contenu du bilan" }] }],
      total_nodes: 2,
      blocked_raw_html_count: 0,
      blocked_url_count: 0,
      truncated: false,
    },
  });
  function Host() {
    const runtime = useRuntimeContext();
    return (
      <RuntimeContext.Provider value={{ ...runtime, runtimeMode: "web", hasAifmConfigured: true }}>
        <StudioSpace transport={bus} onUseInChat={useInChat} />
      </RuntimeContext.Provider>
    );
  }
  render(<Host />);
  return { bus, useInChat, api };
}
beforeEach(() => {
  window.sessionStorage.clear();
});
afterEach(() => {
  vi.unstubAllGlobals();
  history.replaceState(null, "", "/");
  setActiveLocale("fr");
  window.sessionStorage.clear();
});
it("SY01 [199 204] réessayer après lecture échouée, actualiser deux fois en vol puis remplacer la liste une seule fois", async () => {
  let done!: (r: Response) => void,
    n = 0;
  const t = mount(
    "/skills",
    { ...empty, source: "pvc_read_failed", read_error: true, warning: "Copie indisponible" },
    () =>
      ++n === 1
        ? response(catalog)
        : new Promise((resolve) => {
            done = resolve;
          }),
  );
  expect(await find("aifm-skills-read-error")).toHaveTextContent("Copie indisponible");
  hit("reessayer-la-lecture");
  await find(card(entry.id));
  await waitFor(() => {
    expect(by("aifm-skills-refresh")).toBeEnabled();
  });
  refresh();
  refresh();
  expect(t.api.mock.calls.map((x) => x[1]?.method)).toEqual(["GET", "POST", "POST"]);
  await act(async () => {
    await Promise.resolve();
    done(response({ ...catalog, skills: [other], count: 1 }));
  });
  expect(screen.queryByTestId(card(entry.id))).toBeNull();
  expect(by(card(other.id))).toBeVisible();
  expect(t.bus.queries("SearchSkills")).toHaveLength(0);
});
it.each(["aifm-skills-external-cta", "studio-link-item-l1175"])(
  "SY02 [200 205] le lien %s propose la bonne destination distincte sans ouvrir de connexion",
  async (id) => {
    const t = mount("/skills", empty);
    const anchor = (await find(id)) as HTMLAnchorElement;
    const destination = vi.fn();
    anchor.addEventListener(
      "click",
      (event) => {
        event.preventDefault();
        destination(anchor.href, anchor.target);
      },
      { once: true },
    );
    fireEvent.click(anchor);
    expect(destination).toHaveBeenLastCalledWith(abroad, "_blank");
    expect(t.api).toHaveBeenCalledOnce();
    expect(window.location.pathname).toBe("/skills");
  },
);
it("SY03 [201 202 203 206 208] filtrer par déclencheur sans accent, ouvrir et refermer la consigne puis effacer un filtre vide", async () => {
  mount("/skills/skill.absente?skillSearch=jour");
  await find("aifm-skill-missing-notice");
  hit("revenir-au-catalogue");
  expect(window.location.pathname).toBe("/skills");
  expect(query().get("skillSearch")).toBe("jour");
  edit("recu");
  expect(screen.queryByTestId(card(other.id))).toBeNull();
  hit("masquer-les-consignes");
  expect(window.location.pathname).toBe("/skills/" + entry.id);
  expect(await screen.findByText("Contenu du bilan")).toBeVisible();
  edit("facturation");
  expect(by("aifm-skill-filtered-out-notice")).toHaveTextContent("facturation");
  hit("effacer-le-filtre");
  expect(query().has("skillSearch")).toBe(false);
  expect(by(card(entry.id))).toBeVisible();
  const toggle = within(by(card(entry.id))).getByTestId("studio-btn-masquer-les-consignes");
  expect(toggle).toHaveAttribute("aria-expanded", "true");
  fireEvent.click(toggle);
  expect(toggle).toHaveAttribute("aria-expanded", "false");
  expect(window.location.pathname).toBe("/skills");
  edit("xyz");
  expect(by("aifm-skills-search-empty")).toBeVisible();
  hit("effacer-le-filtre-2");
  expect(by(card(other.id))).toBeVisible();
  expect(by("studio-input-item-l1057")).toHaveValue("");
});
it("SY04 [207] ouvrir la seconde compétence dans le chat transmet uniquement son identifiant et publie le changement de route", async () => {
  const t = mount();
  const dispatch = vi.fn();
  window.addEventListener("popstate", dispatch, { once: true });
  const use = await find("aifm-skill-use-chat-" + other.id);
  expect(use).toHaveAccessibleDescription(other.name);
  fireEvent.click(use);
  expect(t.useInChat).toHaveBeenLastCalledWith(other.id);
  expect(dispatch).toHaveBeenCalledOnce();
  expect(query().get("skill")).toBe(other.id);
  expect(window.location.pathname).toBe("/chat");
});
it("SY05 [199] la défaillance du rafraîchissement doit conserver la dernière copie et afficher l’échec", async () => {
  const t = mount("/skills", catalog, () => response({}, 503));
  await find(card(entry.id));
  refresh();
  await find("studio-alert-item-l1104");
  expect(by(card(entry.id))).toBeVisible();
  expect(t.api).toHaveBeenCalledTimes(2);
  expect(by("aifm-skills-refresh")).toBeEnabled();
});
it("SY06 [201 208] le retour local via popstate doit également refermer la fiche hors du chemin cible", async () => {
  mount("/skills/" + entry.id + "?skillSearch=jour");
  await find("aifm-skill-preview-" + entry.id);
  history.replaceState(null, "", "/skills?skillSearch=mensuelle");
  act(() => {
    window.dispatchEvent(new PopStateEvent("popstate"));
  });
  expect(by("studio-input-item-l1057")).toHaveValue("mensuelle");
  expect(screen.queryByTestId("aifm-skill-filtered-out-notice")).toBeNull();
  expect(by(card(other.id))).toBeVisible();
});
it("SY07 [199] le libellé d’actualisation doit suivre la langue anglaise", async () => {
  setActiveLocale("en");
  mount();
  await find(card(entry.id));
  expect(by("aifm-skills-refresh")).not.toHaveTextContent("Actualiser");
});

const meta = "unleash.studio.syncedSkillsMeta.v1";
it.each([
  {},
  [[22, {}], null, ["default", null]],
  [["default", { lastOutcome: "inconnu" }]],
  [
    ["ancien", { lastOutcome: "live" }],
    ["default", { lastOutcome: "live" }],
  ],
])(
  "SY08 [199] anciennes métadonnées partielles %j, seule une liste complète rétablit le reçu de lecture",
  async (data) => {
    sessionStorage.setItem(meta, JSON.stringify(data));
    mount("/skills", catalog);
    await find(card(entry.id));
    const saved = JSON.parse(present(sessionStorage.getItem(meta))) as [
      string,
      { lastOutcome: string },
    ][];
    expect(saved.find(([k]) => k === "default")?.[1].lastOutcome).toBe("live");
    expect(by("aifm-skills-sync-badge")).toHaveClass("badge-success");
    expect(by(card(other.id))).toBeVisible();
  },
);
it.each([
  ["pvc_cache_offline_fallback", "Cache PVC hors-ligne"],
  ["pvc_write_failed", "Échec d’enregistrement PVC"],
  ["pvc_cache", "Copie PVC locale"],
])("SY09 [199] état %s sans horodatage, puis synchronisation disponible", async (source, label) => {
  const t = mount("/skills", { ...catalog, source, checked_at: null });
  await find(card(entry.id));
  expect(by("aifm-skills-sync-badge")).toHaveTextContent(label);
  refresh();
  await waitFor(() => {
    expect(by("aifm-skills-sync-badge")).toHaveClass("badge-success");
  });
  expect(t.api).toHaveBeenCalledTimes(2);
});
it("SY10 [199 201 206 208] une copie sans consignes, mais partielle, signale la limite de la recherche", async () => {
  mount("/skills", {
    ...catalog,
    source: "pvc_cache",
    synced_at: "2026-03-10T09:00:00Z",
    skills: [{ ...entry, triggers: [], description: "", markdown: "" }],
    count: 1,
    truncated: true,
  });
  await find(card(entry.id));
  hit("masquer-les-consignes");
  expect(await screen.findByText(/Aucune consigne Markdown/)).toBeVisible();
  edit("absent");
  expect(by("aifm-skills-search-empty")).toHaveTextContent(/catalogue partiel/);
  hit("effacer-le-filtre-2");
  expect(by(card(entry.id))).toBeVisible();
});
it("SY11 [199] un rechargement en erreur laisse la copie datée consultable et le bouton disponible", async () => {
  mount("/skills", { ...catalog, synced_at: "2026-03-10T09:00:00Z" }, () =>
    Promise.reject(new Error("Interruption")),
  );
  await find(card(entry.id));
  refresh();
  await find("studio-alert-item-l1104");
  expect(by("aifm-skills-sync-badge")).toHaveTextContent(/échec/i);
  expect(by("aifm-skills-refresh")).toBeEnabled();
  expect(by(card(other.id))).toBeVisible();
});
it("SY12 [199] les retours rapprochés dans l’onglet masqué ne relisent pas le catalogue avant quinze secondes", async () => {
  const t = mount();
  await find(card(entry.id));
  const start = Date.now();
  const previous = Object.getOwnPropertyDescriptor(document, "visibilityState");
  const tick = vi.spyOn(Date, "now");
  try {
    const restored = () => {
      act(() => {
        window.dispatchEvent(new Event("focus"));
      });
    };
    tick.mockReturnValue(start + 1000);
    restored();
    expect(t.api).toHaveBeenCalledOnce();
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
    tick.mockReturnValue(start + 16000);
    restored();
    expect(t.api).toHaveBeenCalledOnce();
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
      await Promise.resolve();
    });
    expect(t.api).toHaveBeenCalledTimes(2);
    restored();
    expect(t.api).toHaveBeenCalledTimes(2);
  } finally {
    tick.mockRestore();
    if (previous) Object.defineProperty(document, "visibilityState", previous);
    else Reflect.deleteProperty(document, "visibilityState");
  }
});
it.each(["ok", "erreur"])(
  "SY13 [199] le retour sur l’onglet ne doit pas laisser la synchronisation manuelle bloquée après sa réponse %s",
  async (outcome) => {
    let finish!: () => void,
      n = 0;
    const t = mount("/skills", catalog, () =>
      ++n === 1
        ? new Promise<Response>((resolve, reject) => {
            finish = () => {
              if (outcome === "ok") resolve(response(catalog));
              else reject(new Error("Interrompu"));
            };
          })
        : response({ ...catalog, skills: [other], count: 1 }),
    );
    await find(card(entry.id));
    refresh();
    expect(by("aifm-skills-refresh")).toBeDisabled();
    const tick = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 16000);
    try {
      await act(async () => {
        window.dispatchEvent(new Event("focus"));
        await Promise.resolve();
      });
    } finally {
      tick.mockRestore();
    }
    expect(t.api.mock.calls.map((x) => x[1]?.method)).toEqual(["GET", "POST", "GET"]);
    expect(screen.queryByTestId(card(entry.id))).toBeNull();
    await act(async () => {
      await Promise.resolve();
      finish();
    });
    expect(by(card(other.id))).toBeVisible();
    expect(by("aifm-skills-refresh")).toBeEnabled();
  },
);
