// SPDX-License-Identifier: Apache-2.0
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { OverviewSpace } from "../spaces/OverviewSpace";
import { OverviewResume } from "../spaces/OverviewResume";
import { RuntimeContext, useRuntimeContext } from "../ipc/runtimeContext";
import type { NavigationTarget } from "../ipc/navigationTarget";
import { ProjectContext } from "../ipc/projectContext";
import { FixtureTransport, type FixtureConfig } from "../test/fixtureTransport";
import { I18nProvider } from "../i18n";
const id = (n: number) => "72000000-0000-4000-8000-" + String(n).padStart(12, "0");
const A = id(1);
const projects = [{ project_id: A, name: "Atlas", revision: 2 }];
const q = (result: unknown) => ({ result, request_id: id(6) });
const blank = q({ items: [], next_cursor: null });
const activeProfile = {
  profile_id: id(7),
  profile_version: 1,
  profile_version_ref: id(7) + "@1",
  model: "gpt-6-luna",
  provider_kind: "openai",
  qualification: "qualified",
  subject_status: "active",
};
const overview = {
  projects_count: 1,
  active_goals_count: 2,
  active_missions_count: 4,
  active_runs_count: 6,
  active_slots: 1,
  configured_limit: 3,
  hard_max_limit: 10,
  pending_tasks: [],
};
const fresh = {
  draft_id: id(20),
  name: "Brouillon de terrain",
  revision: 4,
  template_version_id: "template.reconcile-csv@1",
  project_id: A,
  state: "draft",
};
const done = { ...fresh, draft_id: id(21), name: "Préparation appliquée", state: "applied" };
const conversation = {
  conversation_id: id(22),
  project_id: A,
  subject_kind: "project",
  subject_id: A,
  title: "Compte rendu",
  participants: [],
  state: "open",
  revision: 2,
  created_at_ms: 1798761600000,
  updated_at_ms: 1798761610000,
  last_message_preview: "Consulter le journal",
};
const query = (configuration: FixtureConfig = {}) =>
  new FixtureTransport({
    queries: {
      GetDaemonStatus: q({ mode: "ready", resync_state: "synced" }),
      GetOverview: q(overview),
      ListProjects: q(projects),
      ListProviderProfiles: q({ profiles: [], next_after_profile_id: null }),
      ListAlerts: blank,
      InspectRecovery: q({ items: [], blocked_runs: [] }),
      ListMissions: blank,
      ListRuns: blank,
      ListConversations: blank,
      ListGoals: blank,
      ListAgents: blank,
      ListGuidedTemplates: q([
        { template_id: "template.reconcile-csv", mode: "forbidden", version: 1, status: "ready" },
      ]),
      GetGuidedSetupDraft: (r) => q({ ...fresh, draft_id: r.payload.draft_id }),
      GetProject: q({ ...projects[0], sources: [], repositories: [] }),
      ...configuration.queries,
    },
  });
