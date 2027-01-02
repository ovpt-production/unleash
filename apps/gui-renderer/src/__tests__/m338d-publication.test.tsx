// SPDX-License-Identifier: Apache-2.0
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { WorkflowDraftsSection } from "../spaces/WorkflowDraftsSection";
import type { GuiCommandInput, CommandReceipt } from "../ipc/types";
import { FixtureTransport } from "../test/fixtureTransport";
const id = (n: number) => "68000000-0000-4000-8000-" + String(n).padStart(12, "0");
const project = id(1),
  draft = id(2),
  other = id(3);
const digest = "sha256:" + "b".repeat(64),
  textHash = "sha256:" + "d".repeat(64);
const q = (result: unknown) => ({ result, request_id: id(6) });
function receipt(
  c: GuiCommandInput,
  rev: number,
  reference: string | null,
  state: CommandReceipt["state"] = "completed",
): CommandReceipt {
  return {
    command_id: c.command_id,
    receipt_id: id(7),
    state,
    aggregate_id: c.aggregate_id,
    event_cursor: { stream_id: id(8), sequence: 9 },
    accepted_at: "2027-01-01T00:00:00Z",
    new_revision: rev,
    operation_id: null,
    result_ref: reference,
  };
}
const original = location.href;
beforeEach(() => {
  history.replaceState(null, "", "/workflows?draftStage=review");
});
afterEach(() => {
  history.replaceState(null, "", original);
});
const definition = {
  schema_version: "unleash.workflow.v1.2",
  workflow_id: "wf.factures",
  version: 1,
  name: "Factures et avoirs",
  description: "Contrôle des lignes de facture",
  model_policy: "forbidden",
  bindings: {},
  budget: {
    max_duration_seconds: 100,
    max_step_activations: 30,
    max_llm_calls: 0,
    max_output_tokens: 0,
    max_cost_microusd: 0,
    max_agent_executions: 0,
    max_concurrent_action_executions: 1,
  },
  body: {
    id: "lot",
    kind: "for_each",
    items: { source: "path", path: "/input/items" },
    max_items: 10,
    batch_size: 2,
    body: {
      id: "observer",
      kind: "action",
      operation: { id: "demo.data.observe", version: 1 },
      contract_profile: { id: "demo.contract.v1", version: 1 },
      scope_key: "default",
      inputs: {},
      timeout_seconds: 5,
      max_attempts: 1,
      retry_policy: "never",
    },
  },
  completion: { success_when: { op: "exists", path: "/results/lot/status" } },
};
type Options = {
  prefix?: boolean;
  strictRead?: boolean;
  readError?: boolean;
  report?: Record<string, unknown>;
  sim?: Record<string, unknown>;
  dirty?: boolean;
  initialRev?: number;
  savedRevision?: number;
  validateState?: CommandReceipt["state"];
  publishState?: CommandReceipt["state"];
  wrongPublish?: boolean;
  saveBlocked?: boolean;
};
function mount(options: Options = {}) {
  let report = "",
    simulation = "",
    rev = options.initialRev ?? 5;
  const navigate = vi.fn(),
    mutated = vi.fn();
  const saved = (r: GuiCommandInput) => {
    rev = options.savedRevision ?? rev + 1;
    return receipt(
      r,
      rev,
      "workflow-draft:" + draft,
      options.saveBlocked ? "blocked" : "completed",
    );
  };
  const bus = new FixtureTransport({
    queries: {
      ListWorkflows: q({ items: [], next_cursor: null }),
      ListRuns: q({
        project_id: project,
        coverage: { status: "complete" },
        items: [],
        next_cursor: null,
      }),
      SearchRoles: q({ items: [] }),
      GetWorkflowValidation: (r) => {
        if (options.readError) throw new Error("Lecture du rapport indisponible");
        if (options.strictRead && r.payload.validation_report_id !== report)
          throw new Error("validation_report_id doit être un UUID");
        return q({
          project_id: project,
          draft_id: draft,
          draft_revision: rev,
          validation_report_id: report,
          status: "valid",
          normalized_digest: digest,
          draft_digest: textHash,
          diagnostics: [],
          ...options.report,
        });
      },
      GetWorkflowSimulation: () =>
        q({
          simulation_id: simulation,
          project_id: project,
          draft_id: draft,
          validation_report_id: report,
          source_digest: digest,
          scenario_name: "default",
          fixture_seed: 42,
          max_paths: 8,
          explored_paths_count: 1,
          unexplored_branches: [],
          assumptions: { fixture_keys: ["input"] },
          trace: { completion_satisfied: true, steps: [{ node_id: "observer", kind: "action" }] },
          limitations: [],
          result_status: "completed",
          command_receipt_id: id(7),
          ...options.sim,
        }),
    },
    commands: {
      CreateWorkflowDraft: saved,
      SaveWorkflowDraft: saved,
      ValidateWorkflowDraft: (r) => {
        report = r.aggregate_id;
        return receipt(
          r,
          rev,
          options.prefix === false ? null : "workflow-validation:" + report,
          options.validateState,
        );
      },
      SimulateWorkflow: (r) => {
        simulation = r.aggregate_id;
        return receipt(r, rev, "workflow-simulation:" + simulation);
      },
      PublishWorkflowVersion: (r) => ({
        ...receipt(r, rev, "workflow-version:wf.factures@1", options.publishState),
        ...(options.wrongPublish ? { command_id: other } : {}),
      }),
    },
  });
  const snapshot = {
    draftId: draft,
    draftRevision: rev,
    draftSource: JSON.stringify(definition),
    workflowId: definition.workflow_id,
    expectedPrevVersion: 0,
    dirty: options.dirty ?? false,
    stage: "review" as const,
    intent: "Rapprocher les factures",
    intentSource: null,
  };
  const view = (p: string) => (
    <WorkflowDraftsSection
      transport={bus}
      projectId={p}
      onNavigateRuns={navigate}
      onMutation={mutated}
      initialSnapshot={snapshot}
    />
  );
  const h = render(view(project));
  return {
    bus,
    navigate,
    mutated,
    report: () => report,
    sim: () => simulation,
    change: (p: string) => {
      h.rerender(view(p));
    },
    unmount: h.unmount,
  };
}
const key = (suffix: string) => "workflow-drafts-section-" + suffix;
const el = (suffix: string) => screen.getByTestId(key(suffix));
async function hit(testId: string) {
  const button = screen.getByTestId(testId);
  expect(button).toBeEnabled();
  await act(async () => {
    fireEvent.click(button);
    await Promise.resolve();
  });
}
const click = (s: string) => hit(key("btn-" + s));
const pipe = "workflow-one-click-pipeline",
  check = "valider-brouillon",
  sim = "simuler-fixtures",
  publish = "publier-version";
