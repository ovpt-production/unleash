// SPDX-License-Identifier: Apache-2.0
// M338 — rendered workflow using synthetic records, callbacks and in-memory transport.
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { FixtureTransport } from "../test/fixtureTransport";
const id = (n: number) => "88000000-0000-4000-8000-" + String(n).padStart(12, "0");
const project = id(1);
const q = (result: unknown) => ({ result, request_id: id(90), watermark: null });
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
  submit: vi.fn().mockResolvedValue(undefined),
  submitReceipt: vi.fn().mockResolvedValue(null),
  retryPreserved: vi.fn().mockResolvedValue(undefined),
  inspectReceipt: vi.fn().mockResolvedValue(undefined),
});

import { useState } from "react";
import { HierarchyDiagram } from "../components/HierarchyDiagram";
import { HierarchyInspector } from "../components/HierarchyInspector";
import type { TimelineEventItem } from "../ipc/types";
const evt = (n = 1, who = id(21)): TimelineEventItem => ({
  severity: n % 2 ? "attention" : "info",
  summary: "Action numéro " + String(n),
  envelope: {
    event_id: id(1000 + n),
    stream_id: id(900),
    sequence: n,
    event_type: "RunCreated",
    schema_version: 1,
    occurred_at: "2027-01-01T10:01:00Z",
    recorded_at: "2027-01-01T10:01:00Z",
    project_id: project,
    aggregate_id: who,
    aggregate_revision: 1,
    actor_ref: "operator",
    correlation_id: project,
    command_id: project,
    causation: { kind: "command", id: project },
    payload_hash: "sha256:" + "a".repeat(64),
    payload: { agent_id: who, mission_id: id(6) },
    sensitivity: "project",
  },
});

