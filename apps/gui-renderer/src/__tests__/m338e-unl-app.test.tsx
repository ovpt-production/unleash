// @vitest-environment-options {"url":"https://unleash.airgap.demo.ovpt.ai/overview"}
// SPDX-License-Identifier: Apache-2.0
// L’URL ci-dessus sert uniquement à calculer les destinations. Tout échange est local.
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  OverviewActivity,
  OverviewSystemDetails,
  decodeDaemonStatusSummary,
} from "../spaces/OverviewSignals";
import { App } from "../App";
import { I18nProvider } from "../i18n";
import { ToastProvider } from "../components/ui/ToastProvider";
import { FixtureTransport } from "../test/fixtureTransport";
import { readThemePreference } from "../ipc/uiPreferences";
const id = (n: number) => "80000000-0000-4000-8000-" + String(n).padStart(12, "0");
const A = id(1),
  W = id(2);
const q = (result: unknown) => ({ result, request_id: id(6) }),
  empty = q({ items: [], next_cursor: null });
const doc = {
  project_id: A,
  name: "Papeterie",
  description: "Ventes",
  weight: 1,
  primary_root_path: "/demo",
  sources: [],
  repositories: [],
  revision: 3,
};
const workspace = {
  project_id: A,
  workspace_id: W,
  root_path: "/demo/avril",
  status: "active",
  repo_id: null,
  worktree_id: null,
};
const original = location.href;
beforeEach(() => {
  history.replaceState(null, "", "/overview?tour=off");
  localStorage.clear();
  sessionStorage.clear();
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>(() => Promise.resolve(Response.json({}))),
  );
});
afterEach(() => {
  history.replaceState(null, "", original);
  localStorage.clear();
  sessionStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
function bus(wrong = false) {
  let added = false;
  return new FixtureTransport({
    stream: { cursor: { stream_id: id(4), sequence: 9 } },
    queries: {
      GetDaemonStatus: q({ mode: "ready" }),
      GetOverview: q({ mode: "ready", projects_count: 1 }),
      ListProjects: q([doc]),
      GetProject: q(doc),
      ListWorkspaces: () => q({ items: added ? [workspace] : [] }),
      ListWorktrees: empty,
      ListAgents: q([]),
      GetWorkspace: q(wrong ? { ...workspace, workspace_id: id(77) } : workspace),
      ListGoals: empty,
      ListMissions: empty,
      ListConversations: empty,
      ListProviderProfiles: q({ profiles: [], next_after_profile_id: null }),
      GetHealth: q({ mode: "ready", status: "healthy" }),
      InspectRecovery: empty,
    },
    commands: {
      ReviseProject: (r) => {
        added = true;
        return {
          command_id: r.command_id,
          receipt_id: id(7),
          state: "completed",
          aggregate_id: r.aggregate_id,
          event_cursor: { stream_id: id(8), sequence: 9 },
          accepted_at: "2027-01-01T10:00:00Z",
          new_revision: 4,
          operation_id: null,
          result_ref: "workspace:" + W,
        };
      },
    },
  });
}
function panel(t?: FixtureTransport) {
  return render(
    <I18nProvider>
      <ToastProvider>
        <App {...(t ? { transport: t } : {})} />
      </ToastProvider>
    </I18nProvider>,
  );
}
const get = (s: string) => screen.getByTestId(s),
  hit = (s: string) => fireEvent.click(get(s));
const top = "shell-context-trigger",
  inspector = "inspector-toggle-button",
  close = "app-btn-close";
async function home(t: FixtureTransport) {
  panel(t);
  await waitFor(() => {
    expect(get(top)).toHaveTextContent("Papeterie");
  });
}
it("AP01 · La sélection inspectée conserve le focus jusqu’au bouton de fermeture", async () => {
  const t = bus();
  await home(t);
  hit(inspector);
  const action = await screen.findByTestId(close);
  await waitFor(() => {
    expect(action).toHaveFocus();
  });
  expect(get(inspector)).toHaveAttribute("aria-expanded", "true");
  const user = userEvent.setup();
  await user.tab({ shift: true });
  expect(get("inspector-drawer-panel").contains(document.activeElement)).toBe(true);
  hit(close);
  expect(get(inspector)).toHaveFocus();
  expect(get(inspector)).toHaveAttribute("aria-expanded", "false");
  expect(t.calls.some((c) => c.method === "submitCommand")).toBe(false);
});
it("AP02 · Le volet distingue un clic interne, un clic extérieur et la touche de fermeture", async () => {
  await home(bus());
  hit(inspector);
  fireEvent.pointerDown(get(close));
  expect(get(inspector)).toHaveAttribute("aria-expanded", "true");
  fireEvent.pointerDown(get(top));
  expect(get(inspector)).toHaveAttribute("aria-expanded", "false");
  hit(inspector);
  fireEvent.keyDown(document, { key: "Escape" });
  expect(get(inspector)).toHaveFocus();
  expect(get(inspector)).toHaveAttribute("aria-expanded", "false");
});
it("AP03 · Le lien de retour à une application garde le document, la langue et le projet source sans requête réseau", async () => {
  const target = "https://scribe.airgap.demo.ovpt.ai/doc/fiche-3?lang=en&project=papeterie";
  history.replaceState(null, "", "/overview?from=scribe&return=" + encodeURIComponent(target));
  await home(bus());
  const link = await screen.findByTestId<HTMLAnchorElement>("suite-inbound-return-link");
  let actual = "";
  link.addEventListener(
    "click",
    (event) => {
      event.preventDefault();
      actual = link.href;
    },
    { once: true },
  );
  fireEvent.click(link);
  expect(actual).toBe(target);
  hit("app-btn-close-4");
  expect(screen.queryByTestId("suite-inbound-return-banner")).toBeNull();
});
it("AP04 · Un retour de configuration de modèle peut être ignoré en un clic et n’est pas rejoué à F5", async () => {
  history.replaceState(null, "", "/overview?aiguard_resolved=model&aiguard_ref=fiche&tour=off");
  const t = bus();
  const h = panel(t);
  await screen.findByTestId("aiguard-resolved-banner");
  hit("app-btn-close-3");
  expect(screen.queryByTestId("aiguard-resolved-banner")).toBeNull();
  const url = new URL(location.href);
  expect(url.searchParams.has("aiguard_resolved")).toBe(false);
  expect(url.searchParams.has("aiguard_ref")).toBe(false);
  h.unmount();
  await home(bus());
  expect(screen.queryByTestId("aiguard-resolved-banner")).toBeNull();
});
it("AP05 · Une reprise volontaire après choix de modèle actualise la vue et ferme la notification", async () => {
  history.replaceState(null, "", "/overview?aiguard_resolved=model&tour=off");
  const t = bus();
  await home(t);
  const before = t.queries("ListProjects").length;
  hit("aiguard-resume-action");
  await waitFor(() => {
    expect(t.queries("ListProjects").length).toBeGreaterThan(before);
  });
  expect(screen.queryByTestId("aiguard-resolved-banner")).toBeNull();
  expect(t.calls.some((c) => c.method === "submitCommand")).toBe(false);
});
for (const [code, wrong] of [
  ["AP06", false],
  ["AP07", true],
] as const) {
  it(
    code +
      " · Une modification de dossier vérifie l’identité avant sélection, réponse " +
      (wrong ? "étrangère" : "conforme"),
    async () => {
      const t = bus(wrong);
      await home(t);
      hit(top);
      fireEvent.click(await screen.findByTestId("topbar-add-workspace-trigger"));
      const path = await screen.findByTestId("workspace-add-form-field-chemin-du-dossier-input");
      fireEvent.change(path, { target: { value: workspace.root_path } });
      const before = t.queries("ListWorkspaces").length;
      fireEvent.click(get("workspace-add-form-btn-enregistrer-cet-espace"));
      await waitFor(() => {
        expect(t.queries("GetWorkspace")).toHaveLength(1);
      });
      expect(t.commands("ReviseProject")[0]?.request).toMatchObject({
        project_id: A,
        aggregate_id: A,
        expected_revision: 3,
        payload: { adopt_workspace: { root_path: workspace.root_path } },
      });
      expect(t.queries("GetWorkspace")[0]?.request).toEqual({
        project_id: A,
        payload: { workspace_id: W },
      });
      await waitFor(() => {
        expect(t.queries("ListWorkspaces").length).toBeGreaterThan(before);
      });
      if (wrong) {
        expect(get("topbar-workspace-add-modal")).toBeInTheDocument();
        expect(get(top)).not.toHaveTextContent("avril");
      } else {
        await waitFor(() => {
          expect(get(top)).toHaveTextContent("avril");
        });
        expect(screen.queryByTestId("topbar-workspace-add-modal")).toBeNull();
      }
    },
  );
}
function startup(startOffline = false) {
  let offline = startOffline,
    rounds = 0;
  const scopes: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>((input, init) => {
      const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const path = new URL(raw, location.href).pathname;
      if (path.endsWith("/auth/status")) {
        ++rounds;
        if (offline) return Promise.reject(new Error("Service indisponible"));
        return Promise.resolve(
          Response.json({
            auth_mode: "oidc",
            authenticated: true,
            actor_label: "atelier",
            display_name: "Équipe locale",
            read_only: false,
            csrf_token: null,
            unauthenticated_remote_warning: false,
            remote_mode: true,
            secure_context_required_for_clipboard: false,
            capabilities: { secret_write_only: false, remote_oauth: false },
            data_workspace_scope: {
              workspace_id: "dossier",
              slug: "finance",
              label: "Finance",
              confined: true,
              allow_public_workspace_read: false,
              authorized_workspaces: ["finance", "atelier"],
            },
          }),
        );
      }
      if (path.endsWith("/auth/logout")) return Promise.reject(new Error("Service indisponible"));
      if (path.endsWith("/events"))
        return Promise.resolve(
          new Response(new ReadableStream(), { headers: { "Content-Type": "text/event-stream" } }),
        );
      if (path.includes("/query/"))
        scopes.push(new Headers(init?.headers).get("X-Unleash-Workspace") ?? "");
      const result = path.endsWith("GetDaemonStatus")
        ? { mode: "ready" }
        : path.endsWith("ListProjects")
          ? [doc]
          : path.endsWith("ListProviderProfiles")
            ? { profiles: [], next_after_profile_id: null }
            : { items: [] };
      return Promise.resolve(Response.json(q(result)));
    }),
  );
  return {
    scopes,
    count: () => rounds,
    resume: () => {
      offline = false;
    },
  };
}
it("AP08 · Le thème de l’écran d’attente reste utilisable et la relance rétablit l’accès à la vue courante", async () => {
  const service = startup(true);
  panel();
  await screen.findByTestId("app-btn-retry");
  const current = readThemePreference();
  hit("web-auth-probe-theme-toggle");
  expect(readThemePreference()).not.toBe(current);
  const before = service.count();
  service.resume();
  hit("app-btn-retry");
  await screen.findByTestId(top);
  expect(service.count()).toBeGreaterThan(before);
  expect(screen.queryByTestId("app-btn-retry")).toBeNull();
});
it("AP09 · La sélection de périmètre mobile se propage aux lectures suivantes et reste active après remontage", async () => {
  vi.stubGlobal("matchMedia", (query: string) => ({
    media: query,
    matches: query.includes("max-width"),
    addListener: vi.fn(),
    removeListener: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  }));
  const service = startup();
  const v = panel();
  await screen.findByTestId(top);
  hit("topbar-nav-menu-btn");
  const field = await screen.findByTestId("app-select-mobile-scope-aria");
  expect(field).toHaveValue("finance");
  const before = service.scopes.length;
  fireEvent.change(field, { target: { value: "atelier" } });
  expect(field).toHaveValue("atelier");
  await waitFor(() => {
    expect(service.scopes.slice(before)).toContain("atelier");
  });
  v.unmount();
  panel();
  await screen.findByTestId(top);
  hit("topbar-nav-menu-btn");
  expect(await screen.findByTestId("app-select-mobile-scope-aria")).toHaveValue("atelier");
});
it("AP10 · Un bandeau d’indisponibilité à la sortie peut se fermer sans relancer la demande", async () => {
  startup();
  panel();
  await screen.findByTestId(top);
  hit("remote-actor-badge");
  fireEvent.click(await screen.findByTestId("remote-logout-button"));
  await screen.findByTestId("web-logout-error-banner");
  hit("app-btn-close-2");
  expect(screen.queryByTestId("web-logout-error-banner")).toBeNull();
  expect(get(top)).toBeInTheDocument();
});
it("AP11 · Une fermeture d’inspecteur ne prend pas l’Échap déjà consommé par l’action active", async () => {
  await home(bus());
  hit(inspector);
  const ev = new KeyboardEvent("keydown", { key: "Escape", cancelable: true, bubbles: true });
  ev.preventDefault();
  act(() => {
    get(close).dispatchEvent(ev);
  });
  expect(get(inspector)).toHaveAttribute("aria-expanded", "true");
  hit(close);
  expect(get(inspector)).toHaveAttribute("aria-expanded", "false");
});
it("AP12 · Le récapitulatif de travail conserve la bonne référence lors de la navigation vers son examen", () => {
  const inspect = vi.fn();
  const rows = [
    {
      id: id(78),
      projectId: A,
      reason: "Relire le devis",
      classification: "document",
      state: "approval_required",
      scope: "Avril",
    },
    {
      id: id(79),
      projectId: id(40),
      reason: "Autre dossier",
      classification: "document",
      state: "approval_required",
      scope: "Mai",
    },
  ];
  render(
    <OverviewActivity
      overview={null}
      alerts={{ state: "ready", data: { items: [], nextCursor: null } }}
      recovery={{ state: "ready", data: { actions: rows, blockedRuns: [] } }}
      projects={[]}
      projectId={A}
      refresh={vi.fn()}
      onReviewApprovals={inspect}
      onOpenActivity={vi.fn()}
      onResumeDraft={vi.fn()}
    />,
  );
  const summary = get("overview-signals-disclosure-technical-details");
  fireEvent.click(summary);
  expect(summary.closest("details")).toHaveTextContent(id(78));
  expect(summary.closest("details")).toHaveTextContent("Avril");
  expect(screen.queryByText("Autre dossier")).toBeNull();
  hit("overview-signals-btn-examiner");
  expect(inspect.mock.calls).toEqual([[id(78)]]);
});
it("AP13 · Une erreur de service déplace la reprise de la vue détaillée vers le bloc d’erreur dédié", () => {
  const refresh = vi.fn();
  const view = (ready: boolean) => (
    <OverviewSystemDetails
      daemon={
        ready
          ? {
              state: "ready",
              data: decodeDaemonStatusSummary({ mode: "ready", resync_state: "synced" }),
            }
          : { state: "error", message: "Données indisponibles" }
      }
      overview={null}
      refresh={refresh}
    />
  );
  const h = render(view(true));
  hit("overview-signals-disclosure-details-techniques-du-servic");
  expect(screen.queryByTestId("overview-signals-query-item-l505-retry")).toBeNull();
  h.rerender(view(false));
  expect(screen.queryByTestId("overview-signals-query-item-l505-retry")).toBeNull();
  hit("overview-signals-query-item-l493-retry");
  expect(refresh).toHaveBeenCalledOnce();
  h.rerender(view(true));
  expect(screen.queryByTestId("overview-signals-query-item-l493-retry")).toBeNull();
  expect(get("overview-signals-disclosure-details-techniques-du-servic")).toBeInTheDocument();
});
it("AP14 · La fermeture du bandeau de retour ne doit pas faire revenir le même avis au rechargement", async () => {
  const target = "https://scribe.airgap.demo.ovpt.ai/doc/fiche-3?lang=en";
  history.replaceState(null, "", "/overview?from=scribe&return=" + encodeURIComponent(target));
  const view = panel(bus());
  await screen.findByTestId("suite-inbound-return-banner");
  hit("app-btn-close-4");
  expect(screen.queryByTestId("suite-inbound-return-banner")).toBeNull();
  view.unmount();
  await home(bus());
  expect(screen.queryByTestId("suite-inbound-return-banner") === null).toBe(true);
});
