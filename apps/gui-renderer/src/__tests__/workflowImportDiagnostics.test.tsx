// SPDX-License-Identifier: Apache-2.0
// T-F014-007. Contrôle de forme avant remise d’un texte importé.
import { fireEvent, render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { WorkflowScaleWorkbench } from "../components/workflows/WorkflowScaleWorkbench";
import { parseImportedWorkflowJson } from "../components/workflows/workflowTierPresets";
const source = {
  schema_version: "unleash.workflow.v1.2",
  workflow_id: "wf.factures",
  version: 7,
  body: { kind: "fail", id: "fin", code: "FIN", message: "Dernière ligne" },
  completion: { success_when: { op: "exists", path: "/results/fin/status" } },
};
const examples = [
  ["vide", " \t\n", "Collez ou chargez"],
  ["syntaxe", '{"workflow_id":', "JSON invalide"],
  ["liste", "[]", "objet JSON racine"],
  ["objet absent", "null", "objet JSON racine"],
  ["famille", JSON.stringify({ ...source, schema_version: "rapport.v1" }), "schema_version"],
  ["version absente", JSON.stringify({ ...source, schema_version: null }), "schema_version"],
  ["identifiant", JSON.stringify({ ...source, workflow_id: "" }), "workflow_id"],
  ["corps", JSON.stringify({ ...source, body: [] }), "body.kind"],
  ["type de nœud", JSON.stringify({ ...source, body: { id: "fin" } }), "body.kind"],
  ["complétion absente", JSON.stringify({ ...source, completion: null }), "completion"],
  ["complétion de type liste", JSON.stringify({ ...source, completion: [] }), "completion"],
] as const;
it.each(examples)("conserve le texte et précise le diagnostic pour %s", (_case, raw, field) => {
  const send = vi.fn();
  render(
    <WorkflowScaleWorkbench
      definition={null}
      sourceText=""
      onUpdateDocument={() => {}}
      onCloneWorkflow={() => {}}
      onImportWorkflowJson={send}
      onDryRun={() => {}}
      dryRunReport={null}
      validationStatusLabel="Lecture"
    />,
  );
  fireEvent.click(screen.getByTestId("workflow-import-json-toggle"));
  const input = screen.getByTestId("workflow-import-textarea");
  fireEvent.change(input, { target: { value: raw } });
  fireEvent.click(screen.getByTestId("workflow-import-submit"));
  expect(send.mock.calls.length, "aucun document incomplet transmis").toBe(0);
  expect(screen.getByRole("alert")).toHaveTextContent(field);
  expect(input).toHaveValue(raw);
  const corrected = JSON.stringify(source);
  fireEvent.change(input, { target: { value: corrected } });
  expect(screen.queryByRole("alert")).toBeNull();
  fireEvent.click(screen.getByTestId("workflow-import-submit"));
  expect(send).toHaveBeenCalledExactlyOnceWith(JSON.stringify(source, null, 2));
  expect(screen.queryByTestId("workflow-import-panel")).toBeNull();
});
it.each(["unleash.workflow.v1", "unleash.workflow.v1.1", "unleash.workflow.v1.2"])(
  "le formatage préserve les valeurs du document %s",
  (schema) => {
    const doc = {
      ...source,
      schema_version: schema,
      notes: [
        "ligne 1\nligne 2",
        "Café « été »",
        "a,b",
        0,
        false,
        null,
        ["id", "01"],
        { text: '"' },
      ],
    };
    const parsed = parseImportedWorkflowJson("\n " + JSON.stringify(doc) + "\t");
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) throw new Error(parsed.error);
    expect(parsed.document).toEqual(doc);
    expect(JSON.parse(parsed.formattedJson)).toEqual(doc);
  },
);
