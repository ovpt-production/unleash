// SPDX-License-Identifier: Apache-2.0
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, expect, it } from "vitest";
import { TerminalsSpace } from "../spaces/TerminalsSpace";
import { FixtureTransport } from "../test/fixtureTransport";
import { isValidUuid } from "../spaces/shared";
import type { CommandReceipt, GuiCommandInput, GuiQueryInput } from "../ipc/types";

const uid = (n: number) => "74000000-0000-4000-8000-" + String(n).padStart(12, "0");
const project = uid(1),
  terminal = uid(2),
  run = uid(3),
  lease = uid(4),
  action = uid(5),
  piece = uid(6);
const q = (result: unknown) => ({ result, request_id: uid(20), watermark: null });
const ack = (cmd: GuiCommandInput): CommandReceipt => ({
  aggregate_id: cmd.aggregate_id,
  receipt_id: uid(22),
  command_id: cmd.command_id,
  new_revision: cmd.expected_revision + 1,
  operation_id: null,
  state: "completed",
  event_cursor: { stream_id: uid(23), sequence: 9 },
  accepted_at: "2027-01-01T10:00:00Z",
});
const process = {
  terminal_id: terminal,
  process_run_uuid: run,
  lease_id: lease,
  resource_fence: 7,
  action_id: action,
  state: "live",
  revision: 9,
  control_revision: 3,
  next_input_seq: 2,
  cwd_canonical: "/exemple",
};
const issue = {
  action_id: action,
  state: "outcome_unknown",
  project_id: project,
  last_dispatch_id: uid(7),
  revision: 4,
  reason: "arrêt en attente",
};
function renderSession(
  overrides: {
    log?: (r: GuiQueryInput) => ReturnType<typeof q>;
    observations?: (r: GuiQueryInput) => ReturnType<typeof q>;
    inspect?: (r: GuiQueryInput) => ReturnType<typeof q>;
  } = {},
) {
  const bus = new FixtureTransport({
    queries: {
      ListProjects: q([{ project_id: project, name: "Atelier", revision: 3 }]),
      ListProcesses: q({ items: [process] }),
      InspectRecovery: q({ items: [issue] }),
      SearchEvents: overrides.observations ?? q({ items: [] }),
      ReadEvidence:
        overrides.inspect ??
        q({
          evidence_id: piece,
          action_id: action,
          kind: "observation",
          availability: "available",
        }),
      ReadTerminalLog: overrides.log ?? q({ text: "Sortie" }),
    },
    commands: {
      ReconcileAction: ack,
      ResolveActionOutcome: ack,
      ResizeTerminal: ack,
      ReleaseTerminal: ack,
    },
  });
  render(<TerminalsSpace transport={bus} selectedTerminalId={terminal} />);
  return bus;
}
beforeEach(() => {
  window.sessionStorage.clear();
  window.history.replaceState(null, "", "/activity");
});
const click = async (id: string) => {
  const button = await screen.findByTestId(id);
  await act(async () => {
    fireEvent.click(button);
    await Promise.resolve();
  });
};
const edit = (id: string, value: string) => {
  fireEvent.change(screen.getByTestId(id), { target: { value } });
};

