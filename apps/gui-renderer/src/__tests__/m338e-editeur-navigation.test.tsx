// SPDX-License-Identifier: Apache-2.0
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { expect, it, vi, afterEach, beforeEach } from "vitest";
import { WorkflowsSpace } from "../spaces/WorkflowsSpace";
import { ProjectContext } from "../ipc/projectContext";
import { FixtureTransport, type FixtureConfig } from "../test/fixtureTransport";
import type { GuiCommandInput, CommandReceipt } from "../ipc/types";
function present<T>(value: T | null | undefined): T {
  if (value == null) throw new Error("Élément attendu dans le scénario de test.");
  return value;
}

const id = (n: number) => "72000000-0000-4000-8000-" + String(n).padStart(12, "0");
const A = id(1),
  B = id(2);
const q = (result: unknown) => ({ result, request_id: id(7), watermark: null });
const receipt = (x: GuiCommandInput): CommandReceipt => ({
  aggregate_id: x.aggregate_id,
  command_id: x.command_id,
  receipt_id: id(9),
  state: "completed",
  accepted_at: "2026-07-14T08:00:00Z",
  new_revision: 1,
  result_ref: "workflow-draft:" + x.aggregate_id,
  operation_id: null,
  event_cursor: { stream_id: id(5), sequence: 18 },
});
const doc = (name: string) =>
  JSON.stringify({
    schema_version: "unleash.workflow.v1.2",
    name,
    workflow_id: "wf.factures",
    description: "Préparer",
    version: 1,
    model_policy: "forbidden",
    bindings: {},
    body: { kind: "task", task_type: "execute_skill", id: "factures" },
  });
