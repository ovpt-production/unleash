// SPDX-License-Identifier: Apache-2.0
// T-F014-008. Seuls le choix du projet et le clic du panneau amont sont simulés.
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import { App } from "../App";

beforeEach(() => {
  window.history.replaceState(null, "", "/");
});
import { FixtureTransport } from "../test/fixtureTransport";
import { eventEnvelopeToTimelineItem } from "../ipc/connectedProjections";
import type { EventEnvelope, TimelineEventItem } from "../ipc/types";
import type { WorkspaceChoice } from "../ipc/projectContext";
const id = (n: number) => "00000000-0000-4000-8000-" + String(n).padStart(12, "0");
const stream = id(101);
const north = id(201);
function fact(
  sequence: number,
  project = north,
  instant = "2026-10-25T00:17:42.123Z",
): EventEnvelope {
  const draft = id(1000 + sequence);
  return {
    event_id: id(sequence),
    stream_id: stream,
    project_id: project,
    sequence,
    aggregate_id: draft,
    aggregate_revision: 2,
    event_type: "WorkflowDraftNormalized",
    schema_version: 1,
    actor_ref: "fixture",
    command_id: id(4000 + sequence),
    causation: { kind: "command", id: id(4000 + sequence) },
    correlation_id: id(5000 + sequence),
    occurred_at: instant,
    recorded_at: "2026-10-25T02:23:52.478Z",
    payload_hash: "sha256:" + "a".repeat(64),
    sensitivity: "project",
    payload: {
      draft_id: draft,
      previous_hash: "sha256:" + "b".repeat(64),
      normalized_hash: "sha256:" + "c".repeat(64),
      changed: true,
      previous_byte_length: 78,
      normalized_byte_length: 70,
    },
  };
}
const older = fact(11, north, "2026-10-25T00:17:42.123Z");
const newer = fact(12, north, "2026-10-25T01:17:42.567Z");
async function inspect() {
  fireEvent.click(screen.getByTestId("structured-detail-open-event"));
  const dialog = await screen.findByTestId("structured-detail-modal");
  const when = dialog.querySelector("time")?.dateTime;
  fireEvent.click(within(dialog).getByTestId("structured-detail-raw-toggle"));
  const raw = JSON.parse(
    within(dialog).getByTestId("structured-detail-raw").textContent,
  ) as EventEnvelope;
  fireEvent.click(within(dialog).getByTestId("structured-detail-close"));
  return { id: raw.event_id, sequence: raw.sequence, when, project: raw.project_id };
}
const expected = (event: EventEnvelope) => ({
  id: event.event_id,
  sequence: event.sequence,
  when: new Date(event.occurred_at).toISOString(),
  project: event.project_id,
});
const south = id(202);
const fromSouth = fact(21, south, "2026-10-25T02:19:00.777Z");
vi.mock("../components/TopBar", () => ({
  TopBar: ({
    onSelect,
  }: {
    onSelect: (project: string, folder: WorkspaceChoice | null) => void;
  }) => (
    <>
      <button
        type="button"
        onClick={() => {
          onSelect(north, null);
        }}
      >
        Choisir Nord
      </button>
      <button
        type="button"
        onClick={() => {
          onSelect(south, null);
        }}
      >
        Choisir Sud
      </button>
      <button
        type="button"
        onClick={() => {
          onSelect(north, {
            projectId: north,
            id: id(314),
            rootPath: "/dossiers/annexes",
            repoId: null,
            worktreeId: null,
          });
        }}
      >
        Changer de dossier Nord
      </button>
    </>
  ),
}));
vi.mock("../components/HierarchyPanel", () => ({
  HierarchyPanel: ({
    onOpenRelated,
    onOpenActivity,
  }: {
    onOpenRelated?: (v: TimelineEventItem) => void;
    onOpenActivity?: () => void;
  }) => (
    <>
      <button
        type="button"
        onClick={() => {
          const target = eventEnvelopeToTimelineItem(older);
          if (target) onOpenRelated?.(target);
        }}
      >
        Ouvrir le fait 11
      </button>
      <button type="button" onClick={() => onOpenActivity?.()}>
        Voir le journal directement
      </button>
    </>
  ),
}));
const button = (name: string) => screen.getByRole("button", { name });
const choose = (seq: number) => fireEvent.click(screen.getByTestId("event-row-" + String(seq)));
async function setup(link: boolean) {
  const cursor = { stream_id: stream, sequence: 21 };
  let blockNorth = false;
  let releaseNorth = () => {};
  const delayed = new Promise<void>((resolve) => {
    releaseNorth = resolve;
  });
  const reply = (result: unknown) => ({ result, request_id: id(909), watermark: cursor });
  const readings = (project: string | null | undefined) =>
    project === south ? [fromSouth] : [older, newer];
  const bus = new FixtureTransport({
    stream: { cursor },
    queries: {
      GetDaemonStatus: reply({ mode: "ready" }),
      GetOverview: reply({ projects_count: 2 }),
      ListProjects: reply([
        { project_id: north, name: "Nord", revision: 1 },
        { project_id: south, name: "Sud", revision: 1 },
      ]),
      ListAgents: reply([]),
      ListMissions: reply([]),
      ListGoals: reply([]),
      ListReports: reply([]),
      ListAlerts: reply([]),
      GetActivitySnapshot: ({ project_id }) =>
        reply({
          ...cursor,
          active_runs: 0,
          active_terminals: 0,
          unknown_outcome_actions: 0,
          recent_events: readings(project_id),
        }),
      SearchEvents: async ({ project_id }) => {
        if (project_id === north && blockNorth) {
          blockNorth = false;
          await delayed;
        }
        return reply({ items: readings(project_id).reverse(), next_cursor: null });
      },
    },
  });
  render(<App transport={bus} demoMode={false} />);
  fireEvent.click(await screen.findByRole("button", { name: "Choisir Nord" }));
  fireEvent.click(
    await screen.findByRole("button", {
      name: link ? "Ouvrir le fait 11" : "Voir le journal directement",
    }),
  );
  await screen.findByTestId("event-row-12");
  await waitFor(() => {
    expect(bus.queries("SearchEvents").at(-1)?.request.project_id).toBe(north);
  });
  return {
    bus,
    hold: () => {
      blockNorth = true;
    },
    release: releaseNorth,
  };
}
function side() {
  const toggle = screen.getByTestId("inspector-toggle-button");
  if (toggle.getAttribute("aria-expanded") !== "true") fireEvent.click(toggle);
  const node = screen.queryByTestId("inspector-event");
  if (!node) return null;
  const tech = within(node).getByText("Détails techniques");
  if (!tech.closest("details")?.open) fireEvent.click(tech);
  return {
    id: within(node).getByText("Événement").parentElement?.querySelector("code")?.textContent,
    when: node.querySelector("time")?.dateTime,
  };
}
it.each([true, false])(
  "les deux détails suivent le choix manuel de 12 après ouverture liée=%s",
  async (link) => {
    await setup(link);
    if (link) expect(screen.getByTestId("event-row-11")).toHaveAttribute("aria-pressed", "true");
    choose(12);
    const sidebar = side();
    const detail = await inspect();
    expect({ sidebar, detail }, "l’inspection doit suivre la dernière ligne choisie").toEqual({
      sidebar: { id: newer.event_id, when: newer.occurred_at },
      detail: expected(newer),
    });
    expect(screen.getByTestId("event-row-12")).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByTestId("event-row-11")).toHaveAttribute("aria-pressed", "false");
  },
);
it("l’ouverture depuis la hiérarchie présente d’emblée le même fait dans les deux détails", async () => {
  await setup(true);
  const sidebar = side();
  expect(await inspect()).toStrictEqual(expected(older));
  expect(sidebar, "le lien et l’inspecteur initial désignent le même événement").toEqual({
    id: older.event_id,
    when: older.occurred_at,
  });
});
it.each(["lien", "manuel", "aucun"])(
  "n’attribue pas au projet Sud le choix précédent de Nord · %s",
  async (mode) => {
    const { bus } = await setup(mode === "lien");
    if (mode === "manuel") choose(11);
    fireEvent.click(button("Choisir Sud"));
    await screen.findByTestId("event-row-21");
    await waitFor(() => {
      expect(bus.queries("SearchEvents").at(-1)?.request.project_id).toBe(south);
    });
    expect(screen.queryByTestId("event-row-11")).toBeNull();
    expect(side()).toBeNull();
    const stale = screen.queryByText("Événement sélectionné hors de cette page.");
    expect(stale, "aucune sélection de Nord attendue au premier affichage de Sud").toBeNull();
    expect(await inspect()).toStrictEqual(expected(fromSouth));
    choose(21);
    expect(side()).toEqual({ id: fromSouth.event_id, when: fromSouth.occurred_at });
  },
);

