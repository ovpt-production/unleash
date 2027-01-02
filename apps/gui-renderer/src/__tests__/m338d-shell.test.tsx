// SPDX-License-Identifier: Apache-2.0
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { App } from "../App";
import { I18nProvider } from "../i18n";
import { ToastProvider } from "../components/ui/ToastProvider";
import { buildInitialReportAst } from "../data/m0Fixtures";
import { createWebTransportAdapter } from "../ipc/webBridge";
import type { GuiCommandInput, CommandReceipt } from "../ipc/types";
import { FixtureTransport, type FixtureConfig } from "../test/fixtureTransport";
const id = (n: number) => "70000000-0000-4000-8000-" + String(n).padStart(12, "0");
const A = id(1),
  B = id(2),
  workA = id(3),
  workB = id(4);
const projects = [
  { project_id: A, name: "Papeterie", revision: 4 },
  { project_id: B, name: "Ventes été", revision: 3 },
];
const workspaces = [
  {
    workspace_id: workA,
    project_id: A,
    repo_id: id(8),
    root_path: "/demo/atelier",
    status: "active",
  },
  {
    workspace_id: workB,
    project_id: B,
    repo_id: id(9),
    root_path: "/demo/archives",
    status: "active",
  },
];
const connection = "ovpt-unleash:active-project:/",
  work = "ovpt-unleash:active-workspace:/";
const q = (result: unknown) => ({ result, request_id: id(6) });
function receipt(c: GuiCommandInput, state: CommandReceipt["state"] = "completed"): CommandReceipt {
  return {
    command_id: c.command_id,
    receipt_id: id(7),
    state,
    aggregate_id: c.aggregate_id,
    event_cursor: { stream_id: id(8), sequence: 9 },
    accepted_at: "2027-01-01T00:00:00Z",
    new_revision: 1,
    operation_id: null,
  };
}
const original = location.href;
beforeEach(() => {
  sessionStorage.clear();
  history.replaceState(null, "", "/overview?tour=off");
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>(() => Promise.resolve(Response.json({}))),
  );
});
afterEach(() => {
  history.replaceState(null, "", original);
  sessionStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
function narrow() {
  vi.stubGlobal("matchMedia", (query: string) => ({
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    addListener: vi.fn(),
    removeListener: vi.fn(),
    dispatchEvent: () => true,
    onchange: null,
    media: query,
    matches: query.includes("max-width"),
  }));
}
function bus(config: FixtureConfig = {}) {
  const blank = q({ items: [] });
  return new FixtureTransport({
    stream: { cursor: { stream_id: id(7), sequence: 1 } },
    queries: {
      GetDaemonStatus: q({ mode: "ready" }),
      GetOverview: q({ mode: "ready", projects_count: 2 }),
      ListProjects: q(projects),
      ListWorkspaces: q({ items: workspaces }),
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
          name: "Papeterie",
          revision: 3,
          sources: [],
          repositories: [],
          primary_root_path: "/demo/atelier",
        }),
      GetHealth: q({ status: "healthy", mode: "ready", dead_letter_count: 0 }),
      InspectRecovery: blank,
      ListGuidedTemplates: blank,
      ...config.queries,
    },
    commands: config.commands ?? {},
    markdown: config.markdown ?? buildInitialReportAst(),
  });
}
function panel(transport: FixtureTransport, demo = false) {
  return render(
    <I18nProvider>
      <ToastProvider>
        <App
          demoMode={demo}
          transport={transport}
          agentCount={20}
          eventTotalCount={10}
          diffLineCount={15}
        />
      </ToastProvider>
    </I18nProvider>,
  );
}
const el = (s: string) => screen.getByTestId(s);
const field = (s: string, value: string) => fireEvent.change(el(s), { target: { value } });
const hit = (s: string) => fireEvent.click(el(s));
const top = "shell-context-trigger",
  menu = "topbar-nav-menu-btn";
