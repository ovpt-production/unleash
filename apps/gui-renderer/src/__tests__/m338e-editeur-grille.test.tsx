// SPDX-License-Identifier: Apache-2.0
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { expect, it, vi, afterEach } from "vitest";
import { AutomationDataTools } from "../components/workflows/AutomationDataTools";
import { FixtureTransport } from "../test/fixtureTransport";
import type { GuiCommandInput, CommandReceipt } from "../ipc/types";
import { setActiveLocale } from "../i18n";
function present<T>(value: T | null | undefined): T {
  if (value == null) throw new Error("Élément attendu dans le scénario de test.");
  return value;
}

const id = (n: number) => "70000000-0000-4000-8000-" + String(n).padStart(12, "0");
const A = id(1),
  rev = id(2),
  binding = id(3),
  parent = id(4);
const q = (result: unknown) => ({ result, request_id: id(7), watermark: null });
const receipt = (x: GuiCommandInput): CommandReceipt => ({
  aggregate_id: x.aggregate_id,
  command_id: x.command_id,
  receipt_id: id(9),
  state: "completed",
  accepted_at: "2026-07-14T08:00:00Z",
  new_revision: 1,
  result_ref: "automation-data:" + rev,
  operation_id: null,
  event_cursor: { stream_id: id(5), sequence: 18 },
});
const key = (s: string) => "automation-data-tools-" + s;
const get = (s: string) => screen.getByTestId(key(s));
const input = (n: number) => get("input-item-l" + String(n)) as HTMLInputElement;
const btn = (s: string) => get("btn-" + s);
const hit = (s: string) => fireEvent.click(btn(s));
const edit = (el: Element, value: string) => fireEvent.change(el, { target: { value } });
const text = (s: string) => edit(input(2109), s);
const cell = (i: number, col = "qty") => screen.getByLabelText("Cellule L" + String(i) + " " + col);
const lines = (n: number, qty = "5") =>
  "id,qty\n" +
  Array.from({ length: n }, (_, i) => "facture" + String(i + 1) + "," + qty + "\n").join("");
const send = "enregistrer-revision-csv-cor",
  infer = "deduire-les-colonnes-du-fich",
  add = "ajouter-une-ligne-csv",
  back = "page-precedente",
  next = "page-suivante";
const extra = () => fireEvent.click(get("disclosure-options-avancees-schema-liai"));
const issue = () => screen.getByTestId("csv-validation-issues");
const qty = { name: "qty", column_type: "positive_quantity", required: true, unique: false };
const schema = (n: number) =>
  edit(input(2469), JSON.stringify({ columns: [qty], row_id_column: "id", max_rows: n }));
