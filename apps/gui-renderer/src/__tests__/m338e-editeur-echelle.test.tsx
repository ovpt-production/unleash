// SPDX-License-Identifier: Apache-2.0
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { useState, type ComponentProps } from "react";
import { expect, it, vi, afterEach } from "vitest";
import { WorkflowScaleWorkbench } from "../components/workflows/WorkflowScaleWorkbench";
import { WorkflowTierGallery } from "../components/workflows/WorkflowTierGallery";
import { WorkflowStartChoices } from "../components/workflows/WorkflowStartChoices";
import { setActiveLocale } from "../i18n";
function present<T>(value: T | null | undefined): T {
  if (value == null) throw new Error("Élément attendu dans le scénario de test.");
  return value;
}

const key = (n: string) => "workflow-" + n;
const el = (n: string) => screen.getByTestId(key(n));
const hit = (n: string) => fireEvent.click(el(n));
const change = (e: Element, value: string) => fireEvent.change(e, { target: { value } });
const get = (id: string) => screen.getByTestId(id);
const action = (n: number) => ({
  id: "art" + String(n),
  kind: "action",
  operation: { id: "copy.receipt", version: 1 },
  inputs: {},
  timeout_seconds: 12,
});
const doc = (n = 3, name = "Notes") => ({
  name,
  workflow_id: "wf.notes",
  schema_version: "unleash.workflow.v1.2",
  version: 1,
  body: { kind: "sequence", id: "racine", steps: Array.from({ length: n }, (_, i) => action(i)) },
  completion: { success_when: { op: "exists", path: "/input/id" } },
});
const txt = (n = 3, name = "Importé") => JSON.stringify(doc(n, name));
type Props = ComponentProps<typeof WorkflowScaleWorkbench>;
function setup(n = 3, features: Partial<Props> = {}) {
  const changes = vi.fn<Props["onUpdateDocument"]>(),
    clone = vi.fn(),
    load = vi.fn<Props["onImportWorkflowJson"]>(),
    dry = vi.fn(),
    syntax = vi.fn(),
    select = vi.fn(),
    save = vi.fn(),
    cancel = vi.fn(),
    loops = vi.fn();
  const initial = doc(n);
  function Bench() {
    const [v, set] = useState<Props["definition"]>(initial);
    return (
      <WorkflowScaleWorkbench
        definition={v}
        sourceText={JSON.stringify(v)}
        onUpdateDocument={(d) => {
          changes(d);
          set(d);
        }}
        onCloneWorkflow={clone}
        onImportWorkflowJson={load}
        onDryRun={dry}
        onValidateSyntax={syntax}
        onSelectStepOnGraph={select}
        dryRunReport={null}
        onConsentSaveAndSimulate={save}
        onDismissSaveConsent={cancel}
        onOpenLoopFixtures={loops}
        validationStatusLabel="Prêt"
        {...features}
      />
    );
  }
  const frame = render(<Bench />);
  return {
    changes,
    clone,
    load,
    dry,
    syntax,
    select,
    save,
    cancel,
    loops,
    frame,
    last: () => (changes.mock.calls.at(-1)?.[0] as ReturnType<typeof doc>).body.steps,
  };
}
function loadFile(name: string, read: Promise<string>) {
  const file = Object.assign(new File([""], name), { text: () => read });
  fireEvent.change(el("scale-workbench-input-item-l744"), { target: { files: [file] } });
}
const list = () => within(el("step-list")).getAllByRole("listitem");
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
it("SC01 [169 170 171 172 173] sélection d’une étape après permutation et duplication indépendante", () => {
  const { select, last } = setup();
  fireEvent.click(get("step-toggle-art1"));
  expect(get("step-toggle-art1")).toHaveAttribute("aria-expanded", "true");
  fireEvent.click(get("step-move-down-art1"));
  expect(last().map((x) => x.id)).toEqual(["art0", "art2", "art1"]);
  fireEvent.click(
    within(get("workbench-step-row-art1")).getByTestId(
      key("scale-workbench-btn-selectionner-sur-le-graphe"),
    ),
  );
  expect(select).toHaveBeenLastCalledWith("/body/steps/2");
  fireEvent.click(get("step-move-up-art1"));
  expect(last().map((x) => x.id)).toEqual(["art0", "art1", "art2"]);
  fireEvent.click(get("step-duplicate-art1"));
  expect(last()).toHaveLength(4);
  expect(new Set(last().map((x) => x.id)).size).toBe(4);
  expect(present(last()[2]).operation).toEqual(present(last()[1]).operation);
  expect(get("step-toggle-" + present(last()[2]).id)).toHaveAttribute("aria-expanded", "true");
});
it("SC02 [174 175 176] les trois commandes ne déclenchent que le bon effet", () => {
  const x = setup();
  hit("dry-run-button");
  expect(x.dry).toHaveBeenCalledOnce();
  expect(x.syntax).not.toHaveBeenCalled();
  hit("validate-syntax-button");
  expect(x.syntax).toHaveBeenCalledOnce();
  expect(x.clone).not.toHaveBeenCalled();
  hit("clone-button");
  expect(x.clone).toHaveBeenCalledOnce();
  expect(x.changes).not.toHaveBeenCalled();
});
it("SC03 [177] l’ancre de téléchargement porte le JSON des étapes mises à jour", async () => {
  const x = setup();
  let data: Blob | undefined;
  let filename = "";
  const url = globalThis.URL;
  class U extends url {}
  U.createObjectURL = (blob: Blob | MediaSource) => {
    data = blob as Blob;
    return "blob:local";
  };
  U.revokeObjectURL = () => {};
  vi.stubGlobal("URL", U);
  vi.useFakeTimers();
  try {
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
      this: HTMLAnchorElement,
    ) {
      filename = this.download;
    });
    fireEvent.click(get("step-duplicate-art1"));
    hit("export-json");
    expect(filename).toMatch(/unleash-workflow-.*notes.*\.json$/i);
    expect(data?.type).toMatch(/application\/json/);
    expect(document.querySelector("a[download]")).toBeNull();
    vi.advanceTimersByTime(1100);
    vi.useRealTimers();
    const bytes = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => {
        resolve(typeof reader.result === "string" ? reader.result : "");
      };
      reader.onerror = () => {
        reject(reader.error ?? new Error("Lecture impossible"));
      };
      reader.readAsText(present(data));
    });
    expect((JSON.parse(bytes) as ReturnType<typeof doc>).body.steps).toEqual(x.last());
  } finally {
    vi.useRealTimers();
  }
});
it("SC04 [177] affiche l’impossibilité de déclencher un téléchargement local", () => {
  setup();
  const url = globalThis.URL;
  class U extends url {}
  U.createObjectURL = () => {
    throw new Error("indisponible");
  };
  vi.stubGlobal("URL", U);
  hit("export-json");
  expect(el("workbench-notice")).toHaveTextContent(/Impossible/i);
});
it.each(["validate", "simulate"] as const)(
  "SC05 [179 180 181] consentement %s et orientation vers les données de boucle",
  (intent) => {
    const x = setup(1, {
      saveConsentRequired: true,
      saveConsentIntent: intent,
      loopFixtureError: "Trois entrées exigées",
    });
    expect(el("workbench-loop-fixture-error")).toHaveTextContent("Trois entrées");
    hit("scale-workbench-btn-corriger-les-donnees-de-bouc");
    expect(x.loops).toHaveBeenCalledOnce();
    hit("scale-workbench-btn-annuler");
    expect(x.cancel).toHaveBeenCalledOnce();
    expect(x.save).not.toHaveBeenCalled();
    hit("simulation-consent-save");
    expect(x.save).toHaveBeenCalledOnce();
    expect(x.dry).not.toHaveBeenCalled();
  },
);
it("SC06 [178 182 183 184] saisie pendant le chargement, le fichier retardé ne remplace ni la saisie ni l’import", async () => {
  const x = setup();
  hit("import-json-toggle");
  expect(el("import-json-toggle")).toHaveAttribute("aria-expanded", "true");
  let done!: (s: string) => void;
  loadFile(
    "lent.json",
    new Promise((r) => {
      done = r;
    }),
  );
  expect(el("import-submit")).toBeDisabled();
  expect(el("import-origin")).toHaveTextContent("lent.json");
  change(el("import-textarea"), txt());
  await act(async () => {
    await Promise.resolve();
    done(txt(2, "Ancien"));
  });
  expect(el("import-textarea")).toHaveValue(txt());
  hit("import-submit");
  expect(JSON.parse(present(x.load.mock.calls[0])[0])).toEqual(doc(3, "Importé"));
  expect(screen.queryByTestId(key("import-panel"))).toBeNull();
});
it("SC07 [183 185] annulation d’une lecture ne réinjecte rien à la réouverture", async () => {
  const x = setup();
  hit("import-json-toggle");
  let done!: (s: string) => void;
  loadFile(
    "annule.json",
    new Promise((r) => {
      done = r;
    }),
  );
  hit("scale-workbench-btn-annuler-2");
  await act(async () => {
    await Promise.resolve();
    done(txt());
  });
  hit("import-json-toggle");
  expect(el("import-textarea")).toHaveValue("");
  expect(screen.queryByTestId(key("import-origin"))).toBeNull();
  expect(x.load).not.toHaveBeenCalled();
});
it("SC08 [182 183 186] recueille un fichier et autorise explicitement le retour au texte en cas d’erreur de lecture", async () => {
  const x = setup();
  hit("import-json-toggle");
  await act(async () => {
    await Promise.resolve();
    loadFile("bon.json", Promise.resolve(txt()));
  });
  expect(el("import-textarea")).toHaveValue(txt());
  expect(el("import-origin")).toHaveTextContent("bon.json");
  await act(async () => {
    await Promise.resolve();
    loadFile("illisible.json", Promise.reject(new Error("lecture")));
  });
  expect(el("import-submit")).toBeDisabled();
  expect(el("import-error")).toHaveTextContent("illisible.json");
  hit("scale-workbench-btn-utiliser-le-texte-affiche");
  expect(el("import-submit")).toBeEnabled();
  hit("import-submit");
  expect(JSON.parse(present(x.load.mock.calls[0])[0])).toEqual(doc(3, "Importé"));
});
it.each([
  "",
  "{",
  "[]",
  "{}",
  JSON.stringify({ ...doc(), workflow_id: null }),
  JSON.stringify({ ...doc(), completion: null }),
  JSON.stringify({ ...doc(), body: {} }),
])("SC09 [182 184] refuse un document incomplet %s", (value) => {
  const x = setup();
  hit("import-json-toggle");
  if (value) change(el("import-textarea"), value);
  hit("import-submit");
  expect(el("import-error")).toBeVisible();
  expect(x.load).not.toHaveBeenCalled();
});
it("SC10 [187 188 189 190 191 192] pagination de 58 actions puis sélection par identifiant et opération", () => {
  setup(58);
  expect(list()).toHaveLength(25);
  hit("scale-workbench-btn-show-etape-suivante");
  expect(list()).toHaveLength(50);
  hit("scale-workbench-btn-afficher-toutes-les-etapes");
  expect(list().length).toBeGreaterThanOrEqual(58);
  expect(screen.queryByTestId(key("step-pagination"))).toBeNull();
  change(el("step-search"), "ART57");
  expect(list()).toHaveLength(1);
  expect(get("workbench-step-row-art57")).toBeVisible();
  change(el("step-search"), "copy.RECEIPT");
  expect(list()).toHaveLength(25);
  hit("filter-choice");
  expect(el("filter-choice")).toHaveAttribute("aria-pressed", "true");
  expect(el("expand-all")).toBeDisabled();
  hit("filter-action");
  expect(list()).toHaveLength(25);
  hit("expand-all");
  expect(el("expand-all")).toHaveAttribute("aria-expanded", "true");
  hit("collapse-all");
  expect(el("expand-all")).toHaveAttribute("aria-expanded", "false");
});
it("SC11 [193 194] intention, modèle et reprise de catalogue ne partagent pas la cible", () => {
  const intent = vi.fn(),
    model = vi.fn(),
    retry = vi.fn();
  const view = (status: "loading" | "ready" | "error" | "empty") => (
    <WorkflowStartChoices
      onIntent={intent}
      onTemplate={model}
      templateStatus={status}
      onRetryTemplates={retry}
    />
  );
  const ui = render(view("loading"));
  expect(el("start-template")).toBeDisabled();
  hit("start-intent");
  expect(intent).toHaveBeenCalledOnce();
  ui.rerender(view("empty"));
  expect(el("start-template")).toBeDisabled();
  ui.rerender(view("error"));
  hit("start-template");
  expect(retry).toHaveBeenCalledOnce();
  expect(model).not.toHaveBeenCalled();
  ui.rerender(view("ready"));
  hit("start-template");
  expect(model).toHaveBeenCalledOnce();
});
it("SC12 [195 196] pas de remplacement après annulation, le choix confirmé est le dernier", async () => {
  const load = vi.fn<ComponentProps<typeof WorkflowTierGallery>["onLoadPreset"]>();
  render(<WorkflowTierGallery onLoadPreset={load} hasUnsavedChanges willCreateInProject />);
  fireEvent.click(get("tier-preset-load-tier-1-debutant"));
  fireEvent.click(await screen.findByTestId("tier-gallery-replace-confirm-cancel"));
  expect(load).not.toHaveBeenCalled();
  fireEvent.click(get("tier-preset-load-tier-2-pro"));
  fireEvent.click(await screen.findByTestId("tier-gallery-replace-confirm-confirm"));
  expect(present(load.mock.calls[0])[0].id).toBe("tier-2-pro");
});
it("SC13 [195] le mode de délégation transmet uniquement la fiche choisie", () => {
  const load = vi.fn<ComponentProps<typeof WorkflowTierGallery>["onLoadPreset"]>();
  render(<WorkflowTierGallery onLoadPreset={load} hasUnsavedChanges confirmExternally />);
  fireEvent.click(get("tier-preset-load-tier-3-avance"));
  expect(present(load.mock.calls[0])[0].id).toBe("tier-3-avance");
});
it("SC14 [196] verrouiller le projet après ouverture révoque aussi la confirmation de remplacement", async () => {
  const load = vi.fn<ComponentProps<typeof WorkflowTierGallery>["onLoadPreset"]>();
  const view = (disabled: boolean) => (
    <WorkflowTierGallery onLoadPreset={load} hasUnsavedChanges disabled={disabled} />
  );
  const frame = render(view(false));
  fireEvent.click(get("tier-preset-load-tier-1-debutant"));
  await screen.findByTestId("tier-gallery-replace-confirm-confirm");
  frame.rerender(view(true));
  const confirm = screen.queryByTestId("tier-gallery-replace-confirm-confirm");
  if (confirm) fireEvent.click(confirm);
  expect(load).not.toHaveBeenCalled();
});
it("SC15 [183 184] un échec de fichier exige encore confirmation après fermeture puis réouverture", async () => {
  const x = setup();
  hit("import-json-toggle");
  change(el("import-textarea"), txt());
  await act(async () => {
    await Promise.resolve();
    loadFile("B.json", Promise.reject(new Error("illisible")));
  });
  expect(el("import-submit")).toBeDisabled();
  hit("scale-workbench-btn-annuler-2");
  hit("import-json-toggle");
  hit("import-submit");
  expect(x.load).not.toHaveBeenCalled();
});
it("SC16 [182 184] l’erreur de schéma est en anglais sous locale anglaise", () => {
  setActiveLocale("en");
  setup();
  hit("import-json-toggle");
  change(el("import-textarea"), "{}");
  hit("import-submit");
  expect(el("import-error").textContent).not.toContain("attendu");
});
it("SC17 [169 187] le détail de la ligne est traduit en anglais comme la recherche", () => {
  setActiveLocale("en");
  setup();
  change(el("step-search"), "art1");
  expect(list()).toHaveLength(1);
  fireEvent.click(get("step-toggle-art1"));
  expect(get("workbench-step-row-art1").textContent).not.toContain("Emplacement");
});

