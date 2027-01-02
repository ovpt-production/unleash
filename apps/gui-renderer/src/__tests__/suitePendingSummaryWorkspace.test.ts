// SPDX-License-Identifier: Apache-2.0

import { afterEach, describe, expect, it, vi } from "vitest";
import {
  fetchSuitePendingSummary,
  promoteSkillToAifm,
  publishArtifactToDam,
  sendArtifactToHector,
} from "../ipc/suiteApi";
import { createWebTransportAdapter, resetPublishedActiveWorkspaceSlug } from "../ipc/webBridge";

function mockJsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

describe("M343 (#127) — propagation X-Unleash-Workspace dans suiteApi.ts", () => {
  afterEach(() => {
    resetPublishedActiveWorkspaceSlug();
    vi.restoreAllMocks();
  });

  it("attache X-Unleash-Workspace sur les 4 appels suiteApi apres setActiveWorkspace", async () => {
    const adapter = createWebTransportAdapter({ fetchImpl: vi.fn() as unknown as typeof fetch });
    adapter.setActiveWorkspace?.("ws-alpha");

    const seenHeaders: Array<{ url: string; workspace: string | null }> = [];
    const fetchSpy = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const headers = new Headers(init?.headers);
      seenHeaders.push({ url, workspace: headers.get("X-Unleash-Workspace") });
      if (url.includes("/api/v1/suite/pending-summary")) {
        return Promise.resolve(
          mockJsonResponse({
            app: "unleash",
            total_pending: 1,
            urgent_count: 0,
            buckets: [],
            items: [],
            generated_at: "2027-01-01T00:00:00Z",
          }),
        );
      }
      if (url.includes("PublishArtifactToDam")) {
        return Promise.resolve(
          mockJsonResponse({
            status: "published",
            mode: "server_bridge",
            asset_id: "asset-1",
            dam_workspace_id: "ws-alpha",
            title: "Doc",
            format: "md",
            scribe_params: { from: "unleash", action: "publish", q: "Doc", ws: "ws-alpha" },
            correlation_id: "corr-1",
            audited_at: "2027-01-01T00:00:00Z",
          }),
        );
      }
      if (url.includes("PromoteSkillToAifm")) {
        return Promise.resolve(
          mockJsonResponse({
            status: "promoted",
            mode: "server_bridge",
            contract: {
              skill_slug: "skill-a",
              version: "1.0.0",
              source_app: "unleash",
              manifest: {},
            },
            correlation_id: "corr-2",
            audited_at: "2027-01-01T00:00:00Z",
          }),
        );
      }
      return Promise.resolve(
        mockJsonResponse({
          status: "ingested",
          mode: "server_bridge",
          mission_id: "mission-1",
          artifact_id: "art-1",
          title: "Report",
          hector_params: {
            from: "unleash",
            action: "attach",
            inspect: "mission-1",
            q: "Report",
            ws: "ws-alpha",
          },
          correlation_id: "corr-3",
          audited_at: "2027-01-01T00:00:00Z",
        }),
      );
    }) as unknown as typeof fetch;

    const summary = await fetchSuitePendingSummary(fetchSpy);
    expect(summary?.total_pending).toBe(1);

    const damRes = await publishArtifactToDam(
      { dam_workspace_id: "ws-alpha", title: "Doc", content_markdown: "# hi" },
      { csrfToken: "csrf-tok", fetchImpl: fetchSpy },
    );
    expect(damRes.status).toBe("published");

    const aifmRes = await promoteSkillToAifm(
      { skill_slug: "skill-a", version: "1.0.0", source_app: "unleash", manifest: {} },
      { csrfToken: "csrf-tok", fetchImpl: fetchSpy },
    );
    expect(aifmRes.status).toBe("promoted");

    const hectorRes = await sendArtifactToHector(
      { mission_id: "mission-1", title: "Report", content_markdown: "# report" },
      { csrfToken: "csrf-tok", fetchImpl: fetchSpy },
    );
    expect(hectorRes.status).toBe("ingested");

    expect(seenHeaders).toHaveLength(4);
    for (const entry of seenHeaders) {
      expect(entry.workspace).toBe("ws-alpha");
    }
  });

  it("met a jour X-Unleash-Workspace a la bascule et le reinitialise sur nouvel adaptateur / reset", async () => {
    const adapter1 = createWebTransportAdapter({ fetchImpl: vi.fn() as unknown as typeof fetch });
    adapter1.setActiveWorkspace?.("ws-beta");

    const captured: Array<string | null> = [];
    const fetchSpy = vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      captured.push(headers.get("X-Unleash-Workspace"));
      return Promise.resolve(
        mockJsonResponse({
          app: "unleash",
          total_pending: 0,
          urgent_count: 0,
          buckets: [],
          items: [],
          generated_at: "2027-01-01T00:00:00Z",
        }),
      );
    }) as unknown as typeof fetch;

    await fetchSuitePendingSummary(fetchSpy);
    expect(captured.at(-1)).toBe("ws-beta");

    // Créer un nouvel adaptateur réinitialise le singleton de module (aucune fuite inter-tests/sessions).
    createWebTransportAdapter({ fetchImpl: vi.fn() as unknown as typeof fetch });
    await fetchSuitePendingSummary(fetchSpy);
    expect(captured.at(-1)).toBeNull();
  });

  it("efface X-Unleash-Workspace si fetchAuthStatus authentifie revient sans slug utilisable", async () => {
    const adapter = createWebTransportAdapter({
      fetchImpl: vi.fn(() =>
        Promise.resolve(
          mockJsonResponse({
            authenticated: true,
            auth_mode: "oidc",
            actor_label: "alice",
            csrf_token: "csrf-refresh",
            capabilities: { secret_write_only: false, remote_oauth: true },
            data_workspace_scope: null,
          }),
        ),
      ) as unknown as typeof fetch,
    });
    adapter.setActiveWorkspace?.("ws-stale");

    await adapter.fetchAuthStatus();

    const captured: Array<string | null> = [];
    const fetchSpy = vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
      captured.push(new Headers(init?.headers).get("X-Unleash-Workspace"));
      return Promise.resolve(
        mockJsonResponse({
          app: "unleash",
          total_pending: 0,
          urgent_count: 0,
          buckets: [],
          items: [],
          generated_at: "2027-01-01T00:00:00Z",
        }),
      );
    }) as unknown as typeof fetch;

    await fetchSuitePendingSummary(fetchSpy);
    expect(captured).toEqual([null]);
  });
});
