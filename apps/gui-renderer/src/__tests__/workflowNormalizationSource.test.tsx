// SPDX-License-Identifier: Apache-2.0
// T-F006-009. Le texte en mémoire ne change qu’après SaveWorkflowDraft.
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { expect, it } from "vitest";
import { FixtureTransport } from "../test/fixtureTransport";
import { WorkflowDraftsSection } from "../spaces/WorkflowDraftsSection";
import type { CommandReceipt, GuiCommandInput } from "../ipc/types";
const project = "00000000-0000-4000-8000-000000000101";
const draft = "00000000-0000-4000-8000-000000000102";
const initial = {
  schema_version: "unleash.workflow.v1.2",
  workflow_id: "wf.catalog",
  version: 4,
  name: "Premier texte",
  description: "Lecture par section",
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
  body: { kind: "fail", id: "book", code: "STOP", message: "Fin" },
  completion: { success_when: { op: "exists", path: "/results/book/status" } },
};
const reply = (result: unknown) => ({ request_id: project, result, watermark: null });
function accepted(req: GuiCommandInput, revision: number): CommandReceipt {
  return {
    command_id: req.command_id,
    receipt_id: "00000000-0000-4000-8000-" + String(revision).padStart(12, "0"),
    accepted_at: "2026-12-01T10:00:00Z",
    aggregate_id: req.aggregate_id,
    new_revision: revision,
    operation_id: null,
    state: "completed",
    event_cursor: { stream_id: project, sequence: revision },
    result_ref: "workflow-draft:" + draft,
  };
}
const normalize = () => screen.getByRole("button", { name: "Normaliser le brouillon" });
const save = () => screen.getByRole("button", { name: "Sauvegarder brouillon" });
const editor = () => screen.getByLabelText<HTMLTextAreaElement>(/^Définition du workflow/);
async function mount() {
  let text = JSON.stringify(initial, null, 2);
  let revision = 1;
  const empty = reply({ items: [] });
  const bus = new FixtureTransport({
    queries: {
      ListWorkflows: empty,
      ListRuns: empty,
      SearchRoles: empty,
      GetWorkflowDraft: () => reply({ project_id: project, draft_id: draft, revision, text }),
    },
    commands: {
      SaveWorkflowDraft: (req) => {
        if (typeof req.payload.text !== "string") throw new Error("texte attendu");
        text = req.payload.text;
        return accepted(req, ++revision);
      },
      NormalizeWorkflowDraft: (req) => {
        text = JSON.stringify(JSON.parse(text));
        return accepted(req, ++revision);
      },
    },
  });
  render(
    <WorkflowDraftsSection
      transport={bus}
      projectId={project}
      onNavigateRuns={() => {}}
      createdDraft={{ id: draft, source: text, nonce: 1 }}
    />,
  );
  await screen.findByLabelText("Titre du workflow");
  fireEvent.click(screen.getByText("Édition avancée et contrôle des exécutions"));
  expect(editor()).toHaveValue(text);
  expect(normalize()).toBeEnabled();
  return bus;
}
function editTitle() {
  fireEvent.change(screen.getByLabelText("Titre du workflow"), {
    target: { value: "Correction locale" },
  });
}
it.each(["visuel", "JSON", "inachevé"])(
  "préserve le texte non enregistré en mode %s",
  async (mode) => {
    const bus = await mount();
    if (mode === "visuel") editTitle();
    else
      fireEvent.change(editor(), {
        target: {
          value:
            mode === "JSON"
              ? JSON.stringify({ ...initial, name: "Correction locale" })
              : '{"name":"Correction locale",',
        },
      });
    const entered = editor().value;
    expect(entered).toContain("Correction locale");
    await act(async () => {
      fireEvent.click(normalize());
      await Promise.resolve();
    });
    expect(
      {
        text: editor().value,
        normalisations: bus.commands("NormalizeWorkflowDraft").length,
        lectures: bus.queries("GetWorkflowDraft").length,
      },
      "conserver la saisie non enregistrée",
    ).toEqual({ text: entered, normalisations: 0, lectures: 0 });
    expect(normalize()).toBeDisabled();
    expect(
      screen.getByText("Sauvegardez vos modifications avant de normaliser le brouillon."),
    ).toBeVisible();
    expect(save()).toBeEnabled();
    expect(bus.commands("SaveWorkflowDraft")).toHaveLength(0);
  },
);
it.each([false, true])("normalise la révision enregistrée après sauvegarde %s", async (changed) => {
  const bus = await mount();
  if (changed) {
    editTitle();
    const local = editor().value;
    fireEvent.click(save());
    await screen.findByLabelText(/Définition du workflow \(révision 2\)/);
    expect(bus.commands("SaveWorkflowDraft")[0]?.request).toMatchObject({
      aggregate_id: draft,
      expected_revision: 1,
      payload: { text: local },
    });
  }
  const base = changed ? 2 : 1;
  await waitFor(() => {
    expect(normalize()).toBeEnabled();
  });
  fireEvent.click(normalize());
  await waitFor(() => {
    expect(bus.queries("GetWorkflowDraft")).toHaveLength(1);
  });
  await waitFor(() => {
    expect(editor()).toHaveValue(
      JSON.stringify({ ...initial, name: changed ? "Correction locale" : initial.name }),
    );
  });
  expect(bus.commands("NormalizeWorkflowDraft")).toHaveLength(1);
  expect(bus.commands("NormalizeWorkflowDraft")[0]?.request).toMatchObject({
    aggregate_id: draft,
    expected_revision: base,
    payload: {},
  });
  expect(bus.queries("GetWorkflowDraft")[0]?.request.payload).toEqual({ draft_id: draft });
  expect(normalize()).toBeEnabled();
  expect(
    screen.queryByText("Sauvegardez vos modifications avant de normaliser le brouillon."),
  ).not.toBeInTheDocument();
});
