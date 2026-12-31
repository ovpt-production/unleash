// SPDX-License-Identifier: Apache-2.0
// T-F019-005. Des objets en mémoire suffisent à la lecture et à la correction.
import { act, fireEvent, render, screen } from "@testing-library/react";
import { expect, it } from "vitest";
import { AutomationDataTools } from "../components/workflows/AutomationDataTools";
import { FixtureTransport } from "../test/fixtureTransport";
import type { CommandReceipt, GuiCommandInput, QueryResponse } from "../ipc/types";
const projectId = "00000000-0000-4000-8000-000000000101";
const revision = "00000000-0000-4000-8000-000000000102";
function reply(result: unknown): QueryResponse {
  return { request_id: projectId, result, watermark: null };
}
function accepted(req: GuiCommandInput): CommandReceipt {
  return {
    receipt_id: projectId,
    command_id: req.command_id,
    aggregate_id: revision,
    new_revision: 1,
    state: "completed",
    accepted_at: "2026-12-01T10:00:00Z",
    event_cursor: { stream_id: projectId, sequence: 1 },
    operation_id: null,
    result_ref: "automation-data:" + revision,
  };
}
const save = () => screen.getByTestId("automation-data-tools-btn-enregistrer-revision-csv-cor");
async function setup() {
  const bus = new FixtureTransport({
    queries: {
      SearchAutomations: reply([]),
      GetProject: reply({ project_id: projectId, name: "Atelier" }),
      GetAutomationDataRevision: reply({ data_revision_id: revision, row_count: 1 }),
    },
    commands: { ImportAutomationData: accepted },
  });
  await act(async () => {
    render(
      <AutomationDataTools
        transport={bus}
        projectId={projectId}
        setAutomationId={() => {}}
        template="template.reconcile-csv"
        goal="Factures"
        parameters={{}}
        modelPolicy="forbidden"
      />,
    );
    await Promise.resolve();
  });
  return bus;
}
import { parseCsvText, validateCsvTable, type CsvColumnType } from "../ipc/csvEditor";
const samples: ReadonlyArray<readonly [CsvColumnType, string, boolean]> = [
  ["currency_code", "EUR", true],
  ["currency_code", " EUR ", false],
  ["currency_code", "", false],
  ["positive_quantity", "", false],
  ["integer_minor_units", " ", false],
  ["non_negative_integer", "", false],
  ["positive_quantity", " 2 ", true],
  ["text", "", true],
  ["identifier_string", "", true],
];
it.each(samples)("contrôle %s pour la cellule présente %j", async (kind, value, ok) => {
  const bus = await setup();
  const csv = "id,amount\nA," + value + "\n";
  const schema = {
    columns: [{ name: "amount", column_type: kind, required: false, unique: false }],
  };
  const issues = validateCsvTable(parseCsvText(csv), schema);
  fireEvent.change(screen.getByLabelText(/Schéma JSON des colonnes/), {
    target: { value: JSON.stringify(schema) },
  });
  fireEvent.change(screen.getByTestId("automation-data-tools-input-item-l2109"), {
    target: { value: csv },
  });
  const flagged = screen.getByLabelText("Cellule L1 amount").getAttribute("aria-invalid");
  const button = save() as HTMLButtonElement;
  const status = screen.queryByText(/Tableau CSV conforme/) !== null;
  expect(
    {
      positions: issues.map((i) => [i.rowIndex, i.colIndex, i.value]),
      flagged,
      available: !button.disabled,
      status,
    },
    "lire la valeur présente selon son type déclaré",
  ).toEqual({
    positions: ok ? [] : [[0, 1, value]],
    flagged: ok ? null : "true",
    available: ok,
    status: ok,
  });
  if (!ok) {
    fireEvent.click(button);
    expect(bus.commands("ImportAutomationData")).toHaveLength(0);
  }
});
it("une colonne absente, une devise vide et une correction ont trois lectures distinctes", async () => {
  const bus = await setup();
  const text = screen.getByTestId("automation-data-tools-input-item-l2109");
  fireEvent.change(text, { target: { value: "id,qty\nA,1\n" } });
  expect(save()).toBeEnabled();
  fireEvent.change(text, { target: { value: "id,qty,currency\nA,1,\n" } });
  expect(
    (save() as HTMLButtonElement).disabled,
    "lire la valeur présente selon son type déclaré",
  ).toBe(true);
  expect(screen.getByTestId("csv-validation-issues")).toHaveTextContent("Code devise ISO");
  fireEvent.change(screen.getByLabelText("Cellule L1 currency"), { target: { value: "EUR" } });
  expect(save()).toBeEnabled();
  await act(async () => {
    fireEvent.click(save());
    await Promise.resolve();
  });
  expect(bus.commands("ImportAutomationData")[0]?.request.payload.source).toEqual({
    kind: "client_upload_inline",
    csv_utf8: "id,qty,currency\nA,1,EUR\n",
  });
});
it("ne rend pas obligatoires les colonnes sans typage déclaré", () => {
  const data = parseCsvText("id,qty,devise\nA,, EUR \n");
  expect(validateCsvTable(data, null)).toEqual([]);
});
