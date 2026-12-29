// SPDX-License-Identifier: Apache-2.0
// Contre-épreuve BARB2-078 à la taille de page du produit (200).
import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";
import { TimelinePanel } from "../components/TimelinePanel";
import type { EventEnvelope, GuiQueryInput, QueryResponse } from "../ipc/types";
import { FixtureTransport } from "../test/fixtureTransport";

const id = (n: number) => "00000000-0000-4000-8000-" + String(n).padStart(12, "0");
const project = id(99101);
const stream = id(99102);
const date = "2026-12-05T05:00:00Z";

function entry(sequence: number): EventEnvelope {
  return {
    event_id: id(sequence),
    stream_id: stream,
    sequence,
    event_type: "RunCreated",
    schema_version: 1,
    occurred_at: date,
    recorded_at: date,
    project_id: project,
    aggregate_id: project,
    aggregate_revision: sequence,
    actor_ref: "daemon",
    correlation_id: project,
    command_id: project,
    causation: { kind: "command", id: project },
    payload_hash: "sha256:" + "a".repeat(64),
    payload: {},
    sensitivity: "project",
  };
}

function journal(head: () => number, served: number[][]) {
  const reply = (result: unknown): QueryResponse => ({
    request_id: project,
    watermark: { stream_id: stream, sequence: head() },
    result,
  });
  return new FixtureTransport({
    queries: {
      GetActivitySnapshot: () => reply({ recent_events: [] }),
      SearchEvents: ({ payload }: GuiQueryInput) => {
        const first =
          typeof payload.before_sequence === "number"
            ? Math.min(head(), payload.before_sequence)
            : head();
        const offset =
          typeof payload.opaque_cursor === "string"
            ? Number(payload.opaque_cursor.slice("offset:".length))
            : 0;
        const all = Array.from({ length: first }, (_, i) => first - i);
        const end = offset + Number(payload.page_size);
        const page = all.slice(offset, end);
        served.push(page);
        return reply({
          items: page.map(entry),
          ...(end < all.length ? { next_cursor: "offset:" + String(end) } : {}),
        });
      },
    },
    stream: { cursor: { stream_id: stream, sequence: head() } },
  });
}

async function mount(transport: FixtureTransport, pageSize?: number) {
  await act(async () => {
    render(
      <TimelinePanel
        transport={transport}
        projectId={project}
        {...(pageSize === undefined ? {} : { pageSize })}
        selectedEventId={null}
        onSelectEvent={vi.fn()}
      />,
    );
    await Promise.resolve();
  });
}

const next = () => screen.getByRole("button", { name: "Page suivante" });

it("taille de page du produit : 500 arrivées sur un journal de 450 événements", async () => {
  const user = userEvent.setup();
  let head = 450;
  const served: number[][] = [];
  const transport = journal(() => head, served);
  await mount(transport);
  const firstPage = served.at(-1) ?? [];
  expect(firstPage).toHaveLength(200);

  for (let lot = 0; lot < 5; lot += 1) {
    const events = Array.from({ length: 100 }, (_, i) => entry(head + i + 1));
    head += 100;
    act(() => {
      transport.pushNotification({
        kind: "events",
        events,
        cursor: { stream_id: stream, sequence: head },
      });
    });
  }
  // Le panneau garde les 200 dernières arrivées (TimelinePanel.tsx, merged.slice(0, pageSize)).
  const live = Array.from({ length: 200 }, (_, i) => head - i);
  const seen = new Set([...live, ...firstPage]);
  let clicks = 0;
  while (!next().hasAttribute("disabled") && clicks < 20) {
    served.length = 0;
    await user.click(next());
    clicks += 1;
    for (const sequence of served.flat()) seen.add(sequence);
  }
  const missing = Array.from({ length: head }, (_, i) => i + 1).filter((n) => !seen.has(n));
  expect(missing).toEqual([]);
});
