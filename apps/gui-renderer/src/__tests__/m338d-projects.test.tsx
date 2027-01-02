// SPDX-License-Identifier: Apache-2.0
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { OverviewProjectControls } from "../spaces/OverviewProjectControls";
import { NavigationTargetContext, type NavigationTarget } from "../ipc/navigationTarget";
import type { GuiCommandInput, CommandReceipt } from "../ipc/types";
import { FixtureTransport, type FixtureConfig } from "../test/fixtureTransport";

const id = (n: number) => "63000000-0000-4000-8000-" + String(n).padStart(12, "0");
const A = {
  id: id(1),
  name: "Atelier",
  description: "Description initiale",
  revision: 4,
  weight: 3,
  primaryRootPath: "/demo",
  sources: [{ kind: "git", pathOrUri: "/demo", label: "Atelier", readOnly: true }],
  repositories: [{ repoId: id(15), rootPath: "/demo", defaultBranch: "trunk" }],
};
const B = { ...A, id: id(2), name: "Papeterie" };
const g = {
  goal_id: id(3),
  project_id: A.id,
  revision: 7,
  title: "Triage",
  state: "active",
  definition_ref: "ref-v7",
  completion_policy: "human",
};
const h = { ...g, goal_id: id(4), title: "Livraison", definition_ref: "ref-livraison" };
const query = (result: unknown) => ({ result, request_id: id(6) });
function receipt(c: GuiCommandInput): CommandReceipt {
  return {
    command_id: c.command_id,
    receipt_id: id(7),
    state: "completed",
    aggregate_id: c.aggregate_id,
    event_cursor: { stream_id: id(8), sequence: 9 },
    accepted_at: "2027-01-01T00:00:00Z",
    new_revision: 5,
    operation_id: null,
  };
}
function fail(code: string): never {
  throw Object.assign(new Error(code), { code });
}
function transport(f: FixtureConfig = {}) {
  return new FixtureTransport({
    stream: { cursor: { stream_id: id(8), sequence: 9 } },
    queries: { ListGoals: query([g]), ...f.queries },
    commands: {
      CreateProject: receipt,
      CreateGoal: receipt,
      ReviseProject: receipt,
      ReviseGoal: receipt,
      ...f.commands,
    },
  });
}
type Options = {
  target?: NavigationTarget;
  global?: boolean;
  active?: typeof A;
  attempt?: number;
  focused?: boolean;
};
const goal: NavigationTarget = { kind: "goal", projectId: A.id, nonce: 11 };
function mount(bus: FixtureTransport, initial: Options = {}) {
  const select = vi.fn(),
    refresh = vi.fn(),
    mutation = vi.fn();
  function panel(opts: Options) {
    const active = opts.active ?? A;
    const projects = [active, active.id === A.id ? B : A];
    const dir = {
      projectsRead: { state: "ready" as const, data: projects },
      projects,
      selectedProjectId: active.id,
      selectedProject: active,
      selectedProjectResolved: true,
      isGlobal: opts.global ?? false,
      selectedWorkspaceId: null,
      selectedWorkspaceRepoId: null,
      selectedWorktreeId: null,
      setSelectedProjectId: select,
    };
    return (
      <NavigationTargetContext.Provider value={opts.target ?? null}>
        <OverviewProjectControls
          transport={bus}
          projectsDir={dir}
          effectiveAttempt={opts.attempt ?? 0}
          isLoaded={true}
          focusRequest={opts.focused ? { target: "create_project", nonce: 3 } : null}
          refresh={refresh}
          onMutation={mutation}
        />
      </NavigationTargetContext.Provider>
    );
  }
  const v = render(panel(initial));
  return {
    select,
    refresh,
    mutation,
    show: (opts: Options) => {
      v.rerender(panel(opts));
    },
  };
}
const url = window.location.href;
afterEach(() => {
  history.replaceState(null, "", url);
});
const key = (id: string) => "overview-project-controls-" + id;
const el = (id: string) => screen.getByTestId(key(id));
const hit = (suffix: string) => fireEvent.click(el("btn-" + suffix));
const set = (name: string, value: string) => fireEvent.change(el(name), { target: { value } });
const type = (field: string, value: string) => set("input-item-" + field, value);
const open = () => hit("fermer-l-apercu");
const more = "charger-plus-d-objectifs";
const proj = "l886",
  title = "l932",
  name = "l1170",
  description = "l1181",
  weight = "l1192",
  def = "l1366",
  reason = "l1407";
