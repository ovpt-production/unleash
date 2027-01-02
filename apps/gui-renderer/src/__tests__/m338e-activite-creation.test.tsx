// SPDX-License-Identifier: Apache-2.0
// M338 — rendered workflow using synthetic records, callbacks and in-memory transport.
import { act, fireEvent, render, screen } from "@testing-library/react";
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

import type { TimelineEventItem } from "../ipc/types";
import { AgentCreationForm } from "../spaces/AgentCreationForm";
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
const m = {
  id: id(6),
  projectId: project,
  title: "Vérifier",
  state: "active",
  revision: 8,
  ownerRef: "atelier",
  ownerEpoch: 2,
  leaderAgentId: null,
  ownerAgentId: null,
};
const P = "agent-creation-form-",
  B = P + "btn-",
  field = P + "field-tache",
  technical = P + "input-item-l517",
  revision = P + "input-item-l532",
  submit = B + "creer-agent",
  more = B + "chargement-des-taches-suivan",
  form = P + "form-catalogue-des-taches-indispo";
const event = (n: number, version: number, name = "Relire") => ({
  ...evt(n).envelope,
  event_type: "TaskAssigned",
  aggregate_id: id(n),
  aggregate_revision: version,
  payload: { task_id: id(n), mission_id: m.id, title: name, state: "ready" },
});
async function mount({ error = "", version = 3, updated = false, terminal = false } = {}) {
  const failOnce = (key: string) => {
    if (error === key) {
      error = "";
      fail();
    }
  };
  const cmd = mock(),
    draft = vi.fn();
  const bus = new FixtureTransport({
    queries: {
      GetOverview: () => {
        failOnce("catalogue");
        return q({
          tasks: [
            {
              task_id: id(58),
              mission_id: m.id,
              title: "Classer",
              state: "ready",
              revision: version || null,
            },
            { task_id: id(54), mission_id: id(99), title: "Ignorer", state: "ready" },
          ],
        });
      },
      SearchEvents: ({ payload }) => {
        if (payload.aggregate_id) {
          failOnce("revision");
          return q({ items: [event(payload.aggregate_id === id(58) ? 58 : 59, 7)] });
        }
        if (payload.opaque_cursor) {
          failOnce("more");
          return q({ items: [event(59, 4)] });
        }
        failOnce("mission");
        return q({ items: updated ? [event(58, 8, "Classer")] : [], next_cursor: "suite" });
      },
    },
  });
  render(
    <AgentCreationForm
      mission={{ ...m, state: terminal ? "succeeded" : "active" }}
      projectId={project}
      transport={bus}
      command={cmd}
      attempt={0}
      onDraftChange={draft}
    />,
  );
  await settle();
  return { cmd, bus, draft };
}
it("AC01 [108,109,110,111,116] Recharger le catalogue puis choisir la tâche de page 2 et soumettre le formulaire", async () => {
  const { cmd, bus, draft } = await mount({ error: "catalogue" });
  expect(el("agent-tasks-source-error")).toBeVisible();
  await click(B + "reessayer-le-chargement");
  await settle();
  expect(has("agent-tasks-source-error")).toBeNull();
  expect(bus.queries("GetOverview")).toHaveLength(2);
  await click(more);
  await settle();
  expect(bus.queries("SearchEvents").at(-1)?.request.payload).toMatchObject({
    query: m.id,
    opaque_cursor: "suite",
  });
  const user = userEvent.setup();
  await user.click(el(field + "-toggle"));
  expect(screen.queryByRole("option", { name: /Ignorer/ })).toBeNull();
  await user.click(screen.getByRole("option", { name: /Relire/ }));
  expect(draft).toHaveBeenLastCalledWith({
    pickedTaskId: id(59),
    technicalTaskId: "",
    technicalRevision: null,
  });
  await click(submit);
  expect(cmd.submit).toHaveBeenCalledExactlyOnceWith(
    "CreateAgent",
    expect.objectContaining({
      projectId: project,
      expectedRevision: 0,
      payload: { mission_id: m.id, mission_revision: 8, task_id: id(59), task_revision: 4 },
    }),
  );
});
it("AC02 [112] Relire la révision absente après erreur puis créer l’agent sur la vraie révision obtenue", async () => {
  const { cmd, bus } = await mount({ version: 0, error: "revision" });
  await pick(field, /Classer/);
  expect(el(submit)).toBeDisabled();
  await click(B + "reessayer-la-lecture-de-la-r");
  await settle();
  expect(el("agent-task-resolved-revision")).toHaveTextContent("7");
  expect(
    bus.queries("SearchEvents").filter((x) => x.request.payload.aggregate_id === id(58)),
  ).toHaveLength(2);
  fireEvent.submit(el(form));
  expect(cmd.submit.mock.calls[0]?.[1]?.payload).toMatchObject({
    task_id: id(58),
    task_revision: 7,
  });
});
it("AC03 [113,114,115] Saisie technique, révisions invalides et remplacement manuel de la valeur observée", async () => {
  const { cmd, draft } = await mount();
  await click(P + "disclosure-details-techniques-de-la-tac");
  expect(el(technical)).toBeVisible();
  type(technical, "incomplet");
  expect(el(submit)).toBeDisabled();
  type(technical, id(59));
  await settle();
  expect(el(technical)).toHaveValue(id(59));
  expect(el(revision)).toHaveValue(7);
  for (const invalid of ["0", "-2", "1.5", "9007199254740992", ""]) {
    type(revision, invalid);
    expect(el(submit)).toBeDisabled();
    fireEvent.submit(el(form));
    expect(cmd.submit).not.toHaveBeenCalled();
  }
  type(revision, "12");
  expect(el(revision)).toHaveValue(12);
  expect(draft).toHaveBeenLastCalledWith({
    pickedTaskId: "",
    technicalTaskId: id(59),
    technicalRevision: "12",
  });
  await click(submit);
  expect(cmd.submit.mock.calls[0]?.[1]?.payload).toMatchObject({
    task_id: id(59),
    task_revision: 12,
  });
});
it("AC04 [] La recherche partiellement dégradée conserve le choix venant de la vue d’ensemble", async () => {
  const { cmd } = await mount({ error: "mission" });
  expect(el("agent-tasks-source-error")).toBeVisible();
  await pick(field, /Classer/);
  await click(submit);
  expect(cmd.submit.mock.calls[0]?.[1]?.payload?.task_revision).toBe(3);
});
it("AC05 [] La reprise de page conserve le curseur et nettoie l’erreur", async () => {
  const { bus } = await mount({ error: "more" });
  await click(more);
  expect(await key(P + "alert-item-l481")).toBeVisible();
  await click(more);
  await settle();
  expect(has(P + "alert-item-l481")).toBeNull();
  expect(bus.queries("SearchEvents").map((x) => x.request.payload.opaque_cursor)).toEqual([
    undefined,
    "suite",
    "suite",
  ]);
});
it("AC06 [] Une mission terminée n’accepte plus de création, même à la soumission du formulaire", async () => {
  const { cmd } = await mount({ terminal: true });
  await pick(field, /Classer/);
  expect(el(submit)).toBeDisabled();
  fireEvent.submit(el(form));
  expect(cmd.submit).not.toHaveBeenCalled();
});
it("AC07 [] Une révision plus récente du même identifiant dans les événements doit empêcher l’envoi de l’ancienne", async () => {
  const { cmd, bus } = await mount({ updated: true });
  expect(bus.queries("SearchEvents")[0]?.request.payload.query).toBe(m.id);
  await pick(field, /Classer/);
  fireEvent.submit(el(form));
  expect(
    cmd.submit.mock.calls.some(
      ([, value]) => value?.payload?.task_id === id(58) && value.payload.task_revision === 3,
    ),
  ).toBe(false);
});

