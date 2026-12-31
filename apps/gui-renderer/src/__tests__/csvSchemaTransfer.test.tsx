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

const quantity = { name: "qty", column_type: "positive_quantity", required: true, unique: false };
const native = { columns: [quantity], row_id_column: "id" };
const documents = [
  { schema: { ...native, max_rows: 2 }, expected: native, count: 2, limit: "" },
  { schema: { ...native, max_rows: 1 }, expected: native, count: 2, limit: "2" },
  { schema: { ...native, max_rows: null }, expected: native, count: undefined, limit: "" },
  {
    schema: { columns: [{ name: "qty", column_type: "positive_quantity" }] },
    expected: { columns: [{ ...quantity, required: false }] },
    count: 5,
    limit: "5",
  },
  {
    schema: { columns: [{ ...quantity, name: " qty " }], row_id_column: " id " },
    expected: native,
    count: 2,
    limit: "2",
  },
  { schema: native, expected: native, count: 2, limit: "2" },
  { schema: { columns: [] }, expected: { columns: [] }, count: 2, limit: "2" },
] as const;
async function prepare(schema: unknown, limit: string) {
  const bus = await setup();
  fireEvent.change(screen.getByLabelText(/Schéma JSON des colonnes/), {
    target: { value: schema === null ? "" : JSON.stringify(schema) },
  });
  fireEvent.change(screen.getByLabelText("Nombre maximal de lignes"), { target: { value: limit } });
  fireEvent.change(screen.getByTestId("automation-data-tools-input-item-l2109"), {
    target: { value: "id,qty\nA,1\nB,2\n" },
  });
  return bus;
}
async function send(bus: FixtureTransport) {
  expect(save()).toBeEnabled();
  await act(async () => {
    fireEvent.click(save());
    await Promise.resolve();
  });
  const calls = bus.commands("ImportAutomationData");
  expect(calls).toHaveLength(1);
  const payload = calls[0]?.request.payload;
  if (!payload) throw new Error("Une donnée d’import est attendue.");
  return payload;
}
it.each(documents)(
  "sérialise la même règle que la grille, cas %#",
  async ({ schema, expected, count, limit }) => {
    const bus = await prepare(schema, limit);
    const payload = await send(bus);
    expect(payload.max_rows).toBe(count);
    const wire = payload.schema_ref;
    expect(typeof wire).toBe("string");
    const actual: unknown = typeof wire === "string" ? JSON.parse(wire) : null;
    expect(actual, "forme du schéma relu par le lecteur CSV").toStrictEqual(expected);
    expect(payload.source).toEqual({
      kind: "client_upload_inline",
      csv_utf8: "id,qty\nA,1\nB,2\n",
    });
  },
);
it("une saisie vide conserve l’import sans schéma", async () => {
  const payload = await send(await prepare(null, ""));
  expect(payload).not.toHaveProperty("schema_ref");
  expect(payload).not.toHaveProperty("max_rows");
});
it("respecte la limite du schéma en l’absence de limite prioritaire", async () => {
  const bus = await prepare({ ...native, max_rows: 1 }, "");
  expect(save()).toBeDisabled();
  expect(screen.getByTestId("csv-validation-issues")).toHaveTextContent(/max_rows/);
  expect(bus.commands("ImportAutomationData")).toHaveLength(0);
});
it.each([
  { ...native, row_id_column: 2 },
  { ...native, extra: "inconnu" },
  { columns: [{ ...quantity, column_type: "count" }] },
  { columns: [{ ...quantity, required: "false" }] },
  { columns: [{ ...quantity, unique: 1 }] },
  { columns: [{ ...quantity, max_rows: 2 }] },
])("signale le champ non reconnu avant d’annoncer un schéma conforme, cas %#", async (schema) => {
  const bus = await prepare(schema, "2");
  expect(
    screen.queryByText(/Tableau CSV conforme/),
    "le schéma contient une propriété non admise",
  ).toBeNull();
  expect(screen.getByTestId("csv-validation-issues")).toHaveTextContent(/Schéma CSV invalide/);
  expect(bus.commands("ImportAutomationData")).toHaveLength(0);
});

import { buildSchemaFromTable, parseCsvSchemaJson, validateCsvTable } from "../ipc/csvEditor";
const named = (name: string) => ({
  name,
  column_type: "positive_quantity" as const,
  required: false,
  unique: false,
});
const parseFor = (schema: unknown, headers: string[]) =>
  parseCsvSchemaJson(JSON.stringify(schema), headers);
