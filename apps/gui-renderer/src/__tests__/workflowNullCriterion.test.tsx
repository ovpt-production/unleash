// SPDX-License-Identifier: Apache-2.0
// T-F014-007 / REQ-UI-007 / REQ-WF-003. Le type choisi est conservé jusqu’au texte du brouillon.
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it } from "vitest";
import { WorkflowDraftsSection } from "../spaces/WorkflowDraftsSection";
import { FixtureTransport } from "../test/fixtureTransport";

const project = "00000000-0000-4000-8000-000000000101";
const draft = "00000000-0000-4000-8000-000000000102";
const path = "/input/note";
const source = {
  schema_version: "unleash.workflow.v1.2",
  workflow_id: "wf.catalog",
  name: "Lecture",
  version: 1,
  description: "Vérifier une note.",
  model_policy: "forbidden",
  bindings: {},
  budget: {
    max_duration_seconds: 300,
    max_step_activations: 100,
    max_llm_calls: 0,
    max_output_tokens: 0,
    max_cost_microusd: 0,
    max_agent_executions: 0,
    max_concurrent_action_executions: 2,
  },
  body: {
    kind: "action",
    id: "read",
    operation: { id: "demo.data.observe", version: 1 },
    contract_profile: { id: "demo.contract.v1", version: 1 },
    scope_key: "book",
    inputs: {},
    timeout_seconds: 30,
    max_attempts: 1,
    retry_policy: "never",
  },
};
it.each([
  ["eq", null, "ne", null],
  ["ne", null, "eq", null],
  ["eq", false, "ne", false],
  ["ne", 0, "eq", 0],
  ["eq", "", "ne", ""],
  ["exists", undefined, "eq", true],
  ["eq", null, "gte", 0],
] as const)(
  "change %s (%j) vers %s sans substituer une valeur compatible",
  async (op, value, next, expected) => {
    const empty = { request_id: project, watermark: null, result: { items: [] } };
    const bus = new FixtureTransport({
      queries: { ListWorkflows: empty, ListRuns: empty, SearchRoles: empty },
      commands: {
        SaveWorkflowDraft: (request) => ({
          command_id: request.command_id,
          receipt_id: "00000000-0000-4000-8000-000000000104",
          accepted_at: "2026-12-01T10:00:00Z",
          aggregate_id: request.aggregate_id,
          new_revision: 2,
          operation_id: null,
          state: "completed",
          event_cursor: { stream_id: project, sequence: 1 },
          result_ref: null,
        }),
      },
    });
    const initial = { ...source, completion: { success_when: { op, path, value } } };
    const user = userEvent.setup();
    render(
      <WorkflowDraftsSection
        transport={bus}
        projectId={project}
        onNavigateRuns={() => {}}
        createdDraft={{ id: draft, source: JSON.stringify(initial), nonce: 1 }}
      />,
    );
    await user.click(await screen.findByText("Résultat attendu et politique du workflow"));
    const comparison = screen.getByRole("combobox", { name: "Comparaison" });
    expect(comparison).toHaveValue(op);
    await user.selectOptions(comparison, next);
    expect(comparison).toHaveValue(next);
    const type = screen.getByLabelText<HTMLSelectElement>("Type de valeur attendue").value;
    await user.click(screen.getByText("Édition avancée et contrôle des exécutions"));
    const text = screen.getByLabelText<HTMLTextAreaElement>(/^Définition du workflow/).value;
    await user.click(screen.getByRole("button", { name: "Sauvegarder brouillon" }));
    await waitFor(() => {
      expect(bus.commands("SaveWorkflowDraft")).toHaveLength(1);
    });
    const saved = bus.commands("SaveWorkflowDraft")[0]?.request;
    expect(saved?.aggregate_id).toBe(draft);
    expect(saved?.payload.text).toBe(text);
    expect(
      JSON.parse(text) as unknown,
      "critère enregistré après changement du seul opérateur",
    ).toStrictEqual({
      ...source,
      completion: { success_when: { op: next, path, value: expected } },
    });
    expect(type).toBe(expected === null ? "null" : typeof expected);
  },
);
