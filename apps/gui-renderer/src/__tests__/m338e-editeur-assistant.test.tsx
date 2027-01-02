// SPDX-License-Identifier: Apache-2.0
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi, afterEach, beforeEach } from "vitest";
import { WorkflowCreationWizard } from "../components/wizards/WorkflowCreationWizard";
import { FixtureTransport, type FixtureConfig } from "../test/fixtureTransport";
import type { GuiCommandInput, CommandReceipt } from "../ipc/types";
import { setActiveLocale } from "../i18n";
function present<T>(value: T | null | undefined): T {
  if (value == null) throw new Error("Élément attendu dans le scénario de test.");
  return value;
}

const id = (n: number) => "75000000-0000-4000-8000-" + String(n).padStart(12, "0");
const A = id(1),
  B = id(2);
const projects = [
  { project_id: A, name: "Factures", revision: 1 },
  { project_id: B, name: "Reçus", revision: 2 },
];
const q = (result: unknown) => ({ result, request_id: id(7), watermark: null });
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
const go = (key: string) => fireEvent.click(screen.getByTestId(key));
const wiz = (key: string) => "workflow-wizard-" + key;
const c = (key: string) => "workflow-creation-wizard-" + key;
const report = "workflow-template-report-synthesis",
  recur = "workflow-template-recurring-automation";
const name = () => screen.getByTestId<HTMLInputElement>(c("input-item-l1081"));
const descr = () => screen.getByTestId<HTMLTextAreaElement>(c("input-item-l1096"));
const edit = (el: Element, value: string) => fireEvent.change(el, { target: { value } });
const save = () => go(wiz("save"));
const next = () => go(wiz("next"));
const start = () => {
  go(report);
  next();
};
const back = () => go(c("btn-item-l1456"));
const close = () => go(c("btn-fermer-l-assistant-workflow"));
const csv = (filename: string, text: string | Promise<string>) =>
  fireEvent.change(screen.getByTestId("workflow-inline-csv-input"), {
    target: { files: [{ name: filename, text: () => Promise.resolve(text) }] },
  });
const failed = (code: string): never => {
  throw Object.assign(new Error("Relecture interrompue"), { code });
};
const missing = () => failed("NotFound");
const lost = () => failed("OutcomeUnknown");
function mount(opts: FixtureConfig = {}, initial: string | null = A) {
  const onClose = vi.fn(),
    onCreated = vi.fn(),
    submitted = vi.fn();
  const bus = new FixtureTransport({
    queries: { ListProjects: q({ items: projects }), ...opts.queries },
    commands: {
      CreateWorkflowDraft: (r) => receipt(r),
      ValidateWorkflowDraft: (r) => receipt(r),
      ...opts.commands,
    },
  });
  const view = (open = true) => (
    <WorkflowCreationWizard
      transport={bus}
      isOpen={open}
      initialProjectId={initial}
      onCreated={onCreated}
      onClose={onClose}
      onSubmissionStateChange={submitted}
    />
  );
  const page = render(view());
  return {
    onCreated,
    onClose,
    bus,
    submitted,
    reopen: () => {
      page.rerender(view(false));
      page.rerender(view());
    },
    unmount: page.unmount,
    creates: () => bus.commands("CreateWorkflowDraft").map((r) => r.request),
  };
}
const source = (x: GuiCommandInput) =>
  JSON.parse((x.payload.source as { text: string }).text) as { name: string; description: string };
