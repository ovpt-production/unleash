// SPDX-License-Identifier: Apache-2.0
import { act, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { ReportsSpace } from "../spaces/ReportsSpace";
import { RuntimeContext, useRuntimeContext } from "../ipc/runtimeContext";
import { FixtureTransport } from "../test/fixtureTransport";

const id = (n: number) => "33000000-0000-4000-8000-" + String(n).padStart(12, "0");
const project = id(100),
  first = id(110),
  second = id(120),
  mission = id(130),
  workspace = "finance";
const item = (report_id: string) => ({
  report_id,
  title: report_id === first ? "Premier bilan" : "Bilan suivant",
  scope: "mission",
  mission_id: mission,
  status: "ready",
  revision: 1,
});
const result = (data: unknown) => ({ result: data, request_id: id(400), watermark: null });
const damButton = "publish-artifact-dam-btn",
  hectorButton = "report-send-to-hector";
const confirmation = (asset_id: string) =>
  Response.json({
    status: "published",
    mode: "server_bridge",
    title: "Premier bilan",
    dam_workspace_id: workspace,
    asset_id,
  });
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function session({ reader = false, loading = false, late = false } = {}) {
  window.sessionStorage.clear();
  window.history.replaceState(null, "", "/reports");
  const bus = new FixtureTransport({
    queries: {
      ListProjects: result([{ project_id: project, name: "Dossier" }]),
      ListReports: result({ items: [item(first), item(second)], next_cursor: null }),
      GetReportSnapshot: ({ payload }) =>
        result({ ...item(String(payload.report_id)), sections: [] }),
      CompareReports: result({ entries: [], missing_sections: [], truncated: false }),
      SearchAutomations: result({ items: [], next_cursor: null }),
    },
  });
  if (loading) bus.hold("GetReportSnapshot");
  let finish: (value: Response) => void = () => {};
  const pending = new Promise<Response>((resolve) => {
    finish = resolve;
  });
  const requests: { name: string; payload: Record<string, string> }[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>(async (url, init) => {
      const name =
        (typeof url === "string" ? url : url instanceof URL ? url.href : url.url)
          .split("/")
          .at(-1) ?? "";
      if (name === "SendArtifactToHector" || name === "PublishArtifactToDam") {
        requests.push({
          name,
          payload: JSON.parse(typeof init?.body === "string" ? init.body : "{}") as Record<
            string,
            string
          >,
        });
        if (reader) return Response.json({ status: 403 }, { status: 403 });
        if (late) return pending;
        if (name === "PublishArtifactToDam") return confirmation("asset-A");
        return Response.json({
          status: "ingested",
          mission_id: mission,
          artifact_id: "artifact-A",
        });
      }
      return Response.json({});
    }),
  );
  const defaults = renderHook(useRuntimeContext).result.current;
  render(
    <RuntimeContext.Provider
      value={{
        ...defaults,
        runtimeMode: "web",
        remoteSession: {
          auth_mode: "oidc",
          authenticated: true,
          actor_label: null,
          csrf_token: null,
          read_only: reader,
          remote_mode: true,
          secure_context_required_for_clipboard: false,
          unauthenticated_remote_warning: false,
          capabilities: { secret_write_only: false, remote_oauth: false },
        },
        scribePublicUrl: "https://scribe.example",
        dataWorkspaceScope: {
          workspace_id: null,
          slug: workspace,
          label: "Finance",
          confined: false,
          allow_public_workspace_read: false,
          authorized_workspaces: [workspace],
        },
      }}
    >
      <ReportsSpace transport={bus} />
    </RuntimeContext.Provider>,
  );
  await screen.findByTestId("reports-btn-exporter");
  await waitFor(() => {
    expect(bus.queries("GetReportSnapshot").length).toBeGreaterThan(0);
  });
  return { bus, requests, finish };
}
function clickIfAvailable(name: string) {
  const element = screen.queryByTestId(name);
  if (element) fireEvent.click(element);
}

it("B018 / a viewer should have no active publication command for DAM or Hector", async () => {
  const { requests } = await session({ reader: true });
  expect(screen.getByTestId("reports-btn-exporter")).toBeDisabled();
  await act(async () => {
    await Promise.resolve();
    clickIfAvailable(damButton);
    clickIfAvailable(hectorButton);
  });
  expect(requests.map((r) => r.name)).toEqual([]);
});

it.each([true, false])(
  "B019 / a DAM confirmation belongs to the selected report even when delayed=%s",
  async (late) => {
    const { requests, finish, bus } = await session({ late });
    await act(async () => {
      await Promise.resolve();
      clickIfAvailable(damButton);
    });
    expect(requests).toHaveLength(1);
    if (!late)
      expect(await screen.findByTestId("report-dam-publish-status")).toHaveTextContent("asset-A");
    const row = screen
      .getAllByTestId("reports-btn-item-l517")
      .find((el) => el.textContent.includes("Bilan suivant"));
    expect(row).toBeDefined();
    fireEvent.click(required(row));
    await waitFor(() => {
      expect(bus.queries("GetReportSnapshot").at(-1)?.request.payload.report_id).toBe(second);
    });
    if (late)
      await act(async () => {
        await Promise.resolve();
        finish(confirmation("asset-A"));
      });
    expect(row).toHaveAttribute("aria-pressed", "true");
    expect(screen.queryByTestId("report-dam-publish-status")?.textContent ?? "").not.toContain(
      "asset-A",
    );
  },
);

it("V1-025 / the actual report command must not address the report as if it were the mission", async () => {
  const { requests } = await session();
  await act(async () => {
    await Promise.resolve();
    clickIfAvailable(hectorButton);
  });
  expect(requests.map((r) => r.payload.mission_id)).not.toContain(first);
});

it("V1-026 / scoped publication sends the current workspace slug accepted by the BFF", async () => {
  const { requests } = await session();
  await act(async () => {
    await Promise.resolve();
    clickIfAvailable(damButton);
  });
  expect(requests[0]?.payload.dam_workspace_id).toBe(workspace);
});

it("V1-027 / while GetReportSnapshot is pending do not submit a skeletal document", async () => {
  const { requests, bus } = await session({ loading: true });
  await act(async () => {
    await Promise.resolve();
    clickIfAvailable(damButton);
    clickIfAvailable(hectorButton);
  });
  await act(async () => {
    await bus.release("GetReportSnapshot");
  });
  expect(requests.map((r) => r.payload.content_markdown)).toEqual([]);
});

function required<T>(value: T | null | undefined): T {
  if (value == null) throw new Error("Missing required test fixture value");
  return value;
}
