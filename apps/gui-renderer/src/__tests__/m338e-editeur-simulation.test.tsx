// SPDX-License-Identifier: Apache-2.0
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { expect, it, vi, afterEach, beforeEach } from "vitest";
import { WorkflowDraftsSection } from "../spaces/WorkflowDraftsSection";
import { FixtureTransport, type FixtureConfig } from "../test/fixtureTransport";
import type { GuiCommandInput, CommandReceipt } from "../ipc/types";
function present<T>(value: T | null | undefined): T {
  if (value == null) throw new Error("Élément attendu dans le scénario de test.");
  return value;
}

const id = (n: number) => "87000000-0000-4000-8000-" + String(n).padStart(12, "0");
const A = id(1),
  X = id(2),
  S = id(3),
  digest = "sha256:" + "c".repeat(64);
const q = (result: unknown) => ({ result, request_id: id(7), watermark: null });
const receipt = (x: GuiCommandInput, result_ref: string | null = null): CommandReceipt => ({
  aggregate_id: x.aggregate_id,
  command_id: x.command_id,
  receipt_id: id(9),
  state: "completed",
  accepted_at: "2026-07-14T08:00:00Z",
  new_revision: 1,
  result_ref,
  operation_id: null,
  event_cursor: { stream_id: id(5), sequence: 18 },
});
const base = (s: string) => "workflow-drafts-section-" + s;
const get = (s: string) => screen.getByTestId(s);
const button = (s: string) => get(base("btn-" + s));
const edit = (el: Element, value: string) => fireEvent.change(el, { target: { value } });
const go = async (s: string) => {
  expect(button(s)).toBeEnabled();
  await act(async () => {
    fireEvent.click(button(s));
    await Promise.resolve();
  });
};
const press = async (s: string) => {
  expect(get(s)).toBeEnabled();
  await act(async () => {
    fireEvent.click(get(s));
    await Promise.resolve();
  });
};
const validate = "valider-brouillon",
  simulate = "simuler-fixtures",
  dry = "workflow-dry-run-button";
const example = (i: number, value: string) => {
  fireEvent.click(present(screen.getAllByTestId(base("btn-preremplir-1-element"))[i]));
  edit(present(screen.getAllByTestId(base("input-item-l3316"))[i]), value);
};
const definition = (paths: string[]) =>
  JSON.stringify({
    name: "Synthèse",
    workflow_id: "wf.factures",
    schema_version: "unleash.workflow.v1.2",
    version: 1,
    body: {
      kind: "sequence",
      id: "racine",
      steps: paths.map((path, i) => ({
        kind: "for_each",
        id: "lot" + String(i),
        items: { source: "path", path },
        max_items: 3,
        batch_size: 1,
        body: { kind: "task", task_type: "execute_skill", id: "lecture" + String(i) },
      })),
    },
    completion: { success_when: { op: "exists", path: "/input/id" } },
  });