function noPublish(flow: ReturnType<typeof mount>) {
  expect([
    flow.bus.commands("PublishWorkflowVersion").length,
    flow.navigate.mock.calls.length,
  ]).toEqual([0, 0]);
}
it("WF01 · Le parcours manuel extrait l’UUID du reçu réel avant relecture et publication", async () => {
  const flow = mount({ strictRead: true });
  await click(check);
  expect(flow.bus.queries("GetWorkflowValidation")[0]?.request.payload).toEqual({
    validation_report_id: flow.report(),
  });
  const summary = el("disclosure-details-du-rapport");
  fireEvent.click(summary);
  expect(summary.closest("details")).toHaveTextContent(flow.report());
  await click("continuer-vers-la-publicatio");
  await click(publish);
  expect(flow.bus.commands("PublishWorkflowVersion")[0]?.request).toMatchObject({
    project_id: project,
    aggregate_id: draft,
    expected_revision: 5,
    payload: {
      draft_id: draft,
      draft_revision: 5,
      normalized_digest: digest,
      validation_report_id: flow.report(),
    },
  });
  await hit("workflow-launch-now-btn");
  expect(flow.navigate).toHaveBeenCalledOnce();
  expect(flow.bus.commands("StartRun")).toHaveLength(0);
});
it("WF02 · Le parcours en un clic transmet l’UUID sans le préfixe du reçu du daemon", async () => {
  const flow = mount({ strictRead: true });
  await hit(pipe);
  expect(flow.bus.commands("ValidateWorkflowDraft")).toHaveLength(1);
  const query = flow.bus.queries("GetWorkflowValidation")[0]?.request.payload;
  const publication = flow.bus.commands("PublishWorkflowVersion")[0]?.request.payload;
  expect([
    query?.validation_report_id === flow.report(),
    publication?.validation_report_id === flow.report(),
    publication?.normalized_digest === digest,
  ]).toEqual([true, true, true]);
});
it("WF03 · Après une erreur de validation distante, la publication en un clic reste interrompue", async () => {
  const flow = mount({ readError: true, prefix: false });
  await hit(pipe);
  expect(flow.bus.queries("GetWorkflowValidation")).toHaveLength(1);
  noPublish(flow);
});
for (const [code, description, report] of [
  ["WF04", "un projet étranger", { project_id: other }],
  ["WF05", "un autre brouillon", { draft_id: other }],
  ["WF06", "la révision précédente", { draft_revision: 4 }],
  ["WF07", "un autre rapport", { validation_report_id: other }],
  ["WF08", "une empreinte manquante", { normalized_digest: null }],
  ["WF09", "un statut manquant", { status: null }],
  ["WF10", "un statut négatif", { status: "invalid" }],
  ["WF11", "une empreinte incomplète", { normalized_digest: "incomplète" }],
] as const) {
  it(code + " · Interrompre la voie rapide devant " + description, async () => {
    const flow = mount({ prefix: false, report: { ...report } });
    await hit(pipe);
    expect(flow.bus.queries("GetWorkflowValidation")).toHaveLength(1);
    noPublish(flow);
  });
}
it("WF12 · Sans référence optionnelle la voie rapide retrouve le rapport par son agrégat", async () => {
  const flow = mount({ prefix: false, strictRead: true });
  await hit(pipe);
  expect(flow.bus.commands("PublishWorkflowVersion")[0]?.request.payload).toMatchObject({
    validation_report_id: flow.report(),
    normalized_digest: digest,
    draft_revision: 5,
  });
  expect(flow.navigate).toHaveBeenCalledOnce();
  expect(flow.bus.commands("CreateWorkflowDraft")).toHaveLength(0);
  expect(flow.bus.commands("StartRun")).toHaveLength(0);
});
it("WF13 · La sauvegarde en un clic utilise la révision confirmée, même après un saut de version", async () => {
  const flow = mount({ dirty: true, savedRevision: 9, prefix: false });
  await hit(pipe);
  expect(flow.bus.commands("SaveWorkflowDraft")[0]?.request.expected_revision).toBe(5);
  expect(flow.bus.commands("ValidateWorkflowDraft")[0]?.request.payload.draft_revision).toBe(9);
  expect(flow.bus.commands("PublishWorkflowVersion")[0]?.request.expected_revision).toBe(9);
});
it("WF14 · Le bouton de publication ne doit pas confirmer un autre numéro de commande", async () => {
  const flow = mount({ prefix: false, wrongPublish: true });
  await hit(pipe);
  expect(flow.bus.commands("PublishWorkflowVersion")).toHaveLength(1);
  expect(flow.navigate.mock.calls.length).toBe(0);
});
for (const [code, description, options] of [
  ["WF15", "la sauvegarde bloquée", { dirty: true, saveBlocked: true }],
  ["WF16", "la validation refusée", { validateState: "rejected" }],
  ["WF17", "la validation bloquée", { validateState: "blocked" }],
] as const) {
  it(code + " · La procédure s’arrête après " + description, async () => {
    const flow = mount(options);
    await hit(pipe);
    noPublish(flow);
    expect(flow.bus.queries("GetWorkflowValidation")).toHaveLength(0);
    expect(screen.getByTestId("workflow-one-click-status")).toBeInTheDocument();
  });
}
it("WF18 · Un refus de publication ne déplace pas l’utilisateur vers les exécutions", async () => {
  const flow = mount({ prefix: false, publishState: "rejected" });
  await hit(pipe);
  expect(flow.bus.commands("PublishWorkflowVersion")).toHaveLength(1);
  expect(flow.navigate).not.toHaveBeenCalled();
  expect(screen.getByTestId("workflow-one-click-status")).toHaveTextContent(/publication bloquée/i);
});
it("WF19 · Le passage au projet suivant interrompt une publication en attente de son rapport", async () => {
  const flow = mount({ prefix: false });
  flow.bus.hold("GetWorkflowValidation");
  await hit(pipe);
  expect(flow.bus.queries("GetWorkflowValidation")).toHaveLength(1);
  flow.change(other);
  await act(() => flow.bus.release("GetWorkflowValidation"));
  noPublish(flow);
});
it("WF20 · Un double clic pendant la lecture du rapport ne déclenche pas une seconde publication", async () => {
  const flow = mount({ prefix: false });
  flow.bus.hold("GetWorkflowValidation");
  await hit(pipe);
  fireEvent.click(screen.getByTestId(pipe));
  await act(() => flow.bus.release("GetWorkflowValidation"));
  expect(flow.bus.commands("ValidateWorkflowDraft")).toHaveLength(1);
  expect(flow.bus.commands("PublishWorkflowVersion")).toHaveLength(1);
});
it("WF21 · Une vérification manuelle ne réemploie pas le rapport d’un autre projet", async () => {
  const flow = mount({ report: { project_id: other } });
  await click(check);
  expect(el("btn-" + publish)).toBeDisabled();
  expect(el("btn-" + sim)).toBeDisabled();
  expect(el("alert-item-l3616")).toBeInTheDocument();
  noPublish(flow);
});
it("WF22 · Un diagnostic bloquant rend sa suggestion et sa référence sans ouvrir la publication", async () => {
  const flow = mount({
    report: {
      status: "invalid",
      normalized_digest: null,
      diagnostics: [
        null,
        {
          message: "Désigner le fichier",
          code: "DATA_NEEDED",
          severity: "error",
          pointer: "/input/items",
          suggestion: "Sélectionner un extrait",
        },
      ],
    },
  });
  await click(check);
  expect(screen.getByTestId("workflow-validation-report")).toHaveTextContent(
    "Sélectionner un extrait",
  );
  const d = el("disclosure-detail-technique-du-diagnost");
  fireEvent.click(d);
  expect(d.closest("details")).toHaveTextContent("DATA_NEEDED /input/items");
  expect(el("btn-" + publish)).toBeDisabled();
  noPublish(flow);
});
for (const [code, description, result] of [
  ["WF23", "d’une autre simulation", { simulation_id: other }],
  ["WF24", "d’un autre projet", { project_id: other }],
  ["WF25", "d’un autre brouillon", { draft_id: other }],
  ["WF26", "d’une autre validation", { validation_report_id: other }],
] as const) {
  it(
    code + " · Une trace " + description + " ne doit pas être présentée comme celle de la demande",
    async () => {
      const flow = mount({ sim: { ...result } });
      await click(check);
      await click(sim);
      expect(flow.bus.queries("GetWorkflowSimulation")[0]?.request.payload).toMatchObject({
        simulation_id: flow.sim(),
      });
      expect(screen.queryByTestId("workflow-simulation-summary") === null).toBe(true);
    },
  );
}
it("WF27 · Les collections de test distinguent absence, tableau vide et valeur fournie sans modifier le brouillon", async () => {
  const flow = mount();
  await click(check);
  await click("preremplir-1-element");
  await click(sim);
  expect(screen.getByTestId("workflow-simulation-completion")).toHaveTextContent("Satisfaite");
  await click("tableau-vide");
  expect(screen.getByTestId("workflow-simulation-summary")).toHaveAttribute("data-stale", "true");
  await click(sim);
  await click("laisser-absente");
  await click(sim);
  const data = flow.bus.commands("SimulateWorkflow").map((c) => c.request.payload.fixtures);
  expect(data).toHaveLength(3);
  expect(data[0]).not.toEqual(data[1]);
  expect(data[1]).not.toEqual(data[2]);
  expect(flow.bus.commands("SaveWorkflowDraft")).toHaveLength(0);
});
it("WF28 · Une valeur de collection modifiée pendant la relecture rend le résultat précédent caduc", async () => {
  const flow = mount();
  await click(check);
  await click("preremplir-1-element");
  flow.bus.hold("GetWorkflowSimulation");
  await click(sim);
  await waitFor(() => {
    expect(flow.bus.queries("GetWorkflowSimulation")).toHaveLength(1);
  });
  fireEvent.change(el("input-item-l3316"), { target: { value: '[{"montant":123}]' } });
  await act(() => flow.bus.release("GetWorkflowSimulation"));
  expect(screen.queryByTestId("workflow-simulation-summary")).toBeNull();
  await click(sim);
  expect(flow.bus.commands("SimulateWorkflow").at(-1)?.request.payload.fixtures).toMatchObject({
    input: { items: [{ montant: 123 }] },
  });
});
it("WF29 · Le seul nombre de commandes et le rappel de navigation ne certifient pas un contrat de publication", async () => {
  const flow = mount({ strictRead: true });
  await hit(pipe);
  const countingOracle =
    flow.bus.commands("ValidateWorkflowDraft").length === 1 &&
    flow.bus.commands("PublishWorkflowVersion").length === 1 &&
    flow.navigate.mock.calls.length === 1;
  const payload = flow.bus.commands("PublishWorkflowVersion")[0]?.request.payload;
  const contractMatches =
    payload?.validation_report_id === flow.report() && payload.normalized_digest === digest;
  expect(countingOracle && !contractMatches).toBe(false);
});
it("WF30 · Après publication manuelle le lien de consultation conserve la version affichée", async () => {
  const flow = mount({ strictRead: true });
  await click(check);
  await click("continuer-vers-la-publicatio");
  await click(publish);
  await click("voir-les-executions");
  expect(flow.navigate).toHaveBeenCalledOnce();
  expect(flow.bus.commands("StartRun")).toHaveLength(0);
  await click("preparer-une-nouvelle-revisi");
  expect(el("input-item-l3040")).toHaveValue("Factures et avoirs");
  expect(screen.queryByTestId("workflow-launch-now-btn")).toBeNull();
});
it("WF31 · Une réponse de simulation périmée ne devient pas un résultat achevé en l’absence de statut", async () => {
  const flow = mount({ sim: { result_status: undefined, trace: {} } });
  await click(check);
  await click(sim);
  expect(flow.bus.queries("GetWorkflowSimulation")).toHaveLength(1);
  const summary = screen.queryByTestId("workflow-simulation-summary");
  expect(summary?.textContent.match(/terminée?|completed|achevée?/i) ?? null).toBeNull();
});
function changeAdvanced(suffix: string, value: string) {
  const heading = el("disclosure-edition-avancee-et-controle");
  if (!heading.closest("details")?.open) fireEvent.click(heading);
  fireEvent.change(el(suffix), { target: { value } });
}
for (const [code, description, field, value] of [
  ["WF32", "version négative", "input-item-l3864", "-1"],
  ["WF33", "version fractionnaire", "input-item-l3864", "2.5"],
  ["WF34", "version plus grande que u32", "input-item-l3864", "4294967296"],
  [
    "WF35",
    "identifiant à segment vide",
    "field-identifiant-workflow-a-publi-input",
    "wf..factures",
  ],
] as const) {
  it(
    code + " · Ne pas envoyer un paramètre de publication non représentable, " + description,
    async () => {
      const flow = mount({ strictRead: true });
      await click(check);
      expect(el("btn-" + publish)).toBeEnabled();
      changeAdvanced(field, value);
      if (!el("btn-" + publish).hasAttribute("disabled")) await click(publish);
      noPublish(flow);
    },
  );
}
it("WF36 · Les preuves modifiées séparément invalident la publication jusqu’au retour aux deux valeurs du rapport", async () => {
  const flow = mount({ strictRead: true });
  await click(check);
  expect(el("btn-" + publish)).toBeEnabled();
  changeAdvanced("input-item-l3840", other);
  expect(el("btn-" + publish)).toBeDisabled();
  changeAdvanced("input-item-l3840", flow.report());
  expect(el("btn-" + publish)).toBeEnabled();
  changeAdvanced("input-item-l3852", textHash);
  expect(el("btn-" + publish)).toBeDisabled();
  changeAdvanced("input-item-l3852", digest);
  expect(el("btn-" + publish)).toBeEnabled();
  changeAdvanced("input-item-l3864", "3");
  await click(publish);
  expect(
    flow.bus.commands("PublishWorkflowVersion")[0]?.request.payload.expected_previous_version,
  ).toBe(3);
});
it("WF37 · Une empreinte absente du rapport ne peut pas être remplacée par une valeur locale arbitraire", async () => {
  const flow = mount({ strictRead: true, report: { normalized_digest: null } });
  await click(check);
  expect(el("btn-" + publish)).toBeDisabled();
  changeAdvanced("input-item-l3852", textHash);
  if (!el("btn-" + publish).hasAttribute("disabled")) await click(publish);
  noPublish(flow);
});
