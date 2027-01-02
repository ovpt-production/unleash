// SPDX-License-Identifier: Apache-2.0
// Commandes de pilotage depuis l’onglet avancé, transport en mémoire uniquement.
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { expect, it, vi, afterEach, beforeEach } from "vitest";
import { WorkflowDraftsSection } from "../spaces/WorkflowDraftsSection";
import { FixtureTransport, type FixtureConfig } from "../test/fixtureTransport";
import type { GuiCommandInput, CommandReceipt } from "../ipc/types";
function present<T>(value: T | null | undefined): T {
  if (value == null) throw new Error("Élément attendu dans le scénario de test.");
  return value;
}

const id = (n: number) => "89000000-0000-4000-8000-" + String(n).padStart(12, "0");
const A = id(1),
  X = id(2),
  Y = id(3);
const q = (result: unknown) => ({ result, request_id: id(7), watermark: null });
const receipt = (x: GuiCommandInput): CommandReceipt => ({
  aggregate_id: x.aggregate_id,
  command_id: x.command_id,
  receipt_id: id(9),
  state: "completed",
  accepted_at: "2026-07-14T08:00:00Z",
  new_revision: 8,
  result_ref: null,
  operation_id: null,
  event_cursor: { stream_id: id(5), sequence: 18 },
});
const row = { run_id: X, workflow_id: "wf.factures", revision: 7, state: "running" };
const other = { run_id: Y, workflow_id: "wf.bilan", revision: 4, state: "paused" };
const base = (s: string) => "workflow-drafts-section-" + s;
const btn = (s: string) => screen.getByTestId(base("btn-" + s));
const peek = "shared-btn-reessayer-l-inspection-du-re";
const PAUSE = "mettre-en-pause",
  RESUME = "reprendre-l-execution",
  CANCEL = "annuler-l-execution";
const get = (s: string) => screen.getByTestId(s);
const click = (s: string) => fireEvent.click(get(s));
const choose = async (id: string) => {
  click(base("field-execution-a-controler-toggle"));
  fireEvent.click(await screen.findByTestId(base("field-execution-a-controler-option-" + id)));
};
const fail = (code: string): never => {
  throw Object.assign(new Error("Interruption"), { code });
};
const rest = async () =>
  act(async () => {
    await Promise.resolve();
  });