const original = location.href;
beforeEach(() => {
  history.replaceState(null, "", "/overview");
});
afterEach(() => {
  history.replaceState(null, "", original);
});
function down(): never {
  throw Object.assign(new Error("Service indisponible"), { code: "Busy" });
}
function mount(t: FixtureTransport, project: string | null = A, locale = "fr") {
  const nav = vi.fn<(space: string) => void>(),
    target = vi.fn<(target: NavigationTarget) => void>(),
    config = vi.fn(),
    refresh = vi.fn(),
    selected = vi.fn();
  const v = render(
    <I18nProvider initialLocale={locale}>
      <ProjectContext.Provider
        value={{ projectId: project, setProjectId: selected, workspace: null }}
      >
        <OverviewSpace
          transport={t}
          onNavigateSpace={nav}
          onOpenTarget={target}
          onConfigureModel={config}
          onRefresh={refresh}
        />
      </ProjectContext.Provider>
    </I18nProvider>,
  );
  return { nav, target, config, refresh, selected, unmount: v.unmount };
}
const el = (s: string) => screen.getByTestId("overview-" + s);
const hit = (s: string) => fireEvent.click(el("btn-" + s));
const alert = (s: string) => fireEvent.click(el("signals-" + s));
const url = (key: string) => new URL(location.href).searchParams.get(key);
const action = () => document.querySelectorAll(".overview-quickstart-step")[2];
async function settled(t: FixtureTransport) {
  await screen.findByTestId("overview-daemon-counters");
  await waitFor(() => {
    expect(t.queries("ListConversations").length).toBeGreaterThan(0);
  });
  await act(async () => {
    await Promise.resolve();
  });
}
it("OV01 · Sans projet ni profil les deux premières actions proposent un formulaire et un assistant distincts", async () => {
  const t = query({
    queries: { ListProjects: q([]), GetOverview: q({ ...overview, projects_count: 0 }) },
  });
  const h = mount(t, null);
  fireEvent.click(await screen.findByTestId("overview-btn-configurer-un-modele-ia"));
  expect(h.config).toHaveBeenCalledOnce();
  hit("step1-cta-create");
  expect(await screen.findByTestId("overview-project-controls-input-item-l886")).toHaveFocus();
  expect(t.commands("CreateProject")).toHaveLength(0);
});
it("OV02 · Le projet actif et la demande de création restent séparés de chacun des quatre compteurs", async () => {
  const t = query();
  const h = mount(t);
  await settled(t);
  hit("consulter-le-projet-actif");
  expect(h.target).toHaveBeenCalledWith(expect.objectContaining({ projectId: A, kind: "project" }));
  h.target.mockClear();
  hit("creer-un-autre-projet");
  expect(await screen.findByTestId("overview-project-controls-input-item-l886")).toHaveFocus();
  const counters = screen.getAllByTestId("overview-btn-voir-p0-p1");
  expect(counters).toHaveLength(4);
  for (const btn of counters) fireEvent.click(btn);
  expect(h.target.mock.calls.map((c) => [c[0].kind, c[0].projectId, c[0].filter])).toEqual([
    ["project", null, undefined],
    ["goal", null, "active"],
    ["mission", null, "active"],
    ["run", null, "active"],
  ]);
});
for (const [code, configured] of [
  ["OV03", false],
  ["OV04", true],
] as const) {
  it(
    code +
      " · Les raccourcis du tableau de bord respectent l’état initial du projet et le retour navigateur",
    async () => {
      history.replaceState(null, "", "/overview?activitySection=journal");
      const t = query({
        queries: {
          ListProviderProfiles: q({
            profiles: configured ? [activeProfile] : [],
            next_after_profile_id: null,
          }),
        },
      });
      const h = mount(t);
      const suffix = configured ? "-2" : "";
      await screen.findByTestId("overview-btn-terminal" + suffix);
      await screen.findByTestId("overview-daemon-counters");
      await waitFor(() => {
        expect(t.queries("ListProviderProfiles").length).toBeGreaterThanOrEqual(2);
      });
      hit("chat" + suffix);
      hit("choisir-un-espace-git" + suffix);
      hit("terminal" + suffix);
      expect(h.nav.mock.calls.map((c) => c[0])).toEqual(["chat", "workspaces", "activity"]);
      expect(url("activitySection")).toBeNull();
      const toggle = "fermer-la-preparation" + suffix;
      hit(toggle);
      await screen.findByTestId("q20-guide-heading");
      expect(url("guidedSetup")).toBe("1");
      const opened = location.href;
      hit(toggle);
      expect(url("guidedSetup")).toBeNull();
      act(() => {
        history.replaceState(null, "", opened);
        window.dispatchEvent(new PopStateEvent("popstate"));
      });
      await screen.findByTestId("q20-guide-heading");
      expect(el("btn-" + toggle)).toHaveAttribute("aria-expanded", "true");
    },
  );
}
it("OV05 · Le bouton de reprise des compteurs n’annonce pas une donnée inexistante puis restaure l’état nominal", async () => {
  let offline = true;
  const t = query({ queries: { GetOverview: () => (offline ? down() : q(overview)) } });
  const h = mount(t);
  await screen.findByTestId("overview-btn-retry");
  offline = false;
  hit("retry");
  expect(await screen.findByTestId("overview-daemon-counters")).toHaveTextContent("6");
  expect(h.refresh).toHaveBeenCalledOnce();
  hit("actualiser-la-vue");
  await waitFor(() => {
    expect(t.queries("GetOverview")).toHaveLength(3);
  });
  expect(h.refresh).toHaveBeenCalledTimes(2);
});
it("OV06 · Récupérer une erreur de chargement des profils relit les deux portées", async () => {
  let offline = true;
  const t = query({
    queries: {
      ListProviderProfiles: (r) =>
        offline && r.project_id === A ? down() : q({ profiles: [], next_after_profile_id: null }),
    },
  });
  mount(t);
  await screen.findByTestId("overview-btn-reessayer-la-verification");
  const before = t.queries("ListProviderProfiles").length;
  offline = false;
  hit("reessayer-la-verification");
  await screen.findByTestId("overview-btn-configurer-un-modele-ia");
  expect(t.queries("ListProviderProfiles").length).toBeGreaterThanOrEqual(before + 2);
  expect(screen.queryByTestId("overview-btn-reessayer-la-verification")).toBeNull();
});
it("OV07 · Le résumé réel de conversation avec aperçu doit valider la première action", async () => {
  const t = query({ queries: { ListConversations: q({ items: [conversation] }) } });
  mount(t);
  await settled(t);
  expect(action()).toHaveAttribute("data-done", "true");
});
for (const [code, extra, expected] of [
  ["OV08", {}, "false"],
  ["OV09", { message_count: 1 }, "true"],
  ["OV10", { messages_count: 0 }, "false"],
  ["OV11", { turn_count: 1 }, "true"],
  ["OV12", { turns_count: 1 }, "true"],
  ["OV13", { messages: [{ body: "Bonjour" }] }, "true"],
  ["OV14", { last_message_at_ms: 1798761610000 }, "true"],
] as const) {
  it(
    code +
      " · Première action sur projection de conversation à champ " +
      (Object.keys(extra)[0] ?? "last_message_preview vide"),
    async () => {
      const t = query({
        queries: {
          ListConversations: q({
            items: [{ ...conversation, last_message_preview: "", ...extra }],
          }),
        },
      });
      mount(t);
      await settled(t);
      expect(action()).toHaveAttribute("data-done", expected);
    },
  );
}
it("OV15 · La première exécution accomplie en page deux doit compter dans la progression", async () => {
  const t = query({
    queries: {
      ListRuns: (r) =>
        r.payload.opaque_cursor
          ? q({ items: [{ run_id: id(59), state: "succeeded" }] })
          : q({ items: [{ run_id: id(58), state: "running" }], next_cursor: "suite" }),
    },
  });
  mount(t);
  await settled(t);
  expect(action()).toHaveAttribute("data-done", "true");
});
it("OV16 · Les alertes passent à la page suivante puis reviennent à la première et l’historique repart de zéro", async () => {
  const t = query({
    queries: {
      ListAlerts: (r) => {
        if (!r.payload.state)
          return q({
            items: [
              {
                alert_id: id(67),
                message: "Corrigé",
                state: "resolved",
                resolved_at_ms: 1798761600000,
              },
            ],
          });
        if (r.payload.opaque_cursor)
          return q({
            items: [
              { alert_id: id(69), message: "Ligne suivante", state: "active", severity: "error" },
            ],
          });
        return q({
          items: [
            { alert_id: id(68), message: "Première ligne", state: "active", severity: "warning" },
          ],
          next_cursor: "suivante",
        });
      },
    },
  });
  mount(t);
  await screen.findByText("Première ligne");
  alert("btn-alertes-suivantes");
  await screen.findByText("Ligne suivante");
  expect(t.queries("ListAlerts").at(-1)?.request.payload).toEqual({
    state: "active",
    opaque_cursor: "suivante",
  });
  alert("btn-alertes-precedentes");
  await screen.findByText("Première ligne");
  expect(t.queries("ListAlerts").at(-1)?.request.payload).toEqual({ state: "active" });
  alert("toggle-item-l315");
  await screen.findByText("Corrigé");
  expect(t.queries("ListAlerts").at(-1)?.request.payload).toEqual({});
  expect(screen.queryByTestId("overview-signals-btn-alertes-precedentes")).toBeNull();
});
it("OV17 · Les références de reprise gardent les identifiants bloqués et la bonne destination", async () => {
  const t = query({
    queries: {
      InspectRecovery: q({
        blocked_runs: [id(91)],
        items: [
          {
            action_id: id(92),
            project_id: A,
            state: "outcome_unknown",
            reason: "En attente du rapport",
          },
        ],
      }),
    },
  });
  const h = mount(t);
  await screen.findByTestId("overview-blocked-runs-alert");
  const details = el("signals-disclosure-technical-details-3");
  fireEvent.click(details);
  expect(details.closest("details")).toHaveTextContent(id(91));
  expect(details.closest("details")).toHaveTextContent(id(92));
  alert("btn-resoudre-dans-activite");
  expect(h.target).toHaveBeenCalledWith(expect.objectContaining({ kind: "event", projectId: A }));
  expect(url("activitySection")).toBe("journal");
});
it("OV18 · Les préparations en cours et déjà appliquées rouvrent leur propre révision", async () => {
  const t = query({
    queries: { GetOverview: q({ ...overview, guided_setup_drafts: [fresh, done] }) },
  });
  mount(t);
  await screen.findByTestId("overview-signals-btn-reprendre");
  const details = el("signals-disclosure-technical-details-2");
  fireEvent.click(details);
  expect(details.closest("details")).toHaveTextContent(fresh.template_version_id);
  alert("btn-reprendre");
  await waitFor(() => {
    expect(url("guidedDraft")).toBe(fresh.draft_id);
  });
  const applied = el("signals-disclosure-configurations-appliquees");
  fireEvent.click(applied);
  expect(applied.closest("details")).toHaveTextContent(done.name);
  alert("btn-consulter");
  await waitFor(() => {
    expect(url("guidedDraft")).toBe(done.draft_id);
  });
  expect(t.commands("ApplyGuidedSetup")).toHaveLength(0);
});
it("OV19 · Le blocage de service peut être relu après échec de deux sources", async () => {
  let offline = true;
  const t = query({
    queries: {
      ListAlerts: () => (offline ? down() : blank),
      InspectRecovery: () => (offline ? down() : q({ blocked_runs: [], items: [] })),
    },
  });
  const h = mount(t);
  const alerts = await screen.findByTestId("overview-signals-query-item-l348-retry");
  fireEvent.click(alerts);
  await waitFor(() => {
    expect(t.queries("ListAlerts")).toHaveLength(2);
  });
  const recovery = await screen.findByTestId("overview-signals-query-item-l216-retry");
  offline = false;
  fireEvent.click(recovery);
  await waitFor(() => {
    expect(t.queries("InspectRecovery")).toHaveLength(3);
  });
  expect(h.refresh).toHaveBeenCalledTimes(2);
  expect(screen.queryByTestId("overview-signals-query-item-l348-retry")).toBeNull();
});
it("OV20 · Une mission et une exécution active de la seconde page ouvrent les deux cibles exactes", async () => {
  const t = query({
    queries: {
      ListMissions: q({
        items: [
          { mission_id: id(71), project_id: A, state: "active", title: "Clôture", revision: 4 },
        ],
      }),
      ListRuns: (r) =>
        r.payload.opaque_cursor
          ? q({
              items: [
                {
                  run_id: id(72),
                  workflow_id: "wf.facture",
                  state: "paused",
                  updated_at: "2027-01-01T10:00:00Z",
                },
              ],
            })
          : q({ items: [{ run_id: id(70), state: "succeeded" }], next_cursor: "suite" }),
    },
  });
  const target = vi.fn<(target: NavigationTarget) => void>();
  render(
    <OverviewResume
      transport={t}
      enabled
      attempt={1}
      projectName="Atlas"
      projectId={A}
      onOpenTarget={target}
    />,
  );
  fireEvent.click(await screen.findByTestId("overview-resume-btn-item-l287"));
  fireEvent.click(el("resume-btn-item-l323"));
  expect(target.mock.calls.map((c) => [c[0].kind, c[0].projectId, c[0].id])).toEqual([
    ["run", A, id(72)],
    ["mission", A, id(71)],
  ]);
  expect(t.queries("ListRuns")[1]?.request.payload.opaque_cursor).toBe("suite");
});
it("OV21 · Au-delà des dix pages la recherche reste partielle et le bouton vise les exécutions actives", async () => {
  let total = 0;
  const t = query({
    queries: {
      ListRuns: () =>
        q({
          items: [{ run_id: id(++total), state: "succeeded" }],
          next_cursor: "p" + String(total),
        }),
    },
  });
  const target = vi.fn<(target: NavigationTarget) => void>();
  render(
    <OverviewResume
      transport={t}
      enabled
      attempt={1}
      projectName="Atlas"
      projectId={A}
      onOpenTarget={target}
    />,
  );
  fireEvent.click(await screen.findByTestId("overview-resume-btn-parcourir-les-executions"));
  expect(target).toHaveBeenCalledWith(
    expect.objectContaining({ kind: "run", projectId: A, filter: "active" }),
  );
  expect(total).toBe(10);
});
it("OV22 · Après une erreur de reprise des exécutions, la nouvelle lecture récupère une cible exploitable", async () => {
  let offline = true;
  const t = query({
    queries: {
      ListRuns: () =>
        offline
          ? down()
          : q({
              items: [{ run_id: id(99), workflow_id: "wf.tri", state: "running", revision: 11 }],
            }),
    },
  });
  const target = vi.fn<(target: NavigationTarget) => void>();
  render(
    <OverviewResume
      transport={t}
      enabled
      attempt={1}
      projectName="Atlas"
      projectId={A}
      onOpenTarget={target}
    />,
  );
  const reload = await screen.findByTestId("overview-resume-btn-retry");
  offline = false;
  fireEvent.click(reload);
  fireEvent.click(await screen.findByTestId("overview-resume-btn-item-l287"));
  expect(target).toHaveBeenCalledWith(
    expect.objectContaining({ kind: "run", id: id(99), projectId: A }),
  );
  expect(t.queries("ListRuns")).toHaveLength(2);
});
it("OV23 · Les états d’alerte sont présentés dans la langue active lors d’une lecture anglaise", async () => {
  const t = query({
    queries: {
      ListAlerts: q({
        items: [
          {
            alert_id: id(31),
            severity: "blocking",
            blocking: true,
            state: "active",
            message: "Review running jobs",
          },
        ],
      }),
    },
  });
  mount(t, A, "en");
  const message = await screen.findByText("Review running jobs");
  expect(message.closest("li")?.textContent.includes("Bloquant")).toBe(false);
});
it("OV24 · Après panne de service les détails deviennent lisibles sans laisser de commande de relance obsolète", async () => {
  let offline = true;
  const t = query({
    queries: {
      GetDaemonStatus: () => (offline ? down() : q({ mode: "ready", resync_state: "synced" })),
    },
  });
  mount(t);
  const retry = await screen.findByTestId("overview-signals-query-item-l493-retry");
  offline = false;
  fireEvent.click(retry);
  const summary = await screen.findByTestId(
    "overview-signals-disclosure-details-techniques-du-servic",
  );
  fireEvent.click(summary);
  expect(summary.closest("details")).toHaveAttribute("open");
  expect(screen.queryByTestId("overview-signals-query-item-l493-retry")).toBeNull();
  expect(t.queries("GetDaemonStatus")).toHaveLength(2);
});
it("OV25 · Revérifier les modèles en local puis distinguer le relais géré sans formulaire personnel", async () => {
  let offline = true;
  const t = query({
    queries: {
      GetOverview: q({ ...overview, projects_count: 0 }),
      ListProjects: q([]),
      ListProviderProfiles: () =>
        offline ? down() : q({ profiles: [activeProfile], next_after_profile_id: null }),
    },
  });
  function Relay() {
    const runtime = useRuntimeContext();
    return (
      <RuntimeContext.Provider value={{ ...runtime, hasAifmConfigured: true }}>
        <OverviewSpace transport={t} onNavigateSpace={vi.fn()} />
      </RuntimeContext.Provider>
    );
  }
  const single = mount(t, null);
  await screen.findByTestId("overview-btn-reverifier-les-modeles");
  offline = false;
  hit("reverifier-les-modeles");
  await waitFor(() => {
    expect(t.queries("ListProviderProfiles").length).toBeGreaterThanOrEqual(2);
  });
  await waitFor(() => {
    expect(screen.queryByTestId("overview-btn-reverifier-les-modeles")).toBeNull();
  });
  single.unmount();
  render(<Relay />);
  await screen.findByTestId("overview-badge-gouverne-par-l-entreprise");
  expect(screen.queryByTestId("overview-btn-configurer-un-modele-ia")).toBeNull();
});
it("OV26 · Une exécution réussie dès la première page suffit à la progression, sans nouveau message", async () => {
  const t = query({
    queries: { ListRuns: q({ items: [{ run_id: id(87), state: "succeeded" }] }) },
  });
  mount(t);
  await settled(t);
  expect(action()).toHaveAttribute("data-done", "true");
});
it("OV27 · Le branchement de reprise ne suit pas indéfiniment un curseur de page identique", async () => {
  const t = query({
    queries: {
      ListRuns: q({ items: [{ run_id: id(88), state: "succeeded" }], next_cursor: "identique" }),
    },
  });
  const target = vi.fn<(target: NavigationTarget) => void>();
  render(
    <OverviewResume
      transport={t}
      enabled
      attempt={0}
      projectName="Atlas"
      projectId={A}
      onOpenTarget={target}
    />,
  );
  await screen.findByTestId("overview-resume-btn-parcourir-les-executions");
  const repeated = t
    .queries("ListRuns")
    .filter((c) => c.request.payload.opaque_cursor === "identique").length;
  expect(repeated).toBe(1);
});
it("OV28 · Quand les deux catalogues sont cohérents le tableau conserve les valeurs précédentes durant une panne passagère", async () => {
  let offline = false;
  const t = query({ queries: { GetOverview: () => (offline ? down() : q(overview)) } });
  mount(t);
  await settled(t);
  expect(el("daemon-counters")).toHaveTextContent("6");
  offline = true;
  hit("actualiser-la-vue");
  await screen.findByTestId("overview-btn-retry");
  expect(el("daemon-counters")).toHaveTextContent("6");
  expect(el("alert-derniers-compteurs-lus-perim")).toBeInTheDocument();
  offline = false;
  hit("retry");
  await waitFor(() => {
    expect(screen.queryByTestId("overview-alert-derniers-compteurs-lus-perim")).toBeNull();
  });
});
