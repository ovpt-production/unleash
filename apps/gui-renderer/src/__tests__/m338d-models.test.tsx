// SPDX-License-Identifier: Apache-2.0
import { fireEvent, render, screen, within } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { CloudProviderProfileForm } from "../components/CloudProviderProfileForm";
import { ModelCostComparisonChart } from "../components/charts/ModelCostComparisonChart";
import {
  findPresetByIdOrKind,
  estimateModelUsdPerMillion,
  inferModelCapabilities,
  PROVIDER_WIZARD_PRESETS,
} from "../components/ui/modelCatalog";
import {
  buildAgentTree,
  buildEventPage,
  buildTenThousandLineDiff,
  demoEventWindows,
} from "../data/m0Fixtures";
import { I18nProvider, setActiveLocale } from "../i18n";
import type { ProviderProfileRow } from "../ipc/providerProfileViews";
import { RuntimeContext, useRuntimeContext } from "../ipc/runtimeContext";
import { FixtureTransport } from "../test/fixtureTransport";

const choices = [
  { code: "MO1", provider: "openai", model: "gpt-6-luna", input: 0.1, output: 0.5 },
  { code: "MO2", provider: "anthropic", model: "claude-haiku-5-5", input: 0.8, output: 4 },
  {
    code: "MO3",
    provider: "google_gemini",
    model: "gemini-3.5-flash-lite",
    input: 0.3,
    output: 2.5,
  },
];
const formPrefix = "cloud-provider-profile-form-";
const control = (id: string) => screen.getByTestId(formPrefix + id);
function form(transport: FixtureTransport, only = false) {
  return <ContextForm bus={transport} only={only} />;
}
function ContextForm({ bus, only }: { bus: FixtureTransport; only: boolean }) {
  const runtime = useRuntimeContext();
  return (
    <RuntimeContext.Provider value={{ ...runtime, localOnlyEnforced: only }}>
      <CloudProviderProfileForm
        transport={bus}
        scope={null}
        onSaved={vi.fn()}
        suggestedModels={[]}
      />
    </RuntimeContext.Provider>
  );
}
function change(id: string, value: string) {
  fireEvent.change(control(id), { target: { value } });
}
const pick = (provider: string) => {
  change("select-item-l806", provider);
};

