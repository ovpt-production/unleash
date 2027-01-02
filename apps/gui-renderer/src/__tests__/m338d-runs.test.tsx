// SPDX-License-Identifier: Apache-2.0
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { GuiCommandInput, CommandReceipt } from "../ipc/types";
import { WorkflowRunPanel } from "../components/WorkflowRunPanel";
import { NavigationTargetContext, type NavigationTarget } from "../ipc/navigationTarget";
import { ProjectContext } from "../ipc/projectContext";
import { FixtureTransport, type FixtureConfig } from "../test/fixtureTransport";
const id = (n: number) => "67000000-0000-4000-8000-" + String(n).padStart(12, "0");
const A = id(1),
  B = id(2),
  rA = id(3),
  rB = id(4),
  vA = id(5),
  vB = id(6);
const projects = [
  { project_id: A, name: "Papeterie" },
  { project_id: B, name: "Écritures été" },
];
const first = { run_id: rA, workflow_version_id: vA, state: "succeeded" };
const second = { run_id: rB, workflow_version_id: vB, state: "running" };
const all: NavigationTarget = { kind: "run", projectId: null, nonce: 11 };
const q = (result: unknown) => ({ result, request_id: id(7) });
const list = (
  project_id: string | null,
  items: (typeof first)[],
  next_cursor: string | null = null,
) => q({ project_id, items, next_cursor, coverage: { status: "complete" } });
function run(project_id: string, run_id: string, state = "running") {
  return {
    project_id,
    run_id,
    state,
    revision: 2,
    mission_id: id(19),
    purpose: "operational",
    workflow_version_id: project_id === B ? vB : vA,
    definition_hash: "sha256:" + "a".repeat(64),
    effective_bundle_hash: "sha256:" + "b".repeat(64),
    plan: { workflow_version_id: project_id === B ? vB : vA, steps: ["Comparer"] },
  };
}
function fail(): never {
  throw Object.assign(new Error("Indisponibilité brève"), { code: "Busy" });
}
function setup(overrides: FixtureConfig = {}) {
  return new FixtureTransport({
    queries: {
      ListProjects: q({ items: projects }),
      ListMissions: q({ items: [] }),
      ListRuns: (r) => list(r.project_id, r.project_id === B ? [second] : [first]),
      ListWorkflows: (r) =>
        q({
          items: [
            r.project_id === B
              ? { workflow_id: "workflow.revision", workflow_version_id: vB, version: 4 }
              : { workflow_id: "workflow.pieces", workflow_version_id: vA, version: 1 },
          ],
        }),
      GetWorkflowVersion: q({}),
      GetRun: (r) => q(run(String(r.project_id), String(r.payload.run_id))),
      ...overrides.queries,
    },
    commands: overrides.commands ?? {},
  });
}
function panel(bus: FixtureTransport, nav: NavigationTarget | null = null, local = false) {
  const describe = vi.fn(),
    create = vi.fn(),
    select = vi.fn();
  const context = (
    <NavigationTargetContext.Provider value={nav}>
      <WorkflowRunPanel transport={bus} onCreateWorkflow={create} onPublishWorkflow={describe} />
    </NavigationTargetContext.Provider>
  );
  const handle = render(
    local ? (
      context
    ) : (
      <ProjectContext.Provider value={{ projectId: A, workspace: null, setProjectId: select }}>
        {context}
      </ProjectContext.Provider>
    ),
  );
  return { describe, create, select, handle };
}
const original = location.href;
beforeEach(() => {
  history.replaceState(null, "", "/workflows?tab=runs");
});
afterEach(() => {
  history.replaceState(null, "", original);
});
const key = (suffix: string) => "workflow-run-" + suffix;
const el = (suffix: string) => screen.getByTestId(key(suffix));
const hit = (suffix: string) => fireEvent.click(el("btn-" + suffix));
const allOpen = () => screen.queryAllByTestId(key("btn-ouvrir-2"));
const filter = "input-item-l1867",
  active = "toggle-executions-non-terminees";