const ha = (node: AgentNode) => ({
  node,
  name: node.name,
  projectId: project,
  revision: 3,
  roleVersionId: null,
  governance: null,
  globalGovernance: null,
});
const leaf = ha(agent({ parentId: b, depth: 1 }));
const lead = ha(agent({ id: b, name: "Mira", hasChildren: true, level: "N+1" }));
const mrow = (state = "paused") => ({
  id: id(6),
  projectId: project,
  title: "Vérifier",
  state,
  revision: 8,
  leaderAgentId: b,
  ownerAgentId: a,
});
const P = "hierarchy-inspector-btn-";
const diag = "hierarchy-interrupt-confirm";
function diagram() {
  const onSelect = vi.fn(),
    onCreateAgent = vi.fn();
  render(
    <HierarchyDiagram
      agents={[lead, leaf]}
      selected={{ kind: "agent", id: a }}
      highlightedIds={[b]}
      events={[evt()]}
      invocations={[]}
      mission={mrow()}
      onSelect={onSelect}
      onCreateAgent={onCreateAgent}
    />,
  );
  return { onSelect, onCreateAgent };
}
async function inspect({
  fallback = false,
  err = "",
  missionState = "paused",
  stale = false,
  otherTerminal = false,
}: {
  fallback?: boolean;
  err?: string;
  missionState?: string;
  stale?: boolean;
  otherTerminal?: boolean;
} = {}) {
  const cmd = mock(),
    close = vi.fn(),
    run = vi.fn(),
    terminal = vi.fn(),
    activity = vi.fn(),
    decision = vi.fn(),
    event = vi.fn(),
    recent = evt();
  const inv = (n: number, state: string, rev = 5) => ({
    invocation_id: id(n),
    run_id: id(n + 10),
    agent_id: a,
    state,
    revision: rev,
  });
  const term = (n: number) => ({
    terminal_id: id(n),
    mission_id: id(6),
    owner_agent_id: otherTerminal ? c : a,
    purpose_key: "Atelier " + String(n),
    state: "ready",
  });
  let complete = false;
  function reply(key: string) {
    if (err === key) {
      err = "";
      fail();
    }
  }
  const bus = new FixtureTransport({
    queries: {
      GetAgent: q({ agent_id: a, project_id: project, revision: 2 }),
      ListInvocations: ({ payload }) => {
        reply(payload.opaque_cursor ? "exec2" : "exec");
        return payload.opaque_cursor
          ? q({ items: [inv(41, "running"), inv(42, "completed")] })
          : q({
              items: [complete ? inv(41, "completed", 6) : inv(41, "running")],
              next_cursor: "suite-exec",
            });
      },
      DiscoverTerminals: ({ payload }) => {
        reply(payload.opaque_cursor ? "term2" : "term");
        return payload.opaque_cursor
          ? q({ items: [term(31), term(32)] })
          : q({ items: [term(31)], next_cursor: "suite-term" });
      },
    },
  });
  function View({ tick }: { tick: number }) {
    const [attempt, set] = useState(0);
    return (
      <HierarchyInspector
        key={a}
        transport={bus}
        agent={leaf}
        parent={lead}
        event={null}
        recentEvents={[recent]}
        mission={mrow(missionState)}
        attempt={tick + attempt}
        demo={false}
        rolePolicyReader={null}
        command={cmd}
        freshAgents={!stale}
        feedback={null}
        focusOnOpen
        onClose={close}
        onRefresh={() => {
          set((x) => x + 1);
        }}
        onOpenActivity={activity}
        onOpenTerminal={fallback ? undefined : terminal}
        onOpenRun={run}
        onOpenDecision={decision}
        onSelectEvent={event}
      />
    );
  }
  const view = render(<View tick={0} />);
  await settle();
  return {
    bus,
    cmd,
    close,
    run,
    terminal,
    activity,
    decision,
    event,
    recent,
    finish: async () => {
      complete = true;
      view.rerender(<View tick={3} />);
      await settle();
    },
  };
}
it("HI01 [40] Le graphe suit les flèches et active la carte au clavier ou au clic", async () => {
  const { onSelect } = diagram();
  const [header, person] = screen.getAllByTestId(
    "hierarchy-diagram-btn-modele-aucun-evenement-recen",
  );
  fireEvent.click(must(header));
  expect(onSelect).toHaveBeenLastCalledWith({ kind: "agent", id: b });
  for (const [from, k, to] of [
    [header, "ArrowDown", person],
    [person, "Home", header],
    [header, "End", person],
    [person, "ArrowLeft", header],
    [header, "ArrowRight", person],
  ] as const) {
    fireEvent.keyDown(must(from), { key: k });
    expect(to).toHaveFocus();
  }
  await userEvent.setup().keyboard("{Enter}");
  expect(onSelect).toHaveBeenLastCalledWith({ kind: "agent", id: a });
});
it("HI02 [41,42] Inspection du lien enfant-parent et création au niveau vacant N+2", async () => {
  const { onSelect, onCreateAgent } = diagram();
  await click("hierarchy-diagram-btn-evenements-recents-qui-conce");
  expect(onSelect).toHaveBeenCalledWith({ kind: "link", id: a, parentId: b });
  await click("hierarchy-diagram-btn-ajouter-un-agent");
  expect(onCreateAgent).toHaveBeenCalledWith("N+2");
});
it("HI03 [43,54,56] Le focus, la fermeture, les événements et les décisions sont routés vers leurs callbacks", async () => {
  const { event, recent, decision, close } = await inspect();
  expect(el(P + "fermer-le-detail")).toHaveFocus();
  await click(P + "item-l773");
  expect(event).toHaveBeenCalledWith(recent);
  await click(P + "examiner-les-decisions");
  expect(decision).toHaveBeenCalledOnce();
  await click(P + "fermer-le-detail");
  expect(close).toHaveBeenCalledOnce();
  fireEvent.keyDown(el("hierarchy-inspector"), { key: "Escape" });
  expect(close).toHaveBeenCalledTimes(2);
});
it("HI04 [44,45,47,48] Les exécutions reprennent après erreur, s’ouvrent par run distinct et donnent accès à l’historique", async () => {
  const { bus, run, activity } = await inspect({ err: "exec" });
  await click("hierarchy-inspector-query-item-l560-retry");
  await click(P + "ouvrir-le-run-lie");
  expect(run).toHaveBeenCalledWith(id(51));
  await click(P + "voir-l-historique-complet");
  expect(activity).toHaveBeenCalledOnce();
  await click(P + "chargement-des-executions");
  await settle();
  const links = screen.getAllByTestId(P + "ouvrir-le-run-lie");
  expect(links).toHaveLength(2);
  fireEvent.click(must(links[1]));
  expect(run).toHaveBeenLastCalledWith(id(52));
  expect(bus.queries("ListInvocations").map((x) => x.request.payload.opaque_cursor)).toEqual([
    undefined,
    undefined,
    "suite-exec",
  ]);
  expect(screen.getAllByTestId(P + "interrompre")).toHaveLength(1);
});
it("HI05 [46,49] Interruption après annulation puis nouvelle confirmation sur une exécution active", async () => {
  const { cmd } = await inspect();
  await click(P + "interrompre");
  expect(el(diag)).toHaveTextContent("Leila");
  const user = userEvent.setup();
  await user.click(within(el(diag)).getByRole("button", { name: "Annuler" }));
  expect(cmd.submit).not.toHaveBeenCalled();
  expect(has(diag)).toBeNull();
  await click(P + "interrompre");
  await user.click(within(el(diag)).getByRole("button", { name: /Confirmer/ }));
  expect(has(diag)).toBeNull();
  expect(cmd.submit).toHaveBeenCalledExactlyOnceWith(
    "RequestInterruption",
    expect.objectContaining({
      projectId: project,
      aggregateId: id(41),
      expectedRevision: 5,
      payload: expect.objectContaining({ target_kind: "invocation" }) as Record<string, unknown>,
    }),
  );
});
it("HI06 [50,51,52] Réessai des terminaux puis ouverture de chaque cible, une seule fois après dédoublonnage", async () => {
  const { bus, terminal } = await inspect({ err: "term" });
  await click("hierarchy-inspector-query-item-l696-retry");
  await click(P + "ouvrir-ce-terminal");
  expect(terminal).toHaveBeenCalledWith(id(31));
  await click(P + "charger-plus-de-terminaux");
  await settle();
  const links = screen.getAllByTestId(P + "ouvrir-ce-terminal");
  expect(links).toHaveLength(2);
  fireEvent.click(must(links[1]));
  expect(terminal).toHaveBeenLastCalledWith(id(32));
  expect(bus.queries("DiscoverTerminals").map((x) => x.request.payload.opaque_cursor)).toEqual([
    undefined,
    undefined,
    "suite-term",
  ]);
});
it("HI07 [53] Le lien générique route vers le journal quand le routage individuel est absent", async () => {
  const { activity, terminal } = await inspect({ fallback: true });
  await click(P + "ouvrir-les-terminaux");
  expect(activity).toHaveBeenCalledOnce();
  expect(terminal).not.toHaveBeenCalled();
});
it("HI08 [55] Une mission suspendue reprend à la bonne révision", async () => {
  const { cmd } = await inspect();
  await click(P + "reprendre-la-mission");
  expect(cmd.submit).toHaveBeenCalledExactlyOnceWith(
    "ResumeMission",
    expect.objectContaining({ aggregateId: id(6), projectId: project, expectedRevision: 8 }),
  );
});
it("HI09 [] Une mission active propose sa mise en pause", async () => {
  const { cmd } = await inspect({ missionState: "active" });
  await click(P + "reprendre-la-mission");
  expect(cmd.submit).toHaveBeenCalledWith(
    "PauseMission",
    expect.objectContaining({ aggregateId: id(6), expectedRevision: 8 }),
  );
});
it("HI10 [] L’échec de la seconde page des terminaux laisse réessayer sans perdre la première", async () => {
  await inspect({ err: "term2" });
  const btn = P + "charger-plus-de-terminaux";
  await click(btn);
  expect(await key("hierarchy-inspector-alert-item-l752")).toBeVisible();
  expect(el(P + "ouvrir-ce-terminal")).toBeEnabled();
  await click(btn);
  await settle();
  expect(has("hierarchy-inspector-alert-item-l752")).toBeNull();
  expect(screen.getAllByTestId(P + "ouvrir-ce-terminal")).toHaveLength(2);
});
it("HI11 [] La page suivante des exécutions peut être rejouée sans duplication après erreur", async () => {
  await inspect({ err: "exec2" });
  const btn = P + "chargement-des-executions";
  await click(btn);
  expect(await key("hierarchy-inspector-alert-item-l642")).toBeVisible();
  await click(btn);
  await settle();
  expect(has("hierarchy-inspector-alert-item-l642")).toBeNull();
  expect(screen.getAllByTestId(P + "ouvrir-le-run-lie")).toHaveLength(2);
});
it("HI12 [] Aucun arrêt obsolète après confirmation si la même exécution vient de se terminer", async () => {
  const { cmd, finish, bus } = await inspect();
  await click(P + "interrompre");
  expect(el(diag)).toBeVisible();
  await finish();
  expect(bus.queries("ListInvocations")).toHaveLength(2);
  expect(has(P + "interrompre")).toBeNull();
  if (has(diag))
    await userEvent.setup().click(within(el(diag)).getByRole("button", { name: /Confirmer/ }));
  expect(cmd.submit).not.toHaveBeenCalled();
});
it("HI13 [] Les états terminés et les données périmées interdisent les actions correspondantes", async () => {
  const { cmd } = await inspect({ stale: true, missionState: "completed" });
  expect(has(P + "reprendre-la-mission")).toBeNull();
  expect(el(P + "interrompre")).toBeDisabled();
  fireEvent.click(el(P + "interrompre"));
  expect(has(diag)).toBeNull();
  expect(cmd.submit).not.toHaveBeenCalled();
});

