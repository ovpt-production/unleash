// SPDX-License-Identifier: Apache-2.0
// Contre-audit BARB2-151 (groupe M-UNL2) : « garder une borne manquante explicite » sur les chemins voisins.
import { render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { VisualWorkflowEditor } from "../components/workflows/VisualWorkflowEditor";
import { flattenWorkflowSteps } from "../components/workflows/workflowTierPresets";
import { FixtureTransport } from "../test/fixtureTransport";

const item = { kind: "action", id: "lire" };
const loop = {
  kind: "for_each",
  id: "lignes",
  items: { source: "path", path: "/input/table" },
  body: item,
};
const repeat = {
  kind: "repeat",
  id: "suite",
  until: { op: "exists", path: "/input/done" },
  body: item,
};

function summary(body: unknown) {
  return flattenWorkflowSteps({ body: body as Record<string, unknown> })[0]?.summary;
}
function field(body: unknown, name: string) {
  render(
    <VisualWorkflowEditor
      source={JSON.stringify({ body })}
      projectId={null}
      transport={new FixtureTransport({})}
      selectedPath="/body"
      onSourceChange={vi.fn()}
    />,
  );
  return screen.getByRole<HTMLInputElement>("spinbutton", { name }).value;
}

it("la répétition voisine n’invente pas de borne dans la liste des étapes", () => {
  console.info(`[151] for_each sans borne : « ${String(summary(loop))} »`);
  console.info(`[151] repeat sans borne   : « ${String(summary(repeat))} »`);
  expect(summary(repeat)).not.toMatch(/\d/u);
});

it("l’inspecteur du même bloc ne contredit pas la liste", () => {
  const shown = field(loop, "Nombre maximal d’éléments");
  console.info(`[151] liste : « ${String(summary(loop))} » ; inspecteur : « ${shown} »`);
  expect(shown).toBe("");
});

it("l’inspecteur d’une répétition n’affiche pas une borne absente du document", () => {
  const shown = field(repeat, "Nombre maximal de répétitions");
  console.info(`[151] inspecteur de repeat : « ${shown} »`);
  expect(shown).toBe("");
});
