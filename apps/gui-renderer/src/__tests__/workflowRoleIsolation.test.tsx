// SPDX-License-Identifier: Apache-2.0
// T-F014-007 / T-F006-002. L’éditeur modifie le rôle de la seule tâche demandée.
import { useState } from "react";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it } from "vitest";
import { VisualWorkflowEditor } from "../components/workflows/VisualWorkflowEditor";
import { FixtureTransport } from "../test/fixtureTransport";

const project = "00000000-0000-4000-8000-000000000101";
const reader = { mode: "fixed", role: { id: "role.lecture", version: 1 } };
const checker = { mode: "fixed", role: { id: "role.controle", version: 2 } };
function task(id: string, binding = "reader") {
  return {
    id,
    kind: "task",
    task_type: "execute_skill",
    binding,
    scope_key: "book",
    inputs: {},
    timeout_seconds: 30,
    max_attempts: 1,
  };
}
async function edition(
  steps: Record<string, unknown>[],
  others: Record<string, typeof reader> = {},
  insertStop = false,
) {
  const response = (result: unknown) => ({ request_id: project, watermark: null, result });
  const transport = new FixtureTransport({
    queries: {
      SearchRoles: response({
        items: [reader.role, checker.role].map((role) => ({ ...role, status: "published" })),
      }),
      GetRoleVersion: ({ payload }) =>
        response({
          id: payload.role_id,
          version: payload.version,
          entry_kind: "role",
          namespace: project,
          scope_kind: "project",
          version_id: "00000000-0000-4000-8000-000000000102",
          content_hash: "sha256:" + "a".repeat(64),
        }),
    },
  });
  const source = {
    schema_version: "unleash.workflow.v1.2",
    workflow_id: "wf.catalog",
    name: "Lecture",
    version: 1,
    description: "Lecture du livre.",
    bindings: { reader, ...others },
    model_policy: "allowed_bounded",
    budget: {
      max_duration_seconds: 300,
      max_step_activations: 100,
      max_llm_calls: 2,
      max_output_tokens: 500,
      max_cost_microusd: 300,
      max_agent_executions: 2,
      max_concurrent_action_executions: 2,
    },
    body: { id: "book", kind: "sequence", steps },
    completion: { success_when: { op: "exists", path: "/input/note" } },
  };
  let text = JSON.stringify(source);
  function Editor() {
    const [document, setDocument] = useState(text);
    return (
      <VisualWorkflowEditor
        source={document}
        projectId={project}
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
  const first = screen.getAllByRole("button", { name: / · Étape agent/ })[0];
  if (!first) throw new Error("Étape initiale introuvable");
  await user.click(first);
  const panel = within(screen.getByRole("dialog", { name: "Configurer l’étape" }));
  if (insertStop) {
    await user.click(panel.getByRole("button", { name: "Insérer une étape après" }));
    await user.click(screen.getByRole("button", { name: /^Arrêt explicite/ }));
    expect(screen.queryByRole("button", { name: /^Sud · Étape agent/ })).toBeNull();
  }
  await user.click(panel.getByRole("button", { name: "Afficher les choix pour Rôle de l’étape" }));
  await user.click(await screen.findByRole("option", { name: "Role controle" }));
  expect(panel.getByRole("combobox", { name: "Rôle de l’étape" })).toHaveValue("Role controle");
  const read = () =>
    JSON.parse(text) as {
      bindings: Record<string, typeof reader>;
      body: { steps: { id: string; binding: string }[] };
    };
  return { user, read, source, text: () => text };
}
const stop = { id: "fin", kind: "fail", code: "STOP", message: "Arrêt à vérifier." };
it.each(["ajouté", "présent", "absent"])(
  "le rôle de Sud reste intact avec un arrêt intermédiaire %s",
  async (variant) => {
    const { read, user } = await edition(
      [task("nord"), ...(variant === "présent" ? [stop] : []), task("sud")],
      {},
      variant === "ajouté",
    );
    if (variant !== "absent") {
      expect(screen.queryByRole("button", { name: /^Sud · Étape agent/ })).toBeNull();
      await user.click(screen.getByRole("button", { name: /^(?:Fin|Step 1) · Arrêt déclaré/ }));
      await user.click(screen.getByRole("button", { name: "Supprimer l’étape" }));
      await user.click(screen.getByRole("button", { name: "Confirmer la suppression" }));
    }
    await user.click(screen.getByRole("button", { name: /^Sud · Étape agent/ }));
    const doc = read();
    const id = doc.body.steps[0]?.binding ?? "";
    expect(doc.bindings[id]).toEqual(checker);
    expect(doc.body.steps).toEqual([task("nord", id), task("sud")]);
    expect(doc.bindings.reader, "la seconde tâche garde sa propre version de rôle").toStrictEqual(
      reader,
    );
    expect(screen.getByRole("combobox", { name: "Rôle de l’étape" })).toHaveValue("Role lecture");
  },
);
it("un champ métier nommé binding ne réserve pas une liaison de rôle", async () => {
  const only = { ...task("nord"), inputs: { archive: { kind: "task", binding: "reader" } } };
  const { read, source } = await edition([only, stop]);
  expect(read()).toStrictEqual({ ...source, bindings: { reader: checker } });
});
