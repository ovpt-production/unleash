// SPDX-License-Identifier: Apache-2.0
import { act, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { WorkflowRunViewer } from "../components/WorkflowRunPanel";
import { useWorkflowCommand } from "../components/workflows/useWorkflowCommand";
import { executeRunControlWithRetry } from "../spaces/shared";
import { FixtureTransport } from "../test/fixtureTransport";
import type { CommandReceipt, GuiCommandInput } from "../ipc/types";
import { RuntimeContext, useRuntimeContext } from "../ipc/runtimeContext";

const id = (n: number) => "b0000000-0000-4000-8000-" + String(n).padStart(12, "0");
const project = id(1),
  runA = id(11),
  runB = id(12);
const query = (result: unknown) => ({ request_id: id(90), watermark: null, result });
const row = (run_id: string, state = "prepared", revision = 1) => ({
  run_id,
  state,
  revision,
  project_id: project,
  mission_id: id(4),
  workflow_version_id: "codex-m338@2",
  purpose: "operational",
  definition_hash: "sha256:" + "a".repeat(64),
  effective_bundle_hash: "sha256:" + "b".repeat(64),
  plan: { workflow_version_id: "codex-m338@2" },
});
const receipt = (input: GuiCommandInput, aggregate_id = input.aggregate_id): CommandReceipt => ({
  command_id: input.command_id,
  aggregate_id,
  receipt_id: id(5),
  new_revision: input.expected_revision + 1,
  accepted_at: "2027-01-01T10:00:00Z",
  event_cursor: { stream_id: id(7), sequence: 5 },
  operation_id: null,
  state: "completed",
});
afterEach(() => {
  vi.restoreAllMocks();
});

it.each([runA, runB])(
  "B007 / retry after backoff stays scoped to selected run %s",
  async (target) => {
    const bus = new FixtureTransport({
      queries: {
        GetRun: ({ payload }) => query(row(String(payload.run_id))),
        GetWorkflowVersion: query({}),
      },
      commands: {
        StartRun: () => {
          throw Object.assign(new Error("ResourceBusy"), {
            code: "ResourceBusy",
            retry_class: "after_backoff",
          });
        },
      },
    });
    const view = (runId: string) => (
      <WorkflowRunViewer projectId={project} runId={runId} transport={bus} />
    );
    const h = render(view(runA));
    const start = await screen.findByTestId("workflow-run-btn-item-l1027");
    fireEvent.click(start);
    await screen.findByRole("button", { name: "Reprendre le démarrage" });
    if (target !== runA) {
      h.rerender(view(target));
      await waitFor(() => {
        expect(bus.queries("GetRun").at(-1)?.request.payload.run_id).toBe(target);
      });
      await waitFor(() => {
        expect(screen.getByTestId("workflow-run-state")).toHaveTextContent("Préparé");
      });
    }
    fireEvent.click(screen.getByTestId("workflow-run-btn-item-l1027"));
    await waitFor(() => {
      expect(bus.commands("StartRun")).toHaveLength(2);
    });
    const [first, second] = bus.commands("StartRun").map((c) => c.request);
    expect(second?.aggregate_id).toBe(target);
    if (target === runA) expect(second).toEqual(first);
    else expect(second?.command_id).not.toBe(first?.command_id);
  },
);

it.each(["matching", "wrong-target", "historical"] as const)(
  "B008 / post-disconnect command receipt must match aggregate and history (%s)",
  async (mode) => {
    let sent: GuiCommandInput | undefined;
    const bus = new FixtureTransport({
      queries: {
        GetCommandReceipt: () =>
          query({
            authority_generation: id(4),
            lineage_status: mode === "historical" ? "historical" : "current",
            provenance_ref: null,
            receipt: receipt(required(sent), mode === "wrong-target" ? runB : runA),
          }),
      },
      commands: {
        PauseRun: (input) => {
          sent = input;
          throw Object.assign(new Error("OutcomeUnknown"), {
            code: "OutcomeUnknown",
            retry_class: "after_reconciliation",
          });
        },
      },
    });
    const onSuccess = vi.fn();
    const h = renderHook(() => useWorkflowCommand(project, bus, onSuccess));
    await act(async () => {
      await h.result.current.submit("PauseRun", {
        projectId: project,
        aggregateId: runA,
        expectedRevision: 4,
      });
    });
    expect(h.result.current.state.kind).toBe("outcome_unknown");
    await act(async () => {
      await h.result.current.inspectReceipt();
    });
    expect(bus.commands("PauseRun")).toHaveLength(1);
    expect(bus.queries("GetCommandReceipt")[0]?.request.payload.command_id).toBe(sent?.command_id);
    expect(onSuccess).toHaveBeenCalledTimes(mode === "matching" ? 1 : 0);
    expect(h.result.current.state.kind).toBe(mode === "matching" ? "receipt" : "outcome_unknown");
  },
);

it.each(["fresh", "unavailable", "finished"] as const)(
  "B009 / after a 409 recheck the run before retrying PauseRun (%s)",
  async (mode) => {
    let reads = 0,
      commands = 0;
    const bus = new FixtureTransport({
      queries: {
        GetRun: () => {
          if (++reads === 1) return query(row(runA, "running", 4));
          if (mode === "unavailable")
            throw Object.assign(new Error("InternalFailure"), {
              code: "InternalFailure",
              retry_class: "after_backoff",
            });
          return query(row(runA, mode === "finished" ? "succeeded" : "running", 8));
        },
      },
      commands: {
        PauseRun: (input) => {
          if (++commands === 1)
            throw Object.assign(new Error("RevisionConflict"), {
              code: "RevisionConflict",
              retry_class: "after_refresh",
            });
          if (mode !== "fresh")
            throw Object.assign(new Error("InvalidArgument"), {
              code: "InvalidArgument",
              retry_class: "never",
            });
          return receipt(input);
        },
      },
    });
    const ok = vi.fn();
    await executeRunControlWithRetry(bus, {
      op: "PauseRun",
      projectId: project,
      runId: runA,
      initialRevision: 4,
      reason: "test",
      setFeedback: vi.fn(),
      onSuccess: ok,
    });
    expect(reads).toBe(2);
    expect(bus.commands("PauseRun").map((c) => c.request.expected_revision)).toEqual(
      mode === "fresh" ? [4, 8] : [4],
    );
    expect(ok).toHaveBeenCalledTimes(mode === "fresh" ? 1 : 0);
  },
);

it.each(["valid", "missing-command", "wrong-target", "historical"] as const)(
  "B010 / the run inspector only unlocks an exact current receipt (%s)",
  async (mode) => {
    let sent: GuiCommandInput | undefined;
    const bus = new FixtureTransport({
      queries: {
        GetRun: query(row(runA)),
        GetWorkflowVersion: query({}),
        GetCommandReceipt: () =>
          query({
            authority_generation: id(9),
            lineage_status: mode === "historical" ? "historical" : "current",
            provenance_ref: null,
            receipt: {
              ...receipt(required(sent), mode === "wrong-target" ? runB : runA),
              ...(mode === "missing-command" ? { command_id: undefined } : {}),
            },
          }),
      },
      commands: {
        StartRun: (input) => {
          sent = input;
          throw Object.assign(new Error("OutcomeUnknown"), {
            code: "OutcomeUnknown",
            retry_class: "after_reconciliation",
          });
        },
      },
    });
    render(<WorkflowRunViewer projectId={project} runId={runA} transport={bus} />);
    fireEvent.click(await screen.findByTestId("workflow-run-btn-item-l1027"));
    fireEvent.click(await screen.findByTestId("shared-btn-reessayer-l-inspection-du-re"));
    const lock = () =>
      Boolean(screen.queryByTestId("workflow-run-btn-reactualiser-et-deverrouille"));
    await waitFor(() => {
      expect(lock() || !!screen.queryByTestId("workflow-run-receipt-inconclusive")).toBe(true);
    });
    expect(bus.commands("StartRun")).toHaveLength(1);
    expect(lock()).toBe(mode === "valid");
  },
);

it("control / a read-only viewer cannot start an execution", async () => {
  const bus = new FixtureTransport({
    queries: { GetRun: query(row(runA)), GetWorkflowVersion: query({}) },
  });
  const runtime = renderHook(useRuntimeContext).result.current;
  render(
    <RuntimeContext.Provider
      value={{
        ...runtime,
        remoteSession: {
          auth_mode: "oidc",
          authenticated: true,
          actor_label: null,
          csrf_token: null,
          read_only: true,
          remote_mode: true,
          secure_context_required_for_clipboard: false,
          unauthenticated_remote_warning: false,
          capabilities: { secret_write_only: false, remote_oauth: false },
        },
      }}
    >
      <WorkflowRunViewer projectId={project} runId={runA} transport={bus} />
    </RuntimeContext.Provider>,
  );
  const start = await screen.findByTestId("workflow-run-btn-item-l1027");
  expect(start).toBeDisabled();
  fireEvent.click(start);
  expect(bus.commands("StartRun")).toHaveLength(0);
});

function required<T>(value: T | null | undefined): T {
  if (value == null) throw new Error("Missing required test fixture value");
  return value;
}