async function home(t: FixtureTransport) {
  const h = panel(t);
  await waitFor(() => {
    expect(el(top)).toHaveTextContent("Papeterie");
  });
  return h;
}
async function choose(id: string, label: RegExp) {
  const user = userEvent.setup();
  await user.click(el(id + "-toggle"));
  await user.click(await screen.findByRole("option", { name: label }));
}
const trigger = "topbar-new-project-trigger",
  inlineName = "topbar-inline-project-input",
  submit = "topbar-inline-project-submit";
async function createInline(t: FixtureTransport) {
  await home(t);
  hit(top);
  hit(trigger);
  expect(el(submit)).toBeDisabled();
  field(inlineName, "  Papeterie été  ");
  await act(async () => {
    hit(submit);
    await Promise.resolve();
  });
}
it("SH01 · La création rapide respecte le contrat exact du daemon jusque dans le corps sérialisé par le transport Web", async () => {
  const bodies: GuiCommandInput[] = [];
  const web = createWebTransportAdapter({
    fetchImpl: (url, opts) => {
      expect(typeof url === "string" ? url : url instanceof URL ? url.href : url.url).toContain(
        "/api/v1/command/CreateProject",
      );
      if (typeof opts?.body !== "string") throw new Error("Missing serialized command");
      const parsed = JSON.parse(opts.body) as GuiCommandInput;
      bodies.push(parsed);
      return Promise.resolve(Response.json(receipt(parsed)));
    },
  });
  const t = bus({ commands: { CreateProject: (r) => web.submitCommand("CreateProject", r) } });
  await createInline(t);
  expect(bodies).toHaveLength(1);
  const first = bodies[0];
  if (!first) throw new Error("Missing CreateProject");
  expect(first.project_id).toBe(first.aggregate_id);
  expect(first.expected_revision).toBe(0);
  expect(first.payload.name).toBe("Papeterie été");
  // CreateProjectPayload, crates/unleash-daemon/src/ipc/core_admin.rs:1227.
  expect(
    Object.keys(first.payload).filter((k) => !["name", "weight", "workspace_slug"].includes(k)),
  ).toEqual([]);
});
for (const [code, status] of [
  ["SH02", "rejected"],
  ["SH03", "blocked"],
] as const) {
  it(code + " · Une création " + status + " doit préserver le formulaire initial", async () => {
    const t = bus({ commands: { CreateProject: (r) => receipt(r, status) } });
    await createInline(t);
    expect(t.commands("CreateProject")).toHaveLength(1);
    expect([
      screen.queryByTestId(inlineName) !== null,
      el("app-live-status").textContent.includes("créé et sélectionné"),
    ]).toEqual([true, false]);
    expect(el(inlineName)).toHaveValue("  Papeterie été  ");
    expect(el("app-live-status").textContent).not.toContain("créé et sélectionné");
  });
}
it("SH04 · Un refus transport laisse l’opérateur corriger le nom ou fermer l’éditeur sans renvoi", async () => {
  const t = bus({
    commands: {
      CreateProject: () => {
        throw new Error("Nom à corriger");
      },
    },
  });
  await createInline(t);
  expect(el(inlineName)).toHaveValue("  Papeterie été  ");
  expect(el("top-bar-alert-item-l686")).toHaveTextContent("Nom à corriger");
  hit("top-bar-btn-inline-project-cancel");
  expect(screen.queryByTestId(inlineName)).toBeNull();
  expect(t.commands("CreateProject")).toHaveLength(1);
});
it("SH05 · La création acceptée ouvre le projet seulement après mutation et relecture de son contexte", async () => {
  const list = [...projects];
  const t = bus({
    queries: { ListProjects: () => q([...list]) },
    commands: {
      CreateProject: (r) => {
        list.push({ project_id: r.aggregate_id, name: String(r.payload.name), revision: 1 });
        return receipt(r);
      },
    },
  });
  t.hold("CreateProject");
  await createInline(t);
  expect(el(submit)).toBeDisabled();
  fireEvent.submit(el("topbar-inline-create-project-form"));
  expect(t.commands("CreateProject")).toHaveLength(1);
  await act(() => t.release("CreateProject"));
  await waitFor(() => {
    expect(el(top)).toHaveTextContent("Papeterie été");
  });
  expect(sessionStorage.getItem(connection)).toBe(
    t.commands("CreateProject")[0]?.request.aggregate_id,
  );
  expect(screen.queryByTestId("shell-context-popover")).toBeNull();
});
it("SH06 · Basculer le dossier Git, le projet puis recharger restitue exactement le contexte choisi", async () => {
  const t = bus();
  const h = await home(t);
  hit(top);
  await choose("topbar-git-folder-field", /atelier/);
  expect(sessionStorage.getItem(work)).toContain(workA);
  if (!screen.queryByTestId("shell-context-popover")) hit(top);
  await choose("top-bar-field-active-project", /Ventes été/);
  await waitFor(() => {
    expect(el(top)).toHaveTextContent("Ventes été");
  });
  expect(sessionStorage.getItem(work)).toBeNull();
  if (!screen.queryByTestId("shell-context-popover")) hit(top);
  await choose("topbar-git-folder-field", /archives/);
  expect(sessionStorage.getItem(work)).toContain(workB);
  h.unmount();
  panel(bus());
  await waitFor(() => {
    expect(el(top)).toHaveTextContent("Ventes été");
    expect(el(top)).toHaveTextContent("archives");
  });
  expect(location.search).not.toContain(workA);
});
it("SH07 · Le menu mobile bascule de dossier, revient à la racine et sépare le projet suivant", async () => {
  narrow();
  const t = bus();
  await home(t);
  hit(menu);
  await screen.findByTestId("mobile-drawer-context-controls");
  await choose("app-field-git-folder-label", /atelier/);
  expect(sessionStorage.getItem(work)).toContain(workA);
  if (!screen.queryByTestId("mobile-drawer-context-controls")) hit(menu);
  await choose("app-field-git-folder-label", /racine/i);
  expect(sessionStorage.getItem(work)).toBeNull();
  if (!screen.queryByTestId("mobile-drawer-context-controls")) hit(menu);
  await choose("app-field-active-project", /Ventes été/);
  expect(sessionStorage.getItem(connection)).toBe(B);
  expect(sessionStorage.getItem(work)).toBeNull();
  if (!screen.queryByTestId("mobile-drawer-context-controls")) hit(menu);
  hit("shell-nav-close-btn");
  await waitFor(() => {
    expect(screen.queryByTestId("mobile-drawer-context-controls")).toBeNull();
  });
});
it("SH08 · Créer depuis le menu mobile rend l’éditeur visible et ferme le volet", async () => {
  narrow();
  const t = bus();
  await home(t);
  hit(menu);
  fireEvent.click(await screen.findByTestId("mobile-drawer-create-project"));
  await waitFor(() => {
    expect(screen.queryByTestId("mobile-drawer-context-controls")).toBeNull();
  });
  expect(await screen.findByTestId("overview-project-controls-input-item-l886")).toHaveFocus();
  expect(t.commands("CreateProject")).toHaveLength(0);
});
it("SH09 · Ouvrir puis quitter la sélection du dossier Git au clavier n’écrit rien", async () => {
  narrow();
  const t = bus();
  await home(t);
  hit(menu);
  fireEvent.click(await screen.findByTestId("mobile-drawer-add-workspace"));
  await screen.findByTestId("topbar-workspace-add-modal");
  expect(t.queries("GetProject").at(-1)?.request.project_id).toBe(A);
  await userEvent.setup().keyboard("{Escape}");
  await waitFor(() => {
    expect(screen.queryByTestId("topbar-workspace-add-modal")).toBeNull();
  });
  expect(t.calls.filter((c) => c.method === "submitCommand")).toHaveLength(0);
});
it("SH10 · Une sélection disparue est signalée, effacée du stockage et le bandeau peut se fermer", async () => {
  sessionStorage.setItem(connection, id(99));
  const t = bus();
  await home(t);
  await screen.findByTestId("restored-context-fallback-notice");
  hit("app-btn-close-5");
  expect(screen.queryByTestId("restored-context-fallback-notice")).toBeNull();
  expect(sessionStorage.getItem(connection)).not.toBe(id(99));
  expect(el(top)).toHaveTextContent("Papeterie");
});
it("SH11 · Fermer puis rouvrir une adresse inconnue, revenir à l’accueil et aller au contenu", async () => {
  history.replaceState(null, "", "/route-absente?tour=off");
  const t = bus();
  const h = await home(t);
  await screen.findByTestId("unknown-route-banner");
  hit("app-btn-close-6");
  expect(screen.queryByTestId("unknown-route-banner")).toBeNull();
  h.unmount();
  history.replaceState(null, "", "/route-absente?tour=off");
  await home(bus());
  hit("app-btn-open-chat");
  await waitFor(() => {
    expect(location.pathname).toBe("/overview");
  });
  hit("skip-to-main");
  expect(document.activeElement?.id).toBe("main-content");
});
it("SH12 · Après une erreur de rendu de démonstration le bouton actualise le rapport et le message d’état", async () => {
  let count = 0;
  const ast = buildInitialReportAst();
  const t = bus({
    markdown: () => {
      if (++count === 1) throw new Error("Aperçu indisponible");
      return ast;
    },
  });
  panel(t, true);
  fireEvent.click(await screen.findByTestId("global-health-pill"));
  const button = await screen.findByTestId("app-btn-refresh-render");
  fireEvent.click(button);
  await waitFor(() => {
    expect(el("app-live-status")).toHaveTextContent("Aperçu indisponible");
  });
  fireEvent.click(button);
  await waitFor(() => {
    expect(el("app-live-status")).toHaveTextContent(String(ast.total_nodes));
  });
  expect(t.calls.filter((c) => c.method === "renderMarkdownAst")).toHaveLength(2);
});
it("SH13 · La palette appelle la création de projet et revient à la bonne rubrique", async () => {
  const t = bus();
  await home(t);
  hit("topbar-command-palette-btn");
  fireEvent.click(await screen.findByTestId("command-palette-create-project"));
  await waitFor(() => {
    expect(screen.queryByTestId("command-palette-dialog")).toBeNull();
  });
  expect(await screen.findByTestId("overview-project-controls-input-item-l886")).toHaveFocus();
  expect(t.commands("CreateProject")).toHaveLength(0);
});
it("SH14 · La navigation au clavier et le rail ouvrent la même vue puis restituent la précédente", async () => {
  const t = bus();
  await home(t);
  const first = el("shell-nav-tab-overview");
  first.focus();
  fireEvent.keyDown(first, { key: "ArrowDown" });
  expect(document.activeElement).not.toBe(first);
  hit("shell-nav-tab-workflows");
  await waitFor(() => {
    expect(location.pathname).toBe("/workflows");
  });
  expect(el("shell-nav-tab-workflows")).toHaveAttribute("aria-selected", "true");
  hit("shell-nav-tab-overview");
  expect(location.pathname).toBe("/overview");
  expect(el("shell-nav-tab-overview")).toHaveAttribute("aria-selected", "true");
});
it("SH15 · La visite demandée depuis le volet mobile progresse puis rend la main au clavier", async () => {
  narrow();
  const t = bus();
  await home(t);
  hit(menu);
  fireEvent.click(await screen.findByTestId("mobile-drawer-tour-trigger"));
  const counter = await screen.findByTestId("ovpt-tour-step-counter");
  const initial = counter.textContent;
  hit("ovpt-tour-next");
  await waitFor(() => {
    expect(el("ovpt-tour-step-counter").textContent).not.toBe(initial);
  });
  hit("ovpt-tour-prev");
  expect(el("ovpt-tour-step-counter").textContent).toBe(initial);
  hit("ovpt-tour-close");
  await waitFor(() => {
    expect(screen.queryByTestId("ovpt-guided-tour")).toBeNull();
  });
  expect(screen.queryByTestId("mobile-drawer-context-controls")).toBeNull();
});
it("SH16 · Le tour reste disponible après fermeture au clavier et peut être ignoré explicitement", async () => {
  const t = bus();
  await home(t);
  hit("topbar-tour-trigger");
  await screen.findByTestId("ovpt-guided-tour");
  await userEvent.setup().keyboard("{Escape}");
  await waitFor(() => {
    expect(screen.queryByTestId("ovpt-guided-tour")).toBeNull();
  });
  hit("topbar-tour-trigger");
  fireEvent.click(await screen.findByTestId("ovpt-tour-skip"));
  expect(screen.queryByTestId("ovpt-guided-tour")).toBeNull();
});
it("SH17 · Le volet des dossiers peut se fermer par son bouton sans ajouter de source", async () => {
  const t = bus();
  await home(t);
  hit(top);
  fireEvent.click(await screen.findByTestId("topbar-add-workspace-trigger"));
  await screen.findByTestId("topbar-workspace-add-modal");
  fireEvent.click(await screen.findByTestId("workspace-add-form-btn-close-2"));
  await waitFor(() => {
    expect(screen.queryByTestId("topbar-workspace-add-modal")).toBeNull();
  });
  expect(t.calls.filter((c) => c.method === "submitCommand")).toHaveLength(0);
});
it("SH18 · Ouvrir le terminal depuis la palette abandonne le filtre du journal", async () => {
  history.replaceState(null, "", "/overview?activitySection=journal&tour=off");
  const t = bus();
  await home(t);
  hit("topbar-command-palette-btn");
  fireEvent.click(await screen.findByTestId("command-palette-open-terminals"));
  await waitFor(() => {
    expect(location.pathname).toBe("/activity");
  });
  expect(new URL(location.href).searchParams.get("activitySection")).not.toBe("journal");
  expect(screen.queryByTestId("command-palette-dialog")).toBeNull();
});
it("SH19 · La palette publique fait passer à la vue des différences sans démarrer de commande", async () => {
  const t = bus();
  await home(t);
  hit("topbar-command-palette-btn");
  fireEvent.click(await screen.findByTestId("command-palette-open-diff"));
  await waitFor(() => {
    expect(location.pathname).toBe("/workspaces");
  });
  expect(el("shell-nav-tab-workspaces")).toHaveAttribute("aria-selected", "true");
  expect(t.calls.filter((c) => c.method === "submitCommand")).toHaveLength(0);
});
it("SH20 · Une fermeture au clavier du menu mobile rend le focus au déclencheur", async () => {
  narrow();
  const t = bus();
  await home(t);
  const trigger = el(menu);
  trigger.focus();
  fireEvent.click(trigger);
  await screen.findByTestId("mobile-drawer-context-controls");
  await userEvent.setup().keyboard("{Escape}");
  await waitFor(() => {
    expect(screen.queryByTestId("mobile-drawer-context-controls")).toBeNull();
  });
  expect(document.activeElement === trigger).toBe(true);
});
it("SH21 · La création répétée après une absence de réponse ne doit pas produire deux identifiants pour la même intention", async () => {
  const t = bus({
    commands: {
      CreateProject: () => {
        throw Object.assign(new Error("Confirmation non reçue"), { code: "OutcomeUnknown" });
      },
    },
  });
  await createInline(t);
  await act(async () => {
    hit(submit);
    await Promise.resolve();
  });
  const requests = t.commands("CreateProject").map((c) => c.request);
  expect(new Set(requests.map((r) => r.command_id)).size).toBe(1);
  expect(new Set(requests.map((r) => r.aggregate_id)).size).toBe(1);
});
it("SH22 · Retirer une ancienne sélection de dossier absent ne modifie pas le projet conservé", async () => {
  sessionStorage.setItem(connection, A);
  sessionStorage.setItem(work, JSON.stringify({ projectId: A, workspaceId: id(93) }));
  const t = bus();
  await home(t);
  await screen.findByTestId("restored-context-fallback-notice");
  expect(sessionStorage.getItem(connection)).toBe(A);
  expect(sessionStorage.getItem(work)).toBeNull();
  hit("app-btn-close-5");
  expect(screen.queryByTestId("restored-context-fallback-notice")).toBeNull();
});
