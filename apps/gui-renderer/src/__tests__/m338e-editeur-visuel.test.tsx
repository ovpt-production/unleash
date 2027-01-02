// SPDX-License-Identifier: Apache-2.0
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useState } from "react";
import { expect, it, vi } from "vitest";
import { VisualWorkflowEditor } from "../components/workflows/VisualWorkflowEditor";
import { FixtureTransport, type FixtureConfig } from "../test/fixtureTransport";
import {
  decodeWorkflowActionCatalogue,
  workflowDraftPlaceholder,
} from "../components/workflows/visualWorkflowEditorModel";
import { setActiveLocale } from "../i18n";
function present<T>(value: T | null | undefined): T {
  if (value == null) throw new Error("Élément attendu dans le scénario de test.");
  return value;
}

const key = (n: string) => "visual-workflow-editor-" + n;
const get = (n: string) => screen.getByTestId(key(n));
const hit = (n: string) => fireEvent.click(get("btn-" + n));
const change = (e: Element, value: string) => fireEvent.change(e, { target: { value } });
const inspector = () => within(get("dialog-deplacer-avant"));
const at = (n: number) =>
  inspector().getAllByTestId("workflow-node-fields-input-item-l143")[n] as HTMLInputElement;
const ID = "73000000-0000-4000-8000-000000000001";
const q = (result: unknown) => ({ result, request_id: ID });
const f = (id: string) => ({ id, kind: "fail", message: "Erreur de lecture", code: "E" });
const action = {
  id: "read",
  kind: "action",
  operation: { id: "read", version: 1 },
  contract_profile: { id: "observation", version: 2 },
  inputs: {},
  scope_key: "workspace",
  timeout_seconds: 30,
  max_attempts: 1,
};
const seq = (...steps: unknown[]) => ({ id: "lot", kind: "sequence", steps });
const guard = { op: "exists", path: "/input/existe" };
const task = {
  id: "source",
  kind: "task",
  task_type: "execute_skill",
  scope_key: "workspace",
  binding: "",
  inputs: {},
  timeout_seconds: 60,
  max_attempts: 1,
};
const doc = (body: unknown, version = "1.2") => ({
  schema_version: "unleash.workflow.v" + version,
  workflow_id: "wf.factures",
  name: "Exercice",
  version: 1,
  body,
  model_policy: "forbidden",
  bindings: {},
  completion: { success_when: guard },
});
const catalogue = decodeWorkflowActionCatalogue({
  action_catalogue: [
    null,
    {},
    { operation_id: "skip", operation_version: 0 },
    { operation_id: "read", operation_version: 1, execution_support: "qualified_local_replay" },
    {
      operation_id: "copy",
      operation_version: 2,
      execution_support: "unavailable",
      unavailable_reason: "Fonction indisponible",
    },
  ],
});
type WitnessStep = { id: string; code?: string; kind: string };
type WitnessBody = {
  steps: WitnessStep[];
  operation: { version: number };
  inputs: unknown;
  cases: { when: { path: string }; then: { code: string } }[];
  otherwise: WitnessStep;
  required_successes?: number;
  branches: unknown[];
  join: string;
  body: { cases: unknown[] };
  items: unknown;
};
type WitnessDoc = { schema_version: string; body: WitnessBody; bindings: Record<string, unknown> };
function mount(
  body: unknown,
  path: string | null = "/body",
  version = "1.2",
  opts: FixtureConfig = {},
  disabled = false,
) {
  let source = JSON.stringify(doc(body, version));
  const advanced = vi.fn();
  const save = vi.fn();
  const bus = new FixtureTransport({ queries: { SearchRoles: q({ items: [] }), ...opts.queries } });
  function Editor() {
    const [text, update] = useState(source);
    const [selected, choose] = useState(path);
    return (
      <VisualWorkflowEditor
        source={text}
        selectedPath={selected}
        onSelectedPathChange={choose}
        onSourceChange={(s) => {
          source = s;
          update(s);
          save(s);
        }}
        transport={bus}
        projectId={opts.queries ? ID : null}
        actionCatalogue={catalogue}
        disabled={disabled}
        onOpenAdvanced={advanced}
      />
    );
  }
  const frame = render(<Editor />);
  return {
    body: () => (JSON.parse(source) as WitnessDoc).body,
    all: () => JSON.parse(source) as WitnessDoc,
    bus,
    frame,
    save,
    advanced,
  };
}
const pick = () => screen.getAllByTestId(key("btn-indisponible-au-format-v1"));
it("VE01 [92] le JSON incomplet s’ouvre en édition avancée sans réécriture silencieuse", () => {
  const advanced = vi.fn(),
    write = vi.fn();
  render(
    <VisualWorkflowEditor
      source="{"
      transport={new FixtureTransport({})}
      projectId={null}
      onOpenAdvanced={advanced}
      onSourceChange={write}
    />,
  );
  hit("ouvrir-l-edition-json-avance");
  expect(advanced).toHaveBeenCalledOnce();
  expect(write).not.toHaveBeenCalled();
});
it("VE02 [94 95 96] le format v1 interdit action et boucle, la fermeture restitue le focus", () => {
  const x = mount(seq(f("a")), null, "1");
  hit("item-l572");
  expect(pick().map((el) => el.hasAttribute("disabled"))).toEqual([
    true,
    false,
    false,
    false,
    false,
    true,
    false,
  ]);
  fireEvent.click(present(pick()[0]));
  expect(x.save).not.toHaveBeenCalled();
  hit("fermer-les-types-d-etapes");
  expect(screen.queryAllByTestId(key("btn-indisponible-au-format-v1"))).toHaveLength(0);
  expect(get("btn-item-l572")).toHaveFocus();
});
it.each(["action", "task", "choice", "parallel", "repeat", "for_each", "fail"])(
  "VE03 [94 96] la palette insère %s avant l’arrêt explicite et conserve les étapes sœurs",
  (kind) => {
    const x = mount(seq(f("stop"), action), "/body/steps/0", "1.1");
    hit("item-l572");
    fireEvent.click(
      present(
        pick()[
          ["action", "task", "choice", "parallel", "repeat", "for_each", "fail"].indexOf(kind)
        ],
      ),
    );
    const steps = x.body().steps;
    expect(steps).toHaveLength(3);
    expect(steps[1]).toEqual(f("stop"));
    expect(present(steps[0]).kind).toEqual(kind);
    expect(steps[2]).toEqual(action);
    expect(x.all().schema_version).toBe(
      kind === "for_each" ? "unleash.workflow.v1.2" : "unleash.workflow.v1.1",
    );
  },
);
it("VE04 [98 99 100] corrige un identifiant dupliqué, son code et son motif sans écraser sa voisine", () => {
  const x = mount(seq(f("a"), f("b")), "/body/steps/1");
  change(at(0), "a");
  fireEvent.blur(at(0));
  expect(x.save).not.toHaveBeenCalled();
  expect(at(0)).toHaveAttribute("aria-invalid", "true");
  change(at(0), "b.fini");
  fireEvent.keyDown(at(0), { key: "Enter" });
  change(at(1), "Pièce absente");
  change(at(2), "ABSENT");
  expect(x.body().steps).toEqual([
    f("a"),
    { ...f("b.fini"), message: "Pièce absente", code: "ABSENT" },
  ]);
});
it("VE05 [101 102 103 104 110 111 112] enregistre la référence de contrat, les versions et limites dans la seule action courante", () => {
  const x = mount(action);
  const op = get("field-operation-de-l-action-input");
  change(op, "operation.nouvelle");
  fireEvent.blur(op);
  change(at(1), "3");
  change(at(2), "plan.v2");
  change(at(3), "4");
  change(at(4), "local");
  change(at(5), "19");
  change(at(6), "2");
  expect(x.body()).toMatchObject({
    operation: { id: "operation.nouvelle", version: 3 },
    contract_profile: { id: "plan.v2", version: 4 },
    scope_key: "local",
    timeout_seconds: 19,
    max_attempts: 2,
  });
});
it("VE06 [109 110] change le type de tâche et son périmètre, le lien et la version restent stables", () => {
  const x = mount(task);
  change(get("select-item-l958"), "integrate");
  change(at(1), "atelier");
  expect(x.body()).toEqual({ ...task, task_type: "integrate", scope_key: "atelier" });
});
it("VE07 [113] ajout puis retrait d’une entrée d’action avec valeur restituée après annulation", () => {
  const x = mount(action);
  change(at(7), "ligne");
  fireEvent.click(inspector().getByTestId("workflow-node-fields-btn-ajouter-l-entree"));
  change(inspector().getByTestId("workflow-node-fields-input-label"), "120,50");
  const old = { ligne: { source: "literal", value: "120,50" } };
  expect(x.body().inputs).toEqual(old);
  fireEvent.click(inspector().getByTestId("workflow-node-fields-btn-retirer"));
  expect(x.body().inputs).toEqual({});
  fireEvent.click(inspector().getByTestId("workflow-node-fields-btn-annuler-le-retrait"));
  expect(x.body().inputs).toEqual(old);
});
it("VE08 [114 115] modifie un chemin puis ajoute une condition qui n’écrase pas la suite", () => {
  const x = mount({
    id: "choice",
    kind: "choice",
    cases: [{ when: guard, then: f("a") }],
    otherwise: f("autre"),
  });
  change(at(1), "/input/b");
  hit("ajouter-une-condition");
  expect(x.body().cases).toHaveLength(2);
  expect(present(x.body().cases[0]).when.path).toBe("/input/b");
  expect(present(x.body().cases[1]).then.code).toBe("REVIEW_REQUIRED");
  expect(x.body().otherwise.id).toBe("autre");
});
it("VE09 [116 117] boucle, garde et borne restent indépendantes du corps", () => {
  const x = mount({ id: "r", kind: "repeat", body: f("a"), until: guard, max_iterations: 3 });
  change(at(1), "/input/fini");
  change(at(2), "12");
  expect(x.body()).toMatchObject({
    until: { op: "exists", path: "/input/fini" },
    max_iterations: 12,
    body: f("a"),
  });
});
it("VE10 [118 119 120 124] parcours par lots, ajuste la taille et la liste, une seule postcondition possible", () => {
  const x = mount({
    id: "each",
    kind: "for_each",
    body: f("q"),
    items: { source: "path", path: "/input/un" },
    max_items: 20,
    batch_size: 5,
  });
  const input = get("field-liste-a-parcourir-input");
  change(input, "/input/deux");
  fireEvent.blur(input);
  change(at(1), "7");
  change(at(2), "3");
  hit("ajouter-une-etape-apres-chaq");
  expect(x.body()).toMatchObject({
    max_items: 7,
    batch_size: 3,
    items: { source: "path", path: "/input/deux" },
    after_batch: { kind: "fail", code: "REVIEW_REQUIRED" },
  });
  expect(screen.queryByTestId(key("btn-ajouter-une-etape-apres-chaq"))).toBeNull();
});
it("VE11 [121 122 123] quorum borné par le nombre de branches et effacé à la sortie du mode", () => {
  const x = mount({ id: "p", kind: "parallel", branches: [f("a"), f("b")], join: "all" });
  const sel = get("select-item-l1139");
  change(sel, "quorum");
  expect(x.body().required_successes).toBe(1);
  change(at(1), "3");
  expect(at(1)).toHaveAttribute("aria-invalid", "true");
  expect(x.body().required_successes).toBe(1);
  change(at(1), "2");
  hit("ajouter-une-branche-parallel");
  expect(x.body().branches).toHaveLength(3);
  change(at(1), "3");
  expect(x.body().required_successes).toBe(3);
  change(sel, "any_success");
  expect(x.body().join).toBe("any_success");
  expect(x.body()).not.toHaveProperty("required_successes");
});
it("VE12 [125 126 127 128] permutation avec la même cible puis annulation et confirmation de la suppression", async () => {
  const x = mount(seq(f("a"), f("b"), f("c")), "/body/steps/1");
  hit("deplacer-apres");
  expect(x.body().steps).toEqual([f("a"), f("c"), f("b")]);
  hit("deplacer-avant");
  expect(x.body().steps).toEqual([f("a"), f("b"), f("c")]);
  hit("supprimer-l-etape");
  fireEvent.click(await screen.findByTestId("visual-workflow-confirm-remove-cancel"));
  expect(x.body().steps).toHaveLength(3);
  hit("supprimer-l-etape");
  fireEvent.click(await screen.findByTestId("visual-workflow-confirm-remove-confirm"));
  expect(x.body().steps).toEqual([f("a"), f("c")]);
});
it("VE13 [129 97] la définition d’un emplacement provisoire ne laisse ni ancienne étape ni panneau orphelin", () => {
  const x = mount(seq(workflowDraftPlaceholder("tmp", "path"), action), "/body/steps/0");
  hit("definir-cette-etape");
  fireEvent.click(present(pick()[6]));
  expect(x.body().steps).toHaveLength(2);
  expect(present(x.body().steps[0]).code).toBe("STOP_REQUESTED");
  hit("fermer-la-configuration");
  expect(screen.queryByTestId(key("dialog-deplacer-avant"))).toBeNull();
});
it("VE14 [130 131 132] la politique et le critère de réussite restent cohérents en fermant le volet", () => {
  const x = mount(action, null);
  const head = get("disclosure-resultat-attendu-et-politiqu");
  fireEvent.click(head);
  expect(head.closest("details")?.open).toBe(true);
  change(get("select-politique-indisponible-en-v1"), "allowed_bounded");
  change(screen.getByTestId("workflow-node-fields-input-item-l143"), "/results/read/status");
  fireEvent.click(head);
  expect(head.closest("details")?.open).toBe(false);
  expect(x.all()).toMatchObject({
    model_policy: "allowed_bounded",
    completion: { success_when: { op: "exists", path: "/results/read/status" } },
  });
});
it("VE15 [106 107 108] erreur de lecture, reprise, page suivante, page précédente du catalogue de rôles", async () => {
  let attempt = 0;
  const lookups: unknown[] = [];
  mount(task, "/body", "1.2", {
    queries: {
      SearchRoles: (r) => {
        lookups.push(r.payload.opaque_cursor ?? "first");
        if (++attempt === 1) throw new Error("Indisponible");
        return q({
          items: [{ id: "relecture", version: 2, status: "published" }],
          next_cursor: r.payload.opaque_cursor ? null : "suite",
        });
      },
    },
  });
  await screen.findByTestId(key("btn-relire-les-roles"));
  hit("relire-les-roles");
  await screen.findByTestId(key("btn-page-suivante-roles"));
  hit("page-suivante-roles");
  await screen.findByTestId(key("btn-page-precedente-roles"));
  hit("page-precedente-roles");
  await waitFor(() => {
    expect(lookups).toEqual(["first", "first", "suite", "first"]);
  });
});
it("VE16 [105] le choix d’un rôle lie sa version exacte au document", async () => {
  const x = mount(task, "/body", "1.2", {
    queries: {
      SearchRoles: q({ items: [{ id: "relecture", version: 2, status: "published" }] }),
      GetRoleVersion: q({}),
    },
  });
  await act(async () => {
    await Promise.resolve();
  });
  fireEvent.click(get("field-role-de-l-etape-toggle"));
  fireEvent.click(await screen.findByRole("option", { name: /relecture/i }));
  await waitFor(() => {
    expect(x.all().bindings["role.source"]).toEqual({
      mode: "fixed",
      role: { id: "relecture", version: 2 },
    });
  });
});
it("VE17 [96] les sept familles sont lisibles dans la langue active anglaise", () => {
  setActiveLocale("en");
  mount(action, null);
  hit("item-l572");
  expect(pick().map((n) => n.querySelector("strong")?.textContent)).not.toContain("Répétition");
});
it("VE18 [102] la version d’opération ne doit pas être silencieusement arrondie dans le JSON du brouillon", () => {
  const x = mount(action);
  change(at(1), "9007199254740993");
  expect(x.body().operation.version).toBe(1);
});

