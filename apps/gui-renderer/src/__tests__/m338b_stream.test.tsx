// SPDX-License-Identifier: Apache-2.0
import { expect, it, vi } from "vitest";
import { createWebTransportAdapter } from "../ipc/webBridge";
import type { GuiStreamNotification } from "../ipc/types";

const stream = "33000000-0000-4000-8000-000000000033";
const request = {
  project_id: "11000000-0000-4000-8000-000000000011",
  aggregate_id: null,
  batch_limit: 20,
};
function channel(type = "text/event-stream") {
  let writer: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      writer = controller;
    },
  });
  return {
    response: new Response(body, { status: 200, headers: { "Content-Type": type } }),
    write: (frame: string) => {
      // Split CRLF and multi-byte characters on every possible byte.
      for (const byte of new TextEncoder().encode(frame)) writer.enqueue(Uint8Array.of(byte));
    },
    close: () => {
      writer.close();
    },
  };
}
const frame = (seq: number) =>
  "id: " +
  stream +
  ":" +
  String(seq) +
  "\r\ndata: " +
  JSON.stringify({
    kind: "events",
    events: [
      {
        event_id: "event-" + String(seq),
        stream_id: stream,
        sequence: seq,
        event_type: "ProjectCreated",
        payload: { title: "Déjà 🚀" },
      },
    ],
    cursor: { stream_id: stream, sequence: seq },
  }) +
  "\r\n\r\n";
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

it.each(["text/event-stream", "text/html"] as const)(
  "B020 / health only marks an SSE connection live for %s",
  async (mime) => {
    const c = channel(mime);
    const transport = createWebTransportAdapter({ fetchImpl: () => Promise.resolve(c.response) });
    const transitions: boolean[] = [];
    transport.onSseConnectionChange?.((value) => transitions.push(value));
    const sub = await transport.subscribeEvents(request, () => {}).catch(() => null);
    try {
      c.write(mime === "text/html" ? "<html>Chargement</html>" : frame(1));
      await flush();
      expect(transitions.includes(true)).toBe(mime === "text/event-stream");
    } finally {
      sub?.close();
      c.close();
    }
  },
);

it("B021 / fragmented byte stream, retry and exact duplicate on the same cursor", async () => {
  const first = channel(),
    second = channel();
  const scheduled: (() => void)[] = [];
  const fetchImpl = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(first.response)
    .mockResolvedValueOnce(second.response);
  const transport = createWebTransportAdapter({
    fetchImpl,
    scheduleReconnect: (cb) => scheduled.push(cb),
  });
  const delivered: number[] = [];
  const sub = await transport.subscribeEvents(request, (n: GuiStreamNotification) => {
    if (n.kind === "events") delivered.push(n.cursor.sequence);
  });
  try {
    first.write(frame(10) + frame(9));
    first.close();
    await flush();
    expect(delivered).toEqual([10]);
    required(scheduled.shift())();
    await flush();
    const [url, opts] = required(fetchImpl.mock.calls[1]);
    expect(new Headers(opts?.headers).get("Last-Event-ID")).toBe(stream + ":10");
    expect(typeof url === "string" ? url : url instanceof URL ? url.href : url.url).toContain(
      "after_sequence=10",
    );
    second.write(frame(10) + frame(11));
    await flush();
    expect(sub.cursor.sequence).toBe(11);
    expect(delivered).toEqual([10, 11]);
  } finally {
    sub.close();
    second.close();
  }
});

it("B022 / a malformed event between two valid batches cannot disappear behind a healthy cursor", async () => {
  const c = channel();
  const transport = createWebTransportAdapter({ fetchImpl: () => Promise.resolve(c.response) });
  const seen: string[] = [];
  const sub = await transport.subscribeEvents(request, (n) => seen.push(n.kind));
  try {
    c.write(frame(10) + "id: " + stream + ":11\r\ndata: {invalid\r\n\r\n" + frame(12));
    await flush();
    expect(seen[0]).toBe("events");
    const silent =
      transport.isSseConnected?.() && sub.cursor.sequence === 12 && !seen.includes("disconnected");
    expect(silent, JSON.stringify({ seen, cursor: sub.cursor.sequence })).toBe(false);
  } finally {
    sub.close();
    c.close();
  }
});

it("control / close while the second response is still in flight drops the late response", async () => {
  const one = channel(),
    two = channel();
  const scheduled: (() => void)[] = [];
  let resolve!: (response: Response) => void;
  const late = new Promise<Response>((accept) => {
    resolve = accept;
  });
  const fetchImpl = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(one.response)
    .mockReturnValueOnce(late);
  const transport = createWebTransportAdapter({
    fetchImpl,
    scheduleReconnect: (cb) => scheduled.push(cb),
  });
  const notify = vi.fn();
  const sub = await transport.subscribeEvents(request, notify);
  one.close();
  await flush();
  required(scheduled.shift())();
  sub.close();
  resolve(two.response);
  two.write(frame(30));
  two.close();
  await flush();
  expect(notify).not.toHaveBeenCalled();
  expect(transport.isSseConnected?.()).toBe(false);
});

function required<T>(value: T | null | undefined): T {
  if (value == null) throw new Error("Missing required test fixture value");
  return value;
}
