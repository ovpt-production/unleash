// SPDX-License-Identifier: Apache-2.0
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi, afterEach, beforeEach } from "vitest";
import { WorkflowDraftsSection } from "../spaces/WorkflowDraftsSection";
import { FixtureTransport, type FixtureConfig } from "../test/fixtureTransport";
import type { GuiCommandInput, CommandReceipt } from "../ipc/types";
function present<T>(value: T | null | undefined): T {
  if (value == null) throw new Error("Élément attendu dans le scénario de test.");
  return value;
}

const id = (n: number) => "73000000-0000-4000-8000-" + String(n).padStart(12, "0");
const A = id(1),
  X = id(2),
  Y = id(3);
const q = (result: unknown) => ({ result, request_id: id(7), watermark: null });
const receipt = (x: GuiCommandInput, n = 1): CommandReceipt => ({
  aggregate_id: x.aggregate_id,
  command_id: x.command_id,
  receipt_id: id(9),
  state: "completed",
  accepted_at: "2026-07-14T08:00:00Z",
  new_revision: n,
  result_ref: "workflow-draft:" + x.aggregate_id,
  operation_id: null,
  event_cursor: { stream_id: id(5), sequence: 18 },
});
const doc = (name: string, workflow_id = "wf.factures") =>
  JSON.stringify({
    schema_version: "unleash.workflow.v1.2",
    name,
    workflow_id,
    description: "Préparer",
    version: 1,
    model_policy: "forbidden",
    bindings: {},
    body: { kind: "task", task_type: "execute_skill", id: "factures" },
  });
const snapshots = {
  draftId: X,
  draftRevision: 1,
  draftSource: doc("Factures locales"),
  workflowId: "wf.factures",
  expectedPrevVersion: 0,
  dirty: true,
  stage: "graph" as const,
  intent: "",
  intentSource: null,
};
const local = (key: string) => "workflow-drafts-section-" + key;
const get = (key: string) => screen.getByTestId(local(key));
const go = (key: string) => fireEvent.click(get("btn-" + key));
const title = () => get("input-item-l3040");
const source = () => get("input-item-l3809") as HTMLTextAreaElement;
const edit = (el: Element, value: string) => fireEvent.change(el, { target: { value } });
const advanced = () => fireEvent.click(get("disclosure-edition-avancee-et-controle"));
const switchBack = "revenir-au-brouillon-en-conf",
  modal = "workflow-switch-draft-confirm";
