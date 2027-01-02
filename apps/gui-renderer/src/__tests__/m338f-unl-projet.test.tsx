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
// Render fixture adapted from m338dInlineCreateReceipt on 90e5170658.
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
  const list = [{ project_id: PROJ_A, name: "Atelier", revision: 2 }];
  const transport = new FixtureTransport({
    stream: { cursor: { stream_id: id(7), sequence: 1 } },
    queries: {
      GetDaemonStatus: q({ mode: "ready" }),
      GetOverview: q({ mode: "ready", projects_count: 1 }),
      ListProjects: () => q([...list]),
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
          name: list.find((item) => item.project_id === r.project_id)?.name ?? "Atelier",
          revision: list.find((item) => item.project_id === r.project_id)?.revision ?? 2,
          sources: [],
          repositories: [],
        }),
      GetHealth: q({ status: "healthy", mode: "ready", dead_letter_count: 0 }),
      InspectRecovery: blank,
      ListGuidedTemplates: blank,
    },
    commands: {
      CreateProject: (r) => {
        const result = handler(r);
        if (
          result.state === "completed" &&
          result.command_id === r.command_id &&
          result.aggregate_id === r.aggregate_id
        ) {
          list.push({ project_id: r.aggregate_id, name: String(r.payload.name), revision: 1 });
        }
        return result;
      },
    },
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

const editor = "topbar-inline-project-input";
const submit = "topbar-inline-project-submit";
const stored = "ovpt-unleash:active-project:/";
const name = "Commande de mai";
async function start(handler: (r: GuiCommandInput) => CommandReceipt) {
  const transport = await mountWithCreateProject(handler);
  fireEvent.click(screen.getByTestId("shell-context-trigger"));
  fireEvent.click(screen.getByTestId("topbar-new-project-trigger"));
  const input = await screen.findByTestId(editor);
  fireEvent.change(input, { target: { value: name } });
  return transport;
}
async function send() {
  const button = screen.getByTestId(submit);
  expect(button).toBeEnabled();
  await act(async () => {
    fireEvent.click(button);
    await Promise.resolve();
  });
}
function fail(code: string, retry_class: string): never {
  throw Object.assign(new Error(code), { code, retry_class });
}
function outcome(t: FixtureTransport) {
  const a = t.commands("CreateProject").map((c) => c.request);
  return {
    requests: a.length,
    commands: new Set(a.map((r) => r.command_id)).size,
    targets: new Set(a.map((r) => r.aggregate_id)).size,
    names: a.map((r) => r.payload.name),
    form: screen.queryByTestId(editor) !== null,
    selected: sessionStorage.getItem(stored) === a.at(-1)?.aggregate_id,
  };
}
it("FJ01 · Un rappel du même nom après deux interruptions réutilise la même commande avant confirmation", async () => {
  let n = 0;
  const t = await start((r) =>
    ++n < 3 ? fail("OutcomeUnknown", "after_reconciliation") : makeReceipt(r),
  );
  await send();
  await send();
  await send();
  expect(outcome(t), JSON.stringify(outcome(t))).toEqual({
    requests: 3,
    commands: 1,
    targets: 1,
    names: [name, name, name],
    form: false,
    selected: true,
  });
});
it("FJ02 · Une réponse temporairement occupée après perte du premier retour conserve l’intention du troisième essai", async () => {
  let n = 0;
  const t = await start((r) => {
    if (++n === 1) return fail("OutcomeUnknown", "after_reconciliation");
    if (n === 2) return fail("ResourceBusy", "after_backoff");
    return makeReceipt(r);
  });
  await send();
  await send();
  expect(outcome(t), JSON.stringify(outcome(t))).toEqual({
    requests: 2,
    commands: 1,
    targets: 1,
    names: [name, name],
    form: true,
    selected: false,
  });
  await send();
  const value = outcome(t);
  expect(value, JSON.stringify(value)).toEqual({
    requests: 3,
    commands: 1,
    targets: 1,
    names: [name, name, name],
    form: false,
    selected: true,
  });
});
it("FJ03 · Après une indisponibilité qui demande un simple délai, la même saisie doit garder ses identifiants", async () => {
  let n = 0;
  const t = await start((r) =>
    ++n === 1 ? fail("ResourceBusy", "after_backoff") : makeReceipt(r),
  );
  await send();
  await send();
  const value = outcome(t);
  expect(value, JSON.stringify(value)).toEqual({
    requests: 2,
    commands: 1,
    targets: 1,
    names: [name, name],
    form: false,
    selected: true,
  });
});
it("FJ04 · Un autre nom après refus définitif prépare une nouvelle commande", async () => {
  let n = 0;
  const t = await start((r) => makeReceipt(r, ++n === 1 ? { state: "rejected" } : {}));
  await send();
  const change = "Ventes mai";
  fireEvent.change(screen.getByTestId(editor), { target: { value: change } });
  await send();
  expect(outcome(t), JSON.stringify(outcome(t))).toEqual({
    requests: 2,
    commands: 2,
    targets: 2,
    names: [name, change],
    form: false,
    selected: true,
  });
});
it.each([
  ["FJ05", "identifiant de reçu vide", { receipt_id: "" }],
  ["FJ06", "révision fractionnaire", { new_revision: 1.75 }],
  ["FJ07", "séquence incohérente", { event_cursor: { stream_id: id(4), sequence: -2 } }],
  ["FJ08", "horodatage vide", { accepted_at: "" }],
] as const)(
  "%s · Un reçu direct terminé avec %s doit conserver le formulaire",
  async (_c, _reason, malformed) => {
    const t = await start((r) => makeReceipt(r, malformed));
    await send();
    const value = outcome(t);
    expect(value, JSON.stringify(value)).toEqual({
      requests: 1,
      commands: 1,
      targets: 1,
      names: [name],
      form: true,
      selected: false,
    });
  },
);
it("FJ09 · Une confirmation complète pour une autre commande conserve le formulaire et le bon projet", async () => {
  const t = await start((r) => makeReceipt(r, { command_id: id(42) }));
  await send();
  expect(outcome(t), JSON.stringify(outcome(t))).toEqual({
    requests: 1,
    commands: 1,
    targets: 1,
    names: [name],
    form: true,
    selected: false,
  });
});
