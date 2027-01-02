// SPDX-License-Identifier: Apache-2.0
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it } from "vitest";
import { AutomationsSpace } from "../spaces/AutomationsSpace";
import type { GuiCommandInput, CommandReceipt } from "../ipc/types";
import { FixtureTransport } from "../test/fixtureTransport";
const id = (n: number) => "66000000-0000-4000-8000-" + String(n).padStart(12, "0");
const project = id(1);
const q = (result: unknown) => ({ result, request_id: id(6) });
function receipt(c: GuiCommandInput): CommandReceipt {
  return {
    command_id: c.command_id,
    receipt_id: id(7),
    state: "completed",
    aggregate_id: c.aggregate_id,
    event_cursor: { stream_id: id(8), sequence: 9 },
    accepted_at: "2027-01-01T00:00:00Z",
    new_revision: c.expected_revision + 1,
    operation_id: null,
    result_ref: "guided-draft:" + c.aggregate_id,
  };
}
const previous = location.href;
beforeEach(() => {
  history.replaceState(null, "", "/workflows?tab=automations");
});
afterEach(() => {
  history.replaceState(null, "", previous);
});
const input = () => screen.getByTestId("automation-inline-csv-input");
const sources = () => screen.getByTestId<HTMLTextAreaElement>("automations-input-item-l2763").value;
const status = () => screen.getByTestId("automation-inline-csv-status");
const next = "enregistrer-et-continuer";
async function hit(name: string) {
  await act(async () => {
    fireEvent.click(screen.getByTestId("automations-btn-" + name));
    await Promise.resolve();
  });
}
async function load() {
  const bus = new FixtureTransport({
    queries: {
      ListGuidedTemplates: q([
        { template_id: "template.reconcile-csv", mode: "forbidden", version: 1, status: "ready" },
      ]),
      GetProject: (r) =>
        q({ project_id: r.project_id, name: "Comptabilité", sources: [], repositories: [] }),
      GetGuidedSetupDraft: (r) =>
        q({ draft_id: r.payload.draft_id, revision: 1, state: "draft", project_id: r.project_id }),
      SearchAutomations: q({ items: [] }),
    },
    commands: { CreateGuidedSetupDraft: receipt, SaveGuidedSetupDraft: receipt },
  });
  const panel = (pid: string) => (
    <AutomationsSpace transport={bus} projectId={pid} showParityDrawer={false} />
  );
  const view = render(panel(project));
  await screen.findByText("Rapprocher deux fichiers CSV");
  await hit(next);
  expect(input()).toBeEnabled();
  return {
    bus,
    change: (pid: string) => {
      view.rerender(panel(pid));
    },
  };
}
function submitFile(file: File) {
  fireEvent.change(input(), { target: { files: [file] } });
}
async function upload(data: string, name = "piece.csv") {
  const file = new File([data], name, { type: "text/csv" });
  Object.defineProperty(file, "text", { value: () => Promise.resolve(data) });
  await act(async () => {
    submitFile(file);
    await Promise.resolve();
  });
}
for (const [code, description, name, content, rows, cols] of [
  ["CV01", "virgules et fins de ligne Windows", "table.csv", "A,B\r\n1,2\r\n3,4\r\n", 2, 2],
  ["CV02", "point-virgule et accents", "été.csv", "Élément;Prix;Unité\nLait;2;L", 1, 3],
  [
    "CV03",
    "tabulations dans une extension annoncée",
    "extrait.tsv",
    "Nom\tQté\tHT\nCafé\t3\t5",
    1,
    3,
  ],
  [
    "CV04",
    "titre contenant une virgule protégée",
    "devis.csv",
    '"Nom, prénom",Montant\n"Zoé, Martin",50',
    1,
    2,
  ],
  ["CV05", "cellule multiligne", "texte.csv", 'Compte,Commentaire\n1,"Début\nfin"\n', 1, 2],
  [
    "CV06",
    "point-virgule à l’intérieur d’une colonne entre guillemets",
    "mixte.csv",
    '"Nom; prénom",Prix,Unité\n"Zoé; Martin",5,L',
    1,
    3,
  ],
] as const) {
  it(code + " · Le résumé calcule les dimensions logiques, " + description, async () => {
    await load();
    await upload(content, name);
    expect(status()).toHaveTextContent(name);
    expect(sources()).toContain("csv://" + name);
    expect(status().textContent).toContain(String(rows) + " lignes, " + String(cols) + " colonnes");
  });
}
for (const [code, description, content] of [
  ["CV07", "ligne d’en-tête seule", "A,B\n"],
  ["CV08", "en-tête vide", ",,\nA,B,C"],
  ["CV09", "ligne de données plus courte", "Nom,Quantité,Devise\nAlex,2"],
  ["CV10", "guillemet jamais refermé", 'Nom,Quantité\n"Milan,2'],
  ["CV11", "ligne comportant un champ de trop", "Nom,Quantité\nAlex,2,EUR"],
] as const) {
  it(code + " · Ne pas marquer comme valide un fichier avec " + description, async () => {
    await load();
    await upload(content);
    expect([status().textContent.includes("CSV validé"), sources().includes("piece.csv")]).toEqual([
      false,
      false,
    ]);
  });
}
it("CV12 · La lecture de secours dans FileReader ajoute une source une seule fois après une seconde sélection identique", async () => {
  const { bus } = await load();
  const file = new File(["A,B\n1,2"], "atelier.csv", { type: "text/csv" });
  submitFile(file);
  await screen.findByTestId("automation-inline-csv-status");
  await upload("A,B\n1,2", "atelier.csv");
  expect(sources()).toBe("csv://atelier.csv");
  await hit(next + "-2");
  expect(bus.commands("SaveGuidedSetupDraft")[0]?.request.payload.sources).toEqual([
    "csv://atelier.csv",
  ]);
});
it("CV13 · Deux fichiers de même nom et de contenus différents nécessitent une distinction ou une alerte", async () => {
  const { bus } = await load();
  await upload("Lot,Montant\n01,50");
  const first = sources();
  await upload("Lot,Montant\n11,99");
  const warned = screen.queryByRole("alert") !== null;
  const second = sources();
  await hit(next + "-2");
  const write = bus.commands("SaveGuidedSetupDraft")[0]?.request.payload;
  const hasDurableImport = bus.commands("ImportAutomationData").length > 0;
  expect([
    first === second,
    JSON.stringify(write?.sources) === JSON.stringify([first]),
    warned,
    hasDurableImport,
  ]).not.toEqual([true, true, false, false]);
});
it("CV14 · Une nouvelle préparation ne doit pas conserver la bande de validation d’un ancien CSV", async () => {
  await load();
  await upload("Nom,Montant\nZ,10", "ancienne.csv");
  await hit("nouvelle-preparation");
  await hit("abandonner-et-creer-une-nouv");
  await hit(next);
  expect(sources()).not.toContain("ancienne.csv");
  expect(
    screen.queryByTestId("automation-inline-csv-status")?.textContent.includes("ancienne.csv") ??
      false,
  ).toBe(false);
});
it("CV15 · Une lecture interrompue par un changement de projet n’ajoute pas de fichier au projet suivant", async () => {
  const { bus, change } = await load();
  let finish!: (s: string) => void;
  const pending = new Promise<string>((resolve) => {
    finish = resolve;
  });
  const file = new File([], "source-projet-A.csv");
  Object.defineProperty(file, "text", { value: () => pending });
  submitFile(file);
  change(id(9));
  await waitFor(() => {
    expect(screen.getByTestId("automations-btn-" + next)).toBeEnabled();
  });
  await hit(next);
  expect(bus.commands("CreateGuidedSetupDraft").at(-1)?.request.project_id).toBe(id(9));
  expect(sources()).toBe("");
  await act(async () => {
    finish("A,B\n1,2");
    await pending;
  });
  expect(sources()).toBe("");
});
