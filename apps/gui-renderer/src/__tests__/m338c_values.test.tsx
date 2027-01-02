// SPDX-License-Identifier: Apache-2.0
import { expect, it } from "vitest";
import {
  decodeProcesses,
  decodeRecovery,
  decodeTerminalLog,
  formatPlainTerminalLog,
  formatProcessObservationTime,
  formatProcessState,
  isActiveProcessState,
  processSessionOptions,
} from "../spaces/terminals/terminalReads";
import {
  parseCsvSchemaJson,
  parseCsvText,
  serializeCsvTable,
  validateCsvTable,
  buildSchemaFromTable,
  DEFAULT_CSV_SCHEMA,
} from "../ipc/csvEditor";
import { buildSendTerminalInputCommand } from "../ipc/terminalInput";
const one = "77000000-0000-4000-8000-000000000001";
const two = "77000000-0000-4000-8000-000000000002";
const three = "77000000-0000-4000-8000-000000000003";
it("terminal / distinguish two sessions with similar paths, shared raw IDs and compact prefixes", () => {
  const rows = decodeProcesses({
    processes: [
      {
        terminal_id: one,
        process_run_uuid: two,
        cwd_canonical: "/a/Projet/",
        state: "prepared",
        resource_fence: 7,
      },
      { process_run_uuid: one, cwd_canonical: "D:\\b\\Projet", state: "live", fence: 3 },
      { terminal_id: three, cwd_canonical: "/c/" + three, state: "suspect" },
      { process_run_uuid: "short-2", cwd_canonical: "/z/Projet", state: "unknown" },
      { process_run_uuid: "short-1", worktree: "/d/Projet", state: "detached" },
      { terminal_id: "malformed", state: "exited" },
    ],
  });
  const options = processSessionOptions(rows);
  expect(new Set(options.map((o) => o.label)).size).toBe(6);
  expect(options.map((o) => o.value)).toEqual([two, one, "proc-2", "short-2", "short-1", "proc-5"]);
  expect(options[0]?.label).toContain("Projet");
  expect(rows[5]?.terminalId).toBeNull();
  expect(rows[0]?.controlRevision).toBe(7);
  expect(rows[2]?.label).toBeNull();
  expect(
    rows.filter((row) => isActiveProcessState(row.state)).map((row) => row.processRunUuid),
  ).toEqual([one]);
  expect(isActiveProcessState("running")).toBe(true);
  expect(formatProcessState("unknown")).not.toBe(formatProcessState("prepared"));
});
it("terminal / UTC timestamps survive signed epoch values but invalid dates are absent", () => {
  expect(formatProcessObservationTime(-1)?.label).toBe("1969-12-31 23:59:59.999 UTC");
  expect(formatProcessObservationTime(null)).toBeNull();
  expect(formatProcessObservationTime(9e99)).toBeNull();
});
it("terminal / ANSI preview handles carriage returns, tabs, colors and incomplete titles", () => {
  for (const [text, expected] of [
    ["\u001b[32mRéussi\u001b[0m\r\n\t2", "Réussi\n\t2"],
    ["\u001b]0;title\u0007a\u001b]1;name\u001b\\b", "ab"],
    ["x\u001b7y\u001b8z\u001b", "xyz"],
    ["abc\u001b[31", "abc"],
    ["abc\u001b]ignored\u001b", "abc"],
    ["a\u001b]x\u001b!ignored\u0007b\u007f", "ab"],
  ] as const)
    expect(formatPlainTerminalLog([text])).toBe(expected);
});
it("terminal / legacy projections, text and byte pages keep the byte cursor independent of the segment counter", () => {
  expect(decodeTerminalLog({ text: "", next_offset: 4 })).toMatchObject({
    lines: [],
    nextOffset: 4,
  });
  expect(
    decodeTerminalLog({ lines: ["texte", { count: 2 }], log: { next_offset: 42 } }),
  ).toMatchObject({ lines: ["texte", '{"count":2}'], nextOffset: 42 });
  expect(
    decodeTerminalLog({
      log: { segments: [null, {}, { bytes: [null, 1.3, 65, 66, 10, 67], end_offset: 4 }] },
    }),
  ).toEqual({ offset: 0, lines: ["AB", "C"], nextOffset: 4 });
  expect(decodeTerminalLog({ log: { segments: [] } }).lines).toEqual([]);
  expect(
    decodeTerminalLog({
      log: { segments: [{ bytes: [65], end_offset: 40 }], volatile_head_offset: 40 },
    }).nextOffset,
  ).toBeNull();
  expect(
    decodeTerminalLog({
      log: { segments: [{ bytes: [65], end_offset: 40 }], volatile_head_offset: 41 },
    }).nextOffset,
  ).toBe(40);
  expect(() => decodeTerminalLog({ log: {} })).toThrow();
});
it("terminal / only unresolved recovery affordances with a known action are listed", () => {
  const rows = decodeRecovery({
    pending_unknown_actions: [
      { action_id: one, state: "completed" },
      { state: "outcome_unknown" },
      {
        action_id: two,
        state: "outcome_unknown",
        revision: 9,
        reason: "réponse manquante",
        project_id: three,
      },
    ],
  });
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({
    actionId: two,
    revision: 9,
    reason: "réponse manquante",
    projectId: three,
  });
});
it("terminal / avoid invalid input and preserve non-ASCII command byte counts", () => {
  const args = {
    projectId: one,
    terminalId: two,
    processRunUuid: three,
    leaseId: one,
    fence: 3,
    controlRevision: 2,
    inputSeq: 5,
    inputText: "été",
  };
  const cmd = buildSendTerminalInputCommand(args);
  expect(cmd?.payload.payload_bytes).toEqual([195, 169, 116, 195, 169, 10]);
  for (const invalid of [
    { projectId: null },
    { leaseId: null },
    { terminalId: undefined },
    { terminalId: "X" },
    { inputSeq: 0 },
    { inputText: " " },
  ])
    expect(buildSendTerminalInputCommand({ ...args, ...invalid })).toBeNull();
});
it.each([0, -1, 10001, 1.5, "7"])("CSV / reject an invalid max_rows %s", (max_rows) => {
  expect(() => parseCsvSchemaJson(JSON.stringify({ columns: [], max_rows }))).toThrow();
});
it("CSV / reject invalid column definitions and preserve exact header identity", () => {
  for (const schema of [
    null,
    [],
    "bad",
    {},
    { columns: [null] },
    { columns: [2] },
    { columns: [{}] },
    { columns: [{ name: "a", column_type: "invalid" }] },
    { columns: [{ name: "a", required: 1 }] },
    { columns: [{ name: "a", unique: 0 }] },
    { columns: [], row_id_column: 3 },
    { columns: [{ name: "a", extra: true }] },
  ]) {
    expect(() => parseCsvSchemaJson(JSON.stringify(schema))).toThrow();
  }
  const restored = parseCsvSchemaJson(
    JSON.stringify({ columns: [{ name: "a" }], max_rows: 10000 }),
    [" a "],
  );
  expect(restored?.columns[0]).toMatchObject({ name: " a ", column_type: "text" });
  expect(restored?.max_rows).toBe(10000);
  expect(() =>
    parseCsvSchemaJson(JSON.stringify({ columns: [{ name: "a" }] }), [" a ", " a"]),
  ).toThrow();
});
it("CSV / optional blank records, header-only input and multiline quoted values round-trip", () => {
  for (const separator of [",", ";"] as const) {
    const table = {
      headers: ["note"],
      rows: [[""], ["a,b;c"], ['"Éligible"'], ["première\r\nseconde"], [""]],
    };
    expect(parseCsvText(serializeCsvTable(table, separator), separator)).toEqual(table);
    expect(parseCsvText("\uFEFFnote\n\n\n")).toEqual({ headers: ["note"], rows: [] });
    expect(parseCsvText('note\n""').rows).toEqual([[""]]);
    expect(parseCsvText("a,b\n,").rows).toEqual([["", ""]]);
    expect(serializeCsvTable({ headers: ["id"], rows: [[]] }, separator)).toBe('id\n""\n');
    expect(serializeCsvTable({ headers: ["id", "qty"], rows: [["A"]] }, separator)).toBe(
      "id" + separator + "qty\nA" + separator + "\n",
    );
  }
  for (const invalid of [
    "a,b\n1",
    "id,id\n1,2",
    "a,  \nx,y",
    'note\n"mal fermé',
    'note\n"a"b',
    " ",
    "a\rx",
  ])
    expect(() => parseCsvText(invalid)).toThrow();
});
it("CSV / schema inference keeps literal IDs and the signed integer domain", () => {
  const data = parseCsvText(
    " ID ,stock,count,amount,montant,quantité,devise,commentaire\nA,0,1,-1,5,3,EUR,été\n",
  );
  const schema = buildSchemaFromTable(data);
  expect(schema.row_id_column).toBe(" ID ");
  expect(schema.columns.map((x) => x.column_type)).toEqual([
    "identifier_string",
    "non_negative_integer",
    "non_negative_integer",
    "integer_minor_units",
    "integer_minor_units",
    "positive_quantity",
    "currency_code",
    "text",
  ]);
  expect(validateCsvTable(data, schema)).toHaveLength(0);
  expect(buildSchemaFromTable({ headers: ["sku"], rows: [] }).row_id_column).toBeNull();
  const issues = validateCsvTable(
    { headers: ["id", "qty"], rows: [["1"], [], ["1", "-1"]] },
    DEFAULT_CSV_SCHEMA,
  );
  expect(issues.map((x) => [x.rowIndex, x.columnName])).toEqual([
    [0, "qty"],
    [1, "id"],
    [1, "qty"],
    [2, "id"],
    [2, "qty"],
  ]);
});