function mount(
  paths = ["/input/articles"],
  opts: FixtureConfig = {},
  status = "valid",
  stage: "review" | "graph" = "review",
  raw?: string,
) {
  const t = new FixtureTransport({
    queries: {
      ListWorkflows: q({ items: [] }),
      SearchRoles: q({ items: [] }),
      ListRuns: q({ items: [] }),
      GetWorkflowValidation: (r) =>
        q({
          project_id: A,
          draft_id: X,
          draft_revision: 1,
          validation_report_id: r.payload.validation_report_id,
          status,
          normalized_digest: digest,
          diagnostics:
            status === "valid"
              ? []
              : [null, { message: "Donnée manquante", severity: "error", code: "DATA" }],
        }),
      GetWorkflowSimulation: q({
        project_id: A,
        draft_id: X,
        trace: { completion_satisfied: true, steps: [null, {}, { node_id: "lecture0" }] },
        result_status: "completed",
        max_paths: 3,
        explored_paths_count: 1,
        unexplored_branches: [],
        limitations: [],
      }),
      ...opts.queries,
    },
    commands: {
      ValidateWorkflowDraft: (r) => receipt(r),
      SimulateWorkflow: (r) => receipt(r),
      ...opts.commands,
    },
  });
  const snapshot = {
    draftId: X,
    draftRevision: 1,
    draftSource: raw ?? definition(paths),
    workflowId: "wf.factures",
    expectedPrevVersion: 0,
    dirty: false,
    stage,
    intent: "",
    intentSource: null,
  };
  render(
    <WorkflowDraftsSection
      projectId={A}
      transport={t}
      initialSnapshot={snapshot}
      onNavigateRuns={vi.fn()}
    />,
  );
  return t;
}
beforeEach(() => {
  history.replaceState(null, "", "/workflows/drafts");
});
afterEach(() => {
  history.replaceState(null, "", "/");
});
it("SM01 [92] une définition interrompue ouvre le véritable éditeur JSON avec focus et texte intact", async () => {
  const raw = '{"workflow_id":"wf.factures",';
  const t = mount([], {}, "valid", "graph", raw);
  await press("visual-workflow-editor-btn-ouvrir-l-edition-json-avance");
  const field = get(base("input-item-l3809"));
  expect(field).toBeVisible();
  expect(field).toHaveFocus();
  expect(field).toHaveValue(raw);
  expect(t.commands("SaveWorkflowDraft")).toHaveLength(0);
});
it("SM02 [174 175] deux collections de même parent conservent leurs caractères échappés lors de l’envoi", async () => {
  const t = mount(["/input/lot/a~1b", "/input/lot/c~0d"]);
  await go(validate);
  example(0, "[1,2]");
  example(1, '["é"]');
  await go(simulate);
  const c = present(t.commands("SimulateWorkflow")[0]).request;
  expect(c.payload).toMatchObject({
    draft_id: X,
    fixtures: { input: { lot: { "a/b": [1, 2], "c~d": ["é"] } } },
  });
  expect(c.payload.validation_report_id).toBe(
    present(t.commands("ValidateWorkflowDraft")[0]).request.aggregate_id,
  );
  expect(present(t.queries("GetWorkflowSimulation")[0]).request.payload).toEqual({ draft_id: X });
  expect(get("workflow-simulation-completion")).toHaveTextContent("Satisfaite");
  await go("revoir-les-etapes");
  await press(dry);
  expect(t.commands("SimulateWorkflow")).toHaveLength(2);
  expect(t.commands("ValidateWorkflowDraft")).toHaveLength(1);
});
it.each(["inconnu", "invalid"])(
  "SM03 [175] après réponse %s, garder le diagnostic consultable et la simulation indisponible",
  async (status) => {
    const t = mount(undefined, {}, status);
    await go(validate);
    expect(get("workflow-validation-report")).toHaveTextContent("Donnée manquante");
    expect(button(simulate)).toBeDisabled();
    expect(t.commands("SimulateWorkflow")).toHaveLength(0);
  },
);
it.each(["[", "1", "null", '{"a":1}'])(
  "SM04 [174 181] corriger une collection invalide %s évite la commande puis relance la simulation",
  async (input) => {
    const t = mount();
    await go(validate);
    example(0, input);
    await go(simulate);
    expect(t.commands("SimulateWorkflow")).toHaveLength(0);
    expect(get("workflow-workbench-loop-fixture-error")).toBeVisible();
    await press("workflow-scale-workbench-btn-corriger-les-donnees-de-bouc");
    edit(get(base("input-item-l3316")), '["janvier"]');
    await go(simulate);
    expect(present(t.commands("SimulateWorkflow")[0]).request.payload.fixtures).toEqual({
      results: { root: { status: "ok" } },
      input: { articles: ["janvier"] },
    });
  },
);
it("SM05 [174 181] la vérification enchaînée depuis le graphique refuse une collection invalide avant toute simulation", async () => {
  const t = mount();
  example(0, "{");
  await go("revoir-les-etapes");
  await press(dry);
  await screen.findByTestId("workflow-workbench-loop-fixture-error");
  expect(t.commands("ValidateWorkflowDraft")).toHaveLength(1);
  expect(t.commands("SimulateWorkflow")).toHaveLength(0);
});
it("SM06 [174] deux chemins de collection incompatibles ne doivent pas faire disparaître silencieusement le premier", async () => {
  const t = mount(["/input/lots", "/input/lots/articles"]);
  await go(validate);
  example(0, "[1]");
  example(1, "[2]");
  await go(simulate);
  expect(t.commands("SimulateWorkflow").map((x) => x.request.payload.fixtures)).toEqual([]);
});
it("SM07 [174] un segment vide dans la référence de collection reste une clé vide, distincte du chemin court", async () => {
  const t = mount(["/input/lots//articles", "/input/lots/articles"]);
  await go(validate);
  example(0, "[1]");
  example(1, "[2]");
  await go(simulate);
  expect(present(t.commands("SimulateWorkflow")[0]).request.payload.fixtures).toEqual({
    results: { root: { status: "ok" } },
    input: { lots: { "": { articles: [1] }, articles: [2] } },
  });
});
it("SM08 [174] un montant entier hors représentation exacte ne doit pas être envoyé arrondi comme exemple", async () => {
  const t = mount();
  await go(validate);
  example(0, '[{"montant":9007199254740993}]');
  await go(simulate);
  expect(t.commands("SimulateWorkflow").map((x) => x.request.payload.fixtures)).toEqual([]);
});
it("SM09 [175] changer la source pendant la lecture du rapport rend le résultat caduc", async () => {
  const t = mount();
  t.hold("GetWorkflowValidation");
  await go(validate);
  await waitFor(() => {
    expect(t.queries("GetWorkflowValidation")).toHaveLength(1);
  });
  fireEvent.click(get(base("disclosure-edition-avancee-et-controle")));
  edit(get(base("input-item-l3809")), definition(["/input/nouvelle"]));
  await act(() => t.release("GetWorkflowValidation"));
  expect(screen.queryByTestId("workflow-validation-report")).toBeNull();
  expect(button(simulate)).toBeDisabled();
});
it("SM10 [175] un rapport sans référence exploitable ne peut pas ouvrir l’étape de simulation", async () => {
  const t = mount(undefined, {
    commands: { ValidateWorkflowDraft: (r) => ({ ...receipt(r), aggregate_id: "" }) },
  });
  await go(validate);
  expect(t.queries("GetWorkflowValidation")).toHaveLength(0);
  expect(button(simulate)).toBeDisabled();
});
it("SM11 [174 175] après une validation propre, le bouton de simulation ne déclenche pas une nouvelle écriture du brouillon", async () => {
  const t = mount(
    undefined,
    { commands: { SimulateWorkflow: (r) => receipt(r, "workflow-simulation:" + S) } },
    "valid",
    "graph",
  );
  await press("workflow-validate-syntax-button");
  expect(t.commands("ValidateWorkflowDraft")).toHaveLength(1);
  await press(dry);
  expect(present(t.queries("GetWorkflowSimulation")[0]).request.payload).toEqual({
    simulation_id: S,
  });
  expect(t.commands("SaveWorkflowDraft")).toHaveLength(0);
});

it("SM12 [174] un nombre représentable et une référence non ambiguë préservent les exemples fournis", async () => {
  const t = mount(["/input/lots/articles"]);
  await go(validate);
  example(0, '[{"montant":9007199254740991}]');
  await go(simulate);
  expect(present(t.commands("SimulateWorkflow")[0]).request.payload.fixtures).toEqual({
    results: { root: { status: "ok" } },
    input: { lots: { articles: [{ montant: 9007199254740991 }] } },
  });
});
