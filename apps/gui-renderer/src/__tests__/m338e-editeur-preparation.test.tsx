// SPDX-License-Identifier: Apache-2.0
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { WorkflowRunCreateForm } from "../components/WorkflowRunCreateForm";
import { FixtureTransport, type FixtureConfig } from "../test/fixtureTransport";
import type { GuiCommandInput, CommandReceipt } from "../ipc/types";
function present<T>(value: T | null | undefined): T {
  if (value == null) throw new Error("Élément attendu dans le scénario de test.");
  return value;
}

const id = (n: number) => "76000000-0000-4000-8000-" + String(n).padStart(12, "0");
const A = id(1),
  M = id(2),
  V = id(3),
  other = id(4),
  run = id(5),
  hash = "sha256:" + "a".repeat(64),
  scope = "sha256:" + "c".repeat(64);
const wf = {
  workflow_id: "wf.catalogue",
  version: 2,
  workflow_version_id: V,
  digest: hash,
  status: "published",
};
const mission = {
  mission_id: M,
  project_id: A,
  owner_kind: "user",
  state: "active",
  revision: 4,
  title: "Factures",
};
const assignment = {
  event_type: "MissionAssigned",
  aggregate_id: M,
  project_id: A,
  aggregate_revision: 4,
  payload: { scope_ref: scope },
};
const q = (result: unknown) => ({ result, request_id: id(7), watermark: null });
const verified = {
  mission_id: M,
  workflow_version_id: V,
  project_id: A,
  purpose: "operational",
  definition_hash: hash,
  plan: { mission_id: M, mission_revision: 4, scope_manifest_hash: scope },
};
const receipt = (
  x: GuiCommandInput,
  state: CommandReceipt["state"] = "completed",
): CommandReceipt => ({
  aggregate_id: x.aggregate_id,
  command_id: x.command_id,
  receipt_id: id(9),
  state,
  accepted_at: "2026-07-14T08:00:00Z",
  new_revision: 1,
  result_ref: null,
  operation_id: null,
  event_cursor: { stream_id: id(5), sequence: 18 },
});
const names = (n: string) => "workflow-run-preparation-fields-" + n;
const c = (n: string) => "workflow-run-create-form-" + n;
const press = (s: string) => fireEvent.click(screen.getByTestId(s));
const get = (s: string) => screen.getByTestId(names(s));
const submit = () => press(names("btn-preparer-l-execution-2"));
const expert = () => press(names("btn-retour-a-la-preparation-guid"));
const edit = (e: Element, value: string) => fireEvent.change(e, { target: { value } });
const open = () => press(c("disclosure-preparer-une-execution"));
const ready = () =>
  waitFor(() => {
    expect(get("btn-preparer-l-execution-2")).toBeEnabled();
  });