const text = (field: string) => el("input-item-" + field);
const select = async (field: string, label: string) => {
  const user = userEvent.setup();
  await user.click(el("field-" + field + "-toggle"));
  await user.click(await screen.findByRole("option", { name: label }));
};
it("PR01 · Depuis le périmètre global, ouvrir puis fermer les deux formulaires sans effacer les brouillons", async () => {
  const bus = transport();
  const view = mount(bus, { global: true, focused: true });
  expect(text(proj)).toHaveFocus();
  type(proj, "Projet en attente");
  hit("fermer-la-creation-de-projet");
  expect(screen.queryByTestId(key("input-item-" + proj))).toBeNull();
  hit("fermer-la-creation-de-projet");
  expect(text(proj)).toHaveValue("Projet en attente");
  hit("fermer-la-creation-d-objecti");
  type(title, "But en attente");
  hit("fermer-la-creation-d-objecti");
  expect(screen.queryByTestId(key("input-item-" + title))).toBeNull();
  hit("fermer-la-creation-d-objecti");
  expect(text(title)).toHaveValue("But en attente");
  view.show({ global: true, target: { kind: "project", projectId: A.id, nonce: 2 } });
  fireEvent.click(await screen.findByRole("button", { name: /Papeterie/ }));
  expect(view.select).toHaveBeenCalledWith(B.id);
  expect(bus.commands("CreateGoal")).toHaveLength(0);
  expect(bus.commands("CreateProject")).toHaveLength(0);
});
it("PR02 · Créer un projet accentué une seule fois puis vérifier sa commande et son acquittement", async () => {
  const bus = transport();
  mount(bus);
  bus.hold("CreateProject");
  type(proj, "   ");
  expect(el("btn-creer-le-projet")).toBeDisabled();
  type(proj, "  Révision N°2  ");
  hit("creer-le-projet");
  fireEvent.submit(el("form-creation-de-projet"));
  expect(bus.commands("CreateProject")).toHaveLength(1);
  const req = bus.commands("CreateProject")[0]?.request;
  if (!req) throw new Error("Missing CreateProject request");
  expect(req).toMatchObject({
    project_id: req.aggregate_id,
    expected_revision: 0,
    payload: { name: "Révision N°2", weight: 1 },
  });
  expect(req.aggregate_id).not.toBe(A.id);
  await act(() => bus.release("CreateProject"));
  expect(text(proj)).toHaveValue("");
});
it("PR03 · Choisir un projet homologue puis créer un objectif uniquement sur la sélection confirmée", async () => {
  const bus = transport();
  const v = mount(bus);
  await select("projet-de-l-objectif", B.name);
  expect(v.select).toHaveBeenCalledWith(B.id);
  v.show({ active: B });
  type(title, "  Livrer à Noël  ");
  hit("creer-l-objectif");
  await waitFor(() => {
    expect(text(title)).toHaveValue("");
  });
  expect(bus.commands("CreateGoal")).toHaveLength(1);
  expect(bus.commands("CreateGoal")[0]?.request).toMatchObject({
    project_id: B.id,
    expected_revision: 0,
    payload: {
      title: "Livrer à Noël",
      definition_ref: "goal:Livrer à Noël",
      completion_policy: "human",
    },
  });
});
it("PR04 · Une réponse du bon agrégat mais d’une autre commande ne doit pas effacer le projet saisi", async () => {
  const bus = transport({
    commands: { CreateProject: (c) => ({ ...receipt(c), command_id: id(90) }) },
  });
  const view = mount(bus);
  type(proj, "À conserver");
  await act(async () => {
    await Promise.resolve();
    hit("creer-le-projet");
  });
  expect(bus.commands("CreateProject")).toHaveLength(1);
  expect([view.mutation.mock.calls.length, (text(proj) as HTMLInputElement).value]).toEqual([
    0,
    "À conserver",
  ]);
});
it("PR05 · Le bon numéro de commande ne valide pas un objectif si son reçu désigne un autre agrégat", async () => {
  const bus = transport({
    commands: { CreateGoal: (c) => ({ ...receipt(c), aggregate_id: id(91) }) },
  });
  const view = mount(bus);
  type(title, "Inspection");
  await act(async () => {
    await Promise.resolve();
    hit("creer-l-objectif");
  });
  expect(bus.commands("CreateGoal")).toHaveLength(1);
  expect([view.mutation.mock.calls.length, (text(title) as HTMLInputElement).value]).toEqual([
    0,
    "Inspection",
  ]);
});
it("PR06 · Après conflit, comparer la révision relue, conserver les sources puis adopter le projet distant", async () => {
  const bus = transport({ commands: { ReviseProject: () => fail("RevisionConflict") } });
  const view = mount(bus);
  await screen.findByText("Triage");
  open();
  type(name, "  Essai local  ");
  type(description, "  Terrain  ");
  for (const n of ["-1", "1.5", "0", "11", ""]) {
    type(weight, n);
    expect(el("btn-enregistrer-projet")).toBeDisabled();
  }
  type(weight, "10");
  hit("enregistrer-projet");
  const compare = await screen.findByTestId("revise-conflict-compare");
  expect(bus.commands("ReviseProject")[0]?.request).toMatchObject({
    project_id: A.id,
    aggregate_id: A.id,
    expected_revision: 4,
    payload: {
      name: "Essai local",
      description: "Terrain",
      weight: 10,
      primary_root_path: "/demo",
      sources: [{ path_or_uri: "/demo", read_only: true, label: "Atelier", kind: "git" }],
      repositories: [{ repo_id: id(15), root_path: "/demo", default_branch: "trunk" }],
    },
  });
  const n = view.refresh.mock.calls.length;
  hit("comparer-a-la-revision-relue");
  expect(view.refresh).toHaveBeenCalledTimes(n + 1);
  view.show({
    active: { ...A, name: "Révision terrain", description: "Distant", weight: 9, revision: 5 },
  });
  expect(compare).toHaveTextContent("Révision terrain");
  expect(compare).toHaveTextContent("Essai local");
  hit("adopter-la-revision-serveur");
  expect(text(name)).toHaveValue("Révision terrain");
  expect(text(description)).toHaveValue("Distant");
  expect((text(weight) as HTMLInputElement).value).toBe("9");
  expect(screen.queryByTestId("revise-conflict-compare")).toBeNull();
  type(description, "Autre");
  hit("abandonner-les-modifications");
  expect(text(description)).toHaveValue("Distant");
  expect(bus.commands("ReviseProject")).toHaveLength(1);
});
it("PR07 · Comparer la révision d’objectif, adopter la référence et préserver le motif du second objectif", async () => {
  let server = g;
  const bus = transport({
    queries: { ListGoals: () => query([server, h]) },
    commands: { ReviseGoal: () => fail("RevisionConflict") },
  });
  const view = mount(bus);
  await screen.findByText("Triage");
  open();
  const summary = el("disclosure-reference-technique-de-l-obj");
  fireEvent.click(summary);
  expect(summary.closest("details")).toHaveAttribute("open");
  type(def, "  ref-locale  ");
  set("select-item-l1381", "mechanical");
  type(reason, "  Vérification requise  ");
  hit("enregistrer-l-objectif");
  await screen.findByTestId("revise-conflict-compare");
  expect(bus.commands("ReviseGoal")[0]?.request).toMatchObject({
    project_id: A.id,
    aggregate_id: g.goal_id,
    expected_revision: 7,
    payload: {
      definition_ref: "ref-locale",
      completion_policy: "mechanical",
      reason: "Vérification requise",
    },
  });
  const n = view.refresh.mock.calls.length;
  hit("comparer-a-la-revision-relue-2");
  expect(view.refresh).toHaveBeenCalledTimes(n + 1);
  server = { ...g, revision: 8, definition_ref: "ref-revue", completion_policy: "owner_agent" };
  view.show({ attempt: 1 });
  await waitFor(() => {
    expect(screen.getByTestId("revise-conflict-compare")).toHaveTextContent("ref-revue");
  });
  hit("adopter-la-revision-serveur-2");
  expect(text(def)).toHaveValue("ref-revue");
  expect(el("select-item-l1381")).toHaveValue("owner_agent");
  await select("objectif-selectionne", h.title);
  expect(text(def)).toHaveValue("ref-livraison");
  expect(text(reason)).not.toHaveValue("  Vérification requise  ");
  type(reason, "Raison simple");
  await select("objectif-selectionne", g.title);
  expect(text(reason)).toHaveValue("  Vérification requise  ");
  expect(bus.commands("ReviseGoal")).toHaveLength(1);
});
it("PR08 · Restreindre les objectifs actifs, changer le périmètre et ouvrir la seconde page du bon projet", async () => {
  const bus = transport({
    queries: {
      ListGoals: (r) =>
        query(
          r.payload.opaque_cursor
            ? { items: [{ ...h, project_id: B.id }], next_cursor: null }
            : { items: [g], next_cursor: "suite" },
        ),
    },
  });
  const view = mount(bus, { target: { kind: "goal", projectId: null, nonce: 17 } });
  const active = el("toggle-objectifs-actifs-uniquement"),
    all = el("toggle-tous-les-projets");
  expect(all).toBeChecked();
  fireEvent.click(active);
  await waitFor(() => {
    expect(bus.queries("ListGoals").at(-1)?.request).toMatchObject({
      project_id: null,
      payload: { state: "active" },
    });
  });
  fireEvent.click(all);
  await waitFor(() => {
    expect(bus.queries("ListGoals").at(-1)?.request).toMatchObject({
      project_id: A.id,
      payload: { state: "active" },
    });
  });
  fireEvent.click(all);
  await screen.findByTestId(key("btn-" + more));
  hit(more);
  const second = await screen.findByRole("button", { name: /Livraison/ });
  expect(bus.queries("ListGoals").at(-1)?.request).toMatchObject({
    project_id: null,
    payload: { state: "active", opaque_cursor: "suite" },
  });
  expect(second).toHaveTextContent(B.name);
  fireEvent.click(second);
  expect(view.select).toHaveBeenCalledWith(B.id);
  expect(text(def)).toHaveValue("ref-livraison");
  expect(new URL(location.href).searchParams.get("goal")).toEqual(h.goal_id);
  expect(screen.queryByTestId(key("btn-" + more))).toBeNull();
});
it("PR09 · Les deux reprises d’une lecture échouée reviennent à un catalogue cohérent", async () => {
  let ok = false;
  const bus = transport({
    queries: { ListGoals: () => (ok ? query([g]) : fail("TemporarilyUnavailable")) },
  });
  const v = mount(bus, { target: goal });
  await screen.findByTestId(key("btn-retry"));
  expect(screen.queryByTestId(key("view-aucun-objectif"))).toBeNull();
  hit("retry");
  hit("retry-2");
  expect(v.refresh).toHaveBeenCalledTimes(2);
  ok = true;
  v.show({ target: goal, attempt: 1 });
  expect(await screen.findByRole("button", { name: /Triage/ })).toBeEnabled();
  expect(screen.queryByTestId(key("btn-retry-2"))).toBeNull();
});
for (const [code, kind, suffix] of [
  ["PR10", "error", ""],
  ["PR11", "missing", "-3"],
  ["PR12", "other", "-2"],
] as const) {
  it(
    code +
      " · Une cible directe " +
      kind +
      " requiert un choix explicite avant de revenir au premier objectif",
    async () => {
      history.replaceState(null, "", "/overview?revise=1&goal=" + h.goal_id);
      const bus = transport({
        queries: {
          GetGoal: () =>
            kind === "other"
              ? query({ ...h, project_id: B.id })
              : fail(kind === "missing" ? "NotFound" : "TemporarilyUnavailable"),
        },
      });
      mount(bus);
      const action = "btn-selectionner-un-objectif-dis" + suffix;
      await screen.findByTestId(key(action));
      expect(screen.queryByTestId(key("btn-enregistrer-l-objectif"))).toBeNull();
      expect(bus.queries("GetGoal")[0]?.request).toMatchObject({
        project_id: A.id,
        payload: { goal_id: h.goal_id },
      });
      fireEvent.click(el(action));
      expect(text(def)).toHaveValue("ref-v7");
      expect(new URL(location.href).searchParams.get("goal")).toBeNull();
      expect(bus.commands("ReviseGoal")).toHaveLength(0);
    },
  );
}
for (const [code, kind, suffix] of [
  ["PR13", "offline", ""],
  ["PR14", "NotFound", "-2"],
] as const) {
  it(code + " · Réessayer GetGoal après " + kind + " conserve la cible explicite", async () => {
    history.replaceState(null, "", "/overview?revise=1&goal=" + h.goal_id);
    let count = 0;
    const bus = transport({ queries: { GetGoal: () => (++count === 1 ? fail(kind) : query(h)) } });
    mount(bus);
    const action = await screen.findByTestId(key("btn-reessayer-la-lecture" + suffix));
    fireEvent.click(action);
    await waitFor(() => {
      expect(text(def)).toHaveValue("ref-livraison");
    });
    expect(bus.queries("GetGoal").map((call) => call.request.payload.goal_id)).toEqual([
      h.goal_id,
      h.goal_id,
    ]);
  });
}
it("PR15 · Un échec tardif de pagination du projet A ne retire pas la page du projet B", async () => {
  let refuse!: (e: Error) => void;
  const delayed = new Promise<ReturnType<typeof query>>((_, reject) => {
    refuse = reject;
  });
  const bus = transport({
    queries: {
      ListGoals: (r) => {
        const isB = r.project_id === B.id;
        if (r.payload.opaque_cursor)
          return isB ? query({ items: [{ ...h, project_id: B.id }], next_cursor: null }) : delayed;
        return query({
          items: [{ ...g, project_id: r.project_id, title: isB ? "Triage B" : "Triage A" }],
          next_cursor: isB ? "page-B" : "page-A",
        });
      },
    },
  });
  const v = mount(bus, { target: goal });
  await screen.findByRole("button", { name: /Triage A/ });
  hit(more);
  v.show({ target: { ...goal, projectId: B.id, nonce: 12 }, active: B });
  await screen.findByRole("button", { name: /Triage B/ });
  hit(more);
  await screen.findByRole("button", { name: /Livraison/ });
  await act(async () => {
    await Promise.resolve();
    refuse(new Error("ancienne page"));
  });
  expect(
    bus
      .queries("ListGoals")
      .map((c) => c.request.payload.opaque_cursor)
      .filter(Boolean),
  ).toEqual(["page-A", "page-B"]);
  expect(screen.queryByRole("button", { name: /Livraison/ }) !== null).toBe(true);
});
it("PR16 · Une réponse GetGoal visant un voisin du même projet signale une incohérence récupérable", async () => {
  history.replaceState(null, "", "/overview?revise=1&goal=" + h.goal_id);
  const bus = transport({
    queries: { GetGoal: query({ ...h, goal_id: id(23), title: "Voisin" }) },
  });
  await act(async () => {
    await Promise.resolve();
    mount(bus);
  });
  expect(bus.queries("GetGoal")[0]?.request.payload.goal_id).toEqual(h.goal_id);
  expect(screen.queryByTestId(key("btn-enregistrer-l-objectif"))).toBeNull();
  const actions = [
    "btn-reessayer-la-lecture",
    "btn-reessayer-la-lecture-2",
    "btn-selectionner-un-objectif-dis",
    "btn-selectionner-un-objectif-dis-2",
    "btn-selectionner-un-objectif-dis-3",
  ];
  expect(actions.some((a) => screen.queryByTestId(key(a)) !== null)).toBe(true);
});
it("PR17 · Pagination dans le détail sans objectif sur la première page puis avec objectif sélectionné", async () => {
  const bus = transport({
    queries: {
      ListGoals: (r) =>
        query(
          r.payload.opaque_cursor === "page3"
            ? { items: [h] }
            : r.payload.opaque_cursor === "page2"
              ? { items: [g], next_cursor: "page3" }
              : { items: [], next_cursor: "page2" },
        ),
    },
  });
  mount(bus);
  await screen.findByText("Aucun objectif sur ce projet");
  open();
  fireEvent.click(await screen.findByTestId("project-detail-load-more-goals"));
  await waitFor(() => {
    expect(text(def)).toHaveValue(g.definition_ref);
  });
  fireEvent.click(screen.getByTestId("project-detail-load-more-goals"));
  await waitFor(() => {
    expect(screen.queryByTestId("project-detail-load-more-goals")).toBeNull();
  });
  await select("objectif-selectionne", h.title);
  expect(text(def)).toHaveValue(h.definition_ref);
  expect(bus.queries("ListGoals").map((c) => c.request.payload.opaque_cursor)).toEqual([
    undefined,
    "page2",
    "page3",
  ]);
});
it("PR18 · Un curseur qui se répète après la même page doit cesser de proposer une page illimitée", async () => {
  const bus = transport({
    queries: { ListGoals: query({ items: [g], next_cursor: "meme-page" }) },
  });
  mount(bus, { target: goal });
  await screen.findByRole("button", { name: /Triage/ });
  await act(async () => {
    await Promise.resolve();
    hit(more);
  });
  expect(bus.queries("ListGoals").at(-1)?.request.payload.opaque_cursor).toBe("meme-page");
  expect(screen.getAllByRole("button", { name: /Triage/ })).toHaveLength(1);
  const button = screen.queryByTestId(key("btn-" + more));
  expect(
    button === null || button.hasAttribute("disabled") || screen.queryByRole("alert") !== null,
  ).toBe(true);
});
