// SPDX-License-Identifier: Apache-2.0
// T-F006-009. Importer la définition choisie, même quand sa lecture n’est pas immédiate.
import { act, fireEvent, render, screen } from "@testing-library/react";
import { expect, it } from "vitest";
import { WorkflowDraftsSection } from "../spaces/WorkflowDraftsSection";
import { FixtureTransport } from "../test/fixtureTransport";
import type { CommandReceipt, GuiCommandInput, QueryResponse } from "../ipc/types";
const project = "00000000-0000-4000-8000-000000000101";
const draft = "00000000-0000-4000-8000-000000000102";
const report = "00000000-0000-4000-8000-000000000103";
const response = (result: unknown): QueryResponse => ({
  request_id: project,
  result,
  watermark: null,
});
function accepted(input: GuiCommandInput, ref: string): CommandReceipt {
  return {
    command_id: input.command_id,
    receipt_id: report,
    accepted_at: "2026-12-01T10:00:00Z",
    aggregate_id: input.aggregate_id,
    new_revision: 1,
    operation_id: null,
    state: "completed",
    event_cursor: { stream_id: project, sequence: 1 },
    result_ref: ref,
  };
}
const source = (name: string) =>
  JSON.stringify({
    schema_version: "unleash.workflow.v1.2",
    workflow_id: "wf." + name,
    version: 1,
    name,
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
  });
const editor = () => screen.getByTestId("workflow-import-textarea");
const submit = () => screen.getByTestId("workflow-import-submit");
function pick() {
  let resolve!: (s: string) => void;
  let reject!: (e: Error) => void;
  const text = new Promise<string>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  fireEvent.change(screen.getByLabelText("Charger un fichier .json"), {
    target: { files: [{ text: () => text }] },
  });
  return async (name: string | null) => {
    await act(async () => {
      if (name === null) reject(new Error("lecture inachevée"));
      else resolve(source(name));
      await Promise.resolve();
    });
  };
}
async function mount() {
  let id = "";
  const empty = response({ items: [], next_cursor: null });
  const bus = new FixtureTransport({
    queries: {
      ListWorkflows: empty,
      ListRuns: empty,
      SearchRoles: empty,
      GetWorkflowValidation: () =>
        response({
          project_id: project,
          draft_id: id,
          draft_revision: 1,
          validation_report_id: report,
          status: "valid",
          normalized_digest: "sha256:" + "a".repeat(64),
          diagnostics: [],
        }),
    },
    commands: {
      CreateWorkflowDraft: (req) => {
        id = req.aggregate_id;
        return accepted(req, "workflow-draft:" + id);
      },
      ValidateWorkflowDraft: (req) => accepted(req, "workflow-validation:" + report),
    },
  });
  await act(async () => {
    render(
      <WorkflowDraftsSection
        transport={bus}
        projectId={project}
        onNavigateRuns={() => {}}
        createdDraft={{ id: draft, source: source("initial"), nonce: 1 }}
      />,
    );
    await Promise.resolve();
  });
  fireEvent.click(screen.getByTestId("workflow-import-json-toggle"));
  await pick()("nord");
  expect(editor()).toHaveValue(source("nord"));
  return bus;
}
async function apply() {
  await act(async () => {
    fireEvent.click(submit());
    await Promise.resolve();
  });
}
function sent(bus: FixtureTransport) {
  const docs = bus.commands("CreateWorkflowDraft").map((c) => {
    const value = c.request.payload.source as { text: string };
    return (JSON.parse(value.text) as { workflow_id: string }).workflow_id;
  });
  return { docs, checks: bus.commands("ValidateWorkflowDraft").length };
}
it("ne transmet pas le fichier précédent pendant la lecture du deuxième", async () => {
  const bus = await mount();
  const finish = pick();
  const pending = screen.queryByText("Lecture du fichier…");
  await apply();
  const before = sent(bus);
  await finish("sud");
  expect(before, "le choix récent prévaut").toEqual({ docs: [], checks: 0 });
  expect(pending).not.toBeNull();
  expect(screen.queryByText("Lecture du fichier…")).toBeNull();
  expect(editor()).toHaveValue(source("sud"));
  await apply();
  expect(sent(bus)).toEqual({ docs: ["wf.sud"], checks: 1 });
});
it("attend un choix explicite après une erreur du deuxième fichier", async () => {
  const bus = await mount();
  await pick()(null);
  expect(screen.getByRole("alert")).toHaveTextContent("Lecture du fichier impossible");
  expect(editor()).toHaveValue(source("nord"));
  await apply();
  expect(sent(bus), "le choix récent prévaut").toEqual({ docs: [], checks: 0 });
  fireEvent.click(screen.getByRole("button", { name: "Utiliser le texte affiché" }));
  expect(sent(bus)).toEqual({ docs: [], checks: 0 });
  await apply();
  expect(sent(bus)).toEqual({ docs: ["wf.nord"], checks: 1 });
});
it.each(["ouest", null])("donne priorité au texte manuel avant la réponse %j", async (value) => {
  const bus = await mount();
  const finish = pick();
  fireEvent.change(editor(), { target: { value: source("manuel") } });
  await finish(value);
  expect(editor()).toHaveValue(source("manuel"));
  expect(screen.queryByTestId("workflow-import-error")).toBeNull();
  await apply();
  expect(sent(bus)).toEqual({ docs: ["wf.manuel"], checks: 1 });
});
it.each(["ouest", null])("l’ancienne réponse %j n’efface pas le troisième choix", async (value) => {
  const bus = await mount();
  const late = pick();
  const current = pick();
  await current("sud");
  await late(value);
  expect(editor()).toHaveValue(source("sud"));
  await apply();
  expect(sent(bus)).toEqual({ docs: ["wf.sud"], checks: 1 });
});
it("une fermeture annule seulement la lecture en attente", async () => {
  const bus = await mount();
  const finish = pick();
  fireEvent.click(screen.getByTestId("workflow-import-json-toggle"));
  await finish("sud");
  fireEvent.click(screen.getByTestId("workflow-import-json-toggle"));
  expect(editor()).toHaveValue(source("nord"));
  expect(submit()).toBeEnabled();
  expect(sent(bus)).toEqual({ docs: [], checks: 0 });
});
it.each([true, false])(
  "une nouvelle lecture après erreur reprend le formulaire, utilisation du fichier %s",
  async (useFile) => {
    const bus = await mount();
    await pick()(null);
    if (useFile) await pick()("relecture");
    else fireEvent.change(editor(), { target: { value: source("relecture") } });
    expect(screen.queryByTestId("workflow-import-error")).toBeNull();
    await apply();
    expect(sent(bus)).toEqual({ docs: ["wf.relecture"], checks: 1 });
  },
);
