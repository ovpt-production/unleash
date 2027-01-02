// SPDX-License-Identifier: Apache-2.0
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AutomationDataTools } from "../components/workflows/AutomationDataTools";
import { FixtureTransport } from "../test/fixtureTransport";
import { createWebTransportAdapter } from "../ipc/webBridge";
import type { CommandReceipt, GuiCommandInput, TransportAdapter } from "../ipc/types";

const first = "72000000-0000-4000-8000-000000000001";
const second = "72000000-0000-4000-8000-000000000002";
const revision = "automation-data-tools-input-item-l2512";
const raw = "automation-data-tools-input-item-l2109";
const local = "automation-data-tools-input-item-l1912";
const save = "automation-data-tools-btn-enregistrer-revision-csv-cor";
const reload = "csv-revision-reload-button";
const sheet = "id,qty,currency\nA,2,EUR\n";
const query = (result: unknown) => ({ result, request_id: first });
function receipt(cmd: GuiCommandInput): CommandReceipt {
  return {
    command_id: cmd.command_id,
    receipt_id: second,
    aggregate_id: cmd.aggregate_id,
    accepted_at: "2027-01-01T10:00:00Z",
    event_cursor: { stream_id: second, sequence: 1 },
    state: "completed",
    operation_id: null,
    new_revision: 1,
  };
}
function bus() {
  return new FixtureTransport({
    queries: {
      SearchAutomations: query([]),
      GetProject: ({ project_id }) =>
        query({ project_id, name: "Comptabilité", sources: [], repositories: [] }),
      GetAutomationDataRevision: ({ payload }) =>
        query({ data_revision_id: payload.data_revision_id, row_count: 7 }),
    },
    commands: { ImportAutomationData: receipt },
  });
}
function view(transport: TransportAdapter, projectId = first) {
  return (
    <AutomationDataTools
      transport={transport}
      projectId={projectId}
      setAutomationId={() => {}}
      template="template.reconcile-csv"
      goal="Factures"
      parameters={{}}
      modelPolicy="forbidden"
    />
  );
}
const set = (key: string, value: string) => {
  fireEvent.change(screen.getByTestId(key), { target: { value } });
};
const click = async (key: string) => {
  await act(async () => {
    fireEvent.click(screen.getByTestId(key));
    await Promise.resolve();
  });
};
beforeEach(() => {
  window.sessionStorage.clear();
  window.history.replaceState(null, "", "/workflows?tab=automations");
});
afterEach(() => {
  vi.restoreAllMocks();
});

it.each([false, true])(
  "C004 / changing a revision in flight must leave reload usable (change=%s)",
  async (change) => {
    const transport = bus();
    render(view(transport));
    set(revision, "data-A");
    transport.hold("GetAutomationDataRevision");
    await click(reload);
    expect(screen.getByTestId(reload)).toBeDisabled();
    if (change) set(revision, "data-B");
    await act(async () => {
      await transport.release("GetAutomationDataRevision");
    });
    if (!change) {
      expect(await screen.findByTestId("csv-revision-summary")).toHaveTextContent("7");
      return;
    }
    expect(screen.queryByTestId("csv-revision-summary")).toBeNull();
    expect(screen.getByTestId(reload)).toBeEnabled();
    await click(reload);
    expect(
      transport
        .queries("GetAutomationDataRevision")
        .map((request) => request.request.payload.data_revision_id),
    ).toEqual(["data-A", "data-B"]);
  },
);

it.each(["pasted", "in-flight file"] as const)(
  "C005 / project B cannot submit project A's %s CSV",
  async (origin) => {
    const transport = bus();
    const h = render(view(transport));
    let done: (text: string) => void = () => {};
    const pending = new Promise<string>((resolve) => {
      done = resolve;
    });
    if (origin === "pasted") set(raw, sheet);
    else {
      const file = new File([""], "facture été.csv", { type: "text/csv" });
      Object.defineProperty(file, "text", { value: () => pending });
      fireEvent.change(screen.getByTestId(local), { target: { files: [file] } });
      expect(screen.getByTestId("csv-file-reading-status")).toBeInTheDocument();
    }
    h.rerender(view(transport, second));
    await act(async () => {
      done(sheet);
      await pending;
    });
    if (screen.queryByTestId(save)) await click(save);
    expect(
      transport.commands("ImportAutomationData").map((call) => call.request.project_id),
    ).not.toContain(second);
  },
);

