// SPDX-License-Identifier: Apache-2.0

import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DiffAndReportPanel } from "../components/DiffAndReportPanel";
import { TerminalPanel } from "../components/TerminalPanel";
import { ProjectContext } from "../ipc/projectContext";
import { RuntimeContext, type RuntimeContextValue } from "../ipc/runtimeContext";
import type {
  CommandReceipt,
  GuiCommandInput,
  NativeSecretImportOutcome,
  QueryResponse,
  TransportAdapter,
} from "../ipc/types";
import type { DataWorkspaceScopeStatus, WebAuthStatus } from "../ipc/webBridge";
import { ReportComparison } from "../spaces/ReportComparison";
import { ReportsSpace } from "../spaces/ReportsSpace";
import { SettingsSpace } from "../spaces/SettingsSpace";
import { TerminalsSpace } from "../spaces/TerminalsSpace";
import { BudgetSettings } from "../spaces/settings/BudgetSettings";
import { DisplaySettings } from "../spaces/settings/DisplaySettings";
import { GuardSettings } from "../spaces/settings/GuardSettings";
import { MaintenanceSettings } from "../spaces/settings/MaintenanceSettings";
import { NativeSecretsSettings } from "../spaces/settings/NativeSecretsSettings";
import { BackupsPanel } from "../spaces/terminals/BackupsPanel";
import { decodeReportChoices, decodeReportSnapshot } from "../spaces/reportPresentation";
import { FixtureTransport } from "../test/fixtureTransport";

const PROJECT_A = "11111111-1111-4111-8111-111111111111";
const PROJECT_B = "22222222-2222-4222-8222-222222222222";
const GEN_ID = "33333333-3333-4333-8333-333333333333";
const TERM_A = "44444444-4444-4444-8444-444444444441";
const TERM_B = "44444444-4444-4444-8444-444444444442";
const PROC_A = "55555555-5555-4555-8555-555555555551";
const PROC_B = "55555555-5555-4555-8555-555555555552";
const ACTION_A = "66666666-6666-4666-8666-666666666661";
const ACTION_B = "66666666-6666-4666-8666-666666666662";
const DISPATCH_A = "77777777-7777-4777-8777-777777777771";
const EVIDENCE_OK = "88888888-8888-4888-8888-888888888881";
const EVIDENCE_PURGED = "88888888-8888-4888-8888-888888888882";
const REPORT_1 = "99999999-9999-4999-8999-999999999991";
const REPORT_2 = "99999999-9999-4999-8999-999999999992";
const BACKUP_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1";
const BACKUP_B = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2";
const SECRET_1 = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1";
const SECRET_2 = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2";
const AGENT_1 = "cccccccc-cccc-4ccc-8ccc-ccccccccccc1";

function must<T>(value: T | undefined | null, label = "valeur attendue"): T {
  if (value === undefined || value === null) {
    throw new Error(`Absence inattendue : ${label}`);
  }
  return value;
}

function reply(result: unknown): QueryResponse {
  return {
    request_id: GEN_ID,
    watermark: { stream_id: GEN_ID, sequence: 1 },
    result,
  };
}

function receipt(req: GuiCommandInput, overrides: Partial<CommandReceipt> = {}): CommandReceipt {
  return {
    receipt_id: GEN_ID,
    command_id: req.command_id,
    aggregate_id: req.aggregate_id,
    state: "completed",
    new_revision: req.expected_revision + 1,
    operation_id: null,
    accepted_at: "2026-12-27T10:00:00Z",
    event_cursor: { stream_id: GEN_ID, sequence: 2 },
    ...overrides,
  };
}

function baseRuntime(overrides: Partial<RuntimeContextValue> = {}): RuntimeContextValue {
  return {
    runtimeMode: "tauri",
    remoteSession: null,
    persistentWorkspace: null,
    dataWorkspaceScope: null,
    scribePublicUrl: null,
    allowLocalApiKeys: true,
    hasNativeSecretChannel: true,
    hasAifmConfigured: false,
    localOnlyEnforced: false,
    openrouterFreeOnly: false,
    sseConnected: true,
    openProviderWizard: () => {},
    openProviderSettings: () => {},
    openWorkflowWizard: () => {},
    openQuickModelSwitch: () => {},
    openSecurityGuard: () => {},
    openDiffWorkspace: () => {},
    openTerminalActivity: () => {},
    ...overrides,
  };
}

function readOnlyWebSession(): WebAuthStatus {
  return {
    auth_mode: "password",
    authenticated: true,
    actor_label: "lecteur",
    read_only: true,
    csrf_token: null,
    unauthenticated_remote_warning: false,
    remote_mode: true,
    secure_context_required_for_clipboard: false,
    capabilities: { secret_write_only: true, remote_oauth: false },
  };
}

function workspaceScope(slug: string, label: string): DataWorkspaceScopeStatus {
  return {
    workspace_id: null,
    slug,
    label,
    allow_public_workspace_read: false,
    confined: false,
    authorized_workspaces: [slug],
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  window.history.replaceState(null, "", "/");
  document.documentElement.removeAttribute("data-theme");
  document.documentElement.removeAttribute("data-theme-preference");
  document.documentElement.removeAttribute("data-ui-scale");
  document.documentElement.removeAttribute("data-shortcut-mode");
  try {
    window.localStorage.clear();
  } catch {
    // ignore
  }
});