import { cleanup } from "@testing-library/react";

const must = <T,>(v: T | null | undefined): T => {
  if (v == null) throw new Error("Expected value");
  return v;
};
it("HI14 [] Les flèches du graphe restent entre les cartes dans les colonnes simulées et disparaissent sur mobile", () => {
  let narrow = false;
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
    this: HTMLElement,
  ) {
    const col = this.classList.contains("hierarchy-tier-column");
    const position = col
      ? Array.from(must(this.parentElement).querySelectorAll(".hierarchy-tier-column")).indexOf(
          this,
        )
      : this.dataset.agentId === a
        ? 2
        : 1;
    return new DOMRect(narrow ? 0 : position * 300, narrow ? position * 90 : 0, 240, 70);
  });
  const draw = () => (
    <HierarchyDiagram
      agents={[lead, leaf]}
      selected={{ kind: "agent", id: a }}
      highlightedIds={[]}
      onSelect={vi.fn()}
      events={[evt(1), evt(2)]}
    />
  );
  const view = render(draw());
  expect(el("agent-hierarchy-graph")).toHaveAttribute("data-stacked", "false");
  const segment = must(el("agent-hierarchy-graph").querySelector("path.hierarchy-link-line"));
  expect(segment).toHaveAttribute("data-highlighted", "true");
  expect(segment.getAttribute("d")).toContain("M 240 35");
  narrow = true;
  view.rerender(draw());
  expect(el("agent-hierarchy-graph")).toHaveAttribute("data-stacked", "true");
  expect(el("agent-hierarchy-graph").querySelector(".hierarchy-connections")).toBeNull();
  expect(screen.getAllByTestId("hierarchy-diagram-btn-modele-aucun-evenement-recen")).toHaveLength(
    2,
  );
});
it("HI15 [] Après un rafraîchissement, les retours des anciennes pages ne recréent ni erreur ni action", async () => {
  for (const oldError of [false, true]) {
    let old = true;
    const result = (next: boolean, items: unknown[]) => {
      if (next && oldError) fail();
      return q({ items: old || next ? items : [], next_cursor: old && !next ? "suite" : null });
    };
    const bus = new FixtureTransport({
      queries: {
        GetAgent: q({ agent_id: a, project_id: project, revision: 5 }),
        ListInvocations: ({ payload }) =>
          result(!!payload.opaque_cursor, [
            { invocation_id: id(61), agent_id: a, state: "running", revision: 7 },
          ]),
        DiscoverTerminals: ({ payload }) =>
          result(!!payload.opaque_cursor, [{ terminal_id: id(64), mission_id: id(6) }]),
      },
    });
    const view = (n: number) => (
      <HierarchyInspector
        transport={bus}
        agent={leaf}
        parent={null}
        event={null}
        recentEvents={[]}
        mission={mrow()}
        attempt={n}
        demo={false}
        rolePolicyReader={null}
        command={mock()}
        freshAgents
        feedback={null}
        onClose={vi.fn()}
        onRefresh={vi.fn()}
        onOpenActivity={vi.fn()}
        onOpenTerminal={vi.fn()}
        onOpenRun={vi.fn()}
        onOpenDecision={undefined}
        onSelectEvent={vi.fn()}
      />
    );
    const current = render(view(0));
    await settle();
    bus.hold("ListInvocations");
    bus.hold("DiscoverTerminals");
    await click(P + "chargement-des-executions");
    await click(P + "charger-plus-de-terminaux");
    old = false;
    current.rerender(view(1));
    await act(() => bus.release("ListInvocations"));
    await act(() => bus.release("DiscoverTerminals"));
    expect(has(P + "interrompre")).toBeNull();
    expect(has(P + "ouvrir-ce-terminal")).toBeNull();
    expect(has("hierarchy-inspector-alert-item-l642")).toBeNull();
    expect(has("hierarchy-inspector-alert-item-l752")).toBeNull();
    cleanup();
  }
});
it("HI16 [] Les associations liées à la mission ne doivent pas montrer un terminal attribué à un autre agent", async () => {
  const { bus, terminal } = await inspect({ otherTerminal: true });
  expect(bus.queries("DiscoverTerminals")[0]?.request.payload.agent_id).toBe(a);
  if (has(P + "ouvrir-ce-terminal")) fireEvent.click(el(P + "ouvrir-ce-terminal"));
  expect(terminal).not.toHaveBeenCalled();
});
it("HI17 [] Les relevés sans exécution ou session complète ne doivent pas générer de cible de substitution", async () => {
  const bus = new FixtureTransport({
    queries: {
      GetAgent: fail,
      ListInvocations: q([
        { agent_id: a, invocation_id: id(44), wait_reason: "waiting_tool", state: "running" },
      ]),
      DiscoverTerminals: q([{ mission_id: id(6) }]),
    },
  });
  const cmd = mock();
  render(
    <HierarchyInspector
      transport={bus}
      agent={ha(
        agent({
          role: "",
          logicalState: "blocked",
          blockedReason: "Attente de données (waiting_data)",
        }),
      )}
      parent={null}
      event={null}
      recentEvents={[]}
      mission={mrow("proposed")}
      attempt={0}
      demo={false}
      rolePolicyReader={null}
      command={cmd}
      freshAgents
      feedback={null}
      onClose={vi.fn()}
      onRefresh={vi.fn()}
      onOpenActivity={vi.fn()}
      onOpenTerminal={vi.fn()}
      onOpenRun={vi.fn()}
      onOpenDecision={undefined}
      onSelectEvent={vi.fn()}
    />,
  );
  await settle();
  expect(has(P + "reprendre-la-mission")).toBeNull();
  expect(has(P + "ouvrir-ce-terminal")).toBeNull();
  expect(has(P + "interrompre")).toBeNull();
  expect(el("hierarchy-inspector")).toHaveTextContent("Attente de données");
  expect(cmd.submit).not.toHaveBeenCalled();
});
