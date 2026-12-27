// SPDX-License-Identifier: Apache-2.0
// T-F005-008 / T-F014-007. Rendre la provenance d’une entrée, sans exécuter la procédure.
import { fireEvent, render, screen, within } from "@testing-library/react";
import { expect, it } from "vitest";
import { WorkflowGraph } from "../components/workflows/WorkflowGraph";
import { buildWorkflowGraph } from "../components/workflows/workflowGraphModel";
const path = (key: string) => ({ source: "path", path: key });
const literal = (value: unknown) => ({ source: "literal", value });
const record = path("/results/lire/outputs/message");
const declaration = { source: "literal", value: "exemple", ticket: "P-34" };
function action(id: string, inputs: Record<string, unknown>) {
  return {
    id,
    kind: "action",
    operation: { id: "fixture.observe", version: 1 },
    contract_profile: { id: "fixture.observation", version: 1 },
    scope_key: "book",
    inputs,
    timeout_seconds: 30,
    max_attempts: 1,
    retry_policy: "never",
  };
}
const workflow = {
  schema_version: "unleash.workflow.v1.2",
  workflow_id: "wf.read",
  version: 7,
  name: "Lire un recueil",
  description: "Lecture puis synthèse.",
  bindings: { reader: { mode: "fixed", role: { id: "role.reader", version: 1 } } },
  model_policy: "allowed_bounded",
  budget: {
    max_duration_seconds: 100,
    max_step_activations: 100,
    max_llm_calls: 3,
    max_output_tokens: 500,
    max_cost_microusd: 300,
    max_agent_executions: 2,
    max_concurrent_action_executions: 1,
  },
  body: {
    id: "recueil",
    kind: "sequence",
    steps: [
      {
        id: "lire",
        kind: "task",
        binding: "reader",
        task_type: "execute_skill",
        scope_key: "book",
        inputs: { exemple: record, fiche: declaration },
        timeout_seconds: 10,
        max_attempts: 1,
      },
      {
        id: "rows",
        kind: "for_each",
        items: path("/input/rows"),
        max_items: 4,
        batch_size: 2,
        body: action("observer", {
          ligne: path("/items/rows/value"),
          rang: path("/items/rows/index"),
          depart: path("/input/region"),
          entree: path("/input"),
          precedent: record,
          exemple: literal(record),
          fiche: literal(declaration),
          note: literal("Nord"),
          fait: path("/facts/status"),
        }),
        after_batch: action("fin", { lot: path("/items/rows/batch") }),
      },
    ],
  },
  completion: { success_when: { op: "exists", path: "/results/rows/status" } },
};
function semantic(value: string | undefined): unknown {
  if (value?.startsWith("{")) return JSON.parse(value) as unknown;
  return value;
}
function inspect(name: RegExp) {
  const graph = buildWorkflowGraph(workflow, "published");
  if (!graph) throw new Error("Un graphe est attendu.");
  render(<WorkflowGraph graph={graph} title="Version 7" />);
  fireEvent.click(screen.getByRole("button", { name }));
  const inspector = within(screen.getByRole("complementary", { name: "Détail du graphe" }));
  const inputs = inspector.getByText("Entrées déclarées").parentElement;
  if (!inputs) throw new Error("Entrées déclarées attendues.");
  return {
    value: (key: string) =>
      within(inputs).getByText(key, { selector: "dt" }).nextElementSibling?.textContent,
    graph,
  };
}
it.each([
  ["ligne", "Données de l’itération"],
  ["rang", "Données de l’itération"],
  ["fait", "Faits de l’exécution"],
  ["depart", "Données fournies au lancement"],
  ["entree", "Données fournies au lancement"],
  ["precedent", "Résultat d’une étape précédente"],
  ["note", "Nord"],
  ["exemple", record],
  ["fiche", declaration],
] as const)("indique la provenance de l’entrée d’action %s", (key, label) => {
  const { value } = inspect(/Observer · Action/);
  expect(semantic(value(key)), "origine de la donnée déclarée").toEqual(label);
});
it("n’attribue pas le lot courant à l’étape précédente", () => {
  const { value } = inspect(/Fin · Action/);
  expect(value("lot"), "origine de la donnée déclarée").toBe("Données de l’itération");
});
it("garde la collection de la boucle parmi les entrées de lancement", () => {
  const { value } = inspect(/Rows · Boucle/);
  expect(value("Collection")).toBe("Données fournies au lancement");
});
it.each([
  ["exemple", record],
  ["fiche", declaration],
] as const)("la valeur de tâche %s reste littérale", (name, body) => {
  const { value } = inspect(/Lire · Étape agent/);
  expect(semantic(value(name)), "origine de la donnée déclarée").toEqual(body);
});
it("la véritable liaison n’est ni dupliquée ni remplacée par la fiche littérale", () => {
  const { graph } = inspect(/Observer · Action/);
  const links = graph.edges.filter((e) => e.bindings).flatMap((e) => e.bindings);
  expect(links).toEqual([{ input: "precedent", path: "/results/lire/outputs/message" }]);
});