describe("M309 Shard-09 — DiffAndReportPanel (AUI-0713, AUI-3054)", () => {
  it("AUI-0713: préserve la hiérarchie distincte des niveaux de titres 1 à 5", () => {
    render(
      <DiffAndReportPanel
        mode="report"
        diff={null}
        reportAst={{
          truncated: false,
          total_nodes: 5,
          blocked_raw_html_count: 0,
          blocked_url_count: 0,
          blocks: [
            { kind: "heading", level: 1, children: [{ kind: "text", text: "Titre un" }] },
            { kind: "heading", level: 2, children: [{ kind: "text", text: "Titre deux" }] },
            { kind: "heading", level: 3, children: [{ kind: "text", text: "Titre trois" }] },
            { kind: "heading", level: 4, children: [{ kind: "text", text: "Titre quatre" }] },
            { kind: "heading", level: 5, children: [{ kind: "text", text: "Titre cinq" }] },
          ],
        }}
      />,
    );

    expect(screen.getByRole("heading", { level: 3, name: "Titre un" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { level: 4, name: "Titre deux" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { level: 5, name: "Titre trois" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { level: 6, name: "Titre quatre" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { level: 7, name: "Titre cinq" })).toBeInTheDocument();
  });

  it("AUI-3054: basculer data-theme ou class ne détruit pas le MergeView existant", async () => {
    document.documentElement.dataset.theme = "light";
    render(
      <DiffAndReportPanel
        mode="diff"
        reportAst={null}
        diff={{
          title: "Diff src/app.ts",
          path: "src/app.ts",
          baseRevision: "HEAD~1",
          targetRevision: "HEAD",
          originalText: "const a = 1;\nconst b = 2;\n",
          modifiedText: "const a = 1;\nconst b = 3;\n",
          totalLines: 2,
        }}
      />,
    );

    const mergeHost = screen.getByTestId("codemirror-diff-host");
    const firstEditorBefore = mergeHost.querySelector(".cm-editor");
    expect(firstEditorBefore).not.toBeNull();

    await act(async () => {
      document.documentElement.classList.add("unrelated-class");
      document.documentElement.dataset.theme = "dark";
      await Promise.resolve();
    });

    const firstEditorAfter = mergeHost.querySelector(".cm-editor");
    expect(firstEditorAfter).toBe(firstEditorBefore);
  });
});

describe("M309 Shard-09 — TerminalPanel (AUI-0870, AUI-0867, AUI-0868)", () => {
  it("AUI-0870 (P1): mode consultatif explicite sans projectId, puis envoi actif avec ProjectContext vérifié", async () => {
    const user = userEvent.setup();
    const openTerminalActivity = vi.fn();
    const transport = new FixtureTransport({
      commands: { SendTerminalInput: (req) => receipt(req) },
    });
    const projectionWithoutProject = {
      processRunUuid: PROC_A,
      terminalId: TERM_A,
      projectId: null,
      worktree: "/tmp/wt",
      leaseId: GEN_ID,
      fence: 1,
      controlRevision: 2,
      nextInputSeq: 1,
      attached: true,
      initialLines: ["prêt"],
    };

    const { rerender } = render(
      <RuntimeContext.Provider value={baseRuntime({ openTerminalActivity })}>
        <TerminalPanel terminal={projectionWithoutProject} transport={transport} showInput />
      </RuntimeContext.Provider>,
    );

    expect(screen.getByTestId("terminal-consultative-notice")).toBeVisible();
    expect(screen.queryByRole("button", { name: "Envoyer" })).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Ouvrir dans Activité et terminaux" }));
    expect(openTerminalActivity).toHaveBeenCalledTimes(1);

    rerender(
      <RuntimeContext.Provider value={baseRuntime({ openTerminalActivity })}>
        <ProjectContext.Provider
          value={{ projectId: PROJECT_A, setProjectId: vi.fn(), workspace: null }}
        >
          <TerminalPanel terminal={projectionWithoutProject} transport={transport} showInput />
        </ProjectContext.Provider>
      </RuntimeContext.Provider>,
    );

    expect(screen.queryByTestId("terminal-consultative-notice")).not.toBeInTheDocument();
    const input = screen.getByTestId("terminals-pty-input");
    await user.type(input, "pwd");
    await user.click(screen.getByRole("button", { name: "Envoyer au terminal" }));
    await waitFor(() => {
      expect(transport.commands("SendTerminalInput")).toHaveLength(1);
    });
    expect(transport.commands("SendTerminalInput")[0]?.request.project_id).toBe(PROJECT_A);
  });

  it("AUI-0868: synchronise les tokens CSS xterm en clair puis en sombre", async () => {
    document.documentElement.dataset.theme = "light";
    render(
      <TerminalPanel
        transport={new FixtureTransport()}
        terminal={{
          processRunUuid: PROC_A,
          terminalId: TERM_A,
          projectId: PROJECT_A,
          worktree: "/tmp/wt",
          leaseId: GEN_ID,
          fence: 1,
          controlRevision: 1,
          nextInputSeq: 1,
          attached: true,
          initialLines: ["ligne 1"],
        }}
        showInput={false}
      />,
    );

    const host = screen.getByRole("region", { name: "Vue émulateur terminal" });
    const lightBg = host.style.getPropertyValue("--xterm-bg");
    expect(lightBg).not.toBe("");

    await act(async () => {
      document.documentElement.dataset.theme = "dark";
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(host.style.getPropertyValue("--xterm-bg")).not.toBe(lightBg);
    });
  });

  it("AUI-0867: ne bloque pas le défilement tactile quand le tampon ne peut pas défiler", () => {
    render(
      <TerminalPanel
        transport={new FixtureTransport()}
        terminal={{
          processRunUuid: PROC_A,
          terminalId: TERM_A,
          projectId: PROJECT_A,
          worktree: "/tmp/wt",
          leaseId: null,
          fence: 1,
          controlRevision: 1,
          nextInputSeq: 1,
          attached: false,
          initialLines: ["une seule ligne"],
        }}
        showInput={false}
      />,
    );

    const host = screen.getByRole("region", { name: "Vue émulateur terminal" });
    const touchMove = new Event("touchmove", { bubbles: true, cancelable: true });
    Object.defineProperty(touchMove, "touches", { value: [{ clientY: 120 }] });
    host.dispatchEvent(touchMove);
    expect(touchMove.defaultPrevented).toBe(false);
  });
});

describe("M309 Shard-09 — SettingsSpace & DisplaySettings (AUI-0811, AUI-0958)", () => {
  it("AUI-0811: inscrit chaque sous-section dans l’historique et restaure Modèles sur /settings", async () => {
    const user = userEvent.setup();
    const transport = new FixtureTransport({
      queries: {
        GetDaemonStatus: reply({ authority_generation: GEN_ID, revision: 1, mode: "normal" }),
        ListProjects: reply([{ project_id: PROJECT_A, name: "Atlas" }]),
        ListProviderProfiles: reply({ profiles: [] }),
        ReadSettings: reply({
          revision: 1,
          execution_pool: {
            max_active_executions: 5,
            control_reserve_mode: "soft",
            control_reserved_units: 1,
            control_burst_limit: 1,
            checkpoint_escalation_s: 30,
            project_weight: 1,
          },
        }),
      },
    });
    render(<SettingsSpace transport={transport} />);

    await user.click(screen.getByTestId("settings-tab-system"));
    expect(window.location.pathname).toBe("/settings/system");

    await user.click(screen.getByRole("button", { name: "Maintenance" }));
    expect(window.location.pathname).toContain("/settings/system/maintenance");

    window.history.pushState(null, "", "/settings");
    await act(async () => {
      window.dispatchEvent(new PopStateEvent("popstate"));
      await Promise.resolve();
    });
    expect(screen.getByTestId("settings-tab-models")).toHaveAttribute("aria-selected", "true");
  });

  it("AUI-0958: applique thème, échelle et raccourcis en mémoire et signale l’échec de stockage", async () => {
    const user = userEvent.setup();
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("QuotaExceededError");
    });

    render(<DisplaySettings />);

    await user.selectOptions(screen.getByLabelText("Taille du texte de l'interface"), "200");
    expect(document.documentElement.getAttribute("data-ui-scale")).toBe("200");
    expect(screen.getByTestId("display-storage-warning")).toBeVisible();

    await user.selectOptions(screen.getByLabelText("Thème de l'interface"), "dark");
    expect(document.documentElement.dataset.theme).toBe("dark");

    await user.selectOptions(
      screen.getByLabelText("Raccourcis clavier des espaces"),
      "alt_modifier",
    );
    expect(document.documentElement.getAttribute("data-shortcut-mode")).toBe("alt_modifier");
    expect(screen.getByLabelText("Taille du texte de l'interface")).toHaveValue("200");
  });
});

describe("M309 Shard-09 — ReportsSpace & ReportComparison (AUI-0926, AUI-3083, AUI-0923..0928, AUI-2944..2946, AUI-3080..3086, AUI-1073..1075)", () => {
  it("AUI-3083 (P1) & AUI-0926 (P1): attend le reçu ExportReport avant tout téléchargement et lit l’artefact via ReadArtifact", async () => {
    const user = userEvent.setup();
    const createUrlSpy = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:export");
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});

    let resolveExport: ((r: CommandReceipt) => void) | null = null;
    const exportArtifactRef = "export:exp-42:sha256:abcdef";
    const encodedMd = btoa("# Rapport autoritaire\n\nContenu réel.");

    const transport = new FixtureTransport({
      queries: {
        ListProjects: reply([{ project_id: PROJECT_A, name: "Atlas" }]),
        ListReports: reply({
          items: [
            {
              report_id: REPORT_1,
              title: "!!!",
              scope: "project",
              status: "partial",
              format: "markdown",
              revision: 2,
              created_at_ms: 1796423798535,
            },
          ],
        }),
        GetReportSnapshot: reply({
          report_id: REPORT_1,
          title: "!!!",
          scope: "project",
          status: "partial",
          sections: {
            requested: ["costs"],
            outcome: { status: "complete", runs: { total: 2, succeeded: 1 } },
          },
          rows: [{ key: ACTION_A, verdict: "observed_success" }],
          missing_sources: ["archive"],
        }),
        SearchAutomations: reply({ items: [] }),
        ReadArtifact: reply({
          data_base64: encodedMd,
          next_offset_bytes: null,
        }),
      },
      commands: {
        ExportReport: () =>
          new Promise<CommandReceipt>((resolve) => {
            resolveExport = resolve;
          }),
      },
    });

    render(<ReportsSpace transport={transport} />);
    await screen.findByRole("button", { name: "Exporter" });

    // AUI-3083: aucun téléchargement ne démarre tant que ExportReport est en attente.
    await user.click(screen.getByRole("button", { name: "Exporter" }));
    expect(createUrlSpy).not.toHaveBeenCalled();
    expect(screen.getByTestId("report-export-disabled-hint")).toHaveTextContent(
      /commande est en cours/i,
    );

    // Résolution du reçu : la carte de récupération apparaît aussi en mode Bureau (AUI-0926).
    const req = must(transport.commands("ExportReport")[0]?.request, "ExportReport request");
    await act(async () => {
      resolveExport?.(receipt(req, { result_ref: exportArtifactRef }));
      await Promise.resolve();
    });

    const exportReady = await screen.findByTestId("report-export-ready");
    expect(exportReady).toHaveTextContent(exportArtifactRef);

    await user.click(
      within(exportReady).getByRole("button", { name: "Télécharger le document exporté" }),
    );
    await waitFor(() => {
      expect(transport.queries("ReadArtifact")).toHaveLength(1);
    });
    expect(transport.queries("ReadArtifact")[0]?.request.payload).toMatchObject({
      artifact_ref: exportArtifactRef,
      offset_bytes: 0,
    });
    expect(clickSpy).toHaveBeenCalledTimes(1);
  });

  it("AUI-3080, AUI-3084, AUI-3085: nom de fichier de repli non-undefined, Markdown complet avec verdicts/limites, et erreur de téléchargement signalée", async () => {
    const user = userEvent.setup();
    vi.spyOn(URL, "createObjectURL").mockImplementation(() => {
      throw new Error("Blocked download");
    });

    const transport = new FixtureTransport({
      queries: {
        ListProjects: reply([{ project_id: PROJECT_A, name: "Atlas" }]),
        ListReports: reply({
          items: [
            {
              report_id: REPORT_1,
              title: "!!!",
              scope: "project",
              status: "partial",
              format: "markdown",
              revision: 1,
            },
          ],
        }),
        GetReportSnapshot: reply({
          report_id: REPORT_1,
          title: "!!!",
          scope: "project",
          status: "partial",
          sections: {
            requested: ["costs"],
            outcome: { status: "complete", runs: { total: 3 } },
          },
          rows: [{ key: ACTION_A, verdict: "observed_success" }],
          missing_sources: ["journal_externe"],
        }),
        SearchAutomations: reply({ items: [] }),
      },
      commands: {
        ExportReport: (req) => receipt(req, { result_ref: null }),
      },
    });

    render(
      <RuntimeContext.Provider value={baseRuntime({ runtimeMode: "web" })}>
        <ReportsSpace transport={transport} />
      </RuntimeContext.Provider>,
    );

    await screen.findByRole("button", { name: "Exporter" });
    await user.click(screen.getByRole("button", { name: "Exporter" }));

    expect(await screen.findByTestId("report-export-download-error")).toHaveTextContent(
      /n’a pas pu lancer le téléchargement/i,
    );
  });

  it("AUI-0923 & AUI-0924: borne le DOM à 100 lignes sur 250 rapports et préserve la pagination après export", async () => {
    const user = userEvent.setup();
    const manyReports = Array.from({ length: 250 }, (_, idx) => ({
      report_id: `99999999-9999-4999-8999-${String(idx + 1).padStart(12, "0")}`,
      title: `Relevé ${String(idx + 1)}`,
      scope: "project",
      status: "complete",
      format: "json",
      revision: 1,
    }));
    const page2Report = {
      report_id: REPORT_2,
      title: "Rapport page deux",
      scope: "project",
      status: "complete",
      format: "json",
      revision: 1,
    };

    const transport = new FixtureTransport({
      queries: {
        ListProjects: reply([{ project_id: PROJECT_A, name: "Atlas" }]),
        ListReports: ({ payload }) =>
          payload.opaque_cursor
            ? reply({ items: [page2Report], next_cursor: null })
            : reply({ items: manyReports, next_cursor: "cursor-2" }),
        GetReportSnapshot: ({ payload }) =>
          reply({
            report_id: payload.report_id,
            title: payload.report_id === REPORT_2 ? "Rapport page deux" : "Relevé 1",
            scope: "project",
            status: "complete",
            sections: {},
            rows: [],
          }),
        SearchAutomations: reply({ items: [] }),
      },
      commands: {
        ExportReport: (req) => receipt(req, { result_ref: null }),
      },
    });

    render(<ReportsSpace transport={transport} />);
    const region = await screen.findByRole("region", { name: "Rapports disponibles" });
    expect(await screen.findByTestId("reports-window-pagination")).toHaveTextContent(
      "Rapports 1 à 100 sur 250",
    );
    expect(within(region).getAllByRole("listitem")).toHaveLength(100);

    await user.click(within(region).getByRole("button", { name: "Charger les rapports suivants" }));
    await user.click(within(region).getByRole("button", { name: "Afficher les suivants" }));
    await user.click(within(region).getByRole("button", { name: "Afficher les suivants" }));
    await user.click(within(region).getByRole("button", { name: /Rapport page deux/ }));
    await user.click(screen.getByRole("button", { name: "Exporter" }));

    await waitFor(() => {
      expect(transport.commands("ExportReport")).toHaveLength(1);
    });
    // Après export, la pagination est préservée et le rapport page 2 reste sélectionné.
    expect(within(region).getByRole("button", { name: /Rapport page deux/ })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
  });

  it("AUI-0927, AUI-0928, AUI-2944, AUI-2945, AUI-2946: pagination des automatisations, sélection explicite lisible, lecture unique de version et brouillon créé", async () => {
    const user = userEvent.setup();
    let failCatalog = false;
    const transport = new FixtureTransport({
      queries: {
        ListProjects: reply([{ project_id: PROJECT_A, name: "Atlas" }]),
        ListReports: reply({
          items: [
            {
              report_id: REPORT_1,
              title: "Bilan",
              scope: "project",
              status: "complete",
              format: "json",
              revision: 1,
            },
          ],
        }),
        GetReportSnapshot: reply({
          report_id: REPORT_1,
          title: "Bilan",
          scope: "project",
          status: "complete",
          sections: {},
          rows: [],
        }),
        SearchAutomations: ({ payload }) => {
          if (failCatalog) throw new Error("Catalogue indisponible");
          if (!payload.opaque_cursor) {
            // Page 1 ne contient que des brouillons -> doit avancer automatiquement via next_cursor (AUI-0928).
            return reply({
              items: [
                { automation_id: "auto.draft", name: "Brouillon", status: "draft", version: 1 },
              ],
              next_cursor: "auto-page-2",
            });
          }
          return reply({
            items: [
              {
                automation_id: "auto.sync",
                name: "Synchronisation Factures",
                mode: "replay_deterministic",
                status: "published",
                version: 3,
              },
              {
                automation_id: "auto.audit",
                name: "Audit Quotidien",
                mode: "supervised",
                status: "published",
                version: 2,
              },
            ],
            next_cursor: null,
          });
        },
        GetAutomationVersion: ({ payload }) =>
          reply({
            automation_version_id: `ver-${String(payload.entry_id)}-${String(payload.version)}`,
          }),
      },
      commands: {
        RepairAutomation: (req) => receipt(req, { result_ref: "draft:repair-99" }),
      },
    });

    render(<ReportsSpace transport={transport} />);
    await user.click(
      await screen.findByText("Réparation d’automatisation", { selector: "summary" }),
    );

    // AUI-2945: annonce un brouillon de réparation (jamais une tâche séparée).
    expect(screen.getByText(/brouillon de réparation d’automatisation/i)).toBeVisible();

    // AUI-0927 & AUI-0928: la page 2 est trouvée automatiquement et requiert une sélection explicite.
    const combo = await screen.findByRole("combobox", { name: "Automatisation à réparer" });
    expect(screen.getByRole("button", { name: "Demander une réparation" })).toBeDisabled();

    await user.click(combo);
    await user.keyboard("{ArrowDown}");
    const syncOption = await screen.findByRole("option", { name: /Synchronisation Factures · v3/ });
    await user.click(syncOption);

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Demander une réparation" })).toBeEnabled();
    });

    // AUI-2944: actualiser ne déclenche qu'UNE seule lecture supplémentaire de GetAutomationVersion.
    const callsBeforeRefresh = transport.queries("GetAutomationVersion").length;
    await user.click(screen.getByRole("button", { name: "Actualiser" }));
    await waitFor(() => {
      expect(transport.queries("GetAutomationVersion").length).toBe(callsBeforeRefresh + 1);
    });

    // AUI-2945: soumettre la réparation affiche le brouillon créé.
    await user.click(screen.getByRole("button", { name: "Demander une réparation" }));
    expect(await screen.findByTestId("repair-draft-created")).toHaveTextContent("draft:repair-99");

    // AUI-2946: sur erreur de catalogue, le sélecteur est désactivé avec mention dernière lecture connue.
    failCatalog = true;
    await user.click(screen.getByRole("button", { name: "Actualiser" }));
    await waitFor(() => {
      expect(screen.getByRole("combobox", { name: "Automatisation à réparer" })).toBeDisabled();
    });
    expect(screen.getByText(/Dernière lecture connue affichée/i)).toBeVisible();
    expect(screen.getByRole("button", { name: "Réessayer le catalogue" })).toBeVisible();
  });

  it("AUI-1073, AUI-1074, AUI-1075: URL partageable, réessai ciblé du second instantané et Page précédente", async () => {
    const user = userEvent.setup();
    let failSecondSnapshot = true;
    const leftDoc = {
      report_id: REPORT_1,
      title: "Origine",
      scope: "project",
      status: "complete",
      format: "json",
      revision: 1,
      sections: { outcome: { runs: { succeeded: 1 } } },
    };
    const rightDoc = {
      report_id: REPORT_2,
      title: "Comparé",
      scope: "project",
      status: "complete",
      format: "json",
      revision: 1,
      sections: { outcome: { runs: { succeeded: 4 } } },
    };

    const transport = new FixtureTransport({
      queries: {
        CompareReports: ({ payload }) => {
          if (payload.opaque_cursor === "c2") {
            return reply({
              entries: [{ key: "costs", summary: "costs (modified)" }],
              next_cursor: null,
            });
          }
          if (payload.opaque_cursor === "c1") {
            return reply({
              entries: [{ key: "evidence", summary: "evidence (modified)" }],
              next_cursor: "c2",
            });
          }
          return reply({
            entries: [{ key: "outcome", summary: "outcome (modified)" }],
            next_cursor: "c1",
          });
        },
        GetReportSnapshot: () => {
          if (failSecondSnapshot) throw new Error("Snapshot 2 en panne");
          return reply(rightDoc);
        },
      },
    });

    window.history.replaceState(null, "", `/?compareReport=${REPORT_2}`);
    render(
      <ReportComparison
        transport={transport}
        reports={decodeReportChoices({ items: [leftDoc, rightDoc] })}
        reportId={REPORT_1}
        projectId={PROJECT_A}
        projectName="Atlas"
        leftSnapshot={decodeReportSnapshot(leftDoc)}
        attempt={0}
      />,
    );

    // AUI-1073: ouvert automatiquement depuis ?compareReport=...
    expect(
      await screen.findByRole("region", { name: "Résultats de la comparaison" }),
    ).toBeVisible();

    // AUI-1074: erreur du second instantané + bouton de relance ciblé.
    const snapErr = await screen.findByTestId("comparison-snapshot-error");
    failSecondSnapshot = false;
    await user.click(
      within(snapErr).getByRole("button", { name: "Réessayer les mesures du second rapport" }),
    );
    await waitFor(() => {
      expect(screen.queryByTestId("comparison-snapshot-error")).not.toBeInTheDocument();
    });

    // AUI-1075: deux avancées puis Page précédente revient à c1.
    await user.click(screen.getByRole("button", { name: "Page suivante" }));
    await waitFor(() => {
      expect(window.location.search).toContain("compareCursor=c1");
    });
    await user.click(screen.getByRole("button", { name: "Page suivante" }));
    await waitFor(() => {
      expect(window.location.search).toContain("compareCursor=c2");
    });
    await user.click(screen.getByRole("button", { name: "Page précédente" }));
    await waitFor(() => {
      expect(window.location.search).toContain("compareCursor=c1");
    });
  });
});

