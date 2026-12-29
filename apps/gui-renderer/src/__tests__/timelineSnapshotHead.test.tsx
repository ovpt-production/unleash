// SPDX-License-Identifier: Apache-2.0
// T-F014-008. Deux projections du même journal doivent désigner le même fait à l'inspection.
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { useState } from "react";
import { expect, it } from "vitest";
import { FixtureTransport } from "../test/fixtureTransport";
import { TimelinePanel } from "../components/TimelinePanel";
import { InspectorPanel } from "../components/InspectorPanel";
import type { EventEnvelope, TimelineEventItem } from "../ipc/types";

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
function rows() {
  return screen.getAllByTestId(/^event-row-/).map((el) => el.dataset.testid);
}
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
async function open(
  mode: "normal" | "recherche en attente" | "échec" | "instantané en attente",
  compact = true,
  recent = [older, newer],
) {
  const cursor = { stream_id: stream, sequence: 12 };
  const reply = (result: unknown) => ({ result, request_id: id(900), watermark: cursor });
  const bus = new FixtureTransport({
    stream: { cursor },
    queries: {
      GetActivitySnapshot: reply({
        ...cursor,
        active_runs: 0,
        active_terminals: 0,
        unknown_outcome_actions: 0,
        recent_events: recent,
      }),
      SearchEvents: () => {
        if (mode === "échec") throw Error("Lecture de la page indisponible");
        return reply({ items: [...recent].sort((a, b) => b.sequence - a.sequence) });
      },
    },
  });
  if (mode === "recherche en attente") bus.hold("SearchEvents");
  if (mode === "instantané en attente") bus.hold("GetActivitySnapshot");
  function Panels() {
    const [picked, setPicked] = useState<TimelineEventItem | null>(null);
    return (
      <>
        <TimelinePanel
          compact={compact}
          transport={bus}
          projectId={north}
          selectedEventId={picked?.envelope.event_id ?? null}
          onSelectEvent={setPicked}
        />
        <InspectorPanel selectedAgent={null} selectedEvent={picked} />
      </>
    );
  }
  await act(async () => {
    render(<Panels />);
    await Promise.resolve();
  });
  await screen.findByTestId("event-row-12");
  return bus;
}
it.each(["normal", "recherche en attente", "échec", "instantané en attente"] as const)(
  "ouvre la dernière séquence sans sélection, %s",
  async (mode) => {
    const bus = await open(mode);
    const list = rows();
    const before = await inspect();
    await act(async () => {
      await bus.release("SearchEvents");
      await bus.release("GetActivitySnapshot");
    });
    const after = await inspect();
    expect(
      { before, after },
      "même événement proposé à l’inspection des deux lectures",
    ).toStrictEqual({ before: expected(newer), after: expected(newer) });
    expect(list).toStrictEqual(["event-row-12", "event-row-11"]);
  },
);
it("une lecture de secours à une ligne ne change pas la cible", async () => {
  await open("échec", false, [newer]);
  expect(await inspect()).toStrictEqual(expected(newer));
});
it.each([true, false])(
  "retient la ligne choisie et son heure malgré une réponse plus tardive, compacte %s",
  async (compact) => {
    const transport = await open("recherche en attente", compact);
    fireEvent.click(screen.getByTestId("event-row-11"));
    await act(async () => {
      await transport.release("SearchEvents");
    });
    expect(screen.getByTestId("event-row-11")).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByTestId("inspector-event").querySelector("time")?.dateTime).toBe(
      older.occurred_at,
    );
    expect(await inspect()).toStrictEqual(expected(older));
  },
);
it("classe le fait de la dernière séquence avant la date d’un autre dossier", async () => {
  const later = fact(11, north, "2026-10-25T01:53:11.300Z");
  await open("échec", false, [later, newer]);
  expect(await inspect(), "même événement proposé à l’inspection des deux lectures").toStrictEqual(
    expected(newer),
  );
});
it("accueille une arrivée en direct sans renverser les deux faits précédents", async () => {
  const bus = await open("échec");
  act(() => {
    bus.pushNotification({
      kind: "events",
      events: [fact(13, north, "2026-10-25T02:05:29.005Z")],
      cursor: { stream_id: stream, sequence: 13 },
    });
  });
  expect(rows(), "séquences du journal après notification").toEqual([
    "event-row-13",
    "event-row-12",
    "event-row-11",
  ]);
});