function mount() {
  const bus = new FixtureTransport({
    queries: {
      SearchAutomations: q({ items: [] }),
      GetProject: q({ project_id: A, name: "Factures" }),
      GetAutomationDataRevision: q({
        data_revision_id: rev,
        source_binding_id: binding,
        row_count: 1,
      }),
    },
    commands: { ImportAutomationData: receipt },
  });
  render(
    <AutomationDataTools
      projectId={A}
      transport={bus}
      template="template.reconcile-csv"
      parameters={{}}
      goal="Rapport"
      modelPolicy="forbidden"
      setAutomationId={vi.fn()}
    />,
  );
  return bus;
}
const file = async (name: string, value: string | null) => {
  await act(async () => {
    fireEvent.change(input(1912), {
      target: {
        files: [
          {
            name,
            text: () =>
              value === null
                ? Promise.reject(new Error("Fichier indisponible"))
                : Promise.resolve(value),
          },
        ],
      },
    });
    await Promise.resolve();
  });
};
const save = async (bus: FixtureTransport) => {
  expect(btn(send)).toBeEnabled();
  hit(send);
  await screen.findByTestId("csv-revision-summary");
  expect(bus.commands("ImportAutomationData")).toHaveLength(1);
  return present(bus.commands("ImportAutomationData")[0]).request.payload;
};
afterEach(() => setActiveLocale("fr"));
it("CV01 [48] le plafond du schéma rétabli bloque le dépassement et laisse envoyer exactement la limite", async () => {
  const bus = mount();
  text(lines(2));
  extra();
  schema(1);
  edit(input(1997), "2");
  expect(btn(send)).toBeEnabled();
  hit("utiliser-la-limite-du-schema");
  expect(input(1997)).toHaveValue(null);
  expect(issue()).toHaveTextContent(/max_rows/);
  expect(btn(send)).toBeDisabled();
  text(lines(1));
  const req = await save(bus);
  expect(req.max_rows).toBe(1);
  expect(JSON.parse(String(req.schema_ref))).toEqual({ columns: [qty], row_id_column: "id" });
});
it("CV02 [49] après échec de B, seule la confirmation de conservation permet de soumettre A", async () => {
  const bus = mount();
  await file("a.csv", lines(1));
  await file("b.csv", null);
  expect(btn(send)).toBeDisabled();
  expect(screen.getByTestId("csv-file-read-error")).toHaveTextContent("b.csv");
  hit("conserver-le-contenu-precede");
  expect(screen.queryByTestId("csv-file-read-error")).toBeNull();
  expect((await save(bus)).source).toEqual({ kind: "client_upload_inline", csv_utf8: lines(1) });
});
it.each([200, 201])(
  "CV03 [50 53 54] modification sur la deuxième page de %i lignes, retour en texte et envoi exact",
  async (count) => {
    const bus = mount();
    text(lines(count));
    expect(btn(back)).toBeDisabled();
    hit(next);
    expect(cell(51, "id")).toHaveValue("facture51");
    edit(cell(51), "8");
    hit(back);
    expect(cell(1)).toHaveValue("5");
    hit(next);
    expect(cell(51)).toHaveValue("8");
    if (count === 201) {
      expect(screen.queryByTestId(key("input-item-l2109"))).toBeNull();
      hit("editer-en-texte-brut");
    } else expect(screen.queryByTestId("csv-raw-text-deferred")).toBeNull();
    const expected = lines(count).replace("facture51,5", "facture51,8");
    expect(input(2109)).toHaveValue(expected);
    expect((await save(bus)).source).toEqual({ kind: "client_upload_inline", csv_utf8: expected });
  },
);
it("CV04 [51 56] la déduction depuis un schéma illisible puis valide respecte le nouvel en-tête et la colonne d’identité", async () => {
  const bus = mount();
  text(lines(1));
  extra();
  edit(input(2469), "{");
  expect(issue()).toBeVisible();
  hit(infer);
  expect(JSON.parse(input(2469).value)).toMatchObject({
    columns: [{ name: "id", unique: true }, qty],
    row_id_column: "id",
  });
  text("pays,qty\nFrance,2\n");
  hit(infer + "-2");
  expect(JSON.parse(input(2469).value)).toMatchObject({
    columns: [{ name: "pays" }, qty],
    row_id_column: null,
  });
  expect(
    (JSON.parse(String((await save(bus)).schema_ref)) as { columns: unknown[] }).columns,
  ).toMatchObject([{ name: "pays" }, qty]);
});
it("CV05 [52] réduit et redéploie les 26 erreurs puis répare uniquement la dernière cellule", () => {
  mount();
  text(lines(26, "-1"));
  hit(infer + "-2");
  const n = () => within(issue()).getAllByRole("listitem").length;
  const expand = () => hit("reduire-aux-p0-premieres-ano");
  expect(n()).toBe(25);
  expand();
  expect(n()).toBe(26);
  expect(issue()).toHaveTextContent("26");
  expand();
  expect(n()).toBe(25);
  edit(cell(26), "1");
  expect(n()).toBe(25);
  expect(screen.queryByTestId(key("btn-reduire-aux-p0-premieres-ano"))).toBeNull();
  expect(btn(send)).toBeDisabled();
});
it("CV06 [55 53 54] ajouter la 51e ligne rejoint la deuxième page et l’annulation de son retrait rétablit les deux valeurs", async () => {
  const t = mount();
  text(lines(50));
  hit(add);
  expect(cell(51, "id")).toHaveValue("");
  expect(btn(next)).toBeDisabled();
  edit(cell(51, "id"), "été");
  edit(cell(51), "9");
  hit("retirer");
  expect(cell(1, "id")).toHaveValue("facture1");
  expect(screen.queryByTestId("csv-grid-pagination")).toBeNull();
  hit("annuler-le-retrait");
  expect(cell(51, "id")).toHaveValue("été");
  expect(cell(51)).toHaveValue("9");
  expect((await save(t)).source).toEqual({
    kind: "client_upload_inline",
    csv_utf8: lines(50) + "été,9\n",
  });
});
it("CV07 [57 58 59 60 61] joindre et relire les références de correction puis sélectionner l’identifiant complet au focus", async () => {
  const t = mount();
  text(lines(1));
  extra();
  edit(input(2455), "  correction de juin  ");
  edit(input(2484), " " + binding + " ");
  edit(input(2498), " " + parent + " ");
  expect(await save(t)).toMatchObject({
    correction_provenance_ref: "correction de juin",
    source_binding_id: binding,
    parent_data_revision_ref: parent,
  });
  fireEvent.click(get("disclosure-details-de-la-revision"));
  await waitFor(() => {
    expect(input(2588)).toBeVisible();
  });
  const ref = input(2588);
  expect(ref).toHaveValue(rev);
  expect(ref.readOnly).toBe(true);
  ref.focus();
  expect([ref.selectionStart, ref.selectionEnd]).toEqual([0, rev.length]);
  fireEvent.click(get("disclosure-details-de-la-revision"));
  await waitFor(() => {
    expect(ref).not.toBeVisible();
  });
});
it.each([64, 65])(
  "CV08 [56] déduire un schéma de %i colonnes respecte la limite d’import",
  (count) => {
    mount();
    text(
      Array.from({ length: count }, (_, i) => "champ" + String(i)).join(",") +
        "\n" +
        Array(count).fill("texte").join(",") +
        "\n",
    );
    hit(infer + "-2");
    expect((JSON.parse(input(2469).value) as { columns: unknown[] }).columns).toHaveLength(count);
    if (count === 64) expect(btn(send)).toBeEnabled();
    else expect(btn(send)).toBeDisabled();
  },
);
it("CV09 [55] ajouter une ligne vide dans une colonne unique encode une ligne citée au lieu de l’ignorer", async () => {
  const t = mount();
  text("note\nvalidée\n");
  hit(infer + "-2");
  hit(add);
  expect(cell(2, "note")).toHaveValue("");
  expect((await save(t)).source).toEqual({
    kind: "client_upload_inline",
    csv_utf8: 'note\nvalidée\n""\n',
  });
});
it("CV10 [49 58 59] conserver le fichier précédent après échec doit conserver aussi ses liens de correction", async () => {
  const t = mount();
  await file("a.csv", lines(1));
  extra();
  edit(input(2484), binding);
  edit(input(2498), parent);
  await file("b.csv", null);
  hit("conserver-le-contenu-precede");
  const req = await save(t);
  expect(req.source).toEqual({ kind: "client_upload_inline", csv_utf8: lines(1) });
  expect(req).toMatchObject({ source_binding_id: binding, parent_data_revision_ref: parent });
});
it("CV11 [57] le fichier de remplacement ne doit pas transmettre la provenance du précédent", async () => {
  const t = mount();
  await file("a.csv", lines(1));
  extra();
  edit(input(2455), "A corrigé");
  await file("b.csv", lines(1, "8"));
  const req = await save(t);
  expect(req.source).toEqual({ kind: "client_upload_inline", csv_utf8: lines(1, "8") });
  expect(req.correction_provenance_ref).not.toBe("A corrigé");
});
it("CV12 [54] la mention de pagination doit aussi être traduite sous EN", () => {
  setActiveLocale("en");
  mount();
  text(lines(51));
  hit(next);
  expect(screen.getByTestId("csv-grid-pagination")).not.toHaveTextContent(/ sur 51/);
});