describe("M309 Shard-09 — TerminalsSpace (AUI-0931..0939, AUI-3087..3089, AUI-0929, AUI-0930)", () => {
  it("AUI-0933 (P1): Arrêter le processus demande confirmation, annulation sans envoi", async () => {
    const user = userEvent.setup();
    const transport = new FixtureTransport({
      queries: {
        ListProjects: reply([{ project_id: PROJECT_A, name: "Atlas" }]),
        ListProcesses: reply({
          items: [
            {
              terminal_id: TERM_A,
              process_run_uuid: PROC_A,
              cwd_canonical: "/projets/demo",
              state: "live",
              lease_id: GEN_ID,
              revision: 4,
              control_revision: 2,
            },
          ],
        }),
        InspectRecovery: reply({ items: [] }),
        ReadTerminalLog: reply({ text: "sortie" }),
      },
      commands: { StopProcess: (req) => receipt(req) },
    });

    render(<TerminalsSpace transport={transport} />);
    await user.click(await screen.findByTestId("terminals-btn-arreter-le-processus"));
    const dialog = await screen.findByTestId("stop-process-confirm-dialog");
    expect(dialog).toHaveTextContent(PROC_A);

    await user.click(within(dialog).getByRole("button", { name: "Annuler" }));
    expect(transport.commands("StopProcess")).toHaveLength(0);

    await user.click(screen.getByTestId("terminals-btn-arreter-le-processus"));
    const dialog2 = await screen.findByTestId("stop-process-confirm-dialog");
    await user.click(
      within(dialog2).getByRole("button", { name: "Confirmer l’arrêt du processus" }),
    );
    await waitFor(() => {
      expect(transport.commands("StopProcess")).toHaveLength(1);
    });
  });

  it("AUI-3087 (P1) & AUI-0929: ne remplace jamais une session URL absente et pagine ListProcesses pour une cible en page 2", async () => {
    const user = userEvent.setup();
    window.history.replaceState(null, "", `/?terminal=${PROC_B}`);
    const transport = new FixtureTransport({
      queries: {
        ListProjects: reply([{ project_id: PROJECT_A, name: "Atlas" }]),
        ListProcesses: reply({
          items: [
            {
              terminal_id: TERM_A,
              process_run_uuid: PROC_A,
              cwd_canonical: "/projets/alpha",
              state: "live",
              revision: 1,
            },
          ],
          next_cursor: null,
        }),
        InspectRecovery: reply({ items: [] }),
        ReadTerminalLog: reply({ text: "alpha" }),
      },
    });

    const { unmount } = render(<TerminalsSpace transport={transport} />);
    const missingBanner = await screen.findByTestId("terminal-url-target-missing");
    expect(missingBanner).toBeVisible();
    expect(screen.queryByTestId("terminals-btn-arreter-le-processus")).not.toBeInTheDocument();

    await user.click(
      within(missingBanner).getByRole("button", { name: "Afficher les sessions disponibles" }),
    );
    expect(await screen.findByTestId("terminals-btn-arreter-le-processus")).toBeVisible();
    unmount();

    // AUI-0929: cible externe trouvée sur page 2 via next_cursor.
    window.history.replaceState(null, "", "/");
    const paginatedTransport = new FixtureTransport({
      queries: {
        ListProjects: reply([{ project_id: PROJECT_A, name: "Atlas" }]),
        ListProcesses: ({ payload }) =>
          payload.opaque_cursor === "p2"
            ? reply({
                items: [
                  {
                    terminal_id: TERM_B,
                    process_run_uuid: PROC_B,
                    cwd_canonical: "/projets/page-deux",
                    state: "live",
                    revision: 1,
                  },
                ],
                next_cursor: null,
              })
            : reply({
                items: [
                  {
                    terminal_id: TERM_A,
                    process_run_uuid: PROC_A,
                    cwd_canonical: "/projets/page-un",
                    state: "live",
                    revision: 1,
                  },
                ],
                next_cursor: "p2",
              }),
        InspectRecovery: reply({ items: [] }),
        ReadTerminalLog: reply({ text: "sortie p2" }),
      },
    });

    render(
      <TerminalsSpace
        transport={paginatedTransport}
        selectedTerminalId={TERM_B}
        selectionRequest={1}
      />,
    );
    await waitFor(() => {
      expect(screen.getByRole("combobox", { name: "Session" })).toHaveValue("page-deux");
    });
  });

  it("AUI-0932 (P1): verrouille les commandes après OutcomeUnknown jusqu’à abandon explicite", async () => {
    const user = userEvent.setup();
    const transport = new FixtureTransport({
      queries: {
        ListProjects: reply([{ project_id: PROJECT_A, name: "Atlas" }]),
        ListProcesses: reply({
          items: [
            {
              terminal_id: TERM_A,
              process_run_uuid: PROC_A,
              cwd_canonical: "/projets/alpha",
              state: "live",
              lease_id: GEN_ID,
              revision: 2,
              control_revision: 1,
            },
          ],
        }),
        InspectRecovery: reply({ items: [] }),
        ReadTerminalLog: reply({ text: "prêt" }),
      },
      commands: {
        SendTerminalInput: () => {
          const err = new Error("Connexion IPC interrompue") as Error & { code: string };
          err.code = "OutcomeUnknown";
          throw err;
        },
      },
    });

    render(<TerminalsSpace transport={transport} />);
    const input = await screen.findByTestId("terminals-pty-input");
    await user.type(input, "ls");
    await user.click(screen.getByRole("button", { name: "Envoyer au terminal" }));

    const lockBanner = await screen.findByTestId("terminal-command-lock-banner");
    expect(lockBanner).toBeVisible();
    expect(screen.getByTestId("terminals-btn-arreter-le-processus")).toBeDisabled();
    expect(screen.getByRole("button", { name: "Libérer le contrôle" })).toBeDisabled();

    await user.click(
      within(lockBanner).getByRole("button", { name: "Abandonner le suivi et déverrouiller" }),
    );
    expect(screen.getByTestId("terminals-btn-arreter-le-processus")).toBeEnabled();
  });

  it("AUI-0931 (P1), AUI-0938 (P1), AUI-0939 (P1), AUI-0937, AUI-3089: réinitialisation sur filtre, preuve requise/vérifiée, liaison projet+action, troncature et statut soumission", async () => {
    const user = userEvent.setup();
    let resolveResolveCmd: ((r: CommandReceipt) => void) | null = null;
    const transport = new FixtureTransport({
      queries: {
        ListProjects: reply([
          { project_id: PROJECT_A, name: "Atlas" },
          { project_id: PROJECT_B, name: "Boreal" },
        ]),
        ListProcesses: reply({
          items: [
            {
              terminal_id: TERM_A,
              process_run_uuid: PROC_A,
              action_id: ACTION_A,
              cwd_canonical: "/projets/atlas",
              state: "live",
              lease_id: GEN_ID,
              revision: 2,
              control_revision: 1,
            },
          ],
        }),
        InspectRecovery: reply({
          truncation_warning: "Limite 50 éléments atteinte",
          items: [
            {
              action_id: ACTION_A,
              project_id: PROJECT_A,
              state: "outcome_unknown",
              classification: "terminal",
              reconcile_strategy: "observe_then_decide",
              last_dispatch_id: DISPATCH_A,
              reason: "Action Alpha",
              revision: 3,
            },
            {
              action_id: ACTION_B,
              project_id: PROJECT_B,
              state: "outcome_unknown",
              classification: "external_effect",
              reconcile_strategy: "observe_then_decide",
              last_dispatch_id: DISPATCH_A,
              reason: "Action Boreal",
              revision: 5,
            },
          ],
        }),
        ReadTerminalLog: reply({ text: "sortie" }),
        SearchEvents: reply({
          items: [
            {
              event_type: "ObservationRecorded",
              payload: { evidence_id: EVIDENCE_OK, summary: "Journal sortie" },
              occurred_at: "2026-12-27T10:00:00Z",
            },
          ],
        }),
        ReadEvidence: ({ payload }) =>
          payload.evidence_id === EVIDENCE_OK
            ? reply({
                evidence: {
                  evidence_id: EVIDENCE_OK,
                  action_id: ACTION_A,
                  availability: "available",
                },
              })
            : reply({
                evidence: {
                  evidence_id: EVIDENCE_PURGED,
                  action_id: ACTION_A,
                  availability: "purged",
                },
              }),
      },
      commands: {
        ReconcileAction: (req) => receipt(req),
        ResolveActionOutcome: () =>
          new Promise<CommandReceipt>((resolve) => {
            resolveResolveCmd = resolve;
          }),
      },
    });

    render(<TerminalsSpace transport={transport} />);
    await user.click(await screen.findByText(/Actions à réconcilier/, { selector: "summary" }));

    // AUI-0937: avertissement de troncature affiché.
    expect(screen.getByTestId("recovery-truncation-warning")).toHaveTextContent(
      /Limite 50 éléments atteinte/,
    );

    // AUI-0939: avec Action A (PROJECT_A + ACTION_A), Réconcilier processus est actif.
    const selectButtons = screen.getAllByRole("button", { name: "Sélectionner" });
    await user.click(must(selectButtons[0]));
    expect(screen.getByRole("button", { name: "Réconcilier processus" })).toBeEnabled();

    // AUI-0939: sélectionner Action B (PROJECT_B) bloque Réconcilier processus avec explication.
    await user.click(must(selectButtons[1]));
    expect(screen.getByRole("button", { name: "Réconcilier processus" })).toBeDisabled();
    expect(screen.getByText(/appartient à un autre projet/i)).toBeVisible();

    // AUI-0931: cocher confirmation sur Action A, puis filtrer pour ne laisser que Action B -> confirmation réinitialisée.
    await user.click(must(selectButtons[0]));
    await user.selectOptions(screen.getByLabelText("Décision humaine"), "abandon_effect");
    const confirmCheckbox = screen.getByRole("checkbox", {
      name: /Confirmer la décision/i,
    });
    await user.click(confirmCheckbox);
    expect(confirmCheckbox).toBeChecked();

    const filterInput = screen.getByPlaceholderText("Filtrer par action ou motif…");
    await user.type(filterInput, "Boreal");
    expect(confirmCheckbox).not.toBeChecked();
    expect(screen.getByRole("button", { name: "Enregistrer la décision" })).toBeDisabled();

    await user.clear(filterInput);
    await user.click(must(screen.getAllByRole("button", { name: "Sélectionner" })[0]));

    // AUI-0938: confirmed_success exige une preuve disponible (purged bloqué, available autorisé + transmis).
    await user.selectOptions(screen.getByLabelText("Issue constatée"), "confirmed_success");
    const reconcileBtn = screen.getByRole("button", { name: "Enregistrer le constat" });
    expect(reconcileBtn).toBeDisabled();

    const evidenceBox = screen.getByRole("combobox", {
      name: "Preuve d’observation (réconciliation)",
    });
    await user.type(evidenceBox, EVIDENCE_PURGED);
    await waitFor(() => {
      expect(
        within(screen.getByTestId("reconcile-evidence-picker")).getByText(/Preuve indisponible/i),
      ).toBeVisible();
    });
    expect(reconcileBtn).toBeDisabled();

    await user.clear(evidenceBox);
    await user.type(evidenceBox, EVIDENCE_OK);
    await waitFor(() => {
      expect(reconcileBtn).toBeEnabled();
    });
    await user.click(reconcileBtn);
    await waitFor(() => {
      expect(transport.commands("ReconcileAction")).toHaveLength(1);
    });
    expect(transport.commands("ReconcileAction")[0]?.request.payload).toMatchObject({
      outcome: "confirmed_success",
      observation_evidence_id: EVIDENCE_OK,
    });

    // AUI-3089: pendant la soumission de ResolveActionOutcome, l’aide annonce l’enregistrement en cours (jamais « Renseignez un motif »).
    await user.selectOptions(screen.getByLabelText("Décision humaine"), "abandon_effect");
    await user.click(screen.getByRole("checkbox", { name: /Confirmer la décision/i }));
    await user.click(screen.getByRole("button", { name: "Enregistrer la décision" }));
    expect(screen.getByTestId("resolve-outcome-helper")).toHaveTextContent(
      /Enregistrement de la décision en cours/i,
    );
    expect(screen.getByTestId("resolve-outcome-helper")).not.toHaveTextContent(
      /Renseignez un motif/i,
    );

    const pendingResolveReq = must(transport.commands("ResolveActionOutcome")[0]?.request);
    await act(async () => {
      resolveResolveCmd?.(receipt(pendingResolveReq));
      await Promise.resolve();
    });
  });

  it("AUI-0934, AUI-0935, AUI-0936, AUI-3088: lecteur sans invite d’écriture, validation stricte dimensions, retour au direct et conservation sélection sauvegardes au repli", async () => {
    const user = userEvent.setup();
    const transport = new FixtureTransport({
      queries: {
        ListProjects: reply([{ project_id: PROJECT_A, name: "Atlas" }]),
        ListProcesses: reply({
          items: [
            {
              terminal_id: TERM_A,
              process_run_uuid: PROC_A,
              cwd_canonical: "/projets/atlas",
              state: "live",
              lease_id: GEN_ID,
              revision: 1,
              control_revision: 1,
            },
          ],
        }),
        InspectRecovery: reply({ items: [] }),
        ReadTerminalLog: ({ payload }) =>
          reply({
            offset: payload.after_offset ?? 4096,
            text: "ligne historique",
            log: { volatile_head_offset: 8192, segments: [{ end_offset: 8192 }] },
          }),
        SearchEvents: reply({
          items: [
            {
              event_type: "BackupRequested",
              payload: { backup_id: BACKUP_A },
              occurred_at: "2026-12-27T09:00:00Z",
            },
            {
              event_type: "BackupRequested",
              payload: { backup_id: BACKUP_B },
              occurred_at: "2026-12-27T10:00:00Z",
            },
          ],
        }),
        GetBackupManifest: ({ payload }) =>
          reply({
            backup_id: payload.backup_id,
            state: "completed",
            action_state: "completed",
            lineage_status: "current",
          }),
      },
    });

    // AUI-0934: session lecture seule ne voit pas « Prenez le contrôle pour écrire ».
    const { unmount } = render(
      <RuntimeContext.Provider
        value={baseRuntime({
          runtimeMode: "web",
          remoteSession: readOnlyWebSession(),
        })}
      >
        <TerminalsSpace
          transport={
            new FixtureTransport({
              queries: {
                ListProjects: reply([{ project_id: PROJECT_A, name: "Atlas" }]),
                ListProcesses: reply({
                  items: [
                    {
                      terminal_id: TERM_A,
                      process_run_uuid: PROC_A,
                      cwd_canonical: "/projets/atlas",
                      state: "live",
                      lease_id: null,
                      revision: 1,
                    },
                  ],
                }),
                InspectRecovery: reply({ items: [] }),
                ReadTerminalLog: reply({ text: "sortie" }),
              },
            })
          }
        />
      </RuntimeContext.Provider>,
    );
    await screen.findByText(/désactivées en session lecture seule/i);
    expect(
      screen.queryByText(/Prenez le contrôle pour écrire dans ce terminal/i),
    ).not.toBeInTheDocument();
    unmount();

    // AUI-0935, AUI-0936, AUI-3088 en mode opérateur.
    render(<TerminalsSpace transport={transport} />);
    await user.click(await screen.findByText("Dimensions du terminal", { selector: "summary" }));
    const rowsInput = screen.getByLabelText("Lignes");
    await user.clear(rowsInput);
    expect(rowsInput).toHaveValue(null);
    expect(screen.getByTestId("terminal-dimensions-error")).toBeVisible();
    expect(screen.getByRole("button", { name: /^Redimensionner/ })).toBeDisabled();

    await user.type(rowsInput, "501");
    expect(screen.getByRole("button", { name: /^Redimensionner/ })).toBeDisabled();

    await user.clear(rowsInput);
    await user.type(rowsInput, "40");
    expect(screen.getByRole("button", { name: "Redimensionner (40×100)" })).toBeEnabled();

    // AUI-0936: pagination d'historique + retour au direct.
    await user.click(screen.getByText("Historique du terminal", { selector: "summary" }));
    await user.click(await screen.findByRole("button", { name: "Page précédente" }));
    expect(await screen.findByTestId("terminal-history-mode-badge")).toBeVisible();
    await user.click(must(screen.getAllByRole("button", { name: "Revenir au direct" })[0]));
    expect(screen.queryByTestId("terminal-history-mode-badge")).not.toBeInTheDocument();

    // AUI-3088: replier Sauvegardes conserve la sélection lors de la réouverture.
    const backupsSummary = screen.getByText("Sauvegardes et restauration", { selector: "summary" });
    await user.click(backupsSummary);
    await screen.findByTestId("selected-backup-summary");
    await user.click(backupsSummary); // repli
    await user.click(backupsSummary); // réouverture sans démontage
    expect(screen.getByTestId("selected-backup-summary")).toHaveTextContent(BACKUP_A);
  });

  it("AUI-0930: le suivi périodique d’un terminal actif ne recharge ni ListProjects ni InspectRecovery", async () => {
    vi.useFakeTimers();
    try {
      const transport = new FixtureTransport({
        queries: {
          ListProjects: reply([{ project_id: PROJECT_A, name: "Atlas" }]),
          ListProcesses: reply({
            items: [
              {
                terminal_id: TERM_A,
                process_run_uuid: PROC_A,
                cwd_canonical: "/projets/atlas",
                state: "live",
                lease_id: GEN_ID,
                revision: 1,
              },
            ],
          }),
          InspectRecovery: reply({ items: [] }),
          ReadTerminalLog: reply({ text: "ligne" }),
        },
      });

      const { unmount } = render(<TerminalsSpace transport={transport} />);
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      const initialProjects = transport.queries("ListProjects").length;
      const initialRecovery = transport.queries("InspectRecovery").length;
      const initialLogs = transport.queries("ReadTerminalLog").length;

      await act(async () => {
        await vi.advanceTimersByTimeAsync(2200);
      });

      expect(transport.queries("ReadTerminalLog").length).toBeGreaterThan(initialLogs);
      expect(transport.queries("ListProjects")).toHaveLength(initialProjects);
      expect(transport.queries("InspectRecovery")).toHaveLength(initialRecovery);
      unmount();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("M309 Shard-09 — BackupsPanel (AUI-1103..1109, AUI-1192, AUI-3101)", () => {
  it("AUI-1103 (P1): une panne transitoire ne marque pas la sauvegarde Invalide et ne bloque pas la restauration", async () => {
    const user = userEvent.setup();
    let mode: "transient" | "corrupt" = "transient";
    const transport = new FixtureTransport({
      queries: {
        SearchEvents: reply({
          items: [
            {
              event_type: "BackupRequested",
              payload: { backup_id: BACKUP_A },
              occurred_at: "2026-12-27T09:00:00Z",
            },
          ],
          next_cursor: null,
        }),
        GetBackupManifest: reply({
          backup_id: BACKUP_A,
          state: "completed",
          action_state: "completed",
          lineage_status: "current",
          manifest_digest: "sha256:1234",
        }),
      },
      commands: {
        ValidateBackup: () => {
          if (mode === "transient") {
            const err = new Error("Service indisponible") as Error & {
              code: string;
              retry_class: string;
            };
            err.code = "ServiceUnavailable";
            err.retry_class = "after_backoff";
            throw err;
          }
          const err = new Error("Checksum invalide") as Error & {
            code: string;
            reason_code: string;
          };
          err.code = "StorageCorrupt";
          err.reason_code = "CHECKSUM_MISMATCH";
          throw err;
        },
      },
    });

    render(<BackupsPanel transport={transport} />);
    await screen.findByText(/Sauvegarde sélectionnée/);

    await user.click(screen.getByRole("button", { name: "Valider la sauvegarde" }));
    expect(await screen.findByTestId("backup-check-warning")).toHaveTextContent(
      /Erreur transitoire/i,
    );
    expect(screen.queryByText("Invalide")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Restaurer la sauvegarde" })).toBeEnabled();

    mode = "corrupt";
    await user.click(screen.getByRole("button", { name: "Valider la sauvegarde" }));
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Restaurer la sauvegarde" })).toBeDisabled();
    });
    expect(screen.getByText("Invalide")).toBeVisible();
  });

  it("AUI-1104, AUI-1105, AUI-1106, AUI-1107, AUI-1192, AUI-3101: pagination, erreur catalogue, saisie manuelle URL et réinitialisation après RequestBackup", async () => {
    const user = userEvent.setup();
    let failEvents = true;
    const transport = new FixtureTransport({
      queries: {
        SearchEvents: ({ payload }) => {
          if (failEvents) throw new Error("Catalogue indisponible");
          if (payload.opaque_cursor === "b-p2") {
            return reply({
              items: [
                {
                  event_type: "BackupRequested",
                  payload: { backup_id: BACKUP_B },
                  occurred_at: "2026-12-27T11:00:00Z",
                },
              ],
              next_cursor: null,
            });
          }
          return reply({
            items: [
              {
                event_type: "BackupRequested",
                payload: { backup_id: BACKUP_A },
                occurred_at: "2026-12-27T09:00:00Z",
              },
            ],
            next_cursor: "b-p2",
          });
        },
        GetBackupManifest: ({ payload }) =>
          reply({
            backup_id: payload.backup_id,
            state: "completed",
            action_state: "completed",
            lineage_status: "current",
            manifest_digest: "sha256:abcd",
          }),
      },
      commands: {
        RequestBackup: (req) => receipt(req, { aggregate_id: BACKUP_B }),
      },
    });

    render(<BackupsPanel transport={transport} />);
    // AUI-1106: erreur catalogue explicite avec bouton de relance.
    const errBox = await screen.findByTestId("backups-catalog-error");
    failEvents = false;
    await user.click(within(errBox).getByRole("button", { name: "Réessayer la lecture" }));

    // AUI-1105: pagination charge la suite.
    await user.click(
      await screen.findByRole("button", { name: "Charger les sauvegardes suivantes" }),
    );
    expect(transport.queries("SearchEvents").at(-1)?.request.payload).toMatchObject({
      opaque_cursor: "b-p2",
    });

    // AUI-3101: saisie manuelle valide synchronise ?backup= dans l’URL.
    await user.click(
      screen.getByText("Choisir une sauvegarde par identifiant", { selector: "summary" }),
    );
    const manualInput = screen.getByLabelText("Identifiant de sauvegarde");
    await user.type(manualInput, BACKUP_B);
    await waitFor(() => {
      expect(window.location.search).toContain(`backup=${BACKUP_B}`);
    });

    // AUI-1192: créer une sauvegarde vide la saisie manuelle et cible le nouvel identifiant.
    await user.clear(manualInput);
    await user.type(manualInput, "invalide");
    await user.click(screen.getByRole("button", { name: "Créer une sauvegarde" }));
    await waitFor(() => {
      expect(manualInput).toHaveValue("");
    });
    expect(screen.getByTestId("selected-backup-summary")).toHaveTextContent(BACKUP_B);
  });
});

describe("M309 Shard-09 — GuardSettings (AUI-0959..0969)", () => {
  it("AUI-0959 (P1), AUI-0962, AUI-0963 (P1), AUI-0964: enrichit les approbations, supprime 'Projet vérifié', réinitialise sur changement d’espace et gère le focus", async () => {
    const user = userEvent.setup();
    const transport = new FixtureTransport({
      queries: {
        GetDaemonStatus: reply({ authority_generation: GEN_ID, revision: 1 }),
        ListProjects: reply([{ project_id: PROJECT_A, name: "Atlas" }]),
        ReadGuardHealth: reply({ guard_mode: "broker_only", health_status: "healthy" }),
        ReadPolicySummary: reply({
          effective_isolation_mode: "strict",
          active_suspensions_count: 0,
          active_revocations_count: 0,
        }),
        GetSecretReferenceStatus: reply({ items: [] }),
        InspectRecovery: reply({
          items: [
            {
              action_id: ACTION_A,
              project_id: PROJECT_A,
              scope_key: "git.push",
              state: "approval_required",
              classification: "external_effect",
              payload_hash: "sha256:1111",
              reason: "approval_required",
              revision: 1,
            },
            {
              action_id: ACTION_B,
              project_id: PROJECT_B, // absent de ListProjects -> Nom du projet indisponible (AUI-0962)
              scope_key: "http.post",
              state: "approval_required",
              classification: "external_effect",
              payload_hash: "sha256:2222",
              reason: "approval_required",
              revision: 1,
            },
          ],
        }),
        SearchEvents: ({ payload }) =>
          reply({
            items: [
              {
                event_type: "ApprovalRequested",
                actor_id: "agent-deploy",
                occurred_at: "2026-12-27T10:00:00Z",
                payload: {
                  command_summary:
                    payload.aggregate_id === ACTION_A
                      ? "git push origin release/1.0"
                      : "POST https://api.example.test/hook",
                  expires_at_ms: 1798369200000,
                },
              },
            ],
          }),
      },
    });

    const { rerender } = render(
      <RuntimeContext.Provider
        value={baseRuntime({
          dataWorkspaceScope: workspaceScope("ws-alpha", "Espace Alpha"),
        })}
      >
        <GuardSettings transport={transport} />
      </RuntimeContext.Provider>,
    );

    // AUI-0962: jamais « Projet vérifié » pour un projet non résolu.
    await screen.findByText(/Nom du projet indisponible/);
    expect(screen.queryByText(/Projet vérifié/)).not.toBeInTheDocument();

    // AUI-0964: chaque bouton Examiner a un nom accessible distinct.
    const examineButtons = screen.getAllByRole("button", { name: /^Examiner/ });
    expect(examineButtons).toHaveLength(2);
    expect(examineButtons[0]?.getAttribute("aria-label")).not.toBe(
      examineButtons[1]?.getAttribute("aria-label"),
    );

    // AUI-0959: examiner affiche le résumé enrichi via SearchEvents et déplace le focus.
    await user.click(must(examineButtons[0]));
    const panel = await screen.findByTestId("approval-examine-panel");
    await waitFor(() => {
      expect(screen.getByTestId("approval-examine-operation")).toHaveTextContent(
        "git push origin release/1.0",
      );
    });
    expect(examineButtons[0]).toHaveAttribute("aria-controls", panel.id);
    expect(panel).toHaveTextContent("Espace Alpha");

    // AUI-0963: basculer l’espace de données Alpha -> Beta réinitialise l’examen et met à jour le badge.
    const queriesBeforeSwitch = transport.queries("InspectRecovery").length;
    rerender(
      <RuntimeContext.Provider
        value={baseRuntime({
          dataWorkspaceScope: workspaceScope("ws-beta", "Espace Beta"),
        })}
      >
        <GuardSettings transport={transport} />
      </RuntimeContext.Provider>,
    );
    await waitFor(() => {
      expect(screen.queryByTestId("approval-examine-panel")).not.toBeInTheDocument();
    });
    await waitFor(() => {
      expect(transport.queries("InspectRecovery").length).toBeGreaterThan(queriesBeforeSwitch);
    });
    expect(screen.getAllByTestId("guard-approval-workspace-badge")[0]).toHaveTextContent(
      "Espace Beta",
    );
  });

  it("AUI-0966 (P1), AUI-0961, AUI-0965: préserve les 3 délais chargés, exige l’adresse en mode externe et affiche l’erreur de catalogue secrets", async () => {
    const user = userEvent.setup();
    const transport = new FixtureTransport({
      queries: {
        GetDaemonStatus: reply({ authority_generation: GEN_ID, revision: 1 }),
        ListProjects: reply([{ project_id: PROJECT_A, name: "Atlas" }]),
        ReadGuardHealth: reply({ guard_mode: "guard_required", health_status: "healthy" }),
        InspectRecovery: reply({ items: [] }),
        GetSecretReferenceStatus: () => {
          throw new Error("Coffre indisponible");
        },
        ReadPolicySummary: reply({
          effective_isolation_mode: "strict",
          active_suspensions_count: 0,
          active_revocations_count: 0,
          guard_config: {
            guard_mode: "guard_required",
            transport: "https_tls",
            endpoint: "https://guard.internal:8443",
            secret_ref_id: "",
            fallback_policy_ref: "",
            guard_mapping_profile: "unleash.guard_mapping.approval_v1",
            evaluate_timeout_ms: 4500,
            health_check_interval_s: 60,
            decision_cache_max_age_s: 120,
            revision: 3,
          },
        }),
      },
      commands: { ConfigureGuard: (req) => receipt(req) },
    });

    render(<GuardSettings transport={transport} />);
    await user.click(await screen.findByText("Configuration AI-Guard", { selector: "summary" }));

    // AUI-0965: panne de GetSecretReferenceStatus visible.
    expect(await screen.findByTestId("guard-secret-refs-error")).toBeVisible();

    // AUI-0961: vider l’adresse bloque l’enregistrement avec erreur au champ.
    const endpointInput = screen.getByLabelText("Adresse AI-Guard");
    await user.clear(endpointInput);
    expect(screen.getByTestId("guard-endpoint-error")).toBeVisible();
    expect(
      screen.getByRole("button", { name: "Enregistrer la configuration de garde" }),
    ).toBeDisabled();

    // AUI-0966: rétablir l’adresse, modifier le motif -> les 3 délais chargés (4500, 60, 120) sont préservés.
    await user.type(endpointInput, "https://guard.internal:8443");
    const reasonInput = screen.getByLabelText("Motif configuration AI-Guard");
    await user.clear(reasonInput);
    await user.type(reasonInput, "Mise à jour motif uniquement");
    await user.click(screen.getByRole("button", { name: "Enregistrer la configuration de garde" }));

    await waitFor(() => {
      expect(transport.commands("ConfigureGuard")).toHaveLength(1);
    });
    expect(transport.commands("ConfigureGuard")[0]?.request.payload).toMatchObject({
      config: {
        evaluate_timeout_ms: 4500,
        health_check_interval_s: 60,
        decision_cache_max_age_s: 120,
      },
    });
  });

  it("AUI-0969 (P1), AUI-0968, AUI-0960, AUI-0967: confirmation suspension globale + résolution nom, conflit incertain et inspecteur véridique en erreur", async () => {
    const user = userEvent.setup();
    const transport = new FixtureTransport({
      queries: {
        GetDaemonStatus: reply({ authority_generation: GEN_ID, revision: 1 }),
        ListProjects: reply([{ project_id: PROJECT_A, name: "Atlas" }]),
        ReadGuardHealth: () => {
          throw new Error("Guard down");
        },
        ReadPolicySummary: () => {
          throw new Error("Policy down");
        },
        InspectRecovery: () => {
          throw new Error("Recovery down");
        },
        GetSecretReferenceStatus: reply({ items: [] }),
        ListAgents: reply({
          items: [{ agent_id: AGENT_1, name: "Agent Déploiement", status: "active" }],
        }),
      },
      commands: { SuspendSubject: (req) => receipt(req) },
    });

    render(<GuardSettings transport={transport} />);

    // AUI-0967: inspecteur sur pannes ne doit jamais afficher « Standard », 0 ou « Aucune validation ».
    await user.click(await screen.findByTestId("structured-detail-open-guard"));
    const modal = await screen.findByTestId("structured-detail-modal");
    expect(modal).toHaveTextContent(/Garde indisponible/);
    expect(modal).toHaveTextContent(/File d’approbations indisponible/);
    expect(modal).not.toHaveTextContent(/Aucune validation en attente/);
    await user.click(screen.getByTestId("structured-detail-close"));

    // AUI-0968 & AUI-0969: recherche par nom, reset sur changement de type, confirmation globale obligatoire.
    await user.click(screen.getByText("Suspension d’un sujet", { selector: "summary" }));
    expect(screen.getByTestId("suspend-global-scope-notice")).toHaveTextContent(
      /tous les projets/i,
    );

    const subjectInput = screen.getByLabelText("Identifiant du sujet");
    await user.type(subjectInput, AGENT_1);
    await waitFor(() => {
      expect(screen.getByTestId("suspend-resolved-target")).toHaveTextContent("Agent Déploiement");
    });

    await user.click(screen.getByRole("button", { name: "Suspendre le sujet (portée globale)" }));
    const confirmDialog = await screen.findByTestId("guard-suspend-confirm-dialog");
    expect(confirmDialog).toHaveTextContent(/Agent Déploiement/);
    expect(confirmDialog).toHaveTextContent(/tous les projets/i);
    await user.click(within(confirmDialog).getByRole("button", { name: "Annuler" }));
    expect(transport.commands("SuspendSubject")).toHaveLength(0);

    // Changement de type réinitialise l’UUID (AUI-0968).
    await user.selectOptions(screen.getByLabelText("Type de sujet à suspendre"), "workflow");
    expect(subjectInput).toHaveValue("");
  });

  it("AUI-0960: un conflit de révision avec relecture échouée signale l’incertitude au lieu d’un autre opérateur", async () => {
    const user = userEvent.setup();
    let recoverCalls = 0;
    const transport = new FixtureTransport({
      queries: {
        GetDaemonStatus: reply({ authority_generation: GEN_ID, revision: 1 }),
        ListProjects: reply([{ project_id: PROJECT_A, name: "Atlas" }]),
        ReadGuardHealth: reply({ guard_mode: "broker_only", health_status: "healthy" }),
        ReadPolicySummary: reply({
          effective_isolation_mode: "strict",
          active_suspensions_count: 0,
          active_revocations_count: 0,
        }),
        GetSecretReferenceStatus: reply({ items: [] }),
        SearchEvents: reply({ items: [] }),
        InspectRecovery: () => {
          recoverCalls += 1;
          if (recoverCalls > 1) {
            throw new Error("Relecture indisponible");
          }
          return reply({
            items: [
              {
                action_id: ACTION_A,
                project_id: PROJECT_A,
                scope_key: "git.push",
                state: "approval_required",
                classification: "external_effect",
                payload_hash: "sha256:1111",
                reason: "Validation",
                revision: 1,
              },
            ],
          });
        },
      },
      commands: {
        ResolveActionApproval: () => {
          const err = new Error("RevisionConflict") as Error & { code: string };
          err.code = "RevisionConflict";
          throw err;
        },
      },
    });

    render(<GuardSettings transport={transport} />);
    await user.click(await screen.findByRole("button", { name: /^Examiner/ }));
    await user.type(
      screen.getByPlaceholderText(/Saisissez le motif explicite/i),
      "Validation opérateur",
    );
    await user.click(screen.getByRole("button", { name: "Approuver" }));

    const notice = await screen.findByTestId("approval-concurrent-notice");
    expect(notice).toHaveTextContent(/reste incertain/i);
    expect(notice).not.toHaveTextContent(/tranchée par un autre opérateur/i);
    expect(within(notice).getByRole("button", { name: "Relire la file" })).toBeVisible();
  });
});

describe("M309 Shard-09 — BudgetSettings (AUI-1013..1017)", () => {
  it("AUI-1013..1017: relit budget_account, signale politiques partielles, gère erreur profils/daemon et cible isPending", async () => {
    const user = userEvent.setup();
    let resolveSet: ((r: CommandReceipt) => void) | null = null;
    const transport = new FixtureTransport({
      queries: {
        GetDaemonStatus: reply({ authority_generation: GEN_ID, revision: 1 }),
        ReadSettings: ({ payload }) => {
          if (payload.scope_kind === "project") {
            throw new Error("Projet illisible");
          }
          return reply({
            revision: 2,
            budget_account: { limit_micros: 42_000_000, currency: "USD" },
            model_policy_versions: [{ id: "mp-1" }],
            execution_pool: {
              max_active_executions: 5,
              control_reserve_mode: "soft",
              control_reserved_units: 1,
              control_burst_limit: 1,
              checkpoint_escalation_s: 30,
              project_weight: 1,
            },
          });
        },
        ListProviderProfiles: () => {
          throw new Error("Profils indisponibles");
        },
      },
      commands: {
        SetSettings: () =>
          new Promise<CommandReceipt>((resolve) => {
            resolveSet = resolve;
          }),
      },
    });

    render(<BudgetSettings transport={transport} projectId={PROJECT_A} />);

    // AUI-1013: plafond en vigueur 42,00 $ affiché distinctement.
    expect(await screen.findByTestId("active-budget-summary")).toHaveTextContent(/42,00/);
    // AUI-1014: erreur sur portée projet signalée au lieu d’un total vérifié trompeur.
    expect(screen.getByTestId("model-policy-versions-status")).toHaveTextContent(/incomplet/i);
    // AUI-1015: erreur profils affichée avec bouton Réessayer les profils.
    expect(screen.getByTestId("budget-profiles-error")).toBeVisible();

    // AUI-1017: soumettre la capacité marque isPending uniquement sur le bouton capacité.
    const saveCap = screen.getByRole("button", { name: "Enregistrer la capacité" });
    const saveBud = screen.getByRole("button", { name: "Enregistrer le budget" });
    await user.click(saveCap);
    expect(saveCap).toHaveAttribute("data-pending", "true");
    expect(saveBud).not.toHaveAttribute("data-pending", "true");

    const req = must(transport.commands("SetSettings")[0]?.request);
    await act(async () => {
      resolveSet?.(receipt(req));
      await Promise.resolve();
    });
  });

  it("AUI-1016: explique l’autorité indisponible dans les deux sections avec actualisation", async () => {
    const transport = new FixtureTransport({
      queries: {
        GetDaemonStatus: () => {
          throw new Error("Service arrêté");
        },
        ReadSettings: reply({
          revision: 1,
          execution_pool: {
            max_active_executions: 5,
            control_reserve_mode: "soft",
            control_reserved_units: 1,
            control_burst_limit: 1,
            checkpoint_escalation_s: 30,
            project_weight: 1,
          },
        }),
        ListProviderProfiles: reply({ profiles: [] }),
      },
    });

    render(<BudgetSettings transport={transport} />);
    expect(await screen.findByTestId("capacity-authority-status")).toHaveTextContent(
      /Autorité du service indisponible/i,
    );
    expect(screen.getByTestId("budget-authority-status")).toHaveTextContent(
      /Autorité du service indisponible/i,
    );
  });
});

describe("M309 Shard-09 — MaintenanceSettings (AUI-0971, AUI-0970)", () => {
  it("AUI-0971 (P1) & AUI-0970: précise la portée utilisateur globale et réinitialise les confirmations après soumission et repli", async () => {
    const user = userEvent.setup();
    const transport = new FixtureTransport({
      queries: {
        GetDaemonStatus: reply({ authority_generation: GEN_ID, revision: 2, mode: "normal" }),
        ReadSettings: reply({
          revision: 1,
          retention_policy: { policy_version: "unleash.retention.90d.v1" },
          execution_pool: {
            max_active_executions: 5,
            control_reserve_mode: "soft",
            control_reserved_units: 1,
            control_burst_limit: 1,
            checkpoint_escalation_s: 30,
            project_weight: 1,
          },
        }),
      },
      commands: { PurgeHistory: (req) => receipt(req) },
    });

    render(<MaintenanceSettings transport={transport} projectId={PROJECT_A} />);
    const summary = screen.getByText("Entretien avancé", { selector: "summary" });
    await user.click(summary);

    // AUI-0971: portée utilisateur (tous les projets) + politique de rétention affichées.
    const scopeBox = await screen.findByTestId("maintenance-purge-scope-box");
    expect(scopeBox).toHaveTextContent(/tous les projets/i);
    expect(scopeBox).toHaveTextContent("unleash.retention.90d.v1");

    // AUI-0970: la case est décochée au repli puis après soumission.
    const purgeCheck = within(scopeBox).getByRole("checkbox");
    await user.click(purgeCheck);
    expect(purgeCheck).toBeChecked();

    await user.click(summary); // repli
    await user.click(summary); // réouverture
    expect(purgeCheck).not.toBeChecked();

    await user.click(purgeCheck);
    await user.click(screen.getByRole("button", { name: "Purger l’historique" }));
    await waitFor(() => {
      expect(transport.commands("PurgeHistory")).toHaveLength(1);
    });
    expect(purgeCheck).not.toBeChecked();
  });
});

describe("M309 Shard-09 — NativeSecretsSettings (AUI-1098..1102)", () => {
  it("AUI-1098 (P1) & AUI-1099: exige sélection explicite + confirmation nommant la cible, et désactive les références déjà révoquées", async () => {
    const user = userEvent.setup();
    const transport = new FixtureTransport({
      queries: {
        ListProjects: reply([{ project_id: PROJECT_A, name: "Atlas" }]),
        GetSecretReferenceStatus: reply({
          items: [
            {
              secret_ref_id: SECRET_1,
              namespace: "providers.openai",
              purpose: "api_key",
              status: "active",
              revision: 2,
              scope_kind: "user",
              scope_id: "default",
            },
            {
              secret_ref_id: SECRET_2,
              namespace: "providers.old",
              purpose: "api_key",
              status: "revoked_local",
              revision: 4,
              scope_kind: "user",
              scope_id: "default",
            },
          ],
        }),
      },
      commands: { RevokeSecretReference: (req) => receipt(req) },
    });

    render(<NativeSecretsSettings transport={transport} />);
    await screen.findByText("providers.openai");

    // AUI-1098: aucune présélection silencieuse -> Révoquer désactivé.
    const revokeBtn = screen.getByRole("button", { name: "Révoquer la référence" });
    expect(revokeBtn).toBeDisabled();

    const selectBtns = screen.getAllByRole("button", { name: "Sélectionner" });
    await user.click(must(selectBtns[0]));
    expect(revokeBtn).toBeEnabled();

    await user.click(revokeBtn);
    const dialog = await screen.findByTestId("secret-revoke-confirm-dialog");
    expect(dialog).toHaveTextContent("providers.openai");
    expect(dialog).toHaveTextContent(/local uniquement/i);
    await user.click(within(dialog).getByRole("button", { name: "Annuler" }));
    expect(screen.queryByTestId("secret-revoke-confirm-dialog")).not.toBeInTheDocument();
    expect(transport.commands("RevokeSecretReference")).toHaveLength(0);

    // Changement de sélection vers SECRET_2 (revoked_local) bloque la révocation (AUI-1099).
    await user.click(must(selectBtns[1]));
    expect(revokeBtn).toBeDisabled();
    expect(screen.getByTestId("secret-already-revoked-note")).toBeVisible();
    expect(transport.commands("RevokeSecretReference")).toHaveLength(0);
  });

  it("AUI-1100, AUI-1101, AUI-1102: notice lecteur Web cohérente, gel des champs pendant import natif et erreur catalogue Notion", async () => {
    const user = userEvent.setup();
    // AUI-1100: lecteur Web sans promesse de révocation.
    const { unmount } = render(
      <RuntimeContext.Provider
        value={baseRuntime({
          runtimeMode: "web",
          remoteSession: readOnlyWebSession(),
        })}
      >
        <NativeSecretsSettings
          transport={
            new FixtureTransport({
              queries: {
                ListProjects: reply([]),
                GetSecretReferenceStatus: reply({ items: [] }),
              },
            })
          }
        />
      </RuntimeContext.Provider>,
    );
    const webNotice = await screen.findByTestId("web-secrets-isolation-notice");
    expect(webNotice).toHaveTextContent(/lecture seule/i);
    expect(webNotice).not.toHaveTextContent(/en révoquer une/i);
    unmount();

    // AUI-1101 & AUI-1102: gel des paramètres avancés pendant l’import et erreur ListConnectorAccounts.
    let resolveNative: ((res: NativeSecretImportOutcome) => void) | null = null;
    const baseDesktopTransport = new FixtureTransport({
      queries: {
        ListProjects: reply([]),
        GetSecretReferenceStatus: reply({ items: [] }),
        ListConnectorAccounts: () => {
          throw new Error("Notion hors ligne");
        },
      },
      commands: {
        BeginSecretImport: (req) => receipt(req),
      },
    });
    const desktopTransport: TransportAdapter = Object.assign(baseDesktopTransport, {
      completeNativeSecretImport: () =>
        new Promise<NativeSecretImportOutcome>((resolve) => {
          resolveNative = resolve;
        }),
    });

    render(<NativeSecretsSettings transport={desktopTransport} />);
    await user.click(screen.getByText("Paramètres avancés de l’import", { selector: "summary" }));
    await user.click(screen.getByRole("button", { name: "Importer un secret" }));

    await waitFor(() => {
      expect(screen.getByLabelText("Espace de noms")).toBeDisabled();
      expect(screen.getByLabelText("Usage")).toBeDisabled();
    });

    await act(async () => {
      resolveNative?.({
        import_session_id: GEN_ID,
        secret_ref_id: GEN_ID,
        state: "cancelled",
        byte_length_accepted: 0,
      });
      await Promise.resolve();
    });
    expect(await screen.findByTestId("native-secret-status")).toHaveTextContent(
      /providers\.openai/,
    );

    // AUI-1102: basculer sur connecteur Notion en erreur affiche notion-connectors-error.
    const typeSelect = screen.getByRole("combobox", { name: "Type de secret" });
    await user.click(typeSelect);
    await user.click(await screen.findByRole("option", { name: "Jeton de connecteur Notion" }));
    expect(await screen.findByTestId("notion-connectors-error")).toBeVisible();
  });
});