it.each(choices)(
  "$code · L’assistant et le formulaire proposent le même modèle économique pour $provider",
  ({ provider, model, input, output }) => {
    render(form(new FixtureTransport({})));
    pick(provider);
    fireEvent.click(screen.getByRole("button", { name: model }));
    expect(control("field-modele-input")).toHaveValue(model);
    expect(estimateModelUsdPerMillion(model, "cloud")).toEqual({ input, output, estimated: true });
    expect(inferModelCapabilities(model)).toContain("tools");
    expect(findPresetByIdOrKind(provider)?.models.map((entry) => entry.id)).toContain(model);
  },
);
it("MO4 · Vertex calcule l’adresse à chaque changement de projet et de région puis libère la saisie manuelle", () => {
  render(form(new FixtureTransport({})));
  pick("google_vertex");
  change("input-region-vertex-ai", "us-central1");
  expect(control("input-item-l873")).toHaveValue(
    "https://us-central1-aiplatform.googleapis.com/v1/projects/PROJECT/locations/us-central1/publishers/google",
  );
  change("input-item-l828", "  atelier-112  ");
  expect(control("input-item-l873")).toHaveValue(
    "https://us-central1-aiplatform.googleapis.com/v1/projects/atelier-112/locations/us-central1/publishers/google",
  );
  change("input-region-vertex-ai", "");
  expect(control("input-item-l873")).toHaveValue(
    "https://europe-west4-aiplatform.googleapis.com/v1/projects/atelier-112/locations/europe-west4/publishers/google",
  );
  change("input-item-l873", "https://atelier.example.test/v1");
  expect(control("input-item-l873")).toHaveValue("https://atelier.example.test/v1");
  change("field-modele-input", "modele-personnalise");
  expect(control("field-modele-input")).toHaveValue("modele-personnalise");
  pick("openai");
  expect(control("field-modele-input")).toHaveValue("");
  expect(control("input-item-l873")).toHaveValue("https://api.openai.com/v1");
  expect(screen.queryByTestId(formPrefix + "input-item-l828")).toBeNull();
});
it("MO5 · Le fournisseur de repli ne garde pas les réglages du précédent lorsque la liste se réduit", () => {
  const bus = new FixtureTransport({});
  const view = render(form(bus));
  pick("anthropic");
  fireEvent.click(screen.getByRole("button", { name: "claude-haiku-5-5" }));
  const previous = (control("input-item-l873") as HTMLInputElement).value;
  view.rerender(form(bus, true));
  const selected = (control("select-item-l806") as HTMLSelectElement).value;
  expect(selected).not.toEqual("anthropic");
  expect(selected).not.toEqual("");
  expect([
    (control("field-modele-input") as HTMLInputElement).value,
    (control("input-item-l873") as HTMLInputElement).value === previous,
  ]).toEqual(["", false]);
});
it("MO6 · La fiche vide conserve les tarifs de saisie puis les efface au changement explicite de fournisseur", () => {
  render(form(new FixtureTransport({})));
  pick("anthropic");
  change("input-item-l928", "1.23");
  change("input-item-l957", "3.45");
  change("input-item-l986", "2027-07-14");
  for (const [id, value] of [
    ["l928", "1.23"],
    ["l957", "3.45"],
    ["l986", "2027-07-14"],
  ] as const) {
    expect((control("input-item-" + id) as HTMLInputElement).value).toEqual(value);
  }
  pick("google_gemini");
  for (const id of ["l928", "l957", "l986"])
    expect((control("input-item-" + id) as HTMLInputElement).value).toEqual("");
});
it("MO7 · Le catalogue natif et la passerelle déclarent les mêmes montants pour Flash Lite", () => {
  const name = "gemini-3.5-flash-lite";
  const expected = { input: 0.3, output: 2.5, estimated: true };
  expect(estimateModelUsdPerMillion(name.toUpperCase(), "cloud")).toEqual(expected);
  expect(estimateModelUsdPerMillion("google/" + name, "cloud")).toEqual(expected);
  for (const tier of ["self_hosted", "local"] as const)
    expect(estimateModelUsdPerMillion(name, tier)).toEqual({
      input: 0,
      output: 0,
      estimated: false,
    });
  expect(estimateModelUsdPerMillion("atelier-small", "cloud")).toEqual({
    input: 0.3,
    output: 1.2,
    estimated: true,
  });
  expect(estimateModelUsdPerMillion("atelier", "cloud")).toEqual({
    input: 2,
    output: 8,
    estimated: true,
  });
  expect(inferModelCapabilities("atelier", ["image", "function_call", "thinking"])).toEqual([
    "vision",
    "tools",
    "reasoning",
  ]);
  expect(inferModelCapabilities("atelier")).toEqual([]);
  expect([...inferModelCapabilities("open/claude-sonnet-autre")].sort()).toEqual([
    "reasoning",
    "tools",
    "vision",
  ]);
  expect(findPresetByIdOrKind("inconnu")).toBeUndefined();
});
it("MO8 · Les sous-titres des assistants suivent la langue et la série Gemini courante", () => {
  for (const locale of ["fr", "en"]) {
    setActiveLocale(locale);
    const preset = findPresetByIdOrKind("gemini");
    expect(preset?.subtitle).toContain("3.5");
    expect(preset?.subtitle).not.toContain("2.5");
    expect(
      PROVIDER_WIZARD_PRESETS.every((p) => p.subtitle.trim() && !p.subtitle.startsWith("ui.")),
    ).toBe(true);
  }
});
function row(model: string): ProviderProfileRow {
  return {
    id: model,
    reference: model,
    model,
    version: 1,
    provider: "demo",
    dataLocality: "approved_remote",
    placementClass: "external_cloud",
    tls: null,
    maxInflight: null,
    extraHeaders: {},
    declaredCapabilities: [],
    qualification: "qualified",
    subjectStatus: null,
  };
}
it("MO9 · Le tableau de coûts associe chaque valeur au nom complet et à son repère", () => {
  render(
    <I18nProvider initialLocale="en">
      <ModelCostComparisonChart profiles={choices.map((m) => row(m.model))} />
    </I18nProvider>,
  );
  const table = within(screen.getByRole("table"));
  for (const { model, input, output } of choices) {
    const tr = table.getByText(model, { selector: "td" }).closest("tr");
    if (!tr) throw new Error("Missing model row");
    const values = within(tr)
      .getAllByRole("cell")
      .slice(-2)
      .map((c) => Number(c.textContent.replace(",", ".")));
    expect(values).toEqual([input, output]);
  }
  expect(table.getByRole("rowheader", { name: "Haiku 5.5" })).toBeInTheDocument();
});
it("MO10 · Les repères du comparatif sans profil sont compréhensibles en anglais", () => {
  render(
    <I18nProvider initialLocale="en">
      <ModelCostComparisonChart />
    </I18nProvider>,
  );
  const names = within(screen.getByRole("table"))
    .getAllByRole("rowheader")
    .map((n) => n.textContent);
  expect(names).toHaveLength(4);
  expect(names.filter((n) => n && /modèle local|réf\./i.test(n))).toEqual([]);
});
it("MO11 · Deux versions Haiku de noms courts identiques restent distinctes par leur repère", () => {
  render(
    <ModelCostComparisonChart profiles={["claude-haiku-5-5", "claude-haiku-5-5-2027"].map(row)} />,
  );
  expect(
    within(screen.getByRole("table"))
      .getAllByRole("rowheader")
      .map((n) => n.textContent),
  ).toEqual(["M1", "M2"]);
});
it("MO12 · Une petite équipe de démonstration expose uniquement les branches réellement dépliables", () => {
  const tree = buildAgentTree(5);
  expect(tree).toHaveLength(5);
  const parents = new Set(tree.map((n) => n.parentId));
  expect(tree.filter((n) => n.hasChildren).map((n) => n.id)).toEqual(
    tree.filter((n) => parents.has(n.id)).map((n) => n.id),
  );
});
it("MO13 · Le jeu de démonstration complet a trois invocations et des liens de parenté cohérents", () => {
  const tree = buildAgentTree();
  expect(tree).toHaveLength(1000);
  expect(tree.filter((n) => n.invocationState === "running")).toHaveLength(3);
  expect(tree.filter((n) => n.depth === 0).map((n) => n.model)).toEqual(
    Array(3).fill("claude-sonnet-5-0"),
  );
  const parents = new Set(tree.map((n) => n.parentId));
  expect(tree.filter((n) => n.hasChildren).map((n) => n.id)).toEqual(
    tree.filter((n) => parents.has(n.id)).map((n) => n.id),
  );
  expect(buildAgentTree(0)).toEqual([]);
});
it("MO14 · Les fenêtres de recherche de la démo recouvrent exactement le journal demandé", () => {
  const all = buildEventPage(0, 200, "", 171).items;
  for (const search of [
    "agent",
    "verified",
    "Invocation",
    "worker-001",
    "LOT-4",
    "  #16 ",
    "Blocked",
  ]) {
    const wanted = all.filter((e) => e.summary.toLowerCase().includes(search.trim().toLowerCase()));
    const page = demoEventWindows(search, 171, 8);
    expect(page?.total).toBe(wanted.length);
    expect(
      page?.starts.flatMap((i) =>
        buildEventPage(i, 8, search, 171).items.map((e) => e.envelope.sequence),
      ),
    ).toEqual(wanted.map((e) => e.envelope.sequence));
  }
  expect(demoEventWindows("  ", 171, 2)).toBeNull();
  expect(buildEventPage(171, 201, "", 171).items).toHaveLength(0);
  const diff = buildTenThousandLineDiff(151);
  expect(diff.modifiedText.split("\n").filter((l) => l.includes("Verified"))).toHaveLength(3);
});
