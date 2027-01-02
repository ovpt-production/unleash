// SPDX-License-Identifier: Apache-2.0
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { WorkflowDraftsSection } from "../spaces/WorkflowDraftsSection";
import type { GuiCommandInput, CommandReceipt } from "../ipc/types";
import { FixtureTransport, type FixtureConfig } from "../test/fixtureTransport";
const id = (n: number) => "69000000-0000-4000-8000-" + String(n).padStart(12, "0");
const A = id(1),
  B = id(2),
  first = id(3),
  other = id(4),
  run = id(5);
const q = (result: unknown) => ({ result, request_id: id(6) });
function receipt(c: GuiCommandInput, revision = 1): CommandReceipt {
  return {
    command_id: c.command_id,
    receipt_id: id(7),
    state: "completed",
    aggregate_id: c.aggregate_id,
    event_cursor: { stream_id: id(8), sequence: 9 },
    accepted_at: "2027-01-01T00:00:00Z",
    new_revision: revision,
    operation_id: null,
    result_ref: "workflow-draft:" + c.aggregate_id,
  };
}
const original = location.href;
beforeEach(() => {
  history.replaceState(null, "", "/workflows?draftStage=graph");
});
afterEach(() => {
  history.replaceState(null, "", original);
  vi.restoreAllMocks();
});
function doc(name: string, workflow_id = "wf.gestion", version = 1) {
  return JSON.stringify({
    schema_version: "unleash.workflow.v1.2",
    workflow_id,
    version,
    name,
    description: "Préparer le compte rendu",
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
    completion: { success_when: { op: "exists", path: "/results/observer/status" } },
  });
}
const item = { id: first, source: doc("Traitement principal"), nonce: 1 };
const itemB = { id: other, source: doc("Révision B", "wf.revision"), nonce: 2 };
const technical = (n: number) => ({
  workflow_id: "wf.facture." + String(n),
  workflow_version_id: id(n + 100),
  version: n,
  status: "published",
  digest: "sha256:" + "a".repeat(64),
});
const localDraft = {
  workflow_id: "wf.revision",
  workflow_version_id: other,
  version: 3,
  status: "draft",
};
function issue(code = "Indisponible"): never {
  throw Object.assign(new Error(code), { code });
}
function bus(config: FixtureConfig = {}) {
  return new FixtureTransport({
    queries: {
      ListWorkflows: (r) =>
        q({ items: r.payload.visibility === "draft" ? [localDraft] : [technical(1)] }),
      ListRuns: q({ items: [] }),
      SearchRoles: q({ items: [] }),
      GetWorkflowDraft: (r) =>
        q({ draft_id: r.payload.draft_id, project_id: A, revision: 3, text: itemB.source }),
      GetWorkflowVersion: q({}),
      ...config.queries,
    },
    commands: {
      SaveWorkflowDraft: (r) => receipt(r, 2),
      CreateWorkflowDraft: (r) => receipt(r),
      DraftWorkflowFromIntent: (r) => receipt(r),
      ...config.commands,
    },
  });
}
function create(transport: FixtureTransport, initial: typeof item | null = item) {
  const nav = vi.fn(),
    consumed = vi.fn();
  const panel = (selection: typeof item | null, project = A) => (
    <WorkflowDraftsSection
      transport={transport}
      projectId={project}
      onNavigateRuns={nav}
      onCreatedDraftConsumed={consumed}
      {...(selection ? { createdDraft: selection } : {})}
    />
  );
  const view = render(panel(initial));
  return {
    nav,
    consumed,
    show: (sel: typeof item | null, project = A) => {
      view.rerender(panel(sel, project));
    },
  };
}
const key = (s: string) => "workflow-drafts-section-" + s;
const el = (s: string) => screen.getByTestId(key(s));
const btn = (s: string) => el("btn-" + s);
const url = (key: string) => new URL(location.href).searchParams.get(key);
const title = () => el("input-item-l3040");
const setTitle = (value: string) => fireEvent.change(title(), { target: { value } });
const source = () => screen.getByTestId<HTMLTextAreaElement>(key("input-item-l3809")).value;
async function click(button: HTMLElement) {
  expect(button).toBeEnabled();
  await act(async () => {
    fireEvent.click(button);
    await Promise.resolve();
  });
}
const press = (s: string) => click(btn(s));
async function start(transport: FixtureTransport) {
  const h = create(transport);
  await waitFor(() => {
    expect(title()).toHaveValue("Traitement principal");
  });
  return h;
}
const reset = "nouveau-brouillon";
const template = async () => {
  fireEvent.click(el("disclosure-charger-un-autre-modele-pret"));
  const preset = await screen.findByTestId("tier-preset-load-tier-1-debutant");
  await waitFor(() => {
    expect(preset).toBeEnabled();
  });
  await click(preset);
};
async function importDoc() {
  await click(screen.getByTestId("workflow-import-json-toggle"));
  fireEvent.change(screen.getByTestId("workflow-import-textarea"), {
    target: { value: doc("Document importé", "wf.nouveau") },
  });
  await click(screen.getByTestId("workflow-import-submit"));
}
for (const [code, save] of [
  ["ED01", true],
  ["ED02", false],
] as const) {
  it(
    code +
      " · Réinitialiser le document après décision de " +
      (save ? "sauvegarde" : "suppression locale"),
    async () => {
      const transport = bus();
      await start(transport);
      setTitle("Retoucher le titre");
      await press(reset);
      expect(screen.getByTestId("workflow-reset-draft-confirm")).toBeInTheDocument();
      await press("annuler-2");
      expect(title()).toHaveValue("Retoucher le titre");
      await press(reset);
      await press(save ? "enregistrer-puis-reinitialis" : "reinitialiser-sans-enregistr");
      expect(transport.commands("SaveWorkflowDraft")).toHaveLength(save ? 1 : 0);
      if (save)
        expect(transport.commands("SaveWorkflowDraft")[0]?.request.payload.text).toContain(
          "Retoucher le titre",
        );
      expect(url("draft")).toBeNull();
      expect(el("input-item-l2805")).toHaveValue("");
    },
  );
}
for (const [code, save] of [
  ["ED03", true],
  ["ED04", false],
] as const) {
  it(
    code +
      " · Le modèle attend le choix explicite " +
      (save ? "sauvegarder" : "remplacer") +
      " avant de créer un brouillon distinct",
    async () => {
      const transport = bus();
      await start(transport);
      setTitle("À ne pas écraser");
      await template();
      await press("annuler");
      expect(title()).toHaveValue("À ne pas écraser");
      expect(transport.commands("CreateWorkflowDraft")).toHaveLength(0);
      const preset = screen.getByTestId("tier-preset-load-tier-1-debutant");
      await click(preset);
      await press(save ? "enregistrer-puis-charger-ce" : "remplacer-sans-enregistrer");
      expect(transport.commands("SaveWorkflowDraft")).toHaveLength(save ? 1 : 0);
      expect(transport.commands("CreateWorkflowDraft")).toHaveLength(1);
      const created = transport.commands("CreateWorkflowDraft")[0]?.request;
      expect(created?.aggregate_id).not.toBe(first);
      expect(created?.expected_revision).toBe(0);
      expect(title()).not.toHaveValue("À ne pas écraser");
    },
  );
}
for (const [code, save] of [
  ["ED05", true],
  ["ED06", false],
] as const) {
  it(
    code +
      " · Un brouillon créé ailleurs attend le choix " +
      (save ? "enregistrer" : "écarter") +
      " de la copie en cours",
    async () => {
      const transport = bus();
      const h = await start(transport);
      setTitle("Copie A");
      h.show(itemB);
      const dialog = await screen.findByTestId("workflow-drafts-created-replace-confirm");
      expect(dialog).toHaveAttribute("role", "alertdialog");
      await press("annuler-5");
      expect(title()).toHaveValue("Copie A");
      h.show({ ...itemB, nonce: 3 });
      await screen.findByTestId("workflow-drafts-created-replace-confirm");
      await press(save ? "enregistrer-puis-ouvrir-le-n" : "ouvrir-sans-enregistrer-2");
      expect(title()).toHaveValue("Révision B");
      expect(transport.commands("SaveWorkflowDraft")).toHaveLength(save ? 1 : 0);
      if (save)
        expect(transport.commands("SaveWorkflowDraft")[0]?.request.aggregate_id).toBe(first);
      expect(url("draft")).toBe(other);
    },
  );
}
it("ED07 · Un import précédé d’une sauvegarde conserve la révision A et crée un nouveau document", async () => {
  const transport = bus();
  await start(transport);
  setTitle("Avant import");
  await importDoc();
  await screen.findByTestId("workflow-import-replace-confirm");
  await press("enregistrer-puis-importer");
  expect(transport.commands("SaveWorkflowDraft")[0]?.request.payload.text).toContain(
    "Avant import",
  );
  expect(transport.commands("CreateWorkflowDraft")).toHaveLength(1);
  expect(transport.commands("CreateWorkflowDraft")[0]?.rank).toBeGreaterThan(
    transport.commands("SaveWorkflowDraft")[0]?.rank ?? 999,
  );
  expect(title()).toHaveValue("Document importé");
});
it("ED08 · Un refus de sauvegarde stoppe le remplacement et conserve le brouillon de terrain", async () => {
  const transport = bus({
    commands: { SaveWorkflowDraft: (r) => ({ ...receipt(r), state: "rejected" }) },
  });
  await start(transport);
  setTitle("À conserver");
  await importDoc();
  await press("enregistrer-puis-importer");
  expect(transport.commands("CreateWorkflowDraft")).toHaveLength(0);
  expect(title()).toHaveValue("À conserver");
  expect(url("draft")).toBe(first);
});
it("ED09 · Dupliquer réattribue l’identité sans transmettre l’identité publiée de la source", async () => {
  const transport = bus();
  await start(transport);
  await click(screen.getByTestId("workflow-draft-duplicate-" + first));
  const request = transport.commands("CreateWorkflowDraft")[0]?.request;
  expect(request?.aggregate_id).not.toBe(first);
  expect(request?.expected_revision).toBe(0);
  const text = (request?.payload.source as { text: string }).text;
  const copy = JSON.parse(text) as { name: string; workflow_id: string; version: number };
  expect(copy.name).toBe("Traitement principal (copie)");
  expect(copy.workflow_id).not.toBe("wf.gestion");
  expect(copy.version).toBe(1);
  expect(title()).toHaveValue(copy.name);
});
it("ED10 · Une erreur de relecture depuis l’adresse puis un retour rétablit le document demandé", async () => {
  history.replaceState(
    null,
    "",
    "/workflows?draft=" + other + "&draftProject=" + A + "&draftStage=graph",
  );
  let failed = true;
  const transport = bus({
    queries: {
      GetWorkflowDraft: () =>
        failed ? issue() : q({ draft_id: other, project_id: A, revision: 6, text: itemB.source }),
    },
  });
  create(transport, null);
  await screen.findByTestId("workflow-url-draft-error");
  failed = false;
  await press("reessayer-la-lecture");
  await waitFor(() => {
    expect(title()).toHaveValue("Révision B");
  });
  expect(transport.queries("GetWorkflowDraft").map((r) => r.request.payload.draft_id)).toEqual([
    other,
    other,
  ]);
  expect(url("draft")).toBe(other);
});
it("ED11 · Une projection d’un autre projet depuis un lien ne remplace jamais le brouillon actif", async () => {
  history.replaceState(
    null,
    "",
    "/workflows?draft=" + other + "&draftProject=" + A + "&draftStage=graph",
  );
  const transport = bus({
    queries: {
      GetWorkflowDraft: q({ draft_id: other, project_id: B, revision: 6, text: itemB.source }),
    },
  });
  create(transport, null);
  await screen.findByTestId("workflow-url-draft-error");
  await press("creer-un-nouveau-brouillon");
  expect(url("draft")).toBeNull();
  expect(el("input-item-l2805")).toHaveValue("");
  expect(transport.commands("SaveWorkflowDraft")).toHaveLength(0);
});
it("ED12 · L’ouverture d’un brouillon chargé après erreur de catalogue utilise son vrai numéro de révision", async () => {
  let failed = true;
  const transport = bus({
    queries: {
      ListWorkflows: (r) =>
        r.payload.visibility === "draft"
          ? failed
            ? issue()
            : q({ items: [localDraft] })
          : q({ items: [] }),
    },
  });
  await start(transport);
  await screen.findByTestId(key("btn-reessayer-les-brouillons"));
  failed = false;
  await press("reessayer-les-brouillons");
  const user = userEvent.setup();
  await user.click(el("field-ouvrir-un-brouillon-enregist-toggle"));
  await user.click(await screen.findByRole("option", { name: /revision|révision/i }));
  await waitFor(() => {
    expect(title()).toHaveValue("Révision B");
  });
  expect(url("draft")).toBe(other);
  setTitle("Révision C");
  await press("sauvegarder-brouillon");
  expect(transport.commands("SaveWorkflowDraft")[0]?.request).toMatchObject({
    aggregate_id: other,
    expected_revision: 3,
  });
});
it("ED13 · Le titre local est conservé pendant l’export Markdown et présent dans le fichier construit", async () => {
  const transport = bus();
  await start(transport);
  setTitle("Compte rendu été");
  const captures: Blob[] = [];
  const names: string[] = [];
  const realURL = URL;
  class OfflineURL extends realURL {
    static override createObjectURL(blob: Blob | MediaSource) {
      if (blob instanceof Blob) captures.push(blob);
      return "blob:local";
    }
    static override revokeObjectURL() {
      return;
    }
  }
  vi.stubGlobal("URL", OfflineURL);
  const clickDownload = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
    this: HTMLAnchorElement,
  ) {
    names.push(this.download);
  });
  try {
    await click(screen.getByTestId("workflow-export-markdown"));
    expect(clickDownload).toHaveBeenCalledOnce();
    expect(names[0]).toMatch(/\.md$/);
    const blob = captures[0];
    if (!blob) throw new Error("Missing export");
    const content = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => {
        if (typeof reader.result === "string") resolve(reader.result);
        else reject(new Error("Missing file text"));
      };
      reader.onerror = () => {
        reject(new Error("Cannot read generated document"));
      };
      reader.readAsText(blob);
    });
    expect(content).toContain("Compte rendu été");
    expect(content).toContain("wf.gestion");
    expect(title()).toHaveValue("Compte rendu été");
    expect(transport.commands("SaveWorkflowDraft")).toHaveLength(0);
  } finally {
    vi.unstubAllGlobals();
  }
});
it("ED14 · Un nouveau texte d’intention reste local jusqu’à la confirmation et conserve sa provenance", async () => {
  history.replaceState(null, "", "/workflows");
  const transport = bus();
  render(
    <WorkflowDraftsSection
      transport={transport}
      projectId={A}
      onNavigateRuns={vi.fn()}
      initialIntent="Relire le devis"
      intentRequest={1}
      sourceRef="message-18"
    />,
  );
  const field = await screen.findByTestId(key("input-item-l2805"));
  expect(field).toHaveValue("Relire le devis");
  fireEvent.change(field, { target: { value: "  Relire les devis de juin  " } });
  const summary = el("disclosure-intention-issue-d-une-repons");
  fireEvent.click(summary);
  expect(summary.closest("details")).toHaveTextContent("message-18");
  const button = screen.getAllByTestId(key("btn-item-l2831"))[0];
  if (!button) throw new Error("missing suggestion");
  await click(button);
  await press("conserver-mon-texte");
  expect(field).toHaveValue("  Relire les devis de juin  ");
  await click(button);
  await press("remplacer-par-cet-exemple");
  expect(field).not.toHaveValue("  Relire les devis de juin  ");
  expect(screen.queryByTestId("workflow-return-to-chat")).toBeNull();
  fireEvent.change(field, { target: { value: "  Relire les devis de juin  " } });
  await press("creer-le-brouillon");
  expect(transport.commands("DraftWorkflowFromIntent")[0]?.request.payload.intent_text).toBe(
    "Relire les devis de juin",
  );
});
it("ED15 · Le retour à la conversation depuis le formulaire reste une navigation sans commande", async () => {
  history.replaceState(null, "", "/workflows");
  const transport = bus();
  render(
    <WorkflowDraftsSection
      transport={transport}
      projectId={A}
      onNavigateRuns={vi.fn()}
      initialIntent="Relire le devis"
      intentRequest={1}
      sourceRef="message-18"
    />,
  );
  await click(await screen.findByTestId("workflow-return-to-chat"));
  expect(location.pathname).toBe("/chat");
  expect(transport.commands("DraftWorkflowFromIntent")).toHaveLength(0);
});
it("ED16 · Une nouvelle proposition de conversation demande l’accord avant de quitter un document enregistré", async () => {
  const transport = bus();
  render(
    <WorkflowDraftsSection
      transport={transport}
      projectId={A}
      onNavigateRuns={vi.fn()}
      initialIntent="Préparer la liste"
      intentRequest={3}
      sourceRef="message-20"
      initialSnapshot={{
        draftId: first,
        draftRevision: 4,
        draftSource: item.source,
        workflowId: "wf.gestion",
        expectedPrevVersion: 0,
        dirty: false,
        stage: "graph",
        intent: "",
        intentSource: null,
      }}
    />,
  );
  await click(await screen.findByTestId(key("btn-utiliser-la-reponse-pour-un")));
  expect(url("draft")).toBeNull();
  expect(el("input-item-l2805")).toHaveValue("Préparer la liste");
  expect(transport.commands("CreateWorkflowDraft")).toHaveLength(0);
});
const filter = "input-rechercher-une-version-publi";
const openVersion = "btn-action-verb-accessible-workf";
function search(value: string) {
  fireEvent.change(el(filter), { target: { value } });
}
it("ED17 · Une version profonde est révélée puis reste distincte d’un filtre sans résultat", async () => {
  const last = id(165);
  history.replaceState(null, "", "/workflows?workflowVersion=" + last);
  const transport = bus({
    queries: {
      ListWorkflows: (r) =>
        r.payload.visibility === "draft"
          ? q({ items: [] })
          : r.payload.opaque_cursor
            ? q({
                items: [technical(60), ...Array.from({ length: 5 }, (_, i) => technical(61 + i))],
                next_cursor: null,
              })
            : q({
                items: Array.from({ length: 60 }, (_, i) => technical(i + 1)),
                next_cursor: "fin",
              }),
    },
  });
  create(transport, null);
  await click(await screen.findByTestId("workflow-published-reveal-row"));
  expect(screen.getAllByTestId(key(openVersion))).toHaveLength(65);
  expect(
    transport.queries("ListWorkflows").filter((c) => c.request.payload.opaque_cursor === "fin"),
  ).toHaveLength(1);
  search("résultat introuvable");
  expect(screen.getByTestId("workflow-selected-hidden-by-filter")).toBeInTheDocument();
  await press("effacer-le-filtre-2");
  expect(url("workflowFilter")).toBeNull();
  expect(url("workflowVersion")).toBe(last);
  expect(screen.getAllByTestId(key(openVersion))).toHaveLength(60);
  await press("afficher-plus-de-versions");
  expect(screen.getAllByTestId(key(openVersion))).toHaveLength(65);
  search("absent");
  await press("masquer-le-graphe");
  expect(url("workflowVersion")).toBeNull();
  await press("effacer-le-filtre");
  expect(url("workflowFilter")).toBeNull();
});
it("ED18 · Une adresse de version absente peut revenir au catalogue et rouvrir le graphe affiché", async () => {
  history.replaceState(null, "", "/workflows?workflowVersion=" + id(99));
  const transport = bus();
  create(transport, null);
  await screen.findByTestId("workflow-missing-url-version");
  await press("revenir-au-catalogue");
  expect(url("workflowVersion")).toBeNull();
  await click(el(openVersion));
  expect(url("workflowVersion")).toBe(id(101));
  expect(transport.queries("GetWorkflowVersion").at(-1)?.request).toMatchObject({
    project_id: A,
    payload: { workflow_version_id: id(101) },
  });
});
it("ED19 · Le bouton de reprise du catalogue redemande la liste publiée après indisponibilité", async () => {
  let temporarilyDown = true;
  const transport = bus({
    queries: {
      ListWorkflows: (r) =>
        r.payload.visibility === "draft"
          ? q({ items: [] })
          : temporarilyDown
            ? issue()
            : q({ items: [technical(2)] }),
    },
  });
  create(transport, null);
  const recover = await screen.findByTestId(key("query-item-l4069-retry"));
  temporarilyDown = false;
  await click(recover);
  expect(await screen.findByTestId(key(openVersion))).toBeEnabled();
  expect(
    transport.queries("ListWorkflows").filter((r) => r.request.payload.visibility !== "draft"),
  ).toHaveLength(2);
});
it("ED20 · Le pilote avancé reprend la seconde page puis demande une seule annulation sur la cible choisie", async () => {
  let firstAttempt = true,
    secondAttempt = true;
  const selected = id(36);
  const transport = bus({
    queries: {
      ListRuns: (r) => {
        if (firstAttempt) return issue("ServiceUnavailable");
        if (r.payload.opaque_cursor === "suite" && secondAttempt) return issue();
        return r.payload.opaque_cursor
          ? q({
              items: [
                { run_id: selected, workflow_id: "wf.facture", state: "running", revision: 9 },
              ],
              next_cursor: null,
            })
          : q({
              items: [{ run_id: run, workflow_id: "wf.archives", state: "succeeded", revision: 4 }],
              next_cursor: "suite",
            });
      },
      GetRun: q({ project_id: A, run_id: selected, state: "running", revision: 9 }),
    },
    commands: { CancelRun: (r) => receipt(r, 10) },
  });
  const h = await start(transport);
  const tech = el("disclosure-edition-avancee-et-controle");
  fireEvent.click(tech);
  expect(tech.closest("details")).toHaveAttribute("open");
  await screen.findByTestId("workflow-drafts-runs-error");
  firstAttempt = false;
  await press("reessayer-la-lecture-des-exe");
  await press("voir-toutes-les-executions");
  expect(h.nav).toHaveBeenCalledOnce();
  await press("charger-plus-d-executions");
  await screen.findByTestId("workflow-drafts-runs-loadmore-error");
  secondAttempt = false;
  await press("reessayer-la-page-suivante");
  const user = userEvent.setup();
  await user.click(el("field-execution-a-controler-toggle"));
  await user.click(await screen.findByRole("option", { name: /Facture/i }));
  await press("annuler-l-execution");
  await click(screen.getByTestId("workflow-draft-cancel-run-confirm-cancel"));
  expect(transport.commands("CancelRun")).toHaveLength(0);
  await press("annuler-l-execution");
  await click(screen.getByTestId("workflow-draft-cancel-run-confirm-confirm"));
  expect(transport.commands("CancelRun").map((c) => c.request.aggregate_id)).toEqual([selected]);
  expect(transport.commands("CancelRun")[0]?.request.expected_revision).toBe(9);
  expect(
    transport.queries("ListRuns").filter((c) => c.request.payload.opaque_cursor === "suite"),
  ).toHaveLength(2);
});
it("ED21 · Le conflit de sauvegarde expose les deux documents sans réémettre la modification", async () => {
  const transport = bus({
    commands: { SaveWorkflowDraft: () => issue("RevisionConflict") },
    queries: {
      GetWorkflowDraft: q({ draft_id: first, project_id: A, revision: 3, text: doc("Serveur") }),
    },
  });
  await start(transport);
  setTitle("Copie à préserver");
  await press("sauvegarder-brouillon");
  await screen.findByTestId("workflow-draft-conflict-panel");
  await press("relire-la-version-enregistre");
  expect(title()).toHaveValue("Serveur");
  expect(screen.getByTestId("workflow-draft-conflict-panel")).toHaveTextContent(/révision 3/i);
  await press("j-ai-conserve-mes-modificati");
  expect(screen.queryByTestId("workflow-draft-conflict-panel")).toBeNull();
  expect(transport.commands("SaveWorkflowDraft")).toHaveLength(1);
});
it("ED22 · L’échec de la création d’un modèle autorise un nouvel essai du même contenu", async () => {
  let firstCall = true;
  const transport = bus({
    commands: {
      CreateWorkflowDraft: (r) => (firstCall ? { ...receipt(r), state: "rejected" } : receipt(r)),
    },
  });
  await start(transport);
  await template();
  const retry = await screen.findByTestId(key("btn-reessayer-la-creation-du-bro"));
  firstCall = false;
  await click(retry);
  const requests = transport.commands("CreateWorkflowDraft").map((r) => r.request);
  expect(requests).toHaveLength(2);
  expect(requests[0]?.payload).toEqual(requests[1]?.payload);
  expect(url("draft")).toBe(requests[1]?.aggregate_id);
});
it("ED23 · Réduire puis rouvrir les étapes conserve le JSON saisi et la cible du brouillon", async () => {
  const transport = bus();
  await start(transport);
  await press("continuer-vers-la-verificati");
  expect(url("draftStage")).toBe("review");
  await press("revoir-les-etapes");
  expect(url("draftStage")).toBe("graph");
  const changed = doc("Nouvelle version");
  fireEvent.change(el("input-item-l3809"), { target: { value: changed } });
  expect(source()).toBe(changed);
  expect(title()).toHaveValue("Nouvelle version");
  await press("sauvegarder-brouillon");
  expect(transport.commands("SaveWorkflowDraft")[0]?.request).toMatchObject({
    project_id: A,
    aggregate_id: first,
    expected_revision: 1,
    payload: { text: changed },
  });
});
it("ED24 · Une relecture de brouillon tardive ne doit pas recoller le texte de A à l’adresse de B", async () => {
  history.replaceState(
    null,
    "",
    "/workflows?draft=" + other + "&draftProject=" + A + "&draftStage=graph",
  );
  const transport = bus();
  transport.hold("GetWorkflowDraft");
  const h = create(transport, null);
  await waitFor(() => {
    expect(transport.queries("GetWorkflowDraft")).toHaveLength(1);
  });
  h.show(null, B);
  await act(() => transport.release("GetWorkflowDraft"));
  expect([url("draftProject") === B, source().includes("Révision B")]).not.toEqual([true, true]);
});
it("ED25 · Le retour à une importation locale annule la boîte de remplacement sans mutation", async () => {
  const transport = bus();
  await start(transport);
  setTitle("Modifié localement");
  await importDoc();
  await screen.findByTestId("workflow-import-replace-confirm");
  await userEvent.setup().keyboard("{Escape}");
  await waitFor(() => {
    expect(screen.queryByTestId("workflow-import-replace-confirm")).toBeNull();
  });
  expect(title()).toHaveValue("Modifié localement");
  expect(transport.commands("CreateWorkflowDraft")).toHaveLength(0);
});