it.each([
  ["exact", " note ", ["id", " note "], " note "],
  ["convention SNC-010", "  note  ", ["id", "note"], "note"],
  ["nom littéral parmi deux variantes", " qty ", ["id", "qty", " qty "], " qty "],
  ["nom sans espaces parmi deux variantes", "qty", ["id", "qty", " qty "], "qty"],
  ["unique forme présente", "note", ["id", " note "], " note "],
] as const)("garde la contrainte de la colonne %s", (_label, name, headers, expected) => {
  const schema = parseFor({ columns: [named(name)], row_id_column: "id" }, [...headers]);
  const position = headers.findIndex((x) => x === expected);
  const rows = [headers.map((_h, i) => (i === 0 ? "A" : i === position ? "abc" : "2"))];
  const issues = validateCsvTable({ headers: [...headers], rows }, schema);
  expect(
    { name: schema?.columns[0]?.name, cells: issues.map((i) => [i.colIndex, i.columnName]) },
    "contrainte attachée au nom littéral",
  ).toEqual({ name: expected, cells: [[position, expected]] });
});
it("distingue deux noms de quantité lors de la déduction et de la relecture", () => {
  const table = { headers: [" id ", "qty", " qty "], rows: [["A", "2", "-4"]] };
  const built = buildSchemaFromTable(table);
  const spec = parseFor(built, table.headers);
  expect(
    [spec?.row_id_column, spec?.columns.map((c) => c.name)],
    "contrainte attachée au nom littéral",
  ).toEqual([" id ", table.headers]);
  expect(validateCsvTable(table, spec).map((i) => [i.rowIndex, i.colIndex])).toEqual([[0, 2]]);
});
it("la clé de ligne avec espace ne devient pas celle de la colonne voisine", () => {
  const table = {
    headers: ["id", " id "],
    rows: [
      ["A", "même"],
      ["B", "même"],
    ],
  };
  const schema = parseFor({ columns: [], row_id_column: " id " }, table.headers);
  const errors = validateCsvTable(table, schema);
  expect(
    [schema?.row_id_column, errors.map((i) => [i.rowIndex, i.colIndex])],
    "contrainte attachée au nom littéral",
  ).toEqual([" id ", [[1, 1]]]);
});
it("ne choisit aucune des deux colonnes lorsque le nom saisi est ambigu", () => {
  expect(
    () => parseFor({ columns: [named("  qty  ")] }, ["qty", " qty "]),
    "ambiguïté explicite",
  ).toThrow(/ambigu/i);
});
it("la colonne facultative note garde son type après modification de la première ligne", async () => {
  const bus = await setup();
  const schema = { columns: [named(" note ")] };
  fireEvent.change(screen.getByLabelText(/Schéma JSON des colonnes/), {
    target: { value: JSON.stringify(schema) },
  });
  fireEvent.change(screen.getByTestId("automation-data-tools-input-item-l2109"), {
    target: { value: "id, note \nA,abc\n" },
  });
  expect(save()).toBeDisabled();
  expect(bus.commands("ImportAutomationData")).toHaveLength(0);
});

const positive = named("note");
const free = { ...positive, column_type: "text" as const };
it.each([
  ["quantité puis texte", [positive, free]],
  ["texte puis quantité", [free, positive]],
  ["noms rattachés au même en-tête", [named(" note "), free]],
] as const)("contrôle chaque déclaration de la même colonne, %s", (_label, columns) => {
  const table = { headers: ["id", "note"], rows: [["A", "abc"]] };
  const schema = parseFor({ columns }, table.headers);
  expect(
    validateCsvTable(table, schema).map((e) => [e.rowIndex, e.colIndex]),
    "chaque règle reste appliquée",
  ).toEqual([[0, 1]]);
  expect(validateCsvTable({ ...table, rows: [["A", "7"]] }, schema)).toEqual([]);
});
it("deux contraintes sur une même clé ne comptent pas deux fois la ligne", () => {
  const table = { headers: ["note"], rows: [["7"], ["8"]] };
  const schema = parseFor({ columns: [positive, free], row_id_column: "note" }, table.headers);
  expect(validateCsvTable(table, schema)).toEqual([]);
  const issues = validateCsvTable({ ...table, rows: [["7"], ["7"]] }, schema);
  expect(issues.map((e) => [e.rowIndex, e.colIndex])).toEqual([[1, 0]]);
});
it("la première des deux contraintes reste active dans la grille", async () => {
  const bus = await setup();
  fireEvent.change(screen.getByLabelText(/Schéma JSON des colonnes/), {
    target: { value: JSON.stringify({ columns: [positive, free] }) },
  });
  fireEvent.change(screen.getByTestId("automation-data-tools-input-item-l2109"), {
    target: { value: "id,note\nA,abc\n" },
  });
  expect((save() as HTMLButtonElement).disabled, "chaque règle reste appliquée").toBe(true);
  expect(bus.commands("ImportAutomationData")).toHaveLength(0);
  fireEvent.change(screen.getByLabelText("Cellule L1 note"), { target: { value: "7" } });
  expect(save()).toBeEnabled();
});
