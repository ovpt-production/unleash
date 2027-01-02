// SPDX-License-Identifier: Apache-2.0
// M338 — rendered workflow using synthetic records, callbacks and in-memory transport.
import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { CommandReceipt, GuiCommandInput } from "../ipc/types";
import { FixtureTransport } from "../test/fixtureTransport";
const id = (n: number) => "88000000-0000-4000-8000-" + String(n).padStart(12, "0");
const project = id(1);
const q = (result: unknown) => ({ result, request_id: id(90), watermark: null });
const ack = (cmd: GuiCommandInput): CommandReceipt => ({
  command_id: cmd.command_id,
  receipt_id: id(91),
  state: "completed",
  aggregate_id: cmd.aggregate_id,
  event_cursor: { stream_id: id(92), sequence: 9 },
  accepted_at: "2027-01-01T10:00:00Z",
  new_revision: cmd.expected_revision + 1,
  operation_id: null,
});
const el = (s: string) => screen.getByTestId(s);
const has = (s: string) => screen.queryByTestId(s);
const key = async (s: string) => screen.findByTestId(s);
const click = async (s: string) => {
  const a = await key(s);
  expect(a).not.toBeDisabled();
  await act(async () => {
    fireEvent.click(a);
    await Promise.resolve();
  });
};
const type = (s: string, v: string) => fireEvent.change(el(s), { target: { value: v } });
const settle = async () =>
  act(async () => {
    await Promise.resolve();
  });
function fail(): never {
  throw Object.assign(new Error("Service indisponible"), { code: "Busy" });
}
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  window.sessionStorage.clear();
  history.replaceState(null, "", "/");
});

import { ActionInboxDrawer } from "../components/ActionInboxDrawer";
import type { FixtureConfig } from "../test/fixtureTransport";
const a = id(8),
  b = id(9),
  m = id(10);