async function mount(cfg: FixtureConfig = {}) {
  const changed = vi.fn();
  const t = new FixtureTransport({
    queries: {
      ListWorkflows: q({ items: [] }),
      SearchRoles: q({ items: [] }),
      ListRuns: q({ items: [row, other] }),
      GetRun: (r) => q({ project_id: A, ...(r.payload.run_id === X ? row : other) }),
      ...cfg.queries,
    },
    commands: { PauseRun: receipt, ResumeRun: receipt, CancelRun: receipt, ...cfg.commands },
  });
  render(
    <WorkflowDraftsSection
      transport={t}
      projectId={A}
      onMutation={changed}
      onNavigateRuns={vi.fn()}
    />,
  );
  click(base("disclosure-edition-avancee-et-controle"));
  await screen.findByTestId(base("field-execution-a-controler-toggle"));
  return { t, changed };
}
async function lost(reply: (r: GuiCommandInput) => unknown) {
  let last!: GuiCommandInput;
  const api = await mount({
    queries: { GetCommandReceipt: () => q(reply(last)) },
    commands: {
      PauseRun: (r) => {
        last = r;
        return fail("OutcomeUnknown");
      },
    },
  });
  await choose(X);
  fireEvent.click(btn(PAUSE));
  await screen.findByTestId(peek);
  expect(btn(PAUSE)).toBeDisabled();
  return { ...api, last };
}
beforeEach(() => {
  history.replaceState(null, "", "/workflows/drafts?draftStage=graph");
});
afterEach(() => {
  history.replaceState(null, "", "/");
});
it.each(["prepared", "blocked", "succeeded", "failed", "cancelled", "cancelling"])(
  "PI01 [] le sélecteur traite explicitement l’état %s et ne reprend aucune exécution",
  async (state) => {
    const { t } = await mount({
      queries: { ListRuns: q({ items: [{}, { ...row, workflow_id: id(22), state }, other] }) },
    });
    await choose(X);
    expect(btn(PAUSE)).toBeDisabled();
    expect(btn(RESUME)).toBeDisabled();
    if (["prepared", "blocked"].includes(state)) expect(btn(CANCEL)).toBeEnabled();
    else expect(btn(CANCEL)).toBeDisabled();
    expect(t.commands("ResumeRun")).toHaveLength(0);
  },
);
it("PI02 [] une projection sans identifiant et deux listes d’actions donnent uniquement le geste déclaré sur chaque cible", async () => {
  const { t } = await mount({
    queries: {
      ListRuns: q([
        {},
        { ...row, available_actions: ["cancel", null] },
        { run_id: Y, revision: 4, state: "paused", allowed_actions: ["resume"] },
      ]),
    },
  });
  await choose(X);
  expect(btn(PAUSE)).toBeDisabled();
  expect(btn(CANCEL)).toBeEnabled();
  await choose(Y);
  expect(btn(CANCEL)).toBeDisabled();
  expect(btn(RESUME)).toBeEnabled();
  fireEvent.click(btn(RESUME));
  await rest();
  expect(present(t.commands("ResumeRun")[0]).request).toMatchObject({
    aggregate_id: Y,
    project_id: A,
    expected_revision: 4,
  });
});
it.each(["accepted", "applied", "completed", "succeeded", "rejected", "blocked", "failed"])(
  "PI03 [] le reçu %s relu sur la bonne commande rétablit les contrôles sans réémission",
  async (state) => {
    const { t, last } = await lost((r) => ({
      lineage_status: "current",
      receipt: { ...receipt(r), state },
    }));
    const before = t.queries("ListRuns").length;
    click(peek);
    await waitFor(() => {
      expect(btn(PAUSE)).toBeEnabled();
    });
    expect(present(t.queries("GetCommandReceipt")[0]).request.payload.command_id).toBe(
      last.command_id,
    );
    expect(t.commands("PauseRun")).toHaveLength(1);
    expect(t.queries("ListRuns").length).toBeGreaterThan(before);
    expect(get("run-control-feedback")).toHaveTextContent(/confirmée|refusée/);
  },
);
it.each([
  "vide",
  "révision antérieure",
  "commande différente",
  "autre exécution",
  "statut intermédiaire",
])("PI04 [] une relecture %s ne lève pas l’incertitude", async (mode) => {
  const { t } = await lost((r) =>
    mode === "vide"
      ? null
      : mode === "révision antérieure"
        ? { lineage_status: "previous", receipt: receipt(r) }
        : mode === "commande différente"
          ? { ...receipt(r), command_id: id(99) }
          : mode === "autre exécution"
            ? { ...receipt(r), aggregate_id: Y }
            : { ...receipt(r), state: "pending" },
  );
  click(peek);
  await screen.findByTestId("workflow-drafts-receipt-inconclusive");
  expect(btn(PAUSE)).toBeDisabled();
  expect(t.commands("PauseRun")).toHaveLength(1);
});
it("PI05 [] l’inspection après changement de cible relit le reçu de la commande initiale même si le premier essai échoue", async () => {
  let n = 0;
  const { t, last } = await lost((r) =>
    ++n === 1 ? fail("ResourceBusy") : { receipt: receipt(r) },
  );
  await choose(Y);
  expect(btn(RESUME)).toBeEnabled();
  click(peek);
  await screen.findByTestId("receipt-inspection-error");
  click(peek);
  await waitFor(() => {
    expect(t.queries("GetCommandReceipt").map((x) => x.request.payload.command_id)).toEqual([
      last.command_id,
      last.command_id,
    ]);
  });
  expect(t.commands("ResumeRun")).toHaveLength(0);
});
it.each(["commande", "exécution", "deux références"])(
  "PI06 [] le statut completed sans %s ne permet pas de confirmer la pause",
  async (mode) => {
    const { t, last } = await lost((r) => ({
      state: "completed",
      ...(mode === "commande"
        ? { aggregate_id: r.aggregate_id }
        : mode === "exécution"
          ? { command_id: r.command_id }
          : {}),
    }));
    click(peek);
    await rest();
    expect(present(t.queries("GetCommandReceipt")[0]).request.payload.command_id).toBe(
      last.command_id,
    );
    expect(t.commands("PauseRun")).toHaveLength(1);
    expect(get("run-control-feedback")).not.toHaveTextContent(/confirmée/);
    expect(btn(PAUSE)).toBeDisabled();
  },
);
it("PI07 [] après conflit, une commande locale vise la révision relue et non une révision inventée", async () => {
  let calls = 0;
  const { t } = await mount({
    queries: { GetRun: () => q({ ...row, project_id: A, revision: calls ? 29 : 7 }) },
    commands: { PauseRun: (r) => (++calls === 1 ? fail("RevisionConflict") : receipt(r)) },
  });
  await choose(X);
  fireEvent.click(btn(PAUSE));
  await rest();
  expect(t.commands("PauseRun").map((x) => x.request.expected_revision)).toEqual([7, 29]);
  expect(t.commands("PauseRun").every((x) => x.request.aggregate_id === X)).toBe(true);
});
