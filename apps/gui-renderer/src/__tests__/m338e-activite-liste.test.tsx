// SPDX-License-Identifier: Apache-2.0
// M338 — rendered workflow using synthetic records, callbacks and in-memory transport.
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import type { CommandReceipt, GuiCommandInput } from "../ipc/types";
import { FixtureTransport } from "../test/fixtureTransport";
const id = (n: number) => "88000000-0000-4000-8000-" + String(n).padStart(12, "0");
const project = id(1),
  otherProject = id(2);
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
const pick = async (s: string, re: RegExp) => {
  const user = userEvent.setup();
  await user.click(await key(s + "-toggle"));
  await user.click(await screen.findByRole("option", { name: re }));
};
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

import { useState } from "react";
import { AgentReassignmentForm } from "../components/AgentReassignmentForm";
import { AgentTreePanel } from "../components/AgentTreePanel";
import type { AgentNode } from "../ipc/types";
const a = id(21),
  b = id(22),
  c = id(23);
const agent = (overrides: Partial<AgentNode> = {}): AgentNode => ({
  id: a,
  name: "Leila",
  role: "Rédaction",
  level: "N",
  logicalState: "active",
  invocationState: "idle",
  parentId: null,
  depth: 0,
  hasChildren: false,
  model: "claude-haiku-5-5",
  blockedReason: null,
  ...overrides,
});
const mock = () => ({
  state: { kind: "idle" } as const,
  submit: vi
    .fn<
      (
        operation: string,
        options?: {
          projectId?: string | null;
          aggregateId?: string;
          expectedRevision?: number;
          payload?: Record<string, unknown>;
        },
      ) => Promise<boolean>
    >()
    .mockResolvedValue(false),
  submitReceipt: vi.fn().mockResolvedValue(null),
  retryPreserved: vi.fn().mockResolvedValue(undefined),
  inspectReceipt: vi.fn().mockResolvedValue(undefined),
});
const mission = (i = 6, title = "Corriger", state = "active") => ({
  mission_id: id(i),
  project_id: project,
  title,
  state,
  revision: 7,
});
const nodes = [
  agent({ level: "N+1", hasChildren: true }),
  agent({ id: b, name: "Mira", depth: 1, parentId: a }),
  agent({ id: c, name: "Colin", logicalState: "blocked", blockedReason: "Manque de données" }),
];
function tree() {
  const select = vi.fn<(agent: { id: string }) => void>();
  render(<AgentTreePanel agents={nodes} pool={null} selectedAgentId={b} onSelectAgent={select} />);
  return select;
}
const row = (x: string) => "agent-row-" + x;
const filt = "agent-filter-input";
const more = "agent-reassignment-form-btn-charger-les-missions-suivant";
const choose = "agent-reassignment-form-field-mission-de-destination";
const send = "agent-reassignment-form-btn-reaffecter-au-point-sur";
const open = "agent-reassignment-form-btn-preparer-une-reaffectation";
async function reassign({
  unavailable = false,
  retryMore = false,
  rev = 4,
}: { unavailable?: boolean; retryMore?: boolean; rev?: number | null } = {}) {
  const cmd = mock();
  const bus = new FixtureTransport({
    queries: {
      ListMissions: ({ payload }) => {
        if (unavailable) {
          unavailable = false;
          fail();
        }
        if (payload.opaque_cursor === "m2") {
          if (retryMore) {
            retryMore = false;
            fail();
          }
          return q({
            items: [
              mission(),
              mission(7, "Archiver"),
              { ...mission(8, "Externe"), project_id: otherProject },
            ],
          });
        }
        return q({ items: [mission()], next_cursor: "m2" });
      },
    },
  });
  function Form() {
    const [attempt, refresh] = useState(1);
    return (
      <AgentReassignmentForm
        transport={bus}
        projectId={project}
        agentId={a}
        revision={rev}
        disabled={false}
        command={cmd}
        attempt={attempt}
        refresh={() => {
          refresh((n) => n + 1);
        }}
      />
    );
  }
  render(<Form />);
  expect(bus.queries("ListMissions")).toHaveLength(0);
  await click(open);
  await settle();
  return { cmd, bus };
}
it("LA01 [23,25,26,27] Page suivante, filtrage de projet, dédoublonnage puis affectation avec la bonne révision", async () => {
  const { cmd, bus } = await reassign();
  expect(el(send)).toBeDisabled();
  expect(bus.queries("ListMissions")[0]?.request).toMatchObject({
    project_id: project,
    payload: { page_size: 100 },
  });
  await click(more);
  await waitFor(() => {
    expect(has(more)).toBeNull();
  });
  expect(bus.queries("ListMissions")[1]?.request.payload.opaque_cursor).toBe("m2");
  const user = userEvent.setup();
  await user.click(el(choose + "-toggle"));
  expect(screen.queryByRole("option", { name: /Externe/ })).toBeNull();
  expect(screen.getAllByRole("option", { name: /Corriger/ })).toHaveLength(1);
  await user.click(screen.getByRole("option", { name: /Archiver/ }));
  expect(el(send)).toBeEnabled();
  await click(send);
  expect(cmd.submit).toHaveBeenCalledExactlyOnceWith("RequestAgentReassignment", {
    projectId: project,
    aggregateId: a,
    expectedRevision: 4,
    payload: expect.objectContaining({
      destination_mission_id: id(7),
      drain_policy: "safe_point",
    }) as Record<string, unknown>,
  });
});
it("LA02 [24] Un réessai après échec de la première page rend les missions utilisables", async () => {
  const { bus } = await reassign({ unavailable: true });
  await click("agent-reassignment-form-query-item-l213-retry");
  await pick(choose, /Corriger/);
  expect(bus.queries("ListMissions")).toHaveLength(2);
  expect(el(send)).toBeEnabled();
});
it("LA03 [] Une page en échec garde le choix courant et reprend au même curseur", async () => {
  const { bus } = await reassign({ retryMore: true });
  await pick(choose, /Corriger/);
  await click(more);
  await settle();
  expect(el(send)).toBeEnabled();
  await click(more);
  await waitFor(() => {
    expect(has(more)).toBeNull();
  });
  expect(bus.queries("ListMissions").map((x) => x.request.payload.opaque_cursor)).toEqual([
    undefined,
    "m2",
    "m2",
  ]);
});
it("LA04 [] La destination seule ne suffit pas faute de révision", async () => {
  const { cmd } = await reassign({ rev: null });
  await pick(choose, /Corriger/);
  expect(el(send)).toBeDisabled();
  fireEvent.click(el(send));
  expect(cmd.submit).not.toHaveBeenCalled();
});
it("LA05 [28,29,30] Filtre pendant une composition, effacement inline et depuis le message vide", async () => {
  tree();
  const input = el(filt);
  fireEvent.compositionStart(input);
  fireEvent.change(input, { target: { value: "Colin" } });
  expect(el(row(a))).toBeVisible();
  fireEvent.compositionEnd(input);
  expect(has(row(a))).toBeNull();
  expect(el(row(c))).toBeVisible();
  await click("agent-tree-btn-effacer");
  expect(input).toHaveValue("");
  expect(el(row(b))).toBeVisible();
  type(filt, "introuvable");
  expect(el("agents-filter-empty-state")).toBeVisible();
  await click("agent-tree-btn-effacer-le-filtre");
  expect(has("agents-filter-empty-state")).toBeNull();
  expect(input).toHaveValue("");
  expect(screen.getAllByRole("treeitem")).toHaveLength(3);
});
it("LA06 [31] Sélection directe puis navigation clavier, foyer et bornes incluses", async () => {
  const select = tree();
  await click(row(a));
  expect(select).toHaveBeenLastCalledWith(nodes[0]);
  expect(el(row(b))).toHaveAttribute("tabindex", "0");
  for (const [from, key, to] of [
    [a, "ArrowDown", b],
    [b, "ArrowUp", a],
    [a, "End", c],
    [c, "Home", a],
    [a, " ", a],
    [a, "Enter", a],
  ] as const) {
    fireEvent.keyDown(el(row(from)), { key });
    expect(select.mock.calls.at(-1)?.[0].id).toBe(to);
    await waitFor(() => {
      expect(el(row(to))).toHaveFocus();
    });
  }
  fireEvent.keyDown(el(row(a)), { key: "ArrowUp" });
  expect(select).toHaveBeenCalledTimes(7);
});
it("LA07 [32] Le bouton et les flèches replient seulement les descendants, sans sélectionner", async () => {
  const select = tree();
  const toggle = "agent-tree-btn-deplier-p0";
  await click(toggle);
  expect(has(row(b))).toBeNull();
  expect(el(row(c))).toBeVisible();
  expect(el(row(a))).toHaveAttribute("aria-expanded", "false");
  await click(toggle);
  expect(el(row(b))).toBeVisible();
  fireEvent.keyDown(el(row(a)), { key: "ArrowLeft" });
  expect(has(row(b))).toBeNull();
  fireEvent.keyDown(el(row(a)), { key: "ArrowRight" });
  expect(el(row(b))).toBeVisible();
  expect(select).not.toHaveBeenCalled();
});