beforeEach(() => {
  window.history.replaceState(null, "", "/");
  window.sessionStorage.clear();
});
afterEach(() => {
  window.history.replaceState(null, "", "/");
  window.sessionStorage.clear();
  setActiveLocale("fr");
});
it.each(["escape", "croix", "annuler"])(
  "CW01 [29 30 43] la fermeture par %s appelle le parent une fois sans création",
  async (how) => {
    const user = userEvent.setup();
    const t = mount();
    if (how === "escape") {
      screen.getByTestId(report).focus();
      await user.keyboard("{Escape}");
    }
    if (how === "croix") close();
    if (how === "annuler") go(c("btn-annuler"));
    expect(t.onClose).toHaveBeenCalledOnce();
    expect(t.creates()).toHaveLength(0);
  },
);
it("CW02 [31 42 44] la navigation au clavier donne le focus au modèle actif et conserve la personnalisation par modèle", () => {
  const t = mount();
  go(report);
  const current = () => screen.getByTestId(report),
    other = () => screen.getByTestId(recur);
  fireEvent.keyDown(current(), { key: "ArrowRight" });
  expect(other()).toHaveFocus();
  expect(other()).toHaveAttribute("aria-checked", "true");
  fireEvent.keyDown(other(), { key: "ArrowUp" });
  expect(current()).toHaveFocus();
  next();
  expect(window.location.search).toContain("wizardStep=2");
  edit(name(), "Années résumées");
  back();
  expect(current()).toHaveAttribute("aria-checked", "true");
  expect(window.location.search).not.toContain("wizardStep=2");
  fireEvent.keyDown(current(), { key: "ArrowDown" });
  next();
  expect(name()).not.toHaveValue("Années résumées");
  back();
  fireEvent.keyDown(other(), { key: "ArrowLeft" });
  next();
  expect(name()).toHaveValue("Années résumées");
  expect(t.creates()).toHaveLength(0);
});
it("CW03 [32 33 34] réinitialiser une session rechargée remet nom, objectif et source aux valeurs initiales", async () => {
  const initial = mount();
  start();
  const title = name().value,
    goal = descr().value;
  edit(name(), "Synthèse personnalisée");
  edit(descr(), "Objectif provisoire");
  const link = window.location.search;
  initial.unmount();
  window.history.replaceState(null, "", "/" + link);
  const t = mount();
  expect(name()).toHaveValue("Synthèse personnalisée");
  expect(descr()).toHaveValue("Objectif provisoire");
  go(c("btn-reinitialiser-aux-valeurs-du"));
  expect(name()).toHaveValue(title);
  expect(descr()).toHaveValue(goal);
  expect(screen.queryByTestId(wiz("restored-session-notice"))).toBeNull();
  save();
  await waitFor(() => {
    expect(t.onCreated).toHaveBeenCalledOnce();
  });
  expect(source(present(t.creates()[0]))).toMatchObject({
    name: title,
    description: goal,
    model_policy: "forbidden",
  });
});
it("CW04 [33 34 35 36 37 45] après une erreur de projets, relit la bonne liste puis encode la cible, la politique et les deux saisies", async () => {
  let retry = 0;
  const t = mount({
    queries: {
      ListProjects: () => (++retry === 1 ? failed("ResourceBusy") : q({ items: projects })),
    },
  });
  start();
  fireEvent.click(await screen.findByTestId(c("btn-reessayer-la-lecture-des-pro")));
  await waitFor(() => {
    expect(screen.queryByTestId(wiz("projects-error"))).toBeNull();
  });
  edit(name(), "  Été 2027… ");
  edit(descr(), "  Bilan de juillet  ");
  for (const [k, v] of [
    ["projet-cible", B],
    ["politique-ia", "allowed_bounded"],
  ] as const) {
    const prefix = c("fselect-" + k + "-");
    go(prefix + "toggle");
    fireEvent.click(await screen.findByTestId(prefix + "option-" + v));
  }
  save();
  await waitFor(() => {
    expect(t.onCreated).toHaveBeenCalledOnce();
  });
  const r = present(t.creates()[0]);
  expect(r.project_id).toBe(B);
  expect(t.bus.queries("ListProjects")).toHaveLength(2);
  expect(source(r)).toMatchObject({
    name: "Été 2027…",
    description: "Bilan de juillet",
    workflow_id: "wf.ete.2027",
    model_policy: "allowed_bounded",
    budget: { max_llm_calls: 4 },
  });
  expect(t.bus.commands("ValidateWorkflowDraft")).toHaveLength(0);
  expect(t.onClose).toHaveBeenCalledOnce();
});
it("CW05 [38] remplace un fichier trop court par deux lignes délimitées et vérifie le résumé envoyé", async () => {
  const t = mount();
  start();
  csv("vide.csv", "a;b");
  await screen.findByTestId("workflow-inline-csv-error");
  expect(descr().value).not.toContain("vide.csv");
  csv("ok.csv", "a;b\r\n1;2\r\n3;4\r\n");
  await screen.findByTestId("workflow-inline-csv-valid");
  expect(descr().value).toContain("[CSV: ok.csv (2 rows, cols: a, b)]");
  save();
  await waitFor(() => {
    expect(t.onCreated).toHaveBeenCalledOnce();
  });
  expect(source(present(t.creates()[0])).description).toBe(descr().value);
});
it.each([
  "applied",
  "accepted",
  "completed",
  "in_progress",
  "failed",
  "blocked",
  "rejected",
  "absent",
  "busy",
])(
  "CW06 [39] en cas de création incertaine, vérifie le brouillon puis le reçu %s dans la cible d’origine",
  async (state) => {
    const t = mount({
      queries: {
        GetWorkflowDraft: missing,
        GetCommandReceipt: () =>
          state === "absent" ? missing() : state === "busy" ? failed("ResourceBusy") : q({ state }),
      },
      commands: { CreateWorkflowDraft: lost },
    });
    start();
    save();
    fireEvent.click(await screen.findByTestId(wiz("verify-uncertain")));
    await screen.findByTestId(c("alert-item-l1384"));
    const call = present(t.creates()[0]);
    expect(present(t.bus.queries("GetWorkflowDraft")[0]).request).toMatchObject({
      project_id: A,
      payload: { draft_id: call.aggregate_id },
    });
    expect(present(t.bus.queries("GetCommandReceipt")[0]).request).toMatchObject({
      project_id: A,
      payload: { command_id: call.command_id },
    });
    const saveButton = screen.getByTestId(wiz("save"));
    if (["failed", "blocked", "rejected", "absent"].includes(state))
      expect(saveButton).toBeEnabled();
    else expect(saveButton).toBeDisabled();
    expect(t.creates()).toHaveLength(1);
    expect(t.onCreated).not.toHaveBeenCalled();
  },
);
it("CW07 [40] après perte du reçu, seul un déverrouillage explicite permet une tentative indépendante", async () => {
  let n = 0;
  const t = mount({ commands: { CreateWorkflowDraft: (r) => (++n === 1 ? lost() : receipt(r)) } });
  start();
  save();
  await screen.findByTestId(wiz("unlock-uncertain"));
  expect(screen.getByTestId(wiz("save"))).toBeDisabled();
  go(wiz("unlock-uncertain"));
  expect(screen.getByTestId(wiz("save"))).toBeEnabled();
  save();
  await waitFor(() => {
    expect(t.onClose).toHaveBeenCalledOnce();
  });
  expect(new Set(t.creates().map((x) => x.command_id)).size).toBe(2);
  expect(t.onCreated).toHaveBeenCalledWith(
    present(t.creates()[1]).aggregate_id,
    expect.any(String),
    A,
  );
});
it("CW08 [41] la validation refusée conserve une seule création et permet de rejoindre le brouillon", async () => {
  const t = mount({ commands: { ValidateWorkflowDraft: (r) => receipt(r, "rejected") } });
  start();
  save();
  fireEvent.click(await screen.findByTestId(c("btn-ouvrir-le-brouillon-enregist")));
  expect(t.onClose).toHaveBeenCalledOnce();
  expect(t.onCreated).toHaveBeenCalledOnce();
  expect(t.creates()).toHaveLength(1);
  expect(present(t.bus.commands("ValidateWorkflowDraft")[0]).request.payload).toMatchObject({
    draft_id: present(t.creates()[0]).aggregate_id,
    draft_revision: 1,
  });
});
it("CW09 [39] une lecture du bon brouillon confirme la création sans seconde écriture", async () => {
  const t = mount({
    queries: { GetWorkflowDraft: (r) => q({ draft_id: r.payload.draft_id, project_id: A }) },
    commands: { CreateWorkflowDraft: lost },
  });
  start();
  save();
  fireEvent.click(await screen.findByTestId(wiz("verify-uncertain")));
  await waitFor(() => {
    expect(t.onClose).toHaveBeenCalledOnce();
  });
  expect(t.creates()).toHaveLength(1);
  expect(t.onCreated).toHaveBeenLastCalledWith(
    present(t.creates()[0]).aggregate_id,
    expect.any(String),
    A,
  );
});
it("CW10 [39] la relecture d’un autre brouillon ne doit pas confirmer la création incertaine", async () => {
  const t = mount({
    queries: { GetWorkflowDraft: q({ draft_id: id(88), project_id: B }) },
    commands: { CreateWorkflowDraft: lost },
  });
  start();
  save();
  fireEvent.click(await screen.findByTestId(wiz("verify-uncertain")));
  await act(async () => {
    await Promise.resolve();
  });
  expect(present(t.bus.queries("GetWorkflowDraft")[0]).request.payload.draft_id).toBe(
    present(t.creates()[0]).aggregate_id,
  );
  expect(t.onCreated).not.toHaveBeenCalled();
  expect(t.onClose).not.toHaveBeenCalled();
});
it("CW11 [42 40] un retour au même modèle ne doit pas déverrouiller un enregistrement incertain", async () => {
  const t = mount({ commands: { CreateWorkflowDraft: lost } });
  start();
  save();
  await screen.findByTestId(wiz("unlock-uncertain"));
  expect(screen.getByTestId(wiz("save"))).toBeDisabled();
  back();
  start();
  save();
  await act(async () => {
    await Promise.resolve();
  });
  expect(t.creates()).toHaveLength(1);
});
it("CW12 [45] un reçu d’un autre brouillon ne doit ni confirmer ni valider la création courante", async () => {
  const t = mount({
    commands: {
      CreateWorkflowDraft: (r) => ({ ...receipt(r), aggregate_id: id(88), command_id: id(87) }),
    },
  });
  start();
  save();
  await act(async () => {
    await Promise.resolve();
  });
  expect(t.creates()).toHaveLength(1);
  expect(t.bus.commands("ValidateWorkflowDraft")).toHaveLength(0);
  expect(t.onCreated).not.toHaveBeenCalled();
});
it("CW13 [38] une cellule citée sur deux lignes représente un seul enregistrement", async () => {
  mount();
  start();
  csv("libellés.csv", 'a,b\n1,"un\nlibellé"');
  await screen.findByTestId("workflow-inline-csv-valid");
  expect(descr().value).toContain("libellés.csv (1 rows, cols: a, b)");
});
it("CW14 [38] la seconde sélection gagne quand les lectures CSV reviennent dans l’ordre inverse", async () => {
  mount();
  start();
  let release!: (s: string) => void;
  csv(
    "ancien.csv",
    new Promise<string>((resolve) => {
      release = resolve;
    }),
  );
  csv("récent.csv", "colonne\nnouveau");
  expect(await screen.findByTestId("workflow-inline-csv-valid")).toHaveTextContent("récent.csv");
  await act(async () => {
    await Promise.resolve();
    release("colonne\nancien");
  });
  expect(screen.getByTestId("workflow-inline-csv-valid")).toHaveTextContent("récent.csv");
  expect(descr().value).not.toContain("ancien.csv");
});
it("CW15 [38] une nouvelle ouverture vierge ne doit pas annoncer le fichier du brouillon précédent", async () => {
  const t = mount();
  start();
  csv("ancien.csv", "a\n1");
  await screen.findByTestId("workflow-inline-csv-valid");
  close();
  t.reopen();
  start();
  expect(descr().value).not.toContain("ancien.csv");
  expect(screen.queryByTestId("workflow-inline-csv-valid")).toBeNull();
});
it("CW16 [39] une relecture tardive ne doit pas fermer la nouvelle session d’édition", async () => {
  let done!: () => void;
  const t = mount({
    queries: {
      GetWorkflowDraft: (r) =>
        new Promise((resolve) => {
          done = () => {
            resolve(q({ draft_id: r.payload.draft_id, project_id: A }));
          };
        }),
    },
    commands: { CreateWorkflowDraft: lost },
  });
  start();
  save();
  fireEvent.click(await screen.findByTestId(wiz("verify-uncertain")));
  await waitFor(() => {
    expect(done).toBeDefined();
  });
  close();
  t.reopen();
  start();
  edit(name(), "Autre travail");
  expect(t.onClose).toHaveBeenCalledOnce();
  await act(async () => {
    await Promise.resolve();
    done();
  });
  expect(t.onClose).toHaveBeenCalledOnce();
  expect(name()).toHaveValue("Autre travail");
});
it("CW17 [44] sous EN, le bouton d’accès à la personnalisation doit être traduit", () => {
  setActiveLocale("en");
  mount();
  expect(screen.getByTestId(wiz("next"))).not.toHaveTextContent("Continuer");
});