const content = doc("Local");
const target = (s: string) => screen.getByTestId(s);
const click = (s: string) => fireEvent.click(target(s));
const button = (s: string) => click("workflows-btn-" + s);
const url = (s: string) => new URL(window.location.href).searchParams.get(s);
const edit = (el: Element, value: string) => fireEvent.change(el, { target: { value } });
const source = () => target("workflow-drafts-section-input-item-l3809") as HTMLTextAreaElement;
const open = () => click("workflow-wizard-open");
const close = () => click("workflow-creation-wizard-btn-fermer-l-assistant-workflow");
const save = () => click("workflow-wizard-save");
const create = () => {
  open();
  click("workflow-template-report-synthesis");
  click("workflow-wizard-next");
  edit(target("workflow-creation-wizard-input-item-l1081"), "Synthèse distante");
};
const leave = "workflow-subview-leave-confirm";
const replace = "workflow-created-draft-replace-confirm";
const banner = "workflow-preserved-local-draft-banner";
const tab = (name: string) => fireEvent.click(screen.getByRole("button", { name }));
const tracker = "wizard-submission-tracker";
const draftLink = "/workflows/drafts?draftStage=graph";
function mount(path = "/workflows/runs", opts: FixtureConfig = {}) {
  window.history.replaceState(null, "", path);
  const project = vi.fn(),
    mutated = vi.fn();
  const bus = new FixtureTransport({
    queries: {
      ListProjects: q({
        items: [
          { project_id: A, name: "Bilan", revision: 1 },
          { project_id: B, name: "Reçus", revision: 2 },
        ],
      }),
      ListRuns: (r) =>
        q({
          project_id: r.project_id,
          coverage: { status: "complete" },
          items: [],
          next_cursor: null,
        }),
      ListWorkflows: q({ items: [] }),
      SearchRoles: q({ items: [] }),
      SearchEvents: q({ items: [], next_cursor: null }),
      ListGuidedTemplates: q({ items: [] }),
      ...opts.queries,
    },
    commands: {
      CreateWorkflowDraft: (r) => receipt(r),
      ValidateWorkflowDraft: (r) => receipt(r),
      ...opts.commands,
    },
  });
  const view = (p: string) => (
    <ProjectContext.Provider value={{ projectId: p, setProjectId: project, workspace: null }}>
      <WorkflowsSpace transport={bus} onMutation={mutated} />
    </ProjectContext.Provider>
  );
  const page = render(view(A));
  return {
    bus,
    project,
    mutated,
    show: (p: string) => {
      page.rerender(view(p));
    },
    unmount: page.unmount,
  };
}
function dirty() {
  const t = mount(draftLink);
  click("workflow-drafts-section-disclosure-edition-avancee-et-controle");
  edit(source(), content);
  expect(source()).toHaveValue(content);
  return t;
}
function pop(path: string) {
  window.history.replaceState(null, "", path);
  act(() => {
    window.dispatchEvent(new PopStateEvent("popstate"));
  });
}
beforeEach(() => {
  window.sessionStorage.clear();
});
afterEach(() => {
  window.history.replaceState(null, "", "/");
  window.sessionStorage.clear();
});
it("NA01 [252 253 254] démarrer puis replier, refermer l’assistant conserve l’état du volet de démarrage", async () => {
  const t = mount();
  const d = target("workflow-start-choices-disclosure") as HTMLDetailsElement;
  const toggle = () => click("workflows-disclosure-demarrer-un-nouveau-workflow");
  if (!d.open) {
    toggle();
    await waitFor(() => {
      expect(d.open).toBe(true);
    });
  }
  toggle();
  await waitFor(() => {
    expect(d.open).toBe(false);
  });
  open();
  expect(target("workflow-wizard-modal")).toBeVisible();
  expect(url("wizard")).toBe("new");
  close();
  expect(screen.queryByTestId("workflow-wizard-modal")).toBeNull();
  expect(url("wizard")).toBeNull();
  expect(d.open).toBe(false);
  toggle();
  await waitFor(() => {
    expect(d.open).toBe(true);
  });
  expect(t.bus.commands("CreateWorkflowDraft")).toHaveLength(0);
});
it("NA02 [260 261] changer de sous-vue puis revenir de l’automatisation à l’éditeur conserve la vue au rechargement", () => {
  const t = mount();
  tab("Journal");
  expect(window.location.pathname).toBe("/workflows/timeline");
  expect(url("tab")).toBe("timeline");
  tab("Modèles & Brouillons");
  click("workflow-mode-automations");
  expect(url("tab")).toBe("automations");
  click("workflow-mode-drafts");
  expect(target("workflow-mode-drafts")).toHaveAttribute("aria-pressed", "true");
  expect(window.location.pathname).toBe("/workflows/drafts");
  const saved = window.location.pathname + window.location.search;
  t.unmount();
  mount(saved);
  expect(target("workflow-mode-drafts")).toHaveAttribute("aria-pressed", "true");
  tab("Exécutions");
  expect(window.location.pathname).toBe("/workflows/runs");
  expect(url("tab")).toBeNull();
});
it.each(["ouvrir", "écarter", "échec"])(
  "NA03 [256 257 258] traitement après fermeture pendant la création, chemin %s",
  async (action) => {
    let done!: () => void;
    const t = mount("/workflows/runs", {
      commands: {
        CreateWorkflowDraft: (r) =>
          new Promise<CommandReceipt>((res, rej) => {
            done = () => {
              if (action === "échec")
                rej(Object.assign(new Error("Interrompu"), { code: "ResourceBusy" }));
              else res(receipt(r));
            };
          }),
      },
    });
    create();
    save();
    close();
    expect(target(tracker)).toHaveTextContent(/en cours/i);
    await act(async () => {
      await Promise.resolve();
      done();
    });
    if (action === "ouvrir") {
      button("ouvrir-le-brouillon");
      await waitFor(() => {
        expect((JSON.parse(source().value) as { name: string }).name).toBe("Synthèse distante");
      });
      expect(url("draft")).toBe(
        present(t.bus.commands("CreateWorkflowDraft")[0]).request.aggregate_id,
      );
    } else {
      button(action === "échec" ? "close-2" : "close");
      expect(window.location.pathname).toBe("/workflows/runs");
    }
    expect(screen.queryByTestId(tracker)).toBeNull();
    expect(t.bus.commands("CreateWorkflowDraft")).toHaveLength(1);
  },
);
it("NA04 [255 259] une création dans le second projet attend le changement effectif avant d’afficher le document", async () => {
  const t = mount(draftLink);
  create();
  const pid = "workflow-creation-wizard-fselect-projet-cible-";
  await waitFor(() => {
    expect(
      screen.queryByTestId("workflow-creation-wizard-alert-chargement-de-la-liste-des-p"),
    ).toBeNull();
  });
  click(pid + "toggle");
  fireEvent.click(await screen.findByTestId(pid + "option-" + B));
  save();
  const switcher = await screen.findByTestId("workflows-btn-basculer-vers-le-projet-cibl");
  expect(t.project).toHaveBeenLastCalledWith(B);
  expect(present(t.bus.commands("CreateWorkflowDraft")[0]).request.project_id).toBe(B);
  expect(source().value).not.toContain("Synthèse distante");
  t.project.mockClear();
  fireEvent.click(switcher);
  expect(t.project).toHaveBeenCalledWith(B);
  t.show(B);
  await waitFor(() => {
    expect((JSON.parse(source().value) as { name: string }).name).toBe("Synthèse distante");
  });
  expect(switcher).not.toBeInTheDocument();
});
it.each(["popstate", "clic"])(
  "NA05 [260 262] annuler la sortie par %s conserve la source puis confirmer et revenir la restaure",
  async (method) => {
    const t = dirty();
    const go = () => {
      if (method === "popstate") pop("/workflows/timeline");
      else tab("Journal");
    };
    go();
    await screen.findByTestId(leave);
    click(leave + "-cancel");
    expect(source()).toHaveValue(content);
    expect(window.location.pathname).toBe("/workflows/drafts");
    go();
    await screen.findByTestId(leave);
    click(leave + "-confirm");
    expect(window.location.pathname).toBe("/workflows/timeline");
    expect(url("tab")).toBe("timeline");
    tab("Modèles & Brouillons");
    await waitFor(() => {
      expect(source()).toHaveValue(content);
    });
    expect(t.bus.commands("CreateWorkflowDraft")).toHaveLength(0);
  },
);
it.each(["fermer", "retrouver"])(
  "NA06 [255 256 263 264] annuler le remplacement puis reprendre la nouvelle fiche et %s la sauvegarde locale",
  async (choice) => {
    const t = dirty();
    create();
    save();
    await screen.findByTestId(replace);
    click(replace + "-cancel");
    expect(source()).toHaveValue(content);
    button("ouvrir-le-brouillon");
    await screen.findByTestId(replace);
    click(replace + "-confirm");
    await screen.findByTestId(banner);
    await waitFor(() => {
      expect((JSON.parse(source().value) as { name: string }).name).toBe("Synthèse distante");
    });
    if (choice === "fermer") {
      button("close-3");
      expect((JSON.parse(source().value) as { name: string }).name).toBe("Synthèse distante");
    } else {
      button("revenir-au-brouillon-local-p");
      await waitFor(() => {
        expect(source()).toHaveValue(content);
      });
    }
    expect(screen.queryByTestId(banner)).toBeNull();
    expect(t.bus.commands("CreateWorkflowDraft")).toHaveLength(1);
  },
);
it("NA07 [262] annuler un retour navigateur conserve aussi les paramètres du brouillon courant", async () => {
  const t = dirty();
  const before = url("draftStage");
  expect(before).toBe("graph");
  pop("/workflows/timeline?vue=jour");
  await screen.findByTestId(leave);
  click(leave + "-cancel");
  expect(source()).toHaveValue(content);
  expect(t.bus.commands("CreateWorkflowDraft")).toHaveLength(0);
  expect(url("draftStage")).toBe(before);
});
it("NA08 [264] le retour à l’ancienne copie doit protéger les nouvelles modifications non enregistrées", async () => {
  const t = dirty();
  create();
  save();
  await screen.findByTestId(replace);
  click(replace + "-confirm");
  await screen.findByTestId(banner);
  const next = doc("Saisie après création");
  edit(source(), next);
  expect(source()).toHaveValue(next);
  button("revenir-au-brouillon-local-p");
  await act(async () => {
    await Promise.resolve();
  });
  expect(t.bus.commands("SaveWorkflowDraft")).toHaveLength(0);
  expect(source()).toHaveValue(next);
});
