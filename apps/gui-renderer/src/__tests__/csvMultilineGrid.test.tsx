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

import userEvent from "@testing-library/user-event";
async function readFile(csv: string) {
  await act(async () => {
    fireEvent.change(screen.getByLabelText("Charger un fichier CSV local"), {
      target: { files: [{ text: () => Promise.resolve(csv) }] },
    });
    await Promise.resolve();
  });
}
async function submitted(bus: FixtureTransport) {
  await act(async () => {
    fireEvent.click(save());
    await Promise.resolve();
  });
  const calls = bus.commands("ImportAutomationData");
  expect(calls).toHaveLength(1);
  return calls[0]?.request.payload.source;
}
it.each([
  [",", "\n"],
  [",", "\r\n"],
  [",", "\r"],
  [";", "\r\ncontre\nfin\r"],
  [";", "\n"],
  [";", " "],
] as const)(
  "conserve le texte de la cellule avec %j et %j jusqu’à la révision",
  async (sep, breaks) => {
    const bus = await setup();
    if (sep === ";")
      fireEvent.change(screen.getByLabelText("Profil d'analyse CSV"), {
        target: { value: "csv_semicolon" },
      });
    const head = ["id", "qty", "note"].join(sep) + "\n" + ["article", "2", ""].join(sep);
    const raw = 'café ""été""' + breaks + "reste";
    await readFile(head + '"' + raw + '"\n');
    const field = screen.getByLabelText<HTMLInputElement | HTMLTextAreaElement>("Cellule L1 note");
    const before = field.value;
    const user = userEvent.setup();
    await user.click(field);
    await user.keyboard("{Control>}{End}{/Control}!");
    expect(field).toHaveFocus();
    const source = await submitted(bus);
    expect({ before, source }, "conserver les sauts de ligne de la cellule").toEqual({
      before: 'café "été"' + breaks.replace(/\r\n?/g, "\n") + "reste",
      source: { kind: "client_upload_inline", csv_utf8: head + '"' + raw + '!"\n' },
    });
  },
);
it("une correction voisine préserve les deux lignes de la note", async () => {
  const bus = await setup();
  await readFile('id,qty,note\narticle,2,"nord\r\nsud"\n');
  fireEvent.change(screen.getByLabelText("Cellule L1 qty"), { target: { value: "5" } });
  expect(await submitted(bus)).toEqual({
    kind: "client_upload_inline",
    csv_utf8: 'id,qty,note\narticle,5,"nord\r\nsud"\n',
  });
});
it("permet une nouvelle ligne à la saisie et garde la position du curseur", async () => {
  const bus = await setup();
  const user = userEvent.setup();
  await readFile("id,qty,note\narticle,2,nordsud\n");
  const field = screen.getByLabelText<HTMLInputElement | HTMLTextAreaElement>("Cellule L1 note");
  await user.click(field);
  field.setSelectionRange(4, 4);
  await user.keyboard("{Enter}X");
  expect(
    { value: field.value, focus: document.activeElement === field },
    "conserver les sauts de ligne de la cellule",
  ).toEqual({ value: "nord\nXsud", focus: true });
  expect(await submitted(bus)).toEqual({
    kind: "client_upload_inline",
    csv_utf8: 'id,qty,note\narticle,2,"nord\nXsud"\n',
  });
});
it.each([0, 5, 10])(
  "les fins de lignes mixtes restent intactes pendant l’insertion à l’offset %i",
  async (position) => {
    const bus = await setup();
    const user = userEvent.setup();
    const header = "id,qty,note\narticle,2,";
    const original = "nord\r\nsud\rest\nouest";
    await readFile(header + '"' + original + '"\n');
    const field = screen.getByLabelText<HTMLInputElement | HTMLTextAreaElement>("Cellule L1 note");
    await user.click(field);
    field.setSelectionRange(position, position);
    await user.keyboard("XY");
    const offset = position > 4 ? position + 1 : position;
    const corrected = original.slice(0, offset) + "XY" + original.slice(offset);
    expect(await submitted(bus), "conserver les sauts de ligne de la cellule").toEqual({
      kind: "client_upload_inline",
      csv_utf8: header + '"' + corrected + '"\n',
    });
  },
);

