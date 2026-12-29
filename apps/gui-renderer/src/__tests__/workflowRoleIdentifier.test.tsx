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
const stem = "lecture.".repeat(15);
it.each([
  ["123", stem + "abc", false],
  ["124", stem + "abcd", false],
  ["128", stem + "abcdefgh", false],
  ["point", stem + "ab.c", false],
  ["tiret", stem + "ab-c", false],
  ["collision", stem + "abc", true],
  ["court", "nord", true],
] as const)("détache la liaison partagée avec une clé valide · %s", async (_label, id, busy) => {
  const occupied = busy ? { ["role." + id]: reader } : {};
  const { read, source } = await edition([task(id), task("sud")], occupied);
  const doc = read();
  const chosen = doc.body.steps[0]?.binding ?? "";
  expect(chosen, "identifiant du rôle dans la limite de 128 caractères").toMatch(
    /^(?=.{1,128}$)[a-z0-9]+(?:[._-][a-z0-9]+)*$/u,
  );
  expect(Object.hasOwn(source.bindings, chosen)).toBe(false);
  expect(doc).toStrictEqual({
    ...source,
    bindings: { ...source.bindings, [chosen]: checker },
    body: { ...source.body, steps: [task(id, chosen), task("sud")] },
  });
  if (!busy && id.length <= 123) expect(chosen).toBe("role." + id);
  if (id === "nord") expect(chosen).toBe("role.nord.1");
});
it("un nom long ne demande aucune liaison nouvelle si la tâche est seule", async () => {
  const id = stem + "abcdefgh";
  const { read, source } = await edition([task(id)]);
  expect(read()).toStrictEqual({ ...source, bindings: { reader: checker } });
});
