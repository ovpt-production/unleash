// SPDX-License-Identifier: Apache-2.0
import { useState } from "react";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { HomeConnectionNotice } from "../components/HomeConnectionNotice";
import { HomeDiagnostics, type DiagnosticsProps } from "../components/HomeDiagnostics";
import { HomeDiagnosticsContents } from "../components/HomeDiagnosticsContents";
import { TopBar } from "../components/TopBar";
import { GlobalHealthPill } from "../components/ui/GlobalHealthPill";
import { RuntimeContext, useRuntimeContext } from "../ipc/runtimeContext";
import { decodeDaemonOverview } from "../ipc/connectedProjections";
import { FixtureTransport, type FixtureConfig } from "../test/fixtureTransport";
const id = (n: number) => "76000000-0000-4000-8000-" + String(n).padStart(12, "0");
const A = id(1),
  tree = id(2);
const q = (result: unknown) => ({ result, request_id: id(6) }),
  empty = q({ items: [], next_cursor: null });
function offline(): never {
  throw Object.assign(new Error("Service indisponible"), { code: "Busy" });
}
const list = q({
  items: [
    {
      report_id: id(3),
      title: "Synthèse mai",
      scope: "project",
      status: "complete",
      revision: 5,
      format: "markdown",
    },
  ],
});
const detail = {
  report_id: id(3),
  scope: "project",
  title: "Résultat de mai",
  status: "complete",
  rows: [{ key: "Montants", verdict: "complet", evidence_ref: "Mai" }],
  missing_sources: [],
};
function bus(cfg: FixtureConfig = {}) {
  return new FixtureTransport({
    stream: { cursor: { stream_id: id(4), sequence: 9 } },
    queries: {
      ListReports: list,
      GetReportSnapshot: q(detail),
      ListMissions: empty,
      ListGoals: empty,
      ListProcesses: empty,
      SearchEvents: empty,
      GetWorkspaceDiff: q({ changed: [] }),
      InspectRecovery: q({ items: [], blocked_runs: [] }),
      GetHealth: q({ mode: "ready", status: "healthy", dead_letter_count: 0 }),
      ListProviderProfiles: q({ profiles: [], next_after_profile_id: null }),
      ...cfg.queries,
    },
  });
}
const get = (name: string) => screen.getByTestId(name);
const hit = (name: string) => fireEvent.click(get(name));
function props(t: FixtureTransport, revision: number, onRefresh: () => void): DiagnosticsProps {
  return {
    transport: t,
    status: "connected",
    projectId: A,
    project: null,
    projects: { state: "ready", data: [] },
    workspace: {
      id: id(78),
      projectId: A,
      repoId: null,
      worktreeId: tree,
      rootPath: "/demo/atelier",
    },
    refreshSignal: revision,
    onRefresh,
    overview: {
      state: "ready",
      data: decodeDaemonOverview({
        mode: "ready",
        projects_count: 2,
        active_goals_count: 4,
        active_runs_count: 6,
      }),
    },
    initialReportAst: null,
    demo: null,
    agentTree: { agents: [], selectedAgentId: null, pool: null, onSelectAgent: vi.fn() },
    timeline: { selectedEventId: null, onSelectEvent: vi.fn(), totalEvents: 0 },
  };
}
function Diagnostic({ t, delayed = false }: { t: FixtureTransport; delayed?: boolean }) {
  const [revision, set] = useState(0);
  const value = props(t, revision, () => {
    set((n) => n + 1);
  });
  if (delayed && revision === 0)
    value.overview = { state: "error", message: "Compteurs indisponibles" };
  return <HomeDiagnosticsContents {...value} />;
}
it("HM01 · Le bouton de reprise du service remplace l’erreur par la vue connectée", async () => {
  const t = bus();
  const refresh = vi.fn();
  function Panel() {
    const [ready, set] = useState(false);
    return (
      <HomeConnectionNotice
        status={ready ? "connected" : "disconnected"}
        mode={null}
        disconnectReason="Processus interrompu"
        transport={t}
        refreshSignal={0}
        onOpenActivity={vi.fn()}
        onRefresh={() => {
          refresh();
          set(true);
        }}
      />
    );
  }
  render(<Panel />);
  hit("home-connection-notice-btn-retry");
  await waitFor(() => {
    expect(screen.queryByTestId("connected-home-summary")).toBeNull();
  });
  expect(refresh).toHaveBeenCalledOnce();
});
it("HM02 · Une lecture de reprise en échec se rétablit après actualisation et offre la destination Activité", async () => {
  let n = 0;
  const t = bus({
    queries: {
      InspectRecovery: () =>
        ++n === 1
          ? offline()
          : q({
              restore_requests: [{ restore_id: id(11), backup_id: id(10), state: "waiting" }],
              frozen_scopes: [{ scope: "atelier" }],
            }),
    },
  });
  const open = vi.fn();
  function Panel() {
    const [revision, set] = useState(0);
    return (
      <HomeConnectionNotice
        status="daemon non prêt"
        mode="read_only_recovery"
        transport={t}
        refreshSignal={revision}
        onRefresh={() => {
          set((v) => v + 1);
        }}
        onOpenActivity={open}
      />
    );
  }
  render(<Panel />);
  await screen.findByTestId("recovery-read-error");
  hit("home-connection-notice-btn-actualiser-l-etat");
  expect(
    await screen.findByTestId("home-connection-notice-badge-perimetres-geles"),
  ).toHaveTextContent("1");
  expect(screen.queryByTestId("recovery-read-error")).toBeNull();
  expect(t.queries("InspectRecovery")).toHaveLength(2);
  hit("home-connection-notice-btn-ouvrir-activite-et-sauvegard");
  expect(open).toHaveBeenCalledOnce();
  expect(t.calls.some((c) => c.method === "submitCommand")).toBe(false);
});
it("HM03 · L’ouverture des diagnostics lit le bon projet et le bon dossier puis le repli arrête les lectures", async () => {
  const t = bus();
  const close = vi.fn();
  vi.spyOn(t, "subscribeEvents").mockResolvedValue({
    cursor: { stream_id: id(4), sequence: 9 },
    close,
  });
  const h = render(<HomeDiagnostics {...props(t, 0, vi.fn())} />);
  const toggle = "home-diagnostics-disclosure-etat-du-systeme-et-activite";
  expect(t.queries("ListReports")).toHaveLength(0);
  hit(toggle);
  await waitFor(() => {
    expect(t.queries("ListProcesses")).toHaveLength(1);
  });
  expect(t.queries("ListProcesses")[0]?.request).toEqual({
    project_id: A,
    payload: { worktree_id: tree },
  });
  await waitFor(() => {
    expect(t.queries("GetReportSnapshot")).toHaveLength(1);
  });
  expect(t.queries("GetReportSnapshot")[0]?.request).toEqual({
    project_id: A,
    payload: { report_id: id(3) },
  });
  hit(toggle);
  await waitFor(() => {
    expect(close).toHaveBeenCalled();
  });
  h.rerender(<HomeDiagnostics {...props(t, 1, vi.fn())} />);
  expect(t.queries("ListReports")).toHaveLength(1);
  hit(toggle);
  await waitFor(() => {
    expect(t.queries("ListReports")).toHaveLength(2);
  });
});
it("HM04 · Relire la liste de rapports puis le détail indisponible charge la dernière projection de cette cible", async () => {
  let tries = 0,
    loads = 0;
  const t = bus({
    queries: {
      ListReports: () => (++tries === 1 ? offline() : list),
      GetReportSnapshot: () => (++loads === 1 ? offline() : q(detail)),
    },
  });
  render(<Diagnostic t={t} />);
  await screen.findByTestId("diagnostics-reports-error");
  hit("home-diagnostics-contents-btn-actualiser-les-rapports");
  await screen.findByTestId("diagnostics-report-snapshot-error");
  hit("home-diagnostics-contents-btn-actualiser-les-rapports-2");
  await waitFor(() => {
    expect(screen.queryByTestId("diagnostics-report-snapshot-error")).toBeNull();
  });
  await waitFor(() => {
    expect(t.queries("GetReportSnapshot").length).toBeGreaterThanOrEqual(2);
  });
  expect(t.queries("GetReportSnapshot").every((c) => c.request.payload.report_id === id(3))).toBe(
    true,
  );
  expect(screen.getAllByText(/Résultat de mai/).length).toBeGreaterThan(0);
});
it("HM05 · La relecture des terminaux ne change pas de dossier à la suite d’un échec", async () => {
  let n = 0;
  const t = bus({ queries: { ListProcesses: () => (++n === 1 ? offline() : empty) } });
  render(<Diagnostic t={t} />);
  await screen.findByTestId("diagnostics-terminals-error");
  hit("home-diagnostics-contents-btn-actualiser-les-terminaux");
  await waitFor(() => {
    expect(screen.queryByTestId("diagnostics-terminals-error")).toBeNull();
  });
  expect(t.queries("ListProcesses").map((c) => c.request.payload.worktree_id)).toEqual([
    tree,
    tree,
  ]);
});
it("HM06 · Une relance du panneau en erreur rétablit les compteurs projet, objectif et exécution", () => {
  render(<Diagnostic t={bus()} delayed />);
  hit("home-diagnostics-contents-btn-retry");
  const summary = get("connected-home-summary");
  expect(summary).toHaveTextContent("2 projets");
  expect(summary).toHaveTextContent("Objectifs : 4");
  expect(summary).toHaveTextContent("Exécutions : 6");
});
it("HM07 · Un détail d’un autre rapport ne doit pas apparaître sous la sélection de mai", async () => {
  const t = bus({
    queries: { GetReportSnapshot: q({ ...detail, report_id: id(99), title: "Rapport étranger" }) },
  });
  await act(async () => {
    render(<Diagnostic t={t} />);
    await Promise.resolve();
  });
  expect(t.queries("GetReportSnapshot")[0]?.request.payload.report_id).toBe(id(3));
  expect(screen.queryAllByText(/Rapport étranger/)).toHaveLength(0);
});
it("HM08 · Le panneau de connexion du bandeau garde la valeur du statut après fermeture et réouverture", async () => {
  const props = {
    projects: [],
    workspaces: [],
    projectId: null,
    workspace: null,
    onSelect: vi.fn(),
    onCreate: vi.fn(),
    onMenu: vi.fn(),
    navExpanded: true,
    onPalette: vi.fn(),
    theme: "light" as const,
    onTheme: vi.fn(),
    status: "En cours",
    statusClass: "badge",
    diagnostics: <span>État de mai</span>,
    projectsError: false,
    workspacesError: false,
    liveStatus: "Disponible",
  };
  const h = render(<TopBar {...props} />);
  const open = "connection-popover-trigger";
  hit(open);
  expect(get("connection-popover-panel")).toHaveTextContent("État de mai");
  hit(open);
  expect(screen.queryByTestId("connection-popover-panel")).toBeNull();
  h.rerender(<TopBar {...props} diagnostics={<span>État de juin</span>} />);
  hit(open);
  expect(get("connection-popover-panel")).toHaveTextContent("État de juin");
  fireEvent.keyDown(document, { key: "Escape" });
  await waitFor(() => {
    expect(screen.queryByTestId("connection-popover-panel")).toBeNull();
  });
});
function pill(
  t: FixtureTransport,
  config: { managed?: boolean; disconnected?: boolean; url?: string } = {},
) {
  const reload = vi.fn(),
    wizard = vi.fn(),
    settings = vi.fn();
  function Host() {
    const runtime = useRuntimeContext();
    return (
      <RuntimeContext.Provider
        value={{
          ...runtime,
          allowLocalApiKeys: !config.managed,
          openProviderSettings: settings,
          openProviderWizard: wizard,
          remoteSession: config.url
            ? {
                auth_mode: "oidc",
                authenticated: true,
                actor_label: "atelier",
                csrf_token: null,
                unauthenticated_remote_warning: false,
                remote_mode: true,
                secure_context_required_for_clipboard: false,
                capabilities: { secret_write_only: false, remote_oauth: false },
                ai_guard_providers_url: config.url,
              }
            : null,
        }}
      >
        <GlobalHealthPill
          transport={t}
          connectionState={config.disconnected ? "disconnected" : "connected"}
          enabled
          refreshSignal={0}
          sharedGuardHealth="unknown"
          onReconnect={reload}
        />
      </RuntimeContext.Provider>
    );
  }
  render(<Host />);
  return { reload, wizard, settings };
}
const openPill = () => hit("global-health-pill");
it("HM09 · L’actualisation de l’état général relit le service une seule fois et la fermeture conserve le résumé", async () => {
  const t = bus();
  pill(t);
  openPill();
  await screen.findByTestId("global-health-refresh");
  const n = t.queries("GetHealth").length;
  hit("global-health-refresh");
  await waitFor(() => {
    expect(t.queries("GetHealth")).toHaveLength(n + 1);
  });
  fireEvent.keyDown(get("global-health-refresh"), { key: "Escape" });
  await waitFor(() => {
    expect(screen.queryByTestId("global-health-refresh")).toBeNull();
  });
  expect(get("global-health-pill")).toHaveAttribute("aria-expanded", "false");
});
it("HM10 · La demande de reconnexion ferme le panneau et appelle uniquement la relance de connexion", async () => {
  const t = bus();
  const h = pill(t, { disconnected: true });
  openPill();
  fireEvent.click(await screen.findByTestId("global-health-reconnect"));
  expect(h.reload).toHaveBeenCalledOnce();
  expect(h.wizard).not.toHaveBeenCalled();
  await waitFor(() => {
    expect(screen.queryByTestId("global-health-reconnect")).toBeNull();
  });
});
it("HM11 · Avec zéro profil local le raccourci de modèles ouvre le guide d’ajout", async () => {
  const h = pill(bus());
  openPill();
  fireEvent.click(await screen.findByTestId("global-health-pill-btn-item-l837"));
  expect(h.wizard).toHaveBeenCalledOnce();
  expect(h.settings).not.toHaveBeenCalled();
});
it("HM12 · Avec catalogue géré mais sans URL le bouton ouvre les réglages de modèles", async () => {
  const h = pill(bus(), { managed: true });
  openPill();
  fireEvent.click(await screen.findByTestId("global-health-pill-btn-item-l824"));
  expect(h.settings).toHaveBeenCalledOnce();
  expect(h.wizard).not.toHaveBeenCalled();
});
it("HM13 · Pour un catalogue géré le lien conserve l’adresse du catalogue exact et ferme le panneau", async () => {
  const url = "https://ai-guard.cloud.demo.ovpt.ai/providers";
  const h = pill(bus(), { managed: true, url });
  openPill();
  const a = await screen.findByTestId<HTMLAnchorElement>("global-health-enterprise-providers-link");
  let destination = "";
  a.addEventListener(
    "click",
    (event) => {
      event.preventDefault();
      destination = a.href;
    },
    { once: true },
  );
  fireEvent.click(a);
  expect(destination).toBe(url);
  await waitFor(() => {
    expect(screen.queryByTestId("global-health-enterprise-providers-link")).toBeNull();
  });
  expect(h.wizard).not.toHaveBeenCalled();
});
