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
const samples: ReadonlyArray<readonly [CsvColumnType, string, string, boolean]> = [
  ["positive_quantity", "12", "0012", false],
  ["integer_minor_units", "+0", "-0", false],
  ["non_negative_integer", "0", "00", false],
  ["integer_minor_units", "9007199254740993", "+9007199254740993", false],
  ["integer_minor_units", "-9223372036854775808", "-09223372036854775808", false],
  ["integer_minor_units", "9007199254740992", "9007199254740993", true],
  ["text", " abc", "abc", true],
  ["identifier_string", "id", "id ", true],
  ["identifier_string", "01", "1", true],
  ["text", "", "", false],
  ["text", "x", "x", false],
];
it.each(samples)(
  "applique la même unicité que le lecteur pour %s %j et %j",
  async (kind, first, second, allowed) => {
    const bus = await setup();
    const csv = "id,value\nA," + first + "\nB," + second + "\n";
    const schema = {
      columns: [{ name: "value", column_type: kind, required: false, unique: true }],
      row_id_column: "id",
    };
    const issues = validateCsvTable(parseCsvText(csv), schema);
    fireEvent.change(screen.getByLabelText(/Schéma JSON des colonnes/), {
      target: { value: JSON.stringify(schema) },
    });
    fireEvent.change(screen.getByTestId("automation-data-tools-input-item-l2109"), {
      target: { value: csv },
    });
    const flagged = screen.getByLabelText("Cellule L2 value").getAttribute("aria-invalid");
    const button = save() as HTMLButtonElement;
    expect(
      {
        positions: issues.map((i) => [i.rowIndex, i.colIndex, i.value]),
        flagged,
        available: !button.disabled,
      },
      "unicité sur la valeur typée",
    ).toEqual({
      positions: allowed ? [] : [[1, 1, second]],
      flagged: allowed ? null : "true",
      available: allowed,
    });
    if (!allowed) {
      fireEvent.click(button);
      expect(bus.commands("ImportAutomationData")).toHaveLength(0);
    }
  },
);
it.each([false, true])(
  "distingue l’identifiant brut et la colonne numérique unique %s",
  (unique) => {
    const result = validateCsvTable(parseCsvText("id\n1\n01\n"), {
      columns: [{ name: "id", column_type: "positive_quantity", required: true, unique }],
      row_id_column: "id",
    });
    expect(result.length, "unicité sur la valeur typée").toBe(unique ? 1 : 0);
  },
);
it("une valeur non numérique reste un diagnostic local", () => {
  const value = validateCsvTable(parseCsvText("id,n\na,3\nb,trois\n"), {
    columns: [{ name: "n", column_type: "positive_quantity", required: true, unique: true }],
  });
  expect(value).toEqual([
    expect.objectContaining({ rowIndex: 1, colIndex: 1, reason: "Entier décimal attendu." }),
  ]);
});