const fail = (code: string): never => {
  throw Object.assign(new Error("Modification concurrente"), { code });
};
const current = () => new URL(window.location.href).searchParams.get("draft");
function mount(opts: FixtureConfig = {}, resume = true) {
  const t = new FixtureTransport({
    queries: {
      ListWorkflows: (r) =>
        q({
          items:
            r.payload.visibility === "draft"
              ? [
                  {
                    workflow_id: "wf.factures",
                    workflow_version_id: X,
                    version: 1,
                    status: "draft",
                  },
                  { workflow_id: "wf.bilan", workflow_version_id: Y, version: 1, status: "draft" },
                ]
              : [],
        }),
      ListRuns: q({ items: [] }),
      SearchRoles: q({ items: [] }),
      GetWorkflowDraft: (r) =>
        q({
          project_id: A,
          draft_id: r.payload.draft_id,
          revision: 2,
          text: r.payload.draft_id === X ? doc("Factures serveur") : doc("Bilan", "wf.bilan"),
        }),
      ...opts.queries,
    },
    commands: {
      SaveWorkflowDraft: (r) => (r.aggregate_id === X ? fail("RevisionConflict") : receipt(r, 3)),
      CreateWorkflowDraft: (r) => receipt(r),
      ...opts.commands,
    },
  });
  render(
    <WorkflowDraftsSection
      projectId={A}
      transport={t}
      onNavigateRuns={vi.fn()}
      {...(resume ? { initialSnapshot: snapshots } : {})}
    />,
  );
  return t;
}
async function conflict(opts: FixtureConfig = {}) {
  const t = mount(opts);
  advanced();
  go("sauvegarder-brouillon");
  await screen.findByTestId("workflow-draft-conflict-panel");
  go("relire-la-version-enregistre");
  await waitFor(() => {
    expect(title()).toHaveValue("Factures serveur");
  });
  fireEvent.click(get("field-ouvrir-un-brouillon-enregist-toggle"));
  fireEvent.click(
    await screen.findByTestId(local("field-ouvrir-un-brouillon-enregist-option-" + Y)),
  );
  await waitFor(() => {
    expect(title()).toHaveValue("Bilan");
  });
  edit(title(), "Bilan modifié");
  expect(current()).toBe(Y);
  expect(present(t.commands("SaveWorkflowDraft")[0]).request).toMatchObject({
    project_id: A,
    aggregate_id: X,
    expected_revision: 1,
    payload: { text: snapshots.draftSource },
  });
  return t;
}
beforeEach(() => {
  history.replaceState(null, "", "/workflows?draftStage=graph");
});
afterEach(() => {
  history.replaceState(null, "", "/");
});
it("BR01 [246] annuler le changement par Échap préserve la modification et ne relit pas le brouillon en conflit", async () => {
  const user = userEvent.setup();
  const t = await conflict();
  const reads = t.queries("GetWorkflowDraft").length;
  const button = get("btn-" + switchBack);
  button.focus();
  go(switchBack);
  const dlg = await screen.findByTestId(modal);
  await waitFor(() => {
    expect(within(dlg).getByRole("button", { name: "Annuler" })).toHaveFocus();
  });
  await user.keyboard("{Escape}");
  expect(screen.queryByTestId(modal)).toBeNull();
  expect(title()).toHaveValue("Bilan modifié");
  expect(t.queries("GetWorkflowDraft")).toHaveLength(reads);
  expect(t.commands("SaveWorkflowDraft")).toHaveLength(1);
});
it.each([true, false])(
  "BR02 [247 248] le retour au conflit respecte le choix d’enregistrer le bilan avant ouverture (%s)",
  async (save) => {
    const t = await conflict();
    go(switchBack);
    await screen.findByTestId(modal);
    go(save ? "enregistrer-puis-ouvrir" : "ouvrir-sans-enregistrer");
    await waitFor(() => {
      expect(title()).toHaveValue("Factures serveur");
    });
    expect(current()).toBe(X);
    expect(t.queries("GetWorkflowDraft").at(-1)?.request).toMatchObject({
      project_id: A,
      payload: { draft_id: X },
    });
    const saves = t.commands("SaveWorkflowDraft");
    expect(saves).toHaveLength(save ? 2 : 1);
    if (save) {
      const request = present(saves[1]).request;
      expect(request).toMatchObject({ aggregate_id: Y, expected_revision: 2, project_id: A });
      expect(JSON.parse(String(request.payload.text))).toMatchObject({
        name: "Bilan modifié",
        workflow_id: "wf.bilan",
      });
    }
  },
);
it.each(["rejected", "blocked"] as const)(
  "BR03 [247] une sauvegarde %s ne doit pas ouvrir une autre fiche",
  async (state) => {
    const t = await conflict({
      commands: {
        SaveWorkflowDraft: (r) =>
          r.aggregate_id === X ? fail("RevisionConflict") : { ...receipt(r), state },
      },
    });
    const reads = t.queries("GetWorkflowDraft").length;
    go(switchBack);
    go("enregistrer-puis-ouvrir");
    await act(async () => {
      await Promise.resolve();
    });
    expect(present(t.commands("SaveWorkflowDraft")[1]).request.aggregate_id).toBe(Y);
    expect(t.queries("GetWorkflowDraft")).toHaveLength(reads);
    expect(current()).toBe(Y);
    expect(title()).toHaveValue("Bilan modifié");
  },
);
it("BR04 [250] écarter la copie en conflit préserve la fiche courante, sans lecture ni sauvegarde", async () => {
  const t = await conflict();
  const reads = t.queries("GetWorkflowDraft").length;
  go("ecarter-la-copie-en-conflit");
  expect(screen.queryByTestId(local("btn-" + switchBack))).toBeNull();
  expect(title()).toHaveValue("Bilan modifié");
  expect(current()).toBe(Y);
  expect(t.queries("GetWorkflowDraft")).toHaveLength(reads);
  expect(t.commands("SaveWorkflowDraft")).toHaveLength(1);
});
it.each(["review", "publish"])(
  "BR05 [249] un lien direct vers %s propose la création avant toute validation",
  async (stage) => {
    history.replaceState(null, "", "/workflows?draftStage=" + stage);
    const t = mount({}, false);
    const before = source().value;
    go("creer-et-enregistrer-le-brou");
    await waitFor(() => {
      expect(screen.queryByTestId(local("btn-creer-et-enregistrer-le-brou"))).toBeNull();
    });
    expect(present(t.commands("CreateWorkflowDraft")[0]).request).toMatchObject({
      project_id: A,
      expected_revision: 0,
      payload: { source: { kind: "text", text: before } },
    });
    expect(t.commands("ValidateWorkflowDraft")).toHaveLength(0);
    expect(t.commands("CreateWorkflowDraft")).toHaveLength(1);
  },
);
it("BR06 [251] la création avancée n’écrit qu’une fois et préserve le JSON saisi", async () => {
  const t = mount({}, false);
  advanced();
  const content = doc("Transmission", "wf.maquette");
  edit(source(), content);
  go("creer-un-brouillon-workflow");
  await waitFor(() => {
    expect(get("btn-creer-un-brouillon-workflow")).toBeDisabled();
  });
  await act(async () => {
    await Promise.resolve();
  });
  expect(t.commands("CreateWorkflowDraft")).toHaveLength(1);
  expect(present(t.commands("CreateWorkflowDraft")[0]).request).toMatchObject({
    project_id: A,
    expected_revision: 0,
    payload: { source: { kind: "text", text: content } },
  });
  expect(source()).toHaveValue(content);
});
it("BR07 [247] une édition locale conservée n’est pas écrasée par une sauvegarde au reçu sans rapport", async () => {
  const t = await conflict({
    commands: {
      SaveWorkflowDraft: (r) =>
        r.aggregate_id === X
          ? fail("RevisionConflict")
          : { ...receipt(r), aggregate_id: X, command_id: id(22) },
    },
  });
  const reads = t.queries("GetWorkflowDraft").length;
  go(switchBack);
  go("enregistrer-puis-ouvrir");
  await act(async () => {
    await Promise.resolve();
  });
  expect(present(t.commands("SaveWorkflowDraft")[1]).request.aggregate_id).toBe(Y);
  expect(t.queries("GetWorkflowDraft")).toHaveLength(reads);
  expect(title()).toHaveValue("Bilan modifié");
});