import { cleanup } from "@testing-library/react";
it("AC08 [] Le sélecteur rassemble les tâches d’événements hétérogènes sans croiser les missions ni effacer les versions connues", async () => {
  const catalog = { task_id: id(58), mission_id: m.id, title: "Classer", state: "ready" };
  const rec = (n: number, aggregate_id: string, payload: Record<string, unknown>) => ({
    ...evt(n).envelope,
    aggregate_id,
    aggregate_revision: 9,
    event_type: "TaskAssigned",
    payload,
  });
  const tasks = [
    rec(31, m.id, { task_id: id(58), revision: 8 }),
    rec(32, m.id, { task_id: id(59), definition_node_id: "Répertorier", scope_id: id(84) }),
    rec(33, m.id, { task_id: id(59), task_revision: 6 }),
    rec(34, m.id, { task_id: id(60), contract_version_id: id(83), scope_id: "notes" }),
    rec(35, m.id, { task_id: id(61) }),
    rec(36, id(62), { task_id: id(62), title: "Ignorer" }),
    rec(37, m.id, { task_id: "court", title: "Invalide" }),
    rec(38, m.id, { title: "Sans cible" }),
  ];
  const cmd = mock(),
    bus = new FixtureTransport({
      queries: {
        GetOverview: q({ tasks: [catalog, { title: "Sans version ni identifiant" }] }),
        SearchEvents: q({ items: tasks }),
      },
    });
  render(
    <AgentCreationForm mission={m} projectId={project} transport={bus} command={cmd} attempt={0} />,
  );
  await settle();
  const user = userEvent.setup();
  await user.click(el(field + "-toggle"));
  expect(screen.getAllByRole("option")).toHaveLength(4);
  expect(screen.queryByRole("option", { name: /Ignorer|Invalide|Sans cible/ })).toBeNull();
  await user.click(screen.getByRole("option", { name: /Répertorier/ }));
  fireEvent.submit(el(form));
  expect(cmd.submit.mock.calls[0]?.[1]?.payload).toMatchObject({
    task_id: id(59),
    task_revision: 6,
  });
  await pick(field, /Classer/);
  await click(submit);
  expect(cmd.submit.mock.calls[1]?.[1]?.payload).toMatchObject({
    task_id: id(58),
    task_revision: 8,
  });
});
it("AC09 [] Une ancienne recherche de page aboutie ou refusée reste séparée de la nouvelle mission", async () => {
  for (const staleError of [false, true]) {
    let old = false;
    const bus = new FixtureTransport({
      queries: {
        GetOverview: q({ tasks: [] }),
        SearchEvents: ({ payload }) => {
          if (payload.opaque_cursor) {
            if (staleError) fail();
            return q({ items: [event(59, 4)] });
          }
          return q({ items: [], next_cursor: old ? null : "suite" });
        },
      },
    });
    const cmd = mock();
    const view = (n: number) => (
      <AgentCreationForm
        mission={{ ...m, id: id(n) }}
        projectId={project}
        transport={bus}
        command={cmd}
        attempt={0}
      />
    );
    const react = render(view(6));
    await settle();
    bus.hold("SearchEvents");
    await click(more);
    expect(el(more)).toBeDisabled();
    old = true;
    react.rerender(view(7));
    await act(() => bus.release("SearchEvents"));
    expect(has(more)).toBeNull();
    expect(has(P + "alert-item-l481")).toBeNull();
    expect(el(submit)).toBeDisabled();
    expect(cmd.submit).not.toHaveBeenCalled();
    cleanup();
  }
});
it("AC10 [] Une lecture sans événement pour la cible choisie demande une version explicite", async () => {
  const bus = new FixtureTransport({
    queries: { GetOverview: q({ tasks: [] }), SearchEvents: q({ items: [] }) },
  });
  const cmd = mock();
  render(
    <AgentCreationForm mission={m} projectId={project} transport={bus} command={cmd} attempt={0} />,
  );
  await click(P + "disclosure-details-techniques-de-la-tac");
  type(technical, id(59));
  await settle();
  expect(el(P + "alert-item-l490")).toBeVisible();
  expect(el(submit)).toBeDisabled();
  type(revision, "6");
  await click(submit);
  expect(cmd.submit.mock.calls[0]?.[1]?.payload?.task_revision).toBe(6);
});
it("AC11 [] Deux tâches différentes ayant le même préfixe et un titre technique restent discernables", async () => {
  const tasks = [58, 59].map((n) => ({
    task_id: id(n),
    mission_id: m.id,
    title: id(n),
    state: "ready",
    revision: 2,
  }));
  const bus = new FixtureTransport({
    queries: { GetOverview: q({ tasks }), SearchEvents: q({ items: [] }) },
  });
  render(
    <AgentCreationForm
      mission={m}
      projectId={project}
      transport={bus}
      command={mock()}
      attempt={0}
    />,
  );
  await settle();
  await userEvent.setup().click(el(field + "-toggle"));
  const names = screen.getAllByRole("option").map((x) => x.textContent);
  expect(names).toHaveLength(2);
  expect(new Set(names).size).toBe(2);
});
