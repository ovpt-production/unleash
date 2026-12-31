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
import { parseCsvText, serializeCsvTable } from "../ipc/csvEditor";
it.each([",", ";"] as const)("signale les vrais noms répétés avec séparateur %j", async (sep) => {
  const bus = await setup();
  if (sep === ";")
    fireEvent.change(screen.getByLabelText("Profil d'analyse CSV"), {
      target: { value: "csv_semicolon" },
    });
  const results = [];
  for (const headers of ["id,qty,qty", 'id,"qty",qty', "id,qty,id"]) {
    for (const row of ["", "A,1,2\n"]) {
      const text = (headers + "\n" + row).replaceAll(",", sep);
      fireEvent.change(screen.getByTestId("automation-data-tools-input-item-l2109"), {
        target: { value: text },
      });
      const status = screen.queryByTestId("csv-validation-issues")?.textContent ?? "";
      const submit = screen.queryByTestId<HTMLButtonElement>(
        "automation-data-tools-btn-enregistrer-revision-csv-cor",
      );
      if (submit)
        await act(async () => {
          fireEvent.click(submit);
          await Promise.resolve();
        });
      results.push([/dupliqu/i.test(status), Boolean(submit && !submit.disabled)]);
    }
  }
  expect(
    { results, calls: bus.commands("ImportAutomationData").length },
    "des en-têtes distincts avant l’enregistrement",
  ).toEqual({ results: Array.from({ length: 6 }, () => [true, false]), calls: 0 });
  fireEvent.change(screen.getByTestId("automation-data-tools-input-item-l2109"), {
    target: { value: "id,qty,note\nA,1,2\n".replaceAll(",", sep) },
  });
  expect(save()).toBeEnabled();
  expect(screen.queryByTestId("csv-validation-issues")).toBeNull();
});
it.each(["id,qty,QTY", "id,qty, qty ", "id,qty,note"])(
  "préserve les trois noms exacts de %s au changement de quantité",
  (headers) => {
    const table = parseCsvText(headers + "\nA,1,2\n");
    expect(table.headers, "des en-têtes distincts avant l’enregistrement").toEqual(
      headers.split(","),
    );
    expect(serializeCsvTable({ ...table, rows: [["A", "4", "2"]] })).toBe(headers + "\nA,4,2\n");
  },
);
it("un nom constitué d’espaces reste absent", () => {
  expect(() => parseCsvText('id,"  "\nA,1\n')).toThrow(/nom de colonne vide/);
});