const url = (key: string) => new URL(location.href).searchParams.get(key);
it("RU01 · Limiter la liste multi-projet après filtre par nom accentué ouvre le détail et le bon projet", async () => {
  const bus = setup();
  const { select } = panel(bus, all);
  await waitFor(() => {
    expect(allOpen()).toHaveLength(2);
  });
  fireEvent.change(el(filter), { target: { value: "  ECRITURES ETE  " } });
  expect(allOpen()).toHaveLength(1);
  const summary = el("disclosure-item-l1928");
  fireEvent.click(summary);
  expect(summary.closest("details")).toHaveTextContent(rB);
  expect(summary.closest("details")).toHaveTextContent(vB);
  expect(summary.closest("details")).toHaveTextContent("Écritures été");
  hit("ouvrir-2");
  await screen.findByTestId(key("state"));
  expect(bus.queries("GetRun").at(-1)?.request).toMatchObject({
    project_id: B,
    payload: { run_id: rB },
  });
  expect(url("runProject")).toBe(B);
  expect(url("run")).toBe(rB);
  hit("limiter-au-projet-actif");
  await screen.findByTestId(key("btn-ouvrir"));
  expect(screen.queryByTestId(key("scope-banner"))).toBeNull();
  expect(bus.queries("ListRuns").at(-1)?.request.project_id).toBe(A);
  expect(select).not.toHaveBeenCalled();
  expect(url("runProject")).toBeNull();
});
it("RU02 · Le filtre actif bascule entre les deux projets et les exécutions non terminées", async () => {
  const bus = setup();
  panel(bus, { ...all, filter: "active" });
  await screen.findByTestId(key("btn-ouvrir-2"));
  expect(allOpen()).toHaveLength(1);
  expect(el("badge-item-l1948")).toHaveTextContent("Écritures été");
  fireEvent.click(el(active + "-2"));
  expect(allOpen()).toHaveLength(2);
  fireEvent.change(el(filter), { target: { value: rA } });
  expect(allOpen()).toHaveLength(1);
  expect(el("badge-item-l1948")).toHaveTextContent("Papeterie");
  expect(bus.queries("GetRun")).toHaveLength(0);
});
it("RU03 · Afficher toutes les exécutions après une recherche sans résultat doit restaurer les lignes", async () => {
  const bus = setup();
  panel(bus, { ...all, filter: "active" });
  await screen.findByTestId(key("btn-ouvrir-2"));
  fireEvent.change(el(filter), { target: { value: "critère absent" } });
  expect(allOpen()).toHaveLength(0);
  hit("afficher-toutes-les-executio-2");
  expect(allOpen()).toHaveLength(2);
});
it("RU04 · Une recherche multi-projet sans correspondance ne doit pas annoncer un historique vide", async () => {
  const bus = setup();
  panel(bus, all);
  await waitFor(() => {
    expect(allOpen()).toHaveLength(2);
  });
  fireEvent.change(el(filter), { target: { value: "aucun résultat 12" } });
  expect(el("empty-aucune-execution-active-sur-3").textContent).not.toMatch(
    /aucune exécution enregistrée/i,
  );
});
it("RU05 · Le résultat multi-projet doit signaler que la page suivante n’a pas été intégrée", async () => {
  const bus = setup({
    queries: {
      ListRuns: (r) =>
        list(
          r.project_id,
          [r.project_id === B ? second : first],
          r.project_id === A ? "suite-A" : null,
        ),
    },
  });
  panel(bus, all);
  await waitFor(() => {
    expect(allOpen()).toHaveLength(2);
  });
  const section = el("scope-banner").closest("section");
  const readMore = bus
    .queries("ListRuns")
    .some((r) => r.request.payload.opaque_cursor === "suite-A");
  const hint = /partiel|limitée?|page suivante|autres exécutions|tronqu/i.test(
    section?.textContent.replace("Limiter au projet actif", "") ?? "",
  );
  expect(readMore || hint).toBe(true);
});
it("RU06 · Reprendre une indisponibilité totale et conserver le résultat de B quand seul A échoue", async () => {
  let retry = false;
  const bus = setup({
    queries: {
      ListRuns: (r) => (retry && r.project_id === B ? list(B, [second]) : fail()),
      ListWorkflows: () => fail(),
    },
  });
  panel(bus, all);
  await screen.findByTestId(key("btn-relire-la-page-2"));
  expect(el(filter)).toBeDisabled();
  retry = true;
  hit("relire-la-page-2");
  await screen.findByTestId(key("alert-certains-projets-n-ont-pas-p"));
  expect(allOpen()).toHaveLength(1);
  expect(el(filter)).toBeEnabled();
  expect(screen.getByTestId(key("badge-item-l1948"))).toHaveTextContent("Écritures été");
  expect(bus.queries("ListRuns").map((c) => c.request.project_id)).toEqual([A, B, A, B]);
});
it("RU07 · Au premier jour les deux entrées de création locale n’émettent aucune commande", async () => {
  const bus = setup({ queries: { ListRuns: list(A, []) } });
  const { describe, create } = panel(bus);
  fireEvent.click(await screen.findByTestId(key("btn-decrire-un-workflow")));
  hit("creer-depuis-un-modele");
  expect(describe).toHaveBeenCalledOnce();
  expect(create).toHaveBeenCalledOnce();
  expect(bus.calls.filter((c) => c.method === "submitCommand")).toHaveLength(0);
});
it("RU08 · Une liste transversale sans exécution propose le parcours de description", async () => {
  const bus = setup({ queries: { ListRuns: (r) => list(r.project_id, []) } });
  const { describe } = panel(bus, all);
  fireEvent.click(await screen.findByTestId(key("btn-decrire-un-workflow-2")));
  expect(describe).toHaveBeenCalledOnce();
  expect(bus.queries("GetRun")).toHaveLength(0);
});
it("RU09 · La pagination demandée reste rattachée au projet et le retour restitue son premier segment", async () => {
  const bus = setup({
    queries: {
      ListRuns: (r) => (r.payload.opaque_cursor ? list(A, [second]) : list(A, [first], "P2")),
    },
  });
  panel(bus);
  await screen.findByTestId(key("btn-page-suivante"));
  fireEvent.click(el(active));
  expect(screen.queryByTestId(key("btn-ouvrir"))).toBeNull();
  hit("afficher-toutes-les-executio");
  expect(el("btn-ouvrir")).toBeEnabled();
  hit("page-suivante");
  await waitFor(() => {
    expect(el("btn-premiere-page")).toBeEnabled();
  });
  expect(url("runCursor")).toBe("P2");
  expect(url("runCursorProject")).toBe(A);
  expect(bus.queries("ListRuns").at(-1)?.request).toMatchObject({
    project_id: A,
    payload: { opaque_cursor: "P2", page_size: 20 },
  });
  hit("premiere-page");
  await waitFor(() => {
    expect(el("btn-page-suivante")).toBeEnabled();
  });
  expect(url("runCursor")).toBeNull();
  expect(url("runCursorProject")).toBeNull();
  expect(bus.queries("ListRuns")).toHaveLength(3);
});
it("RU10 · Deux tentatives de lecture de projet puis un changement nettoient les repères de l’ancienne exécution", async () => {
  let firstAttempt = true;
  const bus = setup({
    queries: { ListProjects: () => (firstAttempt ? fail() : q({ items: projects })) },
  });
  panel(bus, null, true);
  await screen.findByTestId(key("btn-relire-les-projets"));
  firstAttempt = false;
  hit("relire-les-projets");
  await screen.findByTestId(key("btn-ouvrir"));
  hit("ouvrir");
  await screen.findByTestId(key("state"));
  expect(url("run")).toBe(rA);
  const user = userEvent.setup();
  await user.click(el("field-projet-toggle"));
  await user.click(await screen.findByRole("option", { name: /Écritures été/ }));
  await waitFor(() => {
    expect(bus.queries("ListRuns").at(-1)?.request.project_id).toBe(B);
  });
  expect(url("run")).toBeNull();
  expect(url("runProject")).toBeNull();
  expect(bus.queries("ListProjects")).toHaveLength(2);
});
it("RU11 · Relire la page isolée puis le détail ne change ni l’identifiant ni l’état de la liste", async () => {
  let a = 0,
    b = 0;
  const bus = setup({
    queries: {
      ListRuns: () => (++a === 1 ? list(B, [second]) : list(A, [first])),
      GetRun: () => (++b === 1 ? q(run(A, rB)) : q(run(A, rA))),
    },
  });
  panel(bus);
  fireEvent.click(await screen.findByTestId(key("btn-relire-la-page")));
  fireEvent.click(await screen.findByTestId(key("btn-ouvrir")));
  fireEvent.click(await screen.findByTestId(key("btn-relire-l-execution")));
  await screen.findByTestId(key("state"));
  expect(bus.queries("GetRun").map((c) => c.request.payload.run_id)).toEqual([rA, rA]);
  const tech = el("disclosure-informations-techniques-de-l");
  fireEvent.click(tech);
  expect(tech.closest("details")).toHaveTextContent(rA);
  const plan = el("disclosure-plan-engage-relu");
  fireEvent.click(plan);
  expect(plan.closest("details")).toHaveAttribute("open");
});
it("RU12 · Depuis un espace sans projet, ouvrir le sélecteur redonne le focus et une seule action", async () => {
  const bus = setup({ queries: { ListProjects: q({ items: [] }) } });
  const open = vi.fn();
  render(
    <button type="button" onClick={open} data-testid="shell-context-trigger">
      Contexte
    </button>,
  );
  panel(bus, null, true);
  fireEvent.click(await screen.findByTestId("workflow-runs-empty-choose-project"));
  expect(open).toHaveBeenCalledOnce();
  expect(screen.getByTestId("shell-context-trigger")).toHaveFocus();
  expect(bus.queries("GetRun")).toHaveLength(0);
});
it("RU13 · Une réponse retardée ne doit pas effacer l’identifiant de la vue choisie après changement de cible", async () => {
  const bus = setup({
    queries: { GetRun: (r) => q(run(String(r.project_id), String(r.payload.run_id))) },
  });
  bus.hold("GetRun");
  panel(bus, all);
  await waitFor(() => {
    expect(allOpen()).toHaveLength(2);
  });
  const rows = allOpen();
  if (!rows[0] || !rows[1]) throw new Error("Missing runs");
  fireEvent.click(rows[0]);
  fireEvent.click(rows[1]);
  await act(() => bus.release("GetRun"));
  await screen.findByTestId(key("state"));
  expect(url("run")).toBe(rB);
  expect(url("runProject")).toBe(B);
  expect(bus.queries("GetRun").map((c) => c.request.payload.run_id)).toEqual([rA, rB]);
});
function receipt(c: GuiCommandInput, revision: number): CommandReceipt {
  return {
    command_id: c.command_id,
    receipt_id: id(7),
    state: "completed",
    aggregate_id: c.aggregate_id,
    event_cursor: { stream_id: id(8), sequence: 9 },
    accepted_at: "2027-01-01T00:00:00Z",
    new_revision: revision,
    operation_id: null,
  };
}
const target: NavigationTarget = { kind: "run", projectId: A, id: rA, nonce: 11 };
it("RU14 · Une exécution préparée passe par démarrage, pause, reprise et annulation confirmée", async () => {
  let rev = 2,
    state = "prepared";
  const digest = "sha256:" + "c".repeat(64);
  const receive = (c: GuiCommandInput, next: string) => {
    state = next;
    rev += 1;
    return receipt(c, rev);
  };
  const bus = setup({
    queries: { GetRun: () => q({ ...run(A, rA, state), revision: rev, preview_digest: digest }) },
    commands: {
      StartRun: (r) => receive(r, "running"),
      PauseRun: (r) => receive(r, "paused"),
      ResumeRun: (r) => receive(r, "running"),
      CancelRun: (r) => receive(r, "cancelled"),
    },
  });
  panel(bus, target);
  const start = await screen.findByTestId(key("btn-item-l1027"));
  bus.hold("StartRun");
  fireEvent.click(start);
  fireEvent.click(start);
  expect(bus.commands("StartRun")).toHaveLength(1);
  expect(bus.commands("StartRun")[0]?.request).toMatchObject({
    project_id: A,
    aggregate_id: rA,
    expected_revision: 2,
    payload: { expected_preview_digest: digest },
  });
  await act(() => bus.release("StartRun"));
  await screen.findByTestId(key("btn-mettre-en-pause"));
  hit("mettre-en-pause");
  await screen.findByTestId(key("btn-reprendre-l-execution"));
  hit("annuler-l-execution");
  fireEvent.click(await screen.findByTestId(key("cancel-confirm-cancel")));
  expect(bus.commands("CancelRun")).toHaveLength(0);
  hit("reprendre-l-execution");
  await screen.findByTestId(key("btn-mettre-en-pause"));
  hit("annuler-l-execution");
  fireEvent.click(await screen.findByTestId(key("cancel-confirm-confirm")));
  await waitFor(() => {
    expect(el("state")).toHaveTextContent(/annul/i);
  });
  for (const [op, rev] of [
    ["PauseRun", 3],
    ["ResumeRun", 4],
    ["CancelRun", 5],
  ] as const) {
    expect(bus.commands(op)).toHaveLength(1);
    expect(bus.commands(op)[0]?.request).toMatchObject({
      project_id: A,
      aggregate_id: rA,
      expected_revision: rev,
    });
  }
});
it("RU15 · La fiche détail donne la source des résultats, les deux scellements et les observations de lot", async () => {
  const av = "av-" + "e".repeat(28),
    dr = "dr-" + "f".repeat(28),
    dg = "sha256:" + "7".repeat(64);
  const bus = setup({
    queries: {
      GetRun: q({
        ...run(A, rA),
        automation: { automation_version_id: av, data_revision_id: dr, automation_mode: "replay" },
        replay_actions: [
          {
            action_id: "rapport",
            definition_node_id: "approcher",
            action_type: "write_report",
            state: "observed_success",
            outputs: {
              report_complete: true,
              all_matched: false,
              report_digest: dg,
              data_revision_id: dr,
              mutation_count: 0,
              summary: {
                left_row_count: 9,
                right_row_count: 7,
                matched_count: 7,
                missing_left_count: 0,
                missing_right_count: 2,
                mismatch_count: 0,
                duplicate_count: 0,
                amount_totals: [
                  {
                    currency: "EUR",
                    left_total_minor: "151",
                    right_total_minor: "125",
                    delta_minor: "-26",
                  },
                ],
              },
            },
          },
        ],
      }),
    },
  });
  panel(bus, target);
  await screen.findByTestId("csv-run-report");
  const report = el("disclosure-references-du-rapport-observ");
  fireEvent.click(report);
  expect(report.closest("details")).toHaveTextContent(dr);
  expect(report.closest("details")).toHaveTextContent(dg);
  const seal = el("disclosure-empreintes-techniques-de-sce");
  fireEvent.click(seal);
  expect(seal.closest("details")).toHaveTextContent(av);
  expect(seal.closest("details")).toHaveTextContent(dr);
  fireEvent.click(screen.getByTestId("structured-detail-open-run"));
  expect(await screen.findByTestId("structured-detail-modal")).toBeInTheDocument();
  fireEvent.click(screen.getByTestId("structured-detail-close"));
  await waitFor(() => {
    expect(screen.queryByTestId("structured-detail-modal")).toBeNull();
  });
  expect(url("run")).toBe(rA);
});
it("RU16 · La sélection du graphe publié redonne le focus aux commandes de cette exécution", async () => {
  const digest = run(A, rA).definition_hash,
    draftDigest = "sha256:" + "d".repeat(64);
  const bus = setup({
    queries: {
      GetWorkflowVersion: q({
        workflow_version_id: vA,
        publication_project_id: A,
        content_hash: digest,
        validation_report_id: id(81),
      }),
      GetWorkflowValidation: q({
        project_id: A,
        validation_report_id: id(81),
        draft_id: id(82),
        draft_revision: 2,
        draft_digest: draftDigest,
        normalized_digest: digest,
        status: "valid",
      }),
      GetWorkflowDraft: q({
        project_id: A,
        draft_id: id(82),
        revision: 2,
        text_hash: draftDigest,
        text: JSON.stringify({
          name: "Traitement N",
          schema_version: "unleash.workflow.v1.2",
          workflow_id: "wf.traiter",
          version: 1,
          body: {
            kind: "sequence",
            id: "collecte",
            steps: [
              { id: "lire", kind: "task", task_type: "execute_skill" },
              { id: "trier", kind: "task", task_type: "execute_skill" },
            ],
          },
        }),
      }),
    },
  });
  panel(bus, target);
  await waitFor(() => {
    expect(bus.queries("GetWorkflowDraft")).toHaveLength(1);
  });
  const node = document.querySelector<HTMLButtonElement>(
    'button[data-workflow-node][data-kind="input"],button[data-workflow-node][data-kind="run"]',
  );
  if (!node) throw new Error("No entry in the loaded graph");
  fireEvent.click(node);
  hit("afficher-les-commandes-de-l");
  expect(document.activeElement).toBe(el("btn-mettre-en-pause").closest(".workflow-run-controls"));
  expect(bus.commands("PauseRun")).toHaveLength(0);
});
it("RU17 · Un acquittement de pause portant la référence d’une autre cible ne confirme pas l’action", async () => {
  const bus = setup({ commands: { PauseRun: (c) => ({ ...receipt(c, 3), aggregate_id: rB }) } });
  const changed = vi.fn();
  render(
    <ProjectContext.Provider value={{ projectId: A, setProjectId: vi.fn(), workspace: null }}>
      <NavigationTargetContext.Provider value={target}>
        <WorkflowRunPanel transport={bus} onMutation={changed} />
      </NavigationTargetContext.Provider>
    </ProjectContext.Provider>,
  );
  await screen.findByTestId(key("btn-mettre-en-pause"));
  await act(async () => {
    hit("mettre-en-pause");
    await Promise.resolve();
  });
  expect(bus.commands("PauseRun")[0]?.request.aggregate_id).toBe(rA);
  expect(changed.mock.calls.length).toBe(0);
});
it("RU18 · Si la vérification préalable indique déjà un état final, la commande de pause devient sans objet", async () => {
  let done = false;
  const bus = setup({
    queries: {
      GetRun: () => q({ ...run(A, rA, done ? "succeeded" : "running"), revision: done ? 8 : 7 }),
    },
    commands: { PauseRun: (r) => ({ ...receipt(r, 8), state: "rejected" }) },
  });
  panel(bus, target);
  await screen.findByTestId(key("btn-mettre-en-pause"));
  done = true;
  await act(async () => {
    hit("mettre-en-pause");
    await Promise.resolve();
  });
  expect(bus.queries("GetRun")).toHaveLength(2);
  expect(bus.commands("PauseRun")).toHaveLength(0);
});
it("RU19 · Un retour vers un identifiant devenu étranger au projet actif ne doit jamais relire le mauvais projet", async () => {
  const bus = setup();
  panel(bus);
  await screen.findByTestId(key("btn-ouvrir"));
  act(() => {
    history.replaceState(null, "", "/workflows?tab=runs&run=" + rB + "&runProject=" + id(99));
    window.dispatchEvent(new PopStateEvent("popstate"));
  });
  await act(async () => {
    await Promise.resolve();
  });
  expect(
    bus
      .queries("GetRun")
      .some((c) => c.request.project_id === A && c.request.payload.run_id === rB),
  ).toBe(false);
});
