// SPDX-License-Identifier: Apache-2.0

import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchSuitePendingSummary } from "../ipc/suiteApi";
import { createWebTransportAdapter } from "../ipc/webBridge";

describe("fetchSuitePendingSummary workspace header", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("sends X-Unleash-Workspace from the active web session", async () => {
    const adapter = createWebTransportAdapter({
      fetchImpl: vi.fn() as unknown as typeof fetch,
    });
    adapter.setActiveWorkspace?.("ws-rh");

    const fetchSpy = vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      expect(headers.get("X-Unleash-Workspace")).toBe("ws-rh");
      return Promise.resolve(
        new Response(
          JSON.stringify({
            app: "unleash",
            total_pending: 0,
            urgent_count: 0,
            buckets: [],
            items: [],
            generated_at: "2027-01-01T00:00:00Z",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      );
    });

    const summary = await fetchSuitePendingSummary(fetchSpy);
    expect(summary?.total_pending).toBe(0);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });
});