it("une ancienne réponse retenue pendant le changement de projet ne reprend pas la sélection", async () => {
  const { bus, hold, release } = await setup(false);
  hold();
  const count = bus.queries("SearchEvents").length;
  fireEvent.click(button("Actualiser"));
  await waitFor(() => {
    expect(bus.queries("SearchEvents").length).toBeGreaterThan(count);
  });
  fireEvent.click(button("Choisir Sud"));
  await screen.findByTestId("event-row-21");
  choose(21);
  await act(async () => {
    release();
    await Promise.resolve();
  });
  expect(screen.queryByTestId("event-row-11")).toBeNull();
  expect(side()).toEqual({ id: fromSouth.event_id, when: fromSouth.occurred_at });
  expect(await inspect()).toStrictEqual(expected(fromSouth));
});
it.each([true, false])(
  "une nouvelle lecture respecte le choix après ouverture liée=%s",
  async (link) => {
    const { bus } = await setup(link);
    choose(12);
    const count = bus.queries("SearchEvents").length;
    fireEvent.click(button("Actualiser"));
    await waitFor(() => {
      expect(bus.queries("SearchEvents").length).toBeGreaterThan(count);
    });
    await screen.findByTestId("event-row-12");
    expect(await inspect(), "l’inspection doit suivre la dernière ligne choisie").toEqual(
      expected(newer),
    );
    expect(side()).toEqual({ id: newer.event_id, when: newer.occurred_at });
  },
);

it.each([true, false])(
  "un autre dossier de Nord conserve un choix explicite de la même chronologie, lié=%s",
  async (link) => {
    const { bus, hold, release } = await setup(link);
    choose(12);
    hold();
    const count = bus.queries("SearchEvents").length;
    fireEvent.click(button("Actualiser"));
    await waitFor(() => {
      expect(bus.queries("SearchEvents").length).toBeGreaterThan(count);
    });
    fireEvent.click(button("Changer de dossier Nord"));
    await waitFor(() => {
      expect(bus.queries("SearchEvents").length).toBeGreaterThan(count + 1);
    });
    await screen.findByTestId("event-row-12");
    await act(async () => {
      release();
      await Promise.resolve();
    });
    expect(bus.queries("SearchEvents").at(-1)?.request.project_id).toBe(north);
    expect(await inspect(), "l’inspection doit suivre la dernière ligne choisie").toEqual(
      expected(newer),
    );
    expect(side()).toEqual({ id: newer.event_id, when: newer.occurred_at });
  },
);