it("SC18 [193 194] l’entrée active donne l’emplacement exact et conserve l’autre option disponible", () => {
  const onIntent = vi.fn(),
    onTemplate = vi.fn();
  render(
    <WorkflowStartChoices
      activeMode="intent"
      templateStatus="ready"
      onIntent={onIntent}
      onTemplate={onTemplate}
    />,
  );
  expect(el("start-intent")).toHaveAttribute("aria-current", "location");
  expect(el("start-template")).not.toHaveAttribute("aria-current");
  hit("start-template");
  expect(onTemplate).toHaveBeenCalledOnce();
  expect(onIntent).not.toHaveBeenCalled();
});
it("SC19 [169 173] des identifiants répétés n’entrelacent ni le dépliage ni la sélection de l’étape voisine", () => {
  const d = doc(2);
  present(d.body.steps[1]).id = "art0";
  const x = setup(2, { definition: d });
  const switches = screen.getAllByTestId("step-toggle-art0");
  fireEvent.click(present(switches[1]));
  expect(switches[0]).toHaveAttribute("aria-expanded", "false");
  expect(switches[1]).toHaveAttribute("aria-expanded", "true");
  fireEvent.click(
    within(present(screen.getAllByTestId("workbench-step-row-art0")[1])).getByTestId(
      key("scale-workbench-btn-selectionner-sur-le-graphe"),
    ),
  );
  expect(x.select).toHaveBeenLastCalledWith("/body/steps/1");
});
it("SC20 [175] les deux diagnostics d’une définition non valide suivent la validation structurelle", () => {
  const x = setup(2, {
    dryRunVisible: true,
    dryRunReport: {
      status: "invalid",
      validationReportId: "diag-1",
      normalizedDigest: null,
      diagnostics: [
        {
          code: "ID",
          severity: "error",
          message: "Identifiant dupliqué",
          pointer: "/body/steps/0",
          suggestion: "Renommer la première étape",
        },
        { code: "NOM", severity: "error", message: "Nom absent", pointer: "", suggestion: null },
      ],
    },
    definition: { ...doc(2), model_policy: "allowed_bounded" },
  });
  hit("validate-syntax-button");
  expect(x.syntax).toHaveBeenCalledOnce();
  expect(el("dry-run-card")).toHaveAttribute("data-tone", "invalid");
  expect(el("dry-run-card")).toHaveTextContent("Nom absent");
  expect(el("dry-run-card")).toHaveTextContent("Renommer la première étape");
  expect(el("dry-run-card")).toHaveTextContent("/body/steps/0");
});
it.each([
  ["failed", "invalid"],
  ["bounded_partial", "warning"],
  ["succeeded", "valid"],
])(
  "SC21 [174] résultat %s, le rapport de simulation reste distinct de la validation",
  (status, tone) => {
    const x = setup(2, {
      dryRunVisible: true,
      simulationReport: {
        simulationId: "simulation-1",
        resultStatus: status,
        exploredPathsCount: 2,
        maxPaths: 3,
        visited: ["art0"],
        completionSatisfied: status === "succeeded",
        failureCode: null,
        fixtureKeys: [],
        unexploredBranches: status === "bounded_partial" ? ["art1-manquant"] : [],
        limitations: [],
      },
    });
    hit("dry-run-button");
    expect(x.dry).toHaveBeenCalledOnce();
    expect(x.syntax).not.toHaveBeenCalled();
    expect(el("workbench-simulation-result")).toHaveAttribute("data-tone", tone);
    expect(el("dry-run-card")).toHaveAttribute("data-tone", tone);
    if (status === "bounded_partial")
      expect(el("workbench-simulation-result")).toHaveTextContent("art1-manquant");
  },
);
it("SC22 [177] l’export hors graphe conserve la saisie brute y compris les espaces et la fin tronquée", async () => {
  const raw = '   {"workflow_id":"wf.ouvert",';
  setup(1, { definition: null, sourceText: raw });
  const url = globalThis.URL;
  class U extends url {}
  let blob!: Blob;
  U.createObjectURL = (value: Blob | MediaSource) => {
    blob = value as Blob;
    return "blob:local";
  };
  U.revokeObjectURL = () => {};
  vi.stubGlobal("URL", U);
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
  hit("export-json");
  const bytes = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      resolve(typeof reader.result === "string" ? reader.result : "");
    };
    reader.onerror = () => {
      reject(reader.error ?? new Error("Lecture impossible"));
    };
    reader.readAsText(blob);
  });
  expect(bytes).toBe(raw);
});
it("SC23 [179 181 183] sans rappel, la validation et la boucle ne proposent aucun bouton sans effet, un choix vide ne remplace rien", () => {
  const x = setup(1, {
    saveConsentRequired: true,
    onConsentSaveAndSimulate: undefined,
    onDismissSaveConsent: undefined,
    loopFixtureError: "Liste vide",
    onOpenLoopFixtures: undefined,
  });
  expect(screen.queryByTestId("workflow-simulation-consent-save")).toBeNull();
  expect(
    screen.queryByTestId("workflow-scale-workbench-btn-corriger-les-donnees-de-bouc"),
  ).toBeNull();
  hit("import-json-toggle");
  change(el("import-textarea"), txt());
  fireEvent.change(el("scale-workbench-input-item-l744"), { target: { files: [] } });
  expect(el("import-textarea")).toHaveValue(txt());
  expect(x.load).not.toHaveBeenCalled();
});
