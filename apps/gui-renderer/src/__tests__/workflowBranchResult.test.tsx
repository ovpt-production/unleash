// SPDX-License-Identifier: Apache-2.0
// T-F014-007 / REQ-COMP-004. Un ajout suivi de son retrait conserve les lectures de la branche.
import { useState } from "react";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it } from "vitest";
import { VisualWorkflowEditor } from "../components/workflows/VisualWorkflowEditor";
import { FixtureTransport } from "../test/fixtureTransport";

const result = (id: string) => "/results/regions/outputs/branches/" + id + "/status";
const action = (id: string, inputs: Record<string, unknown> = {}) => ({
  id,
  kind: "action",
  operation: { id: "demo.data.observe", version: 1 },
  contract_profile: { id: "demo.contract.v1", version: 1 },
  scope_key: "book",
  inputs,
  timeout_seconds: 30,
  max_attempts: 1,
  retry_policy: "never",
});
async function edition(read: string, wrapped: boolean) {
  const item = action("nord");
  const branch = wrapped ? { id: "collecte", kind: "sequence", steps: [item] } : item;
  const other = action("sud");
  const path = result(read);
  const literal = { source: "literal", value: { source: "path", path } };
  const group = { kind: "parallel", id: "regions", join: "all", branches: [branch, other] };
  const report = action("rapport", { etat: { source: "path", path }, archive: literal });
  const initial = {
    schema_version: "unleash.workflow.v1.2",
    workflow_id: "wf.catalog",
    name: "Lecture",
    version: 1,
    description: "Lecture du livre.",
    bindings: {},
    model_policy: "forbidden",
    budget: {
      max_duration_seconds: 300,
      max_step_activations: 100,
      max_llm_calls: 0,
      max_output_tokens: 0,
      max_cost_microusd: 0,
      max_agent_executions: 0,
      max_concurrent_action_executions: 2,
    },
    body: { kind: "sequence", id: "toutes", steps: [group, report] },
    completion: { success_when: { op: "exists", path } },
  };
  const transport = new FixtureTransport({});
  let text = JSON.stringify(initial);
  function Editor() {
    const [document, setDocument] = useState(text);
    return (
      <VisualWorkflowEditor
        source={document}
        projectId={null}
        transport={transport}
        onSourceChange={(next) => {
          text = next;
          setDocument(next);
        }}
      />
    );
  }
  render(<Editor />);
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: /^Nord · Action/ }));
  await user.click(screen.getByRole("button", { name: "Insérer une étape après" }));
  await user.click(screen.getByRole("button", { name: /^Arrêt explicite/ }));
  await user.click(screen.getByRole("button", { name: /^Step 1 · Arrêt déclaré/ }));
  await user.click(screen.getByRole("button", { name: "Supprimer l’étape" }));
  await user.click(screen.getByRole("button", { name: "Confirmer la suppression" }));
  const next = JSON.parse(text) as {
    body: { steps: [{ branches: [{ id: string; steps: unknown[] }, unknown] }, typeof report] };
    completion: typeof initial.completion;
  };
  const [pair, review] = next.body.steps;
  const [first, second] = pair.branches;
  expect(first.steps).toEqual([item]);
  expect(second).toEqual(other);
  expect(review.inputs.archive).toEqual(literal);
  const expected = result(read === "sud" ? "sud" : first.id);
  expect(
    next.completion.success_when.path,
    "le statut lu existe sous la clé de la branche directe",
  ).toBe(expected);
  expect(review.inputs.etat).toEqual({ source: "path", path: expected });
}
it.each([
  ["nord", false],
  ["sud", false],
  ["collecte", true],
] as const)("conserve la lecture de %s au retrait de la seule étape ajoutée", edition);
