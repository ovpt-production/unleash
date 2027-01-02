// SPDX-License-Identifier: Apache-2.0
// Local diagnostic drawer contract only. This does not execute daemon commands.
import { act, fireEvent, render, renderHook, screen, within } from "@testing-library/react";
import { expect, it } from "vitest";
import { PARITY_GROUPS, type ParityGroupDefinition } from "../spaces/registry";
import { ParityOperationDrawer } from "../spaces/shared";
import { FixtureTransport } from "../test/fixtureTransport";
import { RuntimeContext, useRuntimeContext } from "../ipc/runtimeContext";
import type { GuiCommandInput, CommandReceipt } from "../ipc/types";

const project = "71000000-0000-4000-8000-000000000001";
const target = "71000000-0000-4000-8000-000000000002";
const stream = "71000000-0000-4000-8000-000000000003";
const receipt = "71000000-0000-4000-8000-000000000004";
const noSensitiveOperation = (name: string) =>
  !/(?:Secret|Policy|Guard|Account|Susp[end]+Subject|RevokeSubject|ResumeSubject|Backup|PurgeHistory|StopDaemon|Declassification|Approval)/i.test(
    name,
  );
const buttonFor = (name: string) => {
  const button = document.querySelector<HTMLButtonElement>('[data-operation="' + name + '"]');
  if (!button) throw new Error("Missing action for " + name);
  return button;
};
function open(group: ParityGroupDefinition, transport: FixtureTransport, viewer = false) {
  const runtime = renderHook(useRuntimeContext).result.current;
  const show = (projectId: string) => (
    <RuntimeContext.Provider
      value={{
        ...runtime,
        remoteSession: viewer
          ? {
              auth_mode: "oidc",
              authenticated: true,
              actor_label: null,
              csrf_token: null,
              read_only: true,
              remote_mode: true,
              secure_context_required_for_clipboard: false,
              unauthenticated_remote_warning: false,
              capabilities: { secret_write_only: false, remote_oauth: false },
            }
          : null,
      }}
    >
      <ParityOperationDrawer
        spaceId={group.spaceId}
        projectId={projectId}
        defaultAggregateId={target}
        groupFilter={[group.id]}
        transport={transport}
      />
    </RuntimeContext.Provider>
  );
  const h = render(show(project));
  fireEvent.click(screen.getByTestId("shared-disclosure-commandes-avancees"));
  fireEvent.click(screen.getByTestId("parity-expert-mode-toggle"));
  return (projectId: string) => {
    h.rerender(show(projectId));
  };
}
const send = async () => {
  await act(async () => {
    fireEvent.click(screen.getByTestId("shared-btn-connexion-au-flux"));
    await Promise.resolve();
  });
};
const ack = (cmd: GuiCommandInput): CommandReceipt => ({
  command_id: cmd.command_id,
  receipt_id: receipt,
  event_cursor: { stream_id: stream, sequence: 9 },
  aggregate_id: cmd.aggregate_id,
  state: "completed",
  new_revision: cmd.expected_revision + 1,
  operation_id: null,
  accepted_at: "2027-01-01T10:00:00Z",
});
const raw = (object: unknown) => {
  fireEvent.change(screen.getByTestId("shared-input-item-l3337"), {
    target: { value: JSON.stringify(object) },
  });
};
for (const group of PARITY_GROUPS) {
  const available = group.operations.filter((op) => noSensitiveOperation(op.operation));
  if (available.length === 0) continue;
  it("Drawer reader " + group.id + " / only reads and subscriptions can be selected", () => {
    const transport = new FixtureTransport();
    open(group, transport, true);
    const area = screen.getByTestId("parity-raw-catalog");
    for (const op of available) {
      const button = buttonFor(op.operation);
      expect(area).toContainElement(button);
      expect(button.disabled).toBe(op.kind === "command");
    }
    expect(transport.calls).toHaveLength(0);
  });
  for (const op of available)
    it(
      "Drawer " + group.id + " " + op.operation + " / exact target and observable response",
      async () => {
        const marker = "sample-" + op.operation;
        const transport = new FixtureTransport({
          queries: { [op.operation]: { request_id: receipt, result: marker } },
          commands: { [op.operation]: ack },
          stream: { cursor: { stream_id: stream, sequence: 7 } },
        });
        open(group, transport);
        const chosen = buttonFor(op.operation);
        expect(chosen).toHaveAttribute("data-tauri-command", op.tauriCommand);
        fireEvent.click(chosen);
        if (op.kind !== "stream") raw({ marker });
        if (op.kind === "command") {
          fireEvent.change(screen.getByTestId("shared-input-item-l3291"), {
            target: { value: target },
          });
          fireEvent.change(screen.getByTestId("shared-input-item-l3312"), {
            target: { value: "5" },
          });
          const confirm = screen.queryByTestId("shared-toggle-item-l3372");
          if (confirm) {
            expect(screen.getByTestId("shared-btn-connexion-au-flux")).toBeDisabled();
            fireEvent.click(confirm);
          }
        }
        await send();
        if (op.kind === "command") {
          const commands = transport.commands(op.operation);
          expect(commands).toHaveLength(1);
          expect(commands[0]?.request).toMatchObject({
            aggregate_id: target,
            project_id: project,
            expected_revision: 5,
            payload: { marker },
          });
          const response = screen.getByTestId("shared-alert-item-l2223");
          expect(response).toHaveTextContent(receipt);
          expect(response).toHaveTextContent("rev=6");
          expect(response).toHaveTextContent(op.operation + " · completed");
        } else if (op.kind === "query") {
          const queries = transport.queries(op.operation);
          expect(queries).toHaveLength(1);
          expect(queries[0]?.request).toEqual({ project_id: project, payload: { marker } });
          expect(screen.getByTestId("shared-alert-resultat-p0")).toHaveTextContent(marker);
        } else {
          expect(transport.subscriptions()[0]?.request).toMatchObject({
            project_id: project,
            aggregate_id: target,
          });
          const bar = screen.getByTestId("parity-active-stream-bar");
          expect(within(bar).getByTestId("parity-stream-cursor-badge")).toHaveTextContent("7");
          fireEvent.click(within(bar).getByTestId("shared-btn-arreter-l-abonnement"));
          expect(screen.queryByTestId("parity-active-stream-bar")).toBeNull();
        }
        fireEvent.click(screen.getByTestId("shared-btn-fermer-editeur"));
        expect(screen.queryByTestId("shared-btn-connexion-au-flux")).toBeNull();
      },
    );
}
function groupFor(id: string) {
  const group = PARITY_GROUPS.find((item) => item.id === id);
  if (!group) throw new Error(id);
  return group;
}
it("C001 / a failed second lookup must not present the first target as its result", async () => {
  const bus = new FixtureTransport({
    queries: {
      GetRun: (input) => {
        if (input.payload.run_id === target)
          return { request_id: receipt, result: "Premier dossier" };
        throw new Error("Deuxième dossier introuvable");
      },
    },
  });
  open(groupFor("PAR-WORKFLOWS-05"), bus);
  fireEvent.click(buttonFor("GetRun"));
  raw({ run_id: target });
  await send();
  expect(screen.getByTestId("shared-alert-resultat-p0")).toHaveTextContent("Premier dossier");
  raw({ run_id: stream });
  await send();
  expect(screen.getByTestId("shared-alert-item-l3424")).toHaveTextContent("Deuxième dossier");
  expect(screen.queryByTestId("shared-alert-resultat-p0")?.textContent ?? "").not.toContain(
    "Premier dossier",
  );
});
it("C002 / the active subscription badge is withdrawn after a permanent disconnect", async () => {
  const bus = new FixtureTransport({ stream: { cursor: { stream_id: stream, sequence: 7 } } });
  open(groupFor("PAR-ACTIVITY-02"), bus);
  fireEvent.click(buttonFor("SubscribeEvents"));
  await send();
  expect(screen.getByTestId("parity-active-stream-bar")).toBeInTheDocument();
  act(() => {
    bus.cutStream("Fin du flux");
  });
  expect(screen.queryByTestId("parity-active-stream-bar")).toBeNull();
});
it("C003 / an untouched project selection follows a change of active project", async () => {
  const bus = new FixtureTransport({
    queries: { ListProcesses: { request_id: receipt, result: "Liste" } },
  });
  const change = open(groupFor("PAR-ACTIVITY-03"), bus);
  fireEvent.click(buttonFor("ListProcesses"));
  change(stream);
  await send();
  expect(bus.queries("ListProcesses").map((c) => c.request.project_id)).toEqual([stream]);
});