const breaksByName = { CR: "\r", LF: "\n", CRLF: "\r\n" };
const endings = Object.entries(breaksByName);
const pairs = endings.flatMap(([n, first]) =>
  endings.map(([m, second]) => [n + "/" + m, first, second] as const),
);
const note = () => screen.getByLabelText<HTMLInputElement | HTMLTextAreaElement>("Cellule L1 note");
const heading = "id,qty,note\narticle,2,";
it.each(pairs)(
  "après suppression au milieu du couple %s, la note conserve deux retours",
  async (_, first, second) => {
    const bus = await setup();
    await readFile(heading + '"A' + first + "M" + second + 'Z"\n');
    const field = note();
    const user = userEvent.setup();
    await user.click(field);
    field.setSelectionRange(2, 3);
    await user.keyboard("{Delete}");
    const saved = await submitted(bus);
    const expected = first === "\r" && second === "\n" ? "\r\n\n" : first + second;
    expect({ visible: field.value, saved }, "deux retours visibles et transférés").toEqual({
      visible: "A\n\nZ",
      saved: { kind: "client_upload_inline", csv_utf8: heading + '"A' + expected + 'Z"\n' },
    });
  },
);
it.each([",", ";"] as const)("ajoute une ligne vide après CR dans le profil %s", async (sep) => {
  const bus = await setup();
  if (sep === ";")
    fireEvent.change(screen.getByLabelText("Profil d'analyse CSV"), {
      target: { value: "csv_semicolon" },
    });
  const start = heading.replaceAll(",", sep);
  await readFile(start + '"A\rZ"\n');
  const field = note();
  const user = userEvent.setup();
  await user.click(field);
  field.setSelectionRange(2, 2);
  await user.keyboard("{Enter}");
  const visible = field.value;
  const saved = await submitted(bus);
  expect({ visible, saved }, "deux retours visibles et transférés").toEqual({
    visible: "A\n\nZ",
    saved: { kind: "client_upload_inline", csv_utf8: start + '"A\r\n\nZ"\n' },
  });
});
it.each(["\r\n", "\n"] as const)(
  "la zone de texte CSV préserve le voisin et les fins de ligne %j",
  async (end) => {
    const bus = await setup();
    const left = "id,qty,note" + end + 'article,2,"A';
    const right = 'Z"' + end + 'suivant,4,"G\rH"' + end;
    await readFile(left + "\rM\n" + right);
    const field = screen.getByTestId<HTMLTextAreaElement>("automation-data-tools-input-item-l2109");
    const user = userEvent.setup();
    await user.click(field);
    const offset = field.value.indexOf("M");
    expect(offset).toBeGreaterThan(0);
    field.setSelectionRange(offset, offset + 1);
    await user.keyboard("{Backspace}");
    const visible = note().value;
    const saved = await submitted(bus);
    expect({ visible, saved }, "deux retours visibles et transférés").toEqual({
      visible: "A\n\nZ",
      saved: { kind: "client_upload_inline", csv_utf8: left + "\r\n\n" + right },
    });
  },
);
it("une insertion à la jonction reste modifiable au caractère suivant", async () => {
  const bus = await setup();
  await readFile(heading + '"A\rZ"\n');
  const field = note();
  const user = userEvent.setup();
  await user.click(field);
  field.setSelectionRange(2, 2);
  await user.keyboard("{Enter}X");
  const visible = field.value;
  const saved = await submitted(bus);
  expect({ visible, saved }, "deux retours visibles et transférés").toEqual({
    visible: "A\n\nXZ",
    saved: { kind: "client_upload_inline", csv_utf8: heading + '"A\r\n\nXZ"\n' },
  });
});