const storageKey = "unleash:workflow-wizard-draft";
const storeWizard = (data: unknown) => {
  window.history.replaceState(null, "", "/workflows?wizardStep=2&wizardTemplate=report-synthesis");
  window.sessionStorage.setItem(storageKey, JSON.stringify(data));
};
it.each([
  null,
  { entries: "vide" },
  {
    entries: [
      0,
      [],
      ["x", 4],
      ["absent", {}],
      ["report-synthesis", { name: 3, description: 4, policy: "obsolète" }],
    ],
  },
])(
  "CW18 [32 44] la session inutilisable %j rétablit les valeurs du modèle sans commande",
  (data) => {
    storeWizard(data);
    const t = mount();
    expect(screen.getByTestId(wiz("restored-defaults-notice"))).toBeVisible();
    expect(name().value.trim()).not.toBe("");
    expect(descr().value.trim()).not.toBe("");
    expect(t.creates()).toHaveLength(0);
  },
);
it.each(["description", "source", "politique"])(
  "CW19 [32] retrouver une modification isolée de %s, réinitialiser et nettoyer la session",
  (value) => {
    const first = mount();
    start();
    const title = name().value,
      goal = descr().value;
    first.unmount();
    storeWizard({
      entries: [
        [
          "report-synthesis",
          {
            name: title,
            description: value === "description" ? "Autre objectif" : goal,
            policy: value === "politique" ? "allowed_bounded" : "forbidden",
            customSource: value === "source" ? "{" : null,
          },
        ],
      ],
    });
    mount();
    expect(screen.getByTestId(wiz("restored-session-notice"))).toBeVisible();
    if (value === "source") expect(screen.getByText(/Aperçu indisponible/)).toBeVisible();
    go(c("btn-reinitialiser-aux-valeurs-du"));
    expect(window.sessionStorage.getItem(storageKey)).toBeNull();
    expect(descr()).toHaveValue(goal);
    expect(screen.queryByText(/Aperçu indisponible/)).toBeNull();
  },
);
it("CW20 [45] sans projet disponible, conserver le document sur place et expliquer le prérequis", async () => {
  const t = mount({ queries: { ListProjects: q({ items: [] }) } }, null);
  start();
  edit(name(), "Cahier");
  save();
  await screen.findByTestId(c("alert-item-l1427"));
  expect(t.creates()).toHaveLength(0);
  expect(name()).toHaveValue("Cahier");
});
it("CW21 [33 34 45] nom et description blancs reprennent les valeurs du modèle, la première validation vise la révision initiale", async () => {
  const t = mount({
    commands: { CreateWorkflowDraft: (r) => ({ ...receipt(r), new_revision: 0 }) },
  });
  start();
  const title = name().value,
    goal = descr().value;
  edit(name(), "   ");
  edit(descr(), " \n ");
  save();
  await waitFor(() => {
    expect(t.onClose).toHaveBeenCalledOnce();
  });
  expect(source(present(t.creates()[0]))).toMatchObject({ name: title, description: goal });
  expect(present(t.bus.commands("ValidateWorkflowDraft")[0]).request.payload.draft_revision).toBe(
    1,
  );
});
it("CW22 [39] une lecture de brouillon indisponible ne prouve pas l’absence du reçu", async () => {
  const t = mount({
    commands: { CreateWorkflowDraft: lost },
    queries: { GetWorkflowDraft: () => failed("ResourceBusy") },
  });
  start();
  save();
  fireEvent.click(await screen.findByTestId(wiz("verify-uncertain")));
  await screen.findByTestId(c("alert-item-l1384"));
  expect(t.bus.queries("GetCommandReceipt")).toHaveLength(0);
  expect(screen.getByTestId(wiz("save"))).toBeDisabled();
  expect(t.onCreated).not.toHaveBeenCalled();
});
it.each([null, [], { state: 3 }])(
  "CW23 [39] un reçu incomplet %j n’autorise pas de deuxième tentative",
  async (value) => {
    const t = mount({
      commands: { CreateWorkflowDraft: lost },
      queries: { GetWorkflowDraft: missing, GetCommandReceipt: q(value) },
    });
    start();
    save();
    fireEvent.click(await screen.findByTestId(wiz("verify-uncertain")));
    await screen.findByTestId(c("alert-item-l1384"));
    expect(t.bus.queries("GetCommandReceipt")).toHaveLength(1);
    expect(screen.getByTestId(wiz("save"))).toBeDisabled();
    expect(t.onClose).not.toHaveBeenCalled();
  },
);
it("CW24 [38] ignorer un choix vide et corriger un fichier dont les en-têtes sont absents", async () => {
  mount();
  start();
  const field = screen.getByTestId("workflow-inline-csv-input"),
    before = descr().value;
  fireEvent.change(field, { target: { files: [] } });
  expect(descr()).toHaveValue(before);
  csv("sans-colonnes.csv", ";;\na;b;c");
  await screen.findByTestId("workflow-inline-csv-error");
  expect(descr()).toHaveValue(before);
  csv("colonnes.csv", "a;b;c\n1;2;3");
  await screen.findByTestId("workflow-inline-csv-valid");
  const saved = descr().value;
  csv("colonnes.csv", "a;b;c\n1;2;3");
  await act(async () => {
    await Promise.resolve();
  });
  expect(descr()).toHaveValue(saved);
});
it("CW25 [38] changer le contenu en gardant le même nom actualise le résumé réellement envoyé", async () => {
  const t = mount();
  start();
  csv("bilan.csv", "a\n1");
  await screen.findByTestId("workflow-inline-csv-valid");
  csv("bilan.csv", "jour;nom\n1;mai\n2;juin");
  await act(async () => {
    await Promise.resolve();
  });
  save();
  await waitFor(() => {
    expect(t.onCreated).toHaveBeenCalledOnce();
  });
  expect(source(present(t.creates()[0])).description).toContain(
    "[CSV: bilan.csv (2 rows, cols: jour, nom)]",
  );
});
it("CW26 [45] un refus explicite laisse ressaisir le même titre et cible", async () => {
  let n = 0;
  const t = mount({
    commands: { CreateWorkflowDraft: (r) => (++n === 1 ? failed("InvalidArgument") : receipt(r)) },
  });
  start();
  edit(name(), "Conserver ce nom");
  save();
  await screen.findByTestId(c("alert-item-l1427"));
  expect(screen.queryByTestId(wiz("uncertain-outcome"))).toBeNull();
  save();
  await waitFor(() => {
    expect(t.onClose).toHaveBeenCalledOnce();
  });
  expect(t.creates().map((r) => source(r).name)).toEqual(["Conserver ce nom", "Conserver ce nom"]);
});
