// SPDX-License-Identifier: Apache-2.0
// T-F005-009. Aucun formulaire n’est envoyé.
import { act, fireEvent, render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { WorkflowRunPreparationFields } from "../components/WorkflowRunPreparationFields";
import { FixtureTransport } from "../test/fixtureTransport";
const project = "00000000-0000-4000-8000-000000000101";
const empty = {
  request_id: project,
  watermark: null,
  result: { project_id: project, items: [], next_cursor: null },
};
const reason = () =>
  screen.getByLabelText<HTMLInputElement | HTMLTextAreaElement>("Motif de sélection");
function write(s: string) {
  fireEvent.change(reason(), { target: { value: s } });
}
async function toggle(next: "avancé" | "guidé") {
  await act(async () => {
    fireEvent.click(
      screen.getByRole("button", {
        name: next === "avancé" ? "Mode avancé" : "Retour à la préparation guidée",
      }),
    );
    await Promise.resolve();
  });
}
function fields() {
  const form = reason().closest("form");
  if (!form) throw new Error("Formulaire attendu");
  return new FormData(form).get("reason");
}
async function mount() {
  const bus = new FixtureTransport({ queries: { ListMissions: empty, ListWorkflows: empty } });
  const submit = vi.fn();
  await act(async () => {
    render(
      <WorkflowRunPreparationFields transport={bus} enabled projectId={project} submit={submit} />,
    );
    await Promise.resolve();
  });
  return submit;
}
it.each(["Factures régionales", "Nord\nSud", "Été\n\nBilan de la tournée"])(
  "conserve le motif guidé %j dans le champ et le formulaire",
  async (text) => {
    const submit = await mount();
    write(text);
    await toggle("avancé");
    expect([reason().value, fields()], "motif partagé entre les deux vues").toEqual([text, text]);
    expect(submit).not.toHaveBeenCalled();
  },
);
it.each(["Correction récente", "", "Sud\nReprise"])(
  "conserve la correction avancée %j en revenant au guidé",
  async (text) => {
    const submit = await mount();
    write("Texte initial");
    await toggle("avancé");
    write(text);
    await toggle("guidé");
    expect(reason().value, "motif partagé entre les deux vues").toBe(text);
    await toggle("avancé");
    expect(fields()).toBe(text);
    expect(submit).not.toHaveBeenCalled();
  },
);
it("une nouvelle saisie guidée devient la référence des deux modes", async () => {
  const submit = await mount();
  write("Nord");
  await toggle("avancé");
  write("Sud");
  await toggle("guidé");
  write("Ouest");
  await toggle("avancé");
  expect(fields()).toBe("Ouest");
  expect(submit).not.toHaveBeenCalled();
});
it("une correction du motif ne remplace pas le JSON ni l’inverse", async () => {
  const submit = await mount();
  write("Période 1");
  await toggle("avancé");
  const text = JSON.stringify({ dossiers: [{ zone: "Québec", lot: 7 }] });
  fireEvent.change(screen.getByLabelText("Données d’entrée (JSON)"), { target: { value: text } });
  write("Période 2");
  await toggle("guidé");
  expect(reason().value, "motif partagé entre les deux vues").toBe("Période 2");
  await toggle("avancé");
  expect(screen.getByLabelText("Données d’entrée (JSON)")).toHaveValue(text);
  expect(fields()).toBe("Période 2");
  expect(submit).not.toHaveBeenCalled();
});
