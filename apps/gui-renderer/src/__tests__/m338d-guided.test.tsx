// SPDX-License-Identifier: Apache-2.0
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AutomationsSpace } from "../spaces/AutomationsSpace";
import type { GuiCommandInput, CommandReceipt } from "../ipc/types";
import { FixtureTransport } from "../test/fixtureTransport";
const id = (n: number) => "65000000-0000-4000-8000-" + String(n).padStart(12, "0");
const project = id(1),
  other = id(2),
  validation = id(3),
  application = id(4);
const template = "template.reconcile-csv";
const digest = (byte: string) => "sha256:" + byte.repeat(64);
const content = digest("b"),
  preview = digest("c");
const q = (result: unknown) => ({ result, request_id: id(6) });
function receipt(c: GuiCommandInput, rev: number, reference: string): CommandReceipt {
  return {
    command_id: c.command_id,
    receipt_id: id(7),
    state: "completed",
    aggregate_id: c.aggregate_id,
    event_cursor: { stream_id: id(8), sequence: 9 },
    accepted_at: "2027-01-01T00:00:00Z",
    new_revision: rev,
    operation_id: null,
    result_ref: reference,
  };
}
const previous = location.href;
beforeEach(() => {
  history.replaceState(null, "", "/workflows?tab=automations");
});
afterEach(() => {
  history.replaceState(null, "", previous);
});
type Options = {
  validation?: Record<string, unknown>;
  preview?: Record<string, unknown>;
  projection?: Record<string, unknown>;
  ack?: Partial<CommandReceipt>;
  firstSourceUnavailable?: boolean;
  staleApply?: boolean;
  unreadableReload?: boolean;
  firstValidationUnavailable?: boolean;
  firstPreviewUnavailable?: boolean;
};
function create(opts: Options = {}) {
  let draft = "",
    rev = 0,
    applyCount = 0,
    projectionReads = 0,
    sourceReads = 0,
    valReads = 0,
    previewReads = 0;
  const submitted = vi.fn(),
    navigate = vi.fn(),
    changed = vi.fn();
  const bus = new FixtureTransport({
    queries: {
      ListGuidedTemplates: q([
        { template_id: template, mode: "forbidden", version: 1, status: "ready" },
        { template_id: "template.replay-rows", version: 1, mode: "forbidden", status: "ready" },
      ]),
      SearchAutomations: q({ items: [] }),
      ListProviderProfiles: q({ profiles: [] }),
      GetProject: (r) => {
        if (opts.firstSourceUnavailable && ++sourceReads === 1)
          throw new Error("Catalogue indisponible");
        return q({
          project_id: r.project_id,
          name: "Comptabilité",
          sources: [
            { kind: "local", label: "Extrait mai", path_or_uri: "/demo/mai.csv", read_only: true },
          ],
          repositories: [],
        });
      },
      GetGuidedSetupDraft: () => {
        if (opts.unreadableReload && ++projectionReads === 2)
          throw new Error("Lecture distante interrompue");
        return q({
          draft_id: draft,
          project_id: project,
          template_id: template,
          revision: rev,
          content_hash: content,
          state: "draft",
          ...opts.projection,
        });
      },
      GetGuidedSetupValidation: () => {
        if (opts.firstValidationUnavailable && ++valReads === 1)
          throw new Error("Validation indisponible");
        return q({
          command_receipt_id: id(7),
          template_version_id: template + "@1",
          catalogue_digest: digest("a"),
          validated_at_ms: 1798761600000,
          validation_id: validation,
          draft_id: draft,
          draft_revision: rev,
          content_hash: content,
          preview_digest: preview,
          status: "valid",
          diagnostics: [],
          missing_prerequisites: [],
          ...opts.validation,
        });
      },
      GetSetupPreview: () => {
        if (opts.firstPreviewUnavailable && ++previewReads === 1)
          throw new Error("Aperçu indisponible");
        return q({
          draft_id: draft,
          template_id: template,
          preview_digest: preview,
          input_refs: [
            { kind: "guided_setup_draft", id: draft, version: String(rev), digest: content },
            { kind: "guided_template", id: template + "@1" },
          ],
          source_mode: "replay",
          steps: ["Préparer le rapprochement"],
          owner_ref: "atelier",
          agents_required: false,
          selected_sources: ["/demo/mai.csv"],
          potential_effects: [],
          covered_permissions: [],
          missing_permissions: [],
          unknown_or_stale_items: [],
          ...opts.preview,
        });
      },
    },
    commands: {
      CreateGuidedSetupDraft: (r) => {
        draft = r.aggregate_id;
        rev = 1;
        return receipt(r, rev, "guided-draft:" + draft);
      },
      SaveGuidedSetupDraft: (r) => {
        rev++;
        return receipt(r, rev, "guided-draft:" + draft);
      },
      ValidateGuidedSetup: (r) => receipt(r, rev, "guided-validation:" + validation),
      ApplyGuidedSetup: (r) => {
        if (opts.staleApply && ++applyCount === 1)
          throw Object.assign(new Error("Le brouillon a changé"), { code: "RevisionConflict" });
        return {
          ...receipt(r, rev + 1, "guided-application:" + application),
          ...opts.ack,
        };
      },
    },
  });
  const renderFor = (p: string) => (
    <AutomationsSpace
      transport={bus}
      projectId={p}
      showParityDrawer={false}
      onApplied={submitted}
      onNavigateWorkflows={navigate}
      onDraftChanged={changed}
    />
  );
  const view = render(renderFor(project));
  return {
    bus,
    issued: submitted,
    navigate,
    changed,
    switchTo: (p: string) => {
      view.rerender(renderFor(p));
    },
    draft: () => draft,
    revision: () => rev,
  };
}
const el = (s: string) => screen.getByTestId("automations-" + s);
const button = (s: string) => el("btn-" + s);
const exists = (s: string) => screen.queryByTestId("automations-btn-" + s);
const change = (key: string, value: string) =>
  fireEvent.change(el("input-" + key), { target: { value } });
