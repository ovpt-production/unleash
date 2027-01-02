// SPDX-License-Identifier: Apache-2.0
import { act, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import type { GuiCommandInput, CommandReceipt } from "../ipc/types";
import { FixtureTransport } from "../test/fixtureTransport";
import { CommandFeedbackBox, useSpaceCommand } from "../spaces/shared";
const id = (n: number) => "63000000-0000-4000-8000-" + String(n).padStart(12, "0");
const target = {
  projectId: id(1),
  aggregateId: id(2),
  expectedRevision: 5,
  payload: { title: "Réunion", reason: "Contrôle de la référence" },
};
function receipt(r: GuiCommandInput): CommandReceipt {
  return {
    command_id: r.command_id,
    aggregate_id: r.aggregate_id,
    receipt_id: id(3),
    new_revision: 6,
    operation_id: null,
    event_cursor: { stream_id: id(4), sequence: 17 },
    state: "completed",
    accepted_at: "2027-01-01T10:00:00Z",
  };
}
const response = (result: unknown) => ({ result, request_id: id(5) });
function reject(code: string, retry_class = "never"): never {
  throw Object.assign(new Error(code), { code, retry_class });
}
type Change = (item: CommandReceipt) => unknown;
type Scenario = [string, string, Change, string, "ok" | "no" | "pending"];
const cases: Scenario[] = [
  ["RC01", "succès", (r) => r, "current", "ok"],
  ["RC02", "admission", (r) => ({ ...r, state: "accepted" }), "current", "ok"],
  ["RC03", "refus", (r) => ({ ...r, state: "rejected" }), "current", "no"],
  ["RC04", "blocage", (r) => ({ ...r, state: "blocked" }), "current", "no"],
  ["RC05", "échec converti", (r) => ({ ...r, state: "failed" }), "current", "no"],
  ["RC06", "annulation convertie", (r) => ({ ...r, state: "cancelled" }), "current", "no"],
  ["RC07", "autre commande", (r) => ({ ...r, command_id: id(30) }), "current", "pending"],
  ["RC08", "agrégat étranger", (r) => ({ ...r, aggregate_id: id(31) }), "current", "pending"],
  ["RC09", "reçu historique", (r) => r, "historical", "pending"],
  ["RC10", "reçu absent", () => null, "current", "pending"],
  ["RC11", "état intermédiaire", (r) => ({ ...r, state: "running" }), "current", "pending"],
  [
    "RC12",
    "curseur incomplet",
    (r) => ({ ...r, event_cursor: { stream_id: id(4) } }),
    "current",
    "pending",
  ],
  ["RC13", "identifiant de reçu vide", (r) => ({ ...r, receipt_id: "" }), "current", "pending"],
  ["RC14", "version décimale", (r) => ({ ...r, new_revision: 5.5 }), "current", "pending"],
  [
    "RC15",
    "séquence négative",
    (r) => ({ ...r, event_cursor: { stream_id: id(4), sequence: -2 } }),
    "current",
    "pending",
  ],
  [
    "RC16",
    "numéro d’opération inexploitable",
    (r) => ({ ...r, operation_id: 2 }),
    "current",
    "pending",
  ],
  ["RC17", "date absente", (r) => ({ ...r, accepted_at: null }), "current", "pending"],
  [
    "RC18",
    "instant absent sous forme vide",
    (r) => ({ ...r, accepted_at: "" }),
    "current",
    "pending",
  ],
  [
    "RC19",
    "identifiant de flux vide",
    (r) => ({ ...r, event_cursor: { stream_id: "", sequence: 2 } }),
    "current",
    "pending",
  ],
  ["RC20", "renvoi sans curseur", (r) => ({ ...r, event_cursor: null }), "current", "pending"],
];
it.each(cases)(
  "%s · Réconciliation après interruption, %s",
  async (_code, _label, adapt, lineage, expected) => {
    let saved: GuiCommandInput | undefined;
    const yes = vi.fn(),
      no = vi.fn();
    const bus = new FixtureTransport({
      commands: {
        ReviseGoal: (r) => {
          saved = r;
          return reject("OutcomeUnknown");
        },
      },
      queries: {
        GetCommandReceipt: () =>
          response({ lineage_status: lineage, receipt: saved ? adapt(receipt(saved)) : null }),
      },
    });
    const h = renderHook(() => useSpaceCommand(bus, yes, undefined, no));
    await act(async () => {
      expect(await h.result.current.submit("ReviseGoal", target)).toBe(false);
    });
    expect(h.result.current.state.kind).toBe("outcome_unknown");
    await act(() => h.result.current.inspectReceipt());
    expect(bus.queries("GetCommandReceipt").map((c) => c.request)).toEqual([
      { project_id: target.projectId, payload: { command_id: saved?.command_id } },
    ]);
    expect(bus.commands("ReviseGoal")).toHaveLength(1);
    expect([h.result.current.state.kind, yes.mock.calls.length, no.mock.calls.length]).toEqual(
      expected === "ok"
        ? ["receipt", 1, 0]
        : expected === "no"
          ? ["receipt", 0, 1]
          : ["outcome_unknown", 0, 0],
    );
  },
);
function Buttons({ bus, changed = () => {} }: { bus: FixtureTransport; changed?: () => void }) {
  const c = useSpaceCommand(bus, changed);
  return (
    <>
      <button
        type="button"
        onClick={() => {
          void c.submit("ReviseGoal", target);
        }}
      >
        Envoyer
      </button>
      <CommandFeedbackBox
        testId="receipt-state"
        state={c.state}
        onInspectReceipt={() => {
          void c.inspectReceipt();
        }}
        onRetryPreserved={() => {
          void c.retryPreserved();
        }}
      />
    </>
  );
}
const send = () => fireEvent.click(screen.getByRole("button", { name: "Envoyer" }));
function expand(key: string) {
  const heading = screen.getByTestId("shared-disclosure-technical-details" + key);
  fireEvent.click(heading);
  const output = heading.closest("details");
  expect(output).toHaveAttribute("open");
  return output;
}
it("RC21 · Une indisponibilité initiale puis une nouvelle tentative conservent exactement le même identifiant et la même révision", async () => {
  let n = 0;
  const bus = new FixtureTransport({
    commands: { ReviseGoal: (r) => (++n === 1 ? reject("Busy", "after_backoff") : receipt(r)) },
  });
  const ok = vi.fn();
  render(<Buttons bus={bus} changed={ok} />);
  send();
  const retry = await screen.findByTestId("shared-btn-reessayer-la-meme-demande-en");
  bus.hold("ReviseGoal");
  fireEvent.click(retry);
  const req = bus.commands("ReviseGoal")[0]?.request;
  expect(req).toBeDefined();
  expect(expand("-2")).toHaveTextContent(String(req?.command_id));
  send();
  expect(bus.commands("ReviseGoal").map((c) => c.request)).toEqual([req, req]);
  await act(() => bus.release("ReviseGoal"));
  const info = expand("-3");
  expect(info).toHaveTextContent(String(req?.command_id));
  expect(info).toHaveTextContent(id(3));
  expect(info).toHaveTextContent("completed");
  expect(ok).toHaveBeenCalledOnce();
});
it("RC22 · Après une erreur de lecture de reçu, seule une nouvelle inspection est nécessaire", async () => {
  let saved: GuiCommandInput | undefined;
  let n = 0;
  const bus = new FixtureTransport({
    commands: {
      ReviseGoal: (r) => {
        saved = r;
        return reject("OutcomeUnknown");
      },
    },
    queries: {
      GetCommandReceipt: () =>
        ++n === 1
          ? reject("Busy")
          : response({ lineage_status: "current", receipt: saved ? receipt(saved) : null }),
    },
  });
  const ok = vi.fn();
  render(<Buttons bus={bus} changed={ok} />);
  send();
  const action = await screen.findByTestId("shared-btn-reessayer-l-inspection-du-re");
  const info = expand("");
  expect(info).toHaveTextContent(String(saved?.command_id));
  expect(info).toHaveTextContent("expected_rev=5");
  fireEvent.click(action);
  expect(await screen.findByTestId("receipt-inspection-error")).toHaveTextContent("Busy");
  bus.hold("GetCommandReceipt");
  fireEvent.click(action);
  expect(screen.getByTestId("receipt-inspection-loading")).toBeInTheDocument();
  await act(() => bus.release("GetCommandReceipt"));
  expect(ok).toHaveBeenCalledOnce();
  expect(bus.commands("ReviseGoal")).toHaveLength(1);
  expect(bus.queries("GetCommandReceipt")).toHaveLength(2);
  expect(expand("-3")).toHaveTextContent(id(3));
});
it("RC23 · Réessayer la lecture d’état après une version périmée ne renvoie pas la commande", async () => {
  let n = 0;
  const bus = new FixtureTransport({
    commands: { ReviseGoal: () => reject("StaleFence") },
    queries: {
      GetDaemonStatus: () => (++n === 1 ? reject("Indisponible") : response({ mode: "ready" })),
    },
  });
  render(<Buttons bus={bus} />);
  send();
  const reload = await screen.findByTestId("stale-lineage-reset-button");
  fireEvent.click(reload);
  expect(await screen.findByTestId("stale-lineage-refresh-error")).toBeInTheDocument();
  bus.hold("GetDaemonStatus");
  fireEvent.click(reload);
  expect(screen.getByTestId("stale-lineage-refresh-loading")).toBeInTheDocument();
  fireEvent.click(reload);
  await act(() => bus.release("GetDaemonStatus"));
  await waitFor(() => {
    expect(screen.queryByTestId("stale-lineage-reset-button")).toBeNull();
  });
  expect(bus.commands("ReviseGoal")).toHaveLength(1);
  expect(bus.queries("GetDaemonStatus")).toHaveLength(2);
});
it("RC24 · Un refus définitif rend ses références visibles sans bouton de rejeu", async () => {
  const bus = new FixtureTransport({ commands: { ReviseGoal: () => reject("RevisionConflict") } });
  render(<Buttons bus={bus} />);
  send();
  await screen.findByTestId("shared-alert-item-l2325");
  expect(expand("-4")).toHaveTextContent("RevisionConflict sur ReviseGoal");
  expect(screen.queryByTestId("shared-btn-reessayer-la-meme-demande-en")).toBeNull();
  expect(bus.commands("ReviseGoal")).toHaveLength(1);
});
it("RC25 · Après deux inspections concurrentes, une erreur ancienne ne remplace pas le reçu le plus récent", async () => {
  let n = 0;
  let saved: GuiCommandInput | undefined;
  let rejectEarlier!: (reason: Error) => void;
  const earlier = new Promise<ReturnType<typeof response>>((_, rej) => {
    rejectEarlier = rej;
  });
  const bus = new FixtureTransport({
    commands: {
      ReviseGoal: (r) => {
        saved = r;
        return reject("OutcomeUnknown");
      },
    },
    queries: {
      GetCommandReceipt: () =>
        ++n === 1
          ? earlier
          : response({ lineage_status: "current", receipt: saved ? receipt(saved) : null }),
    },
  });
  const ok = vi.fn();
  const h = renderHook(() => useSpaceCommand(bus, ok));
  await act(async () => {
    await h.result.current.submit("ReviseGoal", target);
  });
  let first!: Promise<void>;
  act(() => {
    first = h.result.current.inspectReceipt();
  });
  await act(() => h.result.current.inspectReceipt());
  await act(async () => {
    rejectEarlier(new Error("ancienne lecture"));
    await first;
  });
  expect(h.result.current.state.kind).toBe("receipt");
  expect(ok).toHaveBeenCalledOnce();
  expect(bus.commands("ReviseGoal")).toHaveLength(1);
});
it("RC26 · Une inspection qui se termine après démontage n’actualise pas l’écran suivant", async () => {
  let saved: GuiCommandInput | undefined;
  const bus = new FixtureTransport({
    commands: {
      ReviseGoal: (r) => {
        saved = r;
        return reject("OutcomeUnknown");
      },
    },
    queries: {
      GetCommandReceipt: () =>
        response({ lineage_status: "current", receipt: saved ? receipt(saved) : null }),
    },
  });
  const ok = vi.fn();
  const h = renderHook(() => useSpaceCommand(bus, ok));
  await act(async () => {
    await h.result.current.submit("ReviseGoal", target);
  });
  bus.hold("GetCommandReceipt");
  let reading!: Promise<void>;
  act(() => {
    reading = h.result.current.inspectReceipt();
  });
  h.unmount();
  await act(async () => {
    await bus.release("GetCommandReceipt");
    await reading;
  });
  expect(ok).not.toHaveBeenCalled();
  expect(bus.queries("GetCommandReceipt")).toHaveLength(1);
});
it("RC27 · Un envoi qui se termine après démontage ne doit pas produire un rappel de succès sur la vue démontée", async () => {
  const bus = new FixtureTransport({ commands: { ReviseGoal: receipt } });
  const ok = vi.fn();
  const h = renderHook(() => useSpaceCommand(bus, ok));
  bus.hold("ReviseGoal");
  let pending!: Promise<boolean>;
  act(() => {
    pending = h.result.current.submit("ReviseGoal", target);
  });
  h.unmount();
  await act(async () => {
    await bus.release("ReviseGoal");
    await pending;
  });
  expect(bus.commands("ReviseGoal")).toHaveLength(1);
  expect(ok.mock.calls.length).toBe(0);
});