const busy = (): never => {
  throw Object.assign(new Error("Indisponible"), { code: "ResourceBusy" });
};
const toggleInput = () => press(names("disclosure-donnees-d-entree-facultatif"));
const confirmed = () => screen.findByTestId(c("btn-consulter-l-execution-creee"));
function mount(opts: FixtureConfig = {}) {
  const onConsult = vi.fn(),
    onConfirmed = vi.fn(),
    onPublish = vi.fn(),
    onMission = vi.fn();
  const bus = new FixtureTransport({
    queries: {
      ListWorkflows: q({ items: [wf] }),
      ListMissions: q({ items: [mission] }),
      SearchEvents: q({ items: [assignment] }),
      GetRun: (r) => q({ ...verified, run_id: r.payload.run_id }),
      ...opts.queries,
    },
    commands: { CreateRun: (r) => receipt(r), ...opts.commands },
  });
  render(
    <WorkflowRunCreateForm
      projectId={A}
      transport={bus}
      onConsult={onConsult}
      onConfirmed={onConfirmed}
      onPublishWorkflow={onPublish}
      onOpenMissions={onMission}
    />,
  );
  return {
    bus,
    onConsult,
    onConfirmed,
    onPublish,
    onMission,
    requests: () => bus.commands("CreateRun").map((y) => y.request),
  };
}
it("PR01 [1 4 5 14 20 24 25 26 27] relit l’ID demandé, conserve les entrées cachées et ouvre une seconde préparation vide", async () => {
  const x = mount();
  expect(x.bus.queries("ListWorkflows")).toHaveLength(0);
  open();
  await ready();
  edit(get("input-motif-de-selection"), "  Vérifier la révision 4  ");
  toggleInput();
  const editor = screen.getByTestId("workflow-run-inputs-json");
  await waitFor(() => {
    expect(editor).toBeVisible();
  });
  edit(editor, '{"lots":[1,2],"titre":"été"}');
  toggleInput();
  await waitFor(() => {
    expect(editor).not.toBeVisible();
  });
  submit();
  fireEvent.click(await confirmed());
  expect(x.requests()).toHaveLength(1);
  const call = present(x.requests()[0]);
  expect(call.payload).toMatchObject({
    mission_id: M,
    scope_ref: scope,
    selection_reason: "Vérifier la révision 4",
    inputs: { lots: [1, 2], titre: "été" },
    source: { id: wf.workflow_id, version: 2, digest: hash },
  });
  expect(x.onConsult).toHaveBeenLastCalledWith(call.aggregate_id);
  expect(x.onConfirmed).toHaveBeenCalledOnce();
  press(c("btn-preparer-une-autre-execution"));
  await ready();
  expect(get("input-motif-de-selection")).not.toHaveValue("  Vérifier la révision 4  ");
  expect(screen.getByTestId("workflow-run-inputs-json")).toHaveValue("");
  open();
  await waitFor(() => {
    expect(get("btn-preparer-l-execution-2")).not.toBeVisible();
  });
});
it("PR02 [2] après une lecture interrompue, relire la même exécution sans renvoyer la création", async () => {
  let n = 0;
  const x = mount({
    queries: { GetRun: (r) => (++n === 1 ? busy() : q({ ...verified, run_id: r.payload.run_id })) },
  });
  open();
  await ready();
  submit();
  fireEvent.click(await screen.findByTestId(c("btn-relire-l-execution-demandee")));
  await confirmed();
  expect(x.onConfirmed).toHaveBeenCalledOnce();
  expect(x.requests()).toHaveLength(1);
  expect(x.bus.queries("GetRun").map((e) => e.request.payload.run_id)).toEqual([
    present(x.requests()[0]).aggregate_id,
    present(x.requests()[0]).aggregate_id,
  ]);
});
it("PR03 [3] absence confirmée, retour à la préparation avec motif intact et focus au résumé", async () => {
  const x = mount({
    queries: {
      GetRun: () => {
        throw Object.assign(new Error("Exécution absente"), { code: "NotFoundOrHidden" });
      },
    },
  });
  open();
  await ready();
  edit(get("input-motif-de-selection"), "Etape interrompue");
  submit();
  fireEvent.click(await screen.findByTestId(c("btn-revenir-au-formulaire")));
  await ready();
  expect(get("input-motif-de-selection")).toHaveValue("Etape interrompue");
  expect(x.onConfirmed).not.toHaveBeenCalled();
  expect(x.requests()).toHaveLength(1);
  expect(screen.getByTestId(c("disclosure-preparer-une-execution"))).toHaveFocus();
});
it("PR04 [6 7 8] erreur du catalogue puis navigation aller-retour sur le curseur exact", async () => {
  let n = 0;
  const x = mount({
    queries: {
      ListWorkflows: (r) =>
        ++n === 1
          ? busy()
          : q({ items: [wf], next_cursor: r.payload.opaque_cursor ? null : "deux" }),
    },
  });
  open();
  fireEvent.click(await screen.findByTestId(names("btn-relire")));
  fireEvent.click(await screen.findByTestId(names("btn-page-suivante")));
  fireEvent.click(await screen.findByTestId(names("btn-page-precedente")));
  await waitFor(() => {
    expect(
      x.bus.queries("ListWorkflows").map((a) => a.request.payload.opaque_cursor ?? "initial"),
    ).toEqual(["initial", "initial", "deux", "initial"]);
  });
  expect(get("btn-preparer-l-execution-2")).toBeDisabled();
});
it("PR05 [9 10 11 12 13 28] la saisie experte conserve sa raison et ses valeurs, un JSON invalide empêche la commande", async () => {
  const x = mount();
  open();
  await ready();
  expert();
  const refs = screen.getAllByTestId(names("input-item-l394"));
  expect(refs).toHaveLength(6);
  const entries = ["wf.remise", "4", hash, M.toUpperCase(), scope, run];
  entries.forEach((v, i) => {
    edit(present(refs[i]), "");
    edit(present(refs[i]), v);
  });
  edit(get("input-reason"), "  Vente 2026  ");
  edit(get("input-donnees-d-entree-json"), "{");
  fireEvent.submit(get("form-item-l386"));
  expect(x.requests()).toHaveLength(0);
  edit(get("input-donnees-d-entree-json"), '{"colonne":2}');
  expert();
  expect(get("alert-des-references-saisies-en-mo")).toBeVisible();
  expert();
  expect(
    screen.getAllByTestId(names("input-item-l394")).map((a) => (a as HTMLInputElement).value),
  ).toEqual(entries);
  press(names("btn-preparer-l-execution"));
  await confirmed();
  expect(present(x.requests()[0]).payload).toMatchObject({
    source: { id: "wf.remise", version: 4, digest: hash },
    mission_id: M,
    scope_ref: scope,
    selection_reason: "Vente 2026",
    inputs: { colonne: 2 },
    predecessor_run_id: run,
  });
});
it("PR06 [16 19] à vide, propose séparément les deux bons panneaux", async () => {
  const x = mount({ queries: { ListWorkflows: q({ items: [] }), ListMissions: q({ items: [] }) } });
  open();
  fireEvent.click(await screen.findByTestId(names("btn-ouvrir-les-brouillons")));
  expect(x.onPublish).toHaveBeenCalledOnce();
  expect(x.onMission).not.toHaveBeenCalled();
  press(names("btn-ouvrir-les-missions"));
  expect(x.onMission).toHaveBeenCalledOnce();
  expect(x.requests()).toHaveLength(0);
});
it("PR07 [18] une seule relecture suffit à rétablir le périmètre et le bon envoi", async () => {
  let n = 0;
  const x = mount({
    queries: { SearchEvents: () => (++n === 1 ? busy() : q({ items: [assignment] })) },
  });
  open();
  fireEvent.click(await screen.findByTestId(names("btn-relire-le-perimetre")));
  await ready();
  submit();
  await confirmed();
  expect(present(x.requests()[0]).payload.scope_ref).toBe(scope);
  expect(x.bus.queries("SearchEvents")).toHaveLength(2);
});
it("PR08 [15 17 21 22 23] version et mission explicites, affichage du graphe, antécédent final uniquement", async () => {
  const x = mount({
    queries: {
      ListWorkflows: q({
        items: [{ ...wf, workflow_id: "wf.second", workflow_version_id: other }, wf],
      }),
      ListMissions: q({ items: [{ ...mission, mission_id: other, title: "Factures" }, mission] }),
      ListRuns: q({
        project_id: A,
        items: [
          { mission_id: other, run_id: id(8), state: "failed" },
          { mission_id: M, run_id: id(9), state: "running" },
          { mission_id: M, run_id: run, state: "failed", workflow_version_id: V },
        ],
      }),
      GetWorkflowVersion: q({ workflow_version_id: V, digest: hash }),
    },
  });
  open();
  await screen.findByTestId(names("field-version-publiee-toggle"));
  press(names("field-version-publiee-toggle"));
  fireEvent.click(await screen.findByTestId(names("field-version-publiee-option-" + V)));
  press(names("field-mission-toggle"));
  fireEvent.click(await screen.findByTestId(names("field-mission-option-" + M)));
  await ready();
  press(names("disclosure-voir-les-etapes-et-leurs-ent"));
  await waitFor(() => {
    expect(
      present(x.bus.queries("GetWorkflowVersion")[0]).request.payload.workflow_version_id,
    ).toBe(V);
  });
  press(names("disclosure-voir-les-etapes-et-leurs-ent"));
  press(names("disclosure-execution-precedente-p0"));
  fireEvent.click(await screen.findByTestId(names("field-execution-precedente-toggle")));
  fireEvent.click(await screen.findByTestId(names("field-execution-precedente-option-" + run)));
  submit();
  await confirmed();
  expect(present(x.requests()[0]).payload).toMatchObject({
    mission_id: M,
    predecessor_run_id: run,
    source: { id: wf.workflow_id, version: wf.version },
  });
});
it.each(["{", "[1]", "null", "1", '{"num":9007199254740993}', '{"rate":1e999}'])(
  "PR09 [24 26] la saisie erronée %s reste bloquante même si le volet est fermé",
  async (bad) => {
    const x = mount();
    open();
    await ready();
    toggleInput();
    await waitFor(() => {
      expect(screen.getByTestId("workflow-run-inputs-json")).toBeVisible();
    });
    edit(screen.getByTestId("workflow-run-inputs-json"), bad);
    toggleInput();
    await screen.findByTestId(names("alert-item-l883"));
    expect(get("btn-preparer-l-execution-2")).toBeDisabled();
    fireEvent.submit(get("form-des-references-saisies-en-mo"));
    expect(x.requests()).toHaveLength(0);
  },
);
it.each(["blocked", "rejected"] as const)(
  "PR10 [14] reçu %s, la lecture de GetRun ne doit pas démarrer",
  async (state) => {
    const x = mount({ commands: { CreateRun: (r) => receipt(r, state) } });
    open();
    await ready();
    submit();
    await screen.findByTestId(
      c("alert-preparation-" + (state === "blocked" ? "bloquee" : "refusee")),
    );
    expect(x.bus.queries("GetRun")).toHaveLength(0);
    expect(x.onConfirmed).not.toHaveBeenCalled();
  },
);
it.each([
  { project_id: other },
  { mission_id: other },
  { purpose: "evaluation" },
  { workflow_version_id: other },
  { definition_hash: scope },
  { plan: { mission_id: M, mission_revision: 3, scope_manifest_hash: scope } },
])("PR11 [2] ne confirme aucune référence incohérente (%j)", async (patch) => {
  const x = mount({
    queries: { GetRun: (r) => q({ ...verified, run_id: r.payload.run_id, ...patch }) },
  });
  open();
  await ready();
  submit();
  await screen.findByTestId(c("btn-relire-l-execution-demandee"));
  expect(x.onConfirmed).not.toHaveBeenCalled();
});
it("PR12 [8] la pagination bloque quand la page renvoie son propre curseur", async () => {
  const x = mount({ queries: { ListWorkflows: q({ items: [wf], next_cursor: "identique" }) } });
  open();
  fireEvent.click(await screen.findByTestId(names("btn-page-suivante")));
  await screen.findByTestId(names("btn-page-precedente"));
  expect(x.bus.queries("ListWorkflows")).toHaveLength(2);
  const again = screen.queryByTestId(names("btn-page-suivante"));
  if (again) fireEvent.click(again);
  await act(async () => {
    await Promise.resolve();
  });
  expect(x.bus.queries("ListWorkflows")).toHaveLength(2);
});
it("PR13 [26] un objet avec deux valeurs pour la même entrée ne doit pas soumettre le dernier montant silencieusement", async () => {
  const x = mount();
  open();
  await ready();
  toggleInput();
  await waitFor(() => {
    expect(screen.getByTestId("workflow-run-inputs-json")).toBeVisible();
  });
  edit(screen.getByTestId("workflow-run-inputs-json"), '{"montant":17,"montant":99}');
  submit();
  await act(async () => {
    await Promise.resolve();
  });
  expect(x.requests().map((t) => t.payload.inputs)).toEqual([]);
});
it("PR14 [10] la relecture en mode avancé doit refuser un plan qui vise une autre empreinte de périmètre", async () => {
  const x = mount({
    queries: {
      GetRun: (r) =>
        q({
          ...verified,
          plan: { ...verified.plan, scope_manifest_hash: hash },
          run_id: r.payload.run_id,
        }),
    },
  });
  open();
  await ready();
  expert();
  press(names("btn-preparer-l-execution"));
  await act(async () => {
    await Promise.resolve();
  });
  expect(x.bus.queries("GetRun")).toHaveLength(1);
  expect(present(x.requests()[0]).payload.scope_ref).toBe(scope);
  expect(x.onConfirmed).not.toHaveBeenCalled();
});

