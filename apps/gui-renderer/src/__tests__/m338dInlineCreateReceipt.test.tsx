// SPDX-License-Identifier: Apache-2.0
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { App } from "../App";
import { I18nProvider } from "../i18n";
import { ToastProvider } from "../components/ui/ToastProvider";
import { buildInitialReportAst } from "../data/m0Fixtures";
import type { CommandReceipt, GuiCommandInput } from "../ipc/types";
import { FixtureTransport } from "../test/fixtureTransport";

const id = (n: number) => "71000000-0000-4000-8000-" + String(n).padStart(12, "0");
const PROJ_A = id(1);
const FOREIGN = id(99);
const q = (result: unknown) => ({ result, request_id: id(6) });

function makeReceipt(c: GuiCommandInput, overrides: Partial<CommandReceipt> = {}): CommandReceipt {
  return {
    command_id: c.command_id,
    receipt_id: id(7),
    state: "completed",
    aggregate_id: c.aggregate_id,
    event_cursor: { stream_id: id(8), sequence: 9 },
    accepted_at: "2027-01-01T00:00:00Z",
    new_revision: 1,
    operation_id: null,
    ...overrides,
  };
}

const originalHref = location.href;

beforeEach(() => {
  sessionStorage.clear();
  history.replaceState(null, "", "/overview?tour=off");
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>(() => Promise.resolve(Response.json({}))),
  );
});

afterEach(() => {
  history.replaceState(null, "", originalHref);
  sessionStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function mountWithCreateProject(
  handler: (c: GuiCommandInput) => CommandReceipt,
): Promise<FixtureTransport> {
  const blank = q({ items: [] });
  const transport = new FixtureTransport({
    stream: { cursor: { stream_id: id(7), sequence: 1 } },
    queries: {
      GetDaemonStatus: q({ mode: "ready" }),
      GetOverview: q({ mode: "ready", projects_count: 1 }),
      ListProjects: q([{ project_id: PROJ_A, name: "Atelier", revision: 2 }]),
      ListWorkspaces: blank,
      ListWorktrees: blank,
      ListAgents: q([]),
      ListConversations: blank,
      ListGoals: blank,
      ListMissions: blank,
      ListWorkflows: blank,
      ListRuns: blank,
      ListProviderProfiles: q({ profiles: [], next_after_profile_id: null }),
      GetProject: (r) =>
        q({
          project_id: r.project_id,
          name: "Atelier",
          revision: 2,
          sources: [],
          repositories: [],
        }),
      GetHealth: q({ status: "healthy", mode: "ready", dead_letter_count: 0 }),
      InspectRecovery: blank,
      ListGuidedTemplates: blank,
    },
    commands: { CreateProject: handler },
    markdown: buildInitialReportAst(),
  });
  render(
    <I18nProvider>
      <ToastProvider>
        <App demoMode={false} transport={transport} />
      </ToastProvider>
    </I18nProvider>,
  );
  await waitFor(() => {
    expect(screen.getByTestId("shell-context-trigger")).toHaveTextContent("Atelier");
  });
  return transport;
}

it.each([
  ["foreign command_id", { command_id: FOREIGN }],
  ["foreign aggregate_id", { aggregate_id: FOREIGN }],
] as const)(
  "M338-UNL-D043 · inline CreateProject rejects completed receipt with %s and preserves intent for idempotent retry",
  async (_label, badReceiptFields) => {
    let calls = 0;
    const transport = await mountWithCreateProject((c) => {
      calls += 1;
      return calls === 1 ? makeReceipt(c, badReceiptFields) : makeReceipt(c);
    });

    fireEvent.click(screen.getByTestId("shell-context-trigger"));
    fireEvent.click(screen.getByTestId("topbar-new-project-trigger"));
    const input = await screen.findByTestId("topbar-inline-project-input");
    fireEvent.change(input, { target: { value: "Nouveau lot" } });
    await act(async () => {
      fireEvent.click(screen.getByTestId("topbar-inline-project-submit"));
      await Promise.resolve();
    });

    // Foreign receipt must keep the inline form open and not select the unconfirmed project.
    expect(screen.getByTestId("topbar-inline-project-input")).toBeInTheDocument();
    expect(sessionStorage.getItem("ovpt-unleash:active-project:/")).not.toBe(
      transport.commands("CreateProject")[0]?.request.aggregate_id,
    );

    // Retrying submits the exact same command_id and aggregate_id, then closes and selects on match.
    await act(async () => {
      fireEvent.click(screen.getByTestId("topbar-inline-project-submit"));
      await Promise.resolve();
    });
    const issued = transport.commands("CreateProject");
    expect(issued).toHaveLength(2);
    expect(issued[1]?.request.command_id).toBe(issued[0]?.request.command_id);
    expect(issued[1]?.request.aggregate_id).toBe(issued[0]?.request.aggregate_id);
    await waitFor(() => {
      expect(screen.queryByTestId("topbar-inline-project-input")).toBeNull();
    });
  },
);