const press = async (s: string) => {
  await act(async () => {
    fireEvent.click(button(s));
    await Promise.resolve();
  });
};
const step = (n: number) =>
  fireEvent.click(
    screen.getByRole("button", { name: new RegExp("Étape " + String(n) + " ", "i") }),
  );
const next = "enregistrer-et-continuer",
  inspect = "previsualiser",
  apply = "appliquer-la-preparation",
  validate = "valider";
async function draftScreen(options: Options = {}) {
  const flow = create(options);
  await screen.findByText("Rapprocher deux fichiers CSV");
  await press(next);
  expect(flow.bus.commands("CreateGuidedSetupDraft")).toHaveLength(1);
  step(3);
  expect(button(validate)).toBeEnabled();
  return flow;
}
async function validated(options: Options = {}) {
  const flow = await draftScreen(options);
  await press(validate);
  expect(flow.bus.commands("ValidateGuidedSetup")).toHaveLength(1);
  return flow;
}
async function ready(options: Options = {}) {
  const flow = await validated(options);
  await press(inspect);
  expect(flow.bus.queries("GetSetupPreview")).toHaveLength(1);
  return flow;
}
function assertNoApply(bus: FixtureTransport) {
  const btn = exists(apply);
  expect(btn === null || btn.hasAttribute("disabled")).toBe(true);
  expect(bus.commands("ApplyGuidedSetup")).toHaveLength(0);
}
it("GU01 · Créer, enrichir, revenir en arrière, soumettre puis consulter le reçu de la seule révision validée", async () => {
  const flow = create();
  const { bus } = flow;
  await screen.findByText("Rapprocher deux fichiers CSV");
  expect(exists(apply)).toBeNull();
  const details = el("disclosure-technical-details");
  fireEvent.click(details);
  expect(details.closest("details")).toHaveAttribute("open");
  change("item-l2570", "  Fin de mois  ");
  change("item-l2584", "Comparer les montants");
  change("item-l2211", "[]");
  expect(button(next)).toBeDisabled();
  change("item-l2211", JSON.stringify({ devise: "EUR", seuil: 0 }));
  change("item-l2225", " p-juin \n\n p-juillet ");
  change("equivalent", "-1");
  expect(button(next)).toBeDisabled();
  change("equivalent", "1250000");
  expect(button(next)).toBeEnabled();
  expect(screen.getByTestId("budget-usd-equivalent")).toHaveTextContent(/1[,.]25/);
  await press(next);
  expect(bus.commands("CreateGuidedSetupDraft")[0]?.request).toMatchObject({
    aggregate_id: flow.draft(),
    project_id: project,
    expected_revision: 0,
    payload: {
      template_id: template,
      name: "Fin de mois",
      goal: "Comparer les montants",
      budget_micros: 1250000,
      policy_refs: ["p-juin", "p-juillet"],
      parameters: { devise: "EUR", seuil: 0 },
    },
  });
  await press("retour");
  expect(el("input-item-l2584")).toHaveValue("Comparer les montants");
  await press(next);
  const user = userEvent.setup();
  await user.click(el("field-source-enregistree-toggle"));
  await user.click(await screen.findByRole("option", { name: /Extrait mai/ }));
  await press("ajouter-cette-source");
  expect((el("input-item-l2763") as HTMLTextAreaElement).value).toContain("/demo/mai.csv");
  change("item-l2763", "  /demo/mai.csv \n\n /demo/juin.csv ");
  change("item-l2778", "Montants rapprochés\n\n  Totaux vérifiés ");
  await press(next + "-2");
  expect(bus.commands("SaveGuidedSetupDraft")[0]?.request).toMatchObject({
    expected_revision: 1,
    payload: {
      sources: ["/demo/mai.csv", "/demo/juin.csv"],
      completion_criteria: ["Montants rapprochés", "Totaux vérifiés"],
    },
  });
  await press("retour-2");
  expect((el("input-item-l2778") as HTMLTextAreaElement).value).toContain("Totaux vérifiés");
  await press(next + "-2");
  await press(validate);
  expect(bus.commands("ValidateGuidedSetup")[0]?.request.expected_revision).toBe(2);
  expect(bus.queries("GetGuidedSetupValidation")[0]?.request.payload).toMatchObject({
    validation_id: validation,
    draft_revision: 2,
    draft_id: flow.draft(),
  });
  await press("retour-3");
  expect(button(validate)).toBeEnabled();
  step(4);
  await press(inspect);
  expect(button(apply)).toBeEnabled();
  await press("retour-4");
  expect(button(inspect)).toBeEnabled();
  await press(inspect);
  await press(apply);
  expect(bus.commands("ApplyGuidedSetup")).toHaveLength(1);
  expect(bus.commands("ApplyGuidedSetup")[0]?.request).toMatchObject({
    project_id: project,
    aggregate_id: flow.draft(),
    expected_revision: 2,
    payload: {
      draft_id: flow.draft(),
      draft_revision: 2,
      validation_id: validation,
      preview_digest: preview,
      content_hash: content,
    },
  });
  expect(flow.issued).toHaveBeenCalledOnce();
  const summary = el("disclosure-recu-d-application");
  fireEvent.click(summary);
  expect(summary.closest("details")).toHaveTextContent(application);
  expect(summary.closest("details")).toHaveTextContent(flow.draft());
  await press("aller-aux-executions");
  expect(flow.navigate).toHaveBeenCalledOnce();
  expect(bus.commands("StartRun")).toHaveLength(0);
});
for (const [code, label, delta] of [
  ["GU02", "un autre brouillon", { draft_id: other }],
  ["GU03", "une autre version", { draft_revision: 9 }],
  ["GU04", "un identifiant différent du reçu", { validation_id: other }],
  ["GU05", "un autre contenu pour la même révision", { content_hash: digest("d") }],
  ["GU24", "un autre reçu de commande", { command_receipt_id: other }],
  ["GU25", "une autre version du gabarit", { template_version_id: "template.replay-rows@1" }],
  ["GU06", "un statut de validation inconnu", { status: "processing" }],
  [
    "GU07",
    "une preuve du brouillon sans identifiant ni révision",
    { draft_id: null, draft_revision: null },
  ],
] as const) {
  it(code + " · Ne pas proposer une application après validation portant " + label, async () => {
    const flow = await validated({ validation: { ...delta } });
    if (exists(inspect) && !button(inspect).hasAttribute("disabled")) await press(inspect);
    assertNoApply(flow.bus);
  });
}
for (const [code, label, delta] of [
  [
    "GU26",
    "référence de version différente",
    { input_refs: [{ kind: "guided_setup_draft", id: other, version: "2", digest: content }] },
  ],
  [
    "GU27",
    "référence du mauvais brouillon",
    { input_refs: [{ kind: "guided_setup_draft", id: other, version: "1", digest: content }] },
  ],
  ["GU08", "autre brouillon", { draft_id: other }],
  ["GU09", "autre révision", { draft_revision: 88 }],
  ["GU10", "autre gabarit", { template_id: "template.replay-rows" }],
  ["GU11", "empreinte différente de la validation", { preview_digest: digest("d") }],
  ["GU12", "absence d’empreinte", { preview_digest: null }],
  ["GU13", "identité et version absentes", { draft_id: null, template_id: null, input_refs: [] }],
] as const) {
  it(code + " · Aperçu incohérent, " + label, async () => {
    const flow = await ready({ preview: { ...delta } });
    assertNoApply(flow.bus);
  });
}
it("GU14 · Une projection d’un autre brouillon ne remplace pas la révision confirmée", async () => {
  const { bus, draft } = await draftScreen({ projection: { draft_id: other, revision: 68 } });
  await press(validate);
  expect(bus.queries("GetGuidedSetupDraft")[0]?.request.payload.draft_id).toBe(draft());
  expect(bus.commands("ValidateGuidedSetup").some((c) => c.request.expected_revision === 68)).toBe(
    false,
  );
});
it("GU15 · Un ancien GetGuidedSetupDraft ne doit pas faire régresser la version après sauvegarde", async () => {
  const flow = await draftScreen({ projection: { revision: 1 } });
  step(1);
  change("item-l2584", "Correction manuelle");
  await press(next);
  step(3);
  expect(flow.revision()).toBe(2);
  await press(validate);
  expect(
    flow.bus.commands("ValidateGuidedSetup").some((c) => c.request.expected_revision === 1),
  ).toBe(false);
});
for (const [code, label, ack] of [
  ["GU16", "commande étrangère", { command_id: other }],
  ["GU17", "autre agrégat", { aggregate_id: other }],
  ["GU18", "refus", { state: "rejected" }],
  ["GU19", "blocage", { state: "blocked" }],
] as const) {
  it(code + " · Le reçu d’application ne suffit pas en cas de " + label, async () => {
    const flow = await ready({ ack });
    await press(apply);
    expect(flow.bus.commands("ApplyGuidedSetup")).toHaveLength(1);
    expect(flow.bus.commands("StartRun")).toHaveLength(0);
    expect([
      flow.issued.mock.calls.length,
      !!screen.queryByTestId("guided-applied-banner"),
    ]).toEqual([0, false]);
    if ("state" in ack) {
      const details = el("disclosure-references-techniques-du-rec");
      fireEvent.click(details);
      expect(details.closest("details")).toHaveAttribute("open");
    }
  });
}
it("GU20 · Une édition pendant la lecture de validation en invalide la réponse", async () => {
  const flow = await draftScreen();
  flow.bus.hold("GetGuidedSetupValidation");
  await press(validate);
  step(1);
  change("item-l2584", "Édition plus récente");
  await act(() => flow.bus.release("GetGuidedSetupValidation"));
  expect(el("input-item-l2584")).toHaveValue("Édition plus récente");
  assertNoApply(flow.bus);
  expect(flow.bus.queries("GetSetupPreview")).toHaveLength(0);
});
it("GU21 · Une interruption de validation n’empêche pas une seconde demande cohérente", async () => {
  const flow = await validated({ firstValidationUnavailable: true });
  expect(screen.getByTestId("guided-validation-error")).toBeInTheDocument();
  await press(validate);
  await press(inspect);
  expect(button(apply)).toBeEnabled();
  expect(flow.bus.queries("GetGuidedSetupValidation")).toHaveLength(2);
  expect(flow.bus.commands("ApplyGuidedSetup")).toHaveLength(0);
});
it("GU22 · Après une erreur d’aperçu, réessayer la même révision une seule fois sans revalider", async () => {
  const flow = await ready({ firstPreviewUnavailable: true });
  assertNoApply(flow.bus);
  await press(inspect);
  expect(button(apply)).toBeEnabled();
  expect(flow.bus.commands("ValidateGuidedSetup")).toHaveLength(1);
  const reads = flow.bus.queries("GetSetupPreview").map((c) => c.request);
  expect(reads).toHaveLength(2);
  expect(reads[0]).toEqual(reads[1]);
});
it("GU23 · Un projet différent ne doit pas réactiver une ancienne validation en attente", async () => {
  const flow = await draftScreen();
  flow.bus.hold("GetGuidedSetupValidation");
  await press(validate);
  flow.switchTo(other);
  await act(() => flow.bus.release("GetGuidedSetupValidation"));
  await waitFor(() => {
    expect(exists(inspect)).toBeNull();
  });
  assertNoApply(flow.bus);
  expect(new URL(location.href).searchParams.get("autoDraft")).not.toBe(flow.draft());
});
it("GU28 · Le conflit à l’application force une nouvelle validation puis un nouvel aperçu avant un second clic", async () => {
  const flow = await ready({ staleApply: true });
  await press(apply);
  expect(flow.issued).not.toHaveBeenCalled();
  expect(screen.getByTestId("guided-setup-recovery-alert")).toBeInTheDocument();
  const summary = el("disclosure-references-techniques");
  fireEvent.click(summary);
  expect(summary.closest("details")).toHaveTextContent("RevisionConflict");
  await press("revalider-et-previsualiser");
  expect(flow.bus.commands("ValidateGuidedSetup")).toHaveLength(2);
  expect(flow.bus.queries("GetSetupPreview")).toHaveLength(2);
  expect(flow.bus.commands("ApplyGuidedSetup")).toHaveLength(1);
  if (!exists(apply)) step(5);
  expect(button(apply)).toBeEnabled();
  await press(apply);
  expect(flow.bus.commands("ApplyGuidedSetup")).toHaveLength(2);
  expect(flow.issued).toHaveBeenCalledOnce();
});
it("GU29 · Une préparation refusée explique chaque prérequis, diagnostic et référence technique", async () => {
  const flow = await validated({
    validation: {
      status: "needs_prerequisites",
      missing_prerequisites: ["project", "provider_profile", "sources", "budget", "local-data"],
      diagnostics: [
        null,
        { message: "Choisir un fichier", code: "CSV_EMPTY", path: "sources", severity: "error" },
        { message: "À confirmer", code: "MAYBE", severity: "warning" },
        { message: "Portée locale", severity: "info" },
      ],
    },
  });
  expect(screen.getByTestId("guided-validation-diagnostics")).toHaveTextContent(
    "Choisir un fichier",
  );
  const summary = el("disclosure-references-techniques-de-val");
  fireEvent.click(summary);
  expect(summary.closest("details")).toHaveTextContent("CSV_EMPTY");
  expect(summary.closest("details")).toHaveTextContent("MAYBE");
  expect(flow.bus.queries("GetSetupPreview")).toHaveLength(0);
  assertNoApply(flow.bus);
});
it("GU30 · Dupliquer une préparation validée crée une identité distincte sans transporter ses reçus", async () => {
  const flow = await ready();
  const original = flow.draft();
  await press("dupliquer-cette-preparation");
  expect(exists(apply)).toBeNull();
  expect(screen.queryByTestId("guided-applied-banner")).toBeNull();
  await press(next);
  expect(flow.draft()).not.toBe(original);
  expect(flow.bus.commands("CreateGuidedSetupDraft")).toHaveLength(2);
  expect(flow.bus.commands("CreateGuidedSetupDraft")[1]?.request.expected_revision).toBe(0);
  expect(el("badge-validation-requise")).toBeInTheDocument();
});
for (const [code, save] of [
  ["GU31", false],
  ["GU32", true],
] as const) {
  it(
    code +
      " · Une nouvelle préparation ouverte après choix explicite " +
      (save ? "enregistre" : "abandonne") +
      " les modifications",
    async () => {
      const flow = await draftScreen();
      step(1);
      change("item-l2584", "Valeur à préserver");
      await press("nouvelle-preparation");
      await press("annuler");
      expect(el("input-item-l2584")).toHaveValue("Valeur à préserver");
      await press("nouvelle-preparation");
      await press(save ? "enregistrer-puis-nouvelle-pr" : "abandonner-et-creer-une-nouv");
      expect(screen.queryByTestId("guided-new-draft-confirm-dialog")).toBeNull();
      expect(flow.bus.commands("SaveGuidedSetupDraft")).toHaveLength(save ? 1 : 0);
      if (save)
        expect(flow.bus.commands("SaveGuidedSetupDraft")[0]?.request.payload.goal).toBe(
          "Valeur à préserver",
        );
      expect(el("input-item-l2584")).not.toHaveValue("Valeur à préserver");
      expect(exists("dupliquer-cette-preparation")).toBeNull();
    },
  );
}
it("GU33 · Un rechargement initialement impossible préserve la saisie et rétablit ensuite le brouillon local", async () => {
  const flow = await draftScreen({
    unreadableReload: true,
    projection: {
      name: "État du serveur",
      goal: "Valeur enregistrée",
      model_policy: "forbidden",
      sources: [],
      completion_criteria: ["Terminé"],
      parameters: {},
    },
  });
  step(1);
  change("item-l2584", "Saisie en cours");
  await press("recharger-la-version-enregis");
  const confirm = screen.getByTestId("guided-reload-confirm-dialog-confirm");
  await act(async () => {
    fireEvent.click(confirm);
    await Promise.resolve();
  });
  expect(screen.getByTestId("guided-resume-error")).toBeInTheDocument();
  expect(el("input-item-l2584")).toHaveValue("Saisie en cours");
  await press("reessayer-la-lecture");
  expect(screen.queryByTestId("guided-resume-error")).toBeNull();
  expect(el("input-item-l2584")).toHaveValue("Valeur enregistrée");
  expect(flow.bus.commands("SaveGuidedSetupDraft")).toHaveLength(0);
  expect(!!exists("retablir-mes-modifications-l")).toBe(true);
});
it("GU34 · Revenir à la version enregistrée puis restaurer les modifications locales en un geste", async () => {
  const flow = await draftScreen({
    projection: {
      name: "Version distante",
      goal: "Objectif de référence",
      sources: [],
      model_policy: "forbidden",
      completion_criteria: ["Terminé"],
      parameters: {},
    },
  });
  step(1);
  change("item-l2584", "Brouillon de terrain");
  change("item-l2570", "Nom provisoire");
  await press("recharger-la-version-enregis");
  fireEvent.click(screen.getByTestId("guided-reload-confirm-dialog-confirm"));
  await screen.findByTestId("guided-local-edits-undo");
  expect(el("input-item-l2584")).toHaveValue("Objectif de référence");
  await press("retablir-mes-modifications-l");
  expect(el("input-item-l2584")).toHaveValue("Brouillon de terrain");
  expect(el("input-item-l2570")).toHaveValue("Nom provisoire");
  expect(flow.bus.commands("SaveGuidedSetupDraft")).toHaveLength(0);
});
it("GU35 · Réessayer les sources puis actualiser le catalogue préserve le brouillon", async () => {
  const flow = create({ firstSourceUnavailable: true });
  await screen.findByText("Rapprocher deux fichiers CSV");
  await press(next);
  await screen.findByTestId("automations-btn-retry");
  await press("retry");
  expect(el("field-source-enregistree-input")).toBeInTheDocument();
  const before = flow.bus.queries("ListGuidedTemplates").length;
  await press("actualiser-les-gabarits");
  expect(flow.bus.queries("ListGuidedTemplates").length).toBeGreaterThan(before);
  expect(flow.bus.commands("CreateGuidedSetupDraft")).toHaveLength(1);
});
it("GU36 · Basculer le mode, sauvegarder et ouvrir les outils CSV conserve le même brouillon", async () => {
  const flow = await draftScreen();
  fireEvent.change(el("select-item-l2824"), { target: { value: "supervised" } });
  expect(button(validate)).toBeDisabled();
  await press("sauvegarder-le-brouillon");
  expect(flow.bus.commands("SaveGuidedSetupDraft")[0]?.request.payload).toMatchObject({
    model_policy: "allowed_bounded",
    mode: "supervised",
  });
  expect(button(validate)).toBeEnabled();
  const data = "preparer-les-donnees-csv-et";
  await press(data);
  expect(button(data)).toHaveAttribute("aria-expanded", "true");
  await press(data);
  expect(button(data)).toHaveAttribute("aria-expanded", "false");
  expect(flow.bus.commands("CreateGuidedSetupDraft")).toHaveLength(1);
});