it("VE19 [93 95 97 98] la sélection graphique ferme la palette et localise une modification sur l’étape voulue", async () => {
  const x = mount(seq(action, { ...action, id: "second" }), null);
  const find = () =>
    present(
      screen
        .getAllByTestId("workflow-graph-btn-node-label-workflow-node-kin")
        .find((e) => e.getAttribute("data-workflow-node") === "/body/steps/1"),
    );
  expect(find()).toHaveAttribute("aria-pressed", "false");
  hit("item-l572");
  hit("item-l572");
  expect(screen.queryByTestId(key("btn-fermer-les-types-d-etapes"))).toBeNull();
  hit("item-l572");
  fireEvent.click(find());
  expect(screen.queryByTestId(key("btn-fermer-les-types-d-etapes"))).toBeNull();
  expect(at(0)).toHaveValue("second");
  expect(find()).toHaveAttribute("aria-pressed", "true");
  fireEvent.click(find());
  expect(get("dialog-deplacer-avant")).toHaveFocus();
  change(at(0), "final");
  fireEvent.blur(at(0));
  expect(x.body().steps.map((s: { id: string }) => s.id)).toEqual(["read", "final"]);
  hit("fermer-la-configuration");
  await waitFor(() => {
    expect(screen.queryByTestId(key("dialog-deplacer-avant"))).toBeNull();
  });
  expect(find()).toHaveAttribute("aria-pressed", "false");
});
it("VE20 [105 106 108] rechercher un autre rôle conserve le rôle lié et remet la pagination en tête", async () => {
  const row = {
    id: "rapport",
    version: 2,
    status: "published",
    scope_kind: "service",
    namespace: "local",
  };
  const x = mount(task, "/body", "1.2", {
    queries: {
      GetRoleVersion: q({}),
      SearchRoles: (r) =>
        q({
          items: r.payload.query
            ? [{ ...row, id: "autre" }]
            : [{}, row, { ...row, id: "autre", version: 1 }],
          next_cursor: r.payload.query ? null : "suite",
        }),
    },
  });
  await screen.findByTestId(key("btn-page-suivante-roles"));
  fireEvent.click(get("field-role-de-l-etape-toggle"));
  fireEvent.click(
    await screen.findByTestId(key("field-role-de-l-etape-option-service:local:rapport-2")),
  );
  await waitFor(() => {
    expect(screen.getByTestId("role-selection-qualification")).toHaveTextContent("local");
  });
  const role = x.all().bindings["role.source"];
  expect(role).toMatchObject({ role: { id: "rapport", version: 2 } });
  hit("page-suivante-roles");
  await screen.findByTestId(key("btn-page-precedente-roles"));
  const input = get("field-role-de-l-etape-input");
  input.focus();
  change(input, "autre");
  await waitFor(() => {
    expect(
      x.bus
        .queries("SearchRoles")
        .some((r) => r.request.payload.query === "autre" && !r.request.payload.opaque_cursor),
    ).toBe(true);
  });
  expect(screen.queryByTestId(key("btn-page-precedente-roles"))).toBeNull();
  expect(x.all().bindings["role.source"]).toEqual(role);
});
it("VE21 [105] deux homonymes sur des pages distinctes sont signalés et la recherche s’arrête au curseur répété", async () => {
  const row = { id: "rapport", version: 2, status: "published", version_id: ID };
  const x = mount(task, "/body", "1.2", {
    queries: {
      GetRoleVersion: q({}),
      SearchRoles: (r) =>
        q({
          items: r.payload.opaque_cursor
            ? [
                { id: "ailleurs", version: 1 },
                {
                  ...row,
                  scope_kind: "service",
                  namespace: "partage",
                  version_id: "73000000-0000-4000-8000-000000000002",
                },
              ]
            : [row, { id: "autre", version: 1 }],
          next_cursor: "suite",
        }),
    },
  });
  await screen.findByTestId(key("btn-page-suivante-roles"));
  fireEvent.click(get("field-role-de-l-etape-toggle"));
  fireEvent.click(await screen.findByTestId(key("field-role-de-l-etape-option-" + ID)));
  expect(await screen.findByTestId("role-selection-ambiguous")).toHaveTextContent("partage");
  expect(
    x.bus.queries("SearchRoles").filter((s) => s.request.payload.query === "rapport"),
  ).toHaveLength(1);
});
it("VE22 [114] une correction de la première garde laisse sa voisine et la clause de repli intactes", () => {
  const support = { when: { op: "exists", path: "/input/b" }, then: action };
  const x = mount({
    id: "decision",
    kind: "choice",
    cases: [{ when: guard, then: f("a") }, support],
    otherwise: f("autre"),
  });
  change(at(1), "/input/c");
  expect(x.body().cases[1]).toEqual(support);
  expect(present(x.body().cases[0]).when.path).toBe("/input/c");
  expect(x.body().otherwise.id).toBe("autre");
});
it("VE23 [114 118] la configuration répare une collection sans référence et une condition sans clause d’exécution", () => {
  const x = mount({
    id: "lot",
    kind: "for_each",
    body: { id: "decision", kind: "choice", cases: [{ when: guard }, null], otherwise: f("autre") },
    max_items: 3,
    max_parallelism: 1,
  });
  const input = get("field-liste-a-parcourir-input");
  change(input, "/input/archive");
  fireEvent.blur(input);
  expect(x.body().items).toEqual({ source: "path", path: "/input/archive" });
  expect(x.body().body.cases).toEqual([{ when: guard }, null]);
});
it("VE24 [105] une sélection annulée pendant la recherche du second feuillet ne doit pas montrer l’avis d’homonymie tardif", async () => {
  let done!: () => void;
  const row = {
    id: "rapport",
    version: 2,
    status: "published",
    namespace: "local",
    scope_kind: "project",
    version_id: ID,
  };
  const x = mount(task, "/body", "1.2", {
    queries: {
      GetRoleVersion: q({}),
      SearchRoles: (r) =>
        r.payload.opaque_cursor
          ? new Promise((resolve) => {
              done = () => {
                resolve(
                  q({
                    items: [
                      {
                        ...row,
                        namespace: "autre",
                        version_id: "73000000-0000-4000-8000-000000000002",
                      },
                    ],
                  }),
                );
              };
            })
          : q({ items: [row], next_cursor: "suite" }),
    },
  });
  await screen.findByTestId(key("btn-page-suivante-roles"));
  fireEvent.click(get("field-role-de-l-etape-toggle"));
  fireEvent.click(await screen.findByTestId(key("field-role-de-l-etape-option-" + ID)));
  await waitFor(() => {
    expect(done).toBeDefined();
  });
  hit("fermer-la-configuration");
  await act(async () => {
    await Promise.resolve();
    done();
  });
  expect(screen.queryByTestId("role-selection-ambiguous")).toBeNull();
  expect(x.save).toHaveBeenCalledOnce();
});

it("VE25 [114] modifier la première condition importée conserve la case vide de la seconde branche", () => {
  const x = mount({
    id: "decision",
    kind: "choice",
    cases: [{ when: guard }, null],
    otherwise: f("autre"),
  });
  change(at(1), "/input/archive");
  expect(x.body().cases).toEqual([{ when: { op: "exists", path: "/input/archive" } }, null]);
});