it("LA08 [] Le seuil de capacité et le statut du seul agent en attente sont visibles", () => {
  const view = render(
    <AgentTreePanel
      agents={[agent({ logicalState: "waiting_tool" })]}
      pool={{
        activeSlots: 3,
        configuredLimit: 3,
        hardMaxLimit: 5,
        controlReserve: 1,
        queuedCount: 1,
      }}
      selectedAgentId={a}
      onSelectAgent={vi.fn()}
    />,
  );
  expect(el("agent-tree-badge-pool-global-max-reserve")).toHaveClass("badge-danger");
  expect(el("agent-tree-badge-execution")).toHaveClass("badge-attention");
  expect(el("agent-tree-badge-en-attente")).toHaveTextContent("1");
  view.rerender(
    <AgentTreePanel
      agents={[]}
      pool={null}
      errorMessage="Lecture indisponible"
      selectedAgentId={null}
      onSelectAgent={vi.fn()}
    />,
  );
  expect(el("agents-error-state")).toHaveTextContent("Lecture indisponible");
  expect(has(row(a))).toBeNull();
});
it("LA09 [] Une réaffectation déjà traitée verrouille sa seule destination", async () => {
  const bus = new FixtureTransport({
    queries: { ListMissions: q([mission(), mission(7, "Archiver")]) },
  });
  const payload = { destination_mission_id: id(6) };
  const cmd = {
    command_id: id(71),
    project_id: project,
    aggregate_id: a,
    expected_revision: 3,
    payload,
  };
  const command = {
    ...mock(),
    state: {
      kind: "receipt" as const,
      command: cmd,
      operation: "RequestAgentReassignment" as const,
      receipt: ack(cmd),
    },
  };
  render(
    <AgentReassignmentForm
      transport={bus}
      projectId={project}
      agentId={a}
      revision={4}
      disabled={false}
      command={command}
      attempt={0}
      refresh={vi.fn()}
    />,
  );
  await click(open);
  await pick(choose, /Corriger/);
  expect(el(send)).toBeDisabled();
  await pick(choose, /Archiver/);
  expect(el(send)).toBeEnabled();
  await click(send);
  expect(command.submit.mock.calls[0]?.[1]?.payload?.destination_mission_id).toBe(id(7));
});