it.each(["terminal-log-back-live", "terminals-btn-revenir-au-direct-2"])(
  "C011 / both live controls must return to the last 4096 bytes (%s)",
  async (control) => {
    let head = 15000;
    const bus = renderSession({
      log: ({ payload }) => {
        const start = Number(payload.after_offset);
        const end = Math.min(start + 4096, head);
        return q({
          text: "fin " + String(end),
          log: { volatile_head_offset: head, segments: [{ end_offset: end }] },
        });
      },
    });
    await click("terminals-disclosure-historique-du-terminal");
    await waitFor(() => {
      expect(screen.getByTestId("terminal-continuous-log")).toHaveTextContent("fin 15000");
    });
    await click("terminals-btn-page-precedente");
    await waitFor(() => {
      expect(screen.getByTestId("terminal-continuous-log")).toHaveTextContent("fin 10904");
    });
    head = 16000;
    await click(control);
    await waitFor(() => {
      expect(bus.queries("ReadTerminalLog").length).toBeGreaterThan(3);
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.getByTestId("terminal-continuous-log").textContent).toBe("fin 16000");
    expect(new URLSearchParams(location.search).has("terminalLogOffset")).toBe(false);
  },
);

it.each(["a", run + ":NaN", run + ":9007199254740992", uid(17) + ":90", run + ":75"])(
  "History / restore only a usable offset of the same process %s",
  async (param) => {
    window.history.replaceState(
      null,
      "",
      "/activity?terminalLogOffset=" + encodeURIComponent(param),
    );
    const transport = renderSession();
    await waitFor(() => {
      expect(transport.queries("ReadTerminalLog").length).toBeGreaterThan(0);
    });
    expect(transport.queries("ReadTerminalLog")[0]?.request.payload.after_offset).toBe(
      param === run + ":75" ? 75 : 0,
    );
  },
);
it("Dimensions / bounds, exact target, lease and explicit release", async () => {
  const bus = renderSession();
  await click("terminals-disclosure-dimensions-du-terminal");
  const resize = "terminals-btn-item-l1462";
  for (const [rows, cols] of [
    ["0", "80"],
    ["500", "1001"],
    ["1.5", "48"],
    ["501", "1"],
  ] as const) {
    edit("terminals-input-item-l1434", rows);
    edit("terminals-input-item-l1449", cols);
    expect(screen.getByTestId(resize)).toBeDisabled();
    expect(screen.getByTestId("terminal-dimensions-error")).toBeInTheDocument();
  }
  edit("terminals-input-item-l1434", "500");
  edit("terminals-input-item-l1449", "1000");
  await click(resize);
  expect(bus.commands("ResizeTerminal").map((c) => c.request.payload)).toEqual([
    {
      terminal_id: terminal,
      process_run_uuid: run,
      lease_id: lease,
      fence: 7,
      rows: 500,
      cols: 1000,
    },
  ]);
  await click("terminals-btn-liberer-le-controle");
  expect(bus.commands("ReleaseTerminal")[0]?.request.aggregate_id).toBe(terminal);
});
async function openObservation() {
  await click("terminals-disclosure-actions-a-reconcilier-p0-en");
  await click("terminals-btn-selectionner");
  edit("terminals-select-item-l1892", "confirmed_success");
  edit("terminals-input-item-l1916", "Contrôle après retour du service");
  return within(screen.getByTestId("reconcile-evidence-picker")).getByRole("combobox");
}
it.each(["exact", "wrong-id", "wrong-action", "missing", "purged"] as const)(
  "C012 / a confirmed observation must match the selected evidence and action (%s)",
  async (mode) => {
    const bus = renderSession({
      inspect: () =>
        q({
          availability: mode === "purged" ? "purged" : "available",
          kind: "observation",
          ...(mode === "missing" ? {} : { evidence_id: mode === "wrong-id" ? uid(8) : piece }),
          action_id: mode === "wrong-action" ? uid(9) : action,
        }),
    });
    const field = await openObservation();
    await userEvent.setup().type(field, piece);
    await waitFor(() => {
      expect(bus.queries("ReadEvidence").length).toBeGreaterThan(0);
    });
    expect(bus.queries("ReadEvidence").at(-1)?.request.payload).toEqual({ evidence_id: piece });
    const submit = screen.getByTestId<HTMLButtonElement>("terminals-btn-enregistrer-le-constat");
    expect(submit.disabled).toBe(mode !== "exact");
    if (mode === "exact") {
      fireEvent.click(submit);
      await waitFor(() => {
        expect(bus.commands("ReconcileAction")).toHaveLength(1);
      });
      expect(bus.commands("ReconcileAction")[0]?.request).toMatchObject({
        aggregate_id: action,
        project_id: project,
        expected_revision: 4,
        payload: {
          observation_evidence_id: piece,
          outcome: "confirmed_success",
          action_id: action,
        },
      });
    }
  },
);
it("C013 / a digest alone cannot be sent as the UUID-typed ReadEvidence.evidence_id", async () => {
  const bus = renderSession();
  const input = await openObservation();
  await userEvent.setup().type(input, "sha256:" + "a".repeat(64));
  const ids = bus.queries("ReadEvidence").map((c) => c.request.payload.evidence_id);
  expect(ids.every((id) => typeof id === "string" && isValidUuid(id))).toBe(true);
  expect(bus.commands("ReconcileAction")).toHaveLength(0);
});

it("Observation pages / reject stale entries, retry a failed page and retain one copy per reference", async () => {
  let attempts = 0;
  const bus = renderSession({
    observations: ({ payload }) => {
      if (!payload.opaque_cursor)
        return q({
          items: [
            {
              payload: { action_id: action, evidence_id: piece, summary: "Réception" },
              occurred_at: "2027-01-01T10:00:00Z",
            },
            { payload: { action_id: uid(9), evidence_id: uid(10), summary: "Autre cible" } },
            { payload: { action_id: action } },
            { evidence_id: piece },
            {},
          ],
          next_cursor: "off:5",
        });
      if (++attempts === 1) throw new Error("Page indisponible");
      return q({
        items: [
          {
            payload: {
              target_action_id: action,
              observation_evidence_id: uid(11),
              kind: "Archive",
            },
          },
          { payload: { action_id: action, evidence_id: piece, summary: "Réception" } },
          { payload: { action_id: action, evidence_id: piece } },
        ],
        next_cursor: null,
      });
    },
  });
  await openObservation();
  const more = "terminals-btn-charger-plus-d-observations";
  await click(more);
  expect(await screen.findByTestId("reconcile-evidence-page-error")).toBeInTheDocument();
  await click(more);
  expect(bus.queries("SearchEvents").map((c) => c.request.payload.opaque_cursor)).toEqual([
    undefined,
    "off:5",
    "off:5",
  ]);
  expect(screen.queryByTestId(more)).toBeNull();
  const options = within(screen.getByTestId("reconcile-evidence-picker")).getByRole("button");
  fireEvent.click(options);
  await screen.findByRole("option", { name: /Archive/ });
  expect(screen.getAllByRole("option", { name: /Réception/ })).toHaveLength(1);
  expect(screen.queryByRole("option", { name: /Autre cible/ })).toBeNull();
});