const btn = "topbar-action-inbox-trigger";
const tab = (id: string) => click("action-inbox-tab-" + id);
async function show(f: FixtureConfig = {}) {
  const open = vi.fn(),
    mutation = vi.fn();
  const bus = new FixtureTransport({
    queries: {
      InspectRecovery: q({
        items: [
          {
            action_id: a,
            project_id: project,
            state: "approval_required",
            revision: 4,
            summary: "Bilan",
          },
          {
            action_id: b,
            project_id: project,
            state: "outcome_unknown",
            revision: 9,
            summary: "Publication",
          },
        ],
      }),
      ListAlerts: q({
        items: [{ alert_id: id(32), state: "open", severity: "danger", summary: "Lots différés" }],
      }),
      SearchEvents: q({
        items: [
          {
            event_id: id(16),
            event_type: "ObservationRecorded",
            payload: { summary: "Lots comptés" },
          },
        ],
      }),
      ListMissions: q({
        items: [
          {
            mission_id: m,
            project_id: project,
            title: "Parcours",
            state: "awaiting_decision",
            revision: 5,
          },
        ],
      }),
      ...f.queries,
    },
    commands: {
      RecordMissionDecision: ack,
      ResolveActionApproval: ack,
      ResolveActionOutcome: ack,
      ReconcileAction: ack,
      ...f.commands,
    },
  });
  render(
    <ActionInboxDrawer
      enabled
      transport={bus}
      projectId={project}
      onMutation={mutation}
      onNavigateSpace={open}
    />,
  );
  await settle();
  await click(btn);
  return { bus, open, mutation };
}
const why = "action-inbox-drawer-input-reason-placeholder";
const msg = "action-inbox-drawer-input-mission-verdict-placeholder";
const proof = "action-inbox-drawer-input-suggested-proof";
it("IN01 [1,2,3,4,5] Repli par les deux actions, filtrage, mise à jour puis Échap", async () => {
  const { bus } = await show();
  expect(el(btn)).toHaveTextContent("4");
  expect(el("action-inbox-drawer")).toBeVisible();
  await tab("alerts");
  expect(el("action-inbox-alert-" + id(32))).toBeVisible();
  expect(has("inbox-approve-" + a)).toBeNull();
  const n = bus.queries("ListAlerts").length;
  await click("action-inbox-drawer-btn-refresh");
  expect(bus.queries("ListAlerts").length).toBeGreaterThan(n);
  for (const close of ["action-inbox-close", "action-inbox-drawer-btn-close"]) {
    await click(close);
    expect(has("action-inbox-drawer")).toBeNull();
    await click(btn);
  }
  fireEvent.keyDown(window, { key: "Escape" });
  expect(has("action-inbox-drawer")).toBeNull();
});
it("IN02 [6,8] Motif prérempli transmis dans la commande d’approbation", async () => {
  const { bus, mutation } = await show();
  const chip = must(screen.getAllByTestId("action-inbox-drawer-btn-item-l418")[0]);
  fireEvent.click(chip);
  expect(el(why)).toHaveValue(chip.textContent.trim());
  await click("inbox-approve-" + a);
  await settle();
  expect(bus.commands("ResolveActionApproval")[0]?.request).toMatchObject({
    aggregate_id: a,
    project_id: project,
    payload: { reason: chip.textContent.trim(), decision: "approve" },
  });
  expect(mutation).toHaveBeenCalledOnce();
});
it("IN03 [7,9] Le motif de refus doit être renseigné et transmis une seule fois", async () => {
  const { bus } = await show();
  expect(el("inbox-reject-" + a)).toBeDisabled();
  type(why, "  mal classé  ");
  expect(el(why)).toHaveValue("  mal classé  ");
  await click("inbox-reject-" + a);
  expect(bus.commands("ResolveActionApproval")[0]?.request.payload).toMatchObject({
    action_id: a,
    reason: "mal classé",
    decision: "reject",
  });
});
it("IN04 [10,11,12,13] Enregistrement distinct des trois issues de reprise", async () => {
  const { bus } = await show();
  await tab("reconciliations");
  expect(el("inbox-suggested-proof-" + b)).toHaveTextContent("Lots comptés");
  type(proof, "Vérification manuelle");
  expect(el(proof)).toHaveValue("Vérification manuelle");
  for (const op of ["confirm", "retry", "abandon"]) {
    await click("inbox-reconcile-" + op + "-" + b);
    await settle();
  }
  expect(bus.commands("ReconcileAction")[0]?.request.payload).toMatchObject({
    action_id: b,
    outcome: "observed_success",
    evidence_event_id: id(16),
    reason: "Vérification manuelle",
  });
  expect(bus.commands("ResolveActionOutcome").map((c) => c.request.payload.resolution)).toEqual([
    "retry",
    "abandon",
  ]);
});
it("IN05 [14,15,16,17] Les raccourcis ferment le tiroir et le verdict vise la bonne révision", async () => {
  const { bus, open } = await show();
  await tab("alerts");
  await click("action-inbox-drawer-btn-open-space");
  expect(open).toHaveBeenCalledWith("overview");
  expect(has("action-inbox-drawer")).toBeNull();
  await click(btn);
  await tab("missions");
  type(msg, "Confirmé");
  expect(el(msg)).toHaveValue("Confirmé");
  await click("inbox-mission-decide-" + m);
  await settle();
  expect(bus.commands("RecordMissionDecision")[0]?.request).toMatchObject({
    aggregate_id: m,
    expected_revision: 5,
    payload: {
      subject_id: m,
      verdict: "accept",
      reason: "Confirmé",
      reviewed_revision: 5,
      confirmed_explicitly: true,
    },
  });
  await click("action-inbox-drawer-btn-open-space-2");
  expect(open).toHaveBeenLastCalledWith("conversations");
  expect(has("action-inbox-drawer")).toBeNull();
});
it("IN06 [] Le tiroir ne doit pas annoncer de mutation après un rejet métier résolu", async () => {
  const { mutation, bus } = await show({
    commands: { RecordMissionDecision: (c) => ({ ...ack(c), state: "rejected" }) },
  });
  type(msg, "Fin de revue");
  await click("inbox-mission-decide-" + m);
  await settle();
  expect(bus.commands("RecordMissionDecision")).toHaveLength(1);
  expect(mutation).not.toHaveBeenCalled();
});
it("IN07 [] L’approbation soumise doit reprendre la révision lue", async () => {
  const { bus } = await show();
  type(why, "Feu vert");
  await click("inbox-approve-" + a);
  expect(bus.commands("ResolveActionApproval")[0]?.request.expected_revision).toBe(4);
});
it("IN08 [] Une erreur transitoire de lecture ne doit pas créer un état vide définitif", async () => {
  await show({ queries: { InspectRecovery: fail, ListAlerts: fail, ListMissions: fail } });
  expect(has("action-inbox-empty")).toBeNull();
});

import { cleanup } from "@testing-library/react";

