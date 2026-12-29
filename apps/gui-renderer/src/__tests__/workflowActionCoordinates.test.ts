// SPDX-License-Identifier: Apache-2.0
// T-F014-007 / REQ-COMP-003. Lecture du catalogue affiché à l’édition d’une action.
import { it, expect } from "vitest";
import { decodeWorkflowActionCatalogue } from "../components/workflows/visualWorkflowEditorModel";
const id = "demo.data.observe";
const available = {
  operation_id: id,
  operation_version: 1,
  execution_support: "qualified_local_replay",
};
const option = {
  id,
  version: 1,
  executionLabel: "Exécution locale qualifiée",
  unavailableReason: null,
};
const read = (...rows: unknown[]) => decodeWorkflowActionCatalogue({ action_catalogue: rows });

it.each([id, "demo.data.render"])("conserve l’édition réservée à la publication de %s", (other) => {
  const second = {
    operation_id: other,
    operation_version: 2,
    execution_support: "publication_only",
  };
  expect(read(available, second, available), "coordonnées exactes du catalogue").toStrictEqual([
    option,
    { id: other, version: 2, executionLabel: "Publication seulement", unavailableReason: null },
  ]);
});
it("lit la dernière version exacte du fil et son motif indisponible", () => {
  const reason = "Révision locale indisponible.";
  expect(
    read({
      ...available,
      operation_version: Number.MAX_SAFE_INTEGER,
      execution_support: "unavailable",
      unavailable_reason: reason,
    }),
  ).toStrictEqual([
    {
      id,
      version: Number.MAX_SAFE_INTEGER,
      executionLabel: "Exécution indisponible",
      unavailableReason: reason,
    },
  ]);
});
it.each([null, {}, { action_catalogue: null }, { action_catalogue: { items: [] } }])(
  "ne déduit aucune opération d’un catalogue absent ou incomplet, cas %#",
  (value) => {
    expect(decodeWorkflowActionCatalogue(value)).toEqual([]);
  },
);
it.each([
  null,
  [],
  { ...available, operation_id: "" },
  ...[-1, 0, 1.2, "2", Number.MAX_SAFE_INTEGER + 1].map((operation_version) => ({
    ...available,
    operation_version,
  })),
])("ignore la coordonnée incomplète de la ligne %# sans perdre sa voisine", (row) => {
  expect(read(row, available)).toStrictEqual([option]);
});
it("n’attribue aucune qualification locale à un statut non lu", () => {
  expect(read({ ...available, execution_support: undefined })).toEqual([
    { ...option, executionLabel: "Exécution non renseignée" },
  ]);
});