it("PR15 [28] un retour immédiat en mode avancé garde les références encore en relecture", async () => {
  const x = mount();
  open();
  await ready();
  expert();
  const refs = () =>
    screen.getAllByTestId(names("input-item-l394")).map((a) => (a as HTMLInputElement).value);
  const original = refs();
  expect(original.slice(0, 5)).toEqual([wf.workflow_id, "2", hash, M, scope]);
  expert();
  expert();
  await act(async () => {
    await Promise.resolve();
  });
  expect(x.requests()).toHaveLength(0);
  expect(refs()).toEqual(original);
});
it("PR16 [2] la relecture guidée refuse un plan qui vise une autre empreinte de périmètre", async () => {
  const x = mount({
    queries: {
      GetRun: (r) =>
        q({
          ...verified,
          plan: { ...verified.plan, scope_manifest_hash: hash },
          run_id: r.payload.run_id,
        }),
    },
  });
  open();
  await ready();
  submit();
  await screen.findByTestId(c("btn-relire-l-execution-demandee"));
  expect(present(x.requests()[0]).payload.scope_ref).toBe(scope);
  expect(x.onConfirmed).not.toHaveBeenCalled();
});

it("PR17 [1] sans projet le formulaire n’envoie rien avant l’ouverture dans le bon projet", async () => {
  const bus = new FixtureTransport({
    queries: {
      ListWorkflows: q({ items: [wf] }),
      ListMissions: q({ items: [mission] }),
      SearchEvents: q({ items: [assignment] }),
    },
  });
  const fn = vi.fn();
  const view = (p: string) => (
    <WorkflowRunCreateForm projectId={p} transport={bus} onConsult={fn} onConfirmed={fn} />
  );
  const ui = render(view(""));
  expect(ui.container).toBeEmptyDOMElement();
  expect(bus.calls).toHaveLength(0);
  ui.rerender(view(A));
  open();
  await ready();
  expect(present(bus.queries("ListMissions")[0]).request.project_id).toBe(A);
});
it.each([
  { code: "InvalidArgument", reason_code: "SUCCESSOR_EXISTS" },
  { code: "ResourceBusy", reason_code: "PREDECESSOR_NOT_TERMINAL" },
  { code: "Conflict", retry_class: "never" },
  { code: "NotFoundOrHidden", retry_class: "never" },
])(
  "PR18 [27] un échec métier %j permet de corriger les choix sans afficher un succès",
  async (cause) => {
    const t = mount({
      commands: {
        CreateRun: () => {
          throw Object.assign(new Error("Conflit de révision"), cause);
        },
      },
    });
    open();
    await ready();
    submit();
    await screen.findByTestId(c("alert-preparation-refusee"));
    expect(t.onConfirmed).not.toHaveBeenCalled();
    expect(t.bus.queries("GetRun")).toHaveLength(0);
    await ready();
  },
);
it.each(["perdu", "autre"])(
  "PR19 [27] reçu %s, la relecture corrèle le bon run avant de le confirmer",
  async (mode) => {
    const x = mount({
      commands: {
        CreateRun: (r) =>
          mode === "perdu"
            ? Promise.reject(new Error("interruption"))
            : { ...receipt(r), aggregate_id: other, command_id: id(23) },
      },
    });
    open();
    await ready();
    submit();
    await confirmed();
    expect(x.onConfirmed).toHaveBeenCalledOnce();
    expect(x.bus.queries("GetRun")[0]?.request.payload.run_id).toBe(
      present(x.requests()[0]).aggregate_id,
    );
  },
);
it("PR20 [10 11 13] le motif de sélection blanc ne crée pas d’exécution avancée", async () => {
  const x = mount();
  open();
  await ready();
  expert();
  edit(get("input-reason"), "    ");
  press(names("btn-preparer-l-execution"));
  await screen.findByTestId(c("alert-preparation-refusee"));
  expect(x.requests()).toHaveLength(0);
  expect(get("input-reason")).toHaveValue("    ");
});
it("PR21 [15 17 20] filtrer les versions hors limites, conserver une mission prête à nom technique et soumettre la version maximale", async () => {
  const x = mount({
    queries: {
      ListWorkflows: q({
        items: [
          { ...wf, version: 0 },
          { ...wf, version: 4294967296 },
          { ...wf, digest: "inconnu" },
          { ...wf, workflow_id: id(88), version: 4294967295 },
        ],
      }),
      ListMissions: q({ items: [{ ...mission, title: id(77), state: "ready" }] }),
    },
  });
  open();
  await ready();
  submit();
  await confirmed();
  expect(present(x.requests()[0]).payload).toMatchObject({
    source: { version: 4294967295, id: id(88) },
    mission_id: M,
  });
});
it("PR22 [22 23] l’antécédent peut être effacé après choix d’une version absente du catalogue", async () => {
  const x = mount({
    queries: {
      ListRuns: q({
        project_id: A,
        items: [
          { run_id: run, mission_id: M, workflow_version_id: other, state: "cancelled" },
          { run_id: id(28), mission_id: M, workflow_version_id: "wf.historique", state: "failed" },
        ],
      }),
    },
  });
  open();
  await ready();
  press(names("disclosure-execution-precedente-p0"));
  fireEvent.click(await screen.findByTestId(names("field-execution-precedente-toggle")));
  fireEvent.click(await screen.findByTestId(names("field-execution-precedente-option-" + run)));
  press(names("field-execution-precedente-clear"));
  submit();
  await confirmed();
  expect(present(x.requests()[0]).payload).not.toHaveProperty("predecessor_run_id");
});
it("PR23 [21 22] une liste d’exécutions d’un autre projet laisse la sélection vide et permet la relecture", async () => {
  let n = 0;
  const x = mount({
    queries: {
      ListRuns: () =>
        q({
          project_id: ++n === 1 ? other : A,
          items: [{ run_id: run, mission_id: M, state: "succeeded" }],
        }),
    },
  });
  open();
  await ready();
  press(names("disclosure-execution-precedente-p0"));
  fireEvent.click(await screen.findByTestId(names("btn-relire")));
  fireEvent.click(await screen.findByTestId(names("field-execution-precedente-toggle")));
  fireEvent.click(await screen.findByTestId(names("field-execution-precedente-option-" + run)));
  submit();
  await confirmed();
  expect(x.bus.queries("ListRuns")).toHaveLength(2);
  expect(present(x.requests()[0]).payload.predecessor_run_id).toBe(run);
});