const must = <T,>(v: T | null | undefined): T => {
  if (v == null) throw new Error("Expected value");
  return v;
};
it("IN09 [] Une panne de commande affiche une erreur et conserve le texte du verdict pour réessai", async () => {
  for (const failure of [new Error("Interruption simulée"), "Service occupé"]) {
    const { bus, mutation } = await show({
      commands: {
        RecordMissionDecision: vi.fn().mockRejectedValue(failure),
      },
    });
    type(msg, "Fin");
    await click("inbox-mission-decide-" + m);
    await settle();
    expect(el("action-inbox-feedback")).toHaveAttribute("role", "alert");
    expect(el(msg)).toHaveValue("Fin");
    expect(bus.commands("RecordMissionDecision")).toHaveLength(1);
    expect(mutation).not.toHaveBeenCalled();
    cleanup();
  }
});
it("IN10 [] Les alertes résolues et les missions déjà terminées ne gonflent pas l’état vide", async () => {
  await show({
    queries: {
      InspectRecovery: q({ items: [] }),
      ListAlerts: q([
        { alert_id: id(72), state: "resolved" },
        { alert_id: id(73), state: "superseded" },
      ]),
      ListMissions: q([{ mission_id: id(54), state: "succeeded" }, { state: "blocked" }]),
    },
  });
  expect(el("action-inbox-empty")).toBeVisible();
  expect(has("inbox-mission-decide-" + id(54))).toBeNull();
});
it("IN11 [] Le compteur gère plus de 99 missions et conserve les titres techniques ou explicites", async () => {
  const rows = Array.from({ length: 101 }, (_, i) => ({
    id: id(101 + i),
    title: "Sujet " + String(i),
    state: "needs_review",
    project_id: project,
    revision: 8,
  }));
  await show({
    queries: {
      InspectRecovery: q({ items: [] }),
      ListAlerts: q([]),
      ListMissions: q({ missions: rows }),
    },
  });
  expect(el(btn)).toHaveTextContent("99+");
  expect(screen.getAllByTestId(/^inbox-mission-decide-/)).toHaveLength(101);
  expect(el("action-inbox-drawer")).toHaveTextContent("Sujet 100");
});
it("IN12 [] L’observation liée à l’action choisie est proposée et transmise", async () => {
  const valid = {
    event_id: id(43),
    event_type: "ObservationRecorded",
    payload: { action_id: b, summary: "Lots attendus" },
  };
  const { bus } = await show({
    queries: {
      SearchEvents: q({ items: [{ event_type: "ActionCreated", event_id: id(31) }, valid] }),
    },
  });
  expect(await key("inbox-suggested-proof-" + b)).toHaveTextContent("Lots attendus");
  type(proof, "Compté");
  await click("inbox-reconcile-confirm-" + b);
  expect(bus.commands("ReconcileAction")[0]?.request.payload.evidence_event_id).toBe(id(43));
});
it("IN13 [] L’observation d’une autre action ne doit pas servir de preuve lorsque la bonne est disponible", async () => {
  const other = {
      event_id: id(44),
      event_type: "ObservationRecorded",
      payload: { action_id: a, summary: "Lot différent" },
    },
    valid = {
      event_id: id(43),
      event_type: "ObservationRecorded",
      payload: { action_id: b, summary: "Lots attendus" },
    };
  const { bus } = await show({ queries: { SearchEvents: q({ items: [other, valid] }) } });
  type(proof, "Compté");
  await click("inbox-reconcile-confirm-" + b);
  expect(bus.commands("ReconcileAction")[0]?.request.payload.evidence_event_id).toBe(id(43));
});
it("IN14 [] Confirmer par preuve doit rester indisponible quand aucune observation n’a été lue", async () => {
  const { bus } = await show({ queries: { SearchEvents: q({ items: [] }) } });
  type(proof, "Compté");
  expect(has("inbox-suggested-proof-" + b)).toBeNull();
  await act(async () => {
    fireEvent.click(el("inbox-reconcile-confirm-" + b));
    await Promise.resolve();
  });
  expect(bus.commands("ReconcileAction")).toHaveLength(0);
});
it("IN15 [] Envoi simultané sur deux lignes, la première ligne reste verrouillée tant que son reçu manque", async () => {
  const rows = [m, id(11)].map((mission_id) => ({
    mission_id,
    project_id: project,
    state: "needs_review",
    revision: 5,
  }));
  const { bus } = await show({ queries: { ListMissions: q({ items: rows }) } });
  bus.hold("RecordMissionDecision");
  const fields = screen.getAllByTestId(msg);
  const first = el("inbox-mission-decide-" + m);
  const second = el("inbox-mission-decide-" + id(11));
  for (const f of fields) fireEvent.change(f, { target: { value: "Terminé" } });
  fireEvent.click(first);
  expect(first).toBeDisabled();
  fireEvent.click(second);
  fireEvent.click(first);
  const sent = bus.commands("RecordMissionDecision").map((x) => x.request.aggregate_id);
  await act(() => bus.release("RecordMissionDecision"));
  expect(sent.filter((x) => x === m)).toHaveLength(1);
});
it("IN16 [] La reprise et l’abandon d’une action doivent utiliser la version observée au lieu d’une révision fixe", async () => {
  const { bus } = await show();
  type(proof, "Compté");
  await click("inbox-reconcile-abandon-" + b);
  await settle();
  expect(bus.commands("ResolveActionOutcome")[0]?.request.expected_revision).toBe(9);
});
it("IN17 [] Une mission sans révision explicite ne doit pas être clôturée avec une version inventée", async () => {
  const { bus } = await show({
    queries: { ListMissions: q([{ mission_id: m, state: "pending_decision" }]) },
  });
  if (has(msg)) {
    type(msg, "Fin");
    await act(async () => {
      fireEvent.click(el("inbox-mission-decide-" + m));
      await Promise.resolve();
    });
  }
  expect(bus.commands("RecordMissionDecision")).toHaveLength(0);
});
