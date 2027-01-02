// SPDX-License-Identifier: Apache-2.0
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";
import { WorkflowRunCreateForm } from "../components/WorkflowRunCreateForm";
import { WorkflowRunViewer } from "../components/WorkflowRunPanel";
import { FixtureTransport } from "../test/fixtureTransport";
import type { GuiCommandInput, CommandReceipt } from "../ipc/types";

const project = "91000000-0000-4000-8000-000000000001";
const mission = "91000000-0000-4000-8000-000000000002";
const version = "91000000-0000-4000-8000-000000000003";
const digest = "sha256:" + "a".repeat(64),
  scope = "sha256:" + "b".repeat(64);
const q = (result: unknown) => ({ result, request_id: version, watermark: null });
const ack = (cmd: GuiCommandInput): CommandReceipt => ({
  command_id: cmd.command_id,
  receipt_id: cmd.command_id,
  aggregate_id: cmd.aggregate_id,
  state: "completed",
  new_revision: cmd.expected_revision + 1,
  operation_id: null,
  event_cursor: { stream_id: project, sequence: cmd.expected_revision + 1 },
  accepted_at: "2027-01-01T10:00:00Z",
});

it.each([false, true])(
  "control / create, inspect, start, pause, resume, stop, reopen (lost create reply=%s)",
  async (lost) => {
    const user = userEvent.setup();
    let run = "",
      revision = 0,
      state = "";
    const events: string[] = [];
    const transition = (operation: string, next: string) => (cmd: GuiCommandInput) => {
      expect(cmd.aggregate_id).toBe(run);
      expect(cmd.project_id).toBe(project);
      expect(cmd.expected_revision).toBe(revision);
      events.push(operation);
      state = next;
      revision++;
      return ack(cmd);
    };
    const bus = new FixtureTransport({
      queries: {
        ListWorkflows: q({
          items: [
            {
              workflow_id: "revue.simple",
              workflow_version_id: version,
              version: 2,
              digest,
              status: "published",
            },
          ],
        }),
        ListMissions: q({
          items: [
            {
              mission_id: mission,
              title: "Contrôle",
              project_id: project,
              owner_kind: "user",
              state: "active",
              revision: 2,
            },
          ],
        }),
        SearchEvents: q({
          items: [
            {
              event_type: "MissionAssigned",
              aggregate_id: mission,
              aggregate_revision: 2,
              project_id: project,
              payload: { scope_ref: scope },
            },
          ],
        }),
        GetWorkflowVersion: q({}),
        GetRun: ({ payload }) => {
          expect(payload.run_id).toBe(run);
          return q({
            project_id: project,
            run_id: run,
            mission_id: mission,
            workflow_version_id: version,
            definition_hash: digest,
            effective_bundle_hash: digest,
            purpose: "operational",
            state,
            revision,
            plan: { mission_id: mission, mission_revision: 2, scope_manifest_hash: scope },
          });
        },
      },
      commands: {
        CreateRun: (cmd) => {
          run = cmd.aggregate_id;
          const reply = transition("create", "prepared")(cmd);
          if (lost)
            throw Object.assign(new Error("Missing acknowledgement"), {
              code: "OutcomeUnknown",
              retry_class: "after_reconciliation",
            });
          return reply;
        },
        StartRun: transition("start", "running"),
        PauseRun: transition("pause", "paused"),
        ResumeRun: transition("resume", "running"),
        CancelRun: transition("cancel", "cancelled"),
      },
    });
    const selected = vi.fn();
    const creation = render(
      <WorkflowRunCreateForm
        projectId={project}
        transport={bus}
        onConsult={selected}
        onConfirmed={vi.fn()}
      />,
    );
    await user.click(
      screen.getByTestId("workflow-run-create-form-disclosure-preparer-une-execution"),
    );
    await screen.findByText("Périmètre de la mission repris");
    await user.click(screen.getByRole("button", { name: "Préparer l’exécution" }));
    await user.click(
      await screen.findByTestId("workflow-run-create-form-btn-consulter-l-execution-creee"),
    );
    expect(selected).toHaveBeenCalledWith(run);
    expect(events).toEqual(["create"]);
    creation.unmount();
    const view = () =>
      render(<WorkflowRunViewer projectId={project} runId={run} transport={bus} />);
    const h = view();
    const clickTwice = async (name: string) => {
      const button = await screen.findByTestId(name);
      await act(async () => {
        fireEvent.click(button);
        fireEvent.click(button);
        await Promise.resolve();
      });
    };
    await clickTwice("workflow-run-btn-item-l1027");
    await clickTwice("workflow-run-btn-mettre-en-pause");
    await clickTwice("workflow-run-btn-reprendre-l-execution");
    await user.click(await screen.findByTestId("workflow-run-btn-annuler-l-execution"));
    await user.click(await screen.findByTestId("workflow-run-cancel-confirm-confirm"));
    await waitFor(() => {
      expect(screen.getByTestId("workflow-run-state")).toHaveTextContent(/Annulé/);
    });
    expect(events).toEqual(["create", "start", "pause", "resume", "cancel"]);
    h.unmount();
    view();
    expect(await screen.findByTestId("workflow-run-state")).toHaveTextContent(/Annulé/);
    const receipts = bus.calls
      .filter((c) => c.method === "submitCommand")
      .map((c) => c.request.command_id);
    expect(new Set(receipts).size).toBe(5);
  },
);