it.each(["guidé", "avancé"])(
  "PR24 [9 13 14 27] une seconde activation pendant la création en mode %s n’ajoute aucune commande ni lecture",
  async (mode) => {
    let done!: () => void;
    const t = mount({
      commands: {
        CreateRun: (r) =>
          new Promise<CommandReceipt>((resolve) => {
            done = () => {
              resolve(receipt(r));
            };
          }),
      },
    });
    open();
    await ready();
    if (mode === "avancé") expert();
    const trigger = get(
      mode === "avancé" ? "btn-preparer-l-execution" : "btn-preparer-l-execution-2",
    );
    expect(trigger).toBeEnabled();
    fireEvent.click(trigger);
    fireEvent.click(trigger);
    expect(t.requests()).toHaveLength(1);
    expect(t.bus.queries("GetRun")).toHaveLength(0);
    await act(async () => {
      await Promise.resolve();
      done();
    });
    await confirmed();
    expect(t.onConfirmed).toHaveBeenCalledOnce();
    expect(t.bus.queries("GetRun")).toHaveLength(1);
    expect(present(t.bus.queries("GetRun")[0]).request.payload.run_id).toBe(
      present(t.requests()[0]).aggregate_id,
    );
  },
);
it("PR25 [14 20 28] les références manuelles conservées ne remplacent pas le workflow après retour au mode guidé", async () => {
  const x = mount();
  open();
  await ready();
  expert();
  edit(present(screen.getAllByTestId(names("input-item-l394"))[0]), "wf.manuel");
  expert();
  await ready();
  expect(get("alert-des-references-saisies-en-mo")).toBeVisible();
  edit(get("input-motif-de-selection"), "Justification guidée");
  submit();
  await confirmed();
  expect(x.requests()).toHaveLength(1);
  expect(present(x.requests()[0]).payload).toMatchObject({
    source: { id: wf.workflow_id, version: 2 },
    selection_reason: "Justification guidée",
  });
});