it.each([5000, 1048576])(
  "C006 / compare real serialized import length with Web command limit (body %i)",
  async (chars) => {
    // crates/unleash-gui-core/src/inputs.rs:14 and unleash-web/src/server.rs:5457.
    const limit = 1024 * 1024;
    const lengths: number[] = [];
    const transport = createWebTransportAdapter({
      fetchImpl: (url, opts) => {
        const path = typeof url === "string" ? url : url instanceof URL ? url.href : url.url;
        if (path.endsWith("/ImportAutomationData")) {
          const body = typeof opts?.body === "string" ? opts.body : "";
          lengths.push(new TextEncoder().encode(body).length);
          return Promise.resolve(
            lengths.at(-1) === undefined || body.length > limit
              ? Response.json({ status: 413 }, { status: 413 })
              : Response.json(receipt(JSON.parse(body) as GuiCommandInput)),
          );
        }
        return Promise.resolve(
          Response.json(
            query(path.endsWith("GetProject") ? { project_id: first, name: "Comptabilité" } : []),
          ),
        );
      },
    });
    render(view(transport));
    const csv = "id,qty,currency,note\nA,1,EUR," + "x".repeat(chars) + "\n";
    set(raw, csv);
    await click(save);
    if (chars < limit) expect(lengths).toHaveLength(1);
    expect(lengths.filter((length) => length > limit)).toEqual([]);
  },
);

it.each(["completed", "repeated", "max"] as const)(
  "C007 / a repeated catalogue cursor is an incomplete page (%s)",
  async (mode) => {
    let calls = 0;
    const transport = new FixtureTransport({
      queries: {
        GetProject: query({ project_id: first, name: "Atelier" }),
        SearchAutomations: ({ payload }) => {
          if (payload.status === "draft") return query({ items: [] });
          calls += 1;
          return query({
            items: [
              { automation_id: "analyse", status: "published", version: calls, mode: "replay" },
            ],
            next_cursor:
              mode === "completed" && calls > 1
                ? null
                : mode === "max"
                  ? "off:" + String(calls)
                  : "off:1",
          });
        },
      },
    });
    render(view(transport));
    await waitFor(() => {
      expect(calls).toBe(mode === "max" ? 20 : 2);
    });
    const warning =
      screen.queryByTestId("automation-catalog-truncated-warning") ??
      screen.queryByTestId("automation-catalog-error");
    expect(Boolean(warning)).toBe(mode !== "completed");
  },
);

it("C008 / the draft selector must load or disclose remaining matches", async () => {
  const transport = new FixtureTransport({
    queries: {
      GetProject: query({ project_id: first, name: "Atelier" }),
      SearchAutomations: ({ payload }) =>
        query(
          payload.status !== "draft"
            ? []
            : {
                items: [
                  {
                    draft_id: first,
                    automation_id: "analyse",
                    name: "Analyse",
                    status: "draft",
                    version: 1,
                  },
                ],
                next_cursor: payload.opaque_cursor ? null : "off:1",
              },
        ),
    },
  });
  render(view(transport));
  await act(async () => {
    await Promise.resolve();
  });
  const requests = transport.queries("SearchAutomations").map((entry) => entry.request.payload);
  expect(requests.some((p) => p.status === "draft")).toBe(true);
  const controls = screen.getByTestId(
    "automation-data-tools-field-brouillon-a-evaluer-ou-publi-input",
  );
  fireEvent.focus(controls);
  const disclosed =
    /autres brouillons|liste (?:incomplète|partielle)|page suivante|plus de brouillons/i.test(
      document.body.textContent,
    );
  expect(requests.some((p) => p.opaque_cursor === "off:1") || disclosed).toBe(true);
});

it("control / invalid file replaces no edit and a valid retry can be saved", async () => {
  const transport = bus();
  render(view(transport));
  set(raw, sheet);
  const file = new File([], "données.csv");
  Object.defineProperty(file, "text", {
    value: () => Promise.reject(new Error("Lecture impossible")),
  });
  fireEvent.change(screen.getByTestId(local), { target: { files: [file] } });
  await screen.findByTestId("csv-file-read-error");
  expect(screen.getByTestId(save)).toBeDisabled();
  set(raw, sheet.replace("A,2", "A,3"));
  await click(save);
  expect(transport.commands("ImportAutomationData")[0]?.request.payload.source).toMatchObject({
    csv_utf8: sheet.replace("A,2", "A,3"),
  });
});
